/**
 * Partial-type merge and base-class walk of the C# attribute check (#925, spec sections 4.5 and 4.6). Pure: `Map`/`Set`
 * over the rows the bulk readers of `decoratorClassIndex.ts` return, no `Database`, no recursion (a 20,000-class chain
 * must not overflow the stack), every loop bounded by a cap or a per-call budget. A result that cannot be proven is
 * `cut`: the caller turns it into `incomplete`, never into `satisfied` or `missing`.
 */
import type { WorkspaceBase, WorkspaceClass, WorkspacePartialMethod } from "./decoratorClassIndex";

/** Same-name candidates joined for one base entry no level of its container resolved (spec B4). */
export const MAX_BASE_FANOUT = 8;
/** Base entries resolved plus candidate nodes joined, per check call (spec B4). */
export const MAX_BASE_EDGE_VISITS = 1_000_000;
/** Parts of one partial type counted; the 65th makes the key unread. */
export const MAX_PARTIAL_PARTS = 64;

/**
 * Framework base classes the check does not read, with the class attributes each one carries and passes on (verified in
 * the ASP.NET Core sources, 2026-12-15): a would-be `missing` whose external bases are all listed stays `missing`
 * unless the required name is one of their attributes. Anything else outside the workspace makes it `incomplete`.
 */
export const CSHARP_KNOWN_FRAMEWORK_BASES: Readonly<Record<string, readonly string[]>> = {
  ControllerBase: ["Controller"],
  Controller: ["Controller"],
  PageModel: ["PageModel"],
  ComponentBase: [],
  object: [],
};

/**
 * Framework class attributes whose `AttributeUsage(Inherited = true)` is verified in dotnet/aspnetcore at commit
 * 0c4e021759958a76df6badf67929582e079b2959 (2026-12-15), all applicable to a class (#925 Q10). A workspace base that
 * carries one of them (a rule G identity) passes it on to every derived class for certain. Dropped: `ProducesDefaultResponseType`
 * (method only, no class form to inherit). `Produces*` is the three real names, never a wildcard.
 * - ApiController: src/Mvc/Mvc.Core/src/ApiControllerAttribute.cs:20
 * - Authorize: src/Security/Authorization/Core/src/AuthorizeAttribute.cs:13
 * - AllowAnonymous: src/Security/Authorization/Core/src/AllowAnonymousAttribute.cs:12
 * - Route: src/Mvc/Mvc.Core/src/RouteAttribute.cs:12
 * - Produces: src/Mvc/Mvc.Core/src/ProducesAttribute.cs:18
 * - ProducesResponseType: src/Mvc/Mvc.Core/src/ProducesResponseTypeAttribute.cs:14
 * - ProducesErrorResponseType: src/Mvc/Mvc.Core/src/ProducesErrorResponseTypeAttribute.cs:18
 */
export const CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES: ReadonlySet<string> = new Set([
  "ApiController",
  "Authorize",
  "AllowAnonymous",
  "Route",
  "Produces",
  "ProducesResponseType",
  "ProducesErrorResponseType",
]);

// ---------------------------------------------------------------------------
// Partial merge (4.5)
// ---------------------------------------------------------------------------

export interface PartialPart {
  path: string;
  line: number;
  col: number;
  inScope: boolean;
  /** The part's file can be checked. */
  clean: boolean;
}

/** All parts of one partial class or method, read once. */
export interface PartialGroup<Row> {
  parts: PartialPart[];
  rows: Row[];
  unread: boolean;
  /** Position key of the first in-scope clean part: where the declaration is reported. */
  report: string | null;
}

export const positionKey = (filePath: string, line: number, col: number) => `${filePath}\0${line}\0${col}`;

export interface PartialInput<Row> {
  /** In-scope parts (S1c rows with a `partialKey`), in (path, line, col) order. */
  scope: readonly { path: string; kind: "class" | "method"; line: number; col: number; partialKey: string }[];
  /** Class parts of the workspace (S2) and method parts (S4); null when not read. */
  classes: readonly WorkspaceClass[] | null;
  methods: readonly WorkspacePartialMethod[] | null;
  /** True when that read was cut (cap, dropped row): every key of the kind is unread. */
  classesUnreliable: boolean;
  methodsUnreliable: boolean;
  scopePaths: ReadonlySet<string>;
  isClean: (filePath: string) => boolean;
  /** The class- or method-target application rows at a part position. */
  rowsAt: (kind: "class" | "method", filePath: string, line: number, col: number) => Row[];
}

function addPart<Row>(groups: Map<string, PartialGroup<Row>>, key: string, kind: "class" | "method", part: PartialPart, input: PartialInput<Row>): void {
  let group = groups.get(key);
  if (!group) {
    group = { parts: [], rows: [], unread: false, report: null };
    groups.set(key, group);
  }
  if (group.parts.length >= MAX_PARTIAL_PARTS) {
    group.unread = true;
    return;
  }
  group.parts.push(part);
  if (!part.inScope || !part.clean) group.unread = true;
  else group.report ??= positionKey(part.path, part.line, part.col);
  group.rows.push(...input.rowsAt(kind, part.path, part.line, part.col));
}

/** One pass over the in-scope parts, the class parts and the method parts: one group per key (never per member). */
export function mergePartials<Row>(input: PartialInput<Row>): { classes: Map<string, PartialGroup<Row>>; methods: Map<string, PartialGroup<Row>> } {
  const classes = new Map<string, PartialGroup<Row>>();
  const methods = new Map<string, PartialGroup<Row>>();
  for (const member of input.scope) {
    addPart(member.kind === "class" ? classes : methods, member.partialKey, member.kind, { path: member.path, line: member.line, col: member.col, inScope: true, clean: input.isClean(member.path) }, input);
  }
  for (const part of input.classes ?? []) {
    if (part.partialKey !== null && !input.scopePaths.has(part.path)) addPart(classes, part.partialKey, "class", { path: part.path, line: part.line, col: part.col, inScope: false, clean: input.isClean(part.path) }, input);
  }
  for (const part of input.methods ?? []) {
    if (!input.scopePaths.has(part.path)) addPart(methods, part.partialKey, "method", { path: part.path, line: part.line, col: part.col, inScope: false, clean: input.isClean(part.path) }, input);
  }
  for (const group of classes.values()) group.unread ||= input.classesUnreliable;
  for (const group of methods.values()) group.unread ||= input.methodsUnreliable || group.parts.length === 1;
  return { classes, methods };
}

// ---------------------------------------------------------------------------
// Base resolution and walk (4.6)
// ---------------------------------------------------------------------------

/** One class of the workspace: its parts (one for a plain class) are one node. */
export interface ClassNode {
  id: string;
  name: string;
  container: string;
  arity: number;
  parts: WorkspaceClass[];
  /** Over `MAX_PARTIAL_PARTS` parts: the node is not fully read. */
  overParts: boolean;
  /** The deepest namespace of any part whose body holds a `using` (#925 U1); null when none. */
  usingNs: string | null;
}

export interface Outcome {
  /** "Ns.Base": the first workspace base on the chain that carries the required name (or a candidate). */
  carries: string | null;
  /** "Ns.Base": the first workspace base on the chain that carries a listed inherited framework attribute matching the requirement (#925 Q10). */
  inherited?: string | null;
  cut: boolean;
  /** The chain reaches a base outside the workspace. */
  external: boolean;
  /** One of those external bases is not in `CSHARP_KNOWN_FRAMEWORK_BASES`. */
  unlisted: boolean;
  /** Simple names of the external bases reached that are in `CSHARP_KNOWN_FRAMEWORK_BASES`. */
  externalNames: string[];
}

interface Resolution {
  nodes: ClassNode[];
  external: boolean;
  cut: boolean;
}

export interface InheritanceOptions {
  /** S2 or S3 was cut, or a row was dropped: nothing about bases can be proved. */
  unreliable: boolean;
  maxEdgeVisits?: number;
}

// `IDisposable`, not `IOException` or `IPAddress`: an acronym after the `I` is a class.
const INTERFACE_NAME = /^I[A-Z][a-z]/;

export function nodeId(part: WorkspaceClass): string {
  return part.partialKey ?? `${part.path}#${part.ordinal}`;
}

export function displayOf(node: ClassNode): string {
  return node.container === "" ? node.name : `${node.container}.${node.name}`;
}

/** The levels a name written in `container` is looked up at: the container, then each enclosing one, then the global namespace. */
function levelsOf(container: string): string[] {
  const levels: string[] = [];
  for (let level = container; level !== ""; level = level.includes(".") ? level.slice(0, level.lastIndexOf(".")) : "") levels.push(level);
  levels.push("");
  return levels;
}

/**
 * The classes `qualifier.name` names from `container`, nearest namespace level first; undefined when none matches. A hit
 * at a level strictly outside `usingNs` is undefined too: a `using` in the body of a deeper namespace is read before it
 * (a type declared at `usingNs` itself still wins over that namespace's usings).
 */
function nearestHit(containers: Map<string, ClassNode[]>, qualifier: string | null, container: string, usingNs: string | null): ClassNode[] | undefined {
  const rooted = qualifier?.startsWith("global::") === true;
  const written = rooted ? (qualifier as string).slice("global::".length) : qualifier;
  for (const level of rooted ? [""] : levelsOf(container)) {
    let wanted = level;
    if (written !== null && written !== "") wanted = level === "" ? written : `${level}.${written}`;
    const hit = containers.get(wanted);
    if (hit) return usingNs !== null && level !== usingNs && (level === "" || usingNs.startsWith(`${level}.`)) ? undefined : hit;
  }
  return undefined;
}

export class InheritanceIndex {
  private readonly nodes = new Map<string, ClassNode>();
  private readonly byName = new Map<string, Map<string, ClassNode[]>>();
  private readonly flat = new Map<string, ClassNode[]>();
  private readonly nodeAt = new Map<string, ClassNode>();
  private readonly basesOfNode = new Map<string, WorkspaceBase[]>();
  private readonly resolutions = new Map<string, Resolution>();
  private visits = 0;
  budgetHit = false;
  /** A base entry matched too many classes to join (`MAX_BASE_FANOUT`): reported like the budget (LIM4). */
  fanoutCut = false;
  /** Nodes expanded and edge work counted, for the complexity probes. */
  expansions = 0;
  /** Name comparisons made while joining external base names: a complexity probe counter. */
  nameMerges = 0;
  get edgeVisits(): number {
    return this.visits;
  }
  private readonly maxVisits: number;
  private readonly unreliable: boolean;

  constructor(classes: readonly WorkspaceClass[], bases: readonly WorkspaceBase[], options: InheritanceOptions) {
    this.maxVisits = options.maxEdgeVisits ?? MAX_BASE_EDGE_VISITS;
    this.unreliable = options.unreliable;
    const partOf = new Map<string, ClassNode>();
    for (const part of classes) {
      const id = nodeId(part);
      let node = this.nodes.get(id);
      if (!node) {
        node = { id, name: part.name, container: part.container, arity: part.arity, parts: [], overParts: false, usingNs: null };
        this.nodes.set(id, node);
        this.indexName(node);
      }
      if (part.usingNs && part.usingNs.length > (node.usingNs?.length ?? 0)) node.usingNs = part.usingNs;
      if (node.parts.length >= MAX_PARTIAL_PARTS) node.overParts = true;
      else node.parts.push(part);
      this.nodeAt.set(positionKey(part.path, part.line, part.col), node);
      partOf.set(`${part.path}\0${part.ordinal}`, node);
    }
    for (const base of bases) {
      const node = partOf.get(`${base.path}\0${base.classOrdinal}`);
      if (!node) continue;
      const list = this.basesOfNode.get(node.id) ?? [];
      list.push(base);
      this.basesOfNode.set(node.id, list);
    }
  }

  private indexName(node: ClassNode): void {
    const key = `${node.name}|${node.arity}`;
    const containers = this.byName.get(key) ?? new Map<string, ClassNode[]>();
    const list = containers.get(node.container) ?? [];
    list.push(node);
    containers.set(node.container, list);
    this.byName.set(key, containers);
    const all = this.flat.get(key) ?? [];
    all.push(node);
    this.flat.set(key, all);
  }

  /** The class node declared at a name position of the workspace, or undefined. */
  classAt(filePath: string, line: number, col: number): ClassNode | undefined {
    return this.nodeAt.get(positionKey(filePath, line, col));
  }

  /** Where a base entry written in a class of `container` points; memoised per (container, qualifier, name, arity). */
  private resolve(ref: WorkspaceBase, container: string, usingNs: string | null): Resolution {
    const key = JSON.stringify([container, usingNs, ref.qualifier, ref.name, ref.arity]);
    const known = this.resolutions.get(key);
    if (known) return known;
    // One for the entry, one per namespace level a nearest-first lookup climbs.
    this.visits += 1 + container.split(".").length;
    const result = this.lookup(ref, container, usingNs);
    if (result.cut) this.fanoutCut = true;
    if (this.visits > this.maxVisits) this.budgetHit = true;
    this.resolutions.set(key, result);
    return result;
  }

  private lookup(ref: WorkspaceBase, container: string, usingNs: string | null): Resolution {
    const key = `${ref.name}|${ref.arity}`;
    const containers = this.byName.get(key);
    const qualifier = ref.qualifier;
    // An alias qualifier (`M::X`) cannot be resolved without the file's directives: named fallback below.
    const aliased = qualifier !== null && qualifier.includes("::") && !qualifier.startsWith("global::");
    const hit = containers && !aliased ? nearestHit(containers, qualifier, container, usingNs) : undefined;
    if (hit) return hit.length > MAX_BASE_FANOUT ? { nodes: [], external: true, cut: true } : { nodes: hit, external: false, cut: false };
    const all = this.flat.get(key) ?? [];
    if (all.length === 0) return { nodes: [], external: true, cut: false };
    // A `using` may have bound the name to one of them, or to a type outside the workspace.
    if (all.length > MAX_BASE_FANOUT) return { nodes: [], external: true, cut: true };
    return { nodes: all, external: true, cut: false };
  }

  /**
   * The walk of `start` for one requirement: `carries(node)` says whether a class carries it (or a candidate).
   * Iterative, memoised by node for this requirement, one `Outcome` per node.
   */
  walker(carries: (node: ClassNode) => boolean, inherits?: (node: ClassNode) => boolean): (start: ClassNode) => Outcome {
    const memo = new Map<string, Outcome | "visiting">();
    const compute = (start: ClassNode): Outcome => this.walk(start, carries, memo, inherits);
    return compute;
  }

  private walk(start: ClassNode, carries: (node: ClassNode) => boolean, memo: Map<string, Outcome | "visiting">, inherits?: (node: ClassNode) => boolean): Outcome {
    const done = memo.get(start.id);
    if (done && done !== "visiting") return done;
    const stack: Frame[] = [this.frame(start)];
    memo.set(start.id, "visiting");
    let last: Outcome = emptyOutcome();
    while (stack.length > 0) {
      const frame = stack.at(-1) as Frame;
      const child = this.advance(frame, carries, memo, inherits);
      if (child === "finished") {
        memo.set(frame.node.id, frame.acc);
        stack.pop();
        last = frame.acc;
        const parent = stack.at(-1);
        if (parent) this.nameMerges += joinOutcome(parent.acc, frame.acc);
      } else if (child !== "continue") {
        memo.set(child.id, "visiting");
        stack.push(this.frame(child));
      }
    }
    return last;
  }

  private frame(node: ClassNode): Frame {
    this.expansions += 1;
    const refs = this.basesOfNode.get(node.id) ?? [];
    const acc = emptyOutcome();
    if (this.unreliable || node.overParts) acc.cut = true;
    return { node, refs, refIndex: 0, pending: [], pendingIndex: 0, acc };
  }

  /** One step of a frame: the next unexpanded child to push, "continue" after a local step, "finished" when nothing is left. */
  private advance(frame: Frame, carries: (node: ClassNode) => boolean, memo: Map<string, Outcome | "visiting">, inherits?: (node: ClassNode) => boolean): ClassNode | "continue" | "finished" {
    if (this.budgetHit || this.unreliable) {
      frame.acc.cut = true;
      return "finished";
    }
    if (frame.pendingIndex < frame.pending.length) return this.takePending(frame, memo);
    if (frame.refIndex >= frame.refs.length) return "finished";
    const ref = frame.refs[frame.refIndex++];
    const resolution = this.resolve(ref, frame.node.container, frame.node.usingNs);
    // Charged on every use, not once per memoised resolution: the candidates are joined at each class that names the base.
    this.visits += resolution.nodes.length;
    if (this.visits > this.maxVisits) this.budgetHit = true;
    frame.acc.cut ||= resolution.cut;
    // Only the first entry of a part can be a class: later entries resolve for `carries` but never set `external`.
    if (resolution.external && ref.ordinal === 0 && !this.isInterfaceName(ref)) markExternal(frame.acc, ref);
    frame.pending = [];
    frame.pendingIndex = 0;
    const unique = !resolution.external && resolution.nodes.length === 1;
    for (const node of resolution.nodes) {
      if (carries(node)) {
        frame.acc.carries ??= displayOf(node);
        // Inherited for certain only from one workspace class: a guessed or ambiguous base is a candidate (incomplete).
        if (unique && inherits?.(node)) frame.acc.inherited ??= displayOf(node);
      } else frame.pending.push(node);
    }
    return "continue";
  }

  /** `IDisposable` with no workspace class of that name: an interface, not a base class. */
  private isInterfaceName(ref: WorkspaceBase): boolean {
    return INTERFACE_NAME.test(ref.name) && !this.flat.has(`${ref.name}|${ref.arity}`);
  }

  private takePending(frame: Frame, memo: Map<string, Outcome | "visiting">): ClassNode | "continue" {
    const node = frame.pending[frame.pendingIndex++];
    const known = memo.get(node.id);
    if (known === "visiting") frame.acc.cut = true;
    else if (known) this.nameMerges += joinOutcome(frame.acc, known);
    else return node;
    return "continue";
  }

  /** The first workspace base of a class (any part), for an `override` that has none carrying the name. */
  firstBase(node: ClassNode): ClassNode | null {
    for (const ref of this.basesOfNode.get(node.id) ?? []) {
      const resolution = this.resolve(ref, node.container, node.usingNs);
      if (!resolution.external && resolution.nodes.length > 0) return resolution.nodes[0];
    }
    return null;
  }
}

interface Frame {
  node: ClassNode;
  refs: WorkspaceBase[];
  refIndex: number;
  pending: ClassNode[];
  pendingIndex: number;
  acc: Outcome;
}

export function emptyOutcome(): Outcome {
  return { carries: null, cut: false, external: false, unlisted: false, externalNames: [] };
}

function markExternal(acc: Outcome, ref: WorkspaceBase): void {
  acc.external = true;
  // Only listed names are kept: the judge reads no other, and an unbounded list makes every join quadratic.
  if (!Object.hasOwn(CSHARP_KNOWN_FRAMEWORK_BASES, ref.name)) acc.unlisted = true;
  else if (!acc.externalNames.includes(ref.name)) acc.externalNames.push(ref.name);
}

function joinOutcome(into: Outcome, from: Outcome): number {
  let comparisons = 0;
  into.carries ??= from.carries;
  into.inherited ??= from.inherited;
  into.cut ||= from.cut;
  into.external ||= from.external;
  into.unlisted ||= from.unlisted;
  for (const name of from.externalNames) {
    comparisons += into.externalNames.length;
    if (!into.externalNames.includes(name)) into.externalNames.push(name);
  }
  return comparisons;
}
