/**
 * Directive facts of a C# file (#924, ADR-414 addendum C3): what identity resolution needs to look an attribute
 * name up (the `using` directives of each namespace level, the file's `global using`), read from the tree once, stored
 * as JSON per file, and read back with every cap checked (a cache may come from elsewhere).
 */
import type { Node as TreeNode } from "web-tree-sitter";
import {
  MAX_CSHARP_DIRECTIVES_BYTES, MAX_CSHARP_NAMESPACE_BLOCKS, MAX_CSHARP_USING_CHARS, MAX_CSHARP_USING_SPAN, MAX_CSHARP_USINGS_PER_FILE,
  MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS,
} from "../languages/csharpLimits";
import { fileScopedOf, leafText, namespaceName, usingParts } from "../languages/csharpSyntax";
import { csharpContainer, csharpUsingNodes } from "./qualifiedCalls";
import { nearestScope, type ScopeKind } from "./scopeIndex";
import type { CsharpAliasEntry, CsharpDirectiveBlock, CsharpDirectives, CsharpGlobalFacts } from "./decoratorTypes";

export const MORE_THAN_USINGS = `more than ${MAX_CSHARP_USINGS_PER_FILE} using directives`;
export const NESTED_TOO_DEEP = "attribute site nested too deep";
export const MORE_THAN_BLOCKS = `more than ${MAX_CSHARP_NAMESPACE_BLOCKS} namespace blocks`;
/** The `notRead` word of a file whose `using static` (read back from an older cache) or syntax error hides directives from other files. */
export const NOT_READ_USING_STATIC = "using static";
export const NOT_READ_SYNTAX = "syntax error";

const NAMESPACE_DECLARATION: ScopeKind = { types: new Set(["namespace_declaration"]) };
/** Children of a compilation unit or namespace body that are directives or trivia: the region before the first member. */
const DIRECTIVE_REGION = new Set([
  "using_directive", "extern_alias_directive", "global_attribute", "comment", "file_scoped_namespace_declaration",
  "preproc_if", "preproc_define", "preproc_undef", "preproc_region", "preproc_endregion", "preproc_pragma", "preproc_nullable",
]);
const MAX_NAMESPACES_CHECKED = 1000;

export interface UsingFacts {
  /** Empty when the facts are not read (`notRead`). */
  blocks: CsharpDirectiveBlock[];
  global: CsharpGlobalFacts | null;
  /** The block an attribute site (or any node) reads its directives from; 0 when none encloses it. */
  blockOf(node: TreeNode): number;
  /** Cap or error that left the facts unread: the file's rows are `unresolved`. */
  capped: string | null;
}

interface Directive {
  node: TreeNode;
  global: boolean;
  isStatic: boolean;
  alias: string | null;
  target: string;
}

/** Leaf-built text of a directive part; null when over the span or character caps. */
function partText(node: TreeNode | null): string | null {
  if (!node || node.endIndex - node.startIndex > MAX_CSHARP_USING_SPAN) return null;
  const text = leafText(node, MAX_CSHARP_USING_CHARS);
  return text === null ? null : text.replace(/^global::/, "");
}

/** The directive read from its node, or a cap reason when a text is over its caps. */
function directiveOf(node: TreeNode): Directive | string {
  const keywords = new Set(node.children.filter((child) => !child.isNamed).map((child) => child.type));
  const { alias, target } = usingParts(node);
  const targetText = partText(target);
  const aliasText = alias === null ? null : partText(alias);
  if (targetText === null || (alias !== null && aliasText === null)) return `using directive over ${MAX_CSHARP_USING_CHARS} characters`;
  return { node, global: keywords.has("global"), isStatic: keywords.has("static"), alias: aliasText, target: targetText };
}

/** What other files read of this file: its `global using` facts, null when it has none. */
function globalFacts(directives: readonly Directive[]): CsharpGlobalFacts | null {
  const globals = directives.filter((directive) => directive.global);
  if (globals.length === 0) return null;
  const facts: CsharpGlobalFacts = { usings: [], aliases: [] };
  for (const directive of globals) {
    if (directive.isStatic) {
      facts.statics ??= [];
      facts.statics.push(directive.target);
    }
    else if (directive.alias === null) facts.usings.push(directive.target);
    else facts.aliases.push([directive.alias, directive.target]);
  }
  return facts;
}

/** An error or missing node in the directive region (before the first member of a unit or namespace body), or on a `using`/`extern`. */
export function directiveRegionHasError(root: TreeNode): boolean {
  if (!root.hasError) return false;
  const bodies = [root, ...root.descendantsOfType(["namespace_declaration"]).slice(0, MAX_NAMESPACES_CHECKED).flatMap((ns) => {
    const body = ns.childForFieldName("body");
    return ns.hasError && body ? [body] : [];
  })];
  return bodies.some(bodyHasDirectiveError);
}

function bodyHasDirectiveError(body: TreeNode): boolean {
  let inRegion = true;
  for (const child of body.children) {
    if (inRegion && !DIRECTIVE_REGION.has(child.type) && !child.isError && !child.isMissing) inRegion = false;
    if (child.isError || child.isMissing) {
      if (inRegion || child.children.some((token) => token.type === "using" || token.type === "extern")) return true;
    } else if (inRegion && child.hasError) {
      return true;
    }
  }
  return false;
}

/** Directive facts of one block: its `using` namespaces and aliases, unread kinds noted. */
function newBlock(ns: string, parent: number): CsharpDirectiveBlock {
  return { ns, parent, usings: [], aliases: [] };
}

function fullNamespaceName(node: TreeNode): string {
  const own = namespaceName(node);
  const outer = node.type === "file_scoped_namespace_declaration" ? "" : csharpContainer(node);
  return [outer, own].filter(Boolean).join(".");
}

/** The block table, or null when a namespace is too long: nested names repeat their outer names in every block, so refuse before the JSON. */
function blocksOf(ordered: readonly TreeNode[], blockOf: (node: TreeNode) => number): CsharpDirectiveBlock[] | null {
  const blocks = [newBlock("", -1)];
  for (const owner of ordered) {
    const ns = fullNamespaceName(owner);
    if (ns.length > MAX_CSHARP_CONTAINER_CHARS || ns.split(".").length > MAX_CSHARP_CONTAINER_SEGMENTS) return null;
    blocks.push(newBlock(ns, blockOf(owner)));
  }
  return blocks;
}

/** Every directive, or the reason the first unreadable one gives. */
function readDirectiveNodes(nodes: readonly TreeNode[]): Directive[] | string {
  const directives: Directive[] = [];
  for (const node of nodes) {
    const read = directiveOf(node);
    if (typeof read === "string") return read;
    directives.push(read);
  }
  return directives;
}

/**
 * The directives of every namespace level of `root` and the `global using` facts, both from the tree's cached
 * `using_directive` list. Reads at most 257 directives; a file over a cap reports `capped` and no blocks (R-f).
 * `withBlocks` is false for a file with no attribute: only its `global using` facts matter then.
 */
export function usingFacts(root: TreeNode, withBlocks: boolean, extern: readonly TreeNode[] = []): UsingFacts {
  const nodes = csharpUsingNodes(root);
  const unreadFacts = (capped: string): UsingFacts => ({ blocks: [], global: { usings: [], aliases: [], notRead: capped }, blockOf: () => 0, capped });
  if (nodes.length > MAX_CSHARP_USINGS_PER_FILE) return unreadFacts(MORE_THAN_USINGS);
  const directives = readDirectiveNodes(nodes);
  if (typeof directives === "string") return unreadFacts(directives);
  const global = globalFacts(directives);
  if (!withBlocks) return { blocks: [], global, blockOf: () => 0, capped: null };

  const fileScoped = root.type === "compilation_unit" ? fileScopedOf(root) : null;
  // The namespace a node reads its directives from: its nearest enclosing declaration, else the file-scoped one it follows.
  const ownerOf = (node: TreeNode): TreeNode | null => nearestScope(node, NAMESPACE_DECLARATION)
    ?? (fileScoped !== null && fileScoped.startIndex < node.startIndex ? fileScoped : null);
  const owners = new Map<number, TreeNode>();
  for (const node of [...directives.map((directive) => directive.node), ...extern]) {
    const owner = ownerOf(node);
    if (owner) owners.set(owner.id, owner);
  }
  if (owners.size > MAX_CSHARP_NAMESPACE_BLOCKS) return unreadFacts(MORE_THAN_BLOCKS);
  const ordered = [...owners.values()].toSorted((a, b) => a.startIndex - b.startIndex);
  const index = new Map<number, number>(ordered.map((owner, at) => [owner.id, at + 1]));
  const blockOf = (node: TreeNode): number => {
    for (let up = ownerOf(node); up; up = nearestScope(up, NAMESPACE_DECLARATION)) {
      const known = index.get(up.id);
      if (known !== undefined) return known;
    }
    return 0;
  };
  const blocks = blocksOf(ordered, blockOf);
  if (blocks === null) return unreadFacts(NESTED_TOO_DEEP);
  for (const directive of directives) {
    const block = blocks[blockOf(directive.node)];
    if (directive.isStatic) {
      block.statics ??= [];
      block.statics.push(directive.target);
    }
    else if (directive.alias === null) block.usings.push(directive.target);
    else block.aliases.push([directive.alias, directive.target]);
  }
  for (const node of extern) {
    const block = blocks[blockOf(node)];
    block.unread ??= "extern alias";
  }
  return { blocks, global, blockOf, capped: null };
}

// ---------------------------------------------------------------------------
// Read back (untrusted cache JSON)
// ---------------------------------------------------------------------------

const MAX_NOT_READ_CHARS = 64;

function isShortString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}

function readAliases(value: unknown): CsharpAliasEntry[] | null {
  if (!Array.isArray(value) || value.length > MAX_CSHARP_USINGS_PER_FILE) return null;
  const entries: CsharpAliasEntry[] = [];
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isShortString(entry[0], MAX_CSHARP_USING_CHARS) || !isShortString(entry[1], MAX_CSHARP_USING_CHARS)) return null;
    entries.push([entry[0], entry[1]]);
  }
  return entries;
}

function readStrings(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_CSHARP_USINGS_PER_FILE || !value.every((entry) => isShortString(entry, MAX_CSHARP_USING_CHARS))) return null;
  return value as string[];
}

function parseJson(json: string, lengthChars: number): unknown {
  if (lengthChars > MAX_CSHARP_DIRECTIVES_BYTES || json.length > MAX_CSHARP_DIRECTIVES_BYTES) return undefined;
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readBlock(value: unknown, at: number): CsharpDirectiveBlock | null {
  if (!isRecord(value) || !isShortString(value.ns, MAX_CSHARP_CONTAINER_CHARS)) return null;
  const parent = value.parent;
  const parentOk = at === 0 ? parent === -1 : typeof parent === "number" && Number.isInteger(parent) && parent >= 0 && parent < at;
  const usings = readStrings(value.usings);
  const aliases = readAliases(value.aliases);
  const unread = value.unread;
  const statics = value.statics === undefined ? [] : readStrings(value.statics);
  if (!parentOk || !usings || !aliases || !statics || (unread !== undefined && unread !== NOT_READ_USING_STATIC && unread !== "extern alias")) return null;
  return { ns: value.ns, parent: parent as number, usings, aliases, ...(statics.length > 0 ? { statics } : {}), ...(unread === undefined ? {} : { unread }) };
}

/** `csharp_directives` read back: null for anything this writer never wrote (E8). `lengthChars` is the SQL `length()`, so a huge value is never parsed. */
export function readDirectives(json: string, lengthChars: number): CsharpDirectives | null {
  const parsed = parseJson(json, lengthChars);
  if (!isRecord(parsed) || !Array.isArray(parsed.blocks) || parsed.blocks.length === 0 || parsed.blocks.length > MAX_CSHARP_NAMESPACE_BLOCKS + 1) return null;
  const blocks: CsharpDirectiveBlock[] = [];
  let entries = 0;
  for (const [at, value] of parsed.blocks.entries()) {
    const block = readBlock(value, at);
    if (!block) return null;
    entries += block.usings.length + block.aliases.length + (block.statics?.length ?? 0);
    blocks.push(block);
  }
  return entries > MAX_CSHARP_USINGS_PER_FILE ? null : { blocks, global: null };
}

/** `csharp_global` read back; null when unreadable (the file then counts as unread). */
export function readGlobalFacts(json: string, lengthChars = json.length): CsharpGlobalFacts | null {
  const parsed = parseJson(json, lengthChars);
  if (!isRecord(parsed)) return null;
  const usings = readStrings(parsed.usings);
  const aliases = readAliases(parsed.aliases);
  const notRead = parsed.notRead;
  const statics = parsed.statics === undefined ? [] : readStrings(parsed.statics);
  if (!usings || !aliases || !statics || (notRead !== undefined && !isShortString(notRead, MAX_NOT_READ_CHARS))) return null;
  if (usings.length + aliases.length + statics.length > MAX_CSHARP_USINGS_PER_FILE) return null;
  return { usings, aliases, ...(statics.length > 0 ? { statics } : {}), ...(notRead === undefined ? {} : { notRead }) };
}
