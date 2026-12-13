import type { PathResolver } from "@/analyzer/utils/PathResolver";
import type { Node as TreeNode } from "web-tree-sitter";
import type { DeclarationReads } from "@/analyzer/utils/declarations";
import { objectType, type ScopeTypes } from "./receiverTypes";
import { nearestScope, type ScopeKind } from "./scopeIndex";
import { resolveName, returnedReceiverStub, type ChainContext, type ChainMemo } from "./returnedTypes";

/**
 * Call target for a bare Python name with no visible import: it can only be a same-file
 * definition or a builtin, so it never falls back to a workspace-wide name match.
 */
export const LOCAL_ONLY = "@@local-only";

const SCOPES = new Set([
  "function_definition", "lambda", "list_comprehension", "set_comprehension",
  "dictionary_comprehension", "generator_expression",
]);

const SCOPE_KIND: ScopeKind = { types: new Set([...SCOPES, "class_definition"]) };

type Binding = { kind: "symbol"; stub: string | null } | { kind: "module"; path: string | null };
interface Entry { node: TreeNode; scope: TreeNode; binding?: Binding }

function patternNames(node: TreeNode | null): TreeNode[] {
  if (!node) return [];
  switch (node.type) {
    case "identifier":
      return [node];
    case "default_parameter":
    case "typed_default_parameter":
      return patternNames(node.childForFieldName("name"));
    case "typed_parameter":
      return patternNames(node.namedChildren[0] ?? null);
    case "parameters":
    case "lambda_parameters":
    case "tuple_pattern":
    case "list_pattern":
    case "pattern_list":
    case "list_splat_pattern":
    case "dictionary_splat_pattern":
    case "as_pattern_target":
      return node.namedChildren.flatMap(patternNames);
    default:
      return [];
  }
}

/**
 * Scope a name bound by `node` belongs to: the nearest function-like scope, else the module.
 * Null inside a class body: class scope is invisible to nested functions and not modelled.
 */
function scopeOf(node: TreeNode): TreeNode | null {
  const scope = nearestScope(node, SCOPE_KIND);
  if (scope) return scope.type === "class_definition" ? null : scope;
  return node.tree.rootNode;
}

async function resolveModule(resolver: PathResolver, filePath: string, specifier: string): Promise<string | null> {
  const resolved = await resolver.resolve(filePath, specifier).catch(() => null);
  return resolved?.endsWith(".py") ? resolved : null;
}

type Found = Array<[string, TreeNode, Binding]>;

/** `import a`, `import a.b as m`: bindings as [local name, node, binding]. */
async function importBindings(names: TreeNode[], filePath: string, resolver: PathResolver): Promise<Found> {
  const entries = await Promise.all(names.map(async (name): Promise<Found[number] | null> => {
    const alias = name.childForFieldName("alias");
    const dotted = name.type === "aliased_import" ? name.childForFieldName("name") : name;
    if (!dotted) return null;
    // `import a.b` binds only `a` to a package whose attributes are not tracked.
    const tracked = alias || !dotted.text.includes(".");
    const path = tracked ? await resolveModule(resolver, filePath, dotted.text) : null;
    return [alias?.text ?? dotted.text.split(".")[0], alias ?? dotted, { kind: "module", path }];
  }));
  return entries.filter(entry => entry !== null);
}

/** `from m import a as b`: bindings as [local name, node, binding]. */
async function fromImportBindings(statement: TreeNode, specifier: string, filePath: string, resolver: PathResolver): Promise<Found> {
  const modulePromise = resolveModule(resolver, filePath, specifier);
  const entries = await Promise.all(statement.childrenForFieldName("name").map(async (name): Promise<Found[number] | null> => {
    const alias = name.childForFieldName("alias");
    const imported = name.type === "aliased_import" ? name.childForFieldName("name") : name;
    if (!imported) return null;
    // `from pkg import sub` binds a submodule when one exists, otherwise a symbol of `pkg`.
    const [modulePath, submodule] = await Promise.all([
      modulePromise,
      resolveModule(resolver, filePath, specifier.endsWith(".") ? specifier + imported.text : `${specifier}.${imported.text}`),
    ]);
    const binding: Binding = submodule
      ? { kind: "module", path: submodule }
      : { kind: "symbol", stub: modulePath ? `@@import:${JSON.stringify([modulePath, imported.text])}` : null };
    return [alias?.text ?? imported.text, alias ?? imported, binding];
  }));
  return entries.filter(entry => entry !== null);
}

/** Bindings introduced by one `import` / `from ... import` statement. */
async function statementBindings(
  statement: TreeNode,
  filePath: string,
  resolver: PathResolver,
): Promise<{ entries: Found; wildcard: boolean }> {
  if (statement.type === "import_statement") {
    return { entries: await importBindings(statement.childrenForFieldName("name"), filePath, resolver), wildcard: false };
  }
  const specifier = statement.childForFieldName("module_name")?.text;
  const wildcard = statement.namedChildren.some(child => child.type === "wildcard_import");
  return { entries: specifier ? await fromImportBindings(statement, specifier, filePath, resolver) : [], wildcard };
}

function addEntry(bindings: Map<string, Entry[]>, name: string, node: TreeNode, scope: TreeNode | null, binding?: Binding) {
  if (!scope) return;
  const list = bindings.get(name) ?? [];
  list.push({ node, scope, binding });
  bindings.set(name, list);
}

/** Every name a Python file binds, with its scope: imports (resolved) and local definitions (shadows). */
async function collectBindings(root: TreeNode, filePath: string, resolver: PathResolver) {
  const bindings = new Map<string, Entry[]>();
  let wildcard = false;
  const add = (pattern: TreeNode | null, scope: TreeNode | null) => {
    for (const node of patternNames(pattern)) addEntry(bindings, node.text, node, scope);
  };
  const visit = (node: TreeNode) => {
    switch (node.type) {
      case "function_definition":
        add(node.childForFieldName("name"), scopeOf(node));
        add(node.childForFieldName("parameters"), node);
        break;
      case "lambda":
        add(node.childForFieldName("parameters"), node);
        break;
      case "class_definition":
        add(node.childForFieldName("name"), scopeOf(node));
        break;
      case "assignment":
      case "augmented_assignment":
      case "for_statement":
      case "for_in_clause":
        add(node.childForFieldName("left"), scopeOf(node));
        break;
      case "named_expression":
        add(node.childForFieldName("name"), scopeOf(node));
        break;
      case "as_pattern":
        add(node.childForFieldName("alias"), scopeOf(node));
        break;
    }
    node.namedChildren.forEach(visit);
  };
  visit(root);
  // Statements resolve independently; entries are added afterwards in source order.
  const statements = root.descendantsOfType(["import_statement", "import_from_statement"]);
  const results = await Promise.all(statements.map(statement => statementBindings(statement, filePath, resolver)));
  statements.forEach((statement, index) => {
    const scope = scopeOf(statement);
    const found = results[index];
    wildcard ||= found.wildcard;
    for (const [local, node, binding] of found.entries) addEntry(bindings, local, node, scope, binding);
  });
  return { bindings, wildcard };
}

const BINDING_SCOPE_KIND: ScopeKind = { types: SCOPES };

/** Per file: the entries of each name grouped by scope id, and the answers found, keyed `name\0<scope id>`. */
interface VisibleIndex { byScope: Map<string, Map<number, Entry[]>>; found: Map<string, Entry[]> }
const visibleIndexes = new WeakMap<Map<string, Entry[]>, VisibleIndex>();

/**
 * Entries of `name` bound in the innermost scope containing `node`: one when proven, several when ambiguous.
 * The enclosing scopes are walked innermost first and every answer is kept per name and scope, so many calls
 * of one name cost one walk, not one filter of all its bindings per call.
 */
function visibleEntries(bindings: Map<string, Entry[]>, name: string, node: TreeNode): Entry[] {
  let index = visibleIndexes.get(bindings);
  if (!index) {
    index = { byScope: new Map(), found: new Map() };
    visibleIndexes.set(bindings, index);
  }
  let byScope = index.byScope.get(name);
  if (!byScope) {
    byScope = new Map();
    for (const entry of bindings.get(name) ?? []) {
      const inScope = byScope.get(entry.scope.id);
      if (inScope) inScope.push(entry);
      else byScope.set(entry.scope.id, [entry]);
    }
    index.byScope.set(name, byScope);
  }
  const walked: string[] = [];
  let found: Entry[] | undefined;
  let scope = nearestScope(node, BINDING_SCOPE_KIND);
  while (found === undefined) {
    const at = scope ?? node.tree.rootNode;
    const key = `${name}\0${at.id}`;
    found = index.found.get(key);
    if (found !== undefined) break;
    walked.push(key);
    found = byScope.get(at.id) ?? (scope ? undefined : []);
    scope = scope && nearestScope(scope, BINDING_SCOPE_KIND);
  }
  for (const key of walked) index.found.set(key, found);
  return found;
}

/**
 * Resolve Python calls through their import bindings before the AST is freed.
 * An import that cannot be proven yields null (no edge); a bare name with no visible import yields
 * `LOCAL_ONLY`; calls this cannot reason about get no entry and keep the extractor's own rules.
 */
export async function resolvePythonImportCalls(
  root: TreeNode,
  calls: TreeNode[],
  filePath: string,
  resolver: PathResolver,
  /** Annotations of another file (#623); without it, a method called on a returned value keeps the rules below. */
  parse?: ChainContext["parse"],
  /** Shared by the files of one indexing pass; per call by default. */
  reads: DeclarationReads = new Map(),
): Promise<Map<number, string | null>> {
  const { bindings, wildcard } = await collectBindings(root, filePath, resolver);
  const targets = new Map<number, string | null>();
  const declarations: ScopeTypes = {};
  for (const call of calls) {
    const target = callTarget(call, bindings, wildcard, filePath, declarations);
    if (target !== undefined) targets.set(call.id, target);
  }
  // A method called on a returned value (`make().m()`, `B().set_x().build().m()`, #623): only those calls read annotations.
  const chained = parse ? calls.filter(call => call.parent?.type === "attribute" && call.parent.childForFieldName("object")?.type === "call") : [];
  if (parse && chained.length > 0) {
    // The declarations already read for the receivers above (#499) serve the chains.
    const context = returnedChain(root, filePath, { resolver, reads, parse, declarations }, bindings);
    const memo: ChainMemo = new Map();
    const stubs = await Promise.all(chained.map(call => returnedReceiverStub(call, call.parent?.childForFieldName("object"), context, memo)));
    chained.forEach((call, index) => {
      const stub = stubs[index];
      // `C().m()` on a class of this file: the same-file rule (#505) already reaches the method of `C`.
      const constructed = call.parent?.childForFieldName("object")?.childForFieldName("function")?.text;
      if (stub && stub !== `@@import:${JSON.stringify([filePath, call.text, constructed])}`) targets.set(call.id, stub);
    });
  }
  return targets;
}

/** What a file needs to type the values its calls return (#623): a name binds its single visible binding. */
function returnedChain(
  root: TreeNode,
  filePath: string,
  pass: Pick<ChainContext, "resolver" | "reads" | "parse" | "declarations">,
  bindings: Map<string, Entry[]>,
): ChainContext {
  const single = (name: string, node: TreeNode) => {
    const found = visibleEntries(bindings, name, node);
    return found.length === 1 ? found[0] : undefined;
  };
  const context: ChainContext = {
    ...pass, root, filePath, lang: "python",
    bound: (name, node) => {
      const entry = single(name, node);
      // A `def` or `class` of the module, or a `from m import` symbol: anything else binds a value of unknown type.
      if (entry && !entry.binding) return Promise.resolve(entry.scope.id === root.id && TOP_LEVEL_DEFINITIONS.has(entry.node.parent?.type ?? "") ? { filePath, name } : null);
      if (entry?.binding?.kind !== "symbol" || !entry.binding.stub) return Promise.resolve(null);
      const [modulePath, imported] = JSON.parse(entry.binding.stub.slice("@@import:".length)) as [string, string];
      return resolveName(modulePath, imported, context);
    },
    module: (object) => {
      const binding = object.type === "identifier" ? single(object.text, object)?.binding : undefined;
      return binding?.kind === "module" ? binding.path : null;
    },
  };
  return context;
}

const TOP_LEVEL_DEFINITIONS = new Set(["function_definition", "class_definition"]);

/** Target of one call; undefined when the call is left to the extractor's own rules. */
function callTarget(
  call: TreeNode,
  bindings: Map<string, Entry[]>,
  wildcard: boolean,
  filePath: string,
  declarations: ScopeTypes,
): string | null | undefined {
  const parent = call.parent;
  const argument = isArgumentValue(call);
  if (parent?.type === "call" || argument) return bareNameTarget(call, bindings, wildcard, filePath, argument);
  if (parent?.type !== "attribute" || parent.childForFieldName("attribute")?.id !== call.id) return undefined;
  const object = parent.childForFieldName("object");
  const found = object?.type === "identifier" ? visibleEntries(bindings, object.text, object) : [];
  if (found.length > 1) return null;
  const binding = found[0]?.binding;
  if (binding?.kind === "module") return binding.path ? `@@import:${JSON.stringify([binding.path, call.text])}` : null;
  return object ? classMethodTarget(call, object, bindings, declarations) : undefined;
}

/**
 * `@@import:` stub of a method call on a receiver of an imported class (#499): `c.compute()` with `c: Calc`,
 * `Calc().compute()`, `Calc.create()`, aliases included. Undefined, so the extractor's rules apply, when the
 * receiver's type is unproven or the name in scope is no single `from m import Calc` binding.
 */
function classMethodTarget(call: TreeNode, object: TreeNode, bindings: Map<string, Entry[]>, declarations: ScopeTypes): string | undefined {
  const type = objectType(object, declarations);
  const found = type ? visibleEntries(bindings, type, call) : [];
  const binding = found.length === 1 ? found[0].binding : undefined;
  if (binding?.kind !== "symbol" || !binding.stub) return undefined;
  const [modulePath, className] = JSON.parse(binding.stub.slice("@@import:".length)) as [string, string];
  return `@@import:${JSON.stringify([modulePath, call.text, className])}`;
}

/** Target of a bare name, called (`save()`) or passed (`register(save)`), from the bindings in scope. */
function bareNameTarget(call: TreeNode, bindings: Map<string, Entry[]>, wildcard: boolean, filePath: string, argument: boolean): string | null | undefined {
  const found = visibleEntries(bindings, call.text, call);
  if (found.length === 1) return bareTarget(found[0], call.text, filePath);
  if (found.length > 1) return null;
  // `from m import *` may supply any name, so only then is the global fallback kept.
  if (wildcard) return undefined;
  // A passed name bound nowhere (a builtin, an undefined name) links nowhere; a called one may be a same-file def.
  return argument ? null : LOCAL_ONLY;
}

/** `save` in `register(save)` or `register(cb=save)`: a name passed as an argument value. */
function isArgumentValue(node: TreeNode): boolean {
  const parent = node.parent;
  if (node.type !== "identifier" || !parent) return false;
  return parent.type === "argument_list" || (parent.type === "keyword_argument" && parent.childForFieldName("value")?.id === node.id);
}

function bareTarget({ binding, node }: Entry, name: string, filePath: string): string | null {
  if (!binding) return `${filePath}:${name}:${node.startPosition.row}`;
  return binding.kind === "symbol" ? binding.stub : null;
}
