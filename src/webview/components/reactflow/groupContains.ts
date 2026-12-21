import {
  CONTAINS_GROUP_MAX_DEPTH,
  CONTAINS_GROUP_THRESHOLD,
  MAX_GROUPS_PER_PROJECT,
  isProjectFamilyFile,
} from "../../../shared/constants";
import type { GraphEdge } from "../../../shared/types";
import { normalizePath } from "../../utils/path";

/** Banner counts (#960). `available`: some project could be grouped; `active`: it is grouped now. */
export interface GroupingSummary {
  active: boolean;
  available: boolean;
  projects: number;
  files: number;
  groups: number;
  /** First grouped project (the banner names it when it is the only one). */
  project: string;
}

export interface GroupNodeData {
  label: string;
  groupId: string;
  fileCount: number;
  expanded: boolean;
  onToggle: () => void;
}

export interface GroupInfo {
  label: string;
  fileCount: number;
  project: string;
}

export const GROUP_ID_PREFIX = "group:";
export const OTHER_FOLDERS_LABEL = "Other folders";
/** NUL cannot be part of a path (refused upstream), so this folder key never collides with a real folder. */
const OTHER_KEY = "\u0000other";

export const isGroupId = (id: string): boolean => id.startsWith(GROUP_ID_PREFIX);

interface Entry {
  edge: GraphEdge;
  /** Folders of the target under the project folder. */
  segs: string[];
}

interface Context {
  expanded: ReadonlySet<string>;
  edges: GraphEdge[];
  nodes: Map<string, GroupInfo>;
  stats?: { work: number };
}

// A solution lists projects, not compiled files: the banner and group labels speak of compiled files.
const SOLUTION_FILE = /\.slnx?$/i;

const containment = (source: string, target: string): GraphEdge => ({ source, target, relationType: "containment" });

function append<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Entries at or above `depth`, and those alone in their folder, stay single; the others are bucketed by their folder at `depth`. */
function bucketByFolder(ctx: Context, depth: number, entries: Entry[]): { singles: Entry[]; multi: [string, Entry[]][] } {
  const buckets = new Map<string, Entry[]>();
  const singles: Entry[] = [];
  for (const entry of entries) {
    if (ctx.stats) ctx.stats.work++;
    if (entry.segs.length <= depth) singles.push(entry);
    else append(buckets, entry.segs[depth], entry);
  }
  const multi: [string, Entry[]][] = [];
  for (const [key, bucket] of buckets) {
    if (bucket.length === 1) singles.push(bucket[0]);
    else multi.push([key, bucket]);
  }
  return { singles, multi };
}

const groupIdOf = (project: string, segs: readonly string[]): string =>
  GROUP_ID_PREFIX + normalizePath([project, ...segs].join("/"));

/**
 * One level of one project: files directly here or alone in their folder stay single,
 * the other folders become groups (the smallest past MAX_GROUPS_PER_PROJECT merge into "Other folders").
 * An expanded group lists its files, or regroups its sub-folders while it still holds more than the threshold.
 */
function groupLevel(ctx: Context, project: string, parent: string, depth: number, entries: Entry[]): number {
  const { singles, multi } = bucketByFolder(ctx, depth, entries);
  multi.sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));

  const kept = multi.slice(0, MAX_GROUPS_PER_PROJECT);
  const merged = multi.slice(MAX_GROUPS_PER_PROJECT).flatMap(([, bucket]) => bucket);
  const sibling = entries[0]?.segs.slice(0, depth) ?? [];

  for (const { edge } of singles) ctx.edges.push(parent === project ? edge : { ...edge, source: parent });
  for (const [key, bucket] of kept) emitGroup(ctx, project, parent, depth, [...sibling, key], bucket, false);
  if (merged.length > 0) emitGroup(ctx, project, parent, depth, [...sibling, OTHER_KEY], merged, true);
  return kept.length + (merged.length > 0 ? 1 : 0);
}

function emitGroup(
  ctx: Context, project: string, parent: string, depth: number, segs: string[], bucket: Entry[], other: boolean,
): void {
  const id = groupIdOf(project, segs);
  const label = other ? OTHER_FOLDERS_LABEL : `${segs.join("/")}/`;
  ctx.nodes.set(id, { label, fileCount: bucket.length, project });
  ctx.edges.push(containment(parent, id));
  if (!ctx.expanded.has(id)) return;
  if (!other && depth + 1 < CONTAINS_GROUP_MAX_DEPTH && bucket.length > CONTAINS_GROUP_THRESHOLD) {
    groupLevel(ctx, project, id, depth + 1, bucket);
  } else {
    // shortcut: a group at the depth cap or "Other folders" lists its files flat, raise the cap if a real project needs more levels.
    for (const { edge } of bucket) ctx.edges.push({ ...edge, source: id });
  }
}

/** Target folders under the project folder `dir` (with trailing slash), or undefined when the target sits outside it or directly in it. */
function relativeFolders(dir: string, target: string): string[] | undefined {
  const path = normalizePath(target);
  if (!dir || !path.startsWith(dir)) return undefined;
  const rest = path.slice(dir.length);
  const cut = rest.lastIndexOf("/");
  return cut < 0 ? undefined : rest.slice(0, cut).split("/");
}

/** Files linked by anything but containment are pinned (never grouped); containment links are listed per project file (solutions excluded). */
function splitEdges(edges: readonly GraphEdge[]): { pinned: Set<string>; byProject: Map<string, GraphEdge[]> } {
  const pinned = new Set<string>();
  const byProject = new Map<string, GraphEdge[]>();
  for (const edge of edges) {
    if (edge.relationType !== "containment") {
      pinned.add(edge.source);
      pinned.add(edge.target);
    } else if (isProjectFamilyFile(edge.source) && !SOLUTION_FILE.test(edge.source)) {
      append(byProject, edge.source, edge);
    }
  }
  return { pinned, byProject };
}

/** Groupable links of one project: unpinned targets inside a sub-folder of the project folder. */
function projectEntries(project: string, links: GraphEdge[], pinned: ReadonlySet<string>, stats?: { work: number }): Entry[] {
  const entries: Entry[] = [];
  const normalizedProject = normalizePath(project);
  const dir = normalizedProject.slice(0, normalizedProject.lastIndexOf("/") + 1);
  for (const edge of links) {
    if (stats) stats.work++;
    const segs = pinned.has(edge.target) ? undefined : relativeFolders(dir, edge.target);
    if (segs) entries.push({ edge, segs });
  }
  return entries;
}

/**
 * Render-only view of the `contains` links of big project files (#960): per project over the threshold,
 * the compiled files fold into one group per folder. Cycles and counts keep working on the ungrouped edges.
 * `enabled: false` returns the edges unchanged ("Show all N files"), the summary still tells grouping is available.
 */
export function groupContainsEdges(input: {
  edges: readonly GraphEdge[];
  expandedGroups: ReadonlySet<string>;
  enabled: boolean;
  stats?: { work: number };
}): { edges: GraphEdge[]; groupNodes: Map<string, GroupInfo>; summary: GroupingSummary } {
  const { edges, expandedGroups, enabled, stats } = input;
  const { pinned, byProject } = splitEdges(edges);

  const ctx: Context = { expanded: expandedGroups, edges: [], nodes: new Map(), stats };
  const replaced = new Set<GraphEdge>();
  const summary: GroupingSummary = { active: false, available: false, projects: 0, files: 0, groups: 0, project: "" };
  for (const [project, links] of byProject) {
    if (links.length <= CONTAINS_GROUP_THRESHOLD) continue;
    const entries = projectEntries(project, links, pinned, stats);
    const probe: Context = { ...ctx, edges: [], nodes: new Map() };
    const groups = groupLevel(probe, project, project, 0, entries);
    if (groups === 0) continue;
    ctx.edges.push(...probe.edges);
    for (const [id, info] of probe.nodes) ctx.nodes.set(id, info);
    for (const { edge } of entries) replaced.add(edge);
    if (summary.projects === 0) summary.project = project;
    summary.projects++;
    summary.files += links.length;
    summary.groups += groups;
  }
  summary.available = summary.projects > 0;
  if (!enabled || !summary.available) return { edges: edges as GraphEdge[], groupNodes: new Map(), summary };
  summary.active = true;
  return {
    edges: [...edges.filter((edge) => !replaced.has(edge)), ...ctx.edges],
    groupNodes: ctx.nodes,
    summary,
  };
}
