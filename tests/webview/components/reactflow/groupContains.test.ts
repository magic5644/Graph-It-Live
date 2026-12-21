import { describe, expect, it } from "vitest";
import {
  CONTAINS_GROUP_MAX_DEPTH, CONTAINS_GROUP_THRESHOLD, MAX_GROUPS_PER_PROJECT,
} from "../../../../src/shared/constants";
import type { GraphEdge } from "../../../../src/shared/types";
import { groupContainsEdges, OTHER_FOLDERS_LABEL } from "../../../../src/webview/components/reactflow/groupContains";

const P = "/w/App/App.csproj";
const contains = (target: string, source = P): GraphEdge => ({ source, target, relationType: "containment" });
const files = (dir: string, count: number, project = "/w/App"): GraphEdge[] =>
  Array.from({ length: count }, (_, i) => contains(`${project}/${dir}/f${i}.cs`));
const group = (edges: GraphEdge[], expanded: string[] = [], enabled = true) =>
  groupContainsEdges({ edges, expandedGroups: new Set(expanded), enabled });
// Ids carry the project file, so two projects in one folder never share a group.
const gid = (rel: string) => `group:${P}/${rel}`;

/** 265 links in 15 folders of 17 to 18 files: the shape of the issue's project. */
const quik = () => Array.from({ length: 15 }, (_, i) => files(`Dir${i}`, i < 10 ? 18 : 17)).flat();

describe("groupContains", () => {
  it("folds 265 links in 15 folders into 15 groups, project -> group edges only", () => {
    const edges = quik();
    expect(edges).toHaveLength(265);
    const { edges: out, groupNodes, summary } = group(edges);
    expect(groupNodes.size).toBe(15);
    expect(out).toHaveLength(15);
    expect(out.every((e) => e.source === P && e.relationType === "containment" && e.target.startsWith("group:"))).toBe(true);
    expect(summary).toEqual({ active: true, available: true, projects: 1, files: 265, groups: 15, project: P });
    expect(groupNodes.get(gid("Dir0"))).toEqual({ label: "Dir0/", fileCount: 18, project: P });
  });

  it("keeps a project at or under the threshold flat", () => {
    const edges = files("A", CONTAINS_GROUP_THRESHOLD);
    const result = group(edges);
    expect(result.edges).toBe(edges);
    expect(result.summary.available).toBe(false);
    expect(result.summary.active).toBe(false);
    expect(result.groupNodes.size).toBe(0);
  });

  it("groups one link above the threshold", () => {
    expect(group(files("A", CONTAINS_GROUP_THRESHOLD + 1)).groupNodes.size).toBe(1);
  });

  it("enabled:false returns the edges unchanged but says grouping is available", () => {
    const edges = quik();
    const result = group(edges, [], false);
    expect(result.edges).toBe(edges);
    expect(result.summary).toMatchObject({ active: false, available: true, projects: 1, files: 265, groups: 15 });
  });

  it("never groups the projects of a solution (.sln, .slnx), even past the threshold", () => {
    for (const sln of ["/w/App.sln", "/w/App.SLNX"]) {
      const edges = Array.from({ length: 40 }, (_, i) => contains(`/w/src/P${i % 4}/P${i}/P${i}.csproj`, sln));
      const result = group(edges);
      expect(result.edges).toBe(edges);
      expect(result.summary.available).toBe(false);
    }
  });

  it("leaves non-project containment (Rust mod) and non-containment edges alone", () => {
    const rust = Array.from({ length: 40 }, (_, i) => contains(`/w/src/m${i}/mod.rs`, "/w/src/lib.rs"));
    const edges = [...rust, { source: "/w/a.ts", target: "/w/b.ts" }];
    expect(group(edges).edges).toBe(edges);
  });

  it("keeps files outside the project folder, directly in it, or alone in their folder as single nodes", () => {
    const outside = contains("/w/Other/x.cs");
    const direct = contains("/w/App/Program.cs");
    const alone = contains("/w/App/Solo/one.cs");
    const { edges, groupNodes } = group([...files("Big", 31), outside, direct, alone]);
    expect(groupNodes.size).toBe(1);
    expect(edges).toEqual(expect.arrayContaining([outside, direct, alone]));
    expect(edges).toHaveLength(4);
  });

  it("never hides a file that has an import edge behind a collapsed group", () => {
    const importEdge: GraphEdge = { source: "/w/App/Big/f4.cs", target: "/w/App/Big/f3.cs" };
    const { edges, groupNodes } = group([...files("Big", 40), importEdge]);
    expect(groupNodes.get(gid("Big"))?.fileCount).toBe(38);
    expect(edges).toContainEqual(importEdge);
    expect(edges).toContainEqual(contains("/w/App/Big/f3.cs"));
    expect(edges).toContainEqual(contains("/w/App/Big/f4.cs"));
  });

  it("expanded group shows project -> group and group -> files", () => {
    const { edges } = group(files("Big", 12).concat(files("Other", 25)), [gid("Big")]);
    expect(edges.filter((e) => e.source === gid("Big"))).toHaveLength(12);
    expect(edges.filter((e) => e.source === P)).toHaveLength(2);
    expect(edges.filter((e) => e.source === gid("Big")).every((e) => e.target.startsWith("/w/App/Big/"))).toBe(true);
  });

  it("regroups the sub-folders of an expanded group that still holds more than the threshold", () => {
    const edges = [...files("Algo/Search", 20), ...files("Algo/Sort", 20), contains("/w/App/Algo/Readme.cs")];
    const { edges: out, groupNodes } = group(edges, [gid("Algo")]);
    expect(groupNodes.get(gid("Algo/Search"))?.label).toBe("Algo/Search/");
    expect(groupNodes.get(gid("Algo/Sort"))?.fileCount).toBe(20);
    expect(out).toContainEqual(expect.objectContaining({ source: gid("Algo"), target: gid("Algo/Search") }));
    expect(out).toContainEqual(expect.objectContaining({ source: gid("Algo"), target: "/w/App/Algo/Readme.cs" }));
    expect(out.some((e) => e.target.endsWith("/f0.cs"))).toBe(false);
  });

  it("lists the files flat when the expanded group holds no more than the threshold", () => {
    const { edges } = group([...files("Algo/Search", 15), ...files("Algo/Sort", 15), ...files("Pad", 5)], [gid("Algo")]);
    expect(edges.filter((e) => e.source === gid("Algo"))).toHaveLength(30);
  });

  it("stops regrouping at the depth cap: deeper folders merge into the depth-8 group", () => {
    const rel = Array.from({ length: 12 }, (_, i) => `d${i}`);
    const edges = files(rel.join("/"), 40);
    const expanded = rel.map((_, i) => gid(rel.slice(0, i + 1).join("/")));
    const { groupNodes, edges: out } = group(edges, expanded);
    const depthOf = (id: string) => id.split("App.csproj/")[1].split("/").length;
    expect(Math.max(...[...groupNodes.keys()].map(depthOf))).toBe(CONTAINS_GROUP_MAX_DEPTH);
    const deepest = [...groupNodes.keys()].find((id) => depthOf(id) === CONTAINS_GROUP_MAX_DEPTH)!;
    expect(out.filter((e) => e.source === deepest)).toHaveLength(40);
  });

  it("merges the smallest folders past the per-level cap into 'Other folders', never dropping a file", () => {
    const many = Array.from({ length: MAX_GROUPS_PER_PROJECT + 50 }, (_, i) => files(`F${String(i).padStart(3, "0")}`, 2)).flat();
    const { groupNodes, edges, summary } = group(many);
    expect(groupNodes.size).toBe(MAX_GROUPS_PER_PROJECT + 1);
    const [otherId, other] = [...groupNodes.entries()].find(([, g]) => g.label === OTHER_FOLDERS_LABEL)!;
    expect(other.fileCount).toBe(100);
    expect(summary.files).toBe(many.length);
    expect(edges).toHaveLength(MAX_GROUPS_PER_PROJECT + 1);
    expect(group(many, [otherId]).edges.filter((e) => e.source === otherId)).toHaveLength(100);
  });

  it("caps the children of an expanded group at 100 + Other", () => {
    const edges = Array.from({ length: 130 }, (_, i) => files(`Big/S${String(i).padStart(3, "0")}`, 2)).flat();
    const { edges: out } = group(edges, [gid("Big")]);
    expect(out.filter((e) => e.source === gid("Big"))).toHaveLength(MAX_GROUPS_PER_PROJECT + 1);
  });

  it("groups each project on its own and counts them", () => {
    const lib = "/w/Lib/Lib.csproj";
    const edges = [...quik(), ...Array.from({ length: 40 }, (_, i) => contains(`/w/Lib/X/f${i}.cs`, lib))];
    const { summary, groupNodes } = group(edges);
    expect(summary).toMatchObject({ projects: 2, groups: 16, files: 305 });
    expect(groupNodes.get(`group:${lib}/X`)?.project).toBe(lib);
  });

  it("handles an empty graph and a project whose files all sit in its folder", () => {
    expect(group([]).summary.available).toBe(false);
    const flatOnly = Array.from({ length: 40 }, (_, i) => contains(`/w/App/f${i}.cs`));
    const result = group(flatOnly);
    expect(result.edges).toBe(flatOnly);
    expect(result.summary.available).toBe(false);
  });

  it("normalizes Windows separators and drive letters; group ids use /", () => {
    const project = "C:\\w\\App\\App.csproj";
    const edges = Array.from({ length: 40 }, (_, i) => contains(`c:/w/App/Sub\\Deep/f${i}.cs`, project));
    const { groupNodes, edges: out } = group(edges);
    expect([...groupNodes.keys()]).toEqual(["group:c:/w/App/App.csproj/Sub"]);
    expect(groupNodes.get("group:c:/w/App/App.csproj/Sub")?.label).toBe("Sub/");
    expect(out[0].source).toBe(project);
  });

  it("works on a UNC project folder", () => {
    const project = "//srv/share/App/App.csproj";
    const edges = Array.from({ length: 40 }, (_, i) => contains(`//srv/share/App/Sub/f${i}.cs`, project));
    expect(group(edges).groupNodes.size).toBe(1);
  });

  it("does not treat a sibling folder sharing a prefix as inside the project", () => {
    const edges = Array.from({ length: 40 }, (_, i) => contains(`/w/App2/Sub/f${i}.cs`));
    expect(group(edges).groupNodes.size).toBe(0);
  });
});
