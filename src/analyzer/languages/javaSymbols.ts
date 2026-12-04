import type { Node } from "web-tree-sitter";
import type { NameUses, SymbolInfo } from "../types";
import { collectNames, isLastNamed, type NameRules } from "./nameUses";

const TYPE_DECLARATIONS: Readonly<Record<string, [kind: string, category: SymbolInfo["category"]]>> = {
  class_declaration: ["Class", "class"],
  interface_declaration: ["Interface", "interface"],
  enum_declaration: ["Enum", "class"],
  record_declaration: ["Record", "class"],
  annotation_type_declaration: ["Annotation", "interface"],
};

/** Declarations whose `name` field names what they declare: never a use of that name. */
const DECLARATIONS = new Set([
  ...Object.keys(TYPE_DECLARATIONS), "method_declaration", "constructor_declaration", "compact_constructor_declaration",
  "variable_declarator", "enum_constant", "formal_parameter", "annotation_type_element_declaration",
]);

const JAVA_RULES: NameRules = {
  names: new Set(["identifier", "type_identifier"]),
  role(parent, field, index) {
    if (field === "name" && DECLARATIONS.has(parent.type)) return "skip";
    switch (parent.type) {
      case "method_invocation":
        // `x.m()` and `super.m()` read a member; `m()` alone is bare.
        return field === "name" && parent.childForFieldName("object") ? "member" : "bare";
      case "field_access":
        return field === "field" ? "member" : "bare";
      // `T::m`, a qualified name (`a.b.T`, an import, a static import's member), `Outer.Inner`: the last part is
      // a member and may also be a type written in full.
      case "method_reference":
      case "scoped_identifier":
      case "scoped_type_identifier":
        return isLastNamed(parent, index) ? "both" : "bare";
      case "package_declaration":
        return "skip";
      default:
        return "bare";
    }
  },
};

function modifiers(declaration: Node): Node | undefined {
  return declaration.namedChildren.find((child) => child.type === "modifiers");
}

function annotations(declaration: Node): string[] {
  return (modifiers(declaration)?.namedChildren ?? [])
    .filter((child) => child.type === "marker_annotation" || child.type === "annotation")
    .map((child) => child.childForFieldName("name")?.text.split(".").at(-1) ?? "");
}

/** java.lang annotations the compiler reads: they register nothing a framework could call. */
const COMPILER_ANNOTATIONS = new Set(["Override", "Deprecated", "SuppressWarnings", "SafeVarargs", "FunctionalInterface"]);

function isFrameworkAnnotated(names: readonly string[]): boolean {
  return names.some((name) => !COMPILER_ANNOTATIONS.has(name));
}

function hasModifier(declaration: Node, keyword: string): boolean {
  return modifiers(declaration)?.children.some((child) => child.type === keyword) ?? false;
}

/** `public static void main(String[] args)` or `(String... args)`. */
function isMain(method: Node): boolean {
  if (method.childForFieldName("name")?.text !== "main" || !hasModifier(method, "static") || method.childForFieldName("type")?.type !== "void_type") return false;
  const parameters = method.childForFieldName("parameters")?.namedChildren ?? [];
  return parameters.length === 1 && /^String\s*(?:\[\s*\]|\.\.\.)/.test(parameters[0].text.replace(/^final\s+/, ""));
}

/** Simple names of the types a declaration extends or implements: `extends B implements I, J<K>`, `a.b.C`. */
function supertypeNames(declaration: Node): string[] {
  const clauses = ["superclass", "interfaces"].flatMap((field) => declaration.childForFieldName(field) ?? []);
  // An interface's `extends` list has no field name.
  clauses.push(...declaration.namedChildren.filter((child) => child.type === "extends_interfaces"));
  return clauses.flatMap((clause) => clause.descendantsOfType("type_identifier")).map((name) => name.text);
}

interface Owner {
  id: string;
  /** Interface and annotation members are public without the keyword. */
  implicitPublic: boolean;
  decorated: boolean;
}

/**
 * The exports of a Java file (stories J1, J3–J5) and the names it writes: `public` types (nested ones too), and the
 * `public` methods and fields of an exported type, interface members public by default. Constructors and enum
 * constants are used through their type. `@Override` marks `overrides`; an annotation on the member or its enclosing
 * type marks `isDecorated`; `public static void main(String[])` is a runtime entry point.
 */
export function extractJavaSymbols(root: Node, filePath: string): { symbols: SymbolInfo[]; nameUses: NameUses } {
  const symbols: SymbolInfo[] = [];
  const add = (name: Node, declaration: Node, kind: string, category: SymbolInfo["category"], extra: Partial<SymbolInfo>) => {
    symbols.push({
      name: name.text, kind, category, isExported: true, id: extra.id ?? `${filePath}:${name.text}`,
      line: name.startPosition.row + 1, endLine: declaration.endPosition.row + 1, ...extra,
    });
  };
  const visitType = (declaration: Node, owner: Owner | undefined) => {
    const name = declaration.childForFieldName("name");
    const kind = TYPE_DECLARATIONS[declaration.type];
    // A type nested in a non-exported type is reachable only through it: not an export either.
    if (!name || !kind || !(hasModifier(declaration, "public") || owner?.implicitPublic === true)) return;
    const id = owner ? `${owner.id}.${name.text}` : `${filePath}:${name.text}`;
    const decorated = isFrameworkAnnotated(annotations(declaration)) || owner?.decorated === true;
    add(name, declaration, kind[0], kind[1], { id, ...(owner ? { parentSymbolId: owner.id } : {}), ...(decorated ? { isDecorated: true } : {}) });
    const type = symbols.at(-1);
    const self: Owner = { id, implicitPublic: declaration.type === "interface_declaration" || declaration.type === "annotation_type_declaration", decorated };
    for (const member of declaration.childForFieldName("body")?.namedChildren ?? []) visitMember(member, self);
    // The JVM launches the class of a `main`.
    if (type && symbols.some((symbol) => symbol.parentSymbolId === id && symbol.entryPoint === "convention:main")) type.entryPoint = "convention:main";
  };
  const visitMember = (member: Node, owner: Owner) => {
    if (TYPE_DECLARATIONS[member.type]) return visitType(member, owner);
    // An enum's members follow its constants.
    if (member.type === "enum_body_declarations") return member.namedChildren.forEach((child) => visitMember(child, owner));
    if (!hasModifier(member, "public") && !(owner.implicitPublic && !hasModifier(member, "private"))) return;
    const isMethod = member.type === "method_declaration";
    const flags = memberFlags(member, owner);
    for (const name of memberNames(member)) {
      add(name, member, isMethod ? "Method" : "Field", isMethod ? "function" : "variable", { id: `${owner.id}.${name.text}`, parentSymbolId: owner.id, ...flags });
    }
  };
  for (const node of root.namedChildren) {
    if (TYPE_DECLARATIONS[node.type]) visitType(node, undefined);
  }
  const { bare, members } = collectNames(root, JAVA_RULES);
  const types = root.descendantsOfType(Object.keys(TYPE_DECLARATIONS)).flatMap((declaration) => declaration.childForFieldName("name")?.text ?? []);
  return { symbols, nameUses: { bare: [...bare], members: [...members], supertypes: [...fileSupertypes(root)], types: [...new Set(types)] } };
}

/** The names a method or field declares; none for another member. */
function memberNames(member: Node): Node[] {
  if (member.type === "method_declaration") return member.childrenForFieldName("name");
  if (member.type !== "field_declaration" && member.type !== "constant_declaration") return [];
  return member.childrenForFieldName("declarator").flatMap((declarator) => declarator.childForFieldName("name") ?? []);
}

function memberFlags(member: Node, owner: Owner): Partial<SymbolInfo> {
  const names = annotations(member);
  return {
    ...(isFrameworkAnnotated(names) || owner.decorated ? { isDecorated: true } : {}),
    ...(names.includes("Override") ? { overrides: true } : {}),
    ...(member.type === "method_declaration" && isMain(member) ? { entryPoint: "convention:main" } : {}),
  };
}

/** The types whose members the file may read bare: its types' supertypes, anonymous classes, `import static a.U.*`. */
function fileSupertypes(root: Node): Set<string> {
  return new Set([
    ...root.namedChildren.flatMap(staticImportOwner),
    // Every type of the file, nested, local or not exported.
    ...root.descendantsOfType(Object.keys(TYPE_DECLARATIONS)).flatMap(supertypeNames),
    ...root.descendantsOfType("object_creation_expression").flatMap(anonymousSupertype),
  ]);
}

/** `import static a.U.*` → `U`. */
function staticImportOwner(node: Node): string[] {
  if (node.type !== "import_declaration" || !/^import\s+static\b/.test(node.text) || !node.namedChildren.some((child) => child.type === "asterisk")) return [];
  const owner = node.namedChildren.find((child) => child.type === "scoped_identifier")?.childForFieldName("name")?.text;
  return owner ? [owner] : [];
}

/** `new T() { ... }` is a subtype of T. */
function anonymousSupertype(creation: Node): string[] {
  if (!creation.namedChildren.some((child) => child.type === "class_body")) return [];
  const type = creation.childForFieldName("type");
  const simple = type?.type === "generic_type" ? type.namedChildren[0] : type;
  const last = simple?.type === "scoped_type_identifier" ? simple.namedChildren.at(-1) : simple;
  return last ? [last.text] : [];
}
