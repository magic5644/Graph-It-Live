/**
 * Impact of a method of a non-C# file (#975). The symbol graph has no entry for a method called on an instance, so
 * the callers come from the call graph. Shared by the MCP tool and the VS Code language model tools: takes its
 * sources as arguments and never reads `workerState`. NO vscode imports.
 */

import type { Database } from "sql.js";
import { MAX_CALL_GRAPH_ITEMS, shownText, walkCallers, walkCallGraph, type CallGraphWalk } from "@/analyzer/callgraph/csharpSymbolTools";
import { shiftIdLine, shownRelation } from "@/analyzer/callgraph/CallGraphRelations";
import { notIndexedReason } from "@/analyzer/callgraph/CallGraphSymbolLookup";
import { extractionFailure } from "@/analyzer/callgraph/CallGraphIndexer";
import { fileExtToLang, type GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { MAX_CSHARP_ID_CHARS } from "@/analyzer/languages/csharpLimits";
import { SpiderError, SpiderErrorCode, type SymbolDependency, type SymbolInfo } from "@/analyzer/types";
import { readCurrentFile } from "@/analyzer/utils/currentFile";
import { pythonDeclarations } from "@/analyzer/utils/pythonSignatures";
import { visibleText } from "@/analyzer/utils/skippedFiles";
import { checkSymbolInFile, type SymbolCheck } from "@/analyzer/utils/SymbolLookup";
import { normalizePath } from "@/shared/path";
import { toWorkspaceRelativePath } from "@/shared/pathSecurity";
import type { CsharpPaging, ImpactedItem } from "../types";
import { indexedRelativePath, nextPageCommand } from "./csharpCallGraph";

/** A symbol of one file, from its single-file extraction or from the call graph index (0-based lines). */
export interface MemberNode {
  id: string;
  name: string;
  type: string;
  startLine: number;
  startCol: number;
  endLine: number;
  owner?: string;
}

export interface MemberRoute {
  name: string;
  /** Qualified name of the owner (`Service`, `Outer.Builder`). */
  owner: string;
  roots: MemberNode[];
}

export const PARTIAL_CALLERS_NOTE = "Calls outside a function, and calls whose receiver type is not resolved (untyped, dynamic, inherited, interface-typed), are not tracked, so some callers may be missing.";

/** Callers were left out that no next page returns. */
export const CUT_CALLERS_NOTE = ` The list is cut: it holds the nearest callers only, at most ${MAX_CALL_GRAPH_ITEMS} from the call graph and ${MAX_CALL_GRAPH_ITEMS} found by symbol name.`;

export const noCallerNote = (name: string): string =>
  `No caller of '${name}' was found in the call graph. Calls outside a function, and calls whose receiver type is not resolved (untyped, dynamic, inherited, interface-typed), are not tracked, so this does not prove the change is safe.`;

export const undeterminedNote = (name: string, reason: string): string =>
  `Callers of '${name}' could not be determined (${reason}), so this does not prove the change is safe.`;

/** A name the file writes but its symbol graph does not list: nothing about it was checked. */
export const unverifiedNote = (name: string, direction: "callers" | "callees"): string => {
  const safety = direction === "callers" ? " This does not prove the change is safe." : "";
  return `'${shownText(name)}' is not listed in the symbol graph of this file, so its ${direction} were not verified. Run query_call_graph with direction=${direction} to read them.${safety}`;
};

export const TYPE_KINDS = new Set(["class", "interface", "type"]);
/** Languages whose methods the symbol graph names `Class.method`; Python and Rust ones are bare, Go and Java have none. */
const QUALIFIED_METHOD_LANGS = new Set<string>(["typescript", "javascript"]);
const MAX_LISTED_OWNERS = 20;

interface OpenRange {
  node: MemberNode;
  path: string;
}

/** `names` is empty at top level; `scope` is the enclosing type, absent when the index stores the owner. */
interface Owner {
  names: string[];
  scope?: MemberNode;
}

function ownerOf(node: MemberNode, parent: OpenRange | undefined): Owner | null {
  if (node.owner) return { names: node.owner.split(",") };
  if (!parent) return { names: [] };
  return TYPE_KINDS.has(parent.node.type) ? { names: [parent.path], scope: parent.node } : null;
}

/** A one-line type is read as a sibling of the types that follow it on its line, not as their owner. */
function typePath(node: MemberNode, parent: OpenRange | undefined): string {
  const nested = parent && TYPE_KINDS.has(parent.node.type) && parent.node.startLine !== parent.node.endLine;
  return nested ? `${parent.path}.${node.name}` : node.name;
}

/**
 * The owner of each node (no name = top level, null = local to a function): the stored `owner` (Rust type and
 * trait, Go receiver), else the innermost enclosing node. One sorted pass with a stack of open ranges.
 * shortcut: nodes carry no end column, so a one-line function never contains anything (a sibling on the same line
 * would look nested); a local of a one-line method reads as a member of its class.
 */
export function ownersOf(nodes: MemberNode[]): Map<MemberNode, Owner | null> {
  const owners = new Map<MemberNode, Owner | null>();
  const open: OpenRange[] = [];
  for (const node of [...nodes].sort((a, b) => a.startLine - b.startLine || a.startCol - b.startCol)) {
    while (open.length > 0 && open.at(-1)!.node.endLine < node.endLine) open.pop();
    const parent = open.at(-1);
    owners.set(node, ownerOf(node, parent));
    if (TYPE_KINDS.has(node.type)) open.push({ node, path: typePath(node, parent) });
    else if (node.startLine !== node.endLine) open.push({ node, path: node.name });
  }
  return owners;
}

const matchesOwner = (owners: string[], wanted: string): boolean => owners.some((owner) => owner === wanted || owner.endsWith(`.${wanted}`));

/** The owner part (undefined for a bare name) and the member name of `init` or `Service.init`. */
function splitName(symbolName: string): [string | undefined, string] {
  const dot = symbolName.lastIndexOf(".");
  return dot < 0 ? [undefined, symbolName] : [symbolName.slice(0, dot), symbolName.slice(dot + 1)];
}

/** The members called `name`, of the `wanted` owner when one is given, by the first name of their owner. */
function membersByOwner(nodes: MemberNode[], owners: Map<MemberNode, Owner | null>, wanted: string | undefined, name: string): Map<string, MemberNode[]> {
  const byOwner = new Map<string, MemberNode[]>();
  for (const node of nodes) {
    if (node.name !== name || TYPE_KINDS.has(node.type)) continue;
    const own = owners.get(node)?.names;
    if (!own?.length || (wanted !== undefined && !matchesOwner(own, wanted))) continue;
    const group = byOwner.get(own[0]);
    if (group) group.push(node);
    else byOwner.set(own[0], [node]);
  }
  return byOwner;
}

/**
 * The members `symbolName` (`init` or `Service.init`) names, or undefined when it is not a member: a top-level symbol
 * of that exact name wins, a type is never a member. Members of several owners are ambiguous, never merged.
 */
export function routeMember(nodes: MemberNode[], symbolName: string, fileLabel: string): MemberRoute | undefined {
  const owners = ownersOf(nodes);
  if (nodes.some((node) => node.name === symbolName && owners.get(node)?.names.length === 0)) return undefined;
  const [wanted, name] = splitName(symbolName);
  const byOwner = membersByOwner(nodes, owners, wanted, name);
  if (byOwner.size === 0) return undefined;
  // An owner written in full wins over the nested owners that end with it (`B` over `A.B`).
  const exact = wanted === undefined ? undefined : byOwner.get(wanted);
  if (!exact && byOwner.size > 1) {
    throw ambiguousOwners(symbolName, [...byOwner].map(([owner, [first]]) => ({ name: `${owner}.${name}`, line: first.startLine + 1 })), fileLabel);
  }
  const [owner, roots] = exact ? [wanted!, exact] : [...byOwner][0];
  if (ownerDeclarations(nodes, owners, owner, roots) > 1) throw sameOwnerName(`${owner}.${name}`, roots, fileLabel);
  return { name, owner, roots };
}

/** How many types the members of one owner name belong to: two function-local classes, or two modules, may share it. */
function ownerDeclarations(nodes: MemberNode[], owners: Map<MemberNode, Owner | null>, owner: string, roots: MemberNode[]): number {
  if (roots.length < 2) return 1;
  const scopes = new Set(roots.map((root) => owners.get(root)?.scope));
  if (!scopes.has(undefined)) return scopes.size;
  const typeName = splitName(owner)[1];
  return nodes.filter((node) => TYPE_KINDS.has(node.type) && node.name === typeName).length;
}

export const listLimited = (items: string[]): string =>
  items.slice(0, MAX_LISTED_OWNERS).join(", ") + (items.length > MAX_LISTED_OWNERS ? `, and ${items.length - MAX_LISTED_OWNERS} more` : "");

export function ambiguousOwners(symbolName: string, candidates: Array<{ name: string; line: number }>, fileLabel: string): SpiderError {
  const listed = listLimited(candidates.map(({ name, line }) => `${shownText(name)} (line ${line})`));
  return new SpiderError(
    `Symbol '${shownText(symbolName)}' matches members of ${candidates.length} owners in ${fileLabel}: ${listed}. Pass one of these qualified names as symbolName.`,
    SpiderErrorCode.AMBIGUOUS_REFERENCE,
  );
}

/** No qualified name tells these members apart: `query_call_graph` selects one by its line. */
function sameOwnerName(qualified: string, roots: MemberNode[], fileLabel: string): SpiderError {
  const lines = listLimited(roots.map((root) => String(root.startLine + 1)));
  return new SpiderError(
    `Symbol '${shownText(qualified)}' is declared by several types of the same name in ${fileLabel} (lines ${lines}). Run query_call_graph with startLine to read the callers of one.`,
    SpiderErrorCode.AMBIGUOUS_REFERENCE,
  );
}

/** The symbols of the symbol graph, none when it cannot read the file: the call graph nodes are then all that is known. */
export async function symbolsOf(request: RouteRequest): Promise<SymbolInfo[]> {
  try {
    return (await request.spider.getSymbolGraph(request.filePath)).symbols;
  } catch {
    return [];
  }
}

/**
 * Whether the file binds `name` at top level: `export const get = make()` has no call graph node, and its importers are
 * those of the variable, never of a method `get`. The symbol graph names a TS/JS method `Class.method`, so a bare name
 * is a top-level one; it names a Python method like a function and lists no variable, so the source is read.
 */
function bindsTopLevel(request: RouteRequest, lang: string, name: string, symbols: SymbolInfo[]): boolean {
  if (lang === "python") {
    try {
      return pythonDeclarations(readCurrentFile(request.filePath, request.rootDir)).names.has(name);
    } catch {
      // A link or a file replaced since its extraction: only the extraction is known.
      return false;
    }
  }
  return QUALIFIED_METHOD_LANGS.has(lang) && symbols.some((symbol) => symbol.name === name);
}

/**
 * A bare name that another type of the file declares without a call graph node (arrow property, abstract member) is
 * ambiguous too: only the symbol graph knows that member.
 */
function assertOnlyOwner(request: RouteRequest, route: MemberRoute, symbols: SymbolInfo[], fileLabel: string): void {
  const others = new Map<string, number>();
  for (const symbol of symbols) {
    const [owner, name] = splitName(symbol.name);
    if (name === route.name && owner !== undefined && !matchesOwner([route.owner], owner) && !matchesOwner([owner], route.owner)) others.set(symbol.name, symbol.line);
  }
  if (others.size === 0) return;
  const routed = { name: `${route.owner}.${route.name}`, line: route.roots[0].startLine + 1 };
  throw ambiguousOwners(request.symbolName, [routed, ...[...others].map(([name, line]) => ({ name, line }))], fileLabel);
}

/** The member a request names, read from the extraction and, for a bare name, from what only the symbol graph knows. */
export async function routeRequest(request: RouteRequest, lang: string, nodes: MemberNode[], fileLabel: string): Promise<MemberRoute | undefined> {
  const symbols = isBareNameOf(request.symbolName, nodes) ? await symbolsOf(request) : [];
  return routeWithSymbols(request, lang, nodes, symbols, fileLabel);
}

const isBareNameOf = (symbolName: string, nodes: MemberNode[]): boolean => !symbolName.includes(".") && nodes.some((node) => node.name === symbolName);

/** {@link routeRequest} with the symbols already read: a caller that also reads edges must not wait between the two. */
export function routeWithSymbols(request: RouteRequest, lang: string, nodes: MemberNode[], symbols: SymbolInfo[], fileLabel: string): MemberRoute | undefined {
  if (!isBareNameOf(request.symbolName, nodes)) return routeMember(nodes, request.symbolName, fileLabel);
  if (bindsTopLevel(request, lang, request.symbolName, symbols)) return undefined;
  const route = routeMember(nodes, request.symbolName, fileLabel);
  if (route) assertOnlyOwner(request, route, symbols, fileLabel);
  return route;
}

/** Whether the symbol graph may be asked the bare name: only where it can mean this member alone. */
export const asksBareName = (request: RouteRequest, lang: string, nodes: MemberNode[], route: MemberRoute): boolean =>
  !QUALIFIED_METHOD_LANGS.has(lang)
  && nodes.filter((node) => node.name === route.name).length === route.roots.length
  && !bindsTopLevel(request, lang, route.name, []);

/** The nodes of a file as stored. The database is read from disk: SQLite keeps text in an INTEGER column, so each value is checked. */
export function indexedNodes(db: Database, filePath: string): MemberNode[] {
  const rows = db.exec("SELECT id, name, type, start_line, start_col, end_line, owner FROM nodes WHERE path = ?", [normalizePath(filePath)]);
  return (rows[0]?.values ?? []).map(([id, name, type, startLine, startCol, endLine, owner]) => {
    if (![id, name, type, owner].every((value) => typeof value === "string") || ![startLine, startCol, endLine].every(Number.isSafeInteger)) {
      throw new Error("The call graph index holds an invalid row: run rebuild_index");
    }
    return { id, name, type, startLine, startCol, endLine, owner } as MemberNode;
  });
}

/** What choosing a member reads of a request. */
export type RouteRequest = Pick<MemberImpactRequest, "filePath" | "symbolName" | "rootDir" | "spider">;

export interface MemberImpactRequest {
  filePath: string;
  symbolName: string;
  rootDir: string;
  /** 1 = direct callers only. */
  depth: number;
  spider: {
    getSymbolGraph(filePath: string): Promise<{ symbols: SymbolInfo[] }>;
    getSymbolDependents(filePath: string, symbolName: string): Promise<SymbolDependency[]>;
  };
  withExtractor<T>(use: (extractor: GraphExtractor) => Promise<T>): Promise<T>;
  openDb(): Promise<Database>;
}

export interface MemberImpact {
  kind: "member";
  target: { id: string; filePath: string; relativePath: string; symbolName: string };
  items: ImpactedItem[];
  paging: CsharpPaging;
  /** What the answer does not prove: always present for a member. */
  note: string;
}

/** `failure`: why the file could not be extracted, when it could not. */
export type MemberImpactAnswer = MemberImpact | { kind: "other"; failure?: string };

/** Callers found so far, by id (1-based line). */
type Callers = Map<string, ImpactedItem>;

/** The id of an index node as `addCallers` keys it: bounded and visible (index rows are not trusted), 1-based line. */
const shownId = (nodeId: string): string => shiftIdLine(shownText(nodeId, MAX_CSHARP_ID_CHARS), 1);

/** Adds the callers a walk found, each at its smallest depth; `hop` is the depth of the roots of the walk. */
function addCallers(walk: Pick<CallGraphWalk, "relations">, request: MemberImpactRequest, into: Callers, excluded: Set<string>, hop = 0): void {
  for (const stored of walk.relations) {
    const relation = shownRelation(stored);
    const depth = hop + (stored.depth ?? 1);
    if (excluded.has(relation.sourceId) || (into.get(relation.sourceId)?.depth ?? Infinity) <= depth) continue;
    // Refuses a stored path outside the root before anything of it is shown.
    const relativePath = indexedRelativePath(relation.sourceFile, request.rootDir);
    into.set(relation.sourceId, {
      symbolId: relation.sourceId,
      filePath: visibleText(relation.sourceFile),
      relativePath,
      line: relation.sourceLine,
      usageType: "runtime",
      ...(relation.relation === "REFERENCES" && { relation: "REFERENCES" as const }),
      depth,
    });
  }
}

/** The callers of the member in the call graph, and where to read on when they were cut. */
function callGraphCallers(db: Database, request: MemberImpactRequest, roots: MemberNode[], excluded: Set<string>): { callers: Callers; paging: CsharpPaging } {
  const callers: Callers = new Map();
  const paging: CsharpPaging = { dataSource: "call-graph" };
  if (roots.length > 1) {
    // Overloads: one walk. A page command reads one declaration, so it cannot resume this one.
    const walk = walkCallers(db, roots.map((root) => root.id), request.depth, MAX_CALL_GRAPH_ITEMS);
    addCallers(walk, request, callers, excluded);
    return { callers, paging: walk.truncated ? { ...paging, truncated: true } : paging };
  }
  const [root] = roots;
  if (!root) return { callers, paging };
  const walk = walkCallGraph(db, { id: root.id } as CallGraphWalk["root"], "callers", request.depth);
  addCallers(walk, request, callers, excluded);
  if (!walk.truncated || walk.nextOffset === undefined) return { callers, paging };
  const selector = { filePath: request.filePath, symbolName: root.name, startLine: root.startLine + 1 };
  return { callers, paging: { ...paging, truncated: true, nextOffset: walk.nextOffset, nextPageCommand: nextPageCommand(selector, request.rootDir, "callers", request.depth, walk.nextOffset) } };
}

const lastSegment = (name: string): string => name.slice(name.lastIndexOf(".") + 1);
const callerKey = (filePath: string, name: string | number | undefined): string => `${normalizePath(filePath)}:${name}`;

function dependentItem(dep: SymbolDependency, symbolId: string, filePath: string, rootDir: string): ImpactedItem {
  return {
    symbolId,
    filePath,
    relativePath: visibleText(toWorkspaceRelativePath(filePath, rootDir)),
    ...(dep.line === undefined ? {} : { line: dep.line }),
    usageType: dep.isTypeOnly ? "type-only" : "runtime",
    ...(dep.relation && { relation: dep.relation }),
    depth: 1,
  };
}

/** Finds the call graph node a symbol graph dependent stands for: the innermost of its name that holds its line. Each file is read once. */
function nodeFinder(db: Database): (filePath: string, name: string, line: number | undefined) => MemberNode | undefined {
  const files = new Map<string, Map<string, MemberNode[]>>();
  return (filePath, name, line) => {
    let byName = files.get(filePath);
    if (!byName) {
      byName = new Map();
      for (const node of indexedNodes(db, filePath)) byName.set(node.name, [...(byName.get(node.name) ?? []), node]);
      files.set(filePath, byName);
    }
    if (line === undefined) return undefined;
    return byName.get(name)?.filter((node) => node.startLine < line && node.endLine >= line - 1).sort((a, b) => b.startLine - a.startLine)[0];
  };
}

/**
 * Adds the direct dependents only the symbol graph knows: a call through a type alias or on an overloaded inherited
 * method, a use outside any function (Rust `static X: u8 = S::create();`). It matches a bare name by text, so the bare
 * name is asked only where it can mean this member alone. Returns the ids of the call graph nodes added.
 */
async function addSymbolGraphCallers(db: Database, request: MemberImpactRequest, route: MemberRoute, askBareName: boolean, callers: Callers, excluded: Set<string>): Promise<string[]> {
  const { filePath: target, rootDir, spider } = request;
  // One after the other: symbol analysis is not safe under parallel calls.
  const qualified = await spider.getSymbolDependents(target, `${route.owner}.${route.name}`);
  const bare = askBareName ? await spider.getSymbolDependents(target, route.name) : [];
  const direct = new Set([...callers.values()].filter((item) => item.depth === 1).map((item) => callerKey(item.filePath, item.line)));
  // The symbol graph names a `this.m()` of the same file after the class.
  const ownClass = callerKey(target, lastSegment(route.owner));
  const nodeOf = nodeFinder(db);
  const added: string[] = [];
  for (const dep of [...qualified, ...bare]) {
    const separator = dep.sourceSymbolId.lastIndexOf(":");
    const filePath = normalizePath(dep.sourceSymbolId.slice(0, separator));
    const name = lastSegment(dep.sourceSymbolId.slice(separator + 1));
    const node = nodeOf(filePath, name, dep.line);
    const id = node ? shownId(node.id) : dep.sourceSymbolId;
    if (excluded.has(id) || callerKey(filePath, name) === ownClass || callers.get(id)?.depth === 1 || direct.has(callerKey(filePath, dep.line))) continue;
    // A caller the call graph reached further away is a direct one: the nearer entry replaces it.
    callers.set(id, dependentItem(dep, id, filePath, rootDir));
    if (node) added.push(node.id);
  }
  return added;
}

/** Follows added callers through the call graph, so a transitive answer does not stop at them; true when a walk was cut. */
function followAdded(db: Database, request: MemberImpactRequest, added: string[], callers: Callers, excluded: Set<string>): boolean {
  if (request.depth < 2 || added.length === 0) return false;
  // The callers already listed may be found again: they do not count against the cap.
  const walk = walkCallers(db, added, request.depth - 1, MAX_CALL_GRAPH_ITEMS + callers.size);
  addCallers(walk, request, callers, excluded, 1);
  return walk.truncated;
}

const nearestFirst = (items: ImpactedItem[]): ImpactedItem[] => [...items].sort((a, b) => a.depth - b.depth);

/**
 * The impact of a member: its callers in the call graph, and the dependents only the symbol graph knows. The call graph
 * is opened only once the single-file extraction says the name is a member.
 */
export async function memberImpact(request: MemberImpactRequest): Promise<MemberImpactAnswer> {
  const { filePath, rootDir } = request;
  const lang = fileExtToLang(filePath);
  if (!lang) return { kind: "other" };
  let nodes: MemberNode[];
  try {
    nodes = (await request.withExtractor((extractor) => extractor.extractFile(normalizePath(filePath), lang))).nodes;
  } catch (error) {
    return { kind: "other", failure: extractionFailure(error) };
  }
  const label = visibleText(toWorkspaceRelativePath(filePath, rootDir));
  const route = await routeRequest(request, lang, nodes, label);
  if (!route) return { kind: "other" };

  const db = await request.openDb();
  const indexed = routeMember(indexedNodes(db, filePath), `${route.owner}.${route.name}`, label);
  const roots = indexed?.roots ?? [];
  const excluded = new Set(roots.map((root) => shownId(root.id)));
  const { callers, paging: walked } = callGraphCallers(db, request, roots, excluded);
  const paged = new Set(callers.keys());
  const askBareName = asksBareName(request, lang, nodes, route);
  const added = await addSymbolGraphCallers(db, request, route, askBareName, callers, excluded);
  const followCut = followAdded(db, request, added, callers, excluded);
  // Capped apart: the next page reads the call graph only, so it would never return a caller cut from the others.
  const fromCallGraph = nearestFirst([...callers].filter(([id]) => paged.has(id)).map(([, item]) => item));
  const others = nearestFirst([...callers].filter(([id]) => !paged.has(id)).map(([, item]) => item));
  const cut = (walked.truncated && !walked.nextPageCommand) || followCut || fromCallGraph.length > MAX_CALL_GRAPH_ITEMS || others.length > MAX_CALL_GRAPH_ITEMS;
  const items = nearestFirst([...fromCallGraph.slice(0, MAX_CALL_GRAPH_ITEMS), ...others.slice(0, MAX_CALL_GRAPH_ITEMS)]);
  const paging: CsharpPaging = cut ? { ...walked, truncated: true } : walked;

  const shownName = shownText(`${route.owner}.${route.name}`);
  let note = items.length === 0 ? noCallerNote(shownName) : PARTIAL_CALLERS_NOTE;
  if (cut) note += CUT_CALLERS_NOTE;
  if (!indexed) note = undeterminedNote(shownName, notIndexedReason(db, filePath) ?? "not in the call graph index");
  return {
    kind: "member",
    target: {
      id: shiftIdLine(route.roots[0].id, 1),
      filePath,
      relativePath: label,
      symbolName: shownName,
    },
    items,
    paging,
    note,
  };
}

/**
 * For a symbol answered by the symbol graph: the note of a member the call graph has no node for (arrow function
 * property, interface member, unreadable file), undefined for anything else.
 */
export async function unroutedMemberNote(
  spider: { getSymbolGraph(filePath: string): Promise<{ symbols: Pick<SymbolInfo, "name">[] }> },
  filePath: string,
  symbolName: string,
  failure?: string,
): Promise<string | undefined> {
  let names: string[];
  try {
    names = (await spider.getSymbolGraph(filePath)).symbols.map((symbol) => symbol.name);
  } catch {
    // The symbols cannot be listed: the answer already says the symbol was not verified.
    return undefined;
  }
  const isMember = symbolName.includes(".")
    ? names.includes(symbolName)
    : !names.includes(symbolName) && names.some((name) => name.endsWith(`.${symbolName}`));
  // An unread Python or Rust file: a bare name may be a method there, and `Class.method` is never listed.
  const mayBeMember = failure !== undefined && !QUALIFIED_METHOD_LANGS.has(fileExtToLang(filePath) ?? "") && names.includes(splitName(symbolName)[1]);
  return isMember || mayBeMember ? undeterminedNote(shownText(symbolName), failure ?? "this member is not in the call graph") : undefined;
}

/** `checkSymbolInFile`, where the `Class.method` of a file that could not be extracted is checked by its method name too. */
export async function checkImpactSymbol(
  spider: { getSymbolGraph(filePath: string): Promise<{ symbols: SymbolInfo[] }> },
  filePath: string,
  symbolName: string,
  failure: string | undefined,
): Promise<SymbolCheck> {
  const check = await checkSymbolInFile(spider, filePath, symbolName);
  if (check.status === "found" || failure === undefined || QUALIFIED_METHOD_LANGS.has(fileExtToLang(filePath) ?? "")) return check;
  return checkSymbolInFile(spider, filePath, splitName(symbolName)[1]);
}
