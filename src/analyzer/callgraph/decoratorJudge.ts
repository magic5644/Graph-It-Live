/**
 * Verdicts of the missing-decorator check (#868 steps 7 and 8, #925 spec 4.5 to 4.7). One `Judge` per check call: it
 * holds the per-class facts (one `isMatch` pass per class, shared by every method of it), the lazily read C# class
 * tables and the partial groups. TS/JS declarations take steps 1 to 3 and `missing` only, as before; a C# declaration
 * that would be `missing` is first tried against partial parts, assembly attributes, overrides and workspace bases.
 */
import type { Database } from "sql.js";
import {
  readPartialMethods, readWorkspaceBases, readWorkspaceClasses, type BulkRead, type WorkspaceBase, type WorkspaceClass, type WorkspacePartialMethod,
} from "./decoratorClassIndex";
import {
  CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES, CSHARP_KNOWN_FRAMEWORK_BASES, displayOf, InheritanceIndex, mergePartials, positionKey, type ClassNode, type Outcome, type PartialGroup,
} from "./decoratorInheritance";
import { escapeInvisible, isCsharpRow, relativePath, type IndexedFile, type QueryStyle, type StoredMember, type StoredRow } from "./decoratorQuery";
import { couldBe, isMatch, prefixMatches, type Requirement } from "./decoratorRequirement";
import { CSHARP_ATTRIBUTE_FILE } from "./decoratorTypes";

export type Verdict = "satisfied" | "satisfiedByClass" | "missing" | "incomplete";
export type IncompleteReason = "unresolved-identity" | "partial-part-unread" | "base-class" | "assembly-attribute";

export interface Selection {
  target: "class" | "method";
  required: Requirement;
  inClass: Requirement | undefined;
  publicOnly: boolean;
  classSatisfies: boolean;
  exclusions: readonly string[];
}

export interface Judged {
  member: StoredMember;
  verdict: Verdict;
  candidates: StoredRow[];
  reason?: IncompleteReason;
  /** `base-class`: "Ns.Base"; `assembly-attribute`: the workspace-relative file. At most 256 characters. */
  via?: string;
}

export interface JudgeInput {
  db: Database;
  root: string;
  style: QueryStyle;
  /** Every member of the scope, uncheckable files included (their parts make a partial key unread). */
  members: StoredMember[];
  /** Class and method applications of the workspace, for the languages of the scope. */
  rows: StoredRow[];
  scopeFiles: IndexedFile[];
  unclean: ReadonlySet<string>;
  selection: Selection;
  /** Test seam for `MAX_BASE_EDGE_VISITS`. */
  maxEdgeVisits?: number;
  stats?: CheckStats;
}

/** Work counters of one check call, filled when a caller asks (complexity probes of the spec, section 7). */
export interface CheckStats {
  judgeCalls: number;
  expansions: number;
  edgeVisits: number;
  partialGroups: number;
  nameMerges?: number;
}

export interface JudgeResult {
  judged: Judged[];
  usedExclusions: Set<string>;
  /** Missing C# declarations whose base chain reaches a type outside the workspace (LIM1). */
  externalMissing: number;
  /** Classes left out of the `inClassDecorator` selection that an external base or an assembly attribute may carry it for (LIM2). */
  leftOut: number;
  /** An index read or the base walk hit a cap (LIM4). */
  indexOver: boolean;
}

const MAX_VIA_CHARS = 256;
const shownVia = (value: string) => escapeInvisible(value.length > MAX_VIA_CHARS ? value.slice(0, MAX_VIA_CHARS) : value);

/** The facts of one class, read once whatever the number of its methods (P2). */
interface ClassFacts {
  rows: StoredRow[];
  match: boolean;
  candidates: StoredRow[];
  /** `inClassDecorator`: null = out of the selection; else the candidates that keep it in (empty when proven). */
  selector: StoredRow[] | null;
  /** In the selection only because a workspace base may carry the selector, or its parts are not all read. */
  selectorDoubt: { reason: IncompleteReason; via?: string } | null;
}

const isCsharpPath = (filePath: string) => CSHARP_ATTRIBUTE_FILE.test(filePath);

export class Judge {
  private readonly byPosition = new Map<string, StoredRow[]>();
  private readonly facts = new Map<string, ClassFacts>();
  private readonly classAt = new Map<string, StoredMember>();
  private partialClasses = new Map<string, PartialGroup<StoredRow>>();
  private partialMethods = new Map<string, PartialGroup<StoredRow>>();
  private readonly publicPartialKeys = new Set<string>();
  private classRead: BulkRead<WorkspaceClass> | null = null;
  private baseRead: BulkRead<WorkspaceBase> | null = null;
  private partialRead: BulkRead<WorkspacePartialMethod> | null = null;
  private index: InheritanceIndex | null = null;
  private readonly walkers = new Map<Requirement, (node: ClassNode) => Outcome>();
  private readonly carried = new Map<Requirement, Map<string, boolean>>();
  private readonly inheriting = new Map<Requirement, Map<string, boolean>>();
  private readonly assemblyFiles = new Map<Requirement, string | null>();
  private readonly leftOutClasses = new Set<string>();
  private externalMissing = 0;

  constructor(private readonly input: JudgeInput) {
    for (const row of input.rows) {
      if ((row.target !== "class" && row.target !== "method") || row.declarationLine === null || row.declarationCol === null) continue;
      const key = positionKey(row.path, row.declarationLine, row.declarationCol);
      const list = this.byPosition.get(key);
      if (list) list.push(row);
      else this.byPosition.set(key, [row]);
    }
    for (const member of input.members) if (member.kind === "class" && isCsharpPath(member.path)) this.classAt.set(positionKey(member.path, member.line, member.col), member);
    this.mergeParts();
  }

  // -------------------------------------------------------------------------
  // Partial groups (4.5), read once per call
  // -------------------------------------------------------------------------

  private mergeParts(): void {
    const { members, scopeFiles, unclean } = this.input;
    const scope = members.flatMap((member) => (typeof member.partialKey === "string" ? [{ path: member.path, kind: member.kind, line: member.line, col: member.col, partialKey: member.partialKey }] : []));
    if (scope.length === 0) return;
    const classes = scope.some((part) => part.kind === "class") ? this.classes() : null;
    const methods = scope.some((part) => part.kind === "method") ? this.methodParts() : null;
    const merged = mergePartials<StoredRow>({
      scope, classes: classes?.rows ?? null, methods: methods?.rows ?? null,
      classesUnreliable: classes !== null && (classes.over || classes.dropped), methodsUnreliable: methods !== null && (methods.over || methods.dropped),
      scopePaths: new Set(scopeFiles.map((file) => file.path)), isClean: (filePath) => !unclean.has(filePath),
      rowsAt: (kind, filePath, line, col) => (this.byPosition.get(positionKey(filePath, line, col)) ?? []).filter((row) => row.target === kind),
    });
    this.partialClasses = merged.classes;
    this.partialMethods = merged.methods;
  }

  private classes(): BulkRead<WorkspaceClass> {
    this.classRead ??= readWorkspaceClasses(this.input.db, this.input.root, this.input.style.reindex);
    return this.classRead;
  }

  private methodParts(): BulkRead<WorkspacePartialMethod> {
    this.partialRead ??= readPartialMethods(this.input.db, this.input.root, this.input.style.reindex);
    return this.partialRead;
  }

  private inheritance(): InheritanceIndex {
    if (this.index) return this.index;
    const classes = this.classes();
    this.baseRead ??= readWorkspaceBases(this.input.db, this.input.root, this.input.style.reindex);
    const unreliable = classes.over || classes.dropped || this.baseRead.over || this.baseRead.dropped;
    this.index = new InheritanceIndex(classes.rows, this.baseRead.rows, { unreliable, maxEdgeVisits: this.input.maxEdgeVisits });
    return this.index;
  }

  // -------------------------------------------------------------------------
  // Rows of a member and facts of its class
  // -------------------------------------------------------------------------

  private rowsAt(filePath: string, line: number, col: number, target: "class" | "method"): StoredRow[] {
    return (this.byPosition.get(positionKey(filePath, line, col)) ?? []).filter((row) => row.target === target);
  }

  private groupOf(member: StoredMember): PartialGroup<StoredRow> | undefined {
    if (typeof member.partialKey !== "string") return undefined;
    return (member.kind === "class" ? this.partialClasses : this.partialMethods).get(member.partialKey);
  }

  private ownRows(member: StoredMember): StoredRow[] {
    return this.groupOf(member)?.rows ?? this.rowsAt(member.path, member.line, member.col, member.kind);
  }

  /** The class declaration of a member: itself, or for a method the class row at its class position (C# only; null for TS or an unknown class). */
  private classMemberOf(member: StoredMember): StoredMember | null {
    if (member.kind === "class") return member;
    if (member.classLine === null || member.classCol === null) return null;
    return this.classAt.get(positionKey(member.path, member.classLine, member.classCol)) ?? null;
  }

  private factsOf(member: StoredMember): ClassFacts {
    const classMember = this.classMemberOf(member);
    const classLine = member.kind === "class" ? member.line : member.classLine;
    const classCol = member.kind === "class" ? member.col : member.classCol;
    const key = classMember?.partialKey ?? (classLine === null || classCol === null ? null : positionKey(member.path, classLine, classCol));
    if (key === null) return { rows: [], match: false, candidates: [], selector: this.input.selection.inClass ? null : [], selectorDoubt: null };
    const known = this.facts.get(key);
    if (known) return known;
    const group = classMember ? this.groupOf(classMember) : undefined;
    const rows = group?.rows ?? (classLine === null || classCol === null ? [] : this.rowsAt(member.path, classLine, classCol, "class"));
    const facts = this.buildFacts(rows, member, classMember);
    this.facts.set(key, facts);
    return facts;
  }

  private buildFacts(rows: StoredRow[], member: StoredMember, classMember: StoredMember | null): ClassFacts {
    const { required, inClass } = this.input.selection;
    const { root } = this.input;
    const match = rows.some((row) => isMatch(row, required, root));
    const candidates = match ? [] : rows.filter((row) => couldBe(row, required));
    if (!inClass) return { rows, match, candidates, selector: [], selectorDoubt: null };
    let selector: StoredRow[] | null = null;
    let doubt: ClassFacts["selectorDoubt"] = null;
    if (rows.some((row) => isMatch(row, inClass, root))) selector = [];
    else {
      const maybe = rows.filter((row) => couldBe(row, inClass));
      if (maybe.length > 0) selector = maybe;
      else if (isCsharpPath(member.path) && classMember) ({ selector, doubt } = this.selectorByBases(classMember, inClass));
    }
    return { rows, match, candidates, selector, selectorDoubt: doubt };
  }

  /** A class with no own `inClassDecorator`: in when an unread part or a workspace base may carry it, out (and counted) when an external base or assembly attribute may. */
  private selectorByBases(classMember: StoredMember, inClass: Requirement): { selector: StoredRow[] | null; doubt: ClassFacts["selectorDoubt"] } {
    if (this.groupOf(classMember)?.unread) return { selector: [], doubt: { reason: "partial-part-unread" } };
    const outcome = this.outcomeOf(classMember, inClass);
    if (outcome?.inherited) return { selector: [], doubt: null };
    if (outcome?.carries) return { selector: [], doubt: { reason: "base-class", via: shownVia(outcome.carries) } };
    if (outcome === null || outcome.cut) return { selector: [], doubt: { reason: "base-class" } };
    if (outcome.external || this.assemblyFile(inClass) !== null) this.leftOutClasses.add(classMember.partialKey ?? positionKey(classMember.path, classMember.line, classMember.col));
    return { selector: null, doubt: null };
  }

  // -------------------------------------------------------------------------
  // Base walk and assembly attributes
  // -------------------------------------------------------------------------

  private carriesFor(requirement: Requirement): (node: ClassNode) => boolean {
    const memo = this.carried.get(requirement) ?? new Map<string, boolean>();
    this.carried.set(requirement, memo);
    return (node) => {
      const known = memo.get(node.id);
      if (known !== undefined) return known;
      const { root } = this.input;
      const carries = node.parts.some((part) => this.rowsAt(part.path, part.line, part.col, "class").some((row) => isMatch(row, requirement, root) || couldBe(row, requirement)));
      memo.set(node.id, carries);
      return carries;
    };
  }

  /** A workspace class carries the requirement as a listed framework attribute (rule G identity, `AttributeUsage(Inherited = true)`): derived classes have it for certain (#925 Q10). */
  private inheritsFor(requirement: Requirement): (node: ClassNode) => boolean {
    const memo = this.inheriting.get(requirement) ?? new Map<string, boolean>();
    this.inheriting.set(requirement, memo);
    return (node) => {
      const known = memo.get(node.id);
      if (known !== undefined) return known;
      const { root } = this.input;
      const inherits = node.parts.some((part) => this.rowsAt(part.path, part.line, part.col, "class").some((row) =>
        row.kind === "global" && row.reason === null && row.name !== null && CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES.has(row.name) && isMatch(row, requirement, root)));
      memo.set(node.id, inherits);
      return inherits;
    };
  }

  /** The walk of a class for a requirement; null when the class is not in the class table (never proved). */
  private outcomeOf(classMember: StoredMember, requirement: Requirement): Outcome | null {
    const index = this.inheritance();
    const node = index.classAt(classMember.path, classMember.line, classMember.col);
    if (!node) return null;
    let walk = this.walkers.get(requirement);
    if (!walk) {
      walk = index.walker(this.carriesFor(requirement), this.inheritsFor(requirement));
      this.walkers.set(requirement, walk);
    }
    return walk(node);
  }

  /** The file of the first `[assembly: X]` / `[module: X]` that is, or may be, the requirement; null when none. */
  private assemblyFile(requirement: Requirement): string | null {
    if (this.assemblyFiles.has(requirement)) return this.assemblyFiles.get(requirement) ?? null;
    const { root } = this.input;
    const row = this.input.rows.find((candidate) =>
      isCsharpRow(candidate) && (candidate.target === "assembly" || candidate.target === "module") && (isMatch(candidate, requirement, root) || couldBe(candidate, requirement)));
    const file = row === undefined ? null : relativePath(row.path, root);
    this.assemblyFiles.set(requirement, file);
    return file;
  }

  // -------------------------------------------------------------------------
  // Verdicts
  // -------------------------------------------------------------------------

  /** Step 4 of 4.7 for a C# declaration that would be `missing`: the first reason that applies, or null (it is `missing`). */
  private csharpDoubt(member: StoredMember, facts: ClassFacts): { reason: IncompleteReason; via?: string } | null {
    const { required, classSatisfies } = this.input.selection;
    const classMember = this.classMemberOf(member);
    const walks = member.kind === "class" || classSatisfies;
    if (this.groupOf(member)?.unread || (member.kind === "method" && classSatisfies && classMember && this.groupOf(classMember)?.unread)) return { reason: "partial-part-unread" };
    const assembly = this.assemblyFile(required);
    if (assembly !== null) return { reason: "assembly-attribute", via: shownVia(assembly) };
    if (member.override) return this.overrideDoubt(classMember);
    if (facts.selectorDoubt) return facts.selectorDoubt;
    if (!walks) return null;
    return classMember ? this.baseDoubt(classMember, required) : { reason: "base-class" };
  }

  private overrideDoubt(classMember: StoredMember | null): { reason: IncompleteReason; via?: string } {
    const index = classMember ? this.inheritance() : null;
    const node = classMember ? index?.classAt(classMember.path, classMember.line, classMember.col) : undefined;
    const base = node ? index?.firstBase(node) : null;
    return base ? { reason: "base-class", via: shownVia(displayOf(base)) } : { reason: "base-class" };
  }

  private baseDoubt(classMember: StoredMember, required: Requirement): { reason: IncompleteReason; via?: string } | null {
    const outcome = this.outcomeOf(classMember, required);
    if (outcome === null) return { reason: "base-class" };
    if (outcome.carries) return { reason: "base-class", via: shownVia(outcome.carries) };
    if (outcome.cut) return { reason: "base-class" };
    if (!outcome.external) return null;
    if (outcome.unlisted || this.listedAttributeRequired(outcome, required)) return { reason: "base-class" };
    this.externalMissing += 1;
    return null;
  }

  /** A listed framework base passes on a class attribute of its own: requiring that very name cannot be proved absent. */
  private listedAttributeRequired(outcome: Outcome, required: Requirement): boolean {
    return outcome.externalNames.some((name) => CSHARP_KNOWN_FRAMEWORK_BASES[name]?.some((attribute) => this.nameIs(required, attribute)) === true);
  }

  private nameIs(required: Requirement, attribute: string): boolean {
    if (required.prefix !== null) return prefixMatches(required, attribute, true);
    return required.csharp.name === attribute || required.csharp.last === attribute;
  }

  /** C#: a workspace base carries a listed inherited framework attribute the requirement names (Q10). */
  private inheritedByBase(member: StoredMember): boolean {
    if (!isCsharpPath(member.path)) return false;
    const { required, classSatisfies } = this.input.selection;
    if (member.kind === "method" && !classSatisfies) return false;
    const classMember = member.kind === "class" ? member : this.classMemberOf(member);
    return classMember !== null && Boolean(this.outcomeOf(classMember, required)?.inherited);
  }

  private judge(member: StoredMember, facts: ClassFacts, selector: StoredRow[]): Judged {
    const { required, classSatisfies } = this.input.selection;
    const { root } = this.input;
    if (this.input.stats) this.input.stats.judgeCalls += 1;
    const own = this.ownRows(member);
    if (own.some((row) => isMatch(row, required, root))) return { member, verdict: "satisfied", candidates: [] };
    if (classSatisfies && member.kind === "method" && facts.match) return { member, verdict: "satisfiedByClass", candidates: [] };
    if (this.inheritedByBase(member)) return { member, verdict: member.kind === "method" ? "satisfiedByClass" : "satisfied", candidates: [] };
    const candidates = [
      ...own.filter((row) => couldBe(row, required)),
      ...(classSatisfies && member.kind === "method" ? facts.candidates : []),
      ...selector,
    ];
    if (candidates.length > 0) return { member, verdict: "incomplete", candidates, reason: "unresolved-identity" };
    const doubt = isCsharpPath(member.path) ? this.csharpDoubt(member, facts) : null;
    return doubt ? { member, verdict: "incomplete", candidates: [], ...doubt } : { member, verdict: "missing", candidates: [] };
  }

  /** The declarations `--publicOnly` keeps: TS/JS methods only, C# classes and methods (their default access is `internal`). */
  private visible(member: StoredMember): boolean {
    if (!this.input.selection.publicOnly) return true;
    if (member.kind !== "method" && !isCsharpPath(member.path)) return true;
    if (member.visibility === "public") return true;
    // A partial type is public when any part says so (C# merges the modifiers); an unread group is surfaced, never dropped.
    const group = this.groupOf(member);
    return group !== undefined && (group.unread || this.publicPartialKeys.has(`${member.kind}\0${member.partialKey}`));
  }

  /** Steps 7 and 8: the eligible members of clean files with their verdicts, and the exclusions that left one out. */
  judgeAll(): JudgeResult {
    const { selection, unclean } = this.input;
    const usedExclusions = new Set<string>();
    const judged: Judged[] = [];
    for (const member of this.input.members) {
      if (member.partialKey && member.visibility === "public") this.publicPartialKeys.add(`${member.kind}\0${member.partialKey}`);
    }
    for (const member of this.input.members) {
      if (member.kind !== selection.target || unclean.has(member.path)) continue;
      // An exclusion is used when it names a declaration of the target, even one the other filters leave out.
      const excluded = excludedBy(member, selection.exclusions);
      for (const value of excluded) usedExclusions.add(value);
      if (excluded.length > 0 || !this.visible(member) || !this.isReportSite(member)) continue;
      const facts = this.factsOf(member);
      if (facts.selector !== null) judged.push(this.judge(member, facts, facts.selector));
    }
    const indexOver = this.indexOver();
    const { stats } = this.input;
    if (stats) Object.assign(stats, { expansions: this.index?.expansions ?? 0, edgeVisits: this.index?.edgeVisits ?? 0, nameMerges: this.index?.nameMerges ?? 0, partialGroups: this.partialClasses.size + this.partialMethods.size });
    return { judged, usedExclusions, externalMissing: this.externalMissing, leftOut: this.leftOutClasses.size, indexOver };
  }

  /** A partial key is reported once, on its first in-scope clean part. */
  private isReportSite(member: StoredMember): boolean {
    const group = this.groupOf(member);
    return group === undefined || group.report === positionKey(member.path, member.line, member.col);
  }

  private indexOver(): boolean {
    const reads = [this.classRead, this.baseRead, this.partialRead];
    return reads.some((read) => read !== null && (read.over || read.dropped)) || this.index?.budgetHit === true || this.index?.fanoutCut === true;
  }
}

/** Values of `excludeName` that drop a member: the whole name first, then `Class.method`. */
export function excludedBy(member: StoredMember, exclusions: readonly string[]): string[] {
  return exclusions.filter((value) => {
    if (member.name === value) return true;
    const dot = value.indexOf(".");
    return member.kind === "method" && dot > 0 && member.className === value.slice(0, dot) && member.name === value.slice(dot + 1);
  });
}
