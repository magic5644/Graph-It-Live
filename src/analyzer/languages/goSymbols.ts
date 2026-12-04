import type { Node } from "web-tree-sitter";
import type { NameUses, SymbolInfo } from "../types";
import { collectNames, type NameRules } from "./nameUses";

/** Declarations whose `name` field names what they declare: never a use of that name. */
const DECLARATIONS = new Set([
  "function_declaration", "method_declaration", "type_spec", "type_alias", "var_spec", "const_spec", "method_spec",
  "method_elem", "field_declaration", "parameter_declaration", "variadic_parameter_declaration", "type_parameter_declaration",
]);

/** Whether `node` lies in a method's receiver (`(t *T)`): part of the method's declaration, not a use of `T`. */
function inReceiver(node: Node): boolean {
  for (let current: Node | null = node; current && current.type !== "block"; current = current.parent) {
    const method = current.parent;
    if (current.type === "parameter_list" && method?.type === "method_declaration") return method.childForFieldName("receiver")?.id === current.id;
  }
  return false;
}

const GO_RULES: NameRules = {
  names: new Set(["identifier", "type_identifier", "field_identifier", "package_identifier"]),
  role(parent, field) {
    if (field === "name" && DECLARATIONS.has(parent.type)) return "skip";
    if (parent.type !== "selector_expression" && inReceiver(parent)) return "skip";
    if ((parent.type === "selector_expression" && field === "field") || (parent.type === "qualified_type" && field === "name")) return "member";
    // `pkg` of `pkg.F`, an import's name, the package clause: a package, not an export.
    if (parent.type === "qualified_type" || parent.type === "import_spec" || parent.type === "package_clause") return "skip";
    return "bare";
  },
};

const TEST_FUNCTION = /^(?:Test|Benchmark|Example|Fuzz)(?![a-z])/;

/** Exported in Go: the first letter is upper case (Unicode). */
function isExportedName(name: string): boolean {
  const first = name.codePointAt(0);
  if (first === undefined) return false;
  const letter = String.fromCodePoint(first);
  return letter !== letter.toLowerCase() && letter === letter.toUpperCase();
}

/** The type a method's receiver names: `(t *T)`, `(t T[K])`, `(T)`. */
function receiverType(method: Node): string | null {
  const receiver = method.childForFieldName("receiver")?.namedChildren.find((child) => child.type === "parameter_declaration");
  let type = receiver?.childForFieldName("type") ?? null;
  while (type && type.type !== "type_identifier") {
    type = type.type === "pointer_type" ? type.namedChildren[0] ?? null : type.childForFieldName("type");
  }
  return type?.text ?? null;
}

type Add = (name: Node, kind: string, category: SymbolInfo["category"], declaration: Node, extra?: Partial<SymbolInfo>) => void;

/** A function (a `go test` one in a `_test.go` file), or a method of an exported receiver type. */
function addFunction(declaration: Node, filePath: string, add: Add): void {
  const name = declaration.childForFieldName("name");
  if (!name) return;
  if (declaration.type === "function_declaration") {
    const test = filePath.endsWith("_test.go") && TEST_FUNCTION.test(name.text);
    add(name, "Function", "function", declaration, test ? { entryPoint: "convention:test-function" } : {});
    return;
  }
  const owner = receiverType(declaration);
  if (owner && isExportedName(owner)) {
    add(name, "Method", "function", declaration, { id: `${filePath}:${owner}.${name.text}`, parentSymbolId: `${filePath}:${owner}`, overrides: true });
  }
}

function addTypes(declaration: Node, add: Add): void {
  for (const spec of declaration.namedChildren) {
    const name = spec.childForFieldName("name");
    if (!name || (spec.type !== "type_spec" && spec.type !== "type_alias")) continue;
    const shape = spec.childForFieldName("type")?.type;
    if (shape === "interface_type") add(name, "Interface", "interface", spec);
    else if (shape === "struct_type") add(name, "Struct", "class", spec);
    else add(name, "Type", "type", spec);
  }
}

/** Direct specs only: a function literal in an initializer declares locals. */
function addValues(declaration: Node, add: Add): void {
  const kind = declaration.type === "var_declaration" ? "Variable" : "Constant";
  for (const spec of declaration.namedChildren.flatMap((child) => (child.type.endsWith("_spec_list") ? child.namedChildren : [child]))) {
    if (spec.type !== "var_spec" && spec.type !== "const_spec") continue;
    for (const name of spec.childrenForFieldName("name")) add(name, kind, "variable", spec);
  }
}

/** Directives are comments the toolchain reads: `//export F` exposes F to C, `//go:linkname local pkg.remote` links by name. */
function applyDirectives(root: Node, symbols: SymbolInfo[], bare: Set<string>): void {
  for (const comment of root.namedChildren.filter((node) => node.type === "comment")) {
    const exported = /^\/\/export\s+(\w+)/.exec(comment.text)?.[1];
    const symbol = symbols.find((candidate) => candidate.name === exported && !candidate.parentSymbolId);
    if (symbol) symbol.entryPoint = "convention:cgo-export";
    const linked = /^\/\/go:linkname\s+(\S+)(?:\s+(\S+))?/.exec(comment.text)?.slice(1) ?? [];
    for (const name of linked.filter(Boolean)) bare.add(name.slice(name.lastIndexOf(".") + 1));
  }
}

/**
 * The exports of a Go file (stories G1, G2, G5) and the names it writes. Exports are the top-level functions, types,
 * variables and constants with a capitalised name, and the capitalised methods of a capitalised type (`overrides`:
 * Go interfaces are satisfied implicitly). `Test*`, `Benchmark*`, `Example*`, `Fuzz*` of a `_test.go` file run under
 * `go test`.
 */
export function extractGoSymbols(root: Node, filePath: string): { symbols: SymbolInfo[]; nameUses: NameUses } {
  const symbols: SymbolInfo[] = [];
  const add = (name: Node, kind: string, category: SymbolInfo["category"], declaration: Node, extra: Partial<SymbolInfo> = {}) => {
    if (!isExportedName(name.text)) return;
    symbols.push({
      name: name.text, kind, category, isExported: true, id: `${filePath}:${name.text}`,
      line: name.startPosition.row + 1, endLine: declaration.endPosition.row + 1, ...extra,
    });
  };
  for (const node of root.namedChildren) {
    if (node.type === "function_declaration" || node.type === "method_declaration") addFunction(node, filePath, add);
    else if (node.type === "type_declaration") addTypes(node, add);
    else if (node.type === "var_declaration" || node.type === "const_declaration") addValues(node, add);
  }
  const packageName = root.namedChildren.find((node) => node.type === "package_clause")?.namedChildren[0]?.text;
  const dotImport = root.namedChildren.some((node) => node.type === "import_declaration" && node.descendantsOfType("dot").length > 0);
  const { bare, members } = collectNames(root, GO_RULES);
  applyDirectives(root, symbols, bare);
  return {
    symbols,
    nameUses: { bare: [...bare], members: [...members], supertypes: [], ...(packageName ? { packageName } : {}), ...(dotImport ? { dotImport } : {}) },
  };
}
