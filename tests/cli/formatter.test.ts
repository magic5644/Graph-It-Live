import { describe, expect, it } from "vitest";
import {
  CLI_OUTPUT_FORMATS,
  formatOutput,
  renderCliOutput,
} from "../../src/cli/formatter";
import { relativizeWorkspacePaths } from "../../src/shared/path";
import { sessionStats } from "../../src/shared/sessionStats";

// Sample data used across tests
const arrayData = [
  { file: "src/a.ts", deps: 2 },
  { file: "src/b.ts", deps: 3 },
];

const objectData = { state: "idle", filesIndexed: 42 };

describe("CLI_OUTPUT_FORMATS", () => {
  it("contains all expected formats", () => {
    expect(CLI_OUTPUT_FORMATS).toContain("text");
    expect(CLI_OUTPUT_FORMATS).toContain("json");
    expect(CLI_OUTPUT_FORMATS).toContain("toon");
    expect(CLI_OUTPUT_FORMATS).toContain("markdown");
    expect(CLI_OUTPUT_FORMATS).toContain("mermaid");
    expect(CLI_OUTPUT_FORMATS).toContain("csv");
  });

  it("leaves csv to graph-it architecture --matrix", () => {
    expect(() => formatOutput(objectData, "csv", "summary")).toThrow('Format "csv" is only produced by graph-it architecture --matrix.');
  });

  it("leaves svg to graph-it diagram", () => {
    expect(CLI_OUTPUT_FORMATS).toContain("svg");
    expect(() => formatOutput(objectData, "svg", "summary")).toThrow('Format "svg" is only produced by graph-it diagram.');
    expect(() => formatOutput(objectData, "diagram-spec", "architecture")).toThrow('Format "diagram-spec" is only produced by graph-it diagram');
  });
});

describe("formatOutput - json", () => {
  it("serializes object as pretty JSON", () => {
    const out = formatOutput(objectData, "json", "summary");
    expect(out).toBe(JSON.stringify(objectData, null, 2));
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("serializes array as pretty JSON", () => {
    const out = formatOutput(arrayData, "json", "summary");
    const parsed = JSON.parse(out) as unknown[];
    expect(parsed).toHaveLength(2);
  });
});

describe("formatOutput - text", () => {
  it("renders array items", () => {
    const out = formatOutput(arrayData, "text", "scan");
    expect(out).toContain("src/a.ts");
    expect(out).toContain("src/b.ts");
  });

  it("renders string directly", () => {
    const out = formatOutput("hello world", "text", "scan");
    expect(out).toBe("hello world");
  });

  it("renders plain object", () => {
    const out = formatOutput(objectData, "text", "summary");
    expect(out).toContain("filesIndexed");
    expect(out).toContain("42");
  });

  it("renders trace result as human-readable call chain", () => {
    const traceData = {
      rootSymbol: { id: "src/cli/index.ts:main", filePath: "/abs/src/cli/index.ts", relativePath: "src/cli/index.ts", symbolName: "main" },
      maxDepth: 10,
      callCount: 1,
      uniqueSymbolCount: 2,
      maxDepthReached: false,
      callChain: [
        { depth: 1, callerSymbolId: "/abs/src/cli/index.ts:main", calledSymbolId: "/abs/src/cli/index.ts:run", calledFilePath: "./index", resolvedFilePath: "/abs/src/cli/index.ts", resolvedRelativePath: "src/cli/index.ts" },
      ],
      visitedSymbols: ["/abs/src/cli/index.ts:main", "/abs/src/cli/index.ts:run"],
    };
    const out = formatOutput(traceData, "text", "trace");
    expect(out).toContain("Trace: src/cli/index.ts :: main");
    expect(out).toContain("calls: 1");
    expect(out).toContain("Call Chain:");
    expect(out).toContain("depth 1");
    expect(out).toContain("main \u2192 run");
    expect(out).not.toContain("[object Object]");
    expect(out).toContain("Visited Symbols:");
    expect(out).toContain("- main");
  });

  it("labels a traced reference and shows each line, never as a call", () => {
    const entry = (called: string, line?: number, relation?: string) => ({
      depth: 1, callerSymbolId: "/abs/src/Page.tsx:Page", calledSymbolId: `/abs/src/ui/Card.tsx:${called}`,
      calledFilePath: "./ui", resolvedFilePath: "/abs/src/ui/Card.tsx", resolvedRelativePath: "src/ui/Card.tsx",
      ...(line === undefined ? {} : { line }), ...(relation ? { relation } : {}),
    });
    const out = formatOutput({
      rootSymbol: { relativePath: "src/Page.tsx", symbolName: "Page" },
      callChain: [entry("Card", 14, "REFERENCES"), entry("useCounter", 11), entry("legacy")],
      visitedSymbols: [],
    }, "text", "trace");

    expect(out).toContain("Page \u2192 Card  (src/ui/Card.tsx)  line 14  [references]");
    expect(out).toContain("Page \u2192 useCounter  (src/ui/Card.tsx)  line 11\n");
    expect(out).toMatch(/Page \u2192 legacy {2}\(src\/ui\/Card\.tsx\)$/m);
  });

  it("renders architecture summary without dumping failure details", () => {
    const architectureData = {
      workspaceRoot: "/workspace",
      scannedFiles: 10,
      analyzedFiles: 10,
      skippedFiles: 2,
      nodeCount: 12,
      edgeCount: 18,
      nodes: [
        { relativePath: "src/index.ts", dependencyCount: 3, dependentCount: 7 },
        { relativePath: "src/utils.ts", dependencyCount: 1, dependentCount: 2 },
      ],
      failedFiles: [
        { relativePath: "src/bad.ts", reason: "Parse error: unexpected token" },
      ],
    };

    const out = formatOutput(architectureData, "text", "architecture");
    expect(out).toContain("Workspace Architecture");
    expect(out).toContain("skipped files: 2");
    expect(out).toContain("details available with --format json");
    expect(out).not.toContain("Parse error: unexpected token");
    expect(out).not.toContain("Largest communities");
  });

  it("lists the largest communities in text architecture output", () => {
    const node = (relativePath: string, communityKey: string) => ({ relativePath, communityKey });
    const out = formatOutput({
      workspaceRoot: "/repo",
      nodes: [
        node("src/a/x.ts", "src/a"), node("src/a/y.ts", "src/a"),
        node("src/b/z.ts", "src/b"), node("index.ts", ""),
      ],
    }, "text", "architecture");

    expect(out).toContain("Largest communities (2 total):\n  - src/a  files:2\n  - src/b  files:1");
  });
});

describe("formatOutput - toon", () => {
  it("produces toon header for array data", () => {
    const out = formatOutput(arrayData, "toon", "scan");
    expect(out).toMatch(/files\(file,deps\)/);
  });

  it("records a session stats entry on successful TOON conversion", () => {
    sessionStats.reset();
    formatOutput(arrayData, "toon", "architecture");
    const snapshot = sessionStats.snapshot();
    expect(snapshot.totals.calls).toBe(1);
    expect(snapshot.byTool["architecture"].calls).toBe(1);
    expect(snapshot.byTool["architecture"].jsonTokens).toBeGreaterThan(0);
    expect(snapshot.byTool["architecture"].toonTokens).toBeGreaterThan(0);
  });

  it("does not record session stats when falling back to JSON", () => {
    sessionStats.reset();
    formatOutput(objectData, "toon", "summary");
    expect(sessionStats.hasEntries()).toBe(false);
  });

  it("infers object name from caller and dependency keys", () => {
    const callers = formatOutput([{ caller: "main", line: 3 }], "toon", "callers");
    expect(callers).toMatch(/callers\(/);
    const deps = formatOutput([{ dependency: "lodash" }], "toon", "deps");
    expect(deps).toMatch(/dependencies\(/);
  });

  it("falls back to generic name for primitive arrays", () => {
    const out = formatOutput([1, 2, 3], "toon", "scan");
    // Primitive rows cannot be TOON-encoded; output falls back to JSON
    expect(() => JSON.parse(out)).not.toThrow();
  });

  it("produces toon rows for check-dependencies (nested outgoing/incoming), not a JSON fallback", () => {
    const dependencyData = {
      filePath: "/workspace/src/index.ts",
      relativePath: "src/index.ts",
      outgoing: {
        dependencyCount: 1,
        dependencies: [{ path: "src/utils.ts", relativePath: "src/utils.ts", type: "import", line: 1 }],
      },
      incoming: {
        referencingFileCount: 1,
        referencingFiles: [{ path: "src/app.ts", relativePath: "src/app.ts", type: "import", line: 2 }],
      },
    };

    const out = formatOutput(dependencyData, "toon", "check-dependencies");
    expect(out).toMatch(/dependencies\(direction,path/);
    expect(out).toContain("outgoing");
    expect(out).toContain("incoming");
    expect(out).not.toContain("Token Savings");
    // A JSON fallback would pretty-print with 2-space indented braces; TOON rows should not.
    expect(() => JSON.parse(out)).toThrow();
  });

  it("produces toon rows for explain (nested graph.nodes), not a JSON fallback", () => {
    const explainData = {
      filePath: "/workspace/src/index.ts",
      graph: {
        filePath: "/workspace/src/index.ts",
        nodes: [{ id: "src/index.ts:foo", name: "foo", kind: 13 }],
        edges: [],
        hasCycle: false,
      },
      language: "typescript",
      analysisTimeMs: 5,
    };

    const out = formatOutput(explainData, "toon", "explain");
    expect(out).not.toContain("Token Savings");
    expect(() => JSON.parse(out)).toThrow();
  });

  it("produces toon rows for check (unusedSymbols), not a JSON fallback", () => {
    const checkData = {
      filePath: "/workspace/src/index.ts",
      relativePath: "src/index.ts",
      unusedCount: 1,
      unusedSymbols: [{ name: "foo", kind: "FunctionDeclaration", line: 1, isExported: true }],
      totalExportedSymbols: 1,
      unusedPercentage: 100,
    };

    const out = formatOutput(checkData, "toon", "check");
    expect(out).not.toContain("Token Savings");
    expect(() => JSON.parse(out)).toThrow();
  });

  it("never prints undefined nested fields in the scalar header", () => {
    const out = formatOutput(
      { graph: { filePath: "src/a.ts", incomingEdges: undefined, nodes: [{ name: "run" }] } },
      "toon",
      "explain",
    );
    expect(out).not.toContain("undefined");
  });

  it("emits the scalar header for cycles with no confirmed cycles, not a JSON fallback", () => {
    const cyclesData = {
      filePath: "/workspace/src/index.ts",
      relativePath: "src/index.ts",
      cycleCount: 0,
      confirmedCycles: [],
    };

    const out = formatOutput(cyclesData, "toon", "cycles");
    expect(out).toBe("# filePath=src/index.ts cycleCount=0");
  });

  it("encodes the scope arrays of cycles, null entries included (#899)", () => {
    const out = formatOutput({
      filePath: "src/a.cs", cycleCount: 2, confirmedCycles: [["src/a.cs", "src/b.cs"], ["src/a.cs", "src/c.ts"]], cycleKinds: ["runtime", "runtime"],
      cycleScopes: ["intra-project", null], cycleProjects: [["src/P"], null], cycleUnownedFiles: [null, null],
      cycleProjectsTruncated: [false, false], intraProjectCycleCount: 1, crossProjectCycleCount: 0,
    }, "toon", "cycles");
    // One row per cycle, so the arrays stay index-aligned; a null entry is an empty row, never dropped.
    expect(out).toContain("cycleScopes(value)\n[intra-project]\n[]\n");
    expect(out).toContain("cycleProjects(value)\n[src/P]\n[]\n");
    expect(out).toContain("intraProjectCycleCount=1");
  });

  it("emits the scalar header for check with no unused symbols, not a JSON fallback", () => {
    const checkData = {
      filePath: "/workspace/src/index.ts",
      unusedCount: 0,
      unusedSymbols: [],
      totalExportedSymbols: 2,
    };

    const out = formatOutput(checkData, "toon", "check");
    expect(out).toBe("# filePath=/workspace/src/index.ts unusedCount=0 totalExportedSymbols=2");
  });
});

describe("formatOutput - markdown", () => {
  it("wraps output in fenced code blocks", () => {
    const out = formatOutput(objectData, "markdown", "summary");
    expect(out).toContain("```json");
    expect(out).toContain("```");
  });
});

describe("formatOutput - markdown candidates (#504)", () => {
  const miss = (reason: string, candidates: unknown[]) => ({ symbol: null, reason, candidates, callers: [] });
  const candidates = [
    { id: "/repo/src/service.ts:compute:3", startLine: 3 },
    { id: "/repo/src/service.ts:compute:7", startLine: 7 },
  ];

  it.each(["ambiguous", "stale_selector"])("lists %s candidates with relative ids", (reason) => {
    const out = formatOutput(miss(reason, candidates), "markdown", "tool", "/repo");
    expect(out).toContain(`**reason:** ${reason}`);
    expect(out).toContain("| src/service.ts:compute:3 | 3 |");
    expect(out).toContain("| src/service.ts:compute:7 | 7 |");
    expect(out.split("```json")[0]).not.toContain("/repo/");
  });

  it("states an empty candidate list", () => {
    const out = formatOutput(miss("ambiguous", []), "markdown", "tool", "/repo");
    expect(out).toContain("_No candidates._");
  });

  it("adds nothing when a symbol was selected", () => {
    const out = formatOutput({ symbol: { id: "a" }, candidates: [] }, "markdown", "tool", "/repo");
    expect(out).not.toContain("symbolId");
  });

  it("relativizes Windows ids", () => {
    const win = [{ id: String.raw`C:\repo\src\service.ts:compute:3`, startLine: 3 }];
    for (const root of [String.raw`C:\repo`, String.raw`c:\repo`]) {
      expect(formatOutput(miss("ambiguous", win), "markdown", "tool", root)).toContain("| src/service.ts:compute:3 | 3 |");
    }
  });

  it("escapes pipes in ids", () => {
    const out = formatOutput(miss("ambiguous", [{ id: "/repo/src/a|b.ts:fn:1", startLine: 1 }]), "markdown", "tool", "/repo");
    expect(out).toContain(String.raw`| src/a\|b.ts:fn:1 | 1 |`);
  });

  it("keeps absolute ids without a workspace root and marks malformed candidates", () => {
    const out = formatOutput(miss("not_found", [{ id: "/repo/a.ts:f:1", startLine: 1 }, null]), "markdown", "tool");
    expect(out).toContain("| /repo/a.ts:f:1 | 1 |");
    expect(out).toContain("| ? | ? |");
  });

  it.each([null, "text", [], { symbol: null, reason: 1, candidates: [] }, { symbol: null, reason: "ambiguous", candidates: "x" }])(
    "adds no candidate block for %j",
    (data) => {
      expect(formatOutput(data, "markdown", "tool", "/repo")).not.toContain("symbolId");
    },
  );
});

describe("formatOutput - mermaid", () => {
  it("generates graph from nodes/edges", () => {
    const graphData = {
      nodes: [{ id: "a", name: "a.ts" }, { id: "b", name: "b.ts" }],
      edges: [{ source: "a", target: "b" }],
    };
    const out = formatOutput(graphData, "mermaid", "path");
    expect(out).toContain("graph LR");
    expect(out).toContain("-->");
  });

  it("generates graph from callChain (trace result)", () => {
    const traceData = {
      rootSymbol: { id: "src/a.ts:main", filePath: "/abs/src/a.ts", relativePath: "src/a.ts", symbolName: "main" },
      maxDepth: 10,
      callCount: 1,
      uniqueSymbolCount: 2,
      maxDepthReached: false,
      callChain: [
        { depth: 1, callerSymbolId: "/abs/src/a.ts:main", calledSymbolId: "/abs/src/a.ts:helper", calledFilePath: "./a", resolvedFilePath: "/abs/src/a.ts", resolvedRelativePath: "src/a.ts" },
      ],
      visitedSymbols: ["/abs/src/a.ts:main", "/abs/src/a.ts:helper"],
    };
    const out = formatOutput(traceData, "mermaid", "trace", "/abs");
    expect(out).toBe([
      "graph TD",
      '  S0["main · src/a.ts"]',
      '  S1["helper · src/a.ts"]',
      "  S0 --> S1",
    ].join("\n"));
  });

  it("generates graph from check-dependencies result", () => {
    const dependencyData = {
      filePath: "/workspace/src/index.ts",
      relativePath: "src/index.ts",
      outgoing: {
        dependencyCount: 1,
        dependencies: [{ path: "src/utils.ts" }],
      },
      incoming: {
        referencingFileCount: 1,
        referencingFiles: [{ path: "src/app.ts" }],
      },
    };

    const out = formatOutput(dependencyData, "mermaid", "check-dependencies");
    expect(out).toContain("graph LR");
    expect(out).toContain("index.ts");
    expect(out).toContain("utils.ts");
    expect(out).toContain("app.ts");
    expect(out).toContain("--> ");
  });

  it("escapes < and > in a label so a C# generic is not read as an HTML tag (#886)", () => {
    const graph = { nodes: [{ id: "a", name: "MyApp.Repo<T>" }, { id: "b", name: "b.ts" }], edges: [{ source: "a", target: "b" }] };
    const out = formatOutput(graph, "mermaid", "path");
    expect(out).toContain("MyApp.Repo#lt;T#gt;");
    expect(out).not.toMatch(/Repo<T>/);
  });

  it("never splits an entity when a long label is cut", () => {
    const name = `${"x".repeat(118)}<T>`;
    const out = formatOutput({ nodes: [{ id: "a", name }, { id: "b", name: "b.ts" }], edges: [{ source: "a", target: "b" }] }, "mermaid", "path");
    const label = out.split("\n").find((line) => line.includes("xxxx")) ?? "";
    expect(label).toContain("#lt;…");
    expect(label.replace(/#[lg]t;/g, "")).not.toMatch(/[<>#]/);
  });

  it("exits 4 instead of drawing the keys of a payload with no graph", () => {
    expect(() => formatOutput(objectData, "mermaid", "summary")).toThrow(
      expect.objectContaining({ exitCode: 4, message: "This graph-it summary result has no graph to draw as --format mermaid: use text, json, toon or markdown." }),
    );
    expect(() => formatOutput("done", "mermaid", "scan")).toThrow(expect.objectContaining({ exitCode: 4 }));
  });

  it("draws the root alone for a trace with no call, and the file alone for a file with no dependency", () => {
    const trace = formatOutput({ rootSymbol: { symbolName: "main" }, callChain: [] }, "mermaid", "trace");
    expect(trace).toContain('S0["main"]');
    expect(trace).toContain("%% no call found from this symbol");
    const deps = formatOutput({ filePath: "/w/a.ts", relativePath: "a.ts", outgoing: { dependencies: [] }, incoming: { referencingFiles: [] } }, "mermaid", "check-dependencies");
    expect(deps).toContain("a.ts");
    expect(deps).toContain("%% no incoming or outgoing dependency");
  });

  it("refuses html, which only export and diagram write (exit 4)", () => {
    expect(() => formatOutput({}, "html", "summary")).toThrow(expect.objectContaining({ exitCode: 4 }));
  });

  it("keeps markdown free of a keys diagram when the payload has no graph", () => {
    const out = formatOutput(objectData, "markdown", "summary");
    expect(out).not.toContain("```mermaid");
    expect(out).toContain("```json");
  });

  it("strips control characters from Mermaid node labels", () => {
    const graphData = {
      nodes: [
        { id: "a", name: "a\nwith\nnewlines.ts" },
        { id: "b", name: "b\twith\ttabs.ts" },
      ],
      edges: [{ source: "a", target: "b" }],
    };
    const out = formatOutput(graphData, "mermaid", "path");
    // Raw newlines/tabs must not appear inside the quoted label strings
    // (the overall diagram has legitimate newlines between statements — that's fine).
    expect(out).not.toMatch(/"\w*\n\w*"/);  // no newline inside a quoted label
    expect(out).not.toContain("\t");
    expect(out).toContain("graph LR");
  });

  it("escapes double-quotes in Mermaid node labels", () => {
    const graphData = {
      nodes: [{ id: "a", name: 'he said "hello"' }],
      edges: [],
    };
    const out = formatOutput(graphData, "mermaid", "path");
    expect(out).not.toContain('"he said "');
    expect(out).toContain("he said 'hello'");
  });

  it('truncates oversized graph payloads with an explicit marker', () => {
    const nodes = Array.from({ length: 400 }, (_, i) => ({
      id: `node-${i}`,
      name: `node-${i}.ts`,
    }));
    const edges = Array.from({ length: 900 }, (_, i) => ({
      source: `node-${i % 399}`,
      target: `node-${(i + 1) % 399}`,
    }));

    const out = formatOutput({ nodes, edges }, 'mermaid', 'architecture');
    expect(out).toContain('graph LR');
    expect(out).toContain('more node(s)');
    expect(out).not.toContain('output truncated');
    expect(out.split('\n').length).toBeLessThanOrEqual(700);
  });

  it('truncates oversized dependency-check payloads silently within output budget', () => {
    const outgoing = Array.from({ length: 600 }, (_, i) => ({ path: `src/out-${i}.ts` }));
    const incoming = Array.from({ length: 650 }, (_, i) => ({ path: `src/in-${i}.ts` }));

    const out = formatOutput({
      filePath: '/workspace/src/index.ts',
      relativePath: 'src/index.ts',
      outgoing: { dependencyCount: outgoing.length, dependencies: outgoing },
      incoming: { referencingFileCount: incoming.length, referencingFiles: incoming },
    }, 'mermaid', 'check-dependencies');

    expect(out).toContain('graph LR');
    expect(out).not.toContain('output truncated');
    expect(out.split('\n').length).toBeLessThanOrEqual(700);
  });
});

describe("formatOutput - mermaid call chain (#265)", () => {
  const ROOT = "/ws";
  const chainOf = (...pairs: [string, string][]) => ({
    callChain: pairs.map(([callerSymbolId, calledSymbolId]) => ({ callerSymbolId, calledSymbolId })),
  });
  const edgeLines = (out: string) => out.split("\n").filter((line) => line.includes("-->"));
  // Resolves every edge back to the labels of its two nodes, so a diagram that
  // renders but depicts the wrong relationships still fails.
  const labelledEdges = (out: string) => {
    const labels = new Map<string, string>();
    for (const match of out.matchAll(/^ {2}(S\d+)\(?\["([^"]*)"\]/gm)) {
      labels.set(match[1], match[2]);
    }
    return edgeLines(out).map((line) => {
      const [from, to] = line.trim().split(" --> ");
      return `${labels.get(from)} -> ${labels.get(to)}`;
    });
  };

  const issueChain = chainOf(
    ["/ws/src/e.ts:entry", "/ws/src/a.ts:helper"],
    ["/ws/src/a.ts:helper", "/ws/src/x.ts:x"],
    ["/ws/src/e.ts:entry", "/ws/src/b.ts:helper"],
    ["/ws/src/b.ts:helper", "node:fs:readFileSync"],
    ["/ws/src/b.ts:helper", "/ws/src/b.ts:end"],
  );

  it("renders the issue reproduction exactly as expected", () => {
    expect(formatOutput(issueChain, "mermaid", "trace", ROOT)).toBe([
      "graph TD",
      '  S0["entry · src/e.ts"]',
      '  S1["helper · src/a.ts"]',
      '  S2["x · src/x.ts"]',
      '  S3["helper · src/b.ts"]',
      '  S4(["readFileSync · node:fs"]):::external',
      '  S5["end · src/b.ts"]',
      "  S0 --> S1",
      "  S1 --> S2",
      "  S0 --> S3",
      "  S3 --> S4",
      "  S3 --> S5",
      "  classDef external stroke-dasharray: 4 2",
    ].join("\n"));
  });

  it("keeps same-name symbols from different files as distinct nodes with the right edges", () => {
    expect(labelledEdges(formatOutput(issueChain, "mermaid", "trace", ROOT))).toEqual([
      "entry · src/e.ts -> helper · src/a.ts",
      "helper · src/a.ts -> x · src/x.ts",
      "entry · src/e.ts -> helper · src/b.ts",
      "helper · src/b.ts -> readFileSync · node:fs",
      "helper · src/b.ts -> end · src/b.ts",
    ]);
  });

  it("never emits a reserved word as a node id", () => {
    const out = formatOutput(
      chainOf(["/ws/a.ts:graph", "/ws/a.ts:end"], ["/ws/a.ts:end", "/ws/a.ts:subgraph"]),
      "mermaid",
      "trace",
      ROOT,
    );
    for (const line of edgeLines(out)) {
      expect(line).toMatch(/^\s+S\d+ --> S\d+$/);
    }
    expect(out).not.toMatch(/^\s+(end|graph|subgraph)\b/m);
  });

  it("keeps names that would collide after sanitizing as distinct nodes", () => {
    const out = formatOutput(chainOf(["/ws/a.ts:a$b", "/ws/a.ts:a_b"]), "mermaid", "trace", ROOT);
    expect(labelledEdges(out)).toEqual(["a$b · a.ts -> a_b · a.ts"]);
  });

  it("escapes quotes and line breaks in symbol labels", () => {
    const out = formatOutput(chainOf(['/ws/a.ts:say"hi"', "/ws/a.ts:line\nbreak"]), "mermaid", "trace", ROOT);
    expect(out).toContain(`S0["say'hi' · a.ts"]`);
    expect(out).toContain('S1["line break · a.ts"]');
  });

  it("does not expose the workspace root and marks only external symbols", () => {
    const out = formatOutput(issueChain, "mermaid", "trace", ROOT);
    expect(out).not.toContain("/ws/");
    expect(out.match(/:::external/g)).toHaveLength(1);
  });

  it("omits classDef when every symbol is local", () => {
    const out = formatOutput(chainOf(["/ws/a.ts:f", "/ws/a.ts:g"]), "mermaid", "trace", ROOT);
    expect(out).not.toContain("classDef");
  });

  it("handles Windows ids with backslashes and drive letters", () => {
    const out = formatOutput(
      chainOf(["C:\\ws\\src\\a.ts:helper", "C:\\ws\\src\\b.ts:helper"], ["C:\\ws\\src\\b.ts:helper", "lodash:map"]),
      "mermaid",
      "trace",
      "C:\\ws",
    );
    expect(labelledEdges(out)).toEqual(["helper · src/a.ts -> helper · src/b.ts", "helper · src/b.ts -> map · lodash"]);
    expect(out).toContain('S2(["map · lodash"]):::external');
    expect(out.toLowerCase()).not.toContain("c:");
  });

  it("keeps the normalized absolute path when no workspace root is given", () => {
    const out = formatOutput(chainOf(["/ws/a.ts:f", "bare"]), "mermaid", "trace");
    expect(out).toContain('S0["f · /ws/a.ts"]');
    expect(out).toContain('S1["bare"]');
  });

  it("deduplicates repeated edges", () => {
    const out = formatOutput(chainOf(["/ws/a.ts:f", "/ws/a.ts:g"], ["/ws/a.ts:f", "/ws/a.ts:g"]), "mermaid", "trace", ROOT);
    expect(edgeLines(out)).toEqual(["  S0 --> S1"]);
  });

  it("embeds the same block in markdown output", () => {
    const mermaid = formatOutput(issueChain, "mermaid", "trace", ROOT);
    const markdown = formatOutput(issueChain, "markdown", "trace", ROOT);
    expect(markdown).toContain("```mermaid\n" + mermaid + "\n```");
  });

  it("still marks call chain truncation", () => {
    const pairs = Array.from({ length: 510 }, (_, i): [string, string] => [`/ws/a.ts:f${i}`, `/ws/a.ts:g${i}`]);
    const out = formatOutput(chainOf(...pairs), "mermaid", "trace", ROOT);
    const lines = out.split("\n");
    // Unique nodes would push edges past the line cap: entries stop early instead.
    expect(lines.length).toBeLessThanOrEqual(700);
    expect(edgeLines(out).length).toBeGreaterThan(200);
    expect(lines.at(-1)).toMatch(/^%% call chain truncated \(\d+ hidden edge\(s\)\)$/);

    const short = Array.from({ length: 505 }, (_, i): [string, string] => ["/ws/a.ts:f", `/ws/a.ts:g${i % 3}`]);
    expect(formatOutput(chainOf(...short), "mermaid", "trace", ROOT)).toContain("%% call chain truncated (5 hidden edge(s))");
  });
});

describe("formatOutput - mermaid synthetic ids for other shapes (#265)", () => {
  it("uses synthetic ids for generic trace steps", () => {
    const out = formatOutput(
      { steps: [{ caller: "/ws/a.ts", callee: "end" }, { from: "end", to: "a$b" }, { from: "end", to: "a_b" }] },
      "mermaid",
      "trace",
      "/ws",
    );
    expect(out).toBe([
      "graph TD",
      '  S0["a.ts"]',
      '  S1["end"]',
      '  S2["a$b"]',
      '  S3["a_b"]',
      "  S0 --> S1",
      "  S1 --> S2",
      "  S1 --> S3",
    ].join("\n"));
  });

  it("marks generic trace truncation and keeps raw labels without a root", () => {
    const steps = Array.from({ length: 502 }, () => ({ caller: "/ws/a", callee: "/ws/b" }));
    const out = formatOutput({ trace: steps }, "mermaid", "trace");
    expect(out).toContain('S0["/ws/a"]');
    expect(out).toContain("%% trace truncated (2 hidden step(s))");
  });

  it("stops generic trace steps before node declarations push edges past the line cap", () => {
    const steps = Array.from({ length: 400 }, (_, i) => ({ caller: `c${i}`, callee: `d${i}` }));
    const lines = formatOutput({ trace: steps }, "mermaid", "trace").split("\n");
    expect(lines.length).toBeLessThanOrEqual(700);
    expect(lines.filter((line) => line.includes("-->")).length).toBeGreaterThan(200);
    expect(lines.at(-1)).toMatch(/^%% trace truncated \(\d+ hidden step\(s\)\)$/);
  });

  it("declares undeclared graph edge endpoints instead of using raw ids", () => {
    const out = formatOutput({ nodes: [{ id: "a", name: "a.ts" }], edges: [{ source: "a", target: "end" }] }, "mermaid", "path");
    expect(out).toContain('  N1["end"]');
    expect(out).toContain("  N0 --> N1");
  });

  it("keeps dependency-check paths that collide after sanitizing as distinct nodes", () => {
    const out = formatOutput({
      filePath: "/ws/src/index.ts",
      relativePath: "src/index.ts",
      outgoing: { dependencies: [{ path: "src/a-b.ts" }, { path: "src/a_b.ts" }, { path: "src/a-b.ts" }] },
      incoming: { referencingFiles: [{ path: "src/end" }] },
    }, "mermaid", "check-dependencies");
    expect(out).toBe([
      "graph LR",
      '  D0["index.ts"]',
      '  D1["a-b.ts"]',
      "  D0 --> D1",
      '  D2["a_b.ts"]',
      "  D0 --> D2",
      "  D0 --> D1",
      '  D3["end"]',
      "  D3 --> D0",
    ].join("\n"));
  });
});

describe("relativizeWorkspacePaths", () => {
  it.each(["/", "C:\\", "c:/", ""])("leaves the output alone for a filesystem root %j", (root) => {
    expect(relativizeWorkspacePaths("/repo/src/a.ts c:/x.ts", root)).toBe("/repo/src/a.ts c:/x.ts");
  });

  it("strips the workspace root from every occurrence", () => {
    const output = [
      "[/repo/src/a.ts:A:3,A,class,/repo/src/a.ts,3,0]",
      "[/repo/src/b.ts:B:9,B,class,/repo/src/b.ts,9,0]",
    ].join("\n");

    expect(relativizeWorkspacePaths(output, "/repo")).toBe(
      ["[src/a.ts:A:3,A,class,src/a.ts,3,0]", "[src/b.ts:B:9,B,class,src/b.ts,9,0]"].join("\n"),
    );
  });

  it("tolerates a trailing slash on the workspace root", () => {
    expect(relativizeWorkspacePaths("/repo/src/a.ts", "/repo/")).toBe("src/a.ts");
  });

  it("strips a Windows root in its normalized form", () => {
    // normalizePath lowercases the drive letter and uses forward slashes, which
    // is the form every indexed path is stored in.
    const output = "c:/work/repo/src/a.ts and c:/work/repo/src/b.ts";

    expect(relativizeWorkspacePaths(output, "C:\\work\\repo")).toBe(
      "src/a.ts and src/b.ts",
    );
  });

  it.each([
    ["native", String.raw`Path does not exist: C:\Users\RUNNER~1\Temp\ws\nope`, "Path does not exist: nope"],
    ["JSON-escaped", JSON.stringify({ filePath: String.raw`C:\Users\RUNNER~1\Temp\ws\src\a.ts` }), '{"filePath":"src/a.ts"}'],
    ["TOON row", String.raw`[Path does not exist: c:\users\runner~1\temp\ws\nope]`, "[Path does not exist: nope]"],
    ["symbol id", String.raw`C:\Users\RUNNER~1\Temp\ws\src\a.ts:A:3`, "src/a.ts:A:3"],
    ["root alone", String.raw`root C:\Users\RUNNER~1\Temp\ws, done`, "root ., done"],
  ])("strips a Windows root in its %s form", (_form, output, expected) => {
    expect(relativizeWorkspacePaths(output, String.raw`C:\Users\RUNNER~1\Temp\ws`)).toBe(expected);
  });

  it("keeps a sibling folder that shares the root prefix", () => {
    expect(relativizeWorkspacePaths("/repo-backup/a.ts /repo", "/repo")).toBe("/repo-backup/a.ts .");
  });

  it("leaves output without the workspace root untouched", () => {
    expect(relativizeWorkspacePaths("nothing to strip", "/repo")).toBe("nothing to strip");
  });

  it("returns the output unchanged for an empty workspace root", () => {
    expect(relativizeWorkspacePaths("/repo/src/a.ts", "")).toBe("/repo/src/a.ts");
  });

  it("does not strip a path that merely shares a prefix with the root", () => {
    // "/repo-backup" must survive when the root is "/repo".
    expect(relativizeWorkspacePaths("/repo-backup/src/a.ts", "/repo")).toBe(
      "/repo-backup/src/a.ts",
    );
  });

  it("writes the root itself as . (the toon workspaceRoot header), regex characters included (#767)", () => {
    expect(relativizeWorkspacePaths("workspaceRoot: /repo\nscannedFiles: 2", "/repo")).toBe("workspaceRoot: .\nscannedFiles: 2");
    expect(relativizeWorkspacePaths("root=/a/r.e+po,x", "/a/r.e+po")).toBe("root=.,x");
    expect(relativizeWorkspacePaths("/a/rXe+po", "/a/r.e+po")).toBe("/a/rXe+po");
    expect(relativizeWorkspacePaths("c:/work/repo", String.raw`C:\work\repo`)).toBe(".");
  });
});

describe("formatToon - multi-section payloads", () => {
  const graphPayload = {
    mode: "search",
    truncated: true,
    nextCursor: "abc123",
    nodes: [{ id: "n1", name: "alpha" }, { id: "n2", name: "beta" }],
    edges: [{ source: "n1", target: "n2", relation: "CALLS" }],
  };

  it("encodes every array, not just the first one found", () => {
    const out = formatOutput(graphPayload, "toon", "context");

    expect(out).toMatch(/^nodes\(id,name\)$/m);
    expect(out).toMatch(/^edges\(source,target,relation\)$/m);
    expect(out).toContain("[n1,n2,CALLS]");
  });

  it("starts each section on its own line", () => {
    const out = formatOutput(graphPayload, "toon", "context");
    const rowBeforeEdges = out.split("\n").find(line => line.startsWith("[n2,"));

    expect(rowBeforeEdges).toBe("[n2,beta]");
  });

  it("keeps scalar fields in a header comment", () => {
    const out = formatOutput(graphPayload, "toon", "context");

    // nextCursor is the handle for the next page; dropping it strands the caller.
    expect(out.split("\n")[0]).toBe("# mode=search truncated=true nextCursor=abc123");
  });

  it("measures savings against what it encoded, never against dropped content", () => {
    sessionStats.reset();
    const out = formatOutput(graphPayload, "toon", "context");
    const stats = sessionStats.snapshot().byTool["context"];

    // Encoding both sections cannot claim the savings of having dropped one.
    expect(out).not.toContain("Token Savings");
    expect(stats.jsonTokens).toBeGreaterThan(0);
    expect((stats.savings / stats.jsonTokens) * 100).toBeLessThan(80);
  });

  it("emits only the scalar header when there is no array to encode", () => {
    const out = formatOutput({ count: 3, truncated: false }, "toon", "stats");

    expect(out).toBe("# count=3 truncated=false");
  });

  it("still falls back to JSON when there is neither a row nor a scalar", () => {
    expect(formatOutput({ items: [] }, "toon", "stats")).toBe('{\n  "items": []\n}');
    expect(formatOutput([], "toon", "stats")).toBe("[]");
  });

  it("ignores empty arrays instead of emitting a bare header", () => {
    const out = formatOutput({ nodes: [{ id: "n1" }], edges: [] }, "toon", "context");

    expect(out).not.toContain("edges(");
  });
});

describe("renderCliOutput", () => {
  const row = "[/repo/src/a.ts:A:3,A,class,/repo/src/a.ts,3,0]";

  it("strips the workspace root from toon output", () => {
    expect(renderCliOutput(row, "toon", "/repo")).toBe("[src/a.ts:A:3,A,class,src/a.ts,3,0]\n");
  });

  it("makes json paths workspace-relative, like the MCP tools (#769)", () => {
    expect(renderCliOutput('{"filePath":"/repo/src/a.ts","root":"/repo"}', "json", "/repo")).toBe('{"filePath":"src/a.ts","root":"."}\n');
  });

  it("relativizes text, markdown and mermaid too, backslash roots included", () => {
    expect(renderCliOutput("/repo/src/a.ts `/repo/b.ts` | /repo", "markdown", "/repo")).toBe("src/a.ts `b.ts` | .\n");
    expect(renderCliOutput("`C:\\repo\\src\\b.ts` in C:/repo/x", "mermaid", "C:\\repo")).toBe("`src/b.ts` in x\n");
  });

  it("never writes a terminal or bidi control raw: json keeps the value, other formats show it (sec127)", () => {
    const name = "src/esc\u001B[31m\u009B2J\u202Ex\u{E0001}.ts";
    const json = renderCliOutput(JSON.stringify({ changedFiles: [name], note: "a\u200Bb" }), "json", "/repo");
    expect(JSON.parse(json)).toEqual({ changedFiles: [name], note: "a\u200Bb" });
    expect(json).not.toMatch(/[\u001B\u009B\u202E]/u);
    const text = renderCliOutput(`changedFiles: [${name}]\nline\ttab\r`, "text", "/repo");
    expect(text).toBe(String.raw`changedFiles: [src/esc\u{1B}[31m\u{9B}2J\u{202E}x\u{E0001}.ts]` + "\nline\ttab\\u{D}\n");
    expect(renderCliOutput("@\u200Bteam", "markdown", "/repo")).toBe("@\u200Bteam\n");
  });

  it("appends a trailing newline only when one is missing", () => {
    expect(renderCliOutput("done\n", "text", "/repo")).toBe("done\n");
    expect(renderCliOutput("done", "text", "/repo")).toBe("done\n");
  });
});

describe("check --unreferencedFiles markdown (#711)", () => {
  const result = {
    rootDir: "/repo",
    scannedFiles: 9,
    totalUnreferencedFiles: 2,
    byConfidence: { high: 0, medium: 1, low: 1 },
    unreferencedFiles: [
      { filePath: "/repo/src/a|b.ts", relativePath: "src/a|b.ts", exports: 0, confidence: "low", reasons: ["no-importer"] },
      { filePath: "/repo/src/t.ts", relativePath: "src/t.ts", exports: 2, confidence: "medium", reasons: ["test-only-use"], testImporters: ["tests/t.test.ts", "tests/u.test.ts"], tests: ["tests/t.test.ts"] },
      { filePath: "/repo/src/c.ts", relativePath: "src/c.ts", exports: 1, confidence: "low", reasons: ["cascade"], via: ["src/a|b.ts"] },
    ],
    truncated: false,
  };

  it("renders a table with workspace-relative paths and escaped pipes", () => {
    const md = formatOutput(result, "markdown", "check");
    expect(md).toContain("3 file(s) listed out of 9 scanned, 1 of them dead by cascade (only dead files import them): 1 low, 1 medium (only tests import them).");
    expect(md).toContain("| src/a\\|b.ts | 0 | low | no-importer |  |  |  |");
    expect(md).toContain("| src/t.ts | 2 | medium | test-only-use |  | tests/t.test.ts | tests/u.test.ts |");
    expect(md).toContain("| src/c.ts | 1 | low | cascade | src/a\\|b.ts |  |  |");
    expect(md).not.toContain("/repo/");
    expect(md).not.toContain("### Excluded");
  });

  it("reports a partial result, the hint, an empty list and the excluded files", () => {
    const md = formatOutput(
      { ...result, unreferencedFiles: [], truncated: true, filesBeyondLimit: 4, hint: "1 low-confidence item(s) not listed", excluded: [{ relativePath: "src/main.ts", reason: "declared:package.json#main" }] },
      "markdown",
      "check",
    );
    expect(md).toContain("**Partial result:** maxFiles left 4 file(s) unscanned.");
    expect(md).toContain("1 low-confidence item(s) not listed");
    expect(md).toContain("_No unreferenced file._");
    expect(md).toContain("| src/main.ts | declared:package.json#main |");
    expect(formatOutput({ ...result, excluded: [] }, "markdown", "check")).toContain("_None._");
  });

  it("says when imports resolve to no file, only when there are some (#774)", () => {
    const unresolvedImports = { count: 1, examples: [{ file: "src/loader.ts", specifier: "./gen" }], next: "Run the codegen." };
    const md = formatOutput({ ...result, unresolvedImports }, "markdown", "check");
    expect(md).toContain("**Unresolved imports:** 1 import of workspace files resolves to no file (e.g. src/loader.ts imports ./gen)");
    expect(formatOutput({ ...result, unresolvedImports: { count: 0, examples: [] } }, "markdown", "check")).not.toContain("Unresolved imports");
    expect(formatOutput(result, "markdown", "check")).not.toContain("Unresolved imports");
  });

  it("counts the generated files left out in the summary, only when there are some (#743)", () => {
    const note = "2 generated file(s) left out (a graphql-codegen config writes them).";
    expect(formatOutput({ ...result, generatedFiles: 2 }, "markdown", "check")).toContain(`1 medium (only tests import them). ${note}`);
    expect(formatOutput({ ...result, generatedFiles: 0 }, "markdown", "check")).not.toContain("generated file(s)");
  });
});

describe("formatOutput - toon keeps the nested lists of a review (#345)", () => {
  it("shows structure and architecture lists, not only structure.verdict", () => {
    const review = {
      changedFiles: ["a.ts"],
      architecture: { verdict: "unchanged", rules: [{ name: "rule-one", newViolations: 0 }] },
      structure: {
        verdict: "changed",
        warnings: ["a warning"],
        units: {
          items: [{ status: "RENAMED", key: "u/b" }],
          edges: [{ status: "ADDED", from: "u/a", to: "u/b" }],
          cycles: [{ status: "ADDED", members: ["u/a", "u/b"] }],
          movedFiles: [{ file: "b/x.ts", from: "u/a", to: "u/b" }],
        },
        groups: { items: [{ status: "ADDED", key: "g" }] },
      },
    };
    const out = formatOutput(review, "toon", "review-pr");
    for (const name of ["architecture.rules", "structure.warnings", "structure.units.items", "structure.units.edges", "structure.units.cycles", "structure.units.movedFiles", "structure.groups.items"]) {
      expect(out).toContain(`${name}(`);
    }
  });
});

describe("formatOutput - C# answers of graph-it tool (#913)", () => {
  const COMMAND = "graph-it tool query_call_graph --filePath 'Hub.cs' --symbolName 'Target' --direction callers --depth 1 --offset 1000";
  const cut = { dataSource: "call-graph", callCount: 1000, truncated: true, nextOffset: 1000, nextPageCommand: COMMAND };

  it("text names the cut and the command of the next page once, with no key dump of it", () => {
    const out = formatOutput(cut, "text", "tool");
    expect(out).toContain("Data source: call-graph");
    expect(out).toContain(`Relations past the first 1000 are not shown. Next page (POSIX shell, from the workspace root): ${COMMAND}`);
    expect(out).toContain("callCount: 1000");
    for (const key of ["truncated:", "nextOffset:", "nextPageCommand:", "dataSource:"]) expect(out).not.toContain(key);
  });

  it("markdown puts the command in a code span before the raw json, even when a backtick is in it", () => {
    const out = formatOutput({ ...cut, nextPageCommand: "graph-it tool x --symbolName 'a`b'" }, "markdown", "tool");
    expect(out).toContain("Next page (POSIX shell, from the workspace root): `` graph-it tool x --symbolName 'a`b' ``");
    expect(out.indexOf("Next page")).toBeLessThan(out.indexOf("```json"));
  });

  it("says nothing of a cut for an answer that is whole, in text and markdown", () => {
    for (const format of ["text", "markdown"] as const) {
      expect(formatOutput({ dataSource: "symbol-graph", callCount: 2 }, format, "tool")).not.toContain("not shown");
    }
  });

  it("lists the symbols a verify names and how many are not listed", () => {
    const verify = { isUsed: true, usedSymbolCount: 25, usedSymbols: ["Svc.cs:Svc", "Svc.cs:Svc.Run"], usedSymbolsOmitted: 23 };
    expect(formatOutput(verify, "text", "tool")).toContain("Used symbols (23 not listed): Svc.cs:Svc, Svc.cs:Svc.Run");
    expect(formatOutput(verify, "markdown", "tool")).toContain("Used symbols (23 not listed): ` Svc.cs:Svc `, ` Svc.cs:Svc.Run `");
    expect(formatOutput({ isUsed: true, usedSymbolCount: 1, usedSymbols: ["A.cs:A"] }, "text", "tool")).toContain("Used symbols: A.cs:A");
  });

  it("names the files the call graph could not index, five at most, instead of dumping the key", () => {
    const files = Array.from({ length: 7 }, (_, i) => ({ file: `f${i}.cs`, reason: "limit exceeded" }));
    const status = { callGraph: { indexed: 3, notIndexed: { count: 7, files } } };
    const named = (open: string, close: string) => Array.from({ length: 5 }, (_, i) => `f${i}.cs ${open}limit exceeded${close}`).join(", ");
    expect(formatOutput(status, "text", "tool")).toContain(`Call graph, files not indexed: 7: ${named("(", ")")}, and more`);
    expect(formatOutput(status, "markdown", "tool")).toContain(`Call graph, files not indexed: 7: ${named(String.raw`\(`, String.raw`\)`)}, and more`);
    expect(formatOutput(status, "text", "tool")).toContain("indexed: 3");
    expect(formatOutput(status, "text", "tool")).not.toContain("notIndexed");
  });

  it("leaves other commands' text and a callGraph without notIndexed untouched", () => {
    expect(formatOutput({ truncated: true, nextOffset: 5 }, "text", "scan")).toContain("truncated: true");
    expect(formatOutput({ callGraph: { indexed: 3 } }, "text", "tool")).toContain("indexed: 3");
  });
});
