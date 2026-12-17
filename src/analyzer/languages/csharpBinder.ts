import type { Node } from "web-tree-sitter";
import { normalizePath } from "../../shared/path";
import type { Dependency, SymbolUse } from "../types";
import type { SiteFilter } from "./csharpProjectScope";
import type { DeclarationSite } from "./declarationIndex";
import {
  limitError, MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS, MAX_CSHARP_USINGS_PER_FILE, MAX_PARTS_PER_TYPE,
} from "./csharpLimits";
import { NAMESPACES, TYPE_DECLARATIONS } from "./csharpSymbols";
import {
  assertNesting, chainRootsIn, decodeChain, encodeChain, flattenChain, fileScopedOf, inactiveTest, isChainPart, isChainType, namespaceName, segKey, typeDeclarations, usingParts,
  type Chain, type CSharpIndex, type Seg,
} from "./csharpSyntax";

/** What a name binds to. `external`: bound, but to nothing the workspace declares. */
type Entity =
  | { kind: "ns"; ns: string }
  | { kind: "type"; scope: string; key: string; local: boolean }
  | { kind: "ambiguous"; names: string[] }
  | { kind: "external" };

interface AliasDecl {
  chains: Chain[];
  /** The first chain is the alias target itself, not only a type inside it (`List<User>`, `(A, B)`). */
  hasMain: boolean;
}

/** The directives written at one level (compilation unit, namespace body) and what they resolved to, once asked. */
interface Directives {
  aliases: Map<string, AliasDecl>;
  usings: Chain[];
  statics: Chain[];
  resolved?: Resolved;
  /** The same resolved against every project (second pass, #898). */
  resolvedWide?: Resolved;
}

interface AliasTarget {
  head: Entity | null;
  /** Types the alias target names: a file that writes the alias depends on each. */
  uses: string[];
}

interface Resolved {
  namespaces: string[];
  statics: string[];
  aliases: Map<string, AliasTarget>;
  /** Each imported scope (namespaces, then statics) at its first position; set once the level is fully resolved. */
  at?: Map<string, number>;
}

/** A namespace level of the lookup walk; `depth` is its index in the frame stack, `id` names it in the head memo. */
interface Frame {
  ns: string;
  dirs: Directives | null;
  depth: number;
  id: number;
}

/**
 * Where a name is looked up from: frames `top..0`, the first `enclosing` types of the type stack (the innermost is looked
 * at first), and whether the level's own directives are ignored.
 */
interface Ctx {
  top: number;
  skipOwn: boolean;
  enclosing: number;
}

/** What a head lookup gave, and the alias uses it pushed: replayed on a memo hit. */
interface Head {
  entity: Entity | null;
  uses: string[];
}

/** One scope declaring the looked-up key, ranked by the lookup step that reaches it (smaller is looked at first). */
interface Candidate {
  level: number;
  order: number;
  scope: string;
  key: string;
}

/** A lookup step that is not a declared type: a namespace child or an alias of some level. */
interface Blocking {
  level: number;
  resolve: (uses: string[]) => Entity;
}

type LimitError = (what: string, count: number, cap: number) => Error;

interface Hit {
  scope: string;
  key: string;
  attribute: boolean;
  local: boolean;
}

interface Use {
  module: string;
  line: number;
  column: number;
  /** The segment written right after the bound type (`Type.Member`), when the chain goes on past it. */
  member?: string;
}

/** What a bound chain gives: the types it names, where the walk ended, and the segment right after the last bound type. */
interface Bound {
  uses: string[];
  last: Entity | null;
  member?: string;
}

interface ParentEntry {
  type: string;
  start: number;
  undo: (() => void) | null;
}

function followingSiblings(node: Node): Node[] {
  const found: Node[] = [];
  for (let next = node.nextNamedSibling; next; next = next.nextNamedSibling) found.push(next);
  return found;
}

const joinName = (scope: string, name: string): string => (scope ? `${scope}.${name}` : name);

const byCodeUnit = (a: string, b: string): number => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

/** Nodes whose text is never code: comments, strings, preprocessor lines, names of members and of attribute targets. */
const SKIPPED_SUBTREES = new Set([
  "comment", "string_literal", "verbatim_string_literal", "raw_string_literal", "character_literal", "interpolated_string_text",
  "name_equals", "name_colon", "attribute_target_specifier",
]);

const CONDITIONAL = new Set(["preproc_if", "preproc_elif", "preproc_else"]);

/** Parents whose `name` field declares that name. */
const DECLARING_PARENTS = new Set([
  ...Object.keys(TYPE_DECLARATIONS), ...NAMESPACES, "method_declaration", "constructor_declaration", "destructor_declaration",
  "property_declaration", "event_declaration", "enum_member_declaration", "parameter", "local_function_statement", "type_parameter",
  "catch_declaration", "declaration_pattern", "declaration_expression", "tuple_element", "variable_declarator", "using_directive",
]);

/** Parents of a name that can only be a type. */
const TYPE_PARENTS = new Set([
  "type_argument_list", "base_list", "type_constraint", "array_type", "nullable_type", "pointer_type", "ref_type", "tuple_element",
  "typeof_expression", "default_expression", "using_directive", "explicit_interface_specifier", "recursive_pattern",
  "sizeof_expression", "type_pattern", "scoped_type", "declaration_pattern", "attribute",
]);

const MEMBERS_WITH_NAME = new Set(["method_declaration", "property_declaration", "event_declaration", "enum_member_declaration"]);
const DECLARING_NODES = [
  "variable_declarator", "parameter", "declaration_pattern", "declaration_expression", "catch_declaration", "foreach_statement",
  "local_function_statement", "var_pattern",
];
const CONTEXTUAL_KEYWORDS = new Set(["var", "dynamic"]);

/** `FooAttribute` first, then `Foo`: a `[Foo]` applies the attribute class. */
function keysOf(seg: Seg, attribute: boolean): string[] {
  if (!attribute || seg.name.endsWith("Attribute")) return [segKey(seg)];
  return [segKey({ name: `${seg.name}Attribute`, arity: seg.arity }), segKey(seg)];
}

function identifiersIn(node: Node | null): string[] {
  if (!node) return [];
  return (node.type === "identifier" ? [node] : node.descendantsOfType("identifier")).map((identifier) => identifier.text);
}

/** The names a member declares anywhere in it: locals, parameters, pattern and foreach designations, local functions. */
function declaredNames(node: Node): Set<string> {
  const names = new Set<string>();
  for (const declaring of node.descendantsOfType(DECLARING_NODES)) {
    const own = declaring.childForFieldName("name");
    if (declaring.type === "foreach_statement") identifiersIn(declaring.childForFieldName("left")).forEach((name) => names.add(name));
    else if (declaring.type === "var_pattern") identifiersIn(declaring).forEach((name) => names.add(name));
    else if (declaring.type === "variable_declarator") identifiersIn(declaring.namedChild(0)).forEach((name) => names.add(name));
    else if (own) names.add(own.text);
  }
  return names;
}

/** The members a type declares in this file: fields, properties, methods, events, enum members, record parameters. */
function memberNamesOf(decl: Node): Set<string> {
  const names = new Set<string>();
  for (const member of decl.childForFieldName("body")?.namedChildren ?? []) {
    if (MEMBERS_WITH_NAME.has(member.type)) {
      const name = member.childForFieldName("name");
      if (name) names.add(name.text);
    } else if (member.type === "field_declaration" || member.type === "event_field_declaration") {
      for (const declarator of member.descendantsOfType("variable_declarator")) identifiersIn(declarator.namedChild(0)).forEach((name) => names.add(name));
    }
  }
  // Primary constructor parameters (`class R(Db db)`, `record P(int X)`) read as members of the type.
  const primary = decl.namedChildren.find((child) => child.type === "parameter_list");
  for (const parameter of primary?.namedChildren ?? []) {
    const name = parameter.childForFieldName("name");
    if (name) names.add(name.text);
  }
  return names;
}

interface UsingDirective {
  kind: "namespace" | "static" | "alias";
  alias: string | null;
  target: Node;
}

function readUsing(node: Node): UsingDirective | null {
  const { alias, target } = usingParts(node);
  if (!target) return null;
  if (alias) return { kind: "alias", alias: alias.text, target };
  return { kind: node.children.some((child) => child.type === "static") ? "static" : "namespace", alias: null, target };
}

/** Names shown for one ambiguous use; the rest are counted. */
export const MAX_AMBIGUITY_NAMES = 8;
const MORE_LABEL = /^and \d+ more$/;

/** `A.U | B.U`, or the first `MAX_AMBIGUITY_NAMES` names then `and <N> more`: one ambiguous use stays short. */
export function ambiguityLabel(names: readonly string[]): string {
  if (names.length <= MAX_AMBIGUITY_NAMES) return names.join(" | ");
  return [...names.slice(0, MAX_AMBIGUITY_NAMES), `and ${names.length - MAX_AMBIGUITY_NAMES} more`].join(" | ");
}

/** The `and <N> more` part of an ambiguity label: a count, never a type name. */
export function isMoreLabel(name: string): boolean {
  return MORE_LABEL.test(name);
}

/** The number of directives a level keeps: usings, statics, aliases. */
function directiveCount(directives: Directives): number {
  return directives.usings.length + directives.statics.length + directives.aliases.size;
}

/**
 * The directives of one level: `using A.B;`, `using static T;`, `using U = T;`. A chain written twice is kept once
 * (`using A;` and `using @A;` are two chains: they bind differently).
 */
export function directivesOf(nodes: readonly Node[]): Directives {
  const directives: Directives = { aliases: new Map(), usings: [], statics: [] };
  const seen = new Set<string>();
  for (const node of nodes) {
    const using = readUsing(node);
    if (!using) continue;
    if (using.kind === "alias" && using.alias) {
      const chains = chainRootsIn(using.target).map(flattenChain).filter((chain): chain is Chain => chain !== null);
      directives.aliases.set(using.alias, { chains, hasMain: isChainType(using.target.type) });
      continue;
    }
    const chain = flattenChain(using.target);
    const key = chain ? `${using.kind}\u0000${encodeChain(chain)}` : "";
    if (!chain || seen.has(key)) continue;
    seen.add(key);
    (using.kind === "static" ? directives.statics : directives.usings).push(chain);
  }
  return directives;
}

/** Every `global using` of the workspace, as directives of the global level. */
function workspaceDirectives(index: CSharpIndex, into: Directives): void {
  for (const fact of index.workspaceWide()) {
    const chains = fact.chains.map(decodeChain);
    if (fact.kind === "alias" && fact.alias) into.aliases.set(fact.alias, { chains, hasMain: fact.target !== "" });
    else if (chains[0]) (fact.kind === "static" ? into.statics : into.usings).push(chains[0]);
  }
}

/**
 * Binds every use of one tree to the full name of the type it names (ADR-886 D5), in the order C# looks names up. A name no
 * workspace file declares binds to nothing: an external type gives no use. Nothing inside an `ERROR` or missing node binds.
 */
class Binder {
  private readonly uses: Use[] = [];
  private readonly frames: Frame[];
  private readonly typeFulls: string[] = [];
  /** Id of each entry of `typeFulls`, for the head memo. */
  private readonly typeIds: number[] = [];
  /** Full name of an open type -> its index in `typeFulls`; of an open namespace level -> its depth. */
  private readonly typeAt = new Map<string, number>();
  private readonly frameAt = new Map<string, number>();
  private readonly typeMembers = new Map<string, Set<string>>();
  /** Key -> scopes declaring a file-local (`file`) type of that key in this file. */
  private readonly localTypes = new Map<string, Set<string>>();
  /** Head lookups of this pass by context (sec127 C4 3b) and visible sites by mode, scope and key. */
  private readonly heads = new Map<string, Head>();
  private readonly visibleSites = new Map<string, { sites: readonly DeclarationSite[]; attribute: boolean }>();
  private readonly displays = new WeakMap<Entity, string>();
  private nextId = 0;
  private directives = 0;
  private readonly typeParams = new Map<string, number>();
  private readonly locals: Array<Set<string>> = [];
  private readonly parents: ParentEntry[] = [];
  private readonly isInactive: (index: number) => boolean;
  private directiveDepth = 0;
  /** Pass 1 sees only the sites of the file's projects (#898); null in pass 2 and for a file no project owns. */
  private narrow: SiteFilter | null;

  constructor(
    private readonly root: Node,
    private readonly index: CSharpIndex,
    private readonly visible: SiteFilter | null,
    private readonly limit: LimitError,
  ) {
    this.narrow = visible;
    this.isInactive = inactiveTest(root);
    // `namespace A;` takes the directives written after it.
    const scoped = fileScopedOf(root);
    const global = directivesOf(this.activeUsings(root.namedChildren.filter((child) => !scoped || child.startIndex < scoped.startIndex)));
    // Workspace `global using` facts are capped workspace-wide: only what this file writes counts here.
    this.countDirectives(global);
    workspaceDirectives(index, global);
    this.frames = [{ ns: "", dirs: global, depth: 0, id: 0 }];
    this.frameAt.set("", 0);
    for (const decl of typeDeclarations(root, this.isInactive)) {
      const full = joinName(decl.scope, decl.key);
      if (decl.fileLocal) addTo(this.localTypes, decl.key, decl.scope);
      const members = this.typeMembers.get(full) ?? new Set<string>();
      memberNamesOf(decl.node).forEach((name) => members.add(name));
      this.typeMembers.set(full, members);
    }
    this.locals.push(new Set(root.namedChildren.filter((child) => child.type === "global_statement").flatMap((statement) => [...declaredNames(statement)])));
  }

  /** Every use, not deduplicated, sorted by (line, column). */
  collect(): Use[] {
    this.walk();
    return this.uses.toSorted((a, b) => a.line - b.line || a.column - b.column);
  }

  run(filePath: string): Dependency[] {
    const ordered = this.collect();
    const seen = new Set<string>();
    const found: Dependency[] = [];
    for (const use of ordered) {
      if (seen.has(use.module)) continue;
      seen.add(use.module);
      found.push({ path: normalizePath(filePath), type: "import", line: use.line, module: use.module });
    }
    return found;
  }

  /** Distinct directives of every level of the file, summed: past `MAX_CSHARP_USINGS_PER_FILE` the file is refused. */
  private countDirectives(dirs: Directives): void {
    this.directives += directiveCount(dirs);
    if (this.directives > MAX_CSHARP_USINGS_PER_FILE) throw this.limit("using directives", this.directives, MAX_CSHARP_USINGS_PER_FILE);
  }

  private activeUsings(nodes: readonly Node[]): Node[] {
    return nodes.filter((node) => node.type === "using_directive" && !this.isInactive(node.startIndex));
  }

  /** Iterative: nesting depth costs heap, not stack. */
  private walk(): void {
    const cursor = this.root.walk();
    try {
      for (;;) {
        const descend = this.enter(cursor.currentNode, cursor.currentFieldName);
        if (descend && cursor.gotoFirstChild()) continue;
        for (;;) {
          this.parents.pop()?.undo?.();
          if (cursor.gotoNextSibling()) break;
          if (!cursor.gotoParent()) return;
        }
      }
    } finally {
      cursor.delete();
    }
  }

  /** Always pushes one parent entry; `leave` pops it. Returns whether to read the children. */
  private enter(node: Node, field: string | null): boolean {
    const parent = this.parents.at(-1);
    const entry: ParentEntry = { type: node.type, start: node.startIndex, undo: null };
    this.parents.push(entry);
    if (this.isSkipped(node, parent, field)) return false;
    if (NAMESPACES.has(node.type)) {
      const undo = this.pushNamespace(node);
      if (node.type === "file_scoped_namespace_declaration") this.undoWithParent(undo);
      else entry.undo = undo;
    }
    else if (TYPE_DECLARATIONS[node.type]) entry.undo = this.pushType(node);
    else if (node.type === "using_directive") entry.undo = this.pushDirective();
    else if (parent?.type === "declaration_list" && this.typeFulls.length > 0) entry.undo = this.pushMember(node);
    else if (node.type === "local_function_statement") entry.undo = this.pushMember(node);
    else this.bindRoot(node, field, parent);
    return true;
  }

  /** A file-scoped namespace stays in effect until its parent (the file) ends. */
  private undoWithParent(undo: () => void): void {
    const parent = this.parents.at(-2);
    if (!parent) return;
    const before = parent.undo;
    parent.undo = () => {
      undo();
      before?.();
    };
  }

  private isSkipped(node: Node, parent: ParentEntry | undefined, field: string | null): boolean {
    if (SKIPPED_SUBTREES.has(node.type) || (node.type.endsWith("_directive") && node.type !== "using_directive")) return true;
    // Recovery guesses inside an error node; a condition symbol or a region title is no name.
    if (node.type === "ERROR" || node.isMissing || (node.type.startsWith("preproc_") && !CONDITIONAL.has(node.type))) return true;
    if (field === "condition" && parent && CONDITIONAL.has(parent.type)) return true;
    if (field === "name" && parent && NAMESPACES.has(parent.type)) return true;
    return this.isInactive(node.startIndex);
  }

  private pushDirective(): () => void {
    this.directiveDepth++;
    return () => {
      this.directiveDepth--;
    };
  }

  private pushNamespace(node: Node): () => void {
    const written = namespaceName(node);
    const segments = written ? written.split(".") : [];
    let ns = this.frames.at(-1)?.ns ?? "";
    // Checked before any name is built: a long dotted name would otherwise cost its length squared.
    const length = ns.length + (ns && written ? 1 : 0) + written.length;
    if (length > MAX_CSHARP_CONTAINER_CHARS) throw this.limit("namespace length", length, MAX_CSHARP_CONTAINER_CHARS);
    const depth = this.frames.length - 1 + segments.length;
    if (depth > MAX_CSHARP_CONTAINER_SEGMENTS) throw this.limit("namespace segments", depth, MAX_CSHARP_CONTAINER_SEGMENTS);
    const body = node.childForFieldName("body");
    const members = body ? body.namedChildren : followingSiblings(node);
    const dirs = directivesOf(this.activeUsings(members));
    this.countDirectives(dirs);
    const restore: Array<() => void> = [];
    for (const [i, segment] of segments.entries()) {
      ns = joinName(ns, segment);
      restore.push(remember(this.frameAt, ns, this.frames.length));
      this.frames.push({ ns, dirs: i === segments.length - 1 ? dirs : null, depth: this.frames.length, id: ++this.nextId });
    }
    return () => {
      this.frames.length -= segments.length;
      restore.toReversed().forEach((undo) => undo());
    };
  }

  private pushType(node: Node): () => void {
    const name = node.childForFieldName("name")?.text ?? "";
    const params = this.typeParameterNames(node);
    const key = params.length > 0 ? `${name}\`${params.length}` : name;
    const outer = this.typeFulls.at(-1) ?? this.frames.at(-1)?.ns ?? "";
    const length = outer.length + 1 + key.length;
    if (length > MAX_CSHARP_CONTAINER_CHARS) throw this.limit("type name length", length, MAX_CSHARP_CONTAINER_CHARS);
    const full = joinName(outer, key);
    const undo = remember(this.typeAt, full, this.typeFulls.length);
    this.typeFulls.push(full);
    this.typeIds.push(++this.nextId);
    this.addTypeParams(params);
    return () => {
      this.typeFulls.pop();
      this.typeIds.pop();
      undo();
      this.removeTypeParams(params);
    };
  }

  /** A member: its locals and its own type parameters are in effect inside it. */
  private pushMember(node: Node): () => void {
    const params = this.typeParameterNames(node);
    this.addTypeParams(params);
    this.locals.push(declaredNames(node));
    return () => {
      this.locals.pop();
      this.removeTypeParams(params);
    };
  }

  private typeParameterNames(node: Node): string[] {
    const list = node.childForFieldName("type_parameters") ?? node.namedChildren.find((child) => child.type === "type_parameter_list");
    return (list?.namedChildren ?? []).filter((child) => child.type === "type_parameter").map((child) => child.childForFieldName("name")?.text ?? child.text);
  }

  private addTypeParams(names: readonly string[]): void {
    for (const name of names) this.typeParams.set(name, (this.typeParams.get(name) ?? 0) + 1);
  }

  private removeTypeParams(names: readonly string[]): void {
    for (const name of names) this.typeParams.set(name, (this.typeParams.get(name) ?? 1) - 1);
  }

  /** `name` is a member or a local of the enclosing member or types: not a type (ADR D5.1). */
  private isShadowed(name: string): boolean {
    if (this.locals.at(-1)?.has(name)) return true;
    return this.typeFulls.some((full) => this.typeMembers.get(full)?.has(name));
  }

  private bindRoot(node: Node, field: string | null, parent: ParentEntry | undefined): void {
    if (!isChainType(node.type) || isChainPart(parent?.type, field)) return;
    if (this.declares(node, field, parent)) return;
    const chain = flattenChain(node);
    if (!chain) return;
    const head = chain.segs[0];
    const typePosition = this.isTypePosition(node.type, field, parent?.type);
    const named = !chain.qualifier;
    if (named && (this.typeParams.get(head.name) ?? 0) > 0) return;
    if (named && CONTEXTUAL_KEYWORDS.has(head.name) && chain.segs.length === 1) return;
    if (named && !typePosition && this.isShadowed(head.name)) return;
    const ctx: Ctx = { top: this.frames.length - 1, skipOwn: this.directiveDepth > 0, enclosing: this.typeFulls.length };
    const attribute = parent?.type === "attribute" && field === "name";
    const { uses, member: chainMember } = this.bindTwice(ctx, chain, attribute, parent?.type === "using_directive");
    const at = node.startPosition;
    for (const [i, module] of uses.entries()) {
      const member = i === uses.length - 1 ? chainMember : undefined;
      this.uses.push({ module: this.index.intern(module), line: at.row + 1, column: at.column, ...(member ? { member } : {}) });
    }
  }

  private declares(node: Node, field: string | null, parent: ParentEntry | undefined): boolean {
    const type = parent?.type;
    if (!parent || !type) return false;
    if (field === "name" && DECLARING_PARENTS.has(type)) return true;
    if (field === "target" || (field === "left" && type === "foreach_statement") || (field === "parameters" && type === "lambda_expression")) return true;
    if (type === "variable_declarator") return node.startIndex === parent.start;
    if (type === "invocation_expression" && field === "function") return node.type !== "member_access_expression";
    if (type === "assignment_expression" && field === "left") return this.parents.at(-3)?.type === "initializer_expression" && node.type === "identifier";
    return type === "tuple_pattern" || type === "labeled_statement" || type === "goto_statement" || this.isPropertyName(node, parent) || (type === "with_initializer" && node.startIndex === parent.start);
  }

  /** `{ Status: Open }`, `{ A.B: 1 }`: the first part of a property pattern names members. */
  private isPropertyName(node: Node, parent: ParentEntry): boolean {
    return parent.type === "subpattern" && this.parents.at(-3)?.type === "property_pattern_clause" && node.startIndex === parent.start;
  }

  private isTypePosition(nodeType: string, field: string | null, parentType: string | undefined): boolean {
    if (nodeType === "member_access_expression") return false;
    if (nodeType === "qualified_name" || nodeType === "alias_qualified_name" || field === "type") return true;
    if (parentType && TYPE_PARENTS.has(parentType)) return true;
    return field === "right" && (parentType === "as_expression" || parentType === "is_expression");
  }

  // --- lookup ---

  /**
   * Pass 1 looks names up among the file's projects. A name it leaves unbound, and which some file declares, gets pass 2
   * with every project: the edge is real, and the project pair it crosses is an undeclared reference (#898). An
   * ambiguous pass 1 stays ambiguous.
   */
  private bindTwice(ctx: Ctx, chain: Chain, attribute: boolean, lastMayBeNs: boolean): Bound {
    const first = this.bind(ctx, chain, attribute, lastMayBeNs);
    if (this.narrow === null || first.uses.length > 0 || !this.unbound(first.last, chain, attribute)) return first;
    this.narrow = null;
    try {
      return this.bind(ctx, chain, attribute, lastMayBeNs);
    } finally {
      this.narrow = this.visible;
    }
  }

  /** `external` (an alias to a name pass 1 could not bind) always retries; nothing bound retries only for a name some file declares. */
  private unbound(last: Entity | null, chain: Chain, attribute: boolean): boolean {
    if (last?.kind === "external") return true;
    if (last !== null) return false;
    return chain.segs.some((seg) => keysOf(seg, attribute).some((key) => this.index.declaresKey(key)));
  }

  /** The sites of `scope.key` the pass sees and whether one is an attribute class; refuses a type declared past the cap. */
  private sitesOf(scope: string, key: string): { sites: readonly DeclarationSite[]; attribute: boolean } {
    const id = `${this.narrow === null ? "w" : "n"}\u0000${scope}\u0000${key}`;
    const known = this.visibleSites.get(id);
    if (known) return known;
    const all = this.index.lookup(scope, key);
    // Every use of the type fans out to each declaring file (#886): past the cap, no edge rather than files x parts.
    if (all.length > MAX_PARTS_PER_TYPE) throw this.limit("parts of one type", all.length, MAX_PARTS_PER_TYPE);
    const visible = this.narrow;
    const sites = visible === null ? all : all.filter((site) => visible(site.file));
    const found = { sites, attribute: sites.some((site) => site.attribute) };
    this.visibleSites.set(id, found);
    return found;
  }

  /** Binds a written chain: the types it names, in order, and where it ends. */
  private bind(ctx: Ctx, chain: Chain, attribute: boolean, lastMayBeNs: boolean): Bound {
    const uses: string[] = [];
    const lastIndex = chain.segs.length - 1;
    let entity: Entity | null;
    let next: number;
    if (chain.qualifier === "global") {
      [entity, next] = [{ kind: "ns", ns: "" }, 0];
    } else if (chain.qualifier) {
      [entity, next] = [this.namespaceAlias(ctx, chain.qualifier), 0];
    } else {
      [entity, next] = [this.lookupHead(ctx, chain.segs[0], lastIndex > 0 || lastMayBeNs, attribute && lastIndex === 0, uses), 1];
    }
    let from: Entity | null = null;
    for (;;) {
      if (!entity) return { uses, last: null, ...this.memberAfter(from, chain, next) };
      if (!this.note(entity, uses) || next > lastIndex) return { uses, last: entity };
      from = entity;
      entity = this.descend(entity, chain.segs[next], attribute && next === lastIndex);
      next++;
    }
  }

  /**
   * The walk stopped on segment `next - 1`, which nothing bound: when a workspace type was bound right before it, that
   * segment is read as the member written on the type (`Type.Member`). Never typed further: `x.Foo()` has none.
   */
  private memberAfter(from: Entity | null, chain: Chain, next: number): { member?: string } {
    return from?.kind === "type" ? { member: chain.segs[next - 1].name } : {};
  }

  /** Records the type an entity is; false when the walk cannot go on from it. */
  private note(entity: Entity, uses: string[]): boolean {
    switch (entity.kind) {
      case "type":
        if (!entity.local) uses.push(this.displayOnce(entity));
        return !entity.local;
      case "ambiguous":
        uses.push(ambiguityLabel(entity.names));
        return false;
      case "external":
        return false;
      default:
        return true;
    }
  }

  /** `display` of an entity, kept with it: a memoised head entity is noted once per use. */
  private displayOnce(entity: Entity & { kind: "type" }): string {
    let shown = this.displays.get(entity);
    if (shown === undefined) {
      shown = this.display(entity);
      this.displays.set(entity, shown);
    }
    return shown;
  }

  private display(entity: { scope: string; key: string }): string {
    return this.index.lookup(entity.scope, entity.key)[0]?.display ?? joinName(entity.scope, entity.key);
  }

  /** The hit of `scope.key`: a site the pass sees or a file-local type; null when neither (counted in S all the same). */
  private hitOf(scope: string, key: string): Hit | null {
    const local = this.localTypes.get(key)?.has(scope) === true;
    if (!this.index.declaresIn(scope, key)) return local ? { scope, key, attribute: false, local } : null;
    const { sites, attribute } = this.sitesOf(scope, key);
    return sites.length > 0 || local ? { scope, key, attribute, local } : null;
  }

  private typeHits(scope: string, keys: readonly string[]): Hit[] {
    const hits: Hit[] = [];
    for (const key of keys) {
      const hit = this.hitOf(scope, key);
      if (hit) hits.push(hit);
    }
    return hits;
  }

  /** One lookup step's hits: one full name binds, a file-local type shadows the rest, two or more are ambiguous (CS0104, CS1614). */
  private pick(hits: Hit[], attribute: boolean): Entity | null {
    const distinct = [...new Map(hits.map((hit) => [joinName(hit.scope, hit.key), hit])).values()];
    const local = distinct.find((hit) => hit.local);
    if (local) return { kind: "type", scope: local.scope, key: local.key, local: true };
    let chosen: Hit[] = [];
    if (distinct.length === 1) chosen = distinct;
    else if (attribute) chosen = distinct.filter((hit) => hit.attribute);
    if (chosen.length === 1) return { kind: "type", scope: chosen[0].scope, key: chosen[0].key, local: false };
    if (distinct.length === 0) return null;
    return { kind: "ambiguous", names: distinct.map((hit) => this.display(hit)).sort(byCodeUnit) };
  }

  /** The head of a chain, memoised per pass on everything it reads (sec127 C4 3b); the alias uses it pushed are replayed. */
  private lookupHead(ctx: Ctx, seg: Seg, nsAllowed: boolean, attribute: boolean, uses: string[]): Entity | null {
    const enclosingId = ctx.enclosing > 0 ? this.typeIds[ctx.enclosing - 1] : 0;
    const flags = `${Number(ctx.skipOwn)}${Number(nsAllowed)}${Number(attribute)}${this.narrow === null ? "w" : "n"}`;
    const id = `${enclosingId}\u0000${this.frames[ctx.top].id}\u0000${flags}\u0000${seg.arity}\u0000${seg.name}`;
    let head = this.heads.get(id);
    if (!head) {
      const keys = keysOf(seg, attribute);
      const pushed: string[] = [];
      const entity = this.scopesFirst(ctx, keys)
        ? this.lookupScopes(ctx, seg, keys, nsAllowed, attribute, pushed)
        : this.lookupWalk(ctx, seg, keys, nsAllowed, attribute, pushed);
      head = { entity, uses: pushed };
      this.heads.set(id, head);
    }
    uses.push(...head.uses);
    return head.entity;
  }

  /**
   * Min-side (sec127 C4a): visit the scopes declaring the key when they are fewer than the levels a walk visits (types,
   * frames, imports). Both sides give the same entity.
   */
  private scopesFirst(ctx: Ctx, keys: readonly string[]): boolean {
    if (forcedSide !== null) return forcedSide === "scopes";
    let declaring = 0;
    for (const key of keys) declaring += (this.index.scopesOf(key)?.size ?? 0) + (this.localTypes.get(key)?.size ?? 0);
    let walked = ctx.enclosing + ctx.top + 1;
    let importing = 0;
    for (let i = ctx.top; i >= 0; i--) {
      const dirs = this.frames[i].dirs;
      if (!dirs || (i === ctx.top && ctx.skipOwn)) continue;
      const count = dirs.usings.length + dirs.statics.length;
      walked += count;
      if (count > 0) importing++;
    }
    return declaring * (importing + 1) <= walked;
  }

  /** The frame walk: enclosing types (innermost first), then each level from `top` down, step by step (ADR D5.3). */
  private lookupWalk(ctx: Ctx, seg: Seg, keys: readonly string[], nsAllowed: boolean, attribute: boolean, uses: string[]): Entity | null {
    for (let j = ctx.enclosing - 1; j >= 0; j--) {
      const found = this.pick(this.typeHits(this.typeFulls[j], keys), attribute);
      if (found) return found;
    }
    for (let i = ctx.top; i >= 0; i--) {
      const found = this.frameStep(this.frames[i], i === ctx.top && ctx.skipOwn, seg, keys, nsAllowed, attribute, uses);
      if (found) return found;
    }
    return null;
  }

  /**
   * The scopes declaring the key, each ranked by the first step of the walk that reaches it, then visited rank by rank
   * with `pick` per rank, until a namespace child or an alias step comes first.
   */
  private lookupScopes(ctx: Ctx, seg: Seg, keys: readonly string[], nsAllowed: boolean, attribute: boolean, uses: string[]): Entity | null {
    const candidates = this.candidatesOf(ctx, keys);
    const blocking = this.blockingStep(ctx, seg, nsAllowed);
    let i = 0;
    while (i < candidates.length && (blocking === null || candidates[i].level < blocking.level)) {
      const level = candidates[i].level;
      const hits: Hit[] = [];
      for (; i < candidates.length && candidates[i].level === level; i++) {
        const hit = this.hitOf(candidates[i].scope, candidates[i].key);
        if (hit) hits.push(hit);
      }
      const found = this.pick(hits, attribute);
      if (found) return found;
    }
    return blocking ? blocking.resolve(uses) : null;
  }

  /** Every (scope, key) a step of the walk reaches, sorted by step, then by import position and key order as the walk lists them. */
  private candidatesOf(ctx: Ctx, keys: readonly string[]): Candidate[] {
    const imports = this.importLevels(ctx);
    const candidates: Candidate[] = [];
    for (const [k, key] of keys.entries()) {
      for (const scope of this.scopesDeclaring(key)) {
        const rank = this.rankOf(ctx, scope, imports);
        if (rank) candidates.push({ level: rank.level, order: rank.order * keys.length + k, scope, key });
      }
    }
    return candidates.sort((a, b) => a.level - b.level || a.order - b.order);
  }

  /** Scopes of every site of `key` plus those of its file-local types, each once. */
  private scopesDeclaring(key: string): string[] {
    const scopes = [...(this.index.scopesOf(key)?.keys() ?? [])];
    for (const scope of this.localTypes.get(key) ?? []) if (!this.index.declaresIn(scope, key)) scopes.push(scope);
    return scopes;
  }

  /** Levels whose directives import something, from `top` down, each fully resolved: never the own level when skipped. */
  private importLevels(ctx: Ctx): Array<{ depth: number; at: Map<string, number> }> {
    const levels: Array<{ depth: number; at: Map<string, number> }> = [];
    for (let i = ctx.top; i >= 0; i--) {
      const frame = this.frames[i];
      if (!frame.dirs || (i === ctx.top && ctx.skipOwn) || frame.dirs.usings.length + frame.dirs.statics.length === 0) continue;
      const at = this.resolvedOf(frame, frame.dirs).at;
      if (at && at.size > 0) levels.push({ depth: i, at });
    }
    return levels;
  }

  /**
   * The step of the walk that first reaches `scope`: an enclosing type (rank by nesting), else the declared step of its
   * level or the imported step of the deepest level importing it. Each level has four steps: namespace child, declared,
   * alias, imported. Null when no step reaches it.
   */
  private rankOf(ctx: Ctx, scope: string, imports: ReadonlyArray<{ depth: number; at: Map<string, number> }>): { level: number; order: number } | null {
    const type = this.typeAt.get(scope);
    if (type !== undefined && type < ctx.enclosing) return { level: ctx.enclosing - 1 - type, order: 0 };
    const frameLevel = (depth: number, step: number) => ctx.enclosing + (ctx.top - depth) * 4 + step;
    const depth = this.frameAt.get(scope);
    const declared = depth !== undefined && depth <= ctx.top ? frameLevel(depth, 1) : null;
    for (const level of imports) {
      const order = level.at.get(scope);
      if (order === undefined) continue;
      const imported = frameLevel(level.depth, 3);
      return declared !== null && declared < imported ? { level: declared, order: 0 } : { level: imported, order };
    }
    return declared === null ? null : { level: declared, order: 0 };
  }

  /** The first namespace-child or alias step of the walk, from `top` down; null when no level has one. */
  private blockingStep(ctx: Ctx, seg: Seg, nsAllowed: boolean): Blocking | null {
    if (seg.arity !== 0) return null;
    for (let i = ctx.top; i >= 0; i--) {
      const frame = this.frames[i];
      const base = ctx.enclosing + (ctx.top - i) * 4;
      if (nsAllowed && this.index.hasChildScope(frame.ns, seg.name)) {
        return { level: base, resolve: () => ({ kind: "ns", ns: joinName(frame.ns, seg.name) }) };
      }
      if (!(i === ctx.top && ctx.skipOwn) && frame.dirs?.aliases.has(seg.name)) {
        return {
          level: base + 2,
          resolve: (uses) => {
            const alias = this.aliasOf(frame, seg.name);
            uses.push(...(alias?.uses ?? []));
            return alias?.head ?? { kind: "external" };
          },
        };
      }
    }
    return null;
  }

  /** One namespace level: a namespace, then the types it declares, then its alias, then what its directives import (ADR D5.3). */
  private frameStep(frame: Frame, skipDirectives: boolean, seg: Seg, keys: readonly string[], nsAllowed: boolean, attribute: boolean, uses: string[]): Entity | null {
    if (nsAllowed && seg.arity === 0 && this.index.hasChildScope(frame.ns, seg.name)) return { kind: "ns", ns: joinName(frame.ns, seg.name) };
    const declared = this.pick(this.typeHits(frame.ns, keys), attribute);
    if (declared || skipDirectives || !frame.dirs) return declared;
    if (seg.arity === 0) {
      const alias = this.aliasOf(frame, seg.name);
      if (alias) {
        uses.push(...alias.uses);
        return alias.head ?? { kind: "external" };
      }
    }
    const resolved = this.resolvedOf(frame, frame.dirs);
    const imported = [
      ...resolved.namespaces.flatMap((ns) => this.typeHits(ns, keys)),
      ...resolved.statics.flatMap((full) => this.typeHits(full, keys)),
    ];
    return this.pick(imported, attribute);
  }

  private descend(from: Entity, seg: Seg, attribute: boolean): Entity | null {
    let scope: string | null = null;
    if (from.kind === "ns") scope = from.ns;
    else if (from.kind === "type" && !from.local) scope = joinName(from.scope, from.key);
    if (scope === null) return null;
    const found = this.pick(this.typeHits(scope, keysOf(seg, attribute)), attribute);
    if (found) return found;
    return from.kind === "ns" && seg.arity === 0 && this.index.hasChildScope(scope, seg.name) ? { kind: "ns", ns: joinName(scope, seg.name) } : null;
  }

  /** `X::A.T`: `X` is a namespace alias of some level in effect. */
  private namespaceAlias(ctx: Ctx, name: string): Entity | null {
    for (let i = ctx.top; i >= 0; i--) {
      const frame = this.frames[i];
      if (i === ctx.top && ctx.skipOwn) continue;
      const alias = this.aliasOf(frame, name);
      if (alias) return alias.head?.kind === "ns" ? alias.head : null;
    }
    return null;
  }

  private resolvedOf(frame: Frame, dirs: Directives): Resolved {
    const memo = this.narrow === null ? dirs.resolvedWide : dirs.resolved;
    if (memo) return memo;
    const resolved: Resolved = { namespaces: [], statics: [], aliases: new Map() };
    if (this.narrow === null) dirs.resolvedWide = resolved;
    else dirs.resolved = resolved;
    const ctx: Ctx = { top: frame.depth, skipOwn: true, enclosing: 0 };
    for (const chain of dirs.usings) {
      const { last } = this.bind(ctx, chain, false, true);
      if (last?.kind === "ns") resolved.namespaces.push(last.ns);
    }
    for (const chain of dirs.statics) {
      const { last } = this.bind(ctx, chain, false, false);
      if (last?.kind === "type" && !last.local) resolved.statics.push(joinName(last.scope, last.key));
    }
    const at = new Map<string, number>();
    for (const [order, scope] of [...resolved.namespaces, ...resolved.statics].entries()) if (!at.has(scope)) at.set(scope, order);
    resolved.at = at;
    return resolved;
  }

  private aliasOf(frame: Frame, name: string): AliasTarget | null {
    const decl = frame.dirs?.aliases.get(name);
    if (!frame.dirs || !decl) return null;
    const resolved = this.resolvedOf(frame, frame.dirs);
    const known = resolved.aliases.get(name);
    if (known) return known;
    const ctx: Ctx = { top: frame.depth, skipOwn: true, enclosing: 0 };
    const target: AliasTarget = { head: null, uses: [] };
    for (const [i, chain] of decl.chains.entries()) {
      const { uses, last } = this.bind(ctx, chain, false, i === 0);
      target.uses.push(...uses);
      if (i === 0 && decl.hasMain) target.head = last;
    }
    resolved.aliases.set(name, target);
    return target;
  }
}

/**
 * Binds every use of one tree to full type names (D5): one dependency per full name, `module` = the name
 * (`MyApp.Repo<T>`, or `A.U | B.U` when ambiguous), sorted by (line, column) of its first use. A file past a binder cap
 * (`ANALYSIS_LIMIT_EXCEEDED`, named relative to `rootDir`) gives no edge.
 */
export function bindUses(root: Node, filePath: string, index: CSharpIndex, visible: SiteFilter | null = null, rootDir?: string): Dependency[] {
  assertNesting(root);
  return new Binder(root, index, visible, (what, count, cap) => limitError(what, count, cap, filePath, rootDir)).run(filePath);
}

/**
 * Every use of a workspace type in one tree, not deduplicated, in (line, column) order: the walk `bindUses` deduplicates.
 * `member` is the segment written right after the bound type. Past `MAX_NESTING` the error is `tooDeep`'s, past another
 * binder cap `limit`'s.
 */
export function bindSymbolUses(root: Node, index: CSharpIndex, tooDeep: (depth: number) => Error, visible: SiteFilter | null, limit: LimitError): SymbolUse[] {
  assertNesting(root, tooDeep);
  return new Binder(root, index, visible, limit).collect();
}

let forcedSide: "scopes" | "walk" | null = null;
/** Test hook: forces one side of the head lookup (the output is the same on both). */
export function forceLookupSide(side: "scopes" | "walk" | null): void {
  forcedSide = side;
}

/** Sets `map[key]` while a scope is open; the returned undo puts back what it hid. */
function remember(map: Map<string, number>, key: string, value: number): () => void {
  const previous = map.get(key);
  map.set(key, value);
  return () => {
    if (previous === undefined) map.delete(key);
    else map.set(key, previous);
  };
}

function addTo(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(value);
}
