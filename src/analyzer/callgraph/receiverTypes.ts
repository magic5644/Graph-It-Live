/**
 * Same-file type of a call receiver and type owning a method, read from the tree-sitter AST of every
 * call graph grammar, so a call reaches the method of its receiver's type, not the first homonym (#505).
 *
 * NO vscode imports — this module is VS Code-agnostic.
 */

import type { Node as TreeNode } from "web-tree-sitter";
import { nearestScope, type ScopeKind } from "./scopeIndex";

/** Declarations whose name owns the methods they hold and that `this`/`self`/`Self` stand for, per grammar. */
export const TYPE_SCOPES = new Set([
  "class_declaration", "abstract_class_declaration", "class", "class_definition", "interface_declaration",
  "struct_declaration", "record_declaration", "record_struct_declaration", "enum_declaration", "impl_item", "trait_item",
]);

/** Function bodies: a function declared inside one is local to it, owned by no type. */
const FUNCTION_SCOPES = new Set([
  "function_declaration", "generator_function_declaration", "function_expression", "arrow_function",
  "method_definition", "function_definition", "lambda", "method_declaration", "constructor_declaration",
  "local_function_statement", "function_item", "closure_expression", "func_literal",
]);

const TYPE_KIND: ScopeKind = { types: TYPE_SCOPES };
const FUNCTION_KIND: ScopeKind = { types: FUNCTION_SCOPES };
/** Where a type or a function ends the search for the owner of a method: the first of them found. */
const OWNER_KIND: ScopeKind = { types: new Set([...TYPE_SCOPES, ...FUNCTION_SCOPES]) };

/** Nodes that give a variable or parameter its type, through a type, an initial value or both. */
const VARIABLE_DECLARATIONS = [
  "variable_declarator", "required_parameter", "optional_parameter", // TS/JS (variable_declarator also Java, C#)
  "formal_parameter", "parameter", // Java, C#, Rust
  "assignment", "typed_parameter", "typed_default_parameter", // Python
  "short_var_declaration", "var_spec", "parameter_declaration", // Go
  "let_declaration", // Rust
  "arrow_function", "catch_clause", "for_in_statement", // TS/JS bindings without a value
  "lambda_expression", // Java, C#
  "for_statement", "for_in_clause", "parameters", "lambda_parameters", "default_parameter", // Python
  "enhanced_for_statement", "catch_formal_parameter", "inferred_parameters", // Java
  "foreach_statement", "catch_declaration", // C#
  "range_clause", // Go
  "for_expression", "closure_parameters", // Rust
  "assignment_expression", "assignment_statement", // a rebinding (`b = other`): TS/JS, Java, C#, Rust; Go
];

/** Bindings whose value is not the variable's own (`for (b of items)`, `catch (e)`): only a declared type types them. */
const NO_VALUE = new Set([
  "for_in_statement", "catch_clause", "for_statement", "for_in_clause", "enhanced_for_statement", "catch_formal_parameter",
  "foreach_statement", "catch_declaration", "range_clause", "for_expression",
]);

/** Single-parameter lambdas (`b => ...`, `b -> ...`): their parameter has no type. */
const UNTYPED_BINDINGS = new Set(["arrow_function", "lambda_expression"]);

/** Untyped parameter lists: every identifier they hold is bound, with no type. */
const UNTYPED_PARAMETERS = new Set(["parameters", "lambda_parameters", "inferred_parameters", "closure_parameters"]);

/** Where `this` stops naming the enclosing class: a TS/JS `function` (an arrow keeps it); see also object methods. */
const THIS_BOUNDARIES = new Set(["function_expression", "function_declaration", "generator_function_declaration"]);

/** A type, or what `this` stops at: a method of an object literal binds `this` to the object; a property value does not. */
const THIS_KIND: ScopeKind = {
  types: new Set([...TYPE_SCOPES, ...THIS_BOUNDARIES, "method_definition"]),
  keep: node => node.type !== "method_definition" || node.parent?.type === "object",
};

/** Nodes holding a type or a value whose type is the one inside: `: B`, `*B`, `&B`, `B<T>`, `B?`, `(new B())`, `= new B()`. */
const WRAPPERS = new Set([
  "type_annotation", "type", "pointer_type", "reference_type", "generic_type", "generic_name", "nullable_type",
  "parenthesized_expression", "equals_value_clause",
]);

/** Field holding the type name of a constructing expression: `new B()`, `B()` (Python), `B{}` (Go, Rust), `&B{}`. */
const CONSTRUCTED_TYPE_FIELD: Record<string, string> = {
  new_expression: "constructor",
  object_creation_expression: "type",
  call: "function",
  composite_literal: "type",
  struct_expression: "name",
  unary_expression: "operand",
  reference_expression: "value",
};

/**
 * Name of the type a type node or a constructing expression denotes; null for anything else (a call of a
 * function, a member, a qualified `ns.B`), whose type is not read without type inference.
 */
export function typeNameOf(node: TreeNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === "identifier" || node.type === "type_identifier") return node.text;
  if (WRAPPERS.has(node.type)) {
    return typeNameOf(node.childForFieldName("type") ?? node.childForFieldName("name") ?? node.firstNamedChild);
  }
  const field = CONSTRUCTED_TYPE_FIELD[node.type];
  return field ? typeNameOf(node.childForFieldName(field)) : null;
}

/** Name of a type declaration: `B` of `class B`, of `impl B` and of `impl Tr for B`. */
function scopeName(scope: TreeNode): string | null {
  return scope.type === "impl_item" ? typeNameOf(scope.childForFieldName("type")) : scope.childForFieldName("name")?.text ?? null;
}

/** Type that `this`/`self`/`Self` names at `node`: its nearest enclosing type declaration. */
export function enclosingType(node: TreeNode): string | null {
  const scope = nearestScope(node, THIS_KIND);
  return scope && TYPE_SCOPES.has(scope.type) ? scopeName(scope) : null;
}

/** The nearest type declaration around `node`, or null. */
export function enclosingTypeNode(node: TreeNode): TreeNode | null {
  return nearestScope(node, TYPE_KIND);
}

/** Type a definition (its name node) is a method of: its class, impl or Go receiver; null for a function. */
export function methodOwner(name: TreeNode): string | null {
  const declaration = name.parent;
  const receiver = declaration?.childForFieldName("receiver"); // Go: func (b *B) m()
  if (receiver) return typeNameOf(receiver.namedChildren[0]?.childForFieldName("type"));
  const scope = declaration ? nearestScope(declaration, OWNER_KIND) : null;
  return scope && TYPE_SCOPES.has(scope.type) ? scopeName(scope) : null;
}

/** Items of a Go `a, b := x, y` list; the node itself elsewhere. */
function itemsOf(node: TreeNode | null | undefined): TreeNode[] {
  if (!node) return [];
  return node.type === "expression_list" ? node.namedChildren.filter(item => item !== null) : [node];
}

/**
 * Names a declaration binds, each with the type it gives: its declared type, else (`var`, none) the type its value
 * constructs; null when untyped. Nothing when it binds none of the `wanted` names.
 */
function declaredBindings(declaration: TreeNode, wanted?: ReadonlySet<string>): Array<[string, string | null]> {
  if (UNTYPED_PARAMETERS.has(declaration.type)) {
    return declaration.namedChildren.filter(child => child?.type === "identifier").map(child => [child.text, null]);
  }
  const names = ["name", "pattern", "left"].flatMap(field => declaration.childrenForFieldName(field)).flatMap(itemsOf);
  // C# variable_declarator and Python typed_parameter name no field: their first child is the identifier.
  const first = declaration.firstNamedChild;
  if (names.length === 0 && (first?.type === "identifier" || first?.type === "implicit_parameter")) names.push(first);
  if (names.length === 0) return [];
  const texts = names.map(node => node.text.replace(/^mut\s+/, ""));
  if (wanted && !texts.some(name => wanted.has(name))) return [];
  if (UNTYPED_BINDINGS.has(declaration.type)) return texts.map(name => [name, null]);
  // Java and C# declare the type once for every declarator: `B a = x, b = y;`.
  const declared = typeNameOf(declaration.childForFieldName("type") ?? declaration.parent?.childForFieldName("type"));
  if (declared && declared !== "var") return texts.map(name => [name, declared]);
  if (NO_VALUE.has(declaration.type)) return texts.map(name => [name, null]);
  const values = itemsOf(declaration.childForFieldName("value") ?? declaration.childForFieldName("right")
    ?? declaration.namedChildren.find(child => child?.type === "equals_value_clause")
    // C#: the initial value of a declarator follows its name with no field.
    ?? (declaration.type === "variable_declarator" ? declaration.namedChildren[1] : undefined));
  return texts.map((name, index) => [name, typeNameOf(values.length === names.length ? values[index] : values[0])]);
}

/**
 * One file's declarations, read once: each name with the start of every declaration binding it and the type it
 * gives. `wanted`: the only names looked up, when known, so the types of the others are never read.
 */
export interface ScopeTypes {
  byName?: Map<string, Array<[number, string | null]>>;
  wanted?: ReadonlySet<string>;
  /** Answers already found, keyed by name and scope (`name\0<scope id>`, `name\0*` for "one type everywhere"). */
  resolved?: Map<string, string | null | undefined>;
}

/** Types of the bindings that start in [start, end); `bindings` are in document order. Stops at two types. */
function typesIn(bindings: Array<[number, string | null]>, start: number, end: number): Set<string | null> {
  let low = 0;
  let high = bindings.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (bindings[middle][0] < start) low = middle + 1;
    else high = middle;
  }
  const types = new Set<string | null>();
  for (let index = low; index < bindings.length && bindings[index][0] < end && types.size < 2; index++) types.add(bindings[index][1]);
  return types;
}

function bindingsOf(root: TreeNode, wanted?: ReadonlySet<string>): Map<string, Array<[number, string | null]>> {
  const byName = new Map<string, Array<[number, string | null]>>();
  for (const declaration of root.descendantsOfType(VARIABLE_DECLARATIONS)) {
    if (!declaration) continue;
    for (const [name, type] of declaredBindings(declaration, wanted)) {
      const found = byName.get(name) ?? [];
      found.push([declaration.startIndex, type]);
      byName.set(name, found);
    }
  }
  return byName;
}

/**
 * Type of the variable `receiver` names, from the declarations of its enclosing functions, innermost
 * first, then of the file; the name itself when nothing declares it (a type: `B.m()`, a Rust unit struct).
 * A binding with no readable type (untyped parameter, loop or catch variable) leaves it unresolved.
 * `scopes` caches the declarations of one file.
 * A rebinding (`b = other`) counts as a declaration, so a variable given two types is unresolved.
 * shortcut: a scope's nested functions and blocks count as the scope, so one name declared with two types
 * in them is unresolved; fields (`this.b.m()`) are not typed, nor a variable holding a returned value
 * (`const b = make()`); upgrade with field and variable propagation. A call's own value: returnedTypes (#623).
 */
export function variableType(receiver: TreeNode, scopes: ScopeTypes): string | null {
  scopes.byName ??= bindingsOf(receiver.tree.rootNode, scopes.wanted);
  const name = receiver.text;
  const bindings = scopes.byName.get(name);
  if (!bindings) return name; // a global or a type: no scope walk
  // Every answer is kept per name and scope, so many receivers of one name cost one walk, not one per receiver.
  const resolved = (scopes.resolved ??= new Map());
  // One type everywhere in the file: every scope gives it, no walk.
  const uniformKey = `${name}\0*`;
  if (!resolved.has(uniformKey)) resolved.set(uniformKey, bindings.every(([, type]) => type === bindings[0][1]) ? bindings[0][1] : undefined);
  const uniform = resolved.get(uniformKey);
  return uniform === undefined ? scopeWalkType(receiver, name, bindings, resolved) : uniform;
}

/** Type a name gets in the enclosing functions of `receiver`, innermost first, then the file; each scope's answer is kept. */
function scopeWalkType(receiver: TreeNode, name: string, bindings: Array<[number, string | null]>, resolved: Map<string, string | null | undefined>): string | null {
  const walked: string[] = [];
  let fn = nearestScope(receiver, FUNCTION_KIND);
  let type: string | null;
  for (;;) {
    const key = `${name}\0${fn ? fn.id : "file"}`;
    const known = resolved.get(key);
    if (known !== undefined) {
      type = known;
      break;
    }
    walked.push(key);
    const { startIndex, endIndex } = fn ?? receiver.tree.rootNode;
    const types = typesIn(bindings, startIndex, endIndex);
    if (types.size > 0) {
      type = types.size === 1 ? [...types][0] : null;
      break;
    }
    if (!fn) {
      type = name;
      break;
    }
    fn = nearestScope(fn, FUNCTION_KIND);
  }
  for (const key of walked) resolved.set(key, type);
  return type;
}

/**
 * Type of the object of a member call: a variable's type, a type itself (`B.m()`), a construction (`new B()`);
 * null when unproven. `this`/`self` are no variable: the caller reads their enclosing type.
 */
export function objectType(object: TreeNode, scopes: ScopeTypes): string | null {
  return object.type === "identifier" ? variableType(object, scopes) : typeNameOf(object);
}
