import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as workspaceUnits from "@/analyzer/architecture/workspaceUnits";
import { executeExploreArchitecture } from "@/mcp/tools/architecture";
import { Parser } from "@/analyzer/Parser";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import { PathResolver } from "@/analyzer/utils/PathResolver";
import { relativeUri, run, toSarif } from "@/cli/commands/checkArchitecture";
import type { CliError } from "@/cli/errors";
import { CliProgress } from "@/cli/progress";
import type { CliRuntime } from "@/cli/runtime";
import { workerState } from "@/mcp/shared/state";
import { startRulesWorker } from "../analyzer/architecture/rulesWorkspace";
import { writeWorkspace } from "./architectureUnitsFixture";

// check-architecture through its run(): a real spider over temp workspaces (the built CLI is covered in dotnetProjects.e2e.test.ts).
describe("check-architecture command", { timeout: 60_000 }, () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    workerState.reset();
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  const runtimeOf = (root: string) =>
    ({ workspaceRoot: root, progress: new CliProgress(false), ensureIndexed: vi.fn().mockResolvedValue(undefined), loadState: () => null }) as unknown as CliRuntime;

  const startWorker = (root: string) => {
    workerState.parser = new Parser();
    workerState.resolver = new PathResolver(undefined, true, root);
    workerState.spider = new SpiderBuilder().withRootDir(root).withExcludeNodeModules(true).build();
    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50 };
    workerState.isReady = true;
  };

  const dotnet = (files: Record<string, string>) => {
    const root = writeWorkspace("graph-it-check-dotnet-", {
      "graphit.architecture.json": '{"elements":{"a":{"path":"A/"},"b":{"path":"B/"}},"rules":[]}',
      ...files,
    });
    roots.push(root);
    startWorker(root);
    return root;
  };

  const rules = () => {
    const root = startRulesWorker();
    roots.push(root);
    return root;
  };

  const reference = (ref: string) => `<ProjectReference Include="${ref}"/>`;
  const project = (...refs: string[]) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map(reference).join("")}</ItemGroup></Project>`;
  const PAIR = { "A/A.csproj": project("../B/B.csproj"), "A/A.cs": "class A {}", "B/B.csproj": project(), "B/B.cs": "class B {}" };

  it("fails with the report printed first when an error violation is not in the baseline", async () => {
    const root = rules();
    const error = await run([], runtimeOf(root), "text").catch((error_: CliError) => error_);
    expect(error).toMatchObject({ exitCode: 1 });
    expect((error as CliError).output).toMatch(/^FAILED: /);
    expect((error as CliError).message).toContain("error violation(s) of the architecture rules not in the baseline");
  });

  it("writes the baseline, then passes", async () => {
    const root = rules();
    expect(await run(["--update-baseline"], runtimeOf(root), "text")).toMatch(/^Baseline graphit\.architecture\.baseline\.json written: \d+ violation\(s\) accepted\.$/);
    expect(JSON.parse(await run([], runtimeOf(root), "json"))).toMatchObject({ passed: true });
    expect(JSON.parse(await run(["--update-baseline"], runtimeOf(root), "json"))).toMatchObject({ baselineFile: "graphit.architecture.baseline.json" });
  });

  it("gives SARIF a relative uri that never reads as a scheme", () => {
    expect(relativeUri("src/A b/A#1?.csproj")).toBe("src/A%20b/A%231%3F.csproj");
    expect(relativeUri("x:y/A.csproj")).toBe("./x:y/A.csproj");
    expect(relativeUri("src/x:y.csproj")).toBe("src/x:y.csproj");
  });

  it("renders sarif and refuses csv", async () => {
    const root = rules();
    const error = await run(["--format", "sarif"], runtimeOf(root), "sarif").catch((error_: CliError) => error_);
    expect(JSON.parse((error as CliError).output ?? "{}").version).toBe("2.1.0");
    await expect(run([], runtimeOf(root), "csv")).rejects.toMatchObject({ exitCode: 4 });
    expect(JSON.parse(toSarif({ configFile: "c.json", rules: [], violations: [] })).runs[0].results).toEqual([]);
    expect(JSON.parse(toSarif({ configFile: "c.json", rules: [], violations: [] })).runs[0]).not.toHaveProperty("invocations");
  });

  it("adds the project file warnings of a .NET workspace to the report, json and text, without failing", async () => {
    const root = dotnet({ ...PAIR, "A/A.csproj": "<Project><ItemGroup></Project>" });
    const json = JSON.parse(await run([], runtimeOf(root), "json")) as { passed: boolean; projectWarnings: Array<{ file: string; reason: string }> };
    expect(json.passed).toBe(true);
    // The file of the skipped project belongs to no project: one more warning (#898).
    expect(json.projectWarnings).toEqual([expect.objectContaining({ file: "A/A.csproj", reason: expect.stringContaining("malformed .csproj") }), expect.objectContaining({ file: ".", reason: expect.stringContaining("belong to no project") })]);
    expect(await run([], runtimeOf(root), "text")).toContain("2 project file warning");
    const sarif = JSON.parse(await run([], runtimeOf(root), "sarif")) as { runs: Array<{ results: unknown[]; invocations: Array<{ toolExecutionNotifications: Array<{ level: string; message: { text: string } }> }> }> };
    expect(sarif.runs[0].results).toEqual([]);
    expect(sarif.runs[0].invocations[0].toolExecutionNotifications).toEqual([
      expect.objectContaining({ level: "warning", message: { text: expect.stringMatching(/^A\/A\.csproj: malformed \.csproj/) } }),
      expect.objectContaining({ level: "warning", message: { text: expect.stringContaining("belong to no project") } }),
    ]);
  });

  it("percent-encodes the file of a project warning in the sarif location", async () => {
    const root = dotnet({ ...PAIR, "A B#1/A.csproj": "<Project><ItemGroup></Project>" });
    const sarif = JSON.parse(await run([], runtimeOf(root), "sarif")) as { runs: Array<{ invocations: Array<{ toolExecutionNotifications: Array<{ locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }> }> }> };
    const uris = sarif.runs[0].invocations[0].toolExecutionNotifications.map((notification) => notification.locations[0].physicalLocation.artifactLocation.uri);
    expect(uris).toEqual(["A%20B%231/A.csproj"]);
  });

  it("reports the references the elements cannot draw, as graph-it architecture does", async () => {
    const root = writeWorkspace("graph-it-check-elements-", { ...PAIR, "graphit.architecture.json": '{"elements":{"a":{"path":"A/"}},"rules":[]}' });
    roots.push(root);
    startWorker(root);
    const json = JSON.parse(await run([], runtimeOf(root), "json")) as { projectWarnings?: Array<{ file: string; reason: string }> };
    expect(json.projectWarnings).toEqual([{ file: "A/A.csproj", reason: "1 project reference(s) not drawn: a project is in no element" }]);
  });

  it("omits projectWarnings when every project file reads, and for a workspace with no project file", async () => {
    expect(JSON.parse(await run([], runtimeOf(dotnet(PAIR)), "json"))).not.toHaveProperty("projectWarnings");
    const plain = writeWorkspace("graph-it-check-plain-", { "graphit.architecture.json": '{"elements":{"a":{"path":"a/"}},"rules":[]}', "a/x.ts": "export const x = 1;\n" });
    roots.push(plain);
    startWorker(plain);
    expect(JSON.parse(await run([], runtimeOf(plain), "json"))).not.toHaveProperty("projectWarnings");
  });

  it("exits 1 with the actionable message when project files exist and none can be drawn", async () => {
    const root = dotnet({ "Bad.sln": `Microsoft Visual Studio Solution File, Format Version 12.00\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "A", "A\\A.cs` });
    const error = await run([], runtimeOf(root), "text").catch((error_: CliError) => error_);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("No readable .NET project in Bad.sln: malformed .sln");
    expect(path.isAbsolute((error as Error).message)).toBe(false);
  });

  // Web uses Core with no reference (undeclared), declares Data nothing uses (unused).
  const FINDINGS = {
    "graphit.architecture.json": '{"elements":{"Core":{"path":"Core/"},"Data":{"path":"Data/"},"Web":{"path":"Web/"}},"rules":[{"name":"core-pure","from":"Core","forbid":["Web"],"severity":"error"}]}',
    "Core/Core.csproj": project(), "Core/A.cs": "namespace Core { public class A {} }",
    "Data/Data.csproj": project(), "Data/D.cs": "namespace Data { public class D {} }",
    "Web/Web.csproj": project("../Data/Data.csproj"), "Web/C.cs": "using Core;\nnamespace Web { public class C : A {} }",
  };
  /** A .NET workspace whose C# files are indexed, so file edges exist. */
  const indexed = async (files: Record<string, string>) => {
    const root = dotnet(files);
    workerState.spider = new SpiderBuilder().withRootDir(root).withExcludeNodeModules(true).withReverseIndex(true).withExtensionPath(process.cwd()).build();
    await workerState.spider.buildFullIndex();
    return root;
  };
  const findings = () => indexed(FINDINGS);
  type Refs = { undeclared: Array<{ sourceProject: string; targetProject: string; fileEdgeCount: number; example: { line?: number } }>; unused: Array<{ targetProject: string }> };

  it("reports undeclared and unused project references in every format, exit 0", async () => {
    const root = await findings();
    const json = JSON.parse(await run([], runtimeOf(root), "json")) as { passed: boolean; dotnetReferences: Refs };
    expect(json.passed).toBe(true);
    expect(json.dotnetReferences.undeclared).toEqual([expect.objectContaining({ sourceProject: "Web", targetProject: "Core", fileEdgeCount: 1, example: expect.objectContaining({ line: 2 }) })]);
    expect(json.dotnetReferences.unused).toEqual([expect.objectContaining({ targetProject: "Data" })]);
    const text = await run([], runtimeOf(root), "text");
    expect(text).toContain(", 1 undeclared, 1 unused");
    expect(text).toContain("Undeclared dependencies\n");
    expect(text).toMatch(/Web → Core: 1 file pair, e\.g\. Web\/C\.cs → Core\/A\.cs:2; add a ProjectReference in Web\/Web\.csproj \(high confidence\)/);
    expect(text).toContain("Unused project references\n  Low confidence, never fails the check");
    const markdown = await run([], runtimeOf(root), "markdown");
    expect(markdown).toContain("### Undeclared dependencies");
    expect(markdown).toContain("- `Web` → `Core`: 1 file pair");
    expect(markdown).toContain("### Unused project references");
    expect(await run([], runtimeOf(root), "toon")).toContain("dotnetReferences.undeclared(");
    const sarif = JSON.parse(await run([], runtimeOf(root), "sarif")) as { runs: Array<{ results: Array<{ ruleId: string; level: string; locations: Array<{ physicalLocation: { artifactLocation: { uri: string }; region?: { startLine: number } } }> }>; tool: { driver: { rules: Array<{ id: string }> } } }> };
    const [undeclared, unused] = sarif.runs[0].results;
    expect(undeclared).toMatchObject({ ruleId: "graph-it/csharp-undeclared-dependency", level: "warning" });
    expect(undeclared.locations[0].physicalLocation).toMatchObject({ artifactLocation: { uri: "Web/C.cs" }, region: { startLine: 2 } });
    expect(unused).toMatchObject({ ruleId: "graph-it/csharp-unused-project-reference", level: "note" });
    expect(unused.locations[0].physicalLocation.region).toBeUndefined();
    expect(sarif.runs[0].tool.driver.rules.map((rule) => rule.id)).toEqual(["core-pure", "graph-it/csharp-undeclared-dependency", "graph-it/csharp-unused-project-reference"]);
  });

  it("has the same undeclared and unused counts as the MCP architecture tool and `architecture`, edge by edge", async () => {
    const root = await findings();
    const cli = (JSON.parse(await run([], runtimeOf(root), "json")) as { dotnetReferences: Refs }).dotnetReferences;
    const mcp = await executeExploreArchitecture({ level: "units" } as never) as unknown as { dotnetReferences: Refs; unitEdges: Array<{ from: string; to: string; undeclaredFileEdgeCount?: number }> };
    expect(mcp.dotnetReferences.undeclared).toHaveLength(cli.undeclared.length);
    expect(mcp.dotnetReferences.unused).toHaveLength(cli.unused.length);
    expect(mcp.unitEdges.find((edge) => edge.from === "Web" && edge.to === "Core")?.undeclaredFileEdgeCount).toBe(cli.undeclared[0].fileEdgeCount);
  });

  it("omits dotnetReferences when every reference is declared and used", async () => {
    const root = await indexed({ ...PAIR, "A/A.cs": "class A : B {}", "B/B.cs": "class B {}" });
    const json = JSON.parse(await run([], runtimeOf(root), "json")) as Record<string, unknown>;
    expect(json).not.toHaveProperty("dotnetReferences");
    const text = await run([], runtimeOf(root), "text");
    expect(text).not.toMatch(/undeclared|Undeclared/);
    expect(JSON.parse(await run([], runtimeOf(root), "sarif")).runs[0].tool.driver.rules).toEqual([]);
  });

  it("never builds the units of a workspace with no .NET project", async () => {
    const plain = writeWorkspace("graph-it-check-plain2-", { "graphit.architecture.json": '{"elements":{"a":{"path":"a/"}},"rules":[]}', "a/x.ts": "export const x = 1;\n" });
    roots.push(plain);
    startWorker(plain);
    const load = vi.spyOn(workspaceUnits, "loadWorkspaceUnits");
    expect(JSON.parse(await run([], runtimeOf(plain), "json"))).not.toHaveProperty("dotnetReferences");
    expect(load).not.toHaveBeenCalled();
  });

  it("keeps the SARIF of a check with no dotnetReferences (review-pr) free of C# rules and notes", () => {
    const sarif = JSON.parse(toSarif({ configFile: "c.json", rules: [{ name: "r", kind: "forbid", severity: "error", reason: undefined }], violations: [] })).runs[0];
    expect(sarif.tool.driver.rules.map((rule: { id: string }) => rule.id)).toEqual(["r"]);
    expect(sarif.results).toEqual([]);
  });

  it("omits the region of an undeclared reference whose edge has no line", () => {
    const undeclared = { sourceProject: "A", targetProject: "B", declaredIn: "A/A.csproj", fileEdgeCount: 2, example: { source: "A/x.cs", target: "B/y.cs" }, confidence: "medium" as const };
    const run0 = JSON.parse(toSarif({ configFile: "c.json", rules: [], violations: [], dotnetReferences: { undeclared: [undeclared], unused: [] } })).runs[0];
    expect(run0.results[0].locations[0].physicalLocation).toEqual({ artifactLocation: { uri: "A/x.cs", uriBaseId: "%SRCROOT%" } });
    expect(run0.results[0].message.text).toContain("2 file pairs");
    expect(run0.results[0].message.text).toContain("medium confidence");
  });
});
