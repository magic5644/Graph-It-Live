import { describe, expect, it } from "vitest";
import type { WorkspaceArchitectureCheck } from "@/analyzer/architecture/architectureRules";
import { renderCheckArchitectureMarkdown, renderCheckArchitectureText } from "@/cli/commands/checkArchitectureReport";

// Pure renderers of graph-it check-architecture; the acme workspace goldens live in
// tests/analyzer/architecture/architectureRulesGolden.test.ts.
function check(overrides: Partial<WorkspaceArchitectureCheck> = {}): WorkspaceArchitectureCheck {
  return {
    configFile: "graphit.architecture.json",
    context: { communityMode: "path", revision: "r1", graphKind: "imports", scope: "workspace", exclusions: "", truncated: false, failedFiles: 0, baseline: false },
    passed: true,
    totals: { files: 2, unmatchedFiles: 0, rules: 1, brokenRules: 0, violations: 0, newViolations: 0, errors: 0, newErrors: 0, warnings: 0, resolved: 0 },
    rules: [{ name: "layers", kind: "forbid", severity: "error", reason: undefined, violations: 0, newViolations: 0, elementPairs: [] }],
    violations: [],
    resolved: [],
    unmatchedFiles: [],
    configWarnings: [],
    ...overrides,
  } as WorkspaceArchitectureCheck;
}

const failing = () => check({
  passed: false,
  totals: { files: 2, unmatchedFiles: 1, rules: 1, brokenRules: 1, violations: 1, newViolations: 1, errors: 1, newErrors: 1, warnings: 0, resolved: 0 },
  rules: [{ name: "ui|core", kind: "forbid", severity: "error", reason: "UI calls\nthe API.", violations: 1, newViolations: 1, elementPairs: [] }],
  violations: [{ rule: "ui|core", severity: "error", source: String.raw`src\ui\a|b.ts`, target: String.raw`src\core\x.ts`, line: 3, from: "ui", to: "core", new: true }],
  resolved: [{ rule: "old*rule", source: "a``b.ts", target: "c.ts" }],
  unmatchedFiles: ["scripts\\we`ird.ts"],
  configWarnings: ['element "legacy": path "old/" matches no file'],
});

describe("check-architecture text report", () => {
  it("passes with 0 violations: verdict and rules table only", () => {
    expect(renderCheckArchitectureText(check())).toBe([
      "PASSED: 0 new error violations (config graphit.architecture.json, no baseline)",
      "2 files, 0 unmatched; 0 violations (0 new, 0 accepted): 0 errors, 0 warnings; 0 resolved",
      "",
      "Rules",
      "  Rule    Kind    Severity  Violations  New",
      "  layers  forbid  error     0           0",
    ].join("\n"));
  });

  it("says when no rule is declared and when the analysis is partial", () => {
    const text = renderCheckArchitectureText(check({
      rules: [],
      context: { ...check().context, truncated: true, failedFiles: 1 },
    }));
    expect(text).toContain("Rules\n  No rules.");
    expect(text).toContain("Partial analysis: file limit reached, 1 file failed to parse");
  });

  it("normalizes Windows paths, lists unmatched files and config warnings", () => {
    const text = renderCheckArchitectureText(failing());
    expect(text).toContain("  ui|core (error): UI calls the API.\n    src/ui/a|b.ts:3 → src/core/x.ts");
    expect(text).toContain("Unmatched files\n  No element selects them: no rule checks them.\n  scripts/we`ird.ts");
    expect(text).toContain('Config warnings\n  element "legacy": path "old/" matches no file');
    expect(text).not.toContain("\\");
  });

  it("prints the context with --verbose", () => {
    expect(renderCheckArchitectureText(check(), true)).toContain("Context\n  communityMode: path\n  revision: r1");
  });
});

describe("check-architecture markdown report", () => {
  it("passes with 0 violations: heading, verdict and a GitHub table, no diagram", () => {
    expect(renderCheckArchitectureMarkdown(check())).toBe([
      "## Architecture check: PASSED",
      "",
      "0 new error violations (config graphit.architecture.json, no baseline).",
      "",
      "2 files, 0 unmatched; 0 violations (0 new, 0 accepted): 0 errors, 0 warnings; 0 resolved.",
      "",
      "| Rule | Kind | Severity | Violations | New |",
      "| --- | --- | --- | ---: | ---: |",
      "| `layers` | forbid | error | 0 | 0 |",
    ].join("\n"));
  });

  it("escapes | in table cells, keeps config text on one line, shows names and paths as code", () => {
    const markdown = renderCheckArchitectureMarkdown(failing());
    expect(markdown).toContain(String.raw`| ${"`"}ui\|core${"`"} | forbid | error | 1 | 1 |`);
    expect(markdown).toContain("#### `ui|core` (error)\n\nUI calls the API.\n\n- `src/ui/a|b.ts:3` → `src/core/x.ts`");
    expect(markdown).toContain("- `` scripts/we`ird.ts ``");
    expect(markdown).toContain("- ``` a``b.ts ``` → `c.ts` (`old*rule`)");
    expect(markdown).toContain('### Config warnings\n\n- element "legacy": path "old/" matches no file');
    expect(markdown).not.toMatch(/graph (TD|LR)|```mermaid/);
  });

  it("says when no rule is declared", () => {
    expect(renderCheckArchitectureMarkdown(check({ rules: [] }))).toContain("\nNo rules.");
  });
});

describe("check-architecture: type-only cycles (#745)", () => {
  it("marks a noCycles violation of a type-only cycle, never a runtime one", () => {
    const report = check({
      passed: false,
      totals: { files: 4, unmatchedFiles: 0, rules: 1, brokenRules: 1, violations: 2, newViolations: 2, errors: 1, newErrors: 1, warnings: 1, resolved: 0 },
      rules: [{ name: "no-cycles", kind: "noCycles", severity: "error", reason: undefined, violations: 2, newViolations: 2, elementPairs: [] }],
      violations: [
        { rule: "no-cycles", severity: "warning", source: "a/user.ts", target: "b/role.ts", line: 1, from: "a", to: "b", cycle: "type-only", new: true },
        { rule: "no-cycles", severity: "error", source: "c/order.ts", target: "d/line.ts", line: 1, from: "c", to: "d", cycle: "runtime", new: true },
      ],
    });
    const text = renderCheckArchitectureText(report);
    expect(text).toContain("a/user.ts:1 → b/role.ts (type-only cycle)");
    expect(text).toMatch(/c\/order\.ts:1 → d\/line\.ts$/m);
    expect(renderCheckArchitectureMarkdown(report)).toContain("(type-only cycle)");
  });
});

describe("check-architecture project file warnings (#894)", () => {
  const warned = () => ({
    ...check(),
    projectWarnings: [
      { file: "src/A/A.csproj", reason: "malformed .csproj (unclosed <ItemGroup> at line 3); the project is skipped. Fix the XML or exclude the file." },
      { file: "S.sln", reason: "project B\\B.csproj not found; no unit is drawn for it.\nFix the path." },
    ],
  });

  it("counts them in the summary and lists them in a section; the verdict stays PASSED", () => {
    const text = renderCheckArchitectureText(warned());
    expect(text).toMatch(/^PASSED: /);
    expect(text).toContain("0 resolved, 2 project file warnings\n");
    expect(text).toContain("Project file warnings\n  Skipped or partly read: warnings never fail the check.\n  src/A/A.csproj: malformed .csproj");
  });

  it("says one project file warning in the singular", () => {
    const one = { ...warned(), projectWarnings: warned().projectWarnings.slice(0, 1) };
    expect(renderCheckArchitectureText(one)).toContain(", 1 project file warning\n");
  });

  it("renders the markdown section on one line per warning", () => {
    const markdown = renderCheckArchitectureMarkdown(warned());
    expect(markdown).toContain("### Project file warnings");
    expect(markdown).toContain(String.raw`- ${"`S.sln`"}: project B\\B.csproj not found; no unit is drawn for it. Fix the path.`);
  });

  it("prints nothing about them when there is none: output identical to a check without the field", () => {
    expect(renderCheckArchitectureText({ ...check(), projectWarnings: [] })).toBe(renderCheckArchitectureText(check()));
    expect(renderCheckArchitectureMarkdown({ ...check(), projectWarnings: [] })).toBe(renderCheckArchitectureMarkdown(check()));
    expect(renderCheckArchitectureText(check())).not.toContain("project file");
  });
});

describe("check-architecture project file warnings: text from files (#894)", () => {
  const hostile = {
    ...check(),
    projectWarnings: [
      { file: "::warning::pwn|`x`.csproj", reason: "see [click](https://evil.example) ![i](https://evil.example/i.png) @octocat <img src=x>\nnext" },
    ],
  };

  it("keeps the file in a code span and the reason literal in markdown", () => {
    const line = renderCheckArchitectureMarkdown(hostile).split("\n").find((candidate) => candidate.includes("warning::pwn")) ?? "";
    expect(line.startsWith("- ``")).toBe(true);
    expect(line).toContain(String.raw`\[click\]\(https://evil.example\)`);
    expect(line).toContain(String.raw`\!\[i\]`);
    expect(line).toContain("@\u200Boctocat");
    expect(line).toContain(String.raw`\<img src=x\>`);
    expect(line).not.toContain("\n");
  });

  it("never starts a text line with ::", () => {
    for (const line of renderCheckArchitectureText(hostile).split("\n")) expect(line.trimStart().startsWith("::")).toBe(false);
    expect(renderCheckArchitectureText(hostile)).toContain(": :warning::pwn");
  });
});

describe("check-architecture .NET reference sections (#898)", () => {
  const dotnetReferences = {
    undeclared: [
      { sourceProject: "Web", targetProject: "Core", declaredIn: "Web/Web.csproj", fileEdgeCount: 2, example: { source: "Web/C.cs", target: "Core/A.cs", line: 4 }, confidence: "high" as const },
      { sourceProject: "Api|x", targetProject: "Core", declaredIn: "Api\\Api.csproj", fileEdgeCount: 1, example: { source: "Api/P.cs", target: "Core/A.cs" }, confidence: "medium" as const },
    ],
    unused: [{ sourceProject: "Web", targetProject: "Data", declaredIn: "Web/Web.csproj", confidence: "low" as const }],
  };

  it("counts them in the summary and lists both sections in text, with no :line when the edge has none", () => {
    const text = renderCheckArchitectureText({ ...check(), dotnetReferences });
    expect(text).toContain("0 resolved, 2 undeclared, 1 unused");
    expect(text).toContain("Web → Core: 2 file pairs, e.g. Web/C.cs → Core/A.cs:4; add a ProjectReference in Web/Web.csproj (high confidence)");
    expect(text).toContain("Api|x → Core: 1 file pair, e.g. Api/P.cs → Core/A.cs; add a ProjectReference in Api\\Api.csproj (medium confidence)");
    expect(text).toContain("Unused project references\n  Low confidence, never fails the check");
    expect(text).toContain("Web → Data: declared in Web/Web.csproj (low confidence)");
  });

  it("renders markdown code spans and the same sections", () => {
    const markdown = renderCheckArchitectureMarkdown({ ...check(), dotnetReferences });
    expect(markdown).toContain("### Undeclared dependencies");
    expect(markdown).toContain("- `Web` → `Core`: 2 file pairs, e.g. `Web/C.cs` → `Core/A.cs:4`;");
    expect(markdown).toContain("### Unused project references");
  });

  it("prints nothing about them when the check has none or only one kind", () => {
    expect(renderCheckArchitectureText(check())).not.toMatch(/undeclared|Undeclared|Unused/);
    const onlyUnused = renderCheckArchitectureText({ ...check(), dotnetReferences: { undeclared: [], unused: dotnetReferences.unused } });
    expect(onlyUnused).toContain("0 undeclared, 1 unused");
    expect(onlyUnused).not.toContain("Undeclared dependencies");
  });

  it("writes control characters of a project name visibly: one line, no command, no ANSI", () => {
    const evil = "A\n::error::pwn\u001B[31m";
    const hostile = { sourceProject: evil, targetProject: evil, declaredIn: evil, fileEdgeCount: 1, example: { source: evil, target: evil }, confidence: "high" as const };
    const text = renderCheckArchitectureText({ ...check(), dotnetReferences: { undeclared: [hostile], unused: [hostile] } });
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/\u001B/);
    expect(text.split("\n").some((line) => line.trimStart().startsWith("::"))).toBe(false);
    expect(text).toContain(String.raw`A\u{A}::error::pwn\u{1B}[31m`);
    expect(renderCheckArchitectureMarkdown({ ...check(), dotnetReferences: { undeclared: [hostile], unused: [] } })).not.toMatch(/\u001B|\n::error/);
  });

  it("caps each list at 50 with a '... N more' line in text and markdown", () => {
    const many = Array.from({ length: 53 }, (_, index) => ({ sourceProject: `P${index}`, targetProject: "T", declaredIn: "x.csproj", fileEdgeCount: 1, example: { source: "a", target: "b" }, confidence: "high" as const }));
    const unused = many.map(({ sourceProject, targetProject, declaredIn, confidence }) => ({ sourceProject, targetProject, declaredIn, confidence }));
    for (const out of [renderCheckArchitectureText({ ...check(), dotnetReferences: { undeclared: many, unused } }), renderCheckArchitectureMarkdown({ ...check(), dotnetReferences: { undeclared: many, unused } })]) {
      expect(out).toContain("P49");
      expect(out).not.toContain("P50");
      expect(out.match(/… 3 more/g)).toHaveLength(2);
    }
  });
});

