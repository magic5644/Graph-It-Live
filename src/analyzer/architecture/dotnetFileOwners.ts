/**
 * Which .NET projects own a C# file (#898), read from the `Compile` items of the project model: the SDK default glob
 * (closest project folder, `bin/` and `obj/` out), then `Include`/`Remove` in document order. Pure: patterns are matched
 * against the indexed file list, never expanded on disk, and no regex runs on a path (two-pointer wildcard match).
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import type { ProjectFileWarning } from "../../shared/architecture-model";
import { normalizePath } from "../../shared/path";
import { byCodeUnit } from "./architectureUnits";
import { MAX_PATH_SEGMENTS, shown, type DotnetGraph, type DotnetProject } from "./dotnetProjects";

export interface FileOwners {
  /** Sorted workspace-relative folders of the projects owning the file ("" = workspace root); empty when no project owns it. */
  ownersOf(file: string): readonly string[];
  /** Why no project owns the file; undefined when one does. */
  reason(file: string): string | undefined;
  /** Compile items naming a file no indexed `.cs` matches, one warning per project. */
  warnings: readonly ProjectFileWarning[];
  /** Forgets the memoized owners (the project model changed). */
  clear(): void;
}

/** One `*`/`?` match inside a path segment; iterative with one restart point, O(pattern x text). */
function matchSegment(pattern: string, text: string): boolean {
  let at = 0;
  let from = 0;
  let star = -1;
  let mark = 0;
  while (from < text.length) {
    if (at < pattern.length && (pattern[at] === "?" || pattern[at] === text[from])) {
      at += 1;
      from += 1;
    } else if (at < pattern.length && pattern[at] === "*") {
      star = at;
      at += 1;
      mark = from;
    } else if (star >= 0) {
      at = star + 1;
      mark += 1;
      from = mark;
    } else return false;
  }
  while (pattern[at] === "*") at += 1;
  return at === pattern.length;
}

/** The same over segments: a `**` segment matches any number of segments. */
function matchSegments(pattern: readonly string[], segments: readonly string[]): boolean {
  let at = 0;
  let from = 0;
  let star = -1;
  let mark = 0;
  while (from < segments.length) {
    if (at < pattern.length && pattern[at] === "**") {
      star = at;
      at += 1;
      mark = from;
    } else if (at < pattern.length && matchSegment(pattern[at], segments[from])) {
      at += 1;
      from += 1;
    } else if (star >= 0) {
      at = star + 1;
      mark += 1;
      from = mark;
    } else return false;
  }
  while (pattern[at] === "**") at += 1;
  return at === pattern.length;
}

const segmentsOf = (value: string) => value.toLowerCase().split("/").filter((segment) => segment !== "");

/** `*` (inside a segment), `?` and `**` (a whole segment) against a `/` path, case-insensitive (Windows paths). No regex, no backtracking blow-up. */
export function matchGlob(pattern: string, path: string): boolean {
  return matchSegments(segmentsOf(pattern.replaceAll("\\", "/")), segmentsOf(path.replaceAll("\\", "/")));
}

interface Item {
  project: DotnetProject;
  op: "include" | "remove";
  order: number;
  /** Segments of the pattern. */
  segments: string[];
  excludes: string[][];
}

const hasWildcard = (pattern: string) => /[*?]/.test(pattern);
const isCs = (key: string) => key.endsWith(".cs");

interface Index {
  /** Lowercase folder -> projects of that folder. */
  byFolder: Map<string, DotnetProject[]>;
  /** Folder depths (segments) holding a project, deepest first: a path is looked up at these depths only. */
  depths: number[];
  /** Lowercase literal path -> its items. */
  literals: Map<string, Item[]>;
  wildcards: Item[];
}

function pushTo<K, T>(map: Map<K, T[]>, key: K, value: T): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function indexProjects(graph: DotnetGraph): Index {
  const index: Index = { byFolder: new Map(), depths: [], literals: new Map(), wildcards: [] };
  // The Exclude patterns of a tag are one shared array: split once per tag, not per item.
  const split = new Map<readonly string[] | undefined, string[][]>();
  for (const project of graph.projects) {
    const folder = project.folder.toLowerCase();
    pushTo(index.byFolder, folder, project);
    for (const [order, { op, pattern, exclude }] of project.compile.items.entries()) {
      let excludes = split.get(exclude);
      if (excludes === undefined) {
        excludes = (exclude ?? []).map(segmentsOf);
        split.set(exclude, excludes);
      }
      const segments = segmentsOf(pattern);
      const item: Item = { project, op, order, segments, excludes };
      if (hasWildcard(pattern)) index.wildcards.push(item);
      else pushTo(index.literals, segments.join("/"), item);
    }
  }
  index.depths = [...new Set(graph.projects.map((project) => segmentsOf(project.folder).length))].toSorted((left, right) => right - left);
  return index;
}

/** Projects of the deepest folder at or above the file that holds any. */
function closestProjects(index: Index, key: string): DotnetProject[] {
  const parts = key.split("/").slice(0, -1);
  for (const depth of index.depths) {
    if (depth > parts.length) continue;
    const found = index.byFolder.get(parts.slice(0, depth).join("/"));
    if (found !== undefined) return found;
  }
  return [];
}

function underOutput(project: DotnetProject, key: string): boolean {
  const folder = project.folder.toLowerCase();
  const rest = folder === "" ? key : key.slice(folder.length + 1);
  return rest.startsWith("bin/") || rest.startsWith("obj/");
}

/**
 * Matching work (CWE-400), in character comparisons: a wildcard item against a path costs at most its pattern characters x
 * the path's (every pattern segment against every path segment, each match quadratic in the two lengths); its Exclude
 * patterns likewise. Charged up front over every indexed `.cs` file, so which items run never depends on call order.
 * An upper bound at about 0.3 ns per unit on realistic globs, 2 ns on the worst shape: 1G units stay within a few seconds on the worst hostile shapes.
 */
const MATCH_WORK_BUDGET = 1_000_000_000;

/** The wildcard items whose summed cost over `pathChars` path characters fits the budget, in model order, and the project of the first one dropped. */
function withinBudget(wildcards: Item[], pathChars: number): { kept: Item[]; droppedFrom?: DotnetProject; dropped: number } {
  let spent = 0;
  for (const [at, item] of wildcards.entries()) {
    spent += (chars(item.segments) + item.excludes.reduce((sum, exclude) => sum + chars(exclude), 0)) * pathChars;
    if (spent > MATCH_WORK_BUDGET) return { kept: wildcards.slice(0, at), droppedFrom: item.project, dropped: wildcards.length - at };
  }
  return { kept: wildcards, dropped: 0 };
}

const chars = (segments: readonly string[]) => segments.reduce((sum, segment) => sum + segment.length + 1, 0);

const matches = (item: Item, segments: readonly string[]) => matchSegments(item.segments, segments) && !item.excludes.some((exclude) => matchSegments(exclude, segments));

export function createFileOwners(graph: DotnetGraph, indexedCsFiles: Iterable<string>): FileOwners {
  const index = indexProjects(graph);
  const indexed = new Set<string>();
  for (const file of indexedCsFiles) indexed.add(normalizePath(file).toLowerCase());
  const memo = new Map<string, readonly string[]>();
  const warnings: ProjectFileWarning[] = [];

  // Wildcard matching is bounded twice: paths past MAX_PATH_SEGMENTS match no wildcard item, and the items that fit the work budget run.
  let pathChars = 0;
  let deep = 0;
  for (const key of indexed) {
    if (!isCs(key)) continue;
    const count = key.split("/").length;
    if (count > MAX_PATH_SEGMENTS) deep += 1;
    else pathChars += key.length;
  }
  const { kept, droppedFrom, dropped } = withinBudget(index.wildcards, pathChars);
  index.wildcards = kept;
  if (droppedFrom !== undefined) warnings.push({ file: droppedFrom.file, reason: `${dropped} wildcard compile item(s) not applied: matching them against ${indexed.size} files passes the work limit; files they name may read as owned by their default project. Use fewer, broader globs.` });
  if (deep > 0 && kept.length > 0) warnings.push({ file: kept[0].project.file, reason: `${deep} file(s) nested deeper than ${MAX_PATH_SEGMENTS} segments match no wildcard compile item.` });

  /** The projects owning the file, in project-model order. */
  const owning = (key: string, closest: readonly DotnetProject[]): DotnetProject[] => {
    const segments = segmentsOf(key);
    const events = new Map<DotnetProject, Item[]>();
    for (const item of [...(index.literals.get(segments.join("/")) ?? []), ...(segments.length > MAX_PATH_SEGMENTS ? [] : index.wildcards)]) {
      if (matches(item, segments)) pushTo(events, item.project, item);
    }
    return [...new Set([...closest, ...events.keys()])].filter((project) => {
      let owned = closest.includes(project) && project.compile.defaults && !underOutput(project, key);
      for (const item of (events.get(project) ?? []).toSorted((left, right) => left.order - right.order)) owned = item.op === "include";
      return owned;
    });
  };

  const ownersOf = (file: string): readonly string[] => {
    const key = normalizePath(file).toLowerCase();
    let owners = memo.get(key);
    if (owners === undefined) {
      owners = isCs(key) ? [...new Set(owning(key, closestProjects(index, key)).map((project) => project.folder))].toSorted(byCodeUnit) : [];
      memo.set(key, owners);
    }
    return owners;
  };

  const reason = (file: string): string | undefined => {
    if (ownersOf(file).length > 0) return undefined;
    const closest = closestProjects(index, normalizePath(file).toLowerCase());
    if (closest.length === 0) return "below no .csproj";
    const switchedOff = closest.find((project) => !project.compile.defaults);
    return switchedOff === undefined ? `removed by ${shown(closest[0].file)}` : `default items off in ${shown(switchedOff.file)}`;
  };

  for (const project of graph.projects) {
    const missing = project.compile.items.filter((item) => item.op === "include" && !hasWildcard(item.pattern) && isCs(item.pattern.toLowerCase()) && !indexed.has(segmentsOf(item.pattern).join("/")));
    if (missing.length > 0) warnings.push({ file: project.file, reason: `${missing.length} compile item(s) match no analysed file (first: ${shown(missing[0].pattern, 100)}); check the paths.` });
  }
  return { ownersOf, reason, warnings, clear: () => memo.clear() };
}

/** The `.cs` files no project owns: their count and up to five with the reason. */
export function filesOutsideProjects(owners: FileOwners, csFiles: Iterable<string>): { count: number; examples: { file: string; reason: string }[] } {
  let count = 0;
  const examples: { file: string; reason: string }[] = [];
  for (const file of [...csFiles].filter((item) => isCs(item.toLowerCase())).toSorted(byCodeUnit)) {
    const why = owners.reason(file);
    if (why === undefined) continue;
    count += 1;
    if (examples.length < 5) examples.push({ file: shown(file), reason: why });
  }
  return { count, examples };
}
