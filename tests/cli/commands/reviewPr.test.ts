import { execFileSync } from "node:child_process";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewCache } from "@/analyzer/cache/ReviewCache";
import { executeReviewPr } from "@/mcp/tools/impact";
import { workerState } from "../../../src/mcp/shared/state";
import { CliError } from "../../../src/cli/errors";
import { run } from "../../../src/cli/commands/reviewPr";
import type { CliRuntime } from "../../../src/cli/runtime";
import { CliProgress } from "@/cli/progress";

const temporaryDirectories: string[] = [];

async function createWorkspace(): Promise<string> {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "review-pr-cli-"));
  temporaryDirectories.push(workspace);
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: workspace });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workspace });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace });
  await fs.mkdir(path.join(workspace, "src"));
  await fs.writeFile(path.join(workspace, "src", "api.ts"), "export function greet(name: string): string { return name; }\n");
  execFileSync("git", ["add", "."], { cwd: workspace });
  execFileSync("git", ["commit", "-m", "base"], { cwd: workspace });
  await fs.writeFile(path.join(workspace, "src", "api.ts"), "export function greet(name: string, formal: boolean): string { return name; }\n");
  return workspace;
}

afterEach(async () => {
  workerState.reset();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("review-pr command", () => {
  it("indexes first and renders the review as Markdown", async () => {
    const workspace = await createWorkspace();
    const ensureIndexed = async (): Promise<{ filesIndexed: number; durationMs: number }> => ({ filesIndexed: 1, durationMs: 1 });
    const runtime = { workspaceRoot: workspace, init: async () => undefined, assertProjectRoot: () => undefined, ensureIndexed, progress: new CliProgress(false) } as unknown as CliRuntime;
    workerState.spider = { getSymbolDependents: async () => [], getSymbolGraph: async () => ({ symbols: [], dependencies: [] }), findUnusedSymbols: async () => [] } as never;
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.config = { rootDir: workspace, excludeNodeModules: true, maxDepth: 3 };
    workerState.isReady = true;

    await expect(run(["--base", "main"], runtime, "markdown")).resolves.toContain("Graph-It Review Gate");
  });

  describe("review cache shared with MCP review_pr (#840)", () => {
    const spider = { getSymbolDependents: vi.fn(async () => []), getSymbolGraph: vi.fn(async () => ({ symbols: [], dependencies: [] })), findUnusedSymbols: vi.fn(async () => []), validateReverseIndex: vi.fn(async () => ({ isValid: true, staleFiles: [], stalePercentage: 0, missingFiles: [] })) };
    const cliRuntime = (workspace: string, cacheEnabled: boolean, progress = new CliProgress(false)) => ({
      workspaceRoot: workspace,
      cacheEnabled,
      init: vi.fn(async () => undefined),
      assertProjectRoot: () => undefined,
      ensureIndexed: vi.fn(async () => ({ filesIndexed: 1, durationMs: 1 })),
      progress,
    });
    const setup = (workspace: string): void => {
      workerState.spider = spider as never;
      workerState.parser = {} as never;
      workerState.resolver = {} as never;
      workerState.config = { rootDir: workspace, excludeNodeModules: true, maxDepth: 3 };
      // The MCP server shares .graph-it/cache/ only with an index cache open.
      workerState.indexCache = {} as never;
      workerState.isReady = true;
    };

    it("answers the CLI from a review MCP wrote, and MCP from one the CLI wrote, without starting the runtime", async () => {
      const workspace = await createWorkspace();
      setup(workspace);
      const fresh = await executeReviewPr({ baseRef: "main" });

      const warmCli = cliRuntime(workspace, true);
      const fromMcpEntry = JSON.parse(await run(["--base", "main"], warmCli as unknown as CliRuntime, "json"));
      expect(warmCli.init).not.toHaveBeenCalled();
      expect(warmCli.ensureIndexed).not.toHaveBeenCalled();
      expect(fromMcpEntry).toEqual(fresh);

      ReviewCache.clear(workspace);
      const coldCli = cliRuntime(workspace, true);
      const cliReview = JSON.parse(await run(["--base", "main"], coldCli as unknown as CliRuntime, "json"));
      expect(coldCli.init).toHaveBeenCalledTimes(1);
      spider.getSymbolDependents.mockClear();
      spider.getSymbolGraph.mockClear();
      const fromCliEntry = await executeReviewPr({ baseRef: "main" });
      expect(spider.getSymbolGraph).not.toHaveBeenCalled();
      expect(fromCliEntry).toEqual(cliReview);
      expect(cliReview).toEqual(fresh);
    });

    it.each(["json", "toon", "markdown", "sarif"] as const)("prints the same %s from the cache as a fresh review", async (format) => {
      const workspace = await createWorkspace();
      setup(workspace);
      const fresh = await run(["--base", "main"], cliRuntime(workspace, false) as unknown as CliRuntime, format);
      await run(["--base", "main"], cliRuntime(workspace, true) as unknown as CliRuntime, format);
      const warm = cliRuntime(workspace, true);

      expect(await run(["--base", "main"], warm as unknown as CliRuntime, format)).toBe(fresh);
      expect(warm.init).not.toHaveBeenCalled();
    });

    it("reviews again on every run with --no-cache, and says so on a TTY when it reads the cache", async () => {
      const workspace = await createWorkspace();
      setup(workspace);
      const uncached = cliRuntime(workspace, false);
      await run(["--base", "main"], uncached as unknown as CliRuntime, "json");
      await run(["--base", "main"], uncached as unknown as CliRuntime, "json");
      expect(uncached.init).toHaveBeenCalledTimes(2);
      expect(fsSync.existsSync(ReviewCache.dirFor(workspace))).toBe(false);

      await run(["--base", "main"], cliRuntime(workspace, true) as unknown as CliRuntime, "json");
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      try {
        await run(["--base", "main"], cliRuntime(workspace, true, new CliProgress(true)) as unknown as CliRuntime, "json");
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("Review read from cache"));
      } finally {
        stderr.mockRestore();
      }
    });

    it("MCP reviews uncached when the process shares no index cache", async () => {
      const workspace = await createWorkspace();
      setup(workspace);
      workerState.indexCache = null;
      await executeReviewPr({ baseRef: "main" });
      expect(fsSync.existsSync(ReviewCache.dirFor(workspace))).toBe(false);
    });
  });

  it("rejects missing and non-integer review options", async () => {
    const runtime = { progress: new CliProgress(false) } as unknown as CliRuntime;
    await expect(run([], runtime, "json")).rejects.toBeInstanceOf(CliError);
    await expect(run(["--base", "main", "--depth", "2.5"], runtime, "json")).rejects.toThrow("--depth must be an integer");
    await expect(run(["--base", "main", "--max-files", "bad"], runtime, "json")).rejects.toThrow("--max-files must be an integer");
  });
});