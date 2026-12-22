import { describe, expect, it, vi } from "vitest";
import type { GraphData, GraphEdge } from "../../../../src/shared/types";
import { buildReactFlowGraph, GRAPH_LIMITS } from "../../../../src/webview/components/reactflow/buildGraph";
import type { GroupNodeData } from "../../../../src/webview/components/reactflow/groupContains";

const P = "/w/App/App.csproj";
const callbacks = () => ({
  onNodeClick: vi.fn(), onDrillDown: vi.fn(), onFindReferences: vi.fn(), onToggle: vi.fn(),
  onExpandRequest: vi.fn(), onToggleGroup: vi.fn(),
});
const contains = (target: string, source = P): GraphEdge => ({ source, target, relationType: "containment" });
const dataOf = (edges: GraphEdge[]): GraphData => ({ nodes: [...new Set(edges.flatMap((e) => [e.source, e.target]))], edges });
const build = (edges: GraphEdge[], extra: Record<string, unknown> = {}, cb = callbacks()) =>
  buildReactFlowGraph({ data: dataOf(edges), currentFilePath: P, expandAll: false, expandedNodes: new Set(), showParents: false, callbacks: cb, ...extra });
const fifteen = () => Array.from({ length: 15 }, (_, d) => Array.from({ length: 17 }, (_, i) => contains(`/w/App/D${d}/f${i}.cs`))).flat();

describe("buildReactFlowGraph grouping (#960)", () => {
  it("draws 15 groups for 265 links, none of the 255 files, and reports the summary", () => {
    const result = build(fifteen());
    expect(result.nodes.filter((n) => n.type === "folderGroup")).toHaveLength(15);
    expect(result.nodes.filter((n) => n.type === "file")).toHaveLength(1);
    expect(result.grouping).toMatchObject({ active: true, projects: 1, files: 255, groups: 15 });
    const group = result.nodes.find((n) => n.type === "folderGroup")!;
    expect(group.style).toMatchObject({ width: 200, height: 40 });
    expect((group.data as GroupNodeData).label).toMatch(/^D\d+\/$/);
  });

  it("a 1000-link project draws 11 nodes grouped instead of 1001 (BFS counts groups, not files)", () => {
    const edges = Array.from({ length: 1000 }, (_, i) => contains(`/w/App/F${i % 10}/f${i}.cs`));
    const grouped = build(edges);
    expect(grouped.nodesTruncated).toBe(false);
    expect(grouped.nodes).toHaveLength(11);
    const flat = build(edges, { groupContains: false });
    expect(flat.nodesTruncated).toBe(true);
    expect(flat.nodes).toHaveLength(GRAPH_LIMITS.MAX_RENDER_NODES);
    expect(flat.grouping).toMatchObject({ active: false, available: true });
  });

  it("expanding one flat folder of 1000 files falls back to the existing truncation notice", () => {
    const edges = Array.from({ length: 1000 }, (_, i) => contains(`/w/App/Flat/f${i}.cs`));
    expect(build(edges).nodesTruncated).toBe(false);
    const expanded = build(edges, { expandedGroups: new Set([`group:${P}/Flat`]) });
    expect(expanded.nodesTruncated).toBe(true);
    expect(expanded.nodes.length).toBeLessThanOrEqual(GRAPH_LIMITS.MAX_RENDER_NODES);
  });

  it("shows the files of an expanded group and routes the toggle to the callback", () => {
    const cb = callbacks();
    const groupId = `group:${P}/D0`;
    const result = build(fifteen(), { expandedGroups: new Set([groupId]) }, cb);
    const files = result.nodes.filter((n) => n.type === "file" && n.id !== P);
    expect(files).toHaveLength(17);
    const group = result.nodes.find((n) => n.id === groupId)!.data as GroupNodeData;
    expect(group.expanded).toBe(true);
    group.onToggle();
    expect(cb.onToggleGroup).toHaveBeenCalledWith(groupId);
    expect(result.edges.filter((e) => e.source === groupId)).toHaveLength(17);
  });

  it("computes cycles on the ungrouped edges", () => {
    const back: GraphEdge = { source: "/w/App/D0/f0.cs", target: "/w/App/D0/f1.cs" };
    const cyc: GraphEdge = { source: "/w/App/D0/f1.cs", target: "/w/App/D0/f0.cs" };
    const result = build([...fifteen(), back, cyc]);
    expect(result.cycles.has("/w/App/D0/f0.cs")).toBe(true);
    expect(result.cycles.has("/w/App/D0/f1.cs")).toBe(true);
    // the two files keep their own edges (never hidden) so the cycle stays visible
    expect(result.nodes.some((n) => n.id === "/w/App/D0/f0.cs")).toBe(true);
  });

  it("symbol mode and groupContains:false leave the graph as it was", () => {
    const edges = fifteen();
    expect(build(edges, { groupContains: false }).nodes.some((n) => n.type === "folderGroup")).toBe(false);
    expect(build(edges, { mode: "symbol" }).grouping.available).toBe(false);
  });

  it("a small project shows no grouping", () => {
    const result = build([contains("/w/App/A/a.cs"), contains("/w/App/A/b.cs")]);
    expect(result.grouping.available).toBe(false);
    expect(result.nodes).toHaveLength(3);
  });
});
