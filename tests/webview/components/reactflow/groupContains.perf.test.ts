import { describe, expect, it } from "vitest";
import type { GraphEdge } from "../../../../src/shared/types";
import { groupContainsEdges } from "../../../../src/webview/components/reactflow/groupContains";

const link = (project: string, rel: string): GraphEdge => ({ source: project, target: `${project.slice(0, project.lastIndexOf("/"))}/${rel}`, relationType: "containment" });

/** Entry visits `groupContainsEdges` makes for the shape at size n, with every group id of `expand` open. */
function work(edges: GraphEdge[], expand: (edges: GraphEdge[]) => string[] = () => []): number {
  const stats = { work: 0 };
  groupContainsEdges({ edges, expandedGroups: new Set(expand(edges)), enabled: true, stats });
  return stats.work;
}

const shapes: [string, (n: number) => GraphEdge[], ((edges: GraphEdge[]) => string[])?][] = [
  ["1000 files in one folder", (n) => Array.from({ length: n }, (_, i) => link("/w/A/A.csproj", `Big/f${i}.cs`)), () => ["group:/w/A/A.csproj/Big"]],
  ["500 folders x 2 files", (n) => Array.from({ length: n * 2 }, (_, i) => link("/w/A/A.csproj", `F${i >> 1}/f${i & 1}.cs`))],
  ["50-level nested path, every level open", (n) => {
    const rel = Array.from({ length: 50 }, (_, i) => `d${i}`);
    return Array.from({ length: n }, (_, i) => link("/w/A/A.csproj", `${rel.join("/")}/f${i}.cs`));
  }, () => Array.from({ length: 50 }, (_, i) => `group:/w/A/A.csproj/${Array.from({ length: i + 1 }, (_, j) => `d${j}`).join("/")}`)],
  ["50 projects x n links", (n) => Array.from({ length: 50 * n }, (_, i) => link(`/w/P${i % 50}/P.csproj`, `S${i % 7}/f${i}.cs`))],
];

describe("groupContains complexity", () => {
  it.each(shapes)("%s: work at 2x input stays <= 2.2x", (_name, build, expand) => {
    const small = build(500);
    const big = build(1000);
    const ratio = work(big, expand) / work(small, expand);
    expect(ratio).toBeGreaterThan(1.5);
    expect(ratio).toBeLessThanOrEqual(2.2);
  });

  it("one folder of 1000 files: work is linear, bounded by links x depth cap", () => {
    expect(work(shapes[0][1](1000), shapes[0][2])).toBeLessThanOrEqual(1000 * 2 * 8);
  });
});
