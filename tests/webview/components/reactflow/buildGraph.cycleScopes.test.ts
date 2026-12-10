import { describe, expect, it, vi } from "vitest";
import type { GraphData } from "../../../../src/shared/types";
import { buildReactFlowGraph } from "../../../../src/webview/components/reactflow/buildGraph";

/** #899: a C# cycle inside one project is legal and drawn apart; a cycle across projects or with an unowned file stays red. */
const [a, b, c, q, t1, t2] = ["a", "b", "c", "q", "t1", "t2"].map((n) => `/p/${n}.cs`);
const P = ["src/P"];
const Q = ["src/Q"];
const edge = (source: string, target: string) => ({ source, target });
const callbacks = { onNodeClick: vi.fn(), onDrillDown: vi.fn(), onFindReferences: vi.fn(), onToggle: vi.fn(), onExpandRequest: vi.fn() };

function build(data: GraphData, showIntraProjectCycles = false) {
  const result = buildReactFlowGraph({
    data, currentFilePath: data.nodes[0], expandAll: true, expandedNodes: new Set(), showParents: false, callbacks, showIntraProjectCycles,
  });
  const find = (s: string, t: string) => result.edges.find((e) => e.id === `${s}->${t}`)!;
  return { result, find };
}
const owned = (nodes: string[], edges: GraphData["edges"], owners: Record<string, string[]>): GraphData => ({
  nodes, edges, nodeMetadata: Object.fromEntries(Object.entries(owners).map(([file, projectOwners]) => [file, { projectOwners }])),
});

describe("buildReactFlowGraph cycle scopes (#899)", () => {
  const intra = owned([a, b], [edge(a, b), edge(b, a)], { [a]: P, [b]: P });

  it("single project: no red edge, no ring, no defect count; hidden keeps the plain edge", () => {
    const { result, find } = build(intra, false);
    expect(result.cycles.size).toBe(0);
    expect(result.intraCycleFiles.size).toBe(2);
    expect(find(a, b).label).toBeUndefined();
    expect(find(a, b).animated).toBe(true);
    expect(result.nodes.every((n) => !n.data.isInCycle)).toBe(true);
    expect(result.hasCsDefects).toBe(false);
  });

  it("single project shown: dotted grey edge labelled `in project`, still no ring", () => {
    const { result, find } = build(intra, true);
    const e = find(a, b);
    expect(e.label).toBe("in project");
    expect(e.style?.strokeDasharray).toBe("2 3");
    expect(e.labelStyle?.fill).toBe("var(--vscode-descriptionForeground)");
    expect(e.animated).toBe(false);
    expect(result.cycles.size).toBe(0);
    expect(result.nodes.every((n) => !n.data.isInCycle)).toBe(true);
  });

  it("cross-project cycle is red in both settings, with the reason", () => {
    const cross = owned([a, q], [edge(a, q), edge(q, a)], { [a]: P, [q]: Q });
    for (const show of [false, true]) {
      const { result, find } = build(cross, show);
      expect(result.cycles).toEqual(new Set([a, q]));
      expect(find(a, q).label).toBe("cycle");
      expect(find(a, q).ariaLabel).toContain("shares a strongly connected group with a cross-project or unowned file");
      expect(result.intraCycleFiles.size).toBe(0);
      expect(result.hasCsDefects).toBe(true);
    }
  });

  it("mixed: an intra pair whose group holds a foreign file is red as well (over-red, stated)", () => {
    const mixed = owned([a, b, c], [edge(a, b), edge(b, a), edge(b, c), edge(c, a)], { [a]: P, [b]: P, [c]: Q });
    const { result, find } = build(mixed, true);
    expect(result.cycles).toEqual(new Set([a, b, c]));
    expect(find(a, b).label).toBe("cycle");
    expect(find(b, a).label).toBe("cycle");
    expect(result.intraCycleFiles.size).toBe(0);
  });

  it("unowned file: red, tooltip names the file with no .csproj", () => {
    const unowned = owned([a, b], [edge(a, b), edge(b, a)], { [a]: P, [b]: [] });
    const { result, find } = build(unowned, true);
    expect(result.cycles.size).toBe(2);
    expect(find(a, b).ariaLabel).toContain(`Owner unknown: ${b} (no .csproj)`);
  });

  it("a file over the owner cap is worded as such, not as no .csproj", () => {
    const capped: GraphData = { nodes: [a, b], edges: [edge(a, b), edge(b, a)], nodeMetadata: { [a]: { projectOwners: P }, [b]: { projectOwners: [], projectOwnersCapped: true } } };
    const label = build(capped, true).find(a, b).ariaLabel;
    expect(label).toContain(`Owner unknown: ${b} (more than 32 owning projects)`);
    expect(label).not.toContain("no .csproj");
  });

  it("a TS cycle in the same graph stays red without a C# reason; an intra cycle beside it is drawn apart", () => {
    const data = owned([a, b, t1, t2], [edge(a, b), edge(b, a), edge(a, t1), edge(a, t2), edge(t1, t2), edge(t2, t1)], { [a]: P, [b]: P });
    const { result, find } = build(data, true);
    expect(result.cycles).toEqual(new Set([t1, t2]));
    expect(find(t1, t2).label).toBe("cycle");
    expect(find(t1, t2).ariaLabel).toBeUndefined();
    expect(find(a, b).label).toBe("in project");
    expect(result.intraCycleFiles).toEqual(new Set([a, b]));
  });

  it("a non-.NET graph (no projectOwners) is unchanged by the setting", () => {
    const plain: GraphData = { nodes: [t1, t2], edges: [edge(t1, t2), edge(t2, t1)] };
    const off = build(plain, false);
    const on = build(plain, true);
    expect(JSON.stringify(on.result.edges)).toBe(JSON.stringify(off.result.edges));
    expect(off.result.cycles).toEqual(new Set([t1, t2]));
    expect(off.result.intraCycleFiles.size).toBe(0);
    expect(off.find(t1, t2).ariaLabel).toBeUndefined();
    expect(off.result.hasCsDefects).toBe(false);
  });

  it("owner keys are normalized before they reach the map", () => {
    const data = owned([a, b], [edge(a, b), edge(b, a)], {});
    data.nodeMetadata = { [a.replaceAll("/", "\\")]: { projectOwners: P }, [b.replaceAll("/", "\\")]: { projectOwners: P } };
    expect(build(data, true).result.intraCycleFiles.size).toBe(2);
  });

  it("empty graph reports empty intra files", () => {
    const { result } = build({ nodes: [], edges: [] });
    expect(result.intraCycleFiles.size).toBe(0);
    expect(result.hasCsDefects).toBe(false);
  });
});
