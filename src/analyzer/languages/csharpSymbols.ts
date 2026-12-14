import type { Node } from "web-tree-sitter";
import type { NameUses, SymbolInfo } from "../types";
import { NAMESPACES, TYPE_DECLARATIONS } from "./csharpDeclarations";
import {
  MAX_CSHARP_ID_CHARS, MAX_CSHARP_NAME_CHARS, MAX_CSHARP_OUTPUT_BYTES, MAX_CSHARP_SYMBOLS_PER_FILE, limitError,
} from "./csharpLimits";
import { MAX_NESTING, assertNesting, attributeNameOf, declaringNodes, namespaceName, nameParts } from "./csharpSyntax";
import { collectNames, isLastNamed, type NameRole, type NameRules } from "./nameUses";

export { NAMESPACES, TYPE_DECLARATIONS };

/** Declarations whose `name` field names what they declare: never a use of that name. */
const DECLARATIONS = new Set([
  ...Object.keys(TYPE_DECLARATIONS), ...NAMESPACES, "method_declaration", "constructor_declaration", "destructor_declaration",
  "property_declaration", "event_declaration", "enum_member_declaration", "parameter", "local_function_statement", "type_parameter",
  "catch_declaration", "foreach_statement", "declaration_pattern", "declaration_expression",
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
  subpattern: (parent, _field, index) => (index === 0 && parent.parent?.type === "property_pattern_clause" ? "member" : "bare"),
  // A qualified type or a `using` (`A.B.C`): the last part is a member and may also be a type written in full.
  qualified_name: LAST_IS_MEMBER,
  // A named attribute argument (`[Foo(Bar = 1)]`) sets a member; an alias or anonymous member only keeps it alive.
  name_equals: ALWAYS_MEMBER,
  // `new T { P = 1 }`, `x with { P = 1 }`: the left side sets a member of the created type.
  assignment_expression: (parent, field) => (field === "left" && parent.parent?.type === "initializer_expression" ? "member" : "bare"),
  with_initializer: (_parent, _field, index) => (index === 0 ? "member" : "bare"),
  // `var x = ...`, a type parameter: declarations without a `name` field.
  variable_declarator: FIRST_IS_DECLARED,
  type_parameter: FIRST_IS_DECLARED,
  // `var (a, b) = t`, `is (int a, int b)`.
  tuple_pattern: () => "skip",
};

function memberAccessRole(parent: Node, field: string | null): NameRole {
  if (field === "name") return "member";
  return parent.parent?.type === "subpattern" && parent.parent.parent?.type === "property_pattern_clause" ? "both" : "bare";
}

/** `node` is the `name` of a member access: `x.Get<T>` for the generic name `Get<T>`. */
function isAccessedMember(node: Node): boolean {
  const access = node.parent;
  return access !== null && MEMBER_ACCESS.has(access.type) && access.childForFieldName("name")?.id === node.id;
}

const CSHARP_RULES: NameRules = {
  names: new Set(["identifier"]),
  role(parent, field, index) {
    const declares = field === "name" || (field === "left" && parent.type === "foreach_statement");
    if (declares && DECLARATIONS.has(parent.type)) return "skip";
    return ROLES[parent.type]?.(parent, field, index) ?? "bare";
  },
};

function modifierWords(declaration: Node, children: readonly Node[] = declaration.namedChildren): string[] {
  return children.filter((child) => child.type === "modifier").map((child) => child.text);
}

/** Attributes written on a declaration, each as its name (suffix trimmed unless verbatim) and whether it was written `@`. */
function attributeNames(declaration: Node, children: readonly Node[] = declaration.namedChildren): Array<{ name: string; verbatim: boolean }> {
  return children
    .filter((child) => child.type === "attribute_list")
    .flatMap((list) => list.namedChildren.filter((child) => child.type === "attribute"))
    .map((attribute) => attributeNameOf(attribute));
}

/** Attributes the compiler, debugger, analyzers or trimmer read: they register nothing a framework could call. */
const COMPILER_ATTRIBUTES = new Set([
  "Obsolete", "EditorBrowsable", "DebuggerStepThrough", "DebuggerHidden", "DebuggerDisplay", "DebuggerNonUserCode", "MethodImpl",
  "Pure", "CLSCompliant", "ExcludeFromCodeCoverage", "SuppressMessage", "UnconditionalSuppressMessage", "AttributeUsage", "Flags",
  "RequiresUnreferencedCode", "RequiresDynamicCode", "DynamicallyAccessedMembers", "NotNull", "MaybeNull", "AllowNull", "DisallowNull",
  "NotNullWhen", "MaybeNullWhen", "NotNullIfNotNull", "MemberNotNull", "MemberNotNullWhen", "DoesNotReturn", "DoesNotReturnIf",
  "CallerMemberName", "CallerFilePath", "CallerLineNumber", "SkipLocalsInit",
]);

/**
 * The compiler attribute a written name stands for, else null: `[Obsolete]`, `[ObsoleteAttribute]`, `[@ObsoleteAttribute]`
 * (the type `ObsoleteAttribute`) are one; `[@Obsolete]` is a user type named `Obsolete`.
 */
export function compilerAttributeName(name: string, verbatim: boolean): string | null {
  let base: string | null = name;
  if (verbatim) base = name.endsWith("Attribute") ? name.slice(0, -"Attribute".length) : null;
  return base !== null && COMPILER_ATTRIBUTES.has(base) ? base : null;
}

function isFrameworkAttributed(declaration: Node, children: readonly Node[] = declaration.namedChildren): boolean {
  return attributeNames(declaration, children).some(({ name, verbatim }) => compilerAttributeName(name, verbatim) === null);
}

/** The simple names a `base_list` writes: `: Base, IThing<int>, A.B.C`. */
function supertypeNames(declaration: Node, children: readonly Node[] = declaration.namedChildren): string[] {
  const bases = children.find((child) => child.type === "base_list");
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
  /** Listed as an export: a member of a non-exported type never is. */
  exported: boolean;
  /** The namespace-qualified name the binder shows an edge to this type, when the type has one. */
  fullName: string | undefined;
}

const joinName = (scope: string | undefined, name: string): string => (scope ? `${scope}.${name}` : name);

export interface CSharpSymbolResult {
  symbols: SymbolInfo[];
  nameUses: NameUses;
  /** Non-exported symbols over a cap, not listed. */
  overflow?: number;
}

export interface CSharpExtractOptions {
  /** Workspace root: the limit errors name the file relative to it. */
  rootDir?: string;
  /** Test parameter: the budget of `MAX_CSHARP_OUTPUT_BYTES`. */
  outputBudget?: number;
}

const MEMBER_KINDS: Readonly<Record<string, string>> = {
  method_declaration: "Method",
  property_declaration: "Property",
  event_declaration: "Event",
  field_declaration: "Field",
  event_field_declaration: "Event",
  constructor_declaration: "Constructor",
};

const typeKindOf = (nodeType: string) => (Object.hasOwn(TYPE_DECLARATIONS, nodeType) ? TYPE_DECLARATIONS[nodeType] : undefined);
const memberKindOf = (nodeType: string) => (Object.hasOwn(MEMBER_KINDS, nodeType) ? MEMBER_KINDS[nodeType] : undefined);

/** A type written in an explicit interface specifier, rebuilt from its nodes (no source text, no whitespace). */
function typeFromNodes(node: Node): string {
  if (node.type === "comment") return "";
  return node.childCount === 0 ? node.text : node.children.map(typeFromNodes).join("");
}

/**
 * The exports of a C# file (stories C1, C3–C5), every other declaration, and the names it writes. Exported: `public` types
 * (nested ones in an exported type too) and the `public` methods, properties, fields and events of an exported type,
 * interface members public by default. Listed with `isExported: false` (#912): non-public types and members, constructors
 * and explicit interface implementations (`IFoo.Bar`). Not listed: enum members, indexers, operators, finalizers, local
 * functions, record primary-constructor parameters. `override` marks `overrides`; a non-compiler attribute on the member
 * or its enclosing type marks `isDecorated`; `static Main` and its type, or top-level statements, are runtime entry points.
 *
 * Bounded: the non-exported listing is capped by count, name and id length and the output size (the omitted ones are
 * counted in `overflow`); an exported symbol over a length or size cap throws `ANALYSIS_LIMIT_EXCEEDED`.
 */
export function extractCSharpSymbols(root: Node, filePath: string, options: CSharpExtractOptions = {}): CSharpSymbolResult {
  const { rootDir, outputBudget = MAX_CSHARP_OUTPUT_BYTES } = options;
  const declaring = declaringNodes(root);
  assertNesting(root, (depth) => limitError("syntax nesting", depth, MAX_NESTING, filePath, rootDir), declaring);
  const list = new SymbolList(filePath, rootDir, outputBudget);
  const supertypes = new Set<string>();
  const globalSupertypes = new Set<string>();
  const mainOwners = new Set<string>();
  // Each declaration's named children are read once: every read is a call into the grammar.
  const named = new Map<number, Node[]>();
  const childrenOf = (node: Node): Node[] => {
    let children = named.get(node.id);
    if (!children) {
      children = node.namedChildren;
      named.set(node.id, children);
    }
    return children;
  };
  const visitType = (declaration: Node, owner: Owner | undefined, ns: string) => {
    const name = declaration.childForFieldName("name");
    const kind = typeKindOf(declaration.type);
    if (!name || !kind) return;
    const children = childrenOf(declaration);
    const words = modifierWords(declaration, children);
    // A type nested in a non-exported type is reachable only through it: not an export either.
    const exported = (owner?.exported ?? true) && (words.includes("public") || owner?.implicitPublic === true);
    const id = owner ? `${owner.id}.${name.text}` : `${filePath}:${name.text}`;
    const decorated = isFrameworkAttributed(declaration, children) || owner?.decorated === true;
    const fullName = typeFullName(declaration, name, children, owner ? owner.fullName : ns);
    const type = list.add(name, declaration, kind[0], kind[1], exported, {
      id, ...(owner ? { parentSymbolId: owner.id } : {}), ...(decorated ? { isDecorated: true } : {}),
      ...(words.includes("partial") ? { partial: true as const } : {}), ...(fullName ? { fullName } : {}),
    });
    const self: Owner = { id, implicitPublic: declaration.type === "interface_declaration", decorated, exported, fullName };
    for (const member of declaration.childForFieldName("body")?.namedChildren ?? []) visitMember(member, self);
    // The runtime launches the type of an exported `Main`.
    if (type && mainOwners.has(id)) type.entryPoint = "convention:main";
  };
  const visitMember = (member: Node, owner: Owner) => {
    if (typeKindOf(member.type)) return visitType(member, owner, "");
    const kind = memberKindOf(member.type);
    if (!kind) return;
    const words = modifierWords(member);
    const specifier = member.namedChildren.find((child) => child.type === "explicit_interface_specifier");
    const exported = isExportedMember(member, owner, words, specifier !== undefined);
    const decorated = isFrameworkAttributed(member) || owner.decorated;
    const isMethod = member.type === "method_declaration" || member.type === "constructor_declaration";
    for (const name of memberNames(member)) {
      const written = writtenName(specifier, name);
      const isMain = isMainMethod(member, specifier, name, words);
      const symbol = list.add(name, member, kind, isMethod ? "function" : "variable", exported, {
        id: `${owner.id}.${written}`, name: written, parentSymbolId: owner.id,
        ...(decorated ? { isDecorated: true } : {}),
        ...(words.includes("override") ? { overrides: true } : {}),
        ...(isMain ? { entryPoint: "convention:main" } : {}),
      });
      if (symbol && exported && isMain) mainOwners.add(owner.id);
    }
  };
  const visitScope = (scope: Node, ns: string) => {
    // `namespace A;` holds nothing: it qualifies the types that follow it in the file.
    let current = ns;
    for (const node of scope.namedChildren) {
      if (typeKindOf(node.type)) visitType(node, undefined, current);
      else if (node.type === "file_scoped_namespace_declaration") current = joinName(ns, namespaceName(node));
      else if (NAMESPACES.has(node.type)) visitScope(node.childForFieldName("body") ?? node, joinName(current, namespaceName(node)));
      else if (node.type === "using_directive") staticUsing(node, supertypes, globalSupertypes);
    }
  };
  visitScope(root, "");
  // Top-level statements are the program's entry: what the file declares runs with it.
  if (root.namedChildren.some((child) => child.type === "global_statement")) {
    for (const symbol of list.symbols) symbol.entryPoint ??= "convention:main";
  }
  const declarations = declaring.filter((node) => Object.hasOwn(TYPE_DECLARATIONS, node.type));
  const nameUses = nameUsesOf(root, declarations, childrenOf, supertypes, globalSupertypes);
  list.assertFits(writtenLength(nameUses));
  return { symbols: list.symbols, nameUses, ...(list.overflow > 0 ? { overflow: list.overflow } : {}) };
}

/** The name a member is listed under: `IFoo.Bar` for an explicit interface implementation. */
function writtenName(specifier: Node | undefined, name: Node): string {
  return specifier ? `${specifier.namedChildren.map(typeFromNodes).join("")}.${name.text}` : name.text;
}

/** A `static Main` (not an explicit implementation): the runtime launches its type. */
function isMainMethod(member: Node, specifier: Node | undefined, name: Node, words: readonly string[]): boolean {
  return member.type === "method_declaration" && !specifier && name.text === "Main" && words.includes("static");
}

/** Whether a member is an export: of an exported type, public (interface members by default), not a constructor or an explicit implementation. */
function isExportedMember(member: Node, owner: Owner, words: readonly string[], explicit: boolean): boolean {
  if (!owner.exported || explicit || member.type === "constructor_declaration") return false;
  const hidden = ["private", "protected", "internal"].some((word) => words.includes(word));
  return words.includes("public") || (owner.implicitPublic && !hidden);
}

/** The namespace-qualified name the declaration index stores a type under; none for an unnamed or missing one. */
function typeFullName(declaration: Node, name: Node, children: readonly Node[], scope: string | undefined): string | undefined {
  const parts = name.isMissing || declaration.isMissing ? null : nameParts(declaration, { name: name.text, children });
  return parts && scope !== undefined ? joinName(scope, parts.display) : undefined;
}

/** The names a file writes (ADR-699): bare and member uses, the supertypes its types read bare, the types it declares. */
function nameUsesOf(root: Node, declarations: readonly Node[], childrenOf: (node: Node) => Node[], supertypes: Set<string>, globalSupertypes: Set<string>): NameUses {
  // Every type of the file reads its supertypes' members bare; a `partial` type reads its other parts' members bare.
  const types: string[] = [];
  for (const declaration of declarations) {
    const children = childrenOf(declaration);
    for (const supertype of supertypeNames(declaration, children)) supertypes.add(supertype);
    const name = declaration.childForFieldName("name")?.text;
    if (name) types.push(name);
    if (name && modifierWords(declaration, children).includes("partial")) supertypes.add(name);
  }
  const { bare, members } = collectNames(root, CSHARP_RULES);
  // `[Foo]` applies `FooAttribute`.
  for (const name of root.descendantsOfType("attribute").map((attribute) => attribute.childForFieldName("name")?.text.split(".").at(-1) ?? "")) {
    if (name && !name.endsWith("Attribute")) bare.add(`${name}Attribute`);
  }
  return {
    bare: [...bare], members: [...members], supertypes: [...supertypes], types: [...new Set(types)],
    ...(globalSupertypes.size > 0 ? { globalSupertypes: [...globalSupertypes] } : {}),
  };
}

/** Code units the name lists add to the output. */
function writtenLength(uses: NameUses): number {
  const lists = [uses.bare, uses.members, uses.supertypes, uses.types ?? [], uses.globalSupertypes ?? []];
  return lists.reduce((sum, names) => sum + names.reduce((n, name) => n + name.length + 1, 0), 0);
}

/** Bytes a listed symbol costs besides its strings (kind, category, flags, numbers). */
const SYMBOL_OVERHEAD = 48;

/**
 * The symbols of one file, bounded. A non-exported symbol over a cap is not listed and counted in `overflow`; an exported
 * symbol over a length or size cap is an error (the exports are never dropped, so the unused-export check cannot move).
 */
class SymbolList {
  readonly symbols: SymbolInfo[] = [];
  overflow = 0;
  private listed = 0;
  private size = 0;

  constructor(private readonly filePath: string, private readonly rootDir: string | undefined, private readonly budget: number) {}

  add(name: Node, declaration: Node, kind: string, category: SymbolInfo["category"], exported: boolean, extra: Partial<SymbolInfo> & { id: string }): SymbolInfo | undefined {
    const text = extra.name ?? name.text;
    const cost = text.length + extra.id.length + (extra.parentSymbolId?.length ?? 0) + (extra.fullName?.length ?? 0) + SYMBOL_OVERHEAD;
    const exceeded = this.exceeded(text, extra, cost);
    if (exceeded && exported) throw limitError(exceeded[0], exceeded[1], exceeded[2], this.filePath, this.rootDir);
    if (exceeded || (!exported && this.listed >= MAX_CSHARP_SYMBOLS_PER_FILE)) {
      this.overflow++;
      return undefined;
    }
    if (!exported) this.listed++;
    this.size += cost;
    const { id, ...rest } = extra;
    const symbol: SymbolInfo = {
      // The key order of the exports is the one the unused-export output has always had (it is printed as is).
      name: text, kind, category, isExported: exported, id,
      line: name.startPosition.row + 1, startLine: declaration.startPosition.row + 1, endLine: declaration.endPosition.row + 1, ...rest,
    };
    this.symbols.push(symbol);
    return symbol;
  }

  /** The cap a symbol is over, as `[what, value, cap]`. */
  private exceeded(text: string, extra: Partial<SymbolInfo> & { id: string }, cost: number): readonly [string, number, number] | undefined {
    const fullName = extra.fullName?.length ?? 0;
    if (text.length > MAX_CSHARP_NAME_CHARS) return ["symbol name length", text.length, MAX_CSHARP_NAME_CHARS];
    if (extra.id.length > MAX_CSHARP_ID_CHARS) return ["symbol id length", extra.id.length, MAX_CSHARP_ID_CHARS];
    if (fullName > MAX_CSHARP_ID_CHARS) return ["symbol full name length", fullName, MAX_CSHARP_ID_CHARS];
    return this.size + cost > this.budget ? ["analysis output size", this.size + cost, this.budget] : undefined;
  }

  /** The rest of the output (the name lists) has no listing to drop: over the budget it is an error. */
  assertFits(rest: number): void {
    if (this.size + rest > this.budget) throw limitError("analysis output size", this.size + rest, this.budget, this.filePath, this.rootDir);
  }
}

/** `using static A.U;`: the file reads U's members bare, as a subtype would; `global using static`, every file. */
function staticUsing(node: Node, supertypes: Set<string>, globalSupertypes: Set<string>): void {
  if (!/^(?:global\s+)?using\s+static\b/.test(node.text)) return;
  const target = node.namedChildren.at(-1);
  const last = target?.type === "qualified_name" ? target.namedChildren.at(-1) : target;
  if (last?.type === "identifier") (node.text.startsWith("global") ? globalSupertypes : supertypes).add(last.text);
}

/** The names a member declares: one for a method, property, event or constructor, each declarator of a field. */
function memberNames(member: Node): Node[] {
  const name = member.childForFieldName("name");
  if (name) return [name];
  const declaration = member.namedChildren.find((child) => child.type === "variable_declaration");
  return (declaration?.namedChildren ?? []).filter((child) => child.type === "variable_declarator").flatMap((declarator) => declarator.namedChildren[0] ?? []);
}
