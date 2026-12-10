/**
 * Shared directed-cycle detection for analyzer and webview graphs.
 * No vscode imports — safe in both layers.
 */

function getFinishOrder(adjacency: Map<string, string[]>): string[] {
  const visited = new Set<string>();
  const finishOrder: string[] = [];
  for (const node of adjacency.keys()) {
    const stack = [{ node, exiting: false }];
    while (stack.length > 0) {
      const entry = stack.pop()!;
      if (entry.exiting) {
        finishOrder.push(entry.node);
        continue;
      }
      if (visited.has(entry.node)) continue;
      visited.add(entry.node);
      stack.push({ node: entry.node, exiting: true });
      for (const neighbor of adjacency.get(entry.node) ?? []) {
        stack.push({ node: neighbor, exiting: false });
      }
    }
  }

  return finishOrder;
}

function findComponents(reverse: Map<string, string[]>, finishOrder: string[]): Map<string, number> {
  const components = new Map<string, number>();
  for (const node of finishOrder) {
    if (components.has(node)) continue;
    const component = components.size;
    const stack = [node];
    components.set(node, component);
    while (stack.length > 0) {
      for (const neighbor of reverse.get(stack.pop()!) ?? []) {
        if (!components.has(neighbor)) {
          components.set(neighbor, component);
          stack.push(neighbor);
        }
      }
    }
  }
  return components;
}

interface CycleEdge {
  source: string;
  target: string;
  relationType?: string;
}

/**
 * Edges that can close a cycle: a pair with a `containment` edge (Rust `mod x;`) is dropped, even
 * when a use edge of the same pair was recorded too, since Rust lets a parent and the child it
 * declares reference each other.
 */
export function withoutContainment<E extends CycleEdge>(edges: readonly E[]): E[] {
  const contained = new Set(edges.filter((e) => e.relationType === "containment").map((e) => `${e.source}\0${e.target}`));
  return edges.filter((e) => !contained.has(`${e.source}\0${e.target}`));
}

/**
 * An edge belongs to a cycle exactly when its endpoints are in the same
 * strongly connected component. Iterative Kosaraju traversal keeps this
 * O(V + E) and avoids call-stack overflow on deep dependency graphs.
 */
export function detectCycleEdges(
  edges: Array<{ source: string; target: string }>,
): Set<string> {
  return new Set(edgesInCycles(edges).cycleEdges.map(({ source, target }) => `${source}->${target}`));
}

/** The usage edges inside a strongly connected component, with each node's component. */
function edgesInCycles<E extends CycleEdge>(edges: readonly E[]): { cycleEdges: E[]; components: Map<string, number> } {
  const usage = withoutContainment(edges);
  const adjacency = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const { source, target } of usage) {
    if (!adjacency.has(source)) adjacency.set(source, []);
    if (!adjacency.has(target)) adjacency.set(target, []);
    adjacency.get(source)?.push(target);
    if (!reverse.has(target)) reverse.set(target, []);
    reverse.get(target)?.push(source);
  }

  const finishOrder = getFinishOrder(adjacency);
  finishOrder.reverse();
  const components = findComponents(reverse, finishOrder);
  return { cycleEdges: usage.filter(({ source, target }) => components.get(source) === components.get(target)), components };
}

/** Whether a cycle runs at runtime: `type-only` only when every import closing it is type-only (#740). */
export type CycleKind = "runtime" | "type-only";

/**
 * Cycle edges (`source->target`) split by kind in one pass (#745): a component whose every edge is
 * type-only is erased at runtime and drawn apart; a component with one runtime edge stays runtime.
 */
export function cycleEdgesByKind(edges: ReadonlyArray<CycleEdge & { typeOnly?: boolean }>): Record<"runtime" | "typeOnly", Set<string>> {
  const { cycleEdges, components } = edgesInCycles(edges);
  const runtimeComponents = new Set(cycleEdges.filter((edge) => !edge.typeOnly).map(({ source }) => components.get(source)));
  const byKind = { runtime: new Set<string>(), typeOnly: new Set<string>() };
  for (const { source, target } of cycleEdges) {
    byKind[runtimeComponents.has(components.get(source)) ? "runtime" : "typeOnly"].add(`${source}->${target}`);
  }
  return byKind;
}

/** Kind of each cycle (files in order, the first repeated last) over `edges` (#745). */
export function cycleKinds(cycles: readonly (readonly string[])[], edges: ReadonlyArray<CycleEdge & { typeOnly?: boolean }>): CycleKind[] {
  const typeOnly = new Set(edges.filter((edge) => edge.typeOnly).map(({ source, target }) => `${source}\0${target}`));
  return cycles.map((cycle) => (cycle.slice(1).every((file, index) => typeOnly.has(`${cycle[index]}\0${file}`)) ? "type-only" : "runtime"));
}

/** Scope of a cycle that holds a `.cs` file (#899): inside one project, across projects, or with a file no project owns. */
export type CycleScope = "intra-project" | "cross-project" | "unowned";
/** Absolute normalized file -> owner project folders. Key present = `.cs` file (`[]` = unowned); key absent = non-`.cs` file. */
export type FileOwnerMap = Readonly<Record<string, readonly string[]>>;
/** Why a file counts as unowned: no `.csproj` above it takes it, a `.csproj` above it could not be read, or it has more than MAX_OWNERS_PER_FILE owners. */
export type UnownedReason = "no-csproj" | "unreadable-csproj" | "too-many-owners";
/** `unownedReasons` is index-aligned with `unownedFiles`. */
export interface CycleScopeInfo { scope: CycleScope; projects: string[]; unownedFiles?: string[]; unownedReasons?: UnownedReason[] }

/** A file with more owners than this is `unowned` (reason "too-many-owners": "more than 32 owning projects"), never truncated. */
export const MAX_OWNERS_PER_FILE = 32;
/** `cycleScopes` scores at most this many cycles (the rest are `null`) ... */
export const MAX_SCOPED_CYCLES = 1000;
/** ... and at most this many files per cycle. */
export const MAX_SCOPED_FILES = 1000;

/** True when `owners` is over the per-file cap (consumers word the reason "more than 32 owning projects"). */
export function hasTooManyOwners(owners: readonly string[]): boolean {
  return owners.length > MAX_OWNERS_PER_FILE;
}

/** True when `cycleScopes` left some cycle unscored because of its caps (consumers set `cycleScopesTruncated`). */
export function cycleScopesTruncated(cycles: readonly (readonly string[])[]): boolean {
  return cycles.length > MAX_SCOPED_CYCLES || cycles.slice(0, MAX_SCOPED_CYCLES).some((cycle) => cycle.length > MAX_SCOPED_FILES + 1);
}

/**
 * Same result as `normalizePath` (src/shared/path.ts) for owner keys; kept here because that module imports `node:path`
 * and this one is bundled into the webview.
 */
function normalizeKey(file: string): string {
  let key = file.replaceAll("\\", "/");
  const unc = key.startsWith("//");
  key = unc ? `//${key.slice(2).replaceAll(/\/+/g, "/")}` : key.replaceAll(/\/+/g, "/");
  if (/^[A-Za-z]:\//.test(key)) key = key[0].toLowerCase() + key.slice(1);
  return key.length > 1 && key.endsWith("/") && !/^[a-zA-Z]:\/$/.test(key) ? key.slice(0, -1) : key;
}

const byName = (a: string, b: string) => (a < b ? -1 : Number(a > b));

/** Owners of a file for scoring: undefined = foreign (no key), [] = unowned or over the cap. */
function scoringOwners(owners: FileOwnerMap, file: string): readonly string[] | undefined {
  const key = normalizeKey(file);
  if (!Object.hasOwn(owners, key)) return undefined;
  return hasTooManyOwners(owners[key]) ? [] : owners[key];
}

/** Reason a file is unowned: over the owner cap, below a `.csproj` that could not be read, else no `.csproj` takes it.
 * shortcut: unreadable folders come from the shown (escaped, capped) warning path, so a folder with control characters or over 200 chars reads "no-csproj"; compare raw paths if that ever matters. */
function unownedReason(owners: FileOwnerMap, file: string, unreadableFolders: readonly string[]): UnownedReason {
  const key = normalizeKey(file);
  if (Object.hasOwn(owners, key) && hasTooManyOwners(owners[key])) return "too-many-owners";
  return unreadableFolders.some((folder) => key.startsWith(`${folder}/`)) ? "unreadable-csproj" : "no-csproj";
}

function scopeOfCycle(cycle: readonly string[], owners: FileOwnerMap, unreadableFolders: readonly string[]): CycleScopeInfo | null {
  const files = cycle.length > 1 && cycle[0] === cycle.at(-1) ? cycle.slice(0, -1) : cycle;
  if (files.length > MAX_SCOPED_FILES) return null;
  const owned = files.map((file) => scoringOwners(owners, file));
  if (owned.every((entry) => entry === undefined)) return null;
  const unownedFiles = files.filter((_, index) => !owned[index]?.length);
  if (unownedFiles.length > 0) {
    return { scope: "unowned", projects: [], unownedFiles, unownedReasons: unownedFiles.map((file) => unownedReason(owners, file, unreadableFolders)) };
  }
  const lists = owned as readonly (readonly string[])[];
  const common = new Set(lists[0]);
  for (const list of lists) for (const folder of common) if (!list.includes(folder)) common.delete(folder);
  if (common.size > 0) return { scope: "intra-project", projects: [...common].sort(byName) };
  return { scope: "cross-project", projects: [...new Set(lists.flat())].sort(byName) };
}

/**
 * Scope of each cycle (files in order, first repeated last; input never mutated) (#899). `null` = no `.cs` file in the cycle,
 * or over the caps; `undefined` only when `owners` is undefined (no .NET model), whatever the other cycles hold.
 * `unreadableFolders`: absolute normalized folders of `.csproj` files that could not be read (reason "unreadable-csproj").
 */
export function cycleScopes(
  cycles: readonly (readonly string[])[],
  owners: FileOwnerMap | undefined,
  unreadableFolders: readonly string[] = [],
): (CycleScopeInfo | null)[] | undefined {
  if (owners === undefined) return undefined;
  const folders = unreadableFolders.map(normalizeKey);
  return cycles.map((cycle, index) => (index < MAX_SCOPED_CYCLES ? scopeOfCycle(cycle, owners, folders) : null));
}

/** Scored cycles inside one project, and the other scored ones (cross-project or unowned). */
export function countScopes(scopes: readonly (CycleScope | null)[]): { intra: number; cross: number } {
  const intra = scopes.filter((scope) => scope === "intra-project").length;
  return { intra, cross: scopes.filter((scope) => scope !== null).length - intra };
}

interface ScopeVerdict { hasCs: boolean; intra: boolean; unowned?: string }

const intersect = (common: ReadonlySet<string> | null, own: readonly string[]): Set<string> =>
  new Set(common === null ? own : own.filter((folder) => common.has(folder)));

/** Verdict of one strongly connected component: has a `.cs` file, one project owns every file, first file nobody owns. */
function verdictOf(members: readonly string[], owners: FileOwnerMap): ScopeVerdict {
  let hasCs = false;
  let unowned: string | undefined;
  let common: Set<string> | null = null;
  for (const file of members) {
    const own = scoringOwners(owners, file);
    hasCs ||= own !== undefined;
    if (!own?.length) unowned ??= file;
    else common = intersect(common, own);
  }
  return { hasCs, intra: unowned === undefined && common !== null && common.size > 0, unowned };
}

/** Files of each component that holds a cycle edge. */
function membersOf(components: Map<string, number>, wanted: Set<number | undefined>): Map<number, string[]> {
  const members = new Map<number, string[]>();
  for (const [file, component] of components) {
    if (!wanted.has(component)) continue;
    const list = members.get(component) ?? [];
    list.push(file);
    members.set(component, list);
  }
  return members;
}

/**
 * Cycle edges (`source->target`) split by file scope (#899), over the strongly connected components of the whole graph
 * (uncapped, iterative). Pass the runtime edges: type-only handling is the caller's. An edge is `intra` when its component holds
 * a `.cs` file and one project owns every file of it, else `defect`; a component with no `.cs` file gets no flag.
 * `unowned`: defect edge key -> first file of its component no project owns (or a non-`.cs` file).
 * Conservative: an intra edge whose component also holds a foreign file is `defect`.
 */
export function cycleEdgesByScope(edges: ReadonlyArray<CycleEdge>, owners: FileOwnerMap): { intra: Set<string>; defect: Set<string>; unowned: Map<string, string> } {
  const { cycleEdges, components } = edgesInCycles(edges);
  const result = { intra: new Set<string>(), defect: new Set<string>(), unowned: new Map<string, string>() };
  const verdicts = new Map<number, ScopeVerdict>();
  for (const [component, members] of membersOf(components, new Set(cycleEdges.map(({ source }) => components.get(source))))) {
    verdicts.set(component, verdictOf(members, owners));
  }
  for (const { source, target } of cycleEdges) {
    const verdict = verdicts.get(components.get(source) as number);
    if (!verdict?.hasCs) continue;
    const key = `${source}->${target}`;
    if (verdict.intra) result.intra.add(key);
    else result.defect.add(key);
    if (!verdict.intra && verdict.unowned !== undefined) result.unowned.set(key, verdict.unowned);
  }
  return result;
}

/**
 * Legacy wrapper: returns the set of node IDs involved in at least one cycle.
 * Kept for backward compatibility with the ReactFlow file-level cycle renderer.
 */
export function detectCycles(
  edges: Array<{ source: string; target: string }>,
): Set<string> {
  const cycleEdgeKeys = detectCycleEdges(edges);
  const cycleNodes = new Set<string>();
  for (const key of cycleEdgeKeys) {
    const arrowIdx = key.indexOf("->");
    cycleNodes.add(key.slice(0, arrowIdx));
    cycleNodes.add(key.slice(arrowIdx + 2));
  }
  return cycleNodes;
}

/**
 * Given a set of edges and the cycle node set, returns the IDs of edges
 * that belong to a directed cycle and have both endpoints in cycleNodes.
 *
 * @param edges - All edges to check
 * @param cycleNodes - Set of node IDs in cycles (from detectCycles)
 * @returns Array of edge identifiers (source+target+type) that form cycles
 */
export function getCyclicEdgeIds(
  edges: Array<{ source: string; target: string }>,
  cycleNodes: Set<string>,
): string[] {
  const cycleEdges = detectCycleEdges(edges);
  return edges
    .filter((e) => cycleNodes.has(e.source) && cycleNodes.has(e.target) && cycleEdges.has(`${e.source}->${e.target}`))
    .map((e) => `${e.source}::${e.target}`);
}
