/**
 * Undeclared and unused C# project references (#898): a pure pass over the file edges, the file owners and the project
 * graph. Findings, never rule violations: they do not fail a check.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import type { DotnetReferenceFindings, UndeclaredReference, UnusedReference } from "../../shared/architecture-model";
import { byCodeUnit, ROOT_UNIT } from "./architectureUnits";
import type { FileOwners } from "./dotnetFileOwners";
import type { DotnetGraph, DotnetProject } from "./dotnetProjects";

export interface FileEdge {
  source: string;
  target: string;
  line?: number;
}

const adjacencies = new WeakMap<DotnetGraph, Map<string, string[]>>();
const closures = new WeakMap<DotnetGraph, Map<string, ReadonlySet<string>>>();

function successors(graph: DotnetGraph): Map<string, string[]> {
  let found = adjacencies.get(graph);
  if (found === undefined) {
    found = new Map();
    for (const { fromFolder, toFolder } of graph.refs) {
      const list = found.get(fromFolder);
      if (list === undefined) found.set(fromFolder, [toFolder]);
      else list.push(toFolder);
    }
    adjacencies.set(graph, found);
  }
  return found;
}

/** The folder and every project folder reachable through `ProjectReference`s (SDK projects flow them transitively). A visited set ends textual cycles. */
export function closureOf(graph: DotnetGraph, folder: string): ReadonlySet<string> {
  let memo = closures.get(graph);
  if (memo === undefined) {
    memo = new Map();
    closures.set(graph, memo);
  }
  const known = memo.get(folder);
  if (known !== undefined) return known;
  const next = successors(graph);
  const seen = new Set([folder]);
  const pending = [folder];
  for (let at = pending.pop(); at !== undefined; at = pending.pop()) {
    for (const target of next.get(at) ?? []) {
      if (!seen.has(target)) {
        seen.add(target);
        pending.push(target);
      }
    }
  }
  memo.set(folder, seen);
  return seen;
}

/** The workspace root is "" in the project model; findings name it like its unit (`ROOT_UNIT`), so a finding matches its unit edge. */
const label = (folder: string) => (folder === "" ? ROOT_UNIT : folder);

const byFolders = new WeakMap<DotnetGraph, Map<string, DotnetProject[]>>();

/** Projects of each folder, built once per graph (no scan of every project per pair). */
function projectsIn(graph: DotnetGraph, folder: string): readonly DotnetProject[] {
  let found = byFolders.get(graph);
  if (found === undefined) {
    found = Map.groupBy(graph.projects, (project) => project.folder);
    byFolders.set(graph, found);
  }
  return found.get(folder) ?? [];
}

/** The `.csproj` of a folder: the first by code unit (a folder can hold several). */
function projectFileOf(graph: DotnetGraph, folder: string): DotnetProject | undefined {
  return projectsIn(graph, folder).toSorted((left, right) => byCodeUnit(left.file, right.file))[0];
}

/** Something the reader cannot see may add a reference to this folder's projects: Directory.Build.props/targets, an `<Import>`, a refused reference. */
function maybeHidden(graph: DotnetGraph, folder: string): boolean {
  return graph.hasBuildProps(folder) || projectsIn(graph, folder).some((project) => project.hasImport || project.incomplete);
}

interface Pair {
  source: string;
  target: string;
  files: Map<string, FileEdge>;
}

const edgeOrder = (left: FileEdge, right: FileEdge) => byCodeUnit(left.source, right.source) || byCodeUnit(left.target, right.target);

/** Records, for each source owner, the projects its file uses and, when the target is out of the source's closure, the undeclared pair. */
function noteEdge(edge: FileEdge, from: readonly string[], to: readonly string[], graph: DotnetGraph, undeclared: Map<string, Pair>, used: Map<string, Set<string>>): void {
  for (const source of from) {
    const bag = used.get(source) ?? new Set<string>();
    for (const target of to) bag.add(target);
    used.set(source, bag);
    const closure = closureOf(graph, source);
    if (to.some((target) => closure.has(target))) continue;
    for (const target of to) {
      const key = `${source}\0${target}`;
      const pair = undeclared.get(key) ?? { source, target, files: new Map() };
      pair.files.set(`${edge.source}\0${edge.target}`, edge);
      undeclared.set(key, pair);
    }
  }
}

/** Per source project: the file pairs whose target owners all lie outside the source's closure, and the projects its files use. */
function usage(fileEdges: readonly FileEdge[], owners: FileOwners, graph: DotnetGraph) {
  const undeclared = new Map<string, Pair>();
  const used = new Map<string, Set<string>>();
  const sourceFolders = new Set<string>();
  for (const edge of fileEdges) {
    const from = owners.ownersOf(edge.source);
    const to = owners.ownersOf(edge.target);
    for (const source of from) sourceFolders.add(source);
    if (from.length > 0 && to.length > 0) noteEdge(edge, from, to, graph, undeclared, used);
  }
  return { undeclared: [...undeclared.values()], used, sourceFolders };
}

function undeclaredOf(pairs: readonly Pair[], graph: DotnetGraph): UndeclaredReference[] {
  return pairs.flatMap((pair): UndeclaredReference[] => {
    const project = projectFileOf(graph, pair.source);
    if (project === undefined) return [];
    const example = [...pair.files.values()].toSorted(edgeOrder)[0];
    return [{
      sourceProject: label(pair.source),
      targetProject: label(pair.target),
      declaredIn: project.file,
      fileEdgeCount: pair.files.size,
      example: { source: example.source, target: example.target, ...(example.line === undefined ? {} : { line: example.line }) },
      confidence: maybeHidden(graph, pair.source) ? "medium" : "high",
    }];
  }).toSorted((left, right) => byCodeUnit(left.sourceProject, right.sourceProject) || byCodeUnit(left.targetProject, right.targetProject));
}

/** Above this many project-to-project references the unused pass is skipped (its cost grows with references x closure size); callers say so. */
export const MAX_UNUSED_REFS = 5000;

/** The distinct projects each of `targets` reaches: how many of the closures hold each project. */
function reachCounts(graph: DotnetGraph, targets: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const target of targets) for (const reached of closureOf(graph, target)) counts.set(reached, (counts.get(reached) ?? 0) + 1);
  return counts;
}

/**
 * A direct reference A -> B no file of A needs: A's files use nothing of B, and every project of closure(B) they do use is
 * also reached through A's other references. A project owning no analysed file is not judged (nothing to conclude).
 */
function unusedOf(graph: DotnetGraph, used: ReadonlyMap<string, ReadonlySet<string>>, owning: ReadonlySet<string>): UnusedReference[] {
  const found: UnusedReference[] = [];
  if (graph.refs.length > MAX_UNUSED_REFS) return found;
  const bySource = Map.groupBy(graph.refs, (ref) => ref.fromFolder);
  for (const [source, refs] of bySource) {
    if (!owning.has(source)) continue;
    const usedByA = used.get(source) ?? new Set<string>();
    // How many of A's references reach each project: "reached elsewhere" is that count minus the reference's own closure.
    const reached = reachCounts(graph, refs.map((ref) => ref.toFolder));
    for (const ref of refs) {
      if (usedByA.has(ref.toFolder)) continue;
      const own = closureOf(graph, ref.toFolder);
      const needed = [...own].some((target) => usedByA.has(target) && (reached.get(target) ?? 0) - 1 === 0);
      if (!needed) found.push({ sourceProject: label(ref.fromFolder), targetProject: label(ref.toFolder), declaredIn: ref.declaredIn, confidence: "low" });
    }
  }
  return found.toSorted((left, right) => byCodeUnit(left.sourceProject, right.sourceProject) || byCodeUnit(left.targetProject, right.targetProject));
}

/**
 * Undeclared: a file edge from a file of project S to a file of T where T is neither S nor reached from S through
 * `ProjectReference`s. Unused: a declared reference nothing needs (low confidence: DI, reflection, XAML, analyzers).
 * Edges from or to files no project owns are never findings.
 */
export function dotnetReferenceFindings(
  fileEdges: readonly FileEdge[],
  owners: FileOwners,
  graph: DotnetGraph,
  options: { ownedFiles?: Iterable<string>; unused?: boolean } = {},
): DotnetReferenceFindings {
  const { undeclared, used, sourceFolders } = usage(fileEdges, owners, graph);
  // A project owning files but sending no edge is judged too; one owning no file stays unjudged (nothing to conclude).
  for (const file of options.ownedFiles ?? []) for (const folder of owners.ownersOf(file)) sourceFolders.add(folder);
  return { undeclared: undeclaredOf(undeclared, graph), unused: options.unused === false ? [] : unusedOf(graph, used, sourceFolders) };
}
