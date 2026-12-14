import type { Node, TreeCursor } from "web-tree-sitter";
import { NAMESPACES, TYPE_DECLARATIONS } from "../languages/csharpDeclarations";
import { modifiersOf } from "../languages/csharpSyntax";
import { ACCESS, isOnSurface, maskOfModifiers, withoutDerived } from "./csharpApiModel";

/** Declarations that are members of a type (or enum): what a header error can hide. */
export const MEMBER_DECLARATIONS = new Set([
  "method_declaration", "constructor_declaration", "destructor_declaration", "property_declaration", "field_declaration",
  "event_declaration", "event_field_declaration", "indexer_declaration", "operator_declaration", "conversion_operator_declaration",
  "enum_member_declaration",
]);

/** Parts of a declaration that hold code, never part of its signature. */
const INITIALIZER_TOKENS = new Set(["=", "=>"]);
const CODE_TYPES = new Set(["block", "arrow_expression_clause", "constructor_initializer", "attribute_list"]);

export interface ErrorScan {
  /** Set when the file cannot be trusted: the first error that may hide or break a declaration of the surface. */
  refusal?: { line: number; where: "public declaration header" | "type or namespace level" };
  /** Errors left inside code (bodies, initializers) or non-public headers. */
  noted: { count: number; firstLine: number };
}

interface Frame {
  /** Node type of the frame's node. */
  type: string;
  region: "unit" | "list" | "header" | "code" | "swallow";
  /** The declaration this node belongs to is on the surface. */
  surface: boolean;
  /** What members declared inside may be, at most (declaring types and sealed types applied). */
  base: number;
  /** Accessibility of a member that writes none. */
  fallback: number;
  /** The declaring type has no derived type. */
  noDerived: boolean;
  /** Inside the initializer of an enum member: a `,` in an error there means the next member was swallowed. */
  enumValue?: boolean;
}

const isDeclaration = (type: string): boolean => TYPE_DECLARATIONS[type] !== undefined || NAMESPACES.has(type) || MEMBER_DECLARATIONS.has(type);

/** A sealed or static type, a struct or a record struct has no derived type: `protected` there is not reachable. */
export function hasNoDerived(decl: Node, mods: readonly string[]): boolean {
  if (mods.includes("sealed") || mods.includes("static") || decl.type === "struct_declaration" || decl.type === "enum_declaration") return true;
  return decl.type === "record_declaration" && decl.children.some((child) => child.type === "struct");
}

/** Members of an interface or an enum are public when they write no accessibility. */
const memberFallback = (typeName: string): number => (typeName === "interface_declaration" || typeName === "enum_declaration" ? ACCESS.public : ACCESS.private);

/** The frame of a declaration node, from its parent's. */
function declarationFrame(node: Node, parent: Frame): Frame {
  if (NAMESPACES.has(node.type)) return { type: node.type, region: "header", surface: true, base: ACCESS.public, fallback: ACCESS.internal, noDerived: false };
  const mods = modifiersOf(node);
  const own = maskOfModifiers(mods, parent.fallback);
  const mask = (parent.noDerived ? withoutDerived(own) : own) & parent.base;
  const explicitImplementation = node.children.some((child) => child.type === "explicit_interface_specifier");
  const surface = isOnSurface(mask) && !explicitImplementation;
  if (TYPE_DECLARATIONS[node.type] === undefined) return { type: node.type, region: "header", surface, base: 0, fallback: 0, noDerived: false };
  return { type: node.type, region: "header", surface, base: mask, noDerived: hasNoDerived(node, mods), fallback: memberFallback(node.type) };
}

function frameOf(node: Node, field: string | null, parent: Frame): Frame {
  const { type } = node;
  if (isDeclaration(type)) return declarationFrame(node, parent);
  // Top-level statements may have swallowed the declarations that follow them (`{` never closed): every error in one counts.
  if (parent.region === "swallow") return { ...parent, type };
  if (type === "global_statement") return { ...parent, type, region: "swallow" };
  if (type === "declaration_list" || type === "enum_member_declaration_list") return { ...parent, type, region: "list" };
  // `#if` wrappers sit between a list and its declarations: they keep the list's view.
  if (type.startsWith("preproc_")) return { ...parent, type };
  // An initializer or expression body the parser could not read: `= ;` or `=> x y z;` after a declarator.
  if (parent.type === "enum_member_declaration" && (field === "value" || (type === "ERROR" && node.previousSibling?.type === "="))) return { ...parent, type, region: "code", enumValue: true };
  const code = CODE_TYPES.has(type) || (type === "ERROR" && INITIALIZER_TOKENS.has(node.child(0)?.type ?? "")) || field === "body" || (parent.type === "variable_declarator" && field !== "name");
  if (code) return { ...parent, type, region: "code" };
  return { ...parent, type, region: parent.region === "list" || parent.region === "unit" ? "code" : parent.region };
}

/** An ERROR or MISSING node that hides or breaks a declaration of the surface, or null when it sits in code or a non-public header. */
function refusalAt(node: Node, parent: Frame, own: Frame): ErrorScan["refusal"] | null {
  const line = node.startPosition.row + 1;
  if (parent.region === "unit" || parent.region === "list" || parent.region === "swallow") return { line, where: "type or namespace level" };
  if (node.type === "ERROR" && node.namedChildren.some((child) => isDeclaration(child.type))) return { line, where: "type or namespace level" };
  if (node.isMissing && isDeclaration(node.type)) return { line, where: "type or namespace level" };
  if (own.enumValue && node.type === "ERROR" && node.children.some((child) => child.type === ",")) return { line, where: "public declaration header" };
  return own.region === "header" && parent.surface ? { line, where: "public declaration header" } : null;
}

interface Verdict {
  frame: Frame;
  descend: boolean;
  refusal?: NonNullable<ErrorScan["refusal"]>;
}

/** What one node of the walk means: nothing (no error under it), an error to count or refuse on, or a node to go down. */
function inspect(node: Node, field: string | null, parent: Frame, isRoot: boolean, noted: ErrorScan["noted"]): Verdict {
  if (!node.hasError && !node.isMissing) return { frame: parent, descend: false };
  const frame = isRoot ? parent : frameOf(node, field, parent);
  if (node.type !== "ERROR" && !node.isMissing) return { frame, descend: true };
  const refusal = errorAt(node, parent, frame, noted);
  return refusal ? { frame, descend: false, refusal } : { frame, descend: false };
}

/** Refuses on an error that breaks the surface, else counts it in `noted`. */
function errorAt(node: Node, parent: Frame, own: Frame, noted: ErrorScan["noted"]): ErrorScan["refusal"] | null {
  const refusal = refusalAt(node, parent, own);
  if (refusal) return refusal;
  noted.count++;
  noted.firstLine ||= node.startPosition.row + 1;
  return null;
}

/**
 * Walks only the subtrees that hold an error (iterative cursor, no recursion, no `.parent`) and decides, at the first
 * ERROR or MISSING node that matters, whether the file is refused (5.2 a, b, c) or its errors are only counted.
 */
export function scanErrors(root: Node): ErrorScan {
  const noted = { count: 0, firstLine: 0 };
  const cursor = root.walk();
  const stack: Frame[] = [];
  const unit: Frame = { type: root.type, region: "unit", surface: true, base: ACCESS.public, fallback: ACCESS.internal, noDerived: false };
  try {
    for (;;) {
      const { frame, descend, refusal } = inspect(cursor.currentNode, cursor.currentFieldName, stack.at(-1) ?? unit, stack.length === 0, noted);
      if (refusal) return { refusal, noted };
      if (descend && cursor.gotoFirstChild()) {
        stack.push(frame);
        continue;
      }
      // A node with an error but no child the cursor reaches holds a hidden MISSING token (`n +;` gives
      // `identifier (MISSING _identifier_token)`): it is the error itself, or the file would read as clean.
      if (descend) {
        const leaf = errorAt(cursor.currentNode, stack.at(-1) ?? unit, frame, noted);
        if (leaf) return { refusal: leaf, noted };
      }
      if (!nextSibling(cursor, stack)) return { noted };
    }
  } finally {
    cursor.delete();
  }
}

/** Moves to the next node after the current subtree, climbing as needed; false once the walk is back at the root. */
function nextSibling(cursor: TreeCursor, stack: Frame[]): boolean {
  for (;;) {
    if (cursor.gotoNextSibling()) return true;
    if (!cursor.gotoParent()) return false;
    stack.pop();
  }
}
