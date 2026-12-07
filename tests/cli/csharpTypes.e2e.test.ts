/**
 * #886 on the built CLI: C# edges from declared types, warm runs equal to --reindex, and every failure case
 * of the user contract. Drives dist/graph-it.js against temp copies of tests/analyzer/fixtures/csharp-types.
 */
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { mapWithConcurrency } from "@/shared/concurrency";
import { CSHARP_FIXTURES, copyFixture, csFiles, removeCopies, writeFiles } from "../analyzer/csharpHarness";

const DIST_ENTRY = path.resolve(__dirname, "../../dist/graph-it.js");
const run = promisify(execFile);
const BINARY = "MZ\0\0\0ÿ￾\0\0garbage";
const byName = (a: string, b: string) => a.localeCompare(b);

interface Result {
  status: number | null;
  stdout: string;
  stderr: string;
}

const cli = (root: string, ...args: string[]): Result => {
  const result = spawnSync(process.execPath, [DIST_ENTRY, "-w", root, ...args], { encoding: "utf-8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr.replaceAll("\r", "\n") };
};

/** The workspace's edges as the CLI draws them: `source -> target`, sorted. */
const edgesOf = (root: string, ...flags: string[]): string[] => {
  const result = cli(root, "architecture", "--format", "json", ...flags);
  expect(result.status).toBe(0);
  const { edges } = JSON.parse(result.stdout) as { edges: Array<{ sourceRelative: string; targetRelative: string }> };
  return edges.map((edge) => `${edge.sourceRelative} -> ${edge.targetRelative}`).sort(byName);
};

afterEach(removeCopies);

describe.skipIf(!fs.existsSync(DIST_ENTRY))("CLI on C# types (#886)", { timeout: 120_000 }, () => {
  describe("failure cases", () => {
    it("AC18.1 exits 1 on an unknown file, naming the path and printing no graph", () => {
      const result = cli(copyFixture("broken"), "path", "Missing.cs");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("File not found: Missing.cs");
      expect(result.stdout).toBe("");
    });

    it("AC18.2 exits 5 on a file outside the workspace, saying so", () => {
      const result = cli(copyFixture("broken"), "path", __filename);
      expect(result.status).toBe(5);
      expect(result.stderr).toMatch(/resolves outside workspace/);
      expect(result.stdout).toBe("");
    });

    it("AC18.3 exits 1 on an unknown option and on an invalid value, pointing at the options", () => {
      const root = copyFixture("broken");
      const unknown = cli(root, "path", "A.cs", "--bogus");
      expect(unknown.status).toBe(1);
      expect(unknown.stderr).toContain("Unknown option --bogus for graph-it path. Run graph-it path --help for its options.");
      const invalid = cli(root, "path", "A.cs", "--maxDepth", "x");
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("--maxDepth must be an integer between 1 and 100");
    });

    it("AC18.4 parses a syntax error tolerantly: the uses before and after the error give edges", () => {
      const result = cli(copyFixture("broken"), "path", "Syn.cs", "--format", "json");
      expect(result.status).toBe(0);
      expect((JSON.parse(result.stdout) as { edges: Array<{ targetRelative: string }> }).edges.map((edge) => edge.targetRelative).sort(byName)).toEqual(["B.cs", "C.cs"]);
      expect(result.stderr).not.toContain("skipped");
    });

    it("AC18.5 counts a binary .cs file as skipped and names it, still graphs the others, and refuses it as an entry", () => {
      const root = copyFixture("broken");
      writeFiles(root, { "Bin.cs": BINARY });

      const graph = cli(root, "path", "A.cs", "--format", "json", "--reindex");
      expect(graph.status).toBe(0);
      expect(graph.stderr).toContain("Indexed 5/6 files");
      expect(graph.stderr).toMatch(/Warning: 1 file skipped, unreadable or binary: Bin\.cs \(binary \(NUL bytes\)\)/);
      expect(JSON.parse(graph.stdout)).toMatchObject({ edgeCount: 1 });

      const warm = cli(root, "scan");
      expect(warm.stderr).toContain("Bin.cs");
      expect(warm.stdout).toContain("indexedFiles: 5");
      // Listed once, capped, under skippedFiles; never again under warmup.
      const status = JSON.parse(cli(root, "scan", "--format", "json", "--reindex").stdout);
      expect(status.skippedFiles).toMatchObject({ count: 1, files: [{ file: "Bin.cs" }] });
      expect(status.warmup).not.toHaveProperty("skippedFiles");

      const entry = cli(root, "path", "Bin.cs");
      expect(entry.status).toBe(1);
      expect(entry.stderr).toContain("Bin.cs was skipped by the analysis");
      expect(entry.stdout).toBe("");
    });

    it("AC18.6 gives exit 0 and zero edges for .cs files declaring no type", () => {
      const root = copyFixture("no-declarations");
      const result = cli(root, "path", "Program.cs", "--format", "json");
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ nodeCount: 1, edgeCount: 0, edges: [] });
      expect(result.stderr).not.toContain("Warning");
    });
  });

  it("AC12.2 shows the module and the line of the first use in path-in, as JSON and as text", () => {
    const root = copyFixture("incremental");
    const json = cli(root, "path-in", "Models/User.cs", "--format", "json");
    expect(JSON.parse(json.stdout).referencingFiles).toMatchObject([{ relativePath: "Services/Svc.cs", module: "App.Models.User", line: 3 }]);
    const text = cli(root, "path-in", "Models/User.cs");
    expect(text.stdout).toMatch(/module: App\.Models\.User/);
    expect(text.stdout).toMatch(/line: 3/);
  });

  describe("warm run after a change equals --reindex (AC16.1, AC16.2)", () => {
    const steps: Array<[string, (root: string) => void]> = [
      ["edit: the type moves to a namespace Svc does not see", (root) => writeFiles(root, { "Models/User.cs": "namespace App.Elsewhere;\npublic class User { }\n" })],
      ["edit back", (root) => writeFiles(root, { "Models/User.cs": "namespace App.Models;\npublic class User { }\n" })],
      ["rename the file", (root) => fs.renameSync(path.join(root, "Models/User.cs"), path.join(root, "Models/Person.cs"))],
      ["AC16.2 create a declaration of the name Svc used as external", (root) => writeFiles(root, { "Widgets/Widget.cs": "namespace App.Services;\npublic class Widget { }\n" })],
      ["delete a declaring file", (root) => fs.rmSync(path.join(root, "Widgets/Widget.cs"))],
      ["add a global using", (root) => writeFiles(root, { "Globals.cs": "global using App.Models;\n" })],
      ["add a namesake", (root) => writeFiles(root, { "Models/Twin.cs": "namespace App.Models;\npublic class User { }\npublic class Person { }\n" })],
    ];

    it("gives the same edges as a cold index after every step", () => {
      const root = copyFixture("incremental");
      expect(cli(root, "scan").status).toBe(0);
      for (const [step, change] of steps) {
        change(root);
        const warm = edgesOf(root);
        const cold = edgesOf(root, "--reindex");
        expect(warm, step).toEqual(cold);
      }
      // The last step is not trivially empty.
      expect(edgesOf(root).length).toBeGreaterThan(0);
    });
  });

  it("AC21.1 draws, for every csharp-types fixture, the edges the main thread resolves", async () => {
    const names = fs.readdirSync(CSHARP_FIXTURES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    const verdicts = await mapWithConcurrency(names, 6, async (name) => {
      const root = copyFixture(name);
      const { stdout } = await run(process.execPath, [DIST_ENTRY, "-w", root, "architecture", "--format", "json"], { maxBuffer: 64 * 1024 * 1024 });
      const drawn = (JSON.parse(stdout) as { edges: Array<{ sourceRelative: string; targetRelative: string }> }).edges.map((edge) => `${edge.sourceRelative} -> ${edge.targetRelative}`).sort(byName);
      const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: false });
      try {
        const resolved = (await Promise.all(csFiles(root).map(async (file) => (await spider.analyze(path.join(root, file))).map((dep) => `${file} -> ${path.relative(root, dep.path).replaceAll("\\", "/")}`)))).flat().sort(byName);
        return JSON.stringify(drawn) === JSON.stringify(resolved) ? "" : `${name}: cli ${JSON.stringify(drawn)} != spider ${JSON.stringify(resolved)}`;
      } finally {
        await spider.dispose();
      }
    });
    const failures = verdicts.filter(Boolean);
    expect(failures).toEqual([]);
  });
});
