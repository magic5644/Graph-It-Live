/**
 * Decorator applications of one TS/JS tree (#414, ADR-414 sections 1 and 4).
 * Pure: reads the tree and the source text, no I/O, nothing evaluated. Every cap is counted while
 * building and shows in the result (`capped`, `valueTruncated`, `textTruncated`, `parseError`).
 */
import type { Node as TreeNode } from "web-tree-sitter";
import type {
  ClassMemberRow,
  DecoratorApplicationRow,
  DecoratorArgument,
  DecoratorIdentity,
  DecoratorTarget,
  DecoratorValue,
  FileDecorators,
} from "./decoratorTypes";

/** Rows kept per file. */
export const MAX_DECORATORS_PER_FILE = 500;
/** Class and method declarations kept per file (#868). */
export const MAX_MEMBERS_PER_FILE = 2000;
/** Source size above which decorators are not extracted (UTF-8 bytes). */
export const MAX_DECORATOR_SOURCE_BYTES = 2 * 1024 * 1024;
/** Stored names and other strings. */
export const MAX_STORED_STRING = 256;
export const MAX_ARGUMENTS = 20;
export const MAX_ARGUMENT_TEXT = 500;
export const MAX_VALUE_NODES = 256;
export const MAX_VALUE_DEPTH = 8;
export const MAX_LEAF_TEXT = 2000;
/** Unwraps and identifier chains deeper than this stop and cap the row. */
const MAX_HELPER_DEPTH = 32;
/** Sibling steps of the walk to the first syntax error; past it the reason has no line. */
const MAX_ERROR_WALK_STEPS = 10_000;

export const TOO_MANY_DECORATORS = `more than ${MAX_DECORATORS_PER_FILE} decorators; first ${MAX_DECORATORS_PER_FILE} listed`;
export const TOO_MANY_MEMBERS = `more than ${MAX_MEMBERS_PER_FILE} class members; first ${MAX_MEMBERS_PER_FILE} listed`;
export const FILE_TOO_LARGE = "file larger than 2 MB; decorators not extracted";
export const NOT_EXTRACTED = "decorators not extracted";
export const NOT_A_NAME = "decorator expression is not a name";

/** The name a decorator is spelled with, for identity resolution: `Auth` or `ns` of `ns.Auth`. */
export interface DecoratorReference {
  /** Root identifier as written. */
  name: string;
  /** Property of a namespace candidate (`Auth` of `ns.Auth`), else null. */
  member: string | null;
  /** Position of the root identifier, to find a binding that shadows it. */
  startIndex: number;
  endIndex: number;
}

export interface DecoratorExtraction {
  decorators: FileDecorators;
  /** Aligned with `decorators.applications`: null when the expression is not a name. */
  references: (DecoratorReference | null)[];
}

const WRAPPERS = new Set(["as_expression", "satisfies_expression", "parenthesized_expression", "non_null_expression"]);
const CLASS_DECLARATIONS = new Set(["class_declaration", "abstract_class_declaration"]);
const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", "0": "\0", "'": "'", '"': '"', "\\": "\\", "`": "`", $: "$",
};
const ESCAPE = /\\(u\{[0-9a-fA-F]{1,6}\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g;

export function capString(value: string): string {
  return value.length > MAX_STORED_STRING ? `${value.slice(0, MAX_STORED_STRING - 1)}…` : value;
}

/** At most `max` characters of the node's source, never the whole text of an unbounded node. */
export function boundedText(source: string, node: TreeNode, max: number): { text: string; truncated: boolean } {
  const raw = source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + max + 1));
  return raw.length > max ? { text: raw.slice(0, max), truncated: true } : { text: raw, truncated: false };
}

function storedText(source: string, node: TreeNode): string {
  return capString(source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + MAX_STORED_STRING + 1)));
}

export function namedChildrenOf(node: TreeNode): TreeNode[] {
  return node.namedChildren.filter((child): child is TreeNode => child !== null && child.type !== "comment");
}

function unresolvedIdentity(name: string | null, reason: string | null): DecoratorIdentity {
  return { kind: "unresolved", name, module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: [], reason };
}

// ---------------------------------------------------------------------------
// Values (section 4)
// ---------------------------------------------------------------------------

export class ValueBudget {
  nodes = 0;
  leafText = 0;
  /** Set by a recursive helper that stopped at its depth guard. */
  helperCapped = false;

  /** False once a cap is hit: the value under construction is dropped. */
  visit(depth: number): boolean {
    this.nodes += 1;
    return this.nodes <= MAX_VALUE_NODES && depth <= MAX_VALUE_DEPTH;
  }

  readLeaf(length: number): boolean {
    this.leafText += length;
    return this.leafText <= MAX_LEAF_TEXT;
  }
}

/** Cooked value of a string or template body, or null when an escape is not decoded. */
function decodeEscapes(body: string): string | null {
  let failed = false;
  const decoded = body.replaceAll(ESCAPE, (_match, escape: string) => {
    if (escape === "\n" || escape === "\r\n" || escape === "\r" || escape === "\u2028" || escape === "\u2029") return "";
    if (escape in SIMPLE_ESCAPES) return SIMPLE_ESCAPES[escape];
    if (escape.length > 1) {
      const hex = escape.startsWith("u{") ? escape.slice(2, -1) : escape.slice(1);
      const codePoint = Number.parseInt(hex, 16);
      if (codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
    }
    failed = true;
    return "";
  });
  return failed ? null : decoded;
}

function unresolvedValue(source: string, node: TreeNode): DecoratorValue {
  const { text, truncated } = boundedText(source, node, MAX_ARGUMENT_TEXT);
  return truncated ? { status: "unresolved", text, textTruncated: true } : { status: "unresolved", text };
}

/** `a.b.c` made of identifiers only, as text; null when the chain holds anything else. */
function identifierChain(node: TreeNode, budget: ValueBudget): string | null {
  const parts: string[] = [];
  let current: TreeNode | null = node;
  for (let depth = 0; depth <= MAX_HELPER_DEPTH; depth += 1) {
    if (current?.type === "identifier") {
      parts.unshift(current.text);
      return parts.join(".");
    }
    const property = current?.type === "member_expression" ? current.childForFieldName("property") : null;
    if (property?.type !== "property_identifier") return null;
    parts.unshift(property.text);
    current = current?.childForFieldName("object") ?? null;
  }
  budget.helperCapped = true;
  return null;
}

function unwrap(node: TreeNode, budget: ValueBudget): TreeNode | null {
  let current = node;
  for (let depth = 0; depth <= MAX_HELPER_DEPTH; depth += 1) {
    if (!WRAPPERS.has(current.type)) return current;
    const inner = namedChildrenOf(current)[0];
    if (!inner) return null;
    current = inner;
  }
  budget.helperCapped = true;
  return null;
}

function stringValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  const length = node.endIndex - node.startIndex;
  if (!budget.readLeaf(length)) return null;
  if (node.type === "template_string" && node.namedChildren.some((child) => child?.type === "template_substitution")) {
    return unresolvedValue(source, node);
  }
  const decoded = decodeEscapes(source.slice(node.startIndex + 1, node.endIndex - 1));
  return decoded === null ? unresolvedValue(source, node) : { status: "resolved", value: capString(decoded) };
}

function numberValue(text: string): number | null {
  if (/n$/i.test(text) && !/^0x/i.test(text)) return null; // BigInt
  const value = Number(text.replaceAll("_", ""));
  return Number.isFinite(value) ? value : null;
}

function leafValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null | undefined {
  switch (node.type) {
    case "string":
    case "template_string":
      return stringValue(source, node, budget);
    case "number": {
      if (!budget.readLeaf(node.endIndex - node.startIndex)) return null;
      const value = numberValue(node.text);
      return value === null ? unresolvedValue(source, node) : { status: "resolved", value };
    }
    case "true":
    case "false":
      return { status: "resolved", value: node.type === "true" };
    case "null":
      return { status: "resolved", value: null };
    case "undefined":
      return { status: "resolved", value: { identifier: "undefined" } };
    default:
      return undefined;
  }
}

function signedNumber(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  const operator = node.childForFieldName("operator")?.text ?? node.child(0)?.text;
  const argument = node.childForFieldName("argument");
  if ((operator !== "-" && operator !== "+") || argument?.type !== "number") return unresolvedValue(source, node);
  if (!budget.readLeaf(argument.endIndex - argument.startIndex)) return null;
  const value = numberValue(argument.text);
  if (value === null) return unresolvedValue(source, node);
  return { status: "resolved", value: operator === "-" ? -value : value };
}

function identifierValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  if (!budget.readLeaf(Math.min(node.endIndex - node.startIndex, MAX_STORED_STRING + 1))) return null;
  const chain = identifierChain(node, budget);
  if (budget.helperCapped) return null;
  return chain === null ? unresolvedValue(source, node) : { status: "resolved", value: { identifier: capString(chain) } };
}

function arrayValue(source: string, node: TreeNode, depth: number, budget: ValueBudget): DecoratorValue | null {
  const items: DecoratorValue[] = [];
  for (const element of namedChildrenOf(node)) {
    const item = element.type === "spread_element" ? unresolvedValue(source, element) : buildValue(source, element, depth + 1, budget);
    if (item === null) return null;
    items.push(item);
  }
  return { status: items.every((item) => item.status === "resolved") ? "resolved" : "partial", value: items };
}

function objectKey(source: string, key: TreeNode | null, budget: ValueBudget): string | null {
  if (!key) return null;
  if (key.type === "string") {
    const decoded = stringValue(source, key, budget);
    return decoded?.status === "resolved" && typeof decoded.value === "string" ? decoded.value : storedText(source, key);
  }
  return storedText(source, key);
}

function objectEntry(source: string, entry: TreeNode, depth: number, budget: ValueBudget): [string, DecoratorValue | null] | null {
  if (entry.type === "pair") {
    const keyNode = entry.childForFieldName("key");
    const valueNode = entry.childForFieldName("value");
    const key = objectKey(source, keyNode, budget);
    if (key === null || !valueNode) return null;
    if (keyNode?.type === "computed_property_name") return [key, unresolvedValue(source, valueNode)];
    return [key, buildValue(source, valueNode, depth + 1, budget)];
  }
  if (entry.type === "shorthand_property_identifier") {
    return [storedText(source, entry), { status: "resolved", value: { identifier: storedText(source, entry) } }];
  }
  // Spread, method, getter: keyed by their source text, value not read.
  return [storedText(source, entry), unresolvedValue(source, entry)];
}

function objectValue(source: string, node: TreeNode, depth: number, budget: ValueBudget): DecoratorValue | null {
  const entries: [string, DecoratorValue][] = [];
  for (const child of namedChildrenOf(node)) {
    const entry = objectEntry(source, child, depth, budget);
    if (entry === null) continue;
    if (entry[1] === null) return null;
    entries.push([capString(entry[0]), entry[1]]);
  }
  // Object.fromEntries keeps `__proto__` and `constructor` as own data properties.
  const value = Object.fromEntries(entries);
  return { status: entries.every(([, item]) => item.status === "resolved") ? "resolved" : "partial", value };
}

/** Value of an expression node, or null when a cap is hit (the caller drops the whole value). */
function buildValue(source: string, node: TreeNode, depth: number, budget: ValueBudget): DecoratorValue | null {
  if (!budget.visit(depth)) return null;
  const inner = unwrap(node, budget);
  if (!inner) return budget.helperCapped ? null : unresolvedValue(source, node);
  const leaf = leafValue(source, inner, budget);
  if (leaf !== undefined) return leaf;
  switch (inner.type) {
    case "unary_expression":
      return signedNumber(source, inner, budget);
    case "identifier":
    case "member_expression":
      return identifierValue(source, inner, budget);
    case "array":
      return arrayValue(source, inner, depth, budget);
    case "object":
      return objectValue(source, inner, depth, budget);
    default:
      return unresolvedValue(source, inner);
  }
}

/** One top-level argument: its source text (500 characters) and its value, if static. */
export function decoratorArgument(source: string, node: TreeNode, budget: ValueBudget = new ValueBudget()): DecoratorArgument {
  const { text, truncated } = boundedText(source, node, MAX_ARGUMENT_TEXT);
  const textFields = truncated ? { text, textTruncated: true as const } : { text };
  const value = buildValue(source, node, 1, budget);
  if (value === null) return { status: "partial", valueTruncated: true, ...textFields };
  return { ...value, ...textFields };
}

function readArguments(source: string, call: TreeNode): Pick<DecoratorApplicationRow, "arguments" | "argumentsTruncated" | "argumentCount" | "capped"> {
  const list = call.childForFieldName("arguments");
  const nodes = list ? namedChildrenOf(list) : [];
  const budget = new ValueBudget();
  const args = nodes.slice(0, MAX_ARGUMENTS).map((node) => decoratorArgument(source, node, budget));
  const capped = nodes.length > MAX_ARGUMENTS || args.some((arg) => "valueTruncated" in arg) || budget.helperCapped;
  return {
    arguments: args,
    ...(nodes.length > MAX_ARGUMENTS ? { argumentsTruncated: true as const, argumentCount: nodes.length } : {}),
    ...(capped ? { capped: true as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// Targets (section 1)
// ---------------------------------------------------------------------------

interface Declaration {
  target: DecoratorTarget;
  declaration: string | null;
  className: string | null;
  isStatic: boolean;
  visibility: ClassMemberRow["visibility"];
  at: { row: number; column: number } | null;
}

const OTHER: Declaration = { target: "other", declaration: null, className: null, isStatic: false, visibility: null, at: null };

/** Position of a class: its name, else its `class` keyword (`export default @d class {}` starts at the `@`). */
function classPosition(owner: TreeNode): { row: number; column: number } {
  const name = owner.childForFieldName("name");
  return (name ?? owner.children.find((child) => child?.type === "class") ?? owner).startPosition;
}

function classDeclaration(source: string, owner: TreeNode): Declaration {
  const name = owner.childForFieldName("name");
  return {
    target: "class",
    declaration: name ? storedText(source, name) : "default",
    className: null,
    isStatic: false,
    visibility: null,
    at: classPosition(owner),
  };
}

function isDefaultClass(node: TreeNode): boolean {
  return node.type === "class" && node.parent?.type === "export_statement";
}

function enclosingClassName(source: string, body: TreeNode): string | null {
  const owner = body.parent;
  const name = owner?.childForFieldName("name");
  if (name) return storedText(source, name);
  return owner && isDefaultClass(owner) ? "default" : null;
}

function methodName(source: string, name: TreeNode): string {
  if (name.type === "string") return capString(source.slice(name.startIndex + 1, Math.min(name.endIndex - 1, name.startIndex + MAX_STORED_STRING + 2)));
  return storedText(source, name);
}

function methodDeclaration(source: string, method: TreeNode, body: TreeNode): Declaration {
  const name = method.childForFieldName("name");
  if (!name) return OTHER;
  const tokens = new Set(method.children.filter((child): child is TreeNode => child !== null).map((child) => child.type));
  const declaration = methodName(source, name);
  let target: DecoratorTarget = "method";
  if (tokens.has("get") || tokens.has("set")) target = "accessor";
  else if (declaration === "constructor") target = "other";
  if (target !== "method") return { ...OTHER, target };
  const modifier = method.children.find((child) => child?.type === "accessibility_modifier")?.text;
  let visibility: ClassMemberRow["visibility"] = "public";
  if (modifier === "private" || modifier === "protected") visibility = modifier;
  else if (name.type === "private_property_identifier") visibility = "#";
  return {
    target,
    declaration,
    className: enclosingClassName(source, body),
    isStatic: tokens.has("static"),
    visibility,
    at: name.startPosition,
  };
}

/** Member a decorator of a class body applies to: the next sibling that is not a decorator or a comment. */
function decoratedMember(decorator: TreeNode, members: Map<number, TreeNode | null>): TreeNode | null {
  const passed: number[] = [];
  let current = decorator.nextNamedSibling;
  while (current && (current.type === "decorator" || current.type === "comment")) {
    const known = members.get(current.id);
    if (known !== undefined) {
      for (const id of passed) members.set(id, known);
      return known;
    }
    if (current.type === "decorator") passed.push(current.id);
    current = current.nextNamedSibling;
  }
  for (const id of passed) members.set(id, current);
  return current;
}

function classify(source: string, decorator: TreeNode, members: Map<number, TreeNode | null>): Declaration {
  const parent = decorator.parent;
  if (!parent) return OTHER;
  if (CLASS_DECLARATIONS.has(parent.type) || isDefaultClass(parent)) return classDeclaration(source, parent);
  if (parent.type === "export_statement") {
    const declaration = parent.childForFieldName("declaration");
    if (declaration && CLASS_DECLARATIONS.has(declaration.type)) return classDeclaration(source, declaration);
    const value = parent.childForFieldName("value");
    return value?.type === "class" ? classDeclaration(source, value) : OTHER;
  }
  if (parent.type === "class_body") {
    const member = decoratedMember(decorator, members);
    return member?.type === "method_definition" ? methodDeclaration(source, member, parent) : OTHER;
  }
  if (parent.type === "public_field_definition") return { ...OTHER, target: "property" };
  if (parent.type === "required_parameter" || parent.type === "optional_parameter") return { ...OTHER, target: "parameter" };
  return OTHER;
}

// ---------------------------------------------------------------------------
// Class members (#868, ADR-414 addendum A2): every class and method, decorated or not
// ---------------------------------------------------------------------------

/** Ambient classes (`declare class`, `declare module`) cannot carry a decorator: they are never eligible. */
function isAmbient(node: TreeNode): boolean {
  let current = node.parent;
  for (let depth = 0; current && depth <= MAX_HELPER_DEPTH; depth += 1, current = current.parent) {
    if (current.type === "ambient_declaration") return true;
  }
  return false;
}

/**
 * The class row of a body's owner and the position its methods point to; no class row for a class expression,
 * whose methods point to a position no class row holds (its decorators are `other`). Null for an ambient class.
 */
function classOf(source: string, body: TreeNode): { row: Declaration | null; at: { row: number; column: number } } | null {
  const owner = body.parent;
  if (!owner || isAmbient(owner)) return null;
  const isClass = CLASS_DECLARATIONS.has(owner.type) || isDefaultClass(owner);
  return { row: isClass ? classDeclaration(source, owner) : null, at: classPosition(owner) };
}

/** The rows of one class body: its class (none for a class expression), then its methods in source order. */
function bodyMembers(source: string, body: TreeNode): Omit<ClassMemberRow, "ordinal">[] {
  const owner = classOf(source, body);
  if (!owner) return [];
  const { row, at } = owner;
  const rows: Omit<ClassMemberRow, "ordinal">[] = [];
  if (row?.at) {
    rows.push({ kind: "class", name: row.declaration ?? "default", className: null, visibility: null, line: row.at.row + 1, col: row.at.column + 1, classLine: null, classCol: null });
  }
  for (const child of namedChildrenOf(body)) {
    const method = child.type === "method_definition" ? methodDeclaration(source, child, body) : OTHER;
    if (method.target !== "method" || !method.at || method.declaration === null) continue;
    rows.push({
      kind: "method", name: method.declaration, className: method.className, visibility: method.visibility,
      line: method.at.row + 1, col: method.at.column + 1, classLine: at.row + 1, classCol: at.column + 1,
    });
  }
  return rows;
}

/**
 * Class and method declarations of the captured class bodies, at most `MAX_MEMBERS_PER_FILE`; `capped` past it.
 * Bodies are read one at a time and the loop stops at the cap, so a huge file is never read past it.
 */
function extractClassMembers(source: string, bodies: readonly TreeNode[]): { members: ClassMemberRow[]; capped: boolean } {
  const members: ClassMemberRow[] = [];
  const unique = [...new Map(bodies.map((node) => [node.id, node])).values()].sort((a, b) => a.startIndex - b.startIndex);
  for (const body of unique) {
    for (const row of bodyMembers(source, body)) {
      if (members.length >= MAX_MEMBERS_PER_FILE) return { members, capped: true };
      members.push({ ordinal: members.length, ...row });
    }
  }
  return { members, capped: false };
}

// ---------------------------------------------------------------------------
// Decorator expression and rows
// ---------------------------------------------------------------------------

function referenceOf(callee: TreeNode | null): DecoratorReference | null {
  if (callee?.type === "identifier") {
    return { name: callee.text, member: null, startIndex: callee.startIndex, endIndex: callee.endIndex };
  }
  const object = callee?.type === "member_expression" ? callee.childForFieldName("object") : null;
  const property = callee?.childForFieldName("property");
  // `this` parses as an identifier in a decorator: it names no binding.
  if (object?.type === "identifier" && object.text !== "this" && property?.type === "property_identifier") {
    return { name: object.text, member: property.text, startIndex: object.startIndex, endIndex: object.endIndex };
  }
  return null;
}

function applicationOf(source: string, decorator: TreeNode, ordinal: number, members: Map<number, TreeNode | null>): { row: DecoratorApplicationRow; reference: DecoratorReference | null } {
  const expression = namedChildrenOf(decorator)[0] ?? null;
  const isCall = expression?.type === "call_expression";
  const callee = isCall ? expression.childForFieldName("function") : expression;
  const spelled = callee ? storedText(source, callee) : capString(source.slice(decorator.startIndex + 1, Math.min(decorator.endIndex, decorator.startIndex + MAX_STORED_STRING + 2)));
  const reference = referenceOf(callee);
  const declaration = classify(source, decorator, members);
  const lastSegment = capString(reference?.member ?? reference?.name ?? spelled);
  const row: DecoratorApplicationRow = {
    ordinal,
    target: declaration.target,
    declaration: declaration.declaration,
    className: declaration.className,
    isStatic: declaration.isStatic,
    visibility: declaration.visibility,
    spelled,
    isCall,
    // Filled by resolveDecoratorIdentities for a nameable decorator.
    identity: unresolvedIdentity(lastSegment, reference ? null : NOT_A_NAME),
    ...(isCall ? readArguments(source, expression) : { arguments: [] }),
    decoratorLine: decorator.startPosition.row + 1,
    decoratorCol: decorator.startPosition.column + 1,
    declarationLine: declaration.at ? declaration.at.row + 1 : null,
    declarationCol: declaration.at ? declaration.at.column + 1 : null,
  };
  return { row, reference };
}

/**
 * Line of the first syntax error in source order: a cursor walk that descends only into nodes with
 * `hasError`. Null past its step cap.
 */
export function firstSyntaxErrorLine(root: TreeNode): number | null {
  const cursor = root.walk();
  try {
    let steps = 0;
    for (;;) {
      const node = cursor.currentNode;
      if (node.isError || node.isMissing || !cursor.gotoFirstChild()) return node.startPosition.row + 1;
      while (!cursor.currentNode.hasError) {
        steps += 1;
        if (steps > MAX_ERROR_WALK_STEPS) return null;
        if (!cursor.gotoNextSibling()) return node.startPosition.row + 1;
      }
    }
  } finally {
    cursor.delete();
  }
}

export function syntaxError(root: TreeNode): string | null {
  if (!root.hasError) return null;
  const line = firstSyntaxErrorLine(root);
  return line === null ? "syntax error" : `syntax error at line ${line}`;
}

/**
 * Rows for the `decorator` nodes of one TS/JS tree, in source order, and the class and method declarations
 * of its `class_body` nodes. Identities stay `unresolved` placeholders here; `resolveDecoratorIdentities` fills
 * them from `references`.
 */
export function extractDecoratorApplications(root: TreeNode, source: string, decoratorNodes: readonly TreeNode[], classBodies: readonly TreeNode[]): DecoratorExtraction {
  // A UTF-16 unit is at most 3 UTF-8 bytes: most files are measured without encoding them.
  if (source.length * 3 > MAX_DECORATOR_SOURCE_BYTES && Buffer.byteLength(source, "utf8") > MAX_DECORATOR_SOURCE_BYTES) {
    return { decorators: { applications: [], members: [], parseError: FILE_TOO_LARGE }, references: [] };
  }
  try {
    const unique = [...new Map(decoratorNodes.map((node) => [node.id, node])).values()]
      .sort((a, b) => a.startIndex - b.startIndex);
    const members = new Map<number, TreeNode | null>();
    const applications: DecoratorApplicationRow[] = [];
    const references: (DecoratorReference | null)[] = [];
    for (const decorator of unique.slice(0, MAX_DECORATORS_PER_FILE)) {
      const { row, reference } = applicationOf(source, decorator, applications.length, members);
      applications.push(row);
      references.push(reference);
    }
    const { members: declarations, capped } = extractClassMembers(source, classBodies);
    const parseError = syntaxError(root)
      ?? (unique.length > MAX_DECORATORS_PER_FILE ? TOO_MANY_DECORATORS : null)
      ?? (capped ? TOO_MANY_MEMBERS : null);
    return { decorators: { applications, members: declarations, parseError }, references };
  } catch {
    return { decorators: { applications: [], members: [], parseError: NOT_EXTRACTED }, references: [] };
  }
}
