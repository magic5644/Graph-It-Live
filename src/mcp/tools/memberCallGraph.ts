/**
 * Impact of a method of a non-C# file (#975). The symbol graph has no entry for a method called on an instance, so
 * the callers come from the call graph. Shared by the MCP tool and the VS Code language model tools: takes its
 * sources as arguments and never reads `workerState`. NO vscode imports.
 */

import type { Database } from "sql.js";
import { shownText, walkCallGraph } from "@/analyzer/callgraph/csharpSymbolTools";
import { shiftIdLine, shownRelation } from "@/analyzer/callgraph/CallGraphRelations";
import { notIndexedReason } from "@/analyzer/callgraph/CallGraphSymbolLookup";
import { extractionFailure } from "@/analyzer/callgraph/CallGraphIndexer";
import { fileExtToLang, type GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { SpiderError, SpiderErrorCode, type SymbolDependency, type SymbolInfo } from "@/analyzer/types";
import { visibleText } from "@/analyzer/utils/skippedFiles";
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
  /** No other symbol of the file has this name, so the symbol graph may be asked for the bare name too. */
  uniqueName: boolean;
}

export const PARTIAL_CALLERS_NOTE = "Calls whose receiver type is not resolved (untyped, dynamic, inherited) are not tracked, so some callers may be missing.";

export const noCallerNote = (name: string): string =>
  `No caller of '${name}' was found in the call graph. Calls whose receiver type is not resolved (untyped, dynamic, inherited) are not tracked, so this does not prove the change is safe.`;

export const undeterminedNote = (name: string, reason: string): string =>
  `Callers of '${name}' could not be determined (${reason}), so this does not prove the change is safe.`;

const TYPE_KINDS = new Set(["class", "interface", "type"]);
const MAX_LISTED_OWNERS = 20;

interface OpenRange {
  node: MemberNode;
  path: string;
}

function ownerOf(node: MemberNode, parent: OpenRange | undefined): string[] | null {
  if (node.owner) return node.owner.split(",");
  if (!parent) return [];
  return TYPE_KINDS.has(parent.node.type) ? [parent.path] : null;
}

/** A one-line type is read as a sibling of the types that follow it on its line, not as their owner. */
function typePath(node: MemberNode, parent: OpenRange | undefined): string {
  const nested = parent && TYPE_KINDS.has(parent.node.type) && parent.node.startLine !== parent.node.endLine;
  return nested ? `${parent.path}.${node.name}` : node.name;
}

/**
 * The owners of each node (empty array = top level, null = local to a function): the stored `owner` (Rust type and
 * trait, Go receiver), else the innermost enclosing node. One sorted pass with a stack of open ranges.
 * shortcut: nodes carry no end column, so a one-line function never contains anything (a sibling on the same line
 * would look nested); a local of a one-line method reads as a member of its class.
 */
export function ownersOf(nodes: MemberNode[]): Map<MemberNode, string[] | null> {
  const owners = new Map<MemberNode, string[] | null>();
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

/**
 * The members `symbolName` (`init` or `Service.init`) names, or undefined when it is not a member: a top-level symbol
 * of that exact name wins, a type is never a member. Members of several owners are ambiguous, never merged.
 */
export function routeMember(nodes: MemberNode[], symbolName: string, fileLabel: string): MemberRoute | undefined {
  const owners = ownersOf(nodes);
  if (nodes.some((node) => node.name === symbolName && owners.get(node)?.length === 0)) return undefined;
  const dot = symbolName.lastIndexOf(".");
  const [wanted, name] = dot < 0 ? [undefined, symbolName] : [symbolName.slice(0, dot), symbolName.slice(dot + 1)];
  const byOwner = new Map<string, MemberNode[]>();
  let named = 0;
  for (const node of nodes) {
    if (node.name !== name) continue;
    named++;
    const own = owners.get(node);
    if (!own?.length || TYPE_KINDS.has(node.type) || (wanted !== undefined && !matchesOwner(own, wanted))) continue;
    const group = byOwner.get(own[0]);
    if (group) group.push(node);
    else byOwner.set(own[0], [node]);
  }
  if (byOwner.size === 0) return undefined;
  // An owner written in full wins over the nested owners that end with it (`B` over `A.B`).
  if (wanted !== undefined && byOwner.has(wanted)) return { name, owner: wanted, roots: byOwner.get(wanted)!, uniqueName: byOwner.get(wanted)!.length === named };
  if (byOwner.size > 1) throw ambiguousOwners(symbolName, name, byOwner, fileLabel);
  const [[owner, roots]] = byOwner;
  return { name, owner, roots, uniqueName: roots.length === named };
}

function ambiguousOwners(symbolName: string, name: string, byOwner: Map<string, MemberNode[]>, fileLabel: string): SpiderError {
  const listed = [...byOwner].slice(0, MAX_LISTED_OWNERS).map(([owner, [first]]) => {
    const qualified = shownText(`${owner}.${name}`);
    return `${qualified} (line ${first.startLine + 1})`;
  });
  const more = byOwner.size > MAX_LISTED_OWNERS ? `, and ${byOwner.size - MAX_LISTED_OWNERS} more` : "";
  return new SpiderError(
    `Symbol '${shownText(symbolName)}' matches members of ${byOwner.size} owners in ${fileLabel}: ${listed.join(", ")}${more}. Pass one of these qualified names as symbolName.`,
    SpiderErrorCode.AMBIGUOUS_REFERENCE,
  );
}

function indexedNodes(db: Database, filePath: string): MemberNode[] {
  const rows = db.exec("SELECT id, name, type, start_line, start_col, end_line, owner FROM nodes WHERE path = ?", [normalizePath(filePath)]);
  return (rows[0]?.values ?? []).map((row) => ({
    id: row[0] as string,
    name: row[1] as string,
    type: row[2] as string,
    startLine: row[3] as number,
    startCol: row[4] as number,
    endLine: row[5] as number,
    owner: row[6] as string,
  }));
}

export interface MemberImpactRequest {
  filePath: string;
  symbolName: string;
  rootDir: string;
  /** 1 = direct callers only. */
  depth: number;
  spider: { getSymbolDependents(filePath: string, symbolName: string): Promise<SymbolDependency[]> };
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

/** Callers of every root, nearest hop first, one item per caller. */
function callGraphCallers(db: Database, request: MemberImpactRequest, roots: MemberNode[]): { items: Map<string, ImpactedItem & { callerName: string }>; paging: CsharpPaging } {
  const items = new Map<string, ImpactedItem & { callerName: string }>();
  const rootIds = new Set(roots.map((root) => shiftIdLine(root.id, 1)));
  let paging: CsharpPaging = { dataSource: "call-graph" };
  for (const root of roots) {
    const walk = walkCallGraph(db, { id: root.id } as Parameters<typeof walkCallGraph>[1], "callers", request.depth);
    for (const stored of walk.relations) {
      const relation = shownRelation(stored);
      const depth = stored.depth ?? 1;
      if (rootIds.has(relation.sourceId) || (items.get(relation.sourceId)?.depth ?? Infinity) <= depth) continue;
      // Refuses a stored path outside the root before anything of it is shown.
      const relativePath = indexedRelativePath(relation.sourceFile, request.rootDir);
      items.set(relation.sourceId, {
        symbolId: relation.sourceId,
        filePath: visibleText(relation.sourceFile),
        relativePath,
        line: relation.sourceLine,
        usageType: "runtime",
        ...(relation.relation === "REFERENCES" && { relation: "REFERENCES" as const }),
        depth,
        callerName: relation.sourceName,
      });
    }
    // shortcut: the next page is that of the first cut root; overloads of a hub each have their own offset.
    if (walk.truncated && walk.nextOffset !== undefined && !paging.truncated) {
      const selector = { filePath: request.filePath, symbolName: root.name, startLine: root.startLine + 1 };
      paging = { ...paging, truncated: true, nextOffset: walk.nextOffset, nextPageCommand: nextPageCommand(selector, request.rootDir, "callers", request.depth, walk.nextOffset) };
    }
  }
  return { items, paging };
}

/** File and last name segment of a caller: the key that matches a call graph item with a symbol graph dependent. */
const callerKey = (filePath: string, name: string): string => `${normalizePath(filePath)}:${name.slice(name.lastIndexOf(".") + 1)}`;

/** Direct dependents of the symbol graph (static or type uses) that the call graph does not list already. */
async function symbolGraphCallers(request: MemberImpactRequest, route: MemberRoute, listed: Set<string>): Promise<ImpactedItem[]> {
  const names = [`${route.owner}.${route.name}`, ...(route.uniqueName ? [route.name] : [])];
  const found = await Promise.all(names.map((name) => request.spider.getSymbolDependents(request.filePath, name)));
  const items: ImpactedItem[] = [];
  for (const dep of found.flat()) {
    const separator = dep.sourceSymbolId.lastIndexOf(":");
    const filePath = dep.sourceSymbolId.slice(0, separator);
    const key = callerKey(filePath, dep.sourceSymbolId.slice(separator + 1));
    if (listed.has(key)) continue;
    listed.add(key);
    items.push({
      symbolId: dep.sourceSymbolId,
      filePath: normalizePath(filePath),
      relativePath: visibleText(toWorkspaceRelativePath(filePath, request.rootDir)),
      ...(dep.line === undefined ? {} : { line: dep.line }),
      usageType: dep.isTypeOnly ? "type-only" : "runtime",
      ...(dep.relation && { relation: dep.relation }),
      depth: 1,
    });
  }
  return items;
}

/**
 * The impact of a member: its callers in the call graph plus the direct dependents of the symbol graph. The call graph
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
  const route = routeMember(nodes, request.symbolName, label);
  if (!route) return { kind: "other" };

  const db = await request.openDb();
  const indexed = routeMember(indexedNodes(db, filePath), `${route.owner}.${route.name}`, label);
  const { items: callers, paging } = callGraphCallers(db, request, indexed?.roots ?? []);
  const listed = new Set([...callers.values()].map((item) => callerKey(item.filePath, item.callerName)));
  // Neither the member itself (recursion) nor the class that holds it: the symbol graph names `this.m()` after it.
  for (const name of [route.name, route.owner]) listed.add(callerKey(filePath, name));
  const others = await symbolGraphCallers(request, route, listed);
  const items = [...[...callers.values()].map(({ callerName: _callerName, ...item }) => item), ...others].sort((a, b) => a.depth - b.depth);

  const shownName = shownText(`${route.owner}.${route.name}`);
  let note = items.length === 0 ? noCallerNote(shownName) : PARTIAL_CALLERS_NOTE;
  if (!indexed) note = undeterminedNote(shownName, notIndexedReason(db, filePath) ?? "not in the call graph index");
  const rootId = (indexed?.roots ?? route.roots)[0].id;
  return {
    kind: "member",
    target: {
      id: shiftIdLine(rootId, 1),
      filePath,
      relativePath: label,
      symbolName: shownName,
    },
    items,
    paging: indexed ? paging : { dataSource: "symbol-graph" },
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
  return isMember ? undeterminedNote(shownText(symbolName), failure ?? "this member is not in the call graph") : undefined;
}
