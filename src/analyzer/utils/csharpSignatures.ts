import path from "node:path";
import type { Node, Tree } from "web-tree-sitter";
import { SpiderError, SpiderErrorCode } from "../types";
import { NAMESPACES, TYPE_DECLARATIONS } from "../languages/csharpDeclarations";
import {
  limitError, MAX_CSHARP_BASES_PER_TYPE, MAX_CSHARP_ID_CHARS, MAX_CSHARP_IMPORTS, MAX_CSHARP_SIGNATURE_SOURCE_CHARS, MAX_PARTS_PER_TYPE, OutputBudget,
} from "../languages/csharpLimits";
import { blankConditionals } from "../languages/csharpConditional";
import { parseCSharp, type ParseSource } from "../languages/csharpSignatureParser";
import { assertNesting, inactiveRanges, inactiveTest, MAX_NESTING, modifiersOf, namespaceName } from "../languages/csharpSyntax";
import { ACCESS, accessName, isOnSurface, maskOfModifiers, type CSharpApi, type CSharpMember, type CSharpType } from "./csharpApiModel";
import { hasNoDerived, MEMBER_DECLARATIONS, scanErrors, type ErrorScan } from "./csharpErrorScope";
import { delegateInvoke, implicitConstructor, membersOf, numberEnumMembers, primaryMembers, pushScope, readBases, readConstraints, typeParameterList, type Declaring } from "./csharpMembers";
import type { SignatureComparisonResult } from "./signatureTypes";
import { visibleText } from "./skippedFiles";
import { assertSpan, canonicalText, limit, nameOf, tick, type ReadContext } from "./csharpTypeText";

export type { CSharpApi, CSharpMember, CSharpParam, CSharpType } from "./csharpApiModel";

type Kind = CSharpType["kind"];

/** A declaring type on the walk: where its members go and what they inherit. */
interface Frame extends Declaring {
  type: CSharpType;
}

type Item = { node: Node; ns: string; frame: Frame | null } | { leave: () => void };

const KINDS: Readonly<Record<string, Kind>> = {
  class_declaration: "class", struct_declaration: "struct", interface_declaration: "interface", enum_declaration: "enum",
  record_declaration: "record", delegate_declaration: "delegate",
};

/** `Ns.Outer.Name`2`: the declaring key or namespace, the name and the type parameter count. */
const keyOf = (parent: string, name: string, arity: number): string => {
  const prefix = parent ? `${parent}.` : "";
  return arity > 0 ? `${prefix}${name}\`${arity}` : `${prefix}${name}`;
};

const joinName = (...parts: string[]): string => parts.filter(Boolean).join(".");

function kindOf(node: Node): Kind {
  const kind = KINDS[node.type] ?? "class";
  return kind === "record" && node.children.some((child) => child.type === "struct") ? "record struct" : kind;
}

/** The listed bases; an enum without a base list is `int`, so `enum E` and `enum E : int` are the same type. */
function basesOf(ctx: ReadContext, node: Node, kind: Kind): string[] {
  const bases = readBases(ctx, node);
  return kind === "enum" && bases.length === 0 ? ["int"] : bases;
}

/** What the file leaves out, so a clean result is never read as "everything compared". */
function noteTexts(ctx: ReadContext, inactive: number): string[] {
  if (inactive === 0) return [];
  return [ctx.budget.charge(`Not compared: ${inactive} conditional-compilation (#if) region(s); only code that is active when no symbols are defined was compared`)];
}

/** The note for the partial types of a comparison (those still partial in the new content, or gone from it): parts may sit in other files. */
export function partialNote(displays: readonly string[]): string[] {
  if (displays.length === 1) return [`Not compared: partial type ${displays[0]} may have parts in other files`];
  if (displays.length > 1) return [`Not compared: ${displays.length} partial types may have parts in other files (first: ${displays.slice(0, 3).join(", ")})`];
  return [];
}

class Walk {
  private readonly byKey = new Map<string, CSharpType>();
  private readonly parts = new Map<string, number>();
  private readonly synthetic = new Set<CSharpMember>();
  /** First declaration of each key: where its implicit constructor is read from. */
  private readonly sites = new Map<string, { frame: Frame; node: Node }>();

  constructor(private readonly ctx: ReadContext, private readonly isInactive: (index: number) => boolean) {}

  run(root: Node): CSharpType[] {
    const stack: Item[] = [{ node: root, ns: "", frame: null }];
    for (let item = stack.pop(); item; item = stack.pop()) {
      if ("leave" in item) item.leave();
      else if (!this.isInactive(item.node.startIndex)) this.visit(item.node, item.ns, item.frame, stack);
    }
    return this.finish();
  }

  private visit(node: Node, ns: string, frame: Frame | null, stack: Item[]): void {
    const { type } = node;
    if (type === "compilation_unit") this.pushUnit(node, stack);
    else if (NAMESPACES.has(type)) this.pushAll(node.childForFieldName("body")?.namedChildren ?? [], joinName(ns, this.namespaceOf(node)), frame, stack);
    else if (type.startsWith("preproc_")) this.pushAll(node.namedChildren, ns, frame, stack);
    else if (TYPE_DECLARATIONS[type]) this.enterType(node, ns, frame, stack);
    else if (frame && MEMBER_DECLARATIONS.has(type)) frame.type.members.push(...membersOf(this.ctx, frame, node));
  }

  /** A namespace's dotted name: the span is checked before the text is built, the text is made visible and charged. */
  private namespaceOf(node: Node): string {
    const name = node.childForFieldName("name");
    if (name) assertSpan(this.ctx, name, "name length", MAX_CSHARP_ID_CHARS);
    return this.ctx.budget.charge(visibleText(namespaceName(node)));
  }

  /** `namespace A;` holds nothing in the grammar: the declarations that follow it are its. */
  private pushUnit(unit: Node, stack: Item[]): void {
    let ns = "";
    const items: Item[] = [];
    for (const child of unit.namedChildren) {
      if (child.type === "file_scoped_namespace_declaration") ns = this.namespaceOf(child);
      else items.push({ node: child, ns, frame: null });
    }
    for (const item of items.toReversed()) stack.push(item);
  }

  private pushAll(children: readonly Node[], ns: string, frame: Frame | null, stack: Item[]): void {
    for (const child of children.toReversed()) stack.push({ node: child, ns, frame });
  }

  private enterType(node: Node, ns: string, outer: Frame | null, stack: Item[]): void {
    const nameNode = node.childForFieldName("name");
    if (!nameNode || nameNode.isMissing) return;
    const { ctx } = this;
    tick(ctx);
    const mods = modifiersOf(node);
    const names = typeParameterList(ctx, node);
    const name = nameOf(ctx, nameNode);
    const key = keyOf(outer ? outer.type.key : ns, name, names.length);
    if (key.length > MAX_CSHARP_ID_CHARS) throw limit(ctx, "key length", key.length, MAX_CSHARP_ID_CHARS);
    ctx.budget.charge(key);
    const restore = pushScope(ctx, names, "!", outer?.typeParamCount ?? 0);
    stack.push({ leave: restore });
    const mask = maskOfModifiers(mods, outer ? outer.fallback : ACCESS.internal) & (outer ? outer.base : ACCESS.public);
    const kind = kindOf(node);
    const type = this.merge({
      key, display: key.replaceAll(/`\d+/g, ""), namespace: outer?.type.namespace ?? ns, kind, accessibility: mods.includes("file") ? "file" : accessName(mask), mask, outer: outer?.type.key,
      isStatic: mods.includes("static"), isAbstract: mods.includes("abstract"), isSealed: mods.includes("sealed"),
      isReadonly: mods.includes("readonly"), constraints: readConstraints(ctx, node, names), bases: basesOf(ctx, node, kind), paramNames: names, outerType: outer?.type,
      isPartial: mods.includes("partial"), members: [], line: node.startPosition.row + 1,
    });
    const frame: Frame = {
      type, base: mask, noDerived: hasNoDerived(node, mods),
      fallback: kind === "interface" || kind === "enum" ? ACCESS.public : ACCESS.private,
      isInterface: kind === "interface", typeParamCount: (outer?.typeParamCount ?? 0) + names.length,
    };
    if (!this.sites.has(key)) this.sites.set(key, { frame, node });
    this.addPrimary(frame, node);
    const body = node.childForFieldName("body");
    if (body) this.pushAll(body.namedChildren, ns, frame, stack);
  }

  private addPrimary(frame: Frame, node: Node): void {
    if (frame.type.kind === "delegate") {
      frame.type.members.push(delegateInvoke(this.ctx, frame, node));
      return;
    }
    const list = node.namedChildren.find((child) => child.type === "parameter_list");
    if (!list) return;
    const isRecord = frame.type.kind === "record" || frame.type.kind === "record struct";
    const members = primaryMembers(this.ctx, frame, node, list, isRecord);
    for (const member of members) if (member.kind === "property") this.synthetic.add(member);
    frame.type.members.push(...members);
  }

  /** Partial parts of one key are one type (modifiers unioned, members appended, never `concat`). */
  private merge(type: CSharpType): CSharpType {
    const existing = this.byKey.get(type.key);
    if (!existing) {
      this.byKey.set(type.key, type);
      this.parts.set(type.key, 1);
      return type;
    }
    const count = (this.parts.get(type.key) ?? 1) + 1;
    this.parts.set(type.key, count);
    if (count > MAX_PARTS_PER_TYPE) throw limit(this.ctx, "partial parts", count, MAX_PARTS_PER_TYPE);
    existing.mask |= type.mask;
    existing.accessibility = accessName(existing.mask);
    existing.isStatic ||= type.isStatic;
    existing.isAbstract ||= type.isAbstract;
    existing.isSealed ||= type.isSealed;
    existing.isReadonly ||= type.isReadonly;
    existing.isPartial ||= type.isPartial;
    existing.bases = [...new Set([...existing.bases, ...type.bases])];
    if (existing.bases.length > MAX_CSHARP_BASES_PER_TYPE) throw limit(this.ctx, "bases per type", existing.bases.length, MAX_CSHARP_BASES_PER_TYPE);
    for (const [index, list] of type.constraints.entries()) existing.constraints[index] = [...new Set([...(existing.constraints[index] ?? []), ...list])];
    return existing;
  }

  /**
   * A class without an instance constructor, and a struct without a parameterless one, get a public one (protected when
   * abstract). Static classes, records and primary-constructor types have none. A partial type is read as the file shows it (its note says parts may be elsewhere).
   */
  private addImplicitConstructor(type: CSharpType): void {
    const site = this.sites.get(type.key);
    if (!site || type.isStatic || (type.kind !== "class" && type.kind !== "struct")) return;
    const parameterless = type.kind === "struct";
    if (type.members.some((member) => member.kind === "constructor" && (!parameterless || member.params.length === 0))) return;
    type.members.push(implicitConstructor(this.ctx, site.frame, site.node, type.isAbstract));
  }

  /** A record's positional property is not declared twice: an explicit one in the body wins. */
  private finish(): CSharpType[] {
    for (const type of this.byKey.values()) {
      this.addImplicitConstructor(type);
      if (type.kind === "enum") numberEnumMembers(type.members);
      const declared = new Set(type.members.filter((member) => !this.synthetic.has(member)).map((member) => member.name));
      type.members = type.members.filter((member) => !this.synthetic.has(member) || !declared.has(member.name));
    }
    return [...this.byKey.values()];
  }
}

/**
 * Parses and scans `text`. A refusal in a file with `#if` lines is tried once more with those lines and the branches that
 * are inactive (no symbol defined) blanked, since a directive between a type header and its body is an error of the
 * grammar and the tree then holds no directive node to ask. The caller deletes the returned tree.
 */
function parseScanned(text: string, source: ParseSource, tooDeep: (depth: number) => Error): { tree: Tree; scan: ErrorScan | null; inactive?: number } {
  const first = parseCSharp(text, source);
  let blanked: ReturnType<typeof blankConditionals>;
  try {
    const scan = first.rootNode.hasError ? scanErrors(first.rootNode) : null;
    blanked = scan?.refusal ? blankConditionals(text, tooDeep) : null;
    if (!blanked) return { tree: first, scan };
  } catch (error) {
    first.delete();
    throw error;
  }
  first.delete();
  const second = parseCSharp(blanked.text, source);
  try {
    return { tree: second, scan: scanErrors(second.rootNode), inactive: blanked.inactive };
  } catch (error) {
    second.delete();
    throw error;
  }
}

/** `using X = T;` aliases of the file, namespace-level ones included: one name with two targets is ambiguous (null). */
function readAliases(ctx: ReadContext, root: Node, isInactive: (index: number) => boolean): void {
  const found = new Map<string, string | null>();
  for (const directive of root.descendantsOfType("using_directive")) {
    const name = directive.childForFieldName("name");
    const equals = directive.children.findIndex((child) => child.type === "=");
    const target = equals < 0 ? undefined : directive.children.slice(equals + 1).find((child) => child.type !== "comment" && child.type !== ";");
    if (!name || !target || isInactive(directive.startIndex)) continue;
    tick(ctx);
    const alias = nameOf(ctx, name);
    const text = canonicalText(ctx, target);
    found.set(alias, found.has(alias) && found.get(alias) !== text ? null : text);
  }
  // Applied only now: an alias target never reads another alias.
  for (const [alias, text] of found) ctx.aliases.set(alias, text);
}

/** `using N;` directives (no alias, no `static`) of the file: the namespaces a simple type name may come from. */
function readImports(ctx: ReadContext, root: Node, isInactive: (index: number) => boolean): string[] {
  const imports = new Set<string>();
  for (const directive of root.descendantsOfType("using_directive")) {
    if (isInactive(directive.startIndex) || directive.children.some((child) => child.type === "=" || child.type === "static")) continue;
    const name = directive.namedChildren.find((child) => child.type === "identifier" || child.type === "qualified_name");
    if (!name) continue;
    imports.add(canonicalText(ctx, name));
    if (imports.size > MAX_CSHARP_IMPORTS) throw limit(ctx, "distinct using directives", imports.size, MAX_CSHARP_IMPORTS);
  }
  return [...imports];
}

/** The size cap of one side (6.1), checked before any other work on it. */
export function assertSourceSize(content: string, filePath: string, rootDir?: string): void {
  if (content.length > MAX_CSHARP_SIGNATURE_SOURCE_CHARS) throw limitError("source size", content.length, MAX_CSHARP_SIGNATURE_SOURCE_CHARS, filePath, rootDir);
}

/** The surface-relevant declarations of one side of a C# file; throws on every input it cannot read completely. */
export function readCSharpApi(content: string, filePath: string, rootDir?: string, side: "old" | "new" = "new", budget = new OutputBudget(filePath, rootDir)): CSharpApi {
  const ctx: ReadContext = { filePath, rootDir, budget, typeParams: new Map(), declared: 0, aliases: new Map(), uncertain: new Set() };
  assertSourceSize(content, filePath, rootDir);
  const shown = visibleText(path.basename(filePath)).slice(0, 512);
  const tooDeep = (depth: number): Error => limitError("directive nesting", depth, MAX_NESTING, filePath, rootDir);
  if (content.includes("\0")) throw new SpiderError(`${shown} is binary (NUL bytes), not C# source`, SpiderErrorCode.PARSE_ERROR, { filePath });
  if (content.trim() === "") return { types: [], notes: [], uncertain: new Set(), imports: [] };
  const { tree, scan, inactive } = parseScanned(content.startsWith("\uFEFF") ? content.slice(1) : content, { side, filePath, rootDir }, tooDeep);
  try {
    const root = tree.rootNode;
    const notes: string[] = [];
    if (scan) {
      const { refusal, noted } = scan;
      if (refusal) throw new SpiderError(`C# syntax error in ${side} content of ${shown} at line ${refusal.line}: ${refusal.where}`, SpiderErrorCode.PARSE_ERROR, { filePath });
      if (noted.count > 0) notes.push(budget.charge(`Not compared: ${noted.count} syntax error(s) in code outside the public surface (method bodies, initializers, non-public declarations) (first at line ${noted.firstLine} in ${side} content); only declarations were compared`));
    }
    assertNesting(root, (depth) => limitError("nesting", depth, MAX_NESTING, filePath, rootDir));
    const isInactive = inactiveTest(root, tooDeep);
    readAliases(ctx, root, isInactive);
    const imports = readImports(ctx, root, isInactive);
    const walk = new Walk(ctx, isInactive);
    const types = walk.run(root);
    notes.push(...noteTexts(ctx, inactive ?? inactiveRanges(root, tooDeep).length));
    return { types, notes, uncertain: ctx.uncertain, imports };
  } finally {
    tree.delete();
  }
}

/** Surface types (`Ns.Type`) and, unless `typesOnly`, their surface members (`Ns.Type.Member`): what a `symbolName` filter may name. */
export function csharpDeclaredNames(api: CSharpApi, typesOnly = false): string[] {
  const names = new Set<string>();
  for (const type of api.types) {
    if (!isOnSurface(type.mask)) continue;
    names.add(type.display);
    if (typesOnly) continue;
    for (const member of type.members) if (isOnSurface(member.mask)) names.add(`${type.display}.${member.name}`);
  }
  return [...names];
}

/** Starts every line that says what a comparison left out. */
export const NOTE_PREFIX = "Not compared: ";

/** A filtered C# or Python result keeps the file's notes: they say what the whole comparison left out. */
export function withFileNotes(all: readonly SignatureComparisonResult[], filtered: SignatureComparisonResult[], filePath: string): SignatureComparisonResult[] {
  const notes = [...new Set(all.flatMap((result) => result.nonBreakingChanges.filter((line) => line.startsWith(NOTE_PREFIX))))];
  const kept = new Set(filtered.flatMap((result) => result.nonBreakingChanges));
  const missing = notes.filter((note) => !kept.has(note));
  if (missing.length === 0) return filtered;
  if (filtered.length === 0) return [{ symbolName: visibleText(path.basename(filePath)).slice(0, 512), hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: missing }];
  const [first, ...rest] = filtered;
  return [{ ...first, nonBreakingChanges: [...first.nonBreakingChanges, ...missing] }, ...rest];
}

const displayIndexes = new WeakMap<CSharpApi, Map<string, CSharpType>>();

/**
 * `Ns.Type[.Member]` -> the symbol-graph name `Type[.Member]` (the graph names a symbol without its namespace, a nested type
 * `Outer.Inner`, a generic one without its parameters); a constructor (`Ns.Type..ctor`) maps to the type. Undefined when the
 * type is not in `api`. One map per api, then one lookup per cut of the name at a `.`, from the right.
 */
export function csharpGraphName(api: CSharpApi, symbolName: string): string | undefined {
  return csharpGraphParts(api, symbolName)?.name;
}

/** `csharpGraphName` and the graph name of the declaring type, which a member's consumers are walked from. */
/**
 * `unseen`: a constructor, or a static member (extension methods and `using static` members included), can be called without
 * naming its type, so an empty walk of the type does not prove it has no caller.
 */
export function csharpGraphParts(api: CSharpApi, symbolName: string): { name: string; type: string; display: string; isType: boolean; unseen: boolean } | undefined {
  let index = displayIndexes.get(api);
  if (!index) {
    index = new Map(api.types.map((type) => [type.display, type]));
    displayIndexes.set(api, index);
  }
  const ctor = symbolName.endsWith("..ctor");
  const whole = ctor ? symbolName.slice(0, -".ctor".length - 1) : symbolName;
  for (let cut = whole.length; cut > 0; cut = whole.lastIndexOf(".", cut - 1)) {
    const type = index.get(whole.slice(0, cut));
    if (!type) continue;
    const prefix = type.namespace ? `${type.namespace}.` : "";
    const typeName = type.display.startsWith(prefix) ? type.display.slice(prefix.length) : type.display;
    const member = whole.slice(cut + 1);
    const unseen = ctor || type.isStatic || type.members.some((candidate) => candidate.name === member && candidate.isStatic);
    return { name: member === "" || ctor ? typeName : `${typeName}.${member}`, type: typeName, display: type.display, isType: member === "" && !ctor, unseen };
  }
  return undefined;
}

/** The three notes that say a whole file was only partly compared (not the per-member enum note), by kind; undefined for any other line. */
export function fileNoteKind(line: string): "partial types" | "conditional compilation" | "syntax errors" | undefined {
  if (!line.startsWith(NOTE_PREFIX)) return undefined;
  const text = line.slice(NOTE_PREFIX.length);
  if (/^(?:partial type |\d+ partial types )/.test(text)) return "partial types";
  if (/^\d+ conditional-compilation /.test(text)) return "conditional compilation";
  if (/^\d+ syntax error\(s\) /.test(text)) return "syntax errors";
  return undefined;
}
