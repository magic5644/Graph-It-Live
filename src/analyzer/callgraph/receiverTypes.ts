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
  "foreach_statement", "catch_declaration", "property_declaration", // C#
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
  /** Java, C#: an assignment never changes the type of a name declared in a scope around it. */
  fixedTypes?: boolean;
  /** Answers already found, keyed by name and scope (`name\0<scope id>`, `name\0*` for "one type everywhere"). */
  resolved?: Map<string, string | null | undefined>;
  /** Fields of each type already read, by scope node id. */
  fields?: Map<number, FieldTypes>;
  /** Rust: fields of the file's structs, by struct name (an `impl` block holds none). */
  structs?: Map<string, FieldTypes>;
}

/** Types a type's fields are written with, by field name; null when unread. */
type FieldTypes = Map<string, Set<string | null>>;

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

function bindingsOf(root: TreeNode, { wanted, fixedTypes }: ScopeTypes): Map<string, Array<[number, string | null]>> {
  const byName = new Map<string, Array<[number, string | null]>>();
  const nodes = root.descendantsOfType(VARIABLE_DECLARATIONS).filter(node => node !== null);
  const assignments = fixedTypes ? nodes.filter(node => node.type === "assignment_expression") : [];
  const bound = assignments.flatMap(node => declaredBindings(node, wanted).map(([name, type]) => ({ node, name, type })));
  // Scopes declaring each assigned name: the assignments they enclose say nothing of its type.
  const declaring = new Map(bound.map(({ name }) => [name, new Set<number | undefined>()]));
  for (const node of nodes) {
    if (fixedTypes && node.type === "assignment_expression") continue;
    for (const [name, type] of declaredBindings(node, wanted)) {
      addBinding(byName, name, [node.startIndex, type]);
      declaring.get(name)?.add(nearestScope(node, OWNER_KIND)?.id);
    }
  }
  // The others (an inherited field) are bindings, as in every language.
  const kept = bound.filter(({ node, name }) => !isEnclosedBy(node, declaring.get(name)));
  for (const { node, name, type } of kept) addBinding(byName, name, [node.startIndex, type]);
  for (const name of new Set(kept.map(binding => binding.name))) byName.get(name)?.sort(([a], [b]) => a - b);
  return byName;
}

function addBinding(byName: Map<string, Array<[number, string | null]>>, name: string, binding: [number, string | null]): void {
  const found = byName.get(name);
  if (found) found.push(binding);
  else byName.set(name, [binding]);
}

/** Whether one of `scopes` (ids; undefined is the file) encloses `node`. */
function isEnclosedBy(node: TreeNode, scopes: ReadonlySet<number | undefined> | undefined): boolean {
  if (!scopes?.size) return false;
  let scope = nearestScope(node, OWNER_KIND);
  while (scope && !scopes.has(scope.id)) scope = nearestScope(scope, OWNER_KIND);
  return scopes.has(scope?.id);
}

/**
 * Type of the variable `receiver` names, from the declarations of its enclosing functions, innermost
 * first, then of the file; the name itself when nothing declares it (a type: `B.m()`, a Rust unit struct).
 * A binding with no readable type (untyped parameter, loop or catch variable) leaves it unresolved.
 * `scopes` caches the declarations of one file.
 * A rebinding (`b = other`) counts as a declaration, so a variable given two types is unresolved (not in Java, C#: `fixedTypes`).
 * shortcut: a scope's nested functions and blocks count as the scope, so one name declared with two types
 * in them is unresolved; a variable holding a returned value (`const b = make()`) is not typed; upgrade with
 * variable propagation. A field (`this.b.m()`): fieldType (#988). A call's own value: returnedTypes (#623).
 */
export function variableType(receiver: TreeNode, scopes: ScopeTypes): string | null {
  scopes.byName ??= bindingsOf(receiver.tree.rootNode, scopes);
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

/** Member accesses on `this`/`self`: the fields holding their object and their member name, per grammar. */
const FIELD_ACCESS: Record<string, [object: string, name: string]> = {
  member_expression: ["object", "property"], // TS/JS
  attribute: ["object", "attribute"], // Python
  field_expression: ["value", "field"], // Rust
  member_access_expression: ["expression", "name"], // C#
};

/** Modifiers that make a TS constructor parameter a field. */
const PARAMETER_PROPERTY = new Set(["accessibility_modifier", "override_modifier", "readonly"]);

/** Name of the field `object` reads on `this`/`self` (`s` of `this.s`), or null. */
function ownFieldName(object: TreeNode): string | null {
  const access = FIELD_ACCESS[object.type];
  const target = access && object.childForFieldName(access[0]);
  if (!target) return null;
  const self = target.type === "this" || target.type === "self" || (object.type === "attribute" && target.text === "self");
  return self ? object.childForFieldName(access[1])?.text ?? null : null;
}

/** Nodes of a type's body that declare a field: `[name node, type node]`. */
function declaredFields(scope: TreeNode): Array<[TreeNode | null, TreeNode | null]> {
  return (scope.childForFieldName("body")?.namedChildren ?? []).flatMap((member): Array<[TreeNode | null, TreeNode | null]> => {
    switch (member.type) {
      case "public_field_definition": // TS
      case "field_declaration": { // Rust, C#
        const declaration = member.namedChildren.find(child => child.type === "variable_declaration");
        if (!declaration) return [[member.childForFieldName("name"), member.childForFieldName("type")]];
        return declaration.namedChildren.filter(child => child.type === "variable_declarator")
          .map(child => [child.childForFieldName("name") ?? child.firstNamedChild, declaration.childForFieldName("type")]);
      }
      case "property_declaration": return [[member.childForFieldName("name"), member.childForFieldName("type")]]; // C#
      case "method_definition": // TS: constructor(private readonly s: S)
        if (member.childForFieldName("name")?.text !== "constructor") return [];
        return (member.childForFieldName("parameters")?.namedChildren ?? [])
          .filter(parameter => parameter.children.some(child => PARAMETER_PROPERTY.has(child.type)))
          .map(parameter => [parameter.childForFieldName("pattern"), parameter.childForFieldName("type")]);
      default: return [];
    }
  });
}

/**
 * Fields of a Python class: annotated (`s: S`, `self.s: S = x`), else assigned from a variable of known type
 * (`self.s = s`). `self.s = None` says nothing of the type; any other value leaves the field untyped.
 */
function pythonFields(scope: TreeNode, scopes: ScopeTypes): FieldTypes {
  const annotated: FieldTypes = new Map();
  const assigned: FieldTypes = new Map();
  for (const assignment of scope.descendantsOfType("assignment")) {
    const left = assignment.childForFieldName("left");
    if (!left || nearestScope(assignment, THIS_KIND)?.id !== scope.id) continue;
    const type = assignment.childForFieldName("type");
    const inClassBody = left.type === "identifier" && nearestScope(assignment, OWNER_KIND)?.id === scope.id;
    if (type) {
      const name = inClassBody ? left.text : ownFieldName(left);
      if (name !== null) addType(annotated, name, typeNameOf(type));
    } else if (assignment.childForFieldName("right")?.type !== "none") {
      addAssigned(assigned, assignment, left, scopes);
    }
  }
  return new Map([...assigned, ...annotated]);
}

/** Fields an assignment without annotation sets: typed by a variable (`self.s = s`), untyped otherwise (`self.a, self.b = x`). */
function addAssigned(fields: FieldTypes, assignment: TreeNode, left: TreeNode, scopes: ScopeTypes): void {
  const right = assignment.childForFieldName("right");
  for (const target of left.type === "attribute" ? [left] : left.namedChildren) {
    const name = ownFieldName(target);
    if (name !== null) addType(fields, name, target === left && right?.type === "identifier" ? variableType(right, scopes) : null);
  }
}

function addType(fields: FieldTypes, name: string, type: string | null): void {
  fields.set(name, (fields.get(name) ?? new Set()).add(type));
}

/** Rust `Box<S>`, `Vec<S>`: a call may go through the wrapper to `S`, so neither is proven; `S<'a>` is `S`. */
function isRustWrapper(type: TreeNode | null): boolean {
  return type?.descendantsOfType("type_arguments").some(list => list.namedChildren.some(argument => argument.type !== "lifetime")) ?? false;
}

/** Fields the body of `scope` declares; one typed by a type parameter (`class Box<T> { s: T }`) has no known type. */
function writtenFields(scope: TreeNode, fields: FieldTypes = new Map()): FieldTypes {
  const generics = new Set(scope.namedChildren.filter(child => child.type === "type_parameters" || child.type === "type_parameter_list")
    .flatMap(list => list.namedChildren).map(parameter => parameter.firstNamedChild?.text ?? parameter.text));
  for (const [name, typeNode] of declaredFields(scope)) {
    const type = scope.type === "struct_item" && isRustWrapper(typeNode) ? null : typeNameOf(typeNode);
    if (name) addType(fields, name.text, type !== null && generics.has(type) ? null : type);
  }
  return fields;
}

function structFields(root: TreeNode): Map<string, FieldTypes> {
  const structs = new Map<string, FieldTypes>();
  for (const struct of root.descendantsOfType("struct_item")) {
    const name = scopeName(struct) ?? "";
    structs.set(name, writtenFields(struct, structs.get(name)));
  }
  return structs;
}

/** Fields of the type around a call: a Rust `impl` reads those of its struct. */
function fieldsOf(scope: TreeNode, scopes: ScopeTypes): FieldTypes {
  if (scope.type === "class_definition") return pythonFields(scope, scopes);
  if (scope.type !== "impl_item") return writtenFields(scope);
  scopes.structs ??= structFields(scope.tree.rootNode);
  return scopes.structs.get(scopeName(scope) ?? "") ?? new Map();
}

/**
 * Type written for the field `object` reads on its enclosing type: `this.s`, `self.s` (#988). Null when `object` is
 * no such field, or when its type is not written, is inherited, or is given twice.
 * shortcut: a type only inferred (`this.s = new S()`), wrapped (Rust `Box<S>`, Python `Optional[S]`), nullable (`S | null`),
 * quoted (Python `"S"`) or qualified (`ns.S`), and a chain (`this.a.b.m()`) are not read; upgrade with type inference.
 */
export function fieldType(object: TreeNode, scopes: ScopeTypes): string | null {
  const name = ownFieldName(object);
  const scope = name === null ? null : nearestScope(object, THIS_KIND);
  if (name === null || !scope || !TYPE_SCOPES.has(scope.type)) return null;
  const read = (scopes.fields ??= new Map());
  let fields = read.get(scope.id);
  if (!fields) {
    fields = fieldsOf(scope, scopes);
    read.set(scope.id, fields);
  }
  const types = fields.get(name);
  return types?.size === 1 ? [...types][0] : null;
}

/**
 * Type of the object of a member call: a variable's type, a field's (`this.s`), a type itself (`B.m()`), a
 * construction (`new B()`); null when unproven. `this`/`self` are no variable: the caller reads their enclosing type.
 */
export function objectType(object: TreeNode, scopes: ScopeTypes): string | null {
  if (object.type === "identifier") return variableType(object, scopes);
  return fieldType(object, scopes) ?? typeNameOf(object);
}
