import type { Node } from "web-tree-sitter";
import type { NameUses, SymbolInfo } from "../types";
import { collectNames, isLastNamed, type NameRole, type NameRules } from "./nameUses";

export const TYPE_DECLARATIONS: Readonly<Record<string, [kind: string, category: SymbolInfo["category"]]>> = {
  class_declaration: ["Class", "class"],
  struct_declaration: ["Struct", "class"],
  interface_declaration: ["Interface", "interface"],
  enum_declaration: ["Enum", "class"],
  record_declaration: ["Record", "class"],
  record_struct_declaration: ["Record", "class"],
  delegate_declaration: ["Delegate", "type"],
};

export const NAMESPACES = new Set(["namespace_declaration", "file_scoped_namespace_declaration"]);

/** Declarations whose `name` field names what they declare: never a use of that name. */
const DECLARATIONS = new Set([
  ...Object.keys(TYPE_DECLARATIONS), ...NAMESPACES, "method_declaration", "constructor_declaration", "destructor_declaration",
  "property_declaration", "event_declaration", "enum_member_declaration", "parameter", "local_function_statement", "type_parameter",
  "catch_declaration", "for_each_statement", "declaration_pattern", "declaration_expression",
]);

type Role = (parent: Node, field: string | null, index: number) => NameRole;

const MEMBER_ACCESS = new Set(["member_access_expression", "member_binding_expression"]);
const LAST_IS_MEMBER: Role = (parent, _field, index) => (isLastNamed(parent, index) ? "both" : "bare");
const FIRST_IS_DECLARED: Role = (_parent, _field, index) => (index === 0 ? "skip" : "bare");
const ALWAYS_MEMBER: Role = () => "member";

/** Roles that depend on the parent; any other parent writes a bare name. */
const ROLES: Readonly<Record<string, Role>> = {
  // `x.M()`, `this.P`, `x?.M()`: the member; the receiver is bare, or a property too in `{ A.B: 1 }`.
  member_access_expression: (parent, field) => memberAccessRole(parent, field),
  member_binding_expression: (parent, field) => memberAccessRole(parent, field),
  // `x.Get<T>()`: the name inside a generic name takes the role of the generic name.
  generic_name: (parent, _field, index) => (index === 0 && isAccessedMember(parent) ? "member" : "bare"),
  // A property pattern `{ Status: Open }` reads a member of the matched type.
  expression_colon: ALWAYS_MEMBER,
  // A qualified type or a `using` (`A.B.C`): the last part is a member and may also be a type written in full.
  qualified_name: LAST_IS_MEMBER,
  // A named attribute argument (`[Foo(Bar = 1)]`) sets a member; an alias or anonymous member only keeps it alive.
  name_equals: ALWAYS_MEMBER,
  // `new T { P = 1 }`, `x with { P = 1 }`: the left side sets a member of the created type.
  assignment_expression: (parent, field) => (field === "left" && parent.parent?.type === "initializer_expression" ? "member" : "bare"),
  simple_assignment_expression: (parent, _field, index) => (index === 0 && parent.parent?.type === "with_initializer_expression" ? "member" : "bare"),
  // `var x = ...`, a type parameter: declarations without a `name` field.
  variable_declarator: FIRST_IS_DECLARED,
  type_parameter: FIRST_IS_DECLARED,
  // `var (a, b) = t`, `is (int a, int b)`.
  tuple_pattern: () => "skip",
};

function memberAccessRole(parent: Node, field: string | null): NameRole {
  if (field === "name") return "member";
  return parent.parent?.type === "expression_colon" ? "both" : "bare";
}

/** `node` is the `name` of a member access: `x.Get<T>` for the generic name `Get<T>`. */
function isAccessedMember(node: Node): boolean {
  const access = node.parent;
  return access !== null && MEMBER_ACCESS.has(access.type) && access.childForFieldName("name")?.id === node.id;
}

const CSHARP_RULES: NameRules = {
  names: new Set(["identifier"]),
  role(parent, field, index) {
    const declares = field === "name" || (field === "left" && parent.type === "for_each_statement");
    if (declares && DECLARATIONS.has(parent.type)) return "skip";
    return ROLES[parent.type]?.(parent, field, index) ?? "bare";
  },
};

function modifierWords(declaration: Node): string[] {
  return declaration.namedChildren.filter((child) => child.type === "modifier").map((child) => child.text);
}

/** Attribute simple names, `Attribute` suffix dropped: `[Fact]`, `[Xunit.FactAttribute]` are both `Fact`. */
function attributeNames(declaration: Node): string[] {
  return declaration.namedChildren
    .filter((child) => child.type === "attribute_list")
    .flatMap((list) => list.namedChildren.filter((child) => child.type === "attribute"))
    .map((attribute) => (attribute.childForFieldName("name")?.text.split(".").at(-1) ?? "").replace(/Attribute$/, ""));
}

/** Attributes the compiler, debugger, analyzers or trimmer read: they register nothing a framework could call. */
const COMPILER_ATTRIBUTES = new Set([
  "Obsolete", "EditorBrowsable", "DebuggerStepThrough", "DebuggerHidden", "DebuggerDisplay", "DebuggerNonUserCode", "MethodImpl",
  "Pure", "CLSCompliant", "ExcludeFromCodeCoverage", "SuppressMessage", "UnconditionalSuppressMessage", "AttributeUsage", "Flags",
  "RequiresUnreferencedCode", "RequiresDynamicCode", "DynamicallyAccessedMembers", "NotNull", "MaybeNull", "AllowNull", "DisallowNull",
  "NotNullWhen", "MaybeNullWhen", "NotNullIfNotNull", "MemberNotNull", "MemberNotNullWhen", "DoesNotReturn", "DoesNotReturnIf",
  "CallerMemberName", "CallerFilePath", "CallerLineNumber", "SkipLocalsInit",
]);

function isFrameworkAttributed(declaration: Node): boolean {
  return attributeNames(declaration).some((name) => !COMPILER_ATTRIBUTES.has(name));
}

/** The simple names a `base_list` writes: `: Base, IThing<int>, A.B.C`. */
function supertypeNames(declaration: Node): string[] {
  const bases = declaration.childForFieldName("bases") ?? declaration.namedChildren.find((child) => child.type === "base_list");
  return (bases?.namedChildren ?? []).flatMap((base) => {
    const simple = base.type === "qualified_name" ? base.namedChildren.at(-1) : base;
    const name = simple?.type === "generic_name" ? simple.namedChildren[0] : simple;
    return name?.type === "identifier" ? [name.text] : [];
  });
}

interface Owner {
  id: string;
  /** Interface members are public without the keyword. */
  implicitPublic: boolean;
  decorated: boolean;
}

/**
 * The exports of a C# file (stories C1, C3–C5) and the names it writes: `public` types (nested ones in an exported type
 * too) and the `public` methods, properties, fields and events of an exported type, interface members public by
 * default. Constructors, operators, indexers and enum members are used through their type; an explicit interface
 * implementation has no access modifier and is no export. `override` marks `overrides`; a non-compiler attribute on the
 * member or its enclosing type marks `isDecorated`; `static Main` and its type, or top-level statements, are runtime
 * entry points.
 */
export function extractCSharpSymbols(root: Node, filePath: string): { symbols: SymbolInfo[]; nameUses: NameUses } {
  const symbols: SymbolInfo[] = [];
  const supertypes = new Set<string>();
  const globalSupertypes = new Set<string>();
  const add = (name: Node, declaration: Node, kind: string, category: SymbolInfo["category"], extra: Partial<SymbolInfo>) => {
    symbols.push({
      name: name.text, kind, category, isExported: true, id: extra.id ?? `${filePath}:${name.text}`,
      line: name.startPosition.row + 1, endLine: declaration.endPosition.row + 1, ...extra,
    });
  };
  const visitType = (declaration: Node, owner: Owner | undefined) => {
    const name = declaration.childForFieldName("name");
    const kind = TYPE_DECLARATIONS[declaration.type];
    const words = modifierWords(declaration);
    // A type nested in a non-exported type is reachable only through it: not an export either.
    if (!name || !kind || !(words.includes("public") || owner?.implicitPublic === true)) return;
    const id = owner ? `${owner.id}.${name.text}` : `${filePath}:${name.text}`;
    const decorated = isFrameworkAttributed(declaration) || owner?.decorated === true;
    add(name, declaration, kind[0], kind[1], { id, ...(owner ? { parentSymbolId: owner.id } : {}), ...(decorated ? { isDecorated: true } : {}) });
    const type = symbols.at(-1);
    const self: Owner = { id, implicitPublic: declaration.type === "interface_declaration", decorated };
    for (const member of declaration.childForFieldName("body")?.namedChildren ?? []) visitMember(member, self);
    // The runtime launches the type of a `Main`.
    if (type && symbols.some((symbol) => symbol.parentSymbolId === id && symbol.entryPoint === "convention:main")) type.entryPoint = "convention:main";
  };
  const visitMember = (member: Node, owner: Owner) => {
    if (TYPE_DECLARATIONS[member.type]) return visitType(member, owner);
    const names = memberNames(member);
    if (names.length === 0) return;
    const words = modifierWords(member);
    const hidden = ["private", "protected", "internal"].some((word) => words.includes(word));
    if (!(words.includes("public") || (owner.implicitPublic && !hidden))) return;
    const isMethod = member.type === "method_declaration";
    const decorated = isFrameworkAttributed(member) || owner.decorated;
    for (const name of names) {
      add(name, member, MEMBER_KINDS[member.type], isMethod ? "function" : "variable", {
        id: `${owner.id}.${name.text}`,
        parentSymbolId: owner.id,
        ...(decorated ? { isDecorated: true } : {}),
        ...(words.includes("override") ? { overrides: true } : {}),
        ...(isMethod && name.text === "Main" && words.includes("static") ? { entryPoint: "convention:main" } : {}),
      });
    }
  };
  const visitScope = (scope: Node) => {
    for (const node of scope.namedChildren) {
      if (TYPE_DECLARATIONS[node.type]) visitType(node, undefined);
      else if (NAMESPACES.has(node.type)) visitScope(node.childForFieldName("body") ?? node);
      else if (node.type === "using_directive") staticUsing(node, supertypes, globalSupertypes);
    }
  };
  visitScope(root);
  // Top-level statements are the program's entry: what the file declares runs with it.
  if (root.namedChildren.some((child) => child.type === "global_statement")) {
    for (const symbol of symbols) symbol.entryPoint ??= "convention:main";
  }
  const declarations = root.descendantsOfType(Object.keys(TYPE_DECLARATIONS));
  // Every type of the file reads its supertypes' members bare; a `partial` type reads its other parts' members bare.
  for (const supertype of declarations.flatMap(supertypeNames)) supertypes.add(supertype);
  const partials = declarations.filter((declaration) => modifierWords(declaration).includes("partial"));
  for (const name of partials.flatMap((declaration) => declaration.childForFieldName("name")?.text ?? [])) supertypes.add(name);
  const { bare, members } = collectNames(root, CSHARP_RULES);
  // `[Foo]` applies `FooAttribute`.
  for (const name of root.descendantsOfType("attribute").map((attribute) => attribute.childForFieldName("name")?.text.split(".").at(-1) ?? "")) {
    if (name && !name.endsWith("Attribute")) bare.add(`${name}Attribute`);
  }
  const types = declarations.flatMap((declaration) => declaration.childForFieldName("name")?.text ?? []);
  return {
    symbols,
    nameUses: {
      bare: [...bare], members: [...members], supertypes: [...supertypes], types: [...new Set(types)],
      ...(globalSupertypes.size > 0 ? { globalSupertypes: [...globalSupertypes] } : {}),
    },
  };
}

/** `using static A.U;`: the file reads U's members bare, as a subtype would; `global using static`, every file. */
function staticUsing(node: Node, supertypes: Set<string>, globalSupertypes: Set<string>): void {
  if (!/^(?:global\s+)?using\s+static\b/.test(node.text)) return;
  const target = node.namedChildren.at(-1);
  const last = target?.type === "qualified_name" ? target.namedChildren.at(-1) : target;
  if (last?.type === "identifier") (node.text.startsWith("global") ? globalSupertypes : supertypes).add(last.text);
}

const MEMBER_KINDS: Readonly<Record<string, string>> = {
  method_declaration: "Method",
  property_declaration: "Property",
  event_declaration: "Event",
  field_declaration: "Field",
  event_field_declaration: "Event",
};

/** The names a member declares: one for a method, property or event, each declarator of a field. */
function memberNames(member: Node): Node[] {
  if (!MEMBER_KINDS[member.type]) return [];
  // `void IFoo.Bar()`: callable only through the interface.
  if (member.namedChildren.some((child) => child.type === "explicit_interface_specifier")) return [];
  const name = member.childForFieldName("name");
  if (name) return [name];
  const declaration = member.namedChildren.find((child) => child.type === "variable_declaration");
  return (declaration?.namedChildren ?? []).filter((child) => child.type === "variable_declarator").flatMap((declarator) => declarator.namedChildren[0] ?? []);
}
