/**
 * #898 on the built CLI: undeclared and unused project references through `check-architecture` and
 * `architecture --level units`, one row per command x format (user-contract.md), the failure cases, and
 * a warm run over a truncated declarations cache that must equal --reindex after a .csproj edit.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { cli, csproj, DIST_ENTRY, workspaceFactory } from "./dotnetCli";

const workspace = workspaceFactory("graph-it-dotnet-refs-");

/** Web uses Core without a reference (undeclared) and declares Data nothing uses (unused). */
const WITH_FINDINGS = {
  "Core/Core.csproj": csproj(), "Core/A.cs": "namespace Core { public class A {} }\n",
  "Data/Data.csproj": csproj(), "Data/D.cs": "namespace Data { public class D {} }\n",
  "Web/Web.csproj": csproj(String.raw`..\Data\Data.csproj`), "Web/C.cs": "using Core;\nnamespace Web { public class C : A {} }\n",
};
const CONFIG = { "graphit.architecture.json": '{"elements":{"Core":{"path":"Core/"},"Data":{"path":"Data/"},"Web":{"path":"Web/"}},"rules":[{"name":"core-pure","from":"Core","forbid":["Web"],"severity":"error"}]}' };
const NO_FINDINGS = { ...WITH_FINDINGS, "Web/Web.csproj": csproj(String.raw`..\Core\Core.csproj`), "Web/C.cs": "using Core;\nnamespace Web { public class C : A {} }\n" };
const NO_DOTNET = { "package.json": '{"name":"x"}\n', "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n', "src/b.ts": "export const b = 1;\n", "graphit.architecture.json": '{"elements":{"s":{"path":"src/"}},"rules":[]}' };

/** What each format must contain for a workspace with findings. */
const EXPECTED: Record<string, RegExp[]> = {
  text: [/, 1 undeclared, 1 unused/, /Undeclared dependencies\n/, /Web → Core: 1 file pair, e\.g\. Web\/C\.cs → Core\/A\.cs:2/, /Unused project references\n/],
  markdown: [/### Undeclared dependencies/, /- `Web` → `Core`/, /### Unused project references/],
  json: [/"dotnetReferences": \{/, /"undeclared": \[/, /"unused": \[/],
  toon: [/dotnetReferences\.undeclared\(/, /dotnetReferences\.unused\(/],
  sarif: [/graph-it\/csharp-undeclared-dependency/, /"startLine": 2/, /graph-it\/csharp-unused-project-reference/],
};

describe.skipIf(!fs.existsSync(DIST_ENTRY))("CLI undeclared and unused project references (#898)", { timeout: 120_000 }, () => {
  describe.each(Object.entries(EXPECTED))("check-architecture --format %s", (format, patterns) => {
    it("lists the findings and exits 0", () => {
      const { status, stdout } = cli(workspace({ ...WITH_FINDINGS, ...CONFIG }), "--no-cache", "check-architecture", "--format", format);
      expect(status).toBe(0);
      for (const pattern of patterns) expect(stdout).toMatch(pattern);
    });

    it("says nothing about them when every reference is declared and used", () => {
      const { status, stdout } = cli(workspace({ ...NO_FINDINGS, ...CONFIG }), "--no-cache", "check-architecture", "--format", format);
      expect(status).toBe(0);
      expect(stdout).not.toMatch(/undeclared|Undeclared|csharp-/);
    });

    it("has no .NET key or section in a workspace with no .NET project", () => {
      const { status, stdout } = cli(workspace(NO_DOTNET), "--no-cache", "check-architecture", "--format", format);
      expect(status).toBe(0);
      expect(stdout).not.toMatch(/dotnetReferences|undeclared|Undeclared|csharp-/);
    });
  });

  describe.each(["text", "markdown", "json", "toon"])("architecture --level units --format %s", (format) => {
    it("shows the undeclared edge count and both finding lists", () => {
      const { status, stdout } = cli(workspace({ ...WITH_FINDINGS }), "--no-cache", "architecture", "--level", "units", "--format", format);
      expect(status).toBe(0);
      expect(stdout).toMatch(/[Uu]ndeclared/);
      expect(stdout).toMatch(/Unused project references|unused/);
    });
  });

  it("keeps the violations exit code (1) with findings present, and prints both", () => {
    const root = workspace({ ...WITH_FINDINGS, ...CONFIG, "Core/A.cs": "using Web;\nnamespace Core { public class A : C {} }\n" });
    const { status, stdout, stderr } = cli(root, "--no-cache", "check-architecture");
    expect(status).toBe(1);
    expect(stdout).toContain("FAILED");
    expect(stdout).toContain("Undeclared dependencies");
    expect(stderr).toContain("error violation(s)");
  });

  it("warns on a malformed .csproj and a .cs outside every project, draws no undeclared edge, exits 0", () => {
    const root = workspace({ ...WITH_FINDINGS, ...CONFIG, "Data/Data.csproj": "<Project><ItemGroup></Project>\n", "Loose/L.cs": "namespace Loose { public class L : Core.A {} }\n" });
    const { status, stdout } = cli(root, "--no-cache", "check-architecture", "--format", "json");
    expect(status).toBe(0);
    const json = JSON.parse(stdout) as { projectWarnings: Array<{ reason: string }>; dotnetReferences?: { undeclared: Array<{ sourceProject: string }> } };
    expect(json.projectWarnings.map((warning) => warning.reason).join("\n")).toMatch(/malformed \.csproj[^]*belong to no project/);
    expect(json.dotnetReferences?.undeclared.map((item) => item.sourceProject) ?? []).not.toContain("Loose");
  });

  it("gives a warm run on a truncated declarations cache the edges of --reindex after a .csproj edit", () => {
    const root = workspace({ ...WITH_FINDINGS, ...CONFIG });
    const json = (...flags: string[]) => cli(root, ...flags, "check-architecture", "--format", "json").stdout.replaceAll(/"indexedAt": "[^"]+"/g, '"indexedAt": "T"');
    expect(JSON.parse(json()).dotnetReferences.undeclared).toHaveLength(1);
    const declarations = path.join(root, ".graph-it", "cache", "declarations.json");
    fs.writeFileSync(declarations, fs.readFileSync(declarations, "utf-8").slice(0, 40));
    // Web now declares Core: the finding goes away; the stale cache must not keep it.
    fs.writeFileSync(path.join(root, "Web/Web.csproj"), csproj(String.raw`..\Data\Data.csproj`, String.raw`..\Core\Core.csproj`));
    const warm = json();
    expect(JSON.parse(warm).dotnetReferences?.undeclared ?? []).toHaveLength(0);
    expect(json("--reindex")).toBe(warm);
    expect(json("--no-cache")).toBe(warm);
  });
});
