import { countBigWalks } from "../../analyzer/callgraph/bigWalkCounter";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerState } from "../../../src/mcp/shared/state";
import { executeCrawlDependencyGraph } from "../../../src/mcp/tools/graph";
import {
  MAX_REPORTED_CYCLES,
  MAX_REPORTED_CYCLE_FILES,
  buildCycleScopeFields,
  findCircularDependencies,
} from "../../../src/mcp/shared/helpers";
import { renderToolMarkdown } from "../../../src/mcp/markdownViews";
import { MAX_SCOPE_WARNINGS, scopeWarnings } from "../../../src/mcp/shared/helpers";
import { formatToolResponse } from "../../../src/mcp/responseFormatter";
import { createSuccessResponse } from "../../../src/mcp/types";
import { mcpToolDescription } from "../../../src/mcp/toolDescriptions";
import { normalizePath } from "../../../src/shared/path";

const root = path.resolve("/ws");
const f = (name: string) => normalizePath(path.join(root, name));
const pair = (a: string, b: string) => [
  { source: a, target: b },
  { source: b, target: a },
];

function setup(nodes: string[], edges: { source: string; target: string }[], owners: Record<string, string[]> | undefined, unreadable: { file: string; reason: string }[] = []) {
  workerState.spider = {
    getUnreadableProjects: () => unreadable,
    getSkippedFiles: () => [],
    crawl: vi.fn(async () => ({ nodes, edges })),
    getFileOwners: vi.fn(() => owners),
  } as never;
  workerState.parser = {} as never;
  workerState.resolver = {} as never;
  workerState.config = { rootDir: root, excludeNodeModules: false, maxDepth: 3 } as never;
  workerState.isReady = true;
}

describe("crawl_dependency_graph cycle scopes (#899)", () => {
  beforeEach(() => {
    vi.spyOn(process, "cwd").mockReturnValue(root);
  });
  afterEach(() => {
    workerState.reset();
    vi.restoreAllMocks();
  });

  const csFiles = ["a1", "a2", "b1", "b2", "c1", "c2"].map((n) => f(`${n}.cs`));
  const [a1, a2, b1, b2, c1, c2] = csFiles;
  const csOwners = { [a1]: ["src/A"], [a2]: ["src/A"], [b1]: ["src/A"], [b2]: ["src/B"], [c1]: [], [c2]: ["src/A"] };
  const csEdges = [...pair(a1, a2), ...pair(b1, b2), ...pair(c1, c2)];

  it("counts the cycles through the entry exactly on the raw edges when the listing is bounded: containment never counts", async () => {
    const hub = f("lib.rs");
    const spokes = Array.from({ length: 2001 }, (_, i) => f(`s${i}.rs`));
    const child = f("child.rs");
    const edges = [
      ...spokes.flatMap((spoke) => pair(hub, spoke)),
      { source: hub, target: child, relationType: "containment" },
      { source: child, target: hub },
    ];
    setup([hub, ...spokes, child], edges, undefined);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: hub });

    expect(result.cyclesTruncated).toBe(true);
    expect(result.cycleCount).toBe(2001);
    expect(result.entryCycleCount).toBe(2001);
  });

  it("has no entryCycleCount when every cycle is listed", async () => {
    setup(csFiles, csEdges, csOwners);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: a1 });

    expect(result.cyclesTruncated).toBeUndefined();
    expect(result).not.toHaveProperty("entryCycleCount");
  });

  it("scores intra, cross and unowned cycles, with whole-crawl counts", async () => {
    setup(csFiles, csEdges, csOwners);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: a1 });

    expect(result.cycleScopes).toEqual(["intra-project", "cross-project", "unowned"]);
    expect(result.cycleProjects).toEqual([["src/A"], ["src/A", "src/B"], []]);
    expect(result.cycleUnownedFiles).toEqual([null, null, ["c1.cs"]]);
    expect(result.cycleProjectsTruncated).toEqual([false, false, false]);
    expect(result).toMatchObject({ intraProjectCycleCount: 1, crossProjectCycleCount: 2 });
    expect(result.cycleScopesTruncated).toBeUndefined();
  });

  it("keeps every scope array aligned with circularDependencies on each page", async () => {
    setup(csFiles, csEdges, csOwners);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const pages = [await executeCrawlDependencyGraph({ entryFile: a1, limit: 2 })];
    while (pages.at(-1)!.nextOffset !== undefined) {
      pages.push(await executeCrawlDependencyGraph({ entryFile: a1, limit: 2, offset: pages.at(-1)!.nextOffset }));
    }

    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      const n = page.circularDependencies.length;
      for (const key of ["cycleKinds", "cycleScopes", "cycleProjects", "cycleUnownedFiles", "cycleProjectsTruncated"] as const) {
        expect(page[key]).toHaveLength(n);
      }
    }
    expect(pages.flatMap((p) => p.cycleScopes!)).toEqual(["intra-project", "cross-project", "unowned"]);
    expect(pages.flatMap((p) => p.cycleUnownedFiles!)).toEqual([null, null, ["c1.cs"]]);
    expect(pages.at(-1)).toMatchObject({ intraProjectCycleCount: 1, crossProjectCycleCount: 2 });
  });

  it("adds no scope field when there is no .NET project (byte-identical shape)", async () => {
    const [x, y] = [f("x.ts"), f("y.ts")];
    setup([x, y], pair(x, y), undefined);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: x });

    expect(Object.keys(result).sort()).toEqual(
      ["circularDependencies", "cycleCount", "cycleKinds", "edgeCount", "edges", "entryFile", "maxDepth", "nodeCount", "nodes", "truncated"],
    );
  });

  it("keeps the scope fields for a pure TS cycle in a .NET workspace (F3: independent of other files)", async () => {
    const [x, y, z] = [f("x.ts"), f("y.ts"), f("z.cs")];
    setup([x, y, z], pair(x, y), { [z]: ["src/A"] });
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: x });

    expect(result.cycleCount).toBe(1);
    expect(result).toMatchObject({ cycleScopes: [null], intraProjectCycleCount: 0, crossProjectCycleCount: 0 });
  });

  it("keeps the scope fields, empty, when a .NET workspace has no cycle", async () => {
    const z = f("z.cs");
    setup([z], [], { [z]: ["src/A"] });
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: z });

    expect(result).toMatchObject({ cycleScopes: [], cycleProjects: [], intraProjectCycleCount: 0 });
  });

  it("words a file below an unreadable .csproj and exposes the sanitized warning (F1)", async () => {
    setup(csFiles, pair(a1, c1), { [a1]: ["src/A"], [c1]: [] }, [{ file: "d.csproj", reason: "malformed .csproj\u001b[31m" }]);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: a1 });

    expect(result.cycleUnownedReasons).toEqual([["unreadable-csproj"]]);
    expect(result.cycleScopeWarnings).toEqual(["d.csproj: malformed .csproj\uFFFD[31m"]);
  });

  it("names a file with more than 32 owners as such (N1)", async () => {
    setup([a1, c1], pair(a1, c1), { [a1]: ["src/A"], [c1]: Array.from({ length: 33 }, (_, i) => `p${i}`) });
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    expect((await executeCrawlDependencyGraph({ entryFile: a1 })).cycleUnownedReasons).toEqual([["too-many-owners"]]);
  });

  it("bounds the scope names of one page (N3) and flags the cut cycles", async () => {
    const many = Array.from({ length: 50 }, (_, i) => `src/P${i}`);
    const files = Array.from({ length: 41 }, (_, i) => [f(`a${i}.cs`), f(`b${i}.cs`)]);
    const owners: Record<string, string[]> = {};
    for (const [a, b] of files) {
      owners[a] = many.slice(0, 25);
      owners[b] = many.slice(25);
    }
    setup(files.flat(), files.flatMap(([a, b]) => pair(a, b)), owners);
    vi.spyOn(await import("../../../src/shared/pathSecurity"), "validateFileExists").mockResolvedValue(undefined);

    const result = await executeCrawlDependencyGraph({ entryFile: files[0][0] });

    const named = result.cycleProjects!.reduce((sum, list) => sum + (list?.length ?? 0), 0);
    expect(named).toBeLessThanOrEqual(2000);
    expect(result.cycleProjectsTruncated!.filter(Boolean)).toHaveLength(1);
    expect(result.cycleScopes).toHaveLength(41);
  });
});

describe("buildCycleScopeFields", () => {
  it("caps names at 256 characters and lists at 50, flagging the cut", () => {
    const long = "p".repeat(300);
    const a = f("a.cs");
    const b = f("b.cs");
    const fields = buildCycleScopeFields(
      [[a, b, a]],
      { [a]: [long, ...Array.from({ length: 29 }, (_, i) => `src/A${i}`)], [b]: Array.from({ length: 30 }, (_, i) => `src/B${i}`) },
      root,
    )!;

    expect(fields.cycleScopes).toEqual(["cross-project"]);
    expect(fields.cycleProjects[0]).toHaveLength(50);
    expect(fields.cycleProjects[0]![0]).toHaveLength(257);
    expect(fields.cycleProjectsTruncated).toEqual([true]);
  });

  it("flags cycleScopesTruncated past 1000 cycles", () => {
    const a = f("a.cs");
    const cycles = Array.from({ length: 1001 }, () => [a, a]);
    expect(buildCycleScopeFields(cycles, { [a]: ["src/A"] }, root)?.cycleScopesTruncated).toBe(true);
  });

  it("sanitizes names like the CLI (N2)", () => {
    const a = f("a\u001b[2Jx.cs");
    const fields = buildCycleScopeFields([[a, a]], { [a]: [] }, root)!;
    expect(fields.cycleUnownedFiles[0]![0]).toBe("a\uFFFD[2Jx.cs");
  });

  it("is undefined without owners", () => {
    expect(buildCycleScopeFields([["a", "a"]], undefined, root)).toBeUndefined();
  });
});

describe("Cycles markdown with scope", () => {
  const render = (data: Record<string, unknown>) => renderToolMarkdown("graphitlive_crawl_dependency_graph", { entryFile: "a.cs", ...data })!;

  it("adds scope and projects columns, five names then +N more", () => {
    const text = render({
      cycleCount: 1,
      circularDependencies: [["a.cs", "b.cs", "a.cs"]],
      cycleKinds: ["runtime"],
      cycleScopes: ["cross-project"],
      cycleProjects: [["p1", "p2", "p3", "p4", "p5", "p6", "p7"]],
      cycleUnownedFiles: [null],
      cycleProjectsTruncated: [false],
    });
    expect(text).toContain("| files | kind | scope | projects |");
    expect(text).toContain("| cross-project | p1, p2, p3, p4, p5 +2 more |");
  });

  it("keeps the old two-column table without scope fields", () => {
    const text = render({ cycleCount: 1, circularDependencies: [["a.ts", "b.ts", "a.ts"]], cycleKinds: ["runtime"] });
    expect(text).toContain("| files | kind |");
    expect(text).not.toContain("scope");
  });

  it("says when the cycle listing or scoring is bounded", () => {
    const text = render({ cycleCount: 9000, cyclesTruncated: true, cycleScopesTruncated: true, circularDependencies: [["a", "a"]], cycleKinds: ["runtime"] });
    expect(text).toContain("9000 exist");
    expect(text).toContain("first 1000 cycles");
  });

  it("says why a cycle is unowned and lists the skipped project files", () => {
    const text = render({
      cycleCount: 2,
      circularDependencies: [["a.cs", "b.cs", "a.cs"], ["c.cs", "c.cs"]],
      cycleKinds: ["runtime", "runtime"],
      cycleScopes: ["unowned", "intra-project"],
      cycleProjects: [[], ["P"]],
      cycleUnownedFiles: [["a.cs", "b.cs"], null],
      cycleUnownedReasons: [["unreadable-csproj", "unreadable-csproj"], null],
      cycleProjectsTruncated: [false, false],
      cycleScopeWarnings: ["App/App.csproj: malformed .csproj (no XML element, the file is empty or plain text); the project is skipped."],
    });
    expect(text).toContain("| unowned \\(no readable .csproj\\) | a.cs, b.cs |");
    expect(text).toContain("| intra-project | P |");
    expect(text).toContain("Skipped project files (their files count as unowned):");
    expect(text).toContain("- App/App.csproj: malformed .csproj \\(no XML element");
  });

  it("shows project folders and file names as typed: no row break, workflow command, link or control character", () => {
    const text = render({
      cycleCount: 1,
      circularDependencies: [["a.cs", "a.cs"]],
      cycleKinds: ["runtime"],
      cycleScopes: ["unowned"],
      cycleProjects: [["a|b\n::error::x"]],
      cycleUnownedFiles: [["[x](javascript:1)", "e\u001B[31m.cs"]],
      cycleProjectsTruncated: [false],
    });
    expect(text).not.toContain("\n::error::");
    expect(text).not.toContain("\u001B");
    expect(text).toContain(String.raw`a\|b`);
    expect(text).not.toMatch(/(^|[^\\])\[x\]\(javascript:1\)/);
    expect(text.split("\n").filter((line) => line.startsWith("| a.cs"))).toHaveLength(1);
  });
});

describe("redaction of scope fields", () => {
  it("keeps a relative folder '.' and hides an absolute name", () => {
    const response = createSuccessResponse(
      { cycleProjects: [[".", "/private/outside"]], cycleUnownedFiles: [["/ws/src/x.cs"]] },
      5,
      "/ws",
    );
    const data = formatToolResponse(response, "json").structuredContent?.data as Record<string, unknown>;
    expect(data.cycleProjects).toEqual([[".", "[external:outside]"]]);
    expect(data.cycleUnownedFiles).toEqual([["src/x.cs"]]);
  });
});

describe("crawl_dependency_graph description", () => {
  it("names every new result field", () => {
    const text = mcpToolDescription("crawl_dependency_graph");
    for (const field of ["cyclesTruncated", "cycleScopes", "cycleProjects", "cycleUnownedFiles", "cycleProjectsTruncated", "intraProjectCycleCount", "crossProjectCycleCount", "cycleScopesTruncated", "intra-project"]) {
      expect(text).toContain(field);
    }
  });
});

describe("bounded cycle listing", () => {
  const chain = (n: number) => Array.from({ length: n }, (_, i) => `n${i}`);

  it("lists everything, in the same order, under the cap", () => {
    const edges = [{ source: "A", target: "B" }, { source: "B", target: "C" }, { source: "C", target: "A" }, { source: "B", target: "A" }];
    expect(findCircularDependencies(edges)).toEqual({
      cycles: [["A", "B", "C", "A"], ["A", "B", "A"]],
      cycleCount: 2,
      truncated: false,
      focusCycleCount: 0,
    });
  });

  it("counts exactly the back-edge cycles that hold the focus, listed or not (F2)", () => {
    const edges = [{ source: "A", target: "B" }, { source: "B", target: "C" }, { source: "C", target: "A" }, { source: "B", target: "A" }, { source: "C", target: "D" }, { source: "D", target: "C" }];
    // cycles: A-B-C-A, A-B-A, C-D-C
    expect(findCircularDependencies(edges, "A").focusCycleCount).toBe(2);
    expect(findCircularDependencies(edges, "B").focusCycleCount).toBe(2);
    expect(findCircularDependencies(edges, "C").focusCycleCount).toBe(2);
    expect(findCircularDependencies(edges, "D").focusCycleCount).toBe(1);
    expect(findCircularDependencies(edges, "Z").focusCycleCount).toBe(0);
  });

  it("counts focus cycles past the listing cap", () => {
    const edges = Array.from({ length: MAX_REPORTED_CYCLES + 5 }, (_, i) => pair("hub", `s${i}`)).flat();
    const result = findCircularDependencies(edges, "hub");
    expect(result.cycles).toHaveLength(MAX_REPORTED_CYCLES);
    expect(result.focusCycleCount).toBe(MAX_REPORTED_CYCLES + 5);
    expect(findCircularDependencies(edges, "s7").focusCycleCount).toBe(1);
  });

  it("caps 5000 cycles but counts them all", () => {
    const edges = Array.from({ length: 5000 }, (_, i) => pair("hub", `s${i}`)).flat();
    // Work counter, not time: a scan of the edges per cycle would walk a big array 5000 times.
    const { result, walks } = countBigWalks(1000, () => findCircularDependencies(edges));
    expect(walks).toBeLessThan(100);
    expect(result.cycleCount).toBe(5000);
    expect(result.cycles).toHaveLength(MAX_REPORTED_CYCLES);
    expect(result.truncated).toBe(true);
  });

  it("handles one 50k-file component in linear time and bounded output", () => {
    const nodes = chain(50_000);
    const edges = [
      ...nodes.slice(1).map((n, i) => ({ source: nodes[i], target: n })),
      ...nodes.map((n) => ({ source: n, target: "n0" })),
    ];
    const { result, walks } = countBigWalks(1000, () => findCircularDependencies(edges));
    expect(walks).toBeLessThan(100);
    expect(result.cycleCount).toBe(50_000);
    expect(result.truncated).toBe(true);
    expect(result.cycles.reduce((sum, cycle) => sum + cycle.length, 0)).toBeLessThanOrEqual(MAX_REPORTED_CYCLE_FILES);
  });
});

describe("scopeWarnings (#899)", () => {
  it("lists every unreadable .csproj up to the cap", () => {
    expect(scopeWarnings([{ file: "A/A.csproj", reason: "truncated" }])).toEqual(["A/A.csproj: truncated"]);
    expect(scopeWarnings([])).toEqual([]);
  });

  it("never cuts silently: past the cap one line says how many more", () => {
    const many = Array.from({ length: MAX_SCOPE_WARNINGS + 480 }, (_, i) => ({ file: `p${i}/P.csproj`, reason: "bad" }));
    const lines = scopeWarnings(many);
    expect(lines).toHaveLength(MAX_SCOPE_WARNINGS + 1);
    expect(lines.at(-1)).toBe("+480 more project files skipped");
  });
});
