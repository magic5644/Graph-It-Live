/**
 * Surface parity on the .NET project-link fixture (#958): the CLI binary, the MCP tools and the native VS Code LM
 * tools answer analyze_dependencies and find_referencing_files on a solution, a project and a source with the same
 * links, counts and notes. Each surface builds its own index of a copy of tests/dotnet-links.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  root: "",
  tools: new Map<string, { invoke: (options: unknown, token: unknown) => Promise<{ content: Array<{ value: string }> }> }>(),
}));

vi.mock("vscode", () => {
  class LanguageModelTextPart { constructor(public readonly value: string) {} }
  class LanguageModelToolResult { constructor(public readonly content: LanguageModelTextPart[]) {} }
  return {
    lm: { registerTool: (name: string, handler: never) => { state.tools.set(name, handler); return { dispose() {} }; } },
    workspace: { get workspaceFolders() { return [{ uri: { fsPath: state.root } }]; } },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError: class extends Error {},
  };
});

import type { Spider } from "@/analyzer/Spider";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import type { GraphProvider } from "@/extension/GraphProvider";
import { LmToolsService } from "@/extension/services/LmToolsService";
import { workerState } from "@/mcp/shared/state";
import { executeAnalyzeDependencies } from "@/mcp/tools/analysis";
import { executeFindReferencingFiles } from "@/mcp/tools/graph";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DIST_ENTRY = path.join(REPO_ROOT, "dist/graph-it.js");
const FIXTURE = path.join(REPO_ROOT, "tests/dotnet-links");
const TARGETS = ["Shop.sln", "src/App/App.csproj", "src/Core/Core.csproj", "src/Core/Order.cs"];

interface Dependencies { dependencies: Array<{ relativePath: string; type: string; line: number }>; dependencyCount: number; notes?: string[] }
interface References { referencingFiles: Array<{ relativePath: string; type: string }>; referencingFileCount: number; owningProjects?: string[]; notes?: string[] }
interface Surface {
  deps(relative: string): Promise<Dependencies>;
  refs(relative: string): Promise<References>;
}

/** What each surface answers, reduced to the facts that must agree. */
const depsFacts = (d: Dependencies) => ({
  count: d.dependencyCount,
  links: d.dependencies.map((dep) => `${dep.relativePath}|${dep.type}|${dep.line}`),
  notes: d.notes ?? [],
});
const refsFacts = (r: References) => ({
  count: r.referencingFileCount,
  files: r.referencingFiles.map((ref) => `${ref.relativePath}|${ref.type}`).sort(),
  owners: r.owningProjects ?? [],
  notes: r.notes ?? [],
});
async function factsOf(surface: Surface) {
  const out: Record<string, unknown> = {};
  for (const target of TARGETS) out[target] = { deps: depsFacts(await surface.deps(target)), refs: refsFacts(await surface.refs(target)) };
  return out;
}

describe.skipIf(!fs.existsSync(DIST_ENTRY))("project links parity across CLI, MCP and LM tools (#958)", { timeout: 300_000 }, () => {
  const roots: string[] = [];
  const copy = (prefix: string) => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
    fs.cpSync(FIXTURE, dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
    roots.push(dir);
    return dir;
  };
  let lmSpider: Spider;
  let mcpSpider: Spider;
  let mcpRoot: string;
  let cliRootDir: string;

  const lm = async <T>(tool: string, input: Record<string, unknown>): Promise<T> => {
    const result = await state.tools.get(`graph-it-live_${tool}`)!.invoke({ input: { ...input, response_format: "json" } }, {});
    return JSON.parse(result.content[0].value) as T;
  };
  const lmSurface = (): Surface => ({
    deps: (rel) => lm("analyze_dependencies", { filePath: path.join(state.root, rel) }),
    refs: (rel) => lm("find_referencing_files", { targetPath: path.join(state.root, rel) }),
  });
  const mcpSurface = (): Surface => ({
    deps: (rel) => executeAnalyzeDependencies({ filePath: path.join(mcpRoot, rel) }),
    refs: (rel) => executeFindReferencingFiles({ targetPath: path.join(mcpRoot, rel) }),
  });
  const cliSurface = (): Surface => {
    const tool = <T>(name: string, arg: string): Promise<T> => {
      const out = execFileSync(process.execPath, [DIST_ENTRY, "tool", name, arg, "-w", cliRootDir, "--format", "json"], {
        cwd: cliRootDir, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"],
      });
      return Promise.resolve(JSON.parse(out.slice(out.indexOf("{"))) as T);
    };
    return {
      deps: (rel) => tool("analyze_dependencies", `--filePath=${path.join(cliRootDir, rel)}`),
      refs: (rel) => tool("find_referencing_files", `--targetPath=${path.join(cliRootDir, rel)}`),
    };
  };
  const newSpider = async (root: string) => {
    const spider = new SpiderBuilder().withRootDir(root).withReverseIndex(true).withExtensionPath(REPO_ROOT).build();
    await spider.buildFullIndex();
    return spider;
  };

  beforeAll(async () => {
    state.root = copy("links-lm-");
    lmSpider = await newSpider(state.root);
    const provider = { getSpiderForLmTools: () => lmSpider, getWorkspaceRoot: () => state.root } as unknown as GraphProvider;
    new LmToolsService({ provider, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, extensionPath: REPO_ROOT }).registerAll();
    mcpRoot = copy("links-mcp-");
    mcpSpider = await newSpider(mcpRoot);
    workerState.spider = mcpSpider;
    workerState.config = { rootDir: mcpRoot, excludeNodeModules: false, maxDepth: 3 };
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.isReady = true;
    cliRootDir = copy("links-cli-");
  }, 120_000);
  afterAll(async () => {
    workerState.reset();
    await lmSpider.dispose();
    await mcpSpider.dispose();
    for (const dir of roots) fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  it("answers the same links, counts and notes on every surface", async () => {
    const mcpFacts = await factsOf(mcpSurface());

    // Guard against an empty agreement: the solution lists four projects, the project names its missing reference.
    expect((mcpFacts["Shop.sln"] as { deps: { count: number } }).deps.count).toBe(4);
    expect(JSON.stringify(mcpFacts["src/App/App.csproj"])).toContain("Ghost");

    expect(await factsOf(lmSurface())).toEqual(mcpFacts);
    expect(await factsOf(cliSurface())).toEqual(mcpFacts);
  });

  it("refuses the same missing solution on the LM and MCP surfaces", async () => {
    await expect(mcpSurface().deps("Nope.sln")).rejects.toThrow(/not found/i);
    const lmError = await lm<{ error: string }>("analyze_dependencies", { filePath: path.join(state.root, "Nope.sln") });
    expect(lmError.error).toMatch(/not found/i);
  });
});
