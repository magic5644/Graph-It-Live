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
  /** Sorted workspace-relative `.csproj` files compiling the file (#958); same memo as `ownersOf`. */
  projectFilesOf(file: string): readonly string[];
  /** Why no project owns the file; undefined when one does. */
  reason(file: string): string | undefined;
  /** Compile items naming a file no indexed `.cs` matches, one warning per project. */
  warnings: readonly ProjectFileWarning[];
  /** Forgets the memoized owners (the project model changed). */
  clear(): void;
}

/**
 * Matching work left for the file being decided (CWE-400), one unit per loop step of the two matchers; a match that drains
 * it returns false at once. Per file, so the total is files x MATCH_STEPS_PER_FILE whatever the order files are asked in.
 * Infinity outside createFileOwners (matchGlob).
 */
let stepsLeft = Number.POSITIVE_INFINITY;

/** One `*`/`?` match inside a path segment; iterative with one restart point, O(pattern x text). */
function matchSegment(pattern: string, text: string): boolean {
  let at = 0;
  let from = 0;
  let star = -1;
  let mark = 0;
  while (from < text.length) {
    if (--stepsLeft < 0) return false;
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
    if (--stepsLeft < 0) return false;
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
  stepsLeft = Number.POSITIVE_INFINITY;
  return matchSegments(segmentsOf(pattern.replaceAll("\\", "/")), segmentsOf(path.replaceAll("\\", "/")));
}

interface Item {
  project: DotnetProject;
  op: "include" | "remove";
  order: number;
  /** Segments of the pattern. */
  segments: string[];
  /** Folder segments before the first one holding `*` or `?`, joined: the item can only match files under that folder. */
  prefix: string;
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
  /** Wildcard items by prefix folder ("" = no literal prefix), in model order. */
  wildcards: Map<string, Item[]>;
  /** Deepest folder (segments) a project or a wildcard prefix sits at: ancestors past it are never looked up. */
  maxDepth: number;
}

function pushTo<K, T>(map: Map<K, T[]>, key: K, value: T): void {
  const list = map.get(key);
  if (list === undefined) map.set(key, [value]);
  else list.push(value);
}

function indexProjects(graph: DotnetGraph): Index {
  const index: Index = { byFolder: new Map(), depths: [], literals: new Map(), wildcards: new Map(), maxDepth: 0 };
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
      const literal = segments.findIndex(hasWildcard);
      const prefix = (literal < 0 ? segments : segments.slice(0, literal)).join("/");
      const item: Item = { project, op, order, segments, prefix, excludes };
      if (literal >= 0) {
        pushTo(index.wildcards, prefix, item);
        index.maxDepth = Math.max(index.maxDepth, literal);
      } else pushTo(index.literals, prefix, item);
    }
  }
  index.depths = [...new Set(graph.projects.map((project) => segmentsOf(project.folder).length))].toSorted((left, right) => right - left);
  index.maxDepth = Math.max(index.maxDepth, index.depths[0] ?? 0);
  return index;
}

/** Folder keys above a file by depth ("" at 0, then `a`, `a/b`, ...), built once in one pass up to the deepest depth any lookup uses. */
function ancestorsOf(index: Index, segments: readonly string[]): string[] {
  const last = Math.min(segments.length - 1, index.maxDepth);
  const keys = [""];
  let key = "";
  for (let at = 0; at < last; at += 1) {
    key = at === 0 ? segments[0] : `${key}/${segments[at]}`;
    keys.push(key);
  }
  return keys;
}

/** Projects of the deepest folder at or above the file that holds any. */
function closestProjects(index: Index, ancestors: readonly string[]): DotnetProject[] {
  for (const depth of index.depths) {
    if (depth >= ancestors.length) continue;
    const found = index.byFolder.get(ancestors[depth]);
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
 * Matching steps one file may spend on wildcard items before it is decided without them (CWE-400). Measured: a file
 * against 180 realistic globs that all reach it (no folder prefix) spends about 5 000 steps, so the cap is 4x that; at about 3.5 ns a
 * step a file costs at most 70 us (20k files: 1.4 s, 100k: 7 s on the worst hostile shape).
 */
export const MATCH_STEPS_PER_FILE = 20_000;

const matches = (item: Item, segments: readonly string[]) => matchSegments(item.segments, segments) && !item.excludes.some((exclude) => matchSegments(exclude, segments));

/** The wildcard items matching the file, folder by folder from the root down; `tripped` = the item that drained the file's step budget (hits are then void). */
function wildcardHits(index: Index, segments: readonly string[], ancestors: readonly string[]): { hits: Item[]; tripped?: Item } {
  const hits: Item[] = [];
  stepsLeft = MATCH_STEPS_PER_FILE;
  try {
    for (const folder of ancestors) {
      for (const item of index.wildcards.get(folder) ?? []) {
        if (matches(item, segments)) hits.push(item);
        if (stepsLeft < 0) return { hits, tripped: item };
      }
    }
    return { hits };
  } finally {
    stepsLeft = Number.POSITIVE_INFINITY;
  }
}

export function createFileOwners(graph: DotnetGraph, indexedCsFiles: Iterable<string>): FileOwners {
  const index = indexProjects(graph);
  const indexed = new Set<string>();
  for (const file of indexedCsFiles) indexed.add(normalizePath(file).toLowerCase());
  const memo = new Map<string, { folders: readonly string[]; files: readonly string[] }>();
  const missingWarnings: ProjectFileWarning[] = [];

  // Wildcard matching is bounded twice: paths past MAX_PATH_SEGMENTS match no wildcard item, and a file that spends
  // MATCH_STEPS_PER_FILE steps is decided without them. Both are counted as files are decided and reported once each.
  let deep = 0;
  let spent = 0;
  let spentFrom: DotnetProject | undefined;

  /** The projects owning the file, in project-model order. */
  const owning = (key: string): DotnetProject[] => {
    const segments = segmentsOf(key);
    const ancestors = ancestorsOf(index, segments);
    const closest = closestProjects(index, ancestors);
    const events = new Map<DotnetProject, Item[]>();
    for (const item of index.literals.get(segments.join("/")) ?? []) pushTo(events, item.project, item);
    if (segments.length > MAX_PATH_SEGMENTS) {
      if (index.wildcards.size > 0) deep += 1;
    } else {
      const { hits, tripped } = wildcardHits(index, segments, ancestors);
      if (tripped === undefined) for (const item of hits) pushTo(events, item.project, item);
      else {
        spent += 1;
        if (spentFrom === undefined || byCodeUnit(tripped.project.file, spentFrom.file) < 0) spentFrom = tripped.project;
      }
    }
    // A Set: up to MAX_PROJECT_FILES projects can share one folder, `includes` per project would be quadratic (CWE-400).
    const closestSet = new Set(closest);
    return [...new Set([...closest, ...events.keys()])].filter((project) => {
      let owned = closestSet.has(project) && project.compile.defaults && !underOutput(project, key);
      for (const item of (events.get(project) ?? []).toSorted((left, right) => left.order - right.order)) owned = item.op === "include";
      return owned;
    });
  };

  const decided = (file: string) => {
    const key = normalizePath(file).toLowerCase();
    let owners = memo.get(key);
    if (owners === undefined) {
      const projects = isCs(key) ? owning(key) : [];
      owners = { folders: [...new Set(projects.map((project) => project.folder))].toSorted(byCodeUnit), files: projects.map((project) => project.file).toSorted(byCodeUnit) };
      memo.set(key, owners);
    }
    return owners;
  };
  const ownersOf = (file: string): readonly string[] => decided(file).folders;

  const reason = (file: string): string | undefined => {
    if (ownersOf(file).length > 0) return undefined;
    const closest = closestProjects(index, ancestorsOf(index, segmentsOf(normalizePath(file).toLowerCase())));
    if (closest.length === 0) return "below no .csproj";
    const switchedOff = closest.find((project) => !project.compile.defaults);
    return switchedOff === undefined ? `removed by ${shown(closest[0].file)}` : `default items off in ${shown(switchedOff.file)}`;
  };

  for (const project of graph.projects) {
    const missing = project.compile.items.filter((item) => item.op === "include" && !hasWildcard(item.pattern) && isCs(item.pattern.toLowerCase()) && !indexed.has(segmentsOf(item.pattern).join("/")));
    if (missing.length > 0) missingWarnings.push({ file: project.file, reason: `${missing.length} compile item(s) match no analysed file (first: ${shown(missing[0].pattern, 100)}); check the paths.` });
  }
  return {
    ownersOf,
    projectFilesOf: (file) => decided(file).files,
    reason,
    // Read after the files were decided: the limit warnings grow as files are.
    get warnings(): readonly ProjectFileWarning[] {
      const limits: ProjectFileWarning[] = [];
      if (spentFrom !== undefined) limits.push({ file: spentFrom.file, reason: `${spent} file(s) were decided without their wildcard compile items: matching them passes the per-file work limit (first project: ${shown(spentFrom.file, 100)}); they may read as owned by their default project. Use fewer, narrower globs.` });
      if (deep > 0) limits.push({ file: [...graph.projects].find((project) => project.compile.items.some((item) => hasWildcard(item.pattern)))?.file ?? ".", reason: `${deep} file(s) nested deeper than ${MAX_PATH_SEGMENTS} segments match no wildcard compile item.` });
      return [...limits, ...missingWarnings];
    },
    clear: () => {
      memo.clear();
      spent = 0;
      deep = 0;
      spentFrom = undefined;
    },
  };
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
