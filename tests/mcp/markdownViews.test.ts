import { describe, expect, it } from "vitest";
import { MARKDOWN_VIEW_TOOLS, code, renderToolMarkdown } from "../../src/mcp/markdownViews";
import { toolSchemas } from "../../src/mcp/types";

describe("markdown views (#769)", () => {
  it("gives every MCP tool its own report", () => {
    const tools = [...Object.keys(toolSchemas), "get_session_stats"];
    expect(tools.filter((tool) => !MARKDOWN_VIEW_TOOLS.includes(tool))).toEqual([]);
  });

  it("renders a report for empty data without throwing, and nothing for an unknown tool", () => {
    for (const tool of MARKDOWN_VIEW_TOOLS) {
      expect(renderToolMarkdown(`graphitlive_${tool}`, {})).toMatch(/^# /);
    }
    expect(renderToolMarkdown("graphitlive_nope", {})).toBeUndefined();
    expect(renderToolMarkdown("graphitlive_analyze_dependencies", null)).toBeUndefined();
  });

  it("lists a call graph's candidates when the name is ambiguous", () => {
    const text = renderToolMarkdown("graphitlive_query_call_graph", {
      symbol: null,
      reason: "ambiguous",
      candidates: [{ id: "a.ts:f:1", name: "f", type: "function", startLine: 1, endLine: 2 }],
    });
    expect(text).toContain("# Call graph: ambiguous");
    expect(text).toContain("| a.ts:f:1 | f | function | 1 | 2 |");
  });

  it("flattens dead-code entries into one row per unused export, and says when graph_context found nothing", () => {
    const dead = renderToolMarkdown("graphitlive_scan_dead_code", {
      scopePath: ".",
      entries: [{ filePath: "a.ts", unusedSymbols: [{ name: "x", kind: "Function", line: 3, confidence: "high" }] }],
    });
    expect(dead).toContain("| a.ts | x | Function | 3 | high |");
    expect(renderToolMarkdown("graphitlive_graph_context", { mode: "search", nodes: [] })).toContain("_No node matches the request._");
  });

  it.each(["graphitlive_find_unused_symbols", "graphitlive_scan_dead_code"])("%s shows the hint (#1002)", (tool) => {
    const hint = "Python: a use through a module attribute (`package.module.name`) may be missed";
    expect(renderToolMarkdown(tool, { filePath: "lib.py", scopePath: ".", hint })).toContain(hint);
  });

  it("lists graph_context limitations (#912)", () => {
    const text = renderToolMarkdown("graphitlive_graph_context", { mode: "impact", nodes: [], limitations: ["Dependents of Logger not loaded: limit"] });
    expect(text).toContain("## Limitations (1)");
    expect(text).toContain("- Dependents of Logger not loaded: limit");
  });

  it("says when imports resolve to no file, with examples, in the index status and the dead-code scan (#774)", () => {
    const unresolvedImports = {
      count: 3,
      examples: [{ file: "src/loader.ts", specifier: "./gen" }],
      excludedCount: 1,
      excludedExamples: [{ file: "src/b.ts", specifier: "./ignored" }],
      caseMismatchCount: 1,
      caseMismatchExamples: [{ file: "src/c.ts", specifier: "./Users", existing: "src/users.ts" }],
      next: "Run the codegen.",
    };
    for (const tool of ["graphitlive_get_index_status", "graphitlive_scan_dead_code"]) {
      const text = renderToolMarkdown(tool, { scopePath: ".", unresolvedImports });
      expect(text).toContain("**Unresolved imports: 3 resolving to no file, 1 to a file excluded from the analysis, 1 differing only in letter case from a file, 0 matching a file not analyzed.** Files they would import may be listed as unused. Run the codegen.");
      expect(text).toContain("| src/loader.ts | ./gen |");
      expect(text).toContain("## Excluded import examples (1)");
      expect(text).toContain("| src/c.ts | ./Users | src/users.ts |");
      expect(renderToolMarkdown(tool, { scopePath: ".", unresolvedImports: { count: 0, examples: [], excludedCount: 0, excludedExamples: [] } })).not.toContain("Unresolved");
    }
  });

  it("shows a skipped file name as typed: no link, image, mention or HTML starts from it", () => {
    const warning = "1 file skipped: a](http://x)![i](y)@bob<b>.cs (unreadable).";
    const text = renderToolMarkdown("graphitlive_get_index_status", { scopePath: ".", skippedFiles: { count: 1, warning, files: [] } }) ?? "";
    const escaped = String.raw`- Skipped files: 1 file skipped: a\]\(http://x\)\!\[i\]\(y\)@` + "\u200B" + String.raw`bob\<b\>.cs`;
    expect(text).toContain(escaped);
    expect(text).not.toMatch(/(?<!\\)[\][()]|@(?!\u200B)/);
  });

  it("reports ambiguous C# type names and escapes angle brackets in table cells (#886)", () => {
    const text = renderToolMarkdown("graphitlive_get_index_status", {
      scopePath: ".",
      unresolvedImports: {
        count: 0, examples: [], excludedCount: 0, excludedExamples: [],
        ambiguousCount: 1,
        ambiguousExamples: [{ file: "src/Use.cs", specifier: "MyApp.Repo<T> | A.U", name: "U", line: 4, candidates: ["A.U", "B.U"] }],
        next: "Qualify the name.",
      },
    });
    expect(text).toContain("1 naming a type declared in several places");
    expect(text).toContain("## Ambiguous type examples (1)");
    expect(text).toContain("| src/Use.cs | MyApp.Repo\\<T\\> \\| A.U | U | 4 |");
  });

  it("names the declaring files of one full name, and keeps old reports as they were (#886)", () => {
    const render = (example: object) => renderToolMarkdown("graphitlive_get_index_status", {
      scopePath: ".",
      unresolvedImports: { count: 0, examples: [], excludedCount: 0, excludedExamples: [], ambiguousCount: 1, ambiguousExamples: [example], next: "x" },
    });
    const base = { file: "UseD.cs", specifier: "D.Dup", name: "Dup", line: 1, candidates: ["D.Dup"] };
    expect(render({ ...base, candidateFiles: ["D1.cs", "D2.cs"] })).toContain("| UseD.cs | D.Dup | Dup | 1 | D.Dup in D1.cs, D2.cs |");
    expect(render(base)).toContain("| UseD.cs | D.Dup | Dup | 1 | D.Dup |");
  });

  it("lists files outside any project: examples, the left-out count, nothing when absent (#898)", () => {
    const examples = ["a", "b", "c", "d", "e"].map((x) => ({ file: `${x}.cs`, reason: "below no .csproj" }));
    const text = renderToolMarkdown("graphitlive_get_index_status", { scopePath: ".", filesOutsideProjects: { count: 8, examples } }) ?? "";
    expect(text).toContain("- C# files outside any project: 8");
    expect(text).toContain("| e.cs | below no .csproj |");
    expect(text).toContain("3 more not shown: run graph-it check-architecture to list them all.");
    expect(renderToolMarkdown("graphitlive_get_index_status", { scopePath: "." })).not.toContain("outside any project");
    expect(renderToolMarkdown("graphitlive_get_index_status", { scopePath: ".", filesOutsideProjects: { count: 0, examples: [] } })).toContain("- C# files outside any project: 0");
  });

  it("renders undeclared references with the example pair and its line when known (#898)", () => {
    const base = { sourceProject: "A", targetProject: "B", declaredIn: "A/A.csproj", fileEdgeCount: 1, confidence: "high" };
    const render = (example: object) => renderToolMarkdown("graphitlive_explore_architecture", { view: "units", dotnetReferences: { undeclared: [{ ...base, example }], unused: [] } }) ?? "";
    expect(render({ source: "A/x.cs", target: "B/y.cs", line: 3 })).toContain("| A/x.cs -\\> B/y.cs:3 |");
    expect(render({ source: "A/x.cs", target: "B/y.cs" })).toContain("| A/x.cs -\\> B/y.cs |");
  });

  it("sizes a code fence past the backtick runs of the markup", () => {
    const text = renderToolMarkdown("graphitlive_export_architecture_diagram", { format: "diagram-spec", markup: "```x```" });
    expect(text).toContain("````json\n```x```\n````");
  });

  it("keeps a heading on one line and a diagram fence multi-line", () => {
    const workspace = renderToolMarkdown("graphitlive_set_workspace", { workspaceName: "evil\n# Injected", message: "ok" });
    expect(workspace).toContain("# Workspace evil # Injected");
    const diagram = renderToolMarkdown("graphitlive_export_architecture_diagram", { format: "mermaid", markup: "flowchart LR\n  a --> b" });
    expect(diagram).toContain("flowchart LR\n  a --> b");
  });

  it("shows the units' source, config warnings, evidence and rules as the CLI tables do (#776)", () => {
    const check = { name: "a", kind: "forbid", severity: "error", checkedPairs: 1, violations: 1, newViolations: 1, verdict: "violated" };
    const text = renderToolMarkdown("graphitlive_explore_architecture", {
      view: "units",
      unitsFrom: "elements",
      configFile: "graphit.architecture.json",
      configWarnings: ['$.roles["src"]: matches no unit'],
      units: [
        { key: "cli", name: "cli", folder: "src/cli", layer: 1, role: "application", confidence: "inferred", evidence: [{ role: "application", detail: "package.json bin" }], fileCount: 3, rules: [check] },
        { key: "shared", name: "shared", folder: "src/shared", layer: 0, role: "library", confidence: "declared", evidence: [], fileCount: 1 },
      ],
      unitEdges: [{ from: "cli", to: "shared", fileEdgeCount: 2, kind: "down", rules: [check], ruleVerdict: "violated" }],
      rules: [{ name: "a", kind: "forbid", severity: "error", violations: 1, newViolations: 1, elementPairs: [] }],
    }) ?? "";
    expect(text).toContain("- Units from: declared elements of graphit.architecture.json");
    expect(text).toContain('## Config warnings (1)\n\n- $.roles["src"]: matches no unit');
    expect(text).toContain("| key | name | folder | layer | role | evidence | fileCount | rules |");
    expect(text).toContain("| cli | cli | src/cli | 1 | application | package.json bin | 3 | a violated |");
    expect(text).toContain("| shared | shared | src/shared | 0 | library | declared | 1 |");
    expect(text).toContain("| cli | shared | 2 | down | violated | a violated |");
    expect(text).toContain("## Rules (1)");
    expect(renderToolMarkdown("graphitlive_explore_architecture", { unitsFrom: "manifests", units: [] })).toContain("- Units from: detected projects");
    expect(renderToolMarkdown("graphitlive_explore_architecture", { units: [] })).not.toContain("Units from");
  });
});

describe("code()", () => {
  it("wraps a value in one inline code span that a table cell cannot split", () => {
    expect(code("a`b")).toBe("`a'b`");
    expect(code("a|b")).toBe("`a\\|b`");
    expect(code("a\nb")).toBe("`a b`");
    expect(code({ k: 1 })).toBe('`{"k":1}`');
    expect(code(undefined)).toBe("``");
  });
});

describe("find_decorators markdown view", () => {
  it("shows the identity reason and what a row leaves out", () => {
    const markdown = renderToolMarkdown("graphitlive_find_decorators", {
      total: 1, returned: 1,
      applications: [{
        file: "src/a.ts", decorator: "Gone", target: "class", declaration: "A", decoratorLocation: { line: 3 },
        identity: { kind: "unresolved", module: null, reason: 'module "./gone" not found' },
        arguments: [{ text: "1" }], argumentsTruncated: true, argumentCount: 22,
      }],
    });

    expect(markdown).toContain("| `src/a.ts` | 3 | `@Gone` | class | `A` | unresolved: `module \"./gone\" not found` | `1` (+21 not read) |");
  });
});

describe("find_decorators markdown view, C# attributes (#924)", () => {
  it("shows name = value, name: value, resolvedType and escapes pipes", () => {
    const markdown = renderToolMarkdown("graphitlive_find_decorators", {
      total: 1, returned: 1,
      applications: [{
        file: "src/Api.cs", decorator: "Authorize", target: "class", declaration: "Api", decoratorLocation: { line: 2 },
        identity: { kind: "imported", module: "src/Auth.cs", resolvedType: "Ns.AuthorizeAttribute", reason: "project scope not checked" },
        arguments: [{ text: '"a|b"', name: "Roles", nameKind: "property" }, { text: "typeof(Api)", status: "resolved" }, { text: "1", name: "scope", nameKind: "parameter" }],
      }],
    });

    expect(markdown).toContain('imported `src/Auth.cs` `Ns.AuthorizeAttribute`: `project scope not checked`');
    expect(markdown).toContain('`Roles = "a\\|b", typeof(Api), scope: 1`');
  });
});

describe("find_decorators check markdown view (#868)", () => {
  const declaration = { file: "src/a.ts", target: "method", name: "run|x", className: "A`B", line: 3, column: 5 };
  const check = (overrides: Record<string, unknown> = {}) => renderToolMarkdown("graphitlive_find_decorators", {
    status: "fail",
    counts: { checked: 3, satisfied: 0, satisfiedByClass: 1, missing: 1, incomplete: 1 },
    total: 2, returned: 2, truncated: false, nextOffset: null,
    missing: [declaration],
    incomplete: [{ ...declaration, name: "go", reason: "unresolved-identity", decorators: ["Auth"] }],
    incompleteFiles: { count: 1, first: [{ path: "src/b.ts", reason: "parse-error", detail: "syntax error at line 2" }] },
    skippedFiles: { count: 0, byExtension: [] },
    satisfiedByClass: { count: 1, first: [{ ...declaration, name: "byClass" }] },
    unusedExclusions: ["Nope"],
    ...overrides,
  }) ?? "";

  it("shows the verdict, counts, missing and incomplete declarations with source names in code spans", () => {
    const markdown = check();

    expect(markdown).toMatch(/^# Decorator check: fail\n/);
    expect(markdown).toContain("- Missing: 1");
    expect(markdown).toContain("## Missing (1)");
    expect(markdown).toContain("| `src/a.ts` | 3:5 | method | `A'B.run\\|x` |");
    expect(markdown).toContain("| `src/a.ts` | 3:5 | method | `A'B.go` | unresolved-identity | `@Auth` |");
    expect(markdown).toContain("- `src/b.ts`: parse-error (`syntax error at line 2`)");
    expect(markdown).toContain("## Satisfied by class (1)");
    expect(markdown).toContain("- Unused exclusions: `Nope`");
    expect(markdown.split("\n").at(-1)).toBe("1 declaration and 1 file could not be checked (see incomplete).");
  });

  it("#925: shows the base class or file an incomplete C# declaration depends on, and the limitations", () => {
    const markdown = check({
      incomplete: [{ ...declaration, name: "go", reason: "base-class", via: "App.Base", decorators: [] }],
      limitations: ["2 missing C# declarations may have a base class outside the workspace."],
    });

    expect(markdown).toContain("| base-class (via `App.Base`) |");
    expect(markdown).toContain("## Limitations\n\n- 2 missing C# declarations may have a base class outside the workspace.");
  });

  it("#925: renders no limitations section when there is none", () => {
    expect(check()).not.toContain("## Limitations");
  });

  it("names the next page and drops empty sections", () => {
    const markdown = check({ status: "pass", missing: [], incomplete: [], nextOffset: 2, satisfiedByClass: { count: 0, first: [] }, incompleteFiles: { count: 0, first: [] } });

    expect(markdown).not.toContain("## Missing");
    expect(markdown).not.toContain("## Satisfied by class");
    expect(markdown).toContain("_Next page: offset 2._");
  });
});

describe("markdown views of an unverified symbol (#995)", () => {
  it.each([
    ["get_impact_analysis", { summary: "'helper' is not verified.", impactedItems: [] }, "'helper' is not verified."],
    ["trace_function_execution", { note: "Its callees were not verified.", callChain: [] }, "Its callees were not verified."],
  ])("%s prints it", (tool, data, sentence) => {
    expect(renderToolMarkdown(`graphitlive_${tool}`, data)).toContain(sentence);
  });
});
