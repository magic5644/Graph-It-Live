import type { Node } from "web-tree-sitter";
import { SpiderError, SpiderErrorCode } from "../types";
import { NAMESPACES, TYPE_DECLARATIONS } from "./csharpDeclarations";
import type { DeclarationIndex, WorkspaceFact } from "./declarationIndex";
import { MAX_CSHARP_NAME_SEGMENTS, MAX_CSHARP_NAME_SPAN } from "./csharpLimits";

export interface CSharpGlobalUsing extends WorkspaceFact {
  kind: "namespace" | "static" | "alias";
  /** Dotted full name as written; empty when an alias target is no name (a tuple). */
  target: string;
  /** The names the directive writes, each encoded by `encodeChain`; the first is the target itself when `target` is not empty. */
  chains: readonly string[];
}

export type CSharpIndex = DeclarationIndex<CSharpGlobalUsing>;

/** One written name of a qualified chain; `arity` is the number of type arguments (0 when not generic). */
export interface Seg {
  name: string;
  arity: number;
}

/** `global::A.B.T` (qualifier `global`), `X::A.T` (qualifier `X`), `A.B<int>.T`: a name read left to right. */
export interface Chain {
  qualifier: string | null;
  segs: Seg[];
}

export const TYPE_NODE_TYPES = Object.keys(TYPE_DECLARATIONS);

/** Node types that read as a name, possibly qualified. */
const CHAIN_TYPES = new Set(["identifier", "generic_name", "qualified_name", "alias_qualified_name", "member_access_expression"]);

export function isChainType(type: string): boolean {
  return CHAIN_TYPES.has(type);
}

/** `Repo`1`: the key the index stores a generic type under. */
export function segKey(seg: Seg): string {
  return seg.arity > 0 ? `${seg.name}\`${seg.arity}` : seg.name;
}

/** `Pair<,>` has 2 type arguments, `Repo<>` and `List<User>` have 1. */
function genericArity(generic: Node): number {
  const list = generic.namedChildren.find((child) => child.type === "type_argument_list");
  return list ? list.children.filter((child) => child.type === ",").length + 1 : 0;
}

function segOf(node: Node | null): Seg | null {
  if (node?.type === "identifier") return { name: node.text, arity: 0 };
  if (node?.type !== "generic_name") return null;
  const name = node.namedChildren.find((child) => child.type === "identifier");
  return name ? { name: name.text, arity: genericArity(node) } : null;
}

/** The last child of a `qualified_name` is the written name; the others qualify it. */
function qualifiedParts(node: Node): { qualifier: Node | null; name: Node | null } {
  const count = node.namedChildCount;
  return { qualifier: count > 1 ? node.namedChild(0) : null, name: node.namedChild(count - 1) };
}

/**
 * Reads a name left to right without recursion: a chain of any length cannot overflow the stack.
 * Null when the leftmost part is not a name (`foo().Bar`, `this.X`).
 */
export function flattenChain(node: Node): Chain | null {
  const segs: Seg[] = [];
  let qualifier: string | null = null;
  let current: Node | null = node;
  while (current) {
    let next: Node | null = null;
    let name: Node | null = current;
    if (current.type === "qualified_name") {
      ({ qualifier: next, name } = qualifiedParts(current));
    } else if (current.type === "member_access_expression") {
      next = current.childForFieldName("expression");
      name = current.childForFieldName("name");
    } else if (current.type === "alias_qualified_name") {
      const parts = qualifiedParts(current);
      qualifier = parts.qualifier?.text ?? null;
      name = parts.name;
    }
    const seg = segOf(name);
    if (!seg) return null;
    segs.push(seg);
    current = next;
  }
  return { qualifier, segs: segs.toReversed() };
}

/** `A.B.Repo`1` or `global::A.T`: a chain as a string a fact can keep. */
export function encodeChain(chain: Chain): string {
  const prefix = chain.qualifier === null ? "" : `${chain.qualifier}::`;
  return `${prefix}${chain.segs.map(segKey).join(".")}`;
}

export function decodeChain(text: string): Chain {
  const split = text.indexOf("::");
  const qualifier = split < 0 ? null : text.slice(0, split);
  const segs = text.slice(split < 0 ? 0 : split + 2).split(".").map((part): Seg => {
    const tick = part.indexOf("`");
    return tick < 0 ? { name: part, arity: 0 } : { name: part.slice(0, tick), arity: Number(part.slice(tick + 1)) };
  });
  return { qualifier, segs };
}

/** The parts of a chain, not names of their own. */
export function isChainPart(parentType: string | undefined, field: string | null): boolean {
  if (parentType === "qualified_name" || parentType === "alias_qualified_name" || parentType === "generic_name") return true;
  return parentType === "member_access_expression" && (field === "expression" || field === "name");
}

/** The names inside `node` (itself included) that start a chain: the type and each type argument. */
export function chainRootsIn(node: Node): Node[] {
  const roots = isChainType(node.type) ? [node] : [];
  for (const candidate of node.descendantsOfType(["identifier", "generic_name", "qualified_name", "alias_qualified_name"])) {
    const parent = candidate.parent;
    const field = parent?.childForFieldName("name")?.id === candidate.id ? "name" : null;
    // A tuple element's own name (`User a`) is a declaration, not a use.
    if (!isChainPart(parent?.type, field) && !(field === "name" && parent?.type === "tuple_element")) roots.push(candidate);
  }
  return roots;
}

/** `using X = A.B.T;`: the alias is the `name` field; the target is the last child that is not it. */
export function usingParts(node: Node): { alias: Node | null; target: Node | null } {
  const alias = node.childForFieldName("name");
  const target = node.namedChildren.findLast((child) => child.id !== alias?.id) ?? null;
  return { alias, target };
}

/** The dotted name of a namespace declaration. */
export function namespaceName(node: Node): string {
  const name = node.childForFieldName("name");
  const chain = name ? flattenChain(name) : null;
  return chain ? chain.segs.map((seg) => seg.name).join(".") : "";
}

export interface TypeDecl {
  node: Node;
  scope: string;
  key: string;
  display: string;
  partial: boolean;
  attribute: boolean;
  /** `file`-scoped: visible in its own file only. */
  fileLocal: boolean;
}

export function modifiersOf(decl: Node): string[] {
  return decl.namedChildren.filter((child) => child.type === "modifier").map((child) => child.text);
}

function isFileLocal(decl: Node): boolean {
  return modifiersOf(decl).includes("file");
}

function typeParameterNames(decl: Node, children: readonly Node[] = decl.namedChildren): string[] {
  const list = decl.childForFieldName("type_parameters") ?? children.find((child) => child.type === "type_parameter_list");
  return (list?.namedChildren ?? []).filter((child) => child.type === "type_parameter").map((child) => child.childForFieldName("name")?.text ?? child.text);
}

export function nameParts(decl: Node, known?: { name: string; children: readonly Node[] }): { key: string; display: string } | null {
  const name = known ? known.name : decl.childForFieldName("name")?.text;
  if (!name) return null;
  const params = typeParameterNames(decl, known?.children);
  if (params.length === 0) return { key: name, display: name };
  return { key: `${name}\`${params.length}`, display: `${name}<${params.join(",")}>` };
}

/** `Attribute` suffix on the name, or on the first base type (the base list is not walked further). */
function isAttribute(decl: Node, name: string): boolean {
  if (name.endsWith("Attribute")) return true;
  const bases = decl.namedChildren.find((child) => child.type === "base_list");
  return bases?.namedChild(0)?.text.endsWith("Attribute") ?? false;
}

function hasMissingPart(node: Node): boolean {
  return node.isMissing || (node.childForFieldName("name")?.isMissing ?? false);
}

export function fileScopedOf(unit: Node): Node | null {
  return unit.namedChildren.find((child) => child.type === "file_scoped_namespace_declaration") ?? null;
}

/** What encloses a node besides its types (those are the shared `keys` and `displays` stacks): namespace, file-scope, and whether an `ERROR` node does. */
interface Enclosing {
  ns: string;
  fileLocal: boolean;
  insideError: boolean;
}

/** The enclosing view of the children of `node`; `keys` and `displays` are the shared stacks, grown here, shrunk by the caller. */
function enclosingOfChildren(node: Node, outer: Enclosing, keys: string[], displays: string[]): { frame: Enclosing; pushed: boolean } {
  if (node.type === "ERROR") return { frame: { ...outer, insideError: true }, pushed: false };
  if (NAMESPACES.has(node.type)) return { frame: { ...outer, ns: [outer.ns, namespaceName(node)].filter(Boolean).join(".") }, pushed: false };
  if (!TYPE_DECLARATIONS[node.type]) return { frame: outer, pushed: false };
  const parts = nameParts(node);
  if (parts) {
    keys.push(parts.key);
    displays.push(parts.display);
  }
  return { frame: { ...outer, fileLocal: outer.fileLocal || isFileLocal(node) }, pushed: parts !== null };
}

/** A type declared in the file after `namespace A;` (a namespace declaration never is: it carries its own name). */
function followsFileScope(scoped: Node | null, node: Node): boolean {
  return scoped !== null && scoped.startIndex < node.startIndex && !NAMESPACES.has(node.type) && TYPE_DECLARATIONS[node.type] !== undefined;
}

/** Calls `enter` on every node in document order and `leave` once its subtree is done; iterative, so depth costs heap, not stack. */
function traverse(root: Node, enter: (node: Node) => void, leave: () => void): void {
  const cursor = root.walk();
  try {
    for (;;) {
      enter(cursor.currentNode);
      if (cursor.gotoFirstChild()) continue;
      for (;;) {
        leave();
        if (cursor.gotoNextSibling()) break;
        if (!cursor.gotoParent()) return;
      }
    }
  } finally {
    cursor.delete();
  }
}

/**
 * One pass over the tree, carrying what encloses each node (a parent lookup per node costs the depth of the tree, so
 * nesting must cost no more than one visit per node). `visit` sees every node with its enclosing view.
 * `namespace A;` holds nothing: it encloses the type declarations that follow it in the file.
 */
function walkEnclosing(root: Node, visit: (node: Node, outer: Enclosing, keys: readonly string[], displays: readonly string[]) => void): void {
  const keys: string[] = [];
  const displays: string[] = [];
  const scoped = root.type === "compilation_unit" ? fileScopedOf(root) : null;
  const trail: Array<{ frame: Enclosing; pushed: boolean }> = [];
  traverse(
    root,
    (node) => {
      const inherited: Enclosing = trail.at(-1)?.frame ?? { ns: "", fileLocal: false, insideError: false };
      const outer = trail.length === 1 && followsFileScope(scoped, node) ? { ...inherited, ns: namespaceName(scoped as Node) } : inherited;
      visit(node, outer, keys, displays);
      trail.push(enclosingOfChildren(node, outer, keys, displays));
    },
    () => {
      if (trail.pop()?.pushed) {
        keys.pop();
        displays.pop();
      }
    },
  );
}

/** Binding costs grow with the nesting of types, namespaces and local functions (real code stays under 20 levels): past this a file is skipped, not analysed. */
export const MAX_NESTING = 128;

/** Every type, namespace and local function of a tree, in document order: what counts as a nesting level. */
export function declaringNodes(root: Node): Node[] {
  return root.descendantsOfType([...TYPE_NODE_TYPES, ...NAMESPACES, "local_function_statement"]);
}

/**
 * Throws a parse error (or the error `tooDeep` builds, the symbol paths' limit error) when types, namespaces (one level per
 * dotted segment) and local functions nest deeper than `MAX_NESTING`. Blind to expression depth. One native pass picks the
 * declarations, then their byte ranges give the depth: no walk of every node of a large file.
 */
export function assertNesting(root: Node, tooDeep?: (depth: number) => Error, declaring: Node[] = declaringNodes(root)): void {
  if (declaring.length <= MAX_NESTING && !declaring.some((node) => NAMESPACES.has(node.type))) return;
  // Document order: a node nests in the entries whose range still holds it.
  const open: Array<{ end: number; levels: number }> = [];
  let depth = 0;
  for (const node of declaring) {
    while (open.length > 0 && (open.at(-1) as { end: number }).end <= node.startIndex) depth -= (open.pop() as { levels: number }).levels;
    const levels = NAMESPACES.has(node.type) ? namespaceName(node).split(".").length : 1;
    open.push({ end: node.endIndex, levels });
    depth += levels;
    if (depth > MAX_NESTING) {
      if (tooDeep) throw tooDeep(depth);
      throw new SpiderError(`C# source nested too deep (more than ${MAX_NESTING} levels of types, namespaces and local functions)`, SpiderErrorCode.PARSE_ERROR);
    }
  }
}

/** Every type declared in `root` (outside inactive regions), with the scope and key the index stores it under. */
export function typeDeclarations(root: Node, isInactive: (index: number) => boolean): TypeDecl[] {
  const found: TypeDecl[] = [];
  walkEnclosing(root, (node, outer, keys, displays) => {
    if (!TYPE_DECLARATIONS[node.type]) return;
    const own = nameParts(node);
    const name = node.childForFieldName("name")?.text;
    if (!own || !name || isInactive(node.startIndex) || outer.insideError || hasMissingPart(node)) return;
    found.push({
      node,
      scope: [outer.ns, ...keys].filter(Boolean).join("."),
      key: own.key,
      display: [outer.ns, ...displays, own.display].filter(Boolean).join("."),
      partial: modifiersOf(node).includes("partial"),
      attribute: isAttribute(node, name),
      fileLocal: outer.fileLocal || isFileLocal(node),
    });
  });
  return found;
}

/** The full namespace name of every namespace declaration of `root`. */
export function namespaceNames(root: Node, isInactive: (index: number) => boolean): string[] {
  const names = new Set<string>();
  walkEnclosing(root, (node, outer) => {
    if (!NAMESPACES.has(node.type) || isInactive(node.startIndex) || outer.insideError || hasMissingPart(node)) return;
    names.add([outer.ns, namespaceName(node)].filter(Boolean).join("."));
  });
  return [...names];
}

/** Error of a `#if` condition nested deeper than `MAX_NESTING` (the symbol paths' default; the signature comparison names the file). */
const conditionTooDeep = (depth: number): Error => new SpiderError(`C# conditional directive nested too deep (${depth} > ${MAX_NESTING} levels)`, SpiderErrorCode.PARSE_ERROR);

function conditionHolds(node: Node | null, depth: number, tooDeep: (depth: number) => Error): boolean {
  if (!node) return false;
  if (depth > MAX_NESTING) throw tooDeep(depth);
  const holds = (child: Node | null): boolean => conditionHolds(child, depth + 1, tooDeep);
  switch (node.type) {
    case "boolean_literal":
      return node.text === "true";
    case "parenthesized_expression":
      return holds(node.namedChild(0));
    case "unary_expression":
      return !holds(node.childForFieldName("argument") ?? node.namedChild(0));
    case "binary_expression": {
      const left = holds(node.childForFieldName("left"));
      const right = holds(node.childForFieldName("right"));
      const operator = node.childForFieldName("operator")?.text ?? node.child(1)?.text;
      if (operator === "&&") return left && right;
      if (operator === "||") return left || right;
      if (operator === "==") return left === right;
      return operator === "!=" && left !== right;
    }
    default:
      // A conditional symbol: none is defined, so the branch is inactive (`#if DEBUG`).
      return false;
  }
}

interface BranchState {
  parentActive: boolean;
  taken: boolean;
  active: boolean;
}

/** `preproc_if` and `preproc_elif` hold their condition; the text of a branch starts after it (after `#else` for `preproc_else`). */
function branchHead(directive: Node): { condition: Node | null; end: number } {
  const condition = directive.childForFieldName("condition");
  return { condition, end: (condition ?? directive.child(0) ?? directive).endIndex };
}

/** Moves the stack of open `#if` groups past one directive. */
function stepBranch(stack: BranchState[], directive: Node, condition: Node | null, tooDeep: (depth: number) => Error): void {
  const top = stack.at(-1);
  if (directive.type === "preproc_if" || directive.type === "preproc_if_in_attribute_list") {
    const parentActive = top?.active ?? true;
    const holds = parentActive && conditionHolds(condition, 0, tooDeep);
    stack.push({ parentActive, taken: holds, active: holds });
  } else if (top && (directive.type === "preproc_elif" || directive.type === "preproc_elif_in_attribute_list")) {
    top.active = top.parentActive && !top.taken && conditionHolds(condition, 0, tooDeep);
    top.taken ||= top.active;
  } else if (top && directive.type === "preproc_else") {
    top.active = top.parentActive && !top.taken;
    top.taken ||= top.active;
  } else if (directive.type === "#endif") {
    stack.pop();
  }
}

/**
 * The `[start, end)` ranges of `#if` branches that do not compile when no symbol is defined: their text is not code.
 * The grammar keeps the nodes of every branch, so the ranges are what tells an active use from an inactive one.
 */
export function inactiveRanges(root: Node, tooDeep: (depth: number) => Error = conditionTooDeep): Array<[number, number]> {
  const directives = root.descendantsOfType(["preproc_if", "preproc_elif", "preproc_else", "#endif", "preproc_if_in_attribute_list", "preproc_elif_in_attribute_list"]);
  const ranges: Array<[number, number]> = [];
  const stack: BranchState[] = [];
  for (const [i, directive] of directives.entries()) {
    const { condition, end } = branchHead(directive);
    stepBranch(stack, directive, condition, tooDeep);
    if (stack.at(-1)?.active ?? true) continue;
    ranges.push([directive.type === "#endif" ? directive.endIndex : end, directives[i + 1]?.startIndex ?? Number.MAX_SAFE_INTEGER]);
  }
  return ranges;
}

/** The ranges sorted and merged once, so a query is a binary search, not a scan of every range. */
export function inactiveTest(root: Node, tooDeep?: (depth: number) => Error): (index: number) => boolean {
  const merged: Array<[number, number]> = [];
  for (const [start, end] of inactiveRanges(root, tooDeep).toSorted((a, b) => a[0] - b[0] || a[1] - b[1])) {
    const last = merged.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return (index) => {
    let low = 0;
    let high = merged.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const [start, end] = merged[mid];
      if (index < start) high = mid - 1;
      else if (index >= end) low = mid + 1;
      else return true;
    }
    return false;
  };
}

// ---------------------------------------------------------------------------
// Attribute names (#924): one rule for user input, stored text and tree nodes
// ---------------------------------------------------------------------------

const ATTRIBUTE_SUFFIX = "Attribute";
/** An attribute name stored or compared: longer ones are capped (and the row is `unresolved`). */
export const MAX_ATTRIBUTE_NAME_CHARS = 256;

/** Drops the `Attribute` suffix (`[FooAttribute]` is `Foo`) unless the name is `Attribute` itself. A verbatim name (`[@FooAttribute]`) keeps it: do not call. */
export function trimAttributeSuffix(id: string): string {
  return id !== ATTRIBUTE_SUFFIX && id.endsWith(ATTRIBUTE_SUFFIX) ? id.slice(0, -ATTRIBUTE_SUFFIX.length) : id;
}

/** Index after the comment starting at `at` (`/*` or `//`), or `at` when none starts there. */
function skipComment(text: string, at: number): number {
  if (text[at] !== "/") return at;
  if (text[at + 1] === "*") {
    const end = text.indexOf("*/", at + 2);
    return end < 0 ? text.length : end + 2;
  }
  if (text[at + 1] !== "/") return at;
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}

/** The segments of a written attribute name, read in one linear pass: no whitespace, comment or `<...>` content. */
function nameSegments(text: string): { qualifier: string | null; segments: string[] } {
  const segments: string[] = [];
  let qualifier: string | null = null;
  let current = "";
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    const afterComment = skipComment(text, i);
    if (afterComment !== i) {
      i = afterComment;
      continue;
    }
    i += 1;
    if (char === "<") {
      depth += 1;
    } else if (char === ">") {
      depth = Math.max(0, depth - 1);
    } else if (depth > 0 || /\s/.test(char)) {
      continue;
    } else if (char === ".") {
      segments.push(current);
      current = "";
    } else if (char === ":" && text[i] === ":") {
      qualifier = current;
      current = "";
      i += 1;
    } else {
      current += char;
    }
  }
  segments.push(current);
  return { qualifier, segments };
}

/**
 * What a user types after `--decorator`, or a stored `spelled`, reads as: the last segment, balanced `<...>`
 * removed first, `@` dropped (verbatim), `Attribute` suffix trimmed. Linear; no regex over the whole text.
 */
export function csharpAttributeName(text: string): { name: string; verbatim: boolean } {
  const last = nameSegments(text).segments.at(-1) ?? "";
  const verbatim = last.startsWith("@");
  const id = verbatim ? last.slice(1) : last;
  return { name: verbatim ? id : trimAttributeSuffix(id), verbatim };
}

/** The last segment as written, `@` removed and the suffix kept (`@FooAttribute` -> `FooAttribute`). */
export function csharpAttributeLastSegment(text: string): string {
  const last = nameSegments(text).segments.at(-1) ?? "";
  return last.startsWith("@") ? last.slice(1) : last;
}

/** The name a written text qualifies, without `global::`: `Ns.Foo` -> `Ns`; null when unqualified. */
export function csharpAttributeQualifier(text: string): { qualifier: string; rooted: boolean } | null {
  const { qualifier, segments } = nameSegments(text);
  const parts = segments.slice(0, -1).map((segment) => segment.replace(/^@/, ""));
  if (qualifier === null && parts.length === 0) return null;
  const rooted = qualifier === "global";
  const prefix = rooted || qualifier === null ? [] : [qualifier];
  return { qualifier: [...prefix, ...parts].join("."), rooted };
}

/** The chain a canonical `spelled` writes (`global::Ns.Foo<int>` -> qualifier `global`, segments `Ns`, `Foo`); null past 32 segments. */
export function csharpAttributeChain(spelled: string): Chain | null {
  const { qualifier, segments } = nameSegments(spelled);
  if (segments.length > MAX_CSHARP_NAME_SEGMENTS || segments.includes("")) return null;
  return { qualifier, segs: segments.map((segment): Seg => ({ name: segment.replace(/^@/, ""), arity: 0 })) };
}

/** The identifier an attribute name ends with: the `name` leaf of a qualified name, the identifier of a generic name. */
function lastIdentifier(name: Node | null): Node | null {
  let current = name;
  for (let guard = 0; current && guard <= MAX_CSHARP_NAME_SPAN; guard += 1) {
    if (current.type === "identifier") return current;
    if (current.type === "generic_name") return current.namedChildren.find((child) => child.type === "identifier") ?? null;
    if (current.type !== "qualified_name" && current.type !== "alias_qualified_name") return null;
    current = current.namedChild(current.namedChildCount - 1);
  }
  return null;
}

export interface AttributeName {
  /** Last identifier, `@` removed, suffix trimmed (capped at 256 characters). */
  name: string;
  verbatim: boolean;
  /** The name as a chain of leaves; null above 32 segments or when the node is over its span. */
  chain: Chain | null;
  tooLong: boolean;
}

/**
 * The name of an `attribute` node read from its identifier leaves, never from `.text` of the whole name:
 * a comment or whitespace inside it cannot reach the result. `source` bounds the leaf read.
 */
export function attributeNameOf(attribute: Node, source?: string): AttributeName {
  const nameNode = attribute.childForFieldName("name");
  const leaf = lastIdentifier(nameNode);
  if (!nameNode || !leaf) return { name: "", verbatim: false, chain: null, tooLong: true };
  const span = nameNode.endIndex - nameNode.startIndex;
  const leafLength = leaf.endIndex - leaf.startIndex;
  const raw = source === undefined ? leaf.text : source.slice(leaf.startIndex, leaf.startIndex + Math.min(leafLength, MAX_ATTRIBUTE_NAME_CHARS + 1));
  const verbatim = raw.startsWith("@");
  const id = verbatim ? raw.slice(1) : raw;
  const chain = span > MAX_CSHARP_NAME_SPAN ? null : flattenChain(nameNode);
  const tooLong = span > MAX_CSHARP_NAME_SPAN || id.length > MAX_ATTRIBUTE_NAME_CHARS || chain === null || chain.segs.length > MAX_CSHARP_NAME_SEGMENTS;
  return {
    name: verbatim ? id.slice(0, MAX_ATTRIBUTE_NAME_CHARS) : trimAttributeSuffix(id.slice(0, MAX_ATTRIBUTE_NAME_CHARS)),
    verbatim,
    chain: tooLong ? null : chain,
    tooLong,
  };
}

/**
 * The leaves of a node as one string, comments and whitespace left out: `List<int>` however it was spaced.
 * Null once it passes `max` characters. Iterative, so a deep node costs heap, not stack.
 */
export function leafText(node: Node, max: number): string | null {
  const cursor = node.walk();
  let text = "";
  try {
    for (;;) {
      const current = cursor.currentNode;
      if (current.childCount === 0 && current.type !== "comment") {
        text += current.text;
        if (text.length > max) return null;
      }
      if (cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) return text;
    }
  } finally {
    cursor.delete();
  }
}
