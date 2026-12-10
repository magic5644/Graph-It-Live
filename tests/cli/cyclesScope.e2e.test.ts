/**
 * #899 on the built CLI: `cycles` tells the cycles inside one project from the cross-project ones.
 * One row per format (user-contract.md) on a .NET fixture holding both, the failure cases, a workspace
 * with no .NET project (no scope field), and warm == --reindex.
 */
import * as fs from "node:fs";
import { describe, expect, it } from "vitest";
import { cli, csproj, DIST_ENTRY, workspaceFactory } from "./dotnetCli";

const workspace = workspaceFactory("graph-it-cycles-scope-");

/** App/A.cs closes A<->B inside App (legal in C#) and A<->XA across App and X (project references both ways). */
const MIXED = {
  "App/App.csproj": csproj(String.raw`..\X\X.csproj`),
  "App/A.cs": "using X;\nnamespace App { public class A { public B b; public XA x; } }\n",
  "App/B.cs": "namespace App { public class B { public A a; } }\n",
  "X/X.csproj": csproj(String.raw`..\App\App.csproj`),
  "X/XA.cs": "using App;\nnamespace X { public class XA { public A a; } }\n",
};
const INTRA_ONLY = { ...MIXED, "X/X.csproj": csproj(), "X/XA.cs": "namespace X { public class XA {} }\n" };
const TS_ONLY = { "package.json": '{"name":"x"}\n', "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n', "src/b.ts": 'import { a } from "./a";\nexport const b = a;\n' };
const run = (root: string, ...args: string[]) => cli(root, "--no-cache", "cycles", "App/A.cs", ...args);

describe.skipIf(!fs.existsSync(DIST_ENTRY))("CLI cycles scope (#899)", { timeout: 120_000 }, () => {
  it("text: one tagged line per cycle and a summary naming both kinds", () => {
    const { status, stdout } = run(workspace(MIXED), "--format", "text");
    expect(status).toBe(0);
    expect(stdout).toMatch(/^App\/A\.cs: 2 cycles: 1 intra-project \(legal in C#\), 1 cross-project$/m);
    expect(stdout).toContain("App/A.cs -> App/B.cs -> App/A.cs  [runtime, intra-project: App]");
    expect(stdout).toContain("[runtime, cross-project: App, X]");
  });

  it("text: never says 0 cycles when only intra-project cycles exist", () => {
    const { status, stdout } = run(workspace(INTRA_ONLY), "--format", "text");
    expect(status).toBe(0);
    expect(stdout).toContain("App/A.cs: 0 cross-project cycles, 1 intra-project (legal in C#)");
    expect(stdout).not.toMatch(/: 0 cycles/);
  });

  it("json: aligned scope arrays and the counts over the cycles through the file", () => {
    const { status, stdout } = run(workspace(MIXED), "--format", "json");
    expect(status).toBe(0);
    const out = JSON.parse(stdout);
    expect(out.cycleCount).toBe(2);
    expect([...out.cycleScopes].sort()).toEqual(["cross-project", "intra-project"]);
    expect(out.cycleProjects).toHaveLength(2);
    expect(out.intraProjectCycleCount).toBe(1);
    expect(out.crossProjectCycleCount).toBe(1);
    expect(out.cycleUnownedFiles).toEqual([null, null]);
  });

  it("toon: carries the scope fields, null entries included", () => {
    const { status, stdout } = run(workspace(MIXED), "--format", "toon");
    expect(status).toBe(0);
    expect(stdout).toMatch(/intraProjectCycleCount=1/);
    expect(stdout).toMatch(/cross-project/);
    expect(stdout).toMatch(/intra-project/);
  });

  it.each(["text", "json", "toon"])("%s: a workspace with no .NET project has no scope field", (format) => {
    const { status, stdout } = cli(workspace(TS_ONLY), "--no-cache", "cycles", "src/a.ts", "--format", format);
    expect(status).toBe(0);
    expect(stdout).not.toMatch(/cycleScopes|cycleProjects|intra-project|cross-project|IntraProject|CrossProject/);
    expect(stdout).toMatch(/cycleCount"?[=:] ?1/);
  });

  it("warm run equals --reindex", () => {
    const root = workspace(MIXED);
    cli(root, "cycles", "App/A.cs", "--format", "json");
    const warm = cli(root, "cycles", "App/A.cs", "--format", "json").stdout;
    expect(cli(root, "cycles", "App/A.cs", "--format", "json", "--reindex").stdout).toBe(warm);
  });

  describe.each(["text", "json", "toon"])("failure cases, --format %s", (format) => {
    it("unknown option: names it, exit 1", () => {
      const { status, stderr } = run(workspace(MIXED), "--format", format, "--bogus");
      expect(status).toBe(1);
      expect(stderr).toContain("Unknown option --bogus");
    });

    it("invalid value: names it, exit 1", () => {
      const { status, stderr } = run(workspace(MIXED), "--format");
      expect(status).toBe(1);
      expect(stderr).toContain("--format needs a value");
    });

    it("missing target: names the file, exit 1", () => {
      const { status, stderr } = cli(workspace(MIXED), "--no-cache", "cycles", "App/Nope.cs", "--format", format);
      expect(status).toBe(1);
      expect(stderr).toContain("File not found: App/Nope.cs.");
    });

    it("target outside the workspace: exit 5", () => {
      const { status, stderr } = cli(workspace(MIXED), "--no-cache", "cycles", "../outside.cs", "--format", format);
      expect(status).toBe(5);
      expect(stderr).toContain("resolves outside workspace");
    });
  });
});
