/**
 * C# on the symbol tools (#913): which source answers a symbol (type or member), how a call graph symbol is picked,
 * the bounded walk of its callers and callees, and the intra-file call flow. Pure functions over the call graph
 * database and a single-file extraction; NO vscode imports.
 */

import { toWorkspaceRelativePath } from "@/shared/pathSecurity";
import type { RelationType } from "@/shared/callgraph-types";
import fs from "node:fs/promises";
import type { Database } from "sql.js";
import { FileReader } from "../FileReader";
import { SpiderError, SpiderErrorCode, type SymbolDependency, type SymbolInfo } from "../types";
import { MAX_CSHARP_ID_CHARS, MAX_CSHARP_NAME_CHARS } from "../languages/csharpLimits";
import { closestNames, symbolNotFoundMessage } from "../utils/SymbolLookup";
import { visibleText } from "../utils/skippedFiles";
import { bfsRelations, nearestCallers, toIndexedSymbolId, type CallGraphRelation } from "./CallGraphRelations";
import {
  lookupCallGraphSymbol,
  notIndexedMessage,
  notIndexedReason,
  symbolNamesInFile,
  type CallGraphSymbol,
  type CallGraphSymbolSelector,
} from "./CallGraphSymbolLookup";
import type { CallGraphNode } from "./CallGraphIndexer";
import type { ExtractionResult, GraphExtractor } from "./GraphExtractor";
import { extractLimitError, LanguageUnavailableError } from "./extractLimits";

/** Relations per trace/impact answer. */
export const MAX_CALL_GRAPH_ITEMS = 1_000;
/** Nodes per file in callFlow/logic (Serilog max 130). */
export const MAX_CALLFLOW_NODES = 5_000;
/** Intra-file CALLS edges per file (Serilog max 48). */
export const MAX_CALLFLOW_EDGES = 5_000;
/** Sum of `string.length` of what one call flow or one walk answers with. */
export const MAX_CALLFLOW_OUTPUT_CHARS = 2 * 1024 * 1024;
/** Declarations a message lists. */
const MAX_LISTED_CANDIDATES = 20;
/** Characters of a stale `symbolId` a message echoes. */
const MAX_ECHOED_ID_CHARS = 128;
/** Relations of `query_call_graph`'s default: the calls, not the type-only uses. */
const DEFAULT_RELATIONS: RelationType[] = ["CALLS", "INHERITS", "IMPLEMENTS", "REFERENCES"];

// ---------------------------------------------------------------------------
// Text that reaches an output
// ---------------------------------------------------------------------------

/** A source-derived string as shown: control and bidi characters made visible; over `maxChars` is an error, never a cut. */
export function shownText(text: string, maxChars: number = MAX_CSHARP_NAME_CHARS): string {
  if (text.length > maxChars) {
    throw new SpiderError(`Analysis limit exceeded: name length (${text.length} > ${maxChars})`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
  }
  return visibleText(text);
}

/** POSIX single quotes around `text` (`'` becomes `'\''`), after `shownText`: a name pasted into a shell stays one word. */
export function shellQuote(text: string): string {
  const escaped = shownText(text, MAX_CSHARP_ID_CHARS).replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

// ---------------------------------------------------------------------------
// Routing: type (symbol graph) or member (call graph)
// ---------------------------------------------------------------------------

export type CsharpRoute = "type" | "member";

export interface CsharpSelector {
  symbolName: string;
  /** Stored (absolute, 0-based) node id: pass the id through `toIndexedSymbolId` first. */
  symbolId?: string;
  /** 1-based declaration line. */
  startLine?: number;
}

const TYPE_KINDS = new Set<string>(["class", "interface", "type"]);
const isTypeNode = (node: CallGraphNode): boolean => TYPE_KINDS.has(node.type);
/** A constructor is a function node named like its class, owned by it (`N.Foo`, or `Foo` in the global namespace). */
const isConstructor = (node: CallGraphNode): boolean =>
  node.type === "function" && node.owner !== undefined && (node.owner === node.name || node.owner.endsWith(`.${node.name}`));

function ambiguousName(selector: CsharpSelector, candidates: CallGraphNode[]): SpiderError {
  const listed = candidates.slice(0, MAX_LISTED_CANDIDATES).map((node) => `${isTypeNode(node) ? "type" : "member"} at line ${node.startLine + 1}`);
  const more = candidates.length > MAX_LISTED_CANDIDATES ? `, and ${candidates.length - MAX_LISTED_CANDIDATES} more` : "";
  return new SpiderError(
    `Symbol '${shownText(selector.symbolName)}' names a type and a member, or several types (${listed.join(", ")}${more}). Pass symbolId or startLine to choose one.`,
    SpiderErrorCode.AMBIGUOUS_REFERENCE,
  );
}

/** The node a selector with an exact part (`symbolId`, `startLine`) points at, or undefined. */
function selectedNode(nodes: CallGraphNode[], selector: CsharpSelector): CallGraphNode | undefined {
  return nodes.find((node) => node.name === selector.symbolName
    && (selector.symbolId === undefined || node.id === selector.symbolId)
    && (selector.startLine === undefined || node.startLine + 1 === selector.startLine));
}

/** The route and, for a type, the declaration the key of the symbol graph is read from. */
function routeOf(nodes: CallGraphNode[], selector: CsharpSelector): { route: CsharpRoute; node?: CallGraphNode } {
  if (selector.symbolId !== undefined || selector.startLine !== undefined) {
    const node = selectedNode(nodes, selector);
    return node && isTypeNode(node) ? { route: "type", node } : { route: "member" };
  }
  const candidates = nodes.filter((node) => node.name === selector.symbolName);
  const types = candidates.filter(isTypeNode);
  if (types.length === 0) return { route: "member" };
  // A class and its constructors answer as the class; constructors stay reachable by symbolId or startLine.
  if (types.length === 1 && candidates.every((node) => node === types[0] || isConstructor(node))) return { route: "type", node: types[0] };
  throw ambiguousName(selector, candidates);
}

/**
 * Whether a name asks about a type (the symbol graph knows its users) or a member (the call graph does), from the
 * extraction nodes of its file. An exact selector decides by the node it selects; a bare name that is a type and
 * another kind of member, or two types, is `AMBIGUOUS_REFERENCE`: the user selects.
 */
export function routeCsharpSymbol(nodes: CallGraphNode[], selector: CsharpSelector): CsharpRoute {
  return routeOf(nodes, selector).route;
}

/**
 * The key `getSymbolDependents` takes for a type: the symbol graph writes a nested type `Outer.Inner` (the bare name
 * finds nothing) and a generic one without its parameters. Read from the symbol declared at the node's line, else
 * from the only type of that name. A name the symbol graph does not know is an error with the closest names.
 */
export function csharpTypeKey(symbols: SymbolInfo[], nodes: CallGraphNode[], selector: CsharpSelector, fileLabel: string): string {
  const types = symbols.filter((symbol) => symbol.category === "class" || symbol.category === "interface" || symbol.category === "type");
  const node = routeOf(nodes, selector).node;
  const named = types.filter((symbol) => symbol.name === selector.symbolName);
  const declared = node === undefined ? undefined : named.find((symbol) => symbol.line === node.startLine + 1);
  const symbol = declared ?? (named.length === 1 ? named[0] : undefined);
  if (!symbol) {
    const close = closestNames([...new Set(types.map((type) => type.name))], selector.symbolName).map((name) => shownText(name));
    throw new Error(symbolNotFoundMessage(shownText(selector.symbolName), fileLabel, close, "Type"));
  }
  return symbol.id.slice(symbol.id.lastIndexOf(":") + 1);
}

/**
 * The users of a C# type: route, key, then the symbol graph's dependents. Throws on a name that is a member
 * (the caller routes first) or unknown to the symbol graph, never answers an empty list for such a name.
 */
export async function csharpTypeDependents(
  spider: {
    getSymbolGraph(file: string): Promise<{ symbols: SymbolInfo[] }>;
    getSymbolDependents(file: string, name: string): Promise<SymbolDependency[]>;
  },
  filePath: string,
  rootDir: string,
  nodes: CallGraphNode[],
  selector: CsharpSelector,
): Promise<{ key: string; dependents: SymbolDependency[] }> {
  const { symbols } = await spider.getSymbolGraph(filePath);
  const key = csharpTypeKey(symbols, nodes, selector, visibleText(toWorkspaceRelativePath(filePath, rootDir)));
  return { key, dependents: await spider.getSymbolDependents(filePath, key) };
}

// ---------------------------------------------------------------------------
// Call graph symbol and walk
// ---------------------------------------------------------------------------

export type CallGraphPick =
  | { ok: true; symbol: CallGraphSymbol }
  | { ok: false; code: "not_found" | "ambiguous" | "stale_selector"; message: string; candidates: CallGraphSymbol[] };

/** One call graph symbol of a file, or why none: the message names the file workspace-relative and says the next step. */
export function pickCallGraphSymbol(db: Database, rootDir: string, selector: CallGraphSymbolSelector): CallGraphPick {
  const lookup = lookupCallGraphSymbol(db, { ...selector, symbolId: toIndexedSymbolId(selector.symbolId, selector.filePath, rootDir) });
  if (lookup.symbol) return { ok: true, symbol: lookup.symbol };
  const label = visibleText(toWorkspaceRelativePath(selector.filePath, rootDir));
  const name = shownText(selector.symbolName);
  if (lookup.reason === "not_found") {
    const refused = notIndexedReason(db, selector.filePath);
    if (refused) return { ok: false, code: "not_found", message: notIndexedMessage(label, refused), candidates: [] };
    const suggestions = closestNames(symbolNamesInFile(db, selector.filePath), selector.symbolName).map((close) => shownText(close));
    return { ok: false, code: "not_found", message: symbolNotFoundMessage(name, label, suggestions), candidates: [] };
  }
  const lines = lookup.candidates.slice(0, MAX_LISTED_CANDIDATES).map((candidate) => candidate.startLine);
  if (lookup.reason === "ambiguous") {
    const more = lookup.candidates.length > MAX_LISTED_CANDIDATES ? `, and ${lookup.candidates.length - MAX_LISTED_CANDIDATES} more` : "";
    return {
      ok: false, code: "ambiguous", candidates: lookup.candidates,
      message: `Symbol '${name}' matches ${lookup.candidates.length} declarations in ${label} (lines ${lines.join(", ")}${more}). Pass symbolId or startLine to choose one.`,
    };
  }
  const stale = selector.symbolId === undefined
    ? `startLine ${selector.startLine}`
    : `symbolId '${shownText(selector.symbolId.slice(0, MAX_ECHOED_ID_CHARS), MAX_ECHOED_ID_CHARS)}'`;
  return {
    ok: false, code: "stale_selector", candidates: lookup.candidates,
    message: `${stale} no longer matches '${name}' in ${label}; re-run without symbolId to list declarations.`,
  };
}

export interface CallGraphWalk {
  root: CallGraphSymbol;
  relations: CallGraphRelation[];
  /** Relations remain past `relations`: `nextOffset` is where `query_call_graph --offset` resumes in the same order. */
  truncated: boolean;
  nextOffset?: number;
  /** `maxDepth` hops were walked and a relation continues past them. */
  depthReached: boolean;
}

/** Characters one relation adds to an answer. */
const relationChars = (relation: CallGraphRelation): number =>
  relation.sourceId.length + relation.targetId.length + relation.sourceName.length + relation.targetName.length + relation.sourceFile.length + relation.targetFile.length;

/** A row of the index as shown: names and ids visible and bounded (the database is read from disk: its rows are not trusted). */
function boundedRelation(relation: CallGraphRelation): CallGraphRelation {
  return {
    ...relation,
    sourceId: shownText(relation.sourceId, MAX_CSHARP_ID_CHARS),
    targetId: shownText(relation.targetId, MAX_CSHARP_ID_CHARS),
    sourceName: shownText(relation.sourceName),
    targetName: shownText(relation.targetName),
  };
}

/** The first relations that fit in `MAX_CALLFLOW_OUTPUT_CHARS`, as shown. */
function boundedRelations(relations: CallGraphRelation[]): CallGraphRelation[] {
  const kept: CallGraphRelation[] = [];
  let chars = 0;
  for (const relation of relations) {
    const shown = boundedRelation(relation);
    chars += relationChars(shown);
    if (chars > MAX_CALLFLOW_OUTPUT_CHARS) break;
    kept.push(shown);
  }
  return kept;
}

/**
 * Callers or callees of `root`, nearest hop first, at most `MAX_CALL_GRAPH_ITEMS` relations and `MAX_CALLFLOW_OUTPUT_CHARS`
 * characters: the walk stops reading at the bound and says where to resume. Default relations are `query_call_graph`'s.
 */
export function walkCallGraph(
  db: Database,
  root: CallGraphSymbol,
  dir: "callers" | "callees",
  maxDepth: number,
  relations: RelationType[] | null = DEFAULT_RELATIONS,
): CallGraphWalk {
  const walk = bfsRelations(db, root.id, dir, maxDepth, relations, MAX_CALL_GRAPH_ITEMS);
  const kept = boundedRelations(walk.relations);
  const truncated = walk.truncated || kept.length < walk.relations.length;
  return { root, relations: kept, truncated, ...(truncated ? { nextOffset: kept.length } : {}), depthReached: walk.depthReached };
}

/** The distinct callers of several index ids, at most `limit` and within the characters of `walkCallGraph`. */
export function walkCallers(db: Database, rootIds: readonly string[], maxDepth: number, limit: number): Pick<CallGraphWalk, "relations" | "truncated"> {
  const walk = nearestCallers(db, rootIds, maxDepth, DEFAULT_RELATIONS, limit);
  const relations = boundedRelations(walk.relations);
  return { relations, truncated: walk.truncated || relations.length < walk.relations.length };
}

// ---------------------------------------------------------------------------
// Intra-file call flow
// ---------------------------------------------------------------------------

export interface FileCallFlow {
  edges: Array<{ caller: string; callee: string; line: number }>;
  hasCycle: boolean;
  cycleSymbols: string[];
}

/** Tarjan state of one graph: discovery index, low link, stack membership, and the nodes found in a cycle. */
interface SccState {
  successors: number[][];
  index: number[];
  low: number[];
  onStack: boolean[];
  stack: number[];
  cyclic: Set<number>;
  counter: number;
}

interface SccFrame { node: number; next: number }

function discover(state: SccState, node: number, work: SccFrame[]): void {
  state.index[node] = state.low[node] = state.counter++;
  state.stack.push(node);
  state.onStack[node] = true;
  work.push({ node, next: 0 });
}

/** Pops the component rooted at `root`; two or more nodes, or a node calling itself, are in a cycle. */
function closeComponent(state: SccState, root: number): void {
  const component: number[] = [];
  let member: number;
  do {
    member = state.stack.pop()!;
    state.onStack[member] = false;
    component.push(member);
  } while (member !== root);
  if (component.length > 1 || state.successors[root].includes(root)) component.forEach((node) => state.cyclic.add(node));
}

/** One step of the iterative walk: follow the next successor of the top frame, or finish the frame. */
function advance(state: SccState, work: SccFrame[]): void {
  const frame = work.at(-1)!;
  const edges = state.successors[frame.node];
  if (frame.next < edges.length) {
    const to = edges[frame.next++];
    if (state.index[to] === -1) discover(state, to, work);
    else if (state.onStack[to]) state.low[frame.node] = Math.min(state.low[frame.node], state.index[to]);
    return;
  }
  work.pop();
  const parent = work.at(-1);
  if (parent) state.low[parent.node] = Math.min(state.low[parent.node], state.low[frame.node]);
  if (state.low[frame.node] === state.index[frame.node]) closeComponent(state, frame.node);
}

/** Ids of the nodes in a cycle: a strongly connected component of two or more nodes, or a node that calls itself. Iterative Tarjan. */
export function cyclicNodes(count: number, successors: number[][]): Set<number> {
  const state: SccState = {
    successors, index: new Array<number>(count).fill(-1), low: new Array<number>(count).fill(0),
    onStack: new Array<boolean>(count).fill(false), stack: [], cyclic: new Set<number>(), counter: 0,
  };
  for (let start = 0; start < count; start++) {
    if (state.index[start] !== -1) continue;
    const work: SccFrame[] = [];
    discover(state, start, work);
    while (work.length > 0) advance(state, work);
  }
  return state.cyclic;
}

/**
 * The calls between the declarations of one file, from its single-file extraction: edges whose two ends are nodes of
 * this file and that are calls. A name declared several times (overloads) is shown with its line (`Write:190`).
 * Cycles come from the node ids (overloads stay apart), iteratively: a 60,000-method chain does not overflow the stack.
 */
export function csharpFileCallFlow(extraction: ExtractionResult, filePath: string, rootDir: string): FileCallFlow {
  const { nodes } = extraction;
  if (nodes.length > MAX_CALLFLOW_NODES) throw extractLimitError("call flow nodes", nodes.length, MAX_CALLFLOW_NODES, "", filePath, rootDir);
  const position = new Map<string, number>();
  const declared = new Map<string, number>();
  nodes.forEach((node, at) => {
    if (node.name.length > MAX_CSHARP_NAME_CHARS) throw extractLimitError("symbol name length", node.name.length, MAX_CSHARP_NAME_CHARS, "", filePath, rootDir);
    if (node.id.length > MAX_CSHARP_ID_CHARS) throw extractLimitError("symbol id length", node.id.length, MAX_CSHARP_ID_CHARS, "", filePath, rootDir);
    position.set(node.id, at);
    declared.set(node.name, (declared.get(node.name) ?? 0) + 1);
  });
  const calls = extraction.edges.filter((edge) => (edge.typeRelation === "CALLS" || edge.typeRelation === undefined) && position.has(edge.sourceId) && position.has(edge.targetId));
  if (calls.length > MAX_CALLFLOW_EDGES) throw extractLimitError("call flow edges", calls.length, MAX_CALLFLOW_EDGES, "", filePath, rootDir);

  const labels = nodes.map((node) => visibleText((declared.get(node.name) ?? 0) > 1 ? `${node.name}:${node.startLine + 1}` : node.name));
  const successors: number[][] = nodes.map(() => []);
  let chars = 0;
  const edges = calls.map((edge) => {
    const [from, to] = [position.get(edge.sourceId)!, position.get(edge.targetId)!];
    successors[from].push(to);
    chars += labels[from].length + labels[to].length;
    return { caller: labels[from], callee: labels[to], line: edge.sourceLine + 1 };
  });
  const cyclic = cyclicNodes(nodes.length, successors);
  const cycleSymbols = [...cyclic].sort((a, b) => a - b).map((at) => labels[at]);
  chars += cycleSymbols.reduce((sum, label) => sum + label.length, 0);
  if (chars > MAX_CALLFLOW_OUTPUT_CHARS) throw extractLimitError("call flow output", chars, MAX_CALLFLOW_OUTPUT_CHARS, " characters", filePath, rootDir);
  return { edges, hasCycle: cyclic.size > 0, cycleSymbols };
}

const FILE_READER_MAX_BYTES = 5 * 1024 * 1024;

/** Why a call flow could not be read, as one word of a fixed vocabulary: never the error message (it can carry absolute paths). */
function failureReason(error: unknown): string {
  if (error instanceof LanguageUnavailableError) return "language unavailable";
  if (error instanceof SpiderError) {
    if (error.code === SpiderErrorCode.FILE_TOO_LARGE) return "too large";
    if (error.code === SpiderErrorCode.PARSE_ERROR) return "parse failed";
  }
  return "unreadable";
}

/**
 * The single-file extraction of a `.cs` file from one bounded read: `stat` (a regular file only), `FileReader` (5 MiB),
 * then the extraction of that same content. A failure is a `SpiderError` whose text is
 * `Call flow of <relative path> could not be read: <reason>`; a cap keeps its own message (it is already sanitized).
 */
export async function readCsharpExtraction(
  filePath: string,
  rootDir: string,
  extractor: Pick<GraphExtractor, "extractSource">,
): Promise<{ extraction: ExtractionResult; content: string }> {
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) throw new SpiderError("not a regular file", SpiderErrorCode.UNKNOWN);
    if (stat.size > FILE_READER_MAX_BYTES) throw new SpiderError("too large", SpiderErrorCode.FILE_TOO_LARGE);
    const content = await new FileReader({ maxSize: FILE_READER_MAX_BYTES }).readFile(filePath);
    return { extraction: await extractor.extractSource(filePath, "csharp", content), content };
  } catch (error) {
    if (error instanceof SpiderError && error.code === SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED) throw error;
    const label = visibleText(toWorkspaceRelativePath(filePath, rootDir));
    const code = error instanceof SpiderError ? error.code : SpiderErrorCode.UNKNOWN;
    throw new SpiderError(`Call flow of ${label} could not be read: ${failureReason(error)}`, code, { filePath });
  }
}

/** The call flow of a `.cs` file from one bounded read (see {@link readCsharpExtraction}); `lineCount` comes from the same content. */
export async function readCsharpCallFlow(
  filePath: string,
  rootDir: string,
  extractor: Pick<GraphExtractor, "extractSource">,
): Promise<FileCallFlow & { lineCount: number }> {
  const { extraction, content } = await readCsharpExtraction(filePath, rootDir, extractor);
  return { ...csharpFileCallFlow(extraction, filePath, rootDir), lineCount: content.split("\n").length };
}
