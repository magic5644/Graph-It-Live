/**
 * Stdio smoke test of every MCP tool through the built `graph-it serve` (#242).
 *
 * Replaces scripts/test-mcp.js, which only counted responses: here the tool
 * inventory comes from tools/list, and any call that fails is a test failure
 * unless it is listed as an expected failure.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeSession, startMcpSession } from "../../scripts/mcpSession.mts";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DIST_ENTRY = path.join(REPO_ROOT, "dist/graph-it.js");
const distExists = fs.existsSync(DIST_ENTRY) && fs.existsSync(path.join(REPO_ROOT, "dist/mcpServer.mjs"));

const HELPER_SOURCE = "export function helper() { return 1; }\n";

describe.skipIf(!distExists)("MCP tools over graph-it serve (E2E)", { timeout: 180_000 }, () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-tools-")));
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), "{}");
    fs.writeFileSync(path.join(tmpDir, "src/b.ts"), HELPER_SOURCE);
    fs.writeFileSync(
      path.join(tmpDir, "src/a.ts"),
      'import { helper as renamedHelper } from "./b";\nexport function run() { return renamedHelper(); }\n',
    );
    fs.writeFileSync(
      path.join(tmpDir, "src/calc.ts"),
      "export class Calculator {\n  compute(x: number) { return x * 2; }\n}\nexport class OtherCalculator {\n  compute(x: number) { return x * 3; }\n}\n",
    );
    fs.writeFileSync(path.join(tmpDir, "src/entry.ts"), 'import { run } from "./a"; export function main() { return run(); }');
    // Namespace member call (#498): must reach math.ts, never the decoy.
    fs.writeFileSync(path.join(tmpDir, "src/math.ts"), "export function add(a: number, b: number) { return a + b; }\n");
    fs.writeFileSync(path.join(tmpDir, "src/decoy.ts"), "export function add(a: number, b: number) { return 100 + a + b; }\n");
    fs.writeFileSync(
      path.join(tmpDir, "src/namespace.ts"),
      'import * as math from "./math";\nexport function namespaceCall() { return math.add(1, 2); }\n',
    );
    // find_decorators lists a decorated class (#867).
    fs.writeFileSync(path.join(tmpDir, "src/sealed.ts"), 'function Sealed() { return () => {}; }\n@Sealed() export class Box {}\n@Route("/users") export class Users {}\n');
    // check_architecture needs declared rules.
    fs.writeFileSync(
      path.join(tmpDir, "graphit.architecture.json"),
      JSON.stringify({ elements: { src: { path: "src/" } }, rules: [{ name: "no-cycles", noCycles: "units" }] }),
    );
    // review_pr diffs against a Git ref. Test-only fixture: git comes from PATH.
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...args], { cwd: tmpDir }); // NOSONAR
    git("init", "-q");
    git("add", ".");
    git("commit", "-q", "-m", "init");
  });

  afterAll(() => {
    // Windows releases a dead process's cwd with a delay.
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("selects one of two same-name methods through the MCP callback (#500)", async () => {
    const calc = path.join(tmpDir, "src/calc.ts");
    const { child, callTool } = await startMcpSession(DIST_ENTRY, tmpDir, tmpDir);
    try {
      const query = async (extra: Record<string, unknown>) =>
        JSON.parse((await callTool("graphitlive_query_call_graph", { filePath: calc, symbolName: "compute", direction: "callers", depth: 1, response_format: "json", ...extra })).content[0].text).data;

      const ambiguous = await query({});
      expect(ambiguous).toMatchObject({ symbol: null, reason: "ambiguous" });
      expect(ambiguous.candidates.map((c: { startLine: number }) => c.startLine)).toHaveLength(2);

      for (const candidate of ambiguous.candidates as Array<{ id: string; startLine: number }>) {
        expect((await query({ startLine: candidate.startLine })).symbol.id).toBe(candidate.id);
        const byId = await query({ symbolId: candidate.id });
        expect(byId.symbol.id).toBe(candidate.id);
      }
      expect(await query({ startLine: 99 })).toMatchObject({ symbol: null, reason: "stale_selector" });
    } finally {
      await closeSession(child);
    }
  });

  it("AC18.5 reports a binary .cs file once, capped, in get_index_status and not again under warmup (#886)", async () => {
    const csDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-skip-")));
    try {
      fs.writeFileSync(path.join(csDir, "App.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\" />\n");
      fs.writeFileSync(path.join(csDir, "A.cs"), "namespace N { public class A {} }\n");
      fs.writeFileSync(path.join(csDir, "Bin.cs"), "MZ\0\0garbage");
      const { child, callTool } = await startMcpSession(DIST_ENTRY, csDir, csDir);
      try {
        const status = JSON.parse((await callTool("graphitlive_get_index_status", { response_format: "json" })).content[0].text).data;
        expect(status.skippedFiles).toMatchObject({ count: 1, files: [{ file: "Bin.cs", reason: "binary (NUL bytes)" }] });
        expect(status.warmup).not.toHaveProperty("skippedFiles");
      } finally {
        await closeSession(child);
      }
    } finally {
      fs.rmSync(csDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  it("answers every listed tool without an unexpected error", async () => {
    const a = path.join(tmpDir, "src/a.ts");
    const b = path.join(tmpDir, "src/b.ts");
    // Ordered: set_workspace first, rebuild_index before the call graph tools.
    const calls: Record<string, Record<string, unknown>> = {
      graphitlive_set_workspace: { workspacePath: tmpDir },
      graphitlive_get_index_status: {},
      graphitlive_analyze_dependencies: { filePath: a },
      graphitlive_crawl_dependency_graph: { entryFile: a },
      graphitlive_find_referencing_files: { targetPath: b },
      graphitlive_verify_dependency_usage: { sourceFile: a, targetFile: b },
      graphitlive_resolve_module_path: { fromFile: a, moduleSpecifier: "./b" },
      graphitlive_invalidate_files: { filePaths: [a] },
      graphitlive_rebuild_index: {},
      graphitlive_get_symbol_graph: { filePath: a },
      graphitlive_find_unused_symbols: { filePath: b },
      graphitlive_trace_function_execution: { filePath: a, symbolName: "run" },
      graphitlive_analyze_breaking_changes: { filePath: b, oldContent: HELPER_SOURCE },
      graphitlive_review_pr: { baseRef: "HEAD" },
      graphitlive_get_impact_analysis: { filePath: b, symbolName: "helper" },
      graphitlive_generate_codemap: { filePath: a },
      graphitlive_query_call_graph: { filePath: b, symbolName: "helper" },
      graphitlive_scan_dead_code: {},
      graphitlive_graph_context: { question: "what calls helper" },
      graphitlive_explore_architecture: {},
      graphitlive_check_architecture: {},
      graphitlive_find_decorators: { decorator: "Sealed" },
      graphitlive_export_architecture_diagram: {},
      graphitlive_query_natural_language: { question: "what calls helper" },
      graphitlive_generate_wiki: { outputDir: "wiki" },
      graphitlive_get_session_stats: {},
    };
    const { child, request, callTool } = await startMcpSession(DIST_ENTRY, tmpDir, tmpDir);
    try {
      const listed = (await request("tools/list", {})).result as { tools: Array<{ name: string }> };
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(Object.keys(calls).sort());

      const failures: string[] = [];
      for (const [name, args] of Object.entries(calls)) {
        const result = await callTool(name, { ...args, response_format: "json" });
        if (!result || result.isError) failures.push(`${name}: ${result?.content?.[0]?.text ?? "no result"}`);
      }
      expect(failures).toEqual([]);

      const callersArgs = { filePath: b, symbolName: "helper", direction: "callers", depth: 2 };
      const callers = await callTool("graphitlive_query_call_graph", { ...callersArgs, response_format: "json" });
      expect(JSON.parse(callers.content[0].text).data).toMatchObject({
        totalCallers: 2, callers: expect.arrayContaining([expect.objectContaining({ sourceName: "run" }), expect.objectContaining({ sourceName: "main" })]),
      });
      const context = await callTool("graphitlive_graph_context", {
        mode: "path", from: { filePath: "src/entry.ts", symbolName: "main" },
        to: { filePath: "src/b.ts", symbolName: "helper" }, relations: ["CALLS"],
        directed: true, depth: 3, response_format: "json",
      });
      expect(JSON.parse(context.content[0].text).data.paths).toEqual([expect.objectContaining({ hops: 2 })]);

      const cli = execFileSync(process.execPath, [DIST_ENTRY, "tool", "query_call_graph", "--args", JSON.stringify(callersArgs), "--format", "json"],
        { cwd: tmpDir, encoding: "utf8", timeout: 30_000 });
      expect(JSON.parse(cli)).toMatchObject({ totalCallers: 2 });

      const namespaceArgs = { filePath: path.join(tmpDir, "src/namespace.ts"), symbolName: "namespaceCall", direction: "callees", depth: 1, relationTypes: ["CALLS"] };
      const callees = await callTool("graphitlive_query_call_graph", { ...namespaceArgs, response_format: "json" });
      expect(JSON.parse(callees.content[0].text).data.callees.map((c: { targetName: string; targetPath?: string }) => c.targetName)).toEqual(["add"]);
      const addCallers = await callTool("graphitlive_query_call_graph", {
        filePath: path.join(tmpDir, "src/math.ts"), symbolName: "add", direction: "callers", depth: 1, response_format: "json",
      });
      expect(JSON.parse(addCallers.content[0].text).data).toMatchObject({ totalCallers: 1, callers: [expect.objectContaining({ sourceName: "namespaceCall" })] });
      const decoyCallers = await callTool("graphitlive_query_call_graph", {
        filePath: path.join(tmpDir, "src/decoy.ts"), symbolName: "add", direction: "callers", depth: 1, response_format: "json",
      });
      expect(JSON.parse(decoyCallers.content[0].text).data).toMatchObject({ totalCallers: 0 });
      const cliCallees = execFileSync(process.execPath, [DIST_ENTRY, "tool", "query_call_graph", "--args", JSON.stringify(namespaceArgs), "--format", "json"],
        { cwd: tmpDir, encoding: "utf8", timeout: 30_000 });
      expect(JSON.parse(cliCallees)).toMatchObject({ callees: [expect.objectContaining({ targetName: "add" })] });

      // A placeholder oldContent cannot be compared and must not look like "no breaking change" (#260).
      const placeholder = await callTool("graphitlive_analyze_breaking_changes", {
        filePath: b,
        symbolName: "helper",
        oldContent: "PLACEHOLDER",
      });
      expect(placeholder.isError).toBe(true);
      expect(placeholder.content[0].text).toContain("Symbol 'helper' is not declared in oldContent; cannot compare.");

      // An intended failure must still be reported as one.
      const missing = await callTool("graphitlive_analyze_dependencies", { filePath: path.join(tmpDir, "src/missing.ts") });
      expect(missing.isError).toBe(true);

      expect(await closeSession(child)).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
});
