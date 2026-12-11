import type { Node } from "web-tree-sitter";
import { normalizePath } from "../../shared/path";
import type { Dependency, SymbolUse } from "../types";
import type { SiteFilter } from "./csharpProjectScope";
import type { DeclarationSite } from "./declarationIndex";
import { NAMESPACES, TYPE_DECLARATIONS } from "./csharpSymbols";
import {
  assertNesting, chainRootsIn, decodeChain, flattenChain, fileScopedOf, inactiveTest, isChainPart, isChainType, namespaceName, segKey, typeDeclarations, usingParts,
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
}

/** A namespace level of the lookup walk; `depth` is its index in the frame stack. */
interface Frame {
  ns: string;
  dirs: Directives | null;
  depth: number;
}

/** Where a name is looked up from: frames `top..0`, the types around it (innermost first), and whether the level's own directives are ignored. */
interface Ctx {
  top: number;
  skipOwn: boolean;
  enclosing: readonly string[];
}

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

/** The directives of one level: `using A.B;`, `using static T;`, `using U = T;`. */
export function directivesOf(nodes: readonly Node[]): Directives {
  const directives: Directives = { aliases: new Map(), usings: [], statics: [] };
  for (const node of nodes) {
    const using = readUsing(node);
    if (!using) continue;
    if (using.kind === "alias" && using.alias) {
      const chains = chainRootsIn(using.target).map(flattenChain).filter((chain): chain is Chain => chain !== null);
      directives.aliases.set(using.alias, { chains, hasMain: isChainType(using.target.type) });
      continue;
    }
    const chain = flattenChain(using.target);
    if (chain) (using.kind === "static" ? directives.statics : directives.usings).push(chain);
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
  private readonly typeMembers = new Map<string, Set<string>>();
  private readonly localTypes = new Set<string>();
  private readonly typeParams = new Map<string, number>();
  private readonly locals: Array<Set<string>> = [];
  private readonly parents: ParentEntry[] = [];
  private readonly isInactive: (index: number) => boolean;
  private directiveDepth = 0;
  /** Pass 1 sees only the sites of the file's projects (#898); null in pass 2 and for a file no project owns. */
  private narrow: SiteFilter | null;

  constructor(private readonly root: Node, private readonly index: CSharpIndex, private readonly visible: SiteFilter | null = null) {
    this.narrow = visible;
    this.isInactive = inactiveTest(root);
    // `namespace A;` takes the directives written after it.
    const scoped = fileScopedOf(root);
    const global = directivesOf(this.activeUsings(root.namedChildren.filter((child) => !scoped || child.startIndex < scoped.startIndex)));
    workspaceDirectives(index, global);
    this.frames = [{ ns: "", dirs: global, depth: 0 }];
    for (const decl of typeDeclarations(root, this.isInactive)) {
      const full = joinName(decl.scope, decl.key);
      if (decl.fileLocal) this.localTypes.add(full);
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
    const body = node.childForFieldName("body");
    const members = body ? body.namedChildren : followingSiblings(node);
    const dirs = directivesOf(this.activeUsings(members));
    const segments = written ? written.split(".") : [];
    let ns = this.frames.at(-1)?.ns ?? "";
    for (const [i, segment] of segments.entries()) {
      ns = joinName(ns, segment);
      this.frames.push({ ns, dirs: i === segments.length - 1 ? dirs : null, depth: this.frames.length });
    }
    return () => {
      this.frames.length -= segments.length;
    };
  }

  private pushType(node: Node): () => void {
    const name = node.childForFieldName("name")?.text ?? "";
    const params = this.typeParameterNames(node);
    const key = params.length > 0 ? `${name}\`${params.length}` : name;
    this.typeFulls.push(joinName(this.typeFulls.at(-1) ?? this.frames.at(-1)?.ns ?? "", key));
    this.addTypeParams(params);
    return () => {
      this.typeFulls.pop();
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
    const ctx: Ctx = { top: this.frames.length - 1, skipOwn: this.directiveDepth > 0, enclosing: this.typeFulls.toReversed() };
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

  private sitesOf(scope: string, key: string): readonly DeclarationSite[] {
    const sites = this.index.lookup(scope, key);
    const visible = this.narrow;
    return visible === null ? sites : sites.filter((site) => visible(site.file));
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
        if (!entity.local) uses.push(this.display(entity));
        return !entity.local;
      case "ambiguous":
        uses.push(entity.names.join(" | "));
        return false;
      case "external":
        return false;
      default:
        return true;
    }
  }

  private display(entity: { scope: string; key: string }): string {
    return this.index.lookup(entity.scope, entity.key)[0]?.display ?? joinName(entity.scope, entity.key);
  }

  private typeHits(scope: string, keys: readonly string[]): Hit[] {
    const hits: Hit[] = [];
    for (const key of keys) {
      const sites = this.sitesOf(scope, key);
      const local = this.localTypes.has(joinName(scope, key));
      if (sites.length > 0 || local) hits.push({ scope, key, attribute: sites.some((site) => site.attribute), local });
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

  private lookupHead(ctx: Ctx, seg: Seg, nsAllowed: boolean, attribute: boolean, uses: string[]): Entity | null {
    const keys = keysOf(seg, attribute);
    for (const full of ctx.enclosing) {
      const found = this.pick(this.typeHits(full, keys), attribute);
      if (found) return found;
    }
    for (let i = ctx.top; i >= 0; i--) {
      const found = this.frameStep(this.frames[i], i === ctx.top && ctx.skipOwn, seg, keys, nsAllowed, attribute, uses);
      if (found) return found;
    }
    return null;
  }

  /** One namespace level: a namespace, then the types it declares, then its alias, then what its directives import (ADR D5.3). */
  private frameStep(frame: Frame, skipDirectives: boolean, seg: Seg, keys: readonly string[], nsAllowed: boolean, attribute: boolean, uses: string[]): Entity | null {
    if (nsAllowed && seg.arity === 0 && this.index.hasScope(joinName(frame.ns, seg.name))) return { kind: "ns", ns: joinName(frame.ns, seg.name) };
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
    const ns = joinName(scope, seg.name);
    return from.kind === "ns" && seg.arity === 0 && this.index.hasScope(ns) ? { kind: "ns", ns } : null;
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
    const ctx: Ctx = { top: frame.depth, skipOwn: true, enclosing: [] };
    for (const chain of dirs.usings) {
      const { last } = this.bind(ctx, chain, false, true);
      if (last?.kind === "ns") resolved.namespaces.push(last.ns);
    }
    for (const chain of dirs.statics) {
      const { last } = this.bind(ctx, chain, false, false);
      if (last?.kind === "type" && !last.local) resolved.statics.push(joinName(last.scope, last.key));
    }
    return resolved;
  }

  private aliasOf(frame: Frame, name: string): AliasTarget | null {
    const decl = frame.dirs?.aliases.get(name);
    if (!frame.dirs || !decl) return null;
    const resolved = this.resolvedOf(frame, frame.dirs);
    const known = resolved.aliases.get(name);
    if (known) return known;
    const ctx: Ctx = { top: frame.depth, skipOwn: true, enclosing: [] };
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
 * (`MyApp.Repo<T>`, or `A.U | B.U` when ambiguous), sorted by (line, column) of its first use.
 */
export function bindUses(root: Node, filePath: string, index: CSharpIndex, visible: SiteFilter | null = null): Dependency[] {
  assertNesting(root);
  return new Binder(root, index, visible).run(filePath);
}

/**
 * Every use of a workspace type in one tree, not deduplicated, in (line, column) order: the walk `bindUses` deduplicates.
 * `member` is the segment written right after the bound type. Past `MAX_NESTING` the error is `tooDeep`'s.
 */
export function bindSymbolUses(root: Node, index: CSharpIndex, tooDeep: (depth: number) => Error, visible: SiteFilter | null = null): SymbolUse[] {
  assertNesting(root, tooDeep);
  return new Binder(root, index, visible).collect();
}
