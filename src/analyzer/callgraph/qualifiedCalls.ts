import { normalizePath } from "@/shared/path";
import fs from "node:fs/promises";
import path from "node:path";
import type { Node as TreeNode, Tree } from "web-tree-sitter";
import { MAX_CSHARP_USING_CHARS, MAX_CSHARP_USINGS_PER_FILE, type OutputBudget } from "../languages/csharpLimits";
import { namespaceName } from "../languages/csharpSyntax";
import { assertContainerFits, extractLimitError } from "./extractLimits";
import { parentOf } from "./parentOf";
import { fieldType, methodOwner, variableType, type ScopeTypes } from "./receiverTypes";
import { nearestScope, type ScopeKind } from "./scopeIndex";

/**
 * Call target for a qualified call (`pkg.F()`, `Type::f()`, `Util.f()`) whose qualifier is a
 * static package, module or type: the stub names the container so the index never matches a
 * same-named declaration of another container (#507).
 */
export const QUALIFIED_PREFIX = "@@qualified:";

/** `folder`: Go package directory; `type`: enclosing class (Java, C#); `module`: Rust module file or impl type. */
type Mode = "folder" | "type" | "module";

/**
 * `owners`: for `type`, dotted containers (C# namespaces and types), innermost first, the first one declaring the
 * `type` key wins; for `folder`, the Go type whose method is called (none: a package function).
 */
function stub(mode: Mode, key: string, name: string, owners?: string[]): string {
  return `${QUALIFIED_PREFIX}${JSON.stringify(owners ? [mode, key, name, owners] : [mode, key, name])}`;
}

/** Argument containers per grammar (`arguments`, `argument_list`, C# `argument`): a bare name there is passed, not called. */
const ARGUMENT_PARENTS = new Set(["arguments", "argument_list", "argument"]);

function isBareArgument(node: TreeNode): boolean {
  return node.type === "identifier" && ARGUMENT_PARENTS.has(parentOf(node)?.type ?? "");
}

/** `f` in `f()` or `register(f)`: a bare name a `use` alias can stand for. */
function isCalleeOrArgument(node: TreeNode): boolean {
  return node.type === "identifier" && (parentOf(node)?.type === "call_expression" || isBareArgument(node));
}

/** A passed name a local variable or parameter holds: a value, not a function, so it links nowhere. */
function isPassedVariable(node: TreeNode, declared: Set<string>): boolean {
  return isBareArgument(node) && declared.has(node.text);
}

/** Name of the `call` node when it is the `field` of a member node and the member's receiver node. */
function receiverOf(call: TreeNode, memberType: string, nameField: string, receiverField: string): TreeNode | null {
  const member = parentOf(call);
  if (member?.type !== memberType || member.childForFieldName(nameField)?.id !== call.id) return null;
  return member.childForFieldName(receiverField);
}

/** Receiver of the C# member `name` names, the same node for `x.M`, `x?.M` and `x!.M` (#1026); null when it is no member. */
export function csharpReceiver(call: TreeNode): TreeNode | null {
  const generic = parentOf(call);
  const name = generic?.type === "generic_name" ? generic : call;
  let receiver = receiverOf(name, "member_access_expression", "name", "expression");
  const member = parentOf(name);
  if (member?.type === "member_binding_expression") receiver = parentOf(member)?.childForFieldName("condition") ?? null;
  while (receiver?.type === "postfix_unary_expression") receiver = receiver.firstChild; // `this` is an anonymous node
  return receiver;
}

/** `a.B` -> `B`, `B` -> `B`: the type segment a qualified receiver ends with. */
function lastSegment(node: TreeNode | null, qualifiedType: string, nameField: string): TreeNode | null {
  if (node?.type === "conditional_access_expression") { // C# `a?.B`
    return node.lastNamedChild?.type === "member_binding_expression" ? node.lastNamedChild.childForFieldName(nameField) : null;
  }
  if (node?.type === "identifier") return node;
  return node?.type === qualifiedType ? node.childForFieldName(nameField) : null;
}

/** Identifiers a declaration field holds: Go `a, b := ...` and `for k, v := range` use an expression_list. */
function namesOf(child: TreeNode): TreeNode[] {
  return (child.type === "expression_list" ? child.namedChildren : [child]).filter(name => name.type === "identifier");
}

/** Names that a file declares as variables, parameters or properties, whatever their scope. */
function declaredNames(root: TreeNode, types: string[], fields: string[]): Set<string> {
  const names = new Set<string>();
  for (const node of root.descendantsOfType(types)) {
    // C# `variable_declarator` has no `name` field: its first child is the identifier.
    const declared = node.type === "variable_declarator" && node.namedChildren[0] ? [node.namedChildren[0]] : [];
    for (const child of [...declared, ...fields.flatMap(field => node.childrenForFieldName(field))]) {
      for (const name of namesOf(child)) names.add(name.text);
    }
  }
  return names;
}

// ---------------------------------------------------------------------------
// Java and C#: Util.f() where Util is a class
// ---------------------------------------------------------------------------

const TYPE_NAME = /^[A-Z]/;

const CSHARP_NAMESPACES = new Set(["namespace_declaration", "file_scoped_namespace_declaration"]);
const CSHARP_CONTAINERS = new Set([...CSHARP_NAMESPACES, "class_declaration", "struct_declaration", "record_declaration", "record_struct_declaration", "interface_declaration"]);

/** Namespaces and types that enclose a declaration; the site container of a C# attribute (#924) is read through the same kind. */
export const CSHARP_CONTAINER_KIND: ScopeKind = { types: CSHARP_CONTAINERS };
const RUST_FUNCTION: ScopeKind = { types: new Set(["function_item"]) };
const RUST_USE_LIST: ScopeKind = { types: new Set(["scoped_use_list"]) };

/**
 * Dotted namespaces and types enclosing a C# declaration: `D` in `namespace A.B { class C { class D {} } }` -> `A.B.C`.
 * A file-scoped `namespace A;` encloses its whole file, whether the grammar nests the declarations in it or not.
 */
export function csharpContainer(declaration: TreeNode): string {
  const names: string[] = [];
  let fileScoped = false;
  const add = (container: TreeNode | undefined) => {
    fileScoped ||= container?.type === "file_scoped_namespace_declaration";
    const name = container ? containerName(container) : "";
    if (name) names.unshift(name);
  };
  for (let up = nearestScope(declaration, CSHARP_CONTAINER_KIND); up; up = nearestScope(up, CSHARP_CONTAINER_KIND)) add(up);
  if (!fileScoped) add(fileScopedNamespace(declaration.tree));
  return names.join(".");
}

/**
 * Containers whose own body holds a `using` directive (#925 U1). A compilation-unit directive (outside any namespace, or
 * before a file-scoped `namespace A;`) is not one: it binds after every namespace level. Null past
 * `MAX_CSHARP_USINGS_PER_FILE` directives: unread, as `usingFacts` treats them (each walk costs the namespace depth).
 */
export function csharpUsingContainers(root: TreeNode): Set<string> | null {
  const nodes = csharpUsingNodes(root);
  if (nodes.length > MAX_CSHARP_USINGS_PER_FILE) return null;
  const found = new Set<string>();
  const scoped = fileScopedNamespace(root.tree);
  for (const using of nodes) {
    if (nearestScope(using, CSHARP_CONTAINER_KIND) === null && (scoped === undefined || using.startIndex < scoped.startIndex)) continue;
    const container = csharpContainer(using);
    if (container !== "") found.add(container);
  }
  return found;
}

/** The name a container declares, from its identifier leaves: a comment or whitespace written inside a dotted namespace name never reaches `nodes.owner`. */
function containerName(container: TreeNode): string {
  if (CSHARP_NAMESPACES.has(container.type)) return namespaceName(container);
  return container.childForFieldName("name")?.text ?? "";
}

/** The file-scoped namespace at the top of a file, read once per tree (each read lists the file's top-level nodes). */
const fileScopedNamespaces = new WeakMap<Tree, TreeNode | undefined>();
function fileScopedNamespace(tree: Tree): TreeNode | undefined {
  if (!fileScopedNamespaces.has(tree)) fileScopedNamespaces.set(tree, tree.rootNode.namedChildren.find(child => child.type === "file_scoped_namespace_declaration"));
  return fileScopedNamespaces.get(tree);
}

/** The `using` directives of a C# tree, listed once per tree: the alias reader and the attribute fact builder share one walk (#924). */
const usingNodes = new WeakMap<Tree, TreeNode[]>();
export function csharpUsingNodes(root: TreeNode): readonly TreeNode[] {
  let nodes = usingNodes.get(root.tree);
  if (!nodes) {
    nodes = root.descendantsOfType("using_directive");
    usingNodes.set(root.tree, nodes);
  }
  return nodes;
}

/** What a C# `using` alias binds: the type name and the containers that may declare it. */
interface CsharpAlias { name: string; owners: string[] }

/**
 * `using M = Bench.MathUtil;` -> `M` = `MathUtil` declared in `Bench`. Inside `namespace X.Y`, the written
 * namespace is read from `X.Y`, then `X`, then the global namespace (`global::` pins it to the global one).
 * Each alias is repeated in every stub that uses it, once per enclosing scope: past `MAX_CSHARP_USINGS_PER_FILE`
 * aliases, a qualifier over `MAX_CSHARP_USING_CHARS` or a container over its caps, the file is refused.
 * Plain `using A;` directives are not counted: they never reach this reader.
 */
function csharpUsingAliases(root: TreeNode, filePath: string, rootDir: string): Map<string, CsharpAlias> {
  const aliases = new Map<string, CsharpAlias>();
  const directives = csharpUsingNodes(root).filter(using => using.childForFieldName("name"));
  if (directives.length > MAX_CSHARP_USINGS_PER_FILE) throw extractLimitError("C# using aliases", directives.length, MAX_CSHARP_USINGS_PER_FILE, "", filePath, rootDir);
  for (const using of directives) {
    const alias = using.childForFieldName("name");
    const type = using.namedChildren.findLast(child => child.id !== alias?.id);
    const original = type?.type === "qualified_name" || type?.type === "alias_qualified_name" ? type.lastNamedChild : type;
    if (!alias || original?.type !== "identifier" || !type) continue;
    const written = type.text.replaceAll(/\s/g, "");
    const qualifier = written.replace(/^global::/, "").slice(0, -original.text.length).replace(/\.$/, "");
    if (qualifier.length > MAX_CSHARP_USING_CHARS) throw extractLimitError("C# using alias qualifier", qualifier.length, MAX_CSHARP_USING_CHARS, " chars", filePath, rootDir);
    const container = written.startsWith("global::") ? "" : csharpContainer(using);
    assertContainerFits(container, filePath, rootDir);
    const enclosing = container.split(".").filter(Boolean);
    const scopes = [...enclosing.map((_, i) => enclosing.slice(0, enclosing.length - i).join(".")), ""];
    aliases.set(alias.text, { name: original.text, owners: scopes.map(scope => [scope, qualifier].filter(Boolean).join(".")) });
  }
  return aliases;
}

/** Names of the types a file declares (`declarationTypes`: their node types). */
function declaredTypeNames(root: TreeNode, declarationTypes: string[]): Set<string> {
  return new Set(root.descendantsOfType(declarationTypes).map(type => type.childForFieldName("name")?.text ?? ""));
}

/**
 * Type a Java/C#/Go call receiver is declared with, when proven (#499) and declared in another file: a type of
 * this file is left to the same-file method lookup (#505). Undefined when nothing declares the receiver (a static
 * type, a package, an inherited field), null when its declarations give no single type.
 */
function declaredReceiverType(receiver: TreeNode | null, declarations: ScopeTypes, local: () => Set<string>, declared: Set<string>): string | null | undefined {
  // `declared` (every variable and parameter name of the file) spares reading the declarations for the others.
  if (receiver?.type !== "identifier" || !declared.has(receiver.text)) return undefined;
  const type = variableType(receiver, declarations);
  return type === receiver.text || (type && local().has(type)) ? undefined : type;
}

/** Type the file writes for a receiver, one named like its type included (C# `Service Service { get; }`); null when none is. */
function writtenType(receiver: TreeNode, declarations: ScopeTypes, declared: Set<string>): string | null {
  const field = fieldType(receiver, declarations); // C# `this._s`
  if (field || receiver.type !== "identifier" || !declared.has(receiver.text)) return field;
  const type = variableType(receiver, declarations);
  // variableType answers the name itself when nothing binds it.
  return type !== receiver.text || declarations.byName?.get(type)?.some(([, bound]) => bound === type) ? type : null;
}

/** What a Java/C# file declares, read once for all its calls. */
interface TypeContext {
  java: boolean;
  declared: Set<string>;
  aliases: Map<string, CsharpAlias>;
  declarations: ScopeTypes;
  local: () => Set<string>;
  /** C#: the file's text budget, charged with each stub as built. */
  budget?: OutputBudget;
}

/**
 * Stub of a Java/C# call whose qualifier is a type: the type its receiver is declared with (#499), else a
 * capitalised qualifier no variable of the file declares (a static type); null when a variable does.
 * Undefined, so no entry, for any other call.
 */
function typeCallTarget(call: TreeNode, context: TypeContext): string | null | undefined {
  const { java, declared, aliases } = context;
  const receiver = java
    ? receiverOf(call, "method_invocation", "name", "object")
    : csharpReceiver(call);
  const written = receiver && writtenType(receiver, context.declarations, declared);
  if (written && context.local().has(written)) return undefined; // left to the same-file method lookup (#505)
  const type = written ?? declaredReceiverType(receiver, context.declarations, context.local, declared);
  const [qualifiedType, nameField] = java ? ["field_access", "field"] : ["member_access_expression", "name"];
  // A local variable of unknown or ambiguous type (`var x = make()`, rebound) links nowhere, never by name.
  if (type === null) return null;
  const qualifier = type ?? lastSegment(receiver, qualifiedType, nameField)?.text;
  if (!qualifier || !TYPE_NAME.test(qualifier)) return undefined;
  if (type === undefined && declared.has(qualifier)) return null;
  const alias = aliases.get(qualifier);
  const target = stub("type", alias?.name ?? qualifier, call.text, alias?.owners);
  return context.budget ? context.budget.charge(target) : target;
}

/**
 * Qualifier of a Java/C# call when it names a static type: capitalised and not declared as a
 * variable of the file. A receiver declared with a type reaches the methods of that type (#499).
 * shortcut: scope-insensitive (a variable named like a type anywhere in the file blocks the
 * call), the namespace/import of the type is not checked; upgrade with a real symbol table.
 * A receiver this file declares with an unknown or ambiguous type links nowhere.
 * shortcut: a receiver this file does not declare (an inherited field, an untyped lambda parameter) keeps the
 * by-name match, and a type name declared in two Java packages reaches the nearer one; upgrade with imports.
 */
function typeTargets(root: TreeNode, calls: TreeNode[], lang: "java" | "csharp", filePath: string, workspaceRoot: string, budget?: OutputBudget): Map<number, string | null> {
  const java = lang === "java";
  const declared = declaredNames(
    root,
    java
      ? ["variable_declarator", "formal_parameter", "spread_parameter", "catch_formal_parameter", "enhanced_for_statement"]
      : ["variable_declarator", "parameter", "property_declaration", "foreach_statement"],
    ["name", "left"],
  );
  let localTypes: Set<string> | undefined;
  const context: TypeContext = {
    java,
    declared,
    aliases: java ? new Map() : csharpUsingAliases(root, filePath, workspaceRoot),
    declarations: { fixedTypes: true },
    budget,
    local: () => localTypes ??= declaredTypeNames(root, java
      ? ["class_declaration", "interface_declaration", "enum_declaration", "record_declaration"]
      : ["class_declaration", "interface_declaration", "enum_declaration", "record_declaration", "struct_declaration", "record_struct_declaration"]),
  };
  const targets = new Map<number, string | null>();
  for (const call of calls) {
    // A passed name is a method group of this type, unless a variable or parameter holds it.
    if (isPassedVariable(call, declared)) targets.set(call.id, null);
    if (isBareArgument(call)) continue;
    const target = typeCallTarget(call, context);
    if (target !== undefined) targets.set(call.id, target);
  }
  return targets;
}

// ---------------------------------------------------------------------------
// Rust: module::f() and Type::f()
// ---------------------------------------------------------------------------

const RUST_SELF_PATHS = new Set(["Self", "self", "super", "crate"]);

/** `Foo`, `&mut Foo`, `a::Foo`, `Foo<T>` -> `Foo`; anything else (`Vec<Foo>` is `Vec`, tuples, `dyn`) is not a plain type. */
function rustTypeName(node: TreeNode | null): string | null {
  if (!node) return null;
  switch (node.type) {
    case "type_identifier": return node.text;
    case "scoped_type_identifier": return node.childForFieldName("name")?.text ?? null;
    case "reference_type":
    case "generic_type": return rustTypeName(node.childForFieldName("type"));
    default: return null;
  }
}

/**
 * Names a method definition (its name node) answers to: the type of its `impl` block and the trait it
 * implements (`impl Tr for Foo` -> `Foo,Tr`, so `Tr::f(&x)` and `Foo::f()` both find it), or the trait declaring it.
 */
export function rustImplOwner(methodName: TreeNode): string | null {
  const container = methodName.parent?.parent?.parent;
  if (container?.type === "trait_item") return container.childForFieldName("name")?.text ?? null;
  if (container?.type !== "impl_item") return null;
  return [container.childForFieldName("type"), container.childForFieldName("trait")].map(rustTypeName).filter(Boolean).join(",") || null;
}

/** `nodes.owner` of a definition (its name node): Rust impl type and trait, Go receiver type, C# enclosing namespaces and types. */
export function definitionOwner(lang: string, name: TreeNode): string | null {
  if (lang === "rust") return rustImplOwner(name);
  if (lang === "go") return methodOwner(name);
  return lang === "csharp" && name.parent ? csharpContainer(name.parent) || null : null;
}

/** What a `use` clause binds: the original name and the module it is read from (null when `crate`, `self`, `super` or bare). */
interface UseAlias { name: string; module: string | null }

/** `use a::b::f as g;` and `use a::b::{f as g};` -> `g` = { f, module b }. */
function rustUseAliases(root: TreeNode): Map<string, UseAlias> {
  const aliases = new Map<string, UseAlias>();
  for (const clause of root.descendantsOfType("use_as_clause")) {
    const path = clause.childForFieldName("path");
    const original = lastSegment(path, "scoped_identifier", "name");
    const alias = clause.childForFieldName("alias");
    if (!original || !alias) continue;
    let scope = path?.type === "scoped_identifier" ? path.childForFieldName("path") : null;
    for (let up = nearestScope(clause, RUST_USE_LIST); !scope && up; up = nearestScope(up, RUST_USE_LIST)) scope = up.childForFieldName("path");
    aliases.set(alias.text, { name: original.text, module: lastSegment(scope, "scoped_identifier", "name")?.text ?? null });
  }
  return aliases;
}

/**
 * Type of the receiver of `recv.f()`: the type the enclosing function declares for it (parameter or
 * annotated `let`) or its struct for a field (`self.s`), or the receiver itself when it is a capitalised name
 * nothing declares (unit struct).
 * shortcut: no inference (`let c = Calc::new()`, closures, `self`) and a name declared with
 * two types in one function is skipped; upgrade with return-type inference.
 */
function rustReceiverType(receiver: TreeNode | null, call: TreeNode, declared: Map<number, Map<string, Set<string | null>>>, scopes: ScopeTypes): string | null {
  if (receiver?.type === "field_expression") return fieldType(receiver, scopes);
  if (receiver?.type !== "identifier") return null;
  const fn = nearestScope(call, RUST_FUNCTION);
  const own = fn ? rustDeclaredTypes(fn, declared).get(receiver.text) : undefined;
  if (!own) return TYPE_NAME.test(receiver.text) ? receiver.text : null;
  return own.size === 1 ? [...own][0] : null;
}

/** The types a function's parameters and `let`s give each name, read once per function, not once per call. */
function rustDeclaredTypes(fn: TreeNode, memo: Map<number, Map<string, Set<string | null>>>): Map<string, Set<string | null>> {
  const known = memo.get(fn.id);
  if (known) return known;
  const types = new Map<string, Set<string | null>>();
  for (const decl of fn.descendantsOfType(["parameter", "let_declaration"])) {
    const name = decl.childForFieldName("pattern")?.text.replace(/^mut\s+/, "");
    if (name !== undefined) types.set(name, (types.get(name) ?? new Set()).add(rustTypeName(decl.childForFieldName("type"))));
  }
  memo.set(fn.id, types);
  return types;
}

/**
 * `Self::`, `self::`, `super::` and `crate::` paths and modules declared inline in this file keep
 * the in-file name match (the `RUST_SELF_PATHS` and `inline` skips below).
 * shortcut: a module declared inline in another file (`mod b { pub fn f() {} }` in `a.rs`) has no
 * node, so `b::f()` links nowhere; `super::f()` / `crate::f()` still match by name, and so does a
 * function aliased from them (`use crate::f as g` links nowhere). Upgrade: index `mod` as nodes.
 */
function rustTargets(root: TreeNode, calls: TreeNode[]): Map<number, string | null> {
  const aliases = rustUseAliases(root);
  // shortcut: file-wide, a parameter or `let` named like an alias in one function blocks the alias in every function.
  const declared = declaredNames(root, ["parameter", "let_declaration"], ["pattern"]);
  // A module declared in this very file keeps the in-file name match.
  const inline = new Set(root.descendantsOfType("mod_item").filter(mod => mod.childForFieldName("body")).map(mod => mod.childForFieldName("name")?.text ?? ""));
  const targets = new Map<number, string | null>();
  const declaredTypes = new Map<number, Map<string, Set<string | null>>>();
  const scopes: ScopeTypes = {};
  for (const call of calls) {
    if (isPassedVariable(call, declared)) {
      targets.set(call.id, null); // a passed `let` or parameter, not a function
      continue;
    }
    const alias = isCalleeOrArgument(call) && !declared.has(call.text) ? aliases.get(call.text) : undefined;
    if (alias) {
      targets.set(call.id, alias.module ? stub("module", alias.module, alias.name) : null);
      continue;
    }
    const scoped = lastSegment(receiverOf(call, "scoped_identifier", "name", "path"), "scoped_identifier", "name")?.text;
    const key = scoped ?? rustReceiverType(receiverOf(call, "field_expression", "field", "value"), call, declaredTypes, scopes);
    if (!key || RUST_SELF_PATHS.has(key) || (scoped && inline.has(key))) continue;
    targets.set(call.id, stub("module", aliases.get(key)?.name ?? key, call.text));
  }
  return targets;
}

// ---------------------------------------------------------------------------
// Go: pkg.F() where pkg is an imported package
// ---------------------------------------------------------------------------

/** Name an import binds: its alias, else the last path segment without a `/vN` major-version suffix. */
function goImports(root: TreeNode): Map<string, string> {
  const imports = new Map<string, string>();
  for (const spec of root.descendantsOfType("import_spec")) {
    const importPath = spec.childForFieldName("path")?.text.slice(1, -1);
    if (!importPath) continue;
    const alias = spec.childForFieldName("name");
    if (alias && alias.type !== "package_identifier") continue; // `.` and `_` bind no qualifier
    const segments = importPath.split("/");
    if (segments.length > 1 && /^v\d+$/.test(segments.at(-1) ?? "")) segments.pop();
    imports.set(alias?.text ?? segments.at(-1) ?? "", importPath);
  }
  return imports;
}

/** Nearest `go.mod` at or above `dir` inside the workspace: its directory and module path. */
async function findGoModule(dir: string, root: string): Promise<{ dir: string; module: string } | null> {
  if (dir !== root && !dir.startsWith(`${root.replace(/\/$/, "")}/`)) return null;
  const module = (await fs.readFile(path.join(dir, "go.mod"), "utf8").catch(() => null))?.match(/^module\s+(\S+)/m)?.[1];
  if (module) return { dir, module };
  const parent = path.posix.dirname(dir);
  return parent === dir ? null : findGoModule(parent, root);
}

/**
 * Workspace-relative folder of a file, as call graph nodes record it: "" at the root, the absolute directory
 * outside the workspace (`/ws/app2` is outside `/ws/app`).
 */
export function workspaceFolder(filePath: string, workspaceRoot: string): string {
  const root = normalizePath(workspaceRoot).replace(/\/$/, "");
  const dir = path.posix.dirname(normalizePath(filePath));
  if (dir === root) return "";
  return dir.startsWith(`${root}/`) ? dir.slice(root.length + 1) : dir;
}

/** Workspace-relative directory of a package of the workspace's Go module; null for stdlib and third-party packages. */
async function goPackageFolder(importPath: string, filePath: string, workspaceRoot: string): Promise<string | null> {
  const root = normalizePath(workspaceRoot);
  const found = await findGoModule(path.posix.dirname(filePath), root);
  if (!found) return null;
  const { dir, module } = found;
  let sub: string | null = null;
  if (importPath === module) sub = "";
  else if (importPath.startsWith(`${module}/`)) sub = importPath.slice(module.length + 1);
  if (sub === null || sub.split("/").includes("..")) return null;
  return normalizePath(path.join(dir, sub)).slice(root.length).replace(/^\//, "");
}

/**
 * `pkg.F()` reaches a function of an imported package, `x.M()` the method of the type `x` is declared with in
 * this package (#499).
 * shortcut: the package name is taken from the import path (alias or last segment), not from the
 * package clause of the imported files, and `replace`/`go.work` redirects are not followed.
 * A receiver this file declares with an unknown or ambiguous type links nowhere.
 * shortcut: a receiver of another package's type (`c mathx.Calc`) or that this file does not declare (a package
 * variable) keeps the by-name match; one of an interface type and a method promoted from an embedded struct link nowhere.
 */
async function goTargets(root: TreeNode, calls: TreeNode[], filePath: string, workspaceRoot: string): Promise<Map<number, string | null>> {
  const targets = new Map<number, string | null>();
  const imports = goImports(root);
  const bare = calls.filter(isBareArgument);
  // shortcut: file-wide, a local `pkg := ...` in one function blocks the package in every function.
  const declared = declaredNames(root, ["var_spec", "const_spec", "parameter_declaration", "short_var_declaration", "range_clause"], ["name", "left"]);
  // A bare passed name is a declaration of this package (the file's folder), unless a local variable holds it.
  const ownFolder = workspaceFolder(filePath, workspaceRoot);
  for (const call of bare) targets.set(call.id, declared.has(call.text) ? null : stub("folder", ownFolder, call.text));
  const declarations: ScopeTypes = {};
  let localTypes: Set<string> | undefined;
  const local = () => localTypes ??= declaredTypeNames(root, ["type_spec"]);
  const used = calls.flatMap((call) => {
    const operand = receiverOf(call, "selector_expression", "field", "operand");
    const importPath = operand?.type === "identifier" ? imports.get(operand.text) : undefined;
    if (operand && importPath !== undefined) return [{ call, operand, importPath }];
    const type = declaredReceiverType(operand, declarations, local, declared);
    // A local variable of unknown or ambiguous type (`x := make()`, rebound) links nowhere, never by name.
    if (type !== undefined) targets.set(call.id, type && stub("folder", ownFolder, call.text, [type]));
    return [];
  });
  const folders = new Map(await Promise.all([...new Set(used.map(({ importPath }) => importPath))]
    .map(async (importPath) => [importPath, await goPackageFolder(importPath, filePath, workspaceRoot)] as const)));
  for (const { call, operand, importPath } of used) {
    const folder = folders.get(importPath) ?? null;
    targets.set(call.id, declared.has(operand.text) || folder === null ? null : stub("folder", folder, call.text));
  }
  return targets;
}

/**
 * Resolve qualified calls of Go, Rust, Java and C# before the AST is freed. A qualifier proven
 * static but unresolvable yields null (no edge); other calls get no entry and keep the extractor's rules.
 */
export async function resolveQualifiedCalls(
  root: TreeNode,
  calls: TreeNode[],
  lang: string,
  filePath: string,
  workspaceRoot: string,
  budget?: OutputBudget,
): Promise<Map<number, string | null>> {
  if (calls.length === 0) return new Map();
  switch (lang) {
    case "go": return goTargets(root, calls, filePath, workspaceRoot);
    case "rust": return rustTargets(root, calls);
    case "java":
    case "csharp": return typeTargets(root, calls, lang, filePath, workspaceRoot, budget);
    default: return new Map();
  }
}

// ---------------------------------------------------------------------------
// Index side
// ---------------------------------------------------------------------------

export interface QualifiedMember { id: string; path: string; folder: string; startLine: number; endLine: number; isExported: number; owner: string }
export interface QualifiedType { path: string; startLine: number; endLine: number; owner: string }

/** File stem a Rust module is declared in: `a.rs` and `a/mod.rs` both declare module `a`. */
function rustModuleName(filePath: string): string {
  const stem = path.posix.basename(filePath).replace(/\.[^.]+$/, "");
  return stem === "mod" ? path.posix.basename(path.posix.dirname(filePath)) : stem;
}

/** The parts of a `@@qualified:` target: lookup mode, container key, member name and C# enclosing scopes. */
export function parseQualifiedTarget(target: string): { mode: Mode; key: string; name: string; owners?: string[] } {
  const [mode, key, name, owners] = JSON.parse(target.slice(QUALIFIED_PREFIX.length)) as [Mode, string, string, string[]?];
  return { mode, key, name, owners };
}

/** Declared types of one file, sorted by start line: a prefix maximum of their ends, and their merged line spans. */
interface FileSpans { starts: number[]; prefixMaxEnd: number[]; merged: Array<[number, number]> }
interface SpanIndex { files: Map<string, FileSpans>; count: number }
interface TypeIndex { all: SpanIndex; byOwner: Map<string, SpanIndex> }
interface MemberGroups { byFolder?: Map<string, QualifiedMember[]>; byModule?: Map<string, QualifiedMember[]>; byPath?: Map<string, number[]> }

// Built once per list: the index reads each (language, name) list once and passes the same array to every stub.
const memberGroups = new WeakMap<readonly QualifiedMember[], MemberGroups>();
const typeIndexes = new WeakMap<readonly QualifiedType[], TypeIndex>();

function groupsOf(members: readonly QualifiedMember[]): MemberGroups {
  let groups = memberGroups.get(members);
  if (!groups) {
    groups = {};
    memberGroups.set(members, groups);
  }
  return groups;
}

function groupBy<T>(items: readonly T[], keysOf: (item: T) => Iterable<string>): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    for (const key of keysOf(item)) {
      const group = groups.get(key);
      if (group) group.push(item);
      else groups.set(key, [item]);
    }
  }
  return groups;
}

function spanIndex(types: readonly QualifiedType[]): SpanIndex {
  const files = new Map<string, FileSpans>();
  for (const [file, group] of groupBy(types, type => [type.path])) {
    const sorted = [...group].sort((a, b) => a.startLine - b.startLine);
    const prefixMaxEnd: number[] = [];
    const merged: Array<[number, number]> = [];
    for (const type of sorted) {
      prefixMaxEnd.push(Math.max(prefixMaxEnd.at(-1) ?? -Infinity, type.endLine));
      const last = merged.at(-1);
      if (last && type.startLine <= last[1]) last[1] = Math.max(last[1], type.endLine);
      else merged.push([type.startLine, type.endLine]);
    }
    files.set(file, { starts: sorted.map(type => type.startLine), prefixMaxEnd, merged });
  }
  return { files, count: types.length };
}

function typeIndexOf(types: readonly QualifiedType[]): TypeIndex {
  let index = typeIndexes.get(types);
  if (!index) {
    const byOwner = new Map([...groupBy(types, type => [type.owner])].map(([owner, group]) => [owner, spanIndex(group)]));
    index = { all: spanIndex(types), byOwner };
    typeIndexes.set(types, index);
  }
  return index;
}

/** First index whose value is at least `value` (`at` gives the sorted values). */
function lowerBound(length: number, value: number, at: (index: number) => number): number {
  let low = 0;
  let high = length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (at(mid) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Whether one type of the file starts at or before the member and ends at or after it. */
function inSpans(spans: FileSpans, member: QualifiedMember): boolean {
  const last = lowerBound(spans.starts.length, member.startLine + 1, index => spans.starts[index]) - 1;
  return last >= 0 && spans.prefixMaxEnd[last] >= member.endLine;
}

/**
 * Candidates a declaring type contains, in their order, walking the smaller side: each candidate against its file's
 * spans, or each merged span against the candidates of its file sorted by start line.
 */
function declaredIn(index: SpanIndex, candidates: readonly QualifiedMember[]): QualifiedMember[] {
  if (candidates.length <= index.count) return candidates.filter(member => {
    const spans = index.files.get(member.path);
    return spans !== undefined && inSpans(spans, member);
  });
  const groups = groupsOf(candidates);
  groups.byPath ??= new Map([...groupBy(candidates.map((_, i) => i), i => [candidates[i].path])]
    .map(([file, positions]) => [file, positions.toSorted((a, b) => candidates[a].startLine - candidates[b].startLine || a - b)]));
  const kept: number[] = [];
  for (const [file, spans] of index.files) {
    const positions = groups.byPath.get(file) ?? [];
    for (const [start, end] of spans.merged) {
      for (let i = lowerBound(positions.length, start, at => candidates[positions[at]].startLine); i < positions.length && candidates[positions[i]].startLine <= end; i++) {
        if (inSpans(spans, candidates[positions[i]])) kept.push(positions[i]);
      }
    }
  }
  return kept.toSorted((a, b) => a - b).map(i => candidates[i]);
}

/**
 * Members a `@@qualified:` stub can reach: those declared by its container; empty when none does.
 * `members` and `types` should return the same array for the same name: their groupings are built once per array.
 */
export function qualifiedCandidates(
  target: string,
  members: (name: string) => readonly QualifiedMember[],
  types: (name: string) => readonly QualifiedType[],
): QualifiedMember[] {
  const { mode, key, name, owners } = parseQualifiedTarget(target);
  // A Go method belongs to its receiver type: a package call (no owner) reaches a function only.
  if (mode === "folder") {
    const all = members(name);
    const groups = groupsOf(all);
    groups.byFolder ??= groupBy(all, member => [`${member.folder}\0${member.owner}`]);
    return groups.byFolder.get(`${key}\0${owners?.[0] ?? ""}`) ?? [];
  }
  // A Rust method belongs to the type of its `impl` block, wherever that block is; a function, to its file's module.
  if (mode === "module") {
    const all = members(name);
    const groups = groupsOf(all);
    groups.byModule ??= groupBy(all, member => new Set(member.owner ? member.owner.split(",") : [rustModuleName(member.path)]));
    return groups.byModule.get(key) ?? [];
  }
  // A type the workspace does not declare (`String`, `List`) has no member: its members are not read.
  const named = types(key);
  if (named.length === 0) return [];
  const index = typeIndexOf(named);
  // C# binds the qualifier in the innermost scope that declares it, never in an outer one too.
  const owner = owners?.find(scope => index.byOwner.has(scope));
  const declaring = owners ? owner !== undefined && index.byOwner.get(owner) : index.all;
  return declaring ? declaredIn(declaring, members(name)) : [];
}

/** A class, function or method of one file, as the index records it. */
export interface FileDeclaration { id: string; name: string; type: string; startLine: number; endLine: number }

/**
 * The method `name` that the only class `className` of a file declares in its own body (#499), for a call on a
 * receiver of that imported class: its last declaration, the one a Python redefinition or a TypeScript overload
 * implementation leaves. Null when the class is missing or declared twice, or holds no such method: an inherited
 * method (base class, mixin) is not looked up, so no other class's homonym is ever picked.
 * shortcut: lines only, so a nested function or class must start on a later line than its container to be told apart.
 */
export function ownedMethod(declarations: FileDeclaration[], className: string, name: string): string | null {
  const classes = declarations.filter(declaration => declaration.type === "class" && declaration.name === className);
  if (classes.length !== 1) return null;
  const [owner] = classes;
  const holds = (outer: FileDeclaration, inner: FileDeclaration) => outer.startLine < inner.startLine && inner.endLine <= outer.endLine;
  // Python methods are recorded as functions; one nested in a method or an inner class is no member of `owner`.
  const members = declarations.filter(member => member.name === name && member.type !== "class" && member !== owner
    && owner.startLine <= member.startLine && member.endLine <= owner.endLine
    && !declarations.some(inner => inner !== owner && inner !== member && holds(inner, member) && owner.startLine <= inner.startLine && inner.endLine <= owner.endLine));
  return members.reduce<FileDeclaration | null>((last, member) => !last || member.startLine > last.startLine ? member : last, null)?.id ?? null;
}
