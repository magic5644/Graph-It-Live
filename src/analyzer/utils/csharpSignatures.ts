import path from "node:path";
import type { Node, Tree } from "web-tree-sitter";
import { SpiderError, SpiderErrorCode } from "../types";
import { NAMESPACES, TYPE_DECLARATIONS } from "../languages/csharpDeclarations";
import {
  limitError, MAX_CSHARP_ID_CHARS, MAX_CSHARP_SIGNATURE_SOURCE_CHARS, MAX_PARTS_PER_TYPE, OutputBudget,
} from "../languages/csharpLimits";
import { blankConditionals } from "../languages/csharpConditional";
import { parseCSharp, type ParseSource } from "../languages/csharpSignatureParser";
import { assertNesting, inactiveRanges, inactiveTest, MAX_NESTING, modifiersOf, namespaceName } from "../languages/csharpSyntax";
import { ACCESS, accessName, isOnSurface, maskOfModifiers, type CSharpApi, type CSharpMember, type CSharpType } from "./csharpApiModel";
import { hasNoDerived, MEMBER_DECLARATIONS, scanErrors, type ErrorScan } from "./csharpErrorScope";
import { delegateInvoke, implicitConstructor, membersOf, primaryMembers, pushScope, readConstraints, typeParameterList, type Declaring } from "./csharpMembers";
import type { SignatureComparisonResult } from "./signatureTypes";
import { visibleText } from "./skippedFiles";
import { limit, nameOf, tick, type ReadContext } from "./csharpTypeText";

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

/** What the file leaves out, so a clean result is never read as "everything compared". */
function noteTexts(ctx: ReadContext, inactive: number, partials: readonly string[]): string[] {
  const notes: string[] = [];
  if (inactive > 0) notes.push(`Not compared: ${inactive} conditional-compilation (#if) region(s); only code that is active when no symbols are defined was compared`);
  if (partials.length === 1) notes.push(`Not compared: partial type ${partials[0]} may have parts in other files`);
  else if (partials.length > 1) notes.push(`Not compared: ${partials.length} partial types may have parts in other files (first: ${partials.slice(0, 3).join(", ")})`);
  return notes.map((note) => ctx.budget.charge(note));
}

class Walk {
  private readonly byKey = new Map<string, CSharpType>();
  private readonly parts = new Map<string, number>();
  readonly partials: string[] = [];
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
    else if (NAMESPACES.has(type)) this.pushAll(node.childForFieldName("body")?.namedChildren ?? [], joinName(ns, namespaceName(node)), frame, stack);
    else if (type.startsWith("preproc_")) this.pushAll(node.namedChildren, ns, frame, stack);
    else if (TYPE_DECLARATIONS[type]) this.enterType(node, ns, frame, stack);
    else if (frame && MEMBER_DECLARATIONS.has(type)) frame.type.members.push(...membersOf(this.ctx, frame, node));
  }

  /** `namespace A;` holds nothing in the grammar: the declarations that follow it are its. */
  private pushUnit(unit: Node, stack: Item[]): void {
    let ns = "";
    const items: Item[] = [];
    for (const child of unit.namedChildren) {
      if (child.type === "file_scoped_namespace_declaration") ns = namespaceName(child);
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
      key, display: key.replaceAll(/`\d+/g, ""), kind, accessibility: mods.includes("file") ? "file" : accessName(mask), mask, outer: outer?.type.key,
      isStatic: mods.includes("static"), isAbstract: mods.includes("abstract"), isSealed: mods.includes("sealed"),
      isReadonly: mods.includes("readonly"), constraints: readConstraints(ctx, node, names), members: [], line: node.startPosition.row + 1,
    }, mods.includes("partial"));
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
  private merge(type: CSharpType, partial: boolean): CSharpType {
    const existing = this.byKey.get(type.key);
    if (!existing) {
      this.byKey.set(type.key, type);
      if (partial) this.partials.push(type.display);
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
function parseScanned(text: string, source: ParseSource): { tree: Tree; scan: ErrorScan | null; inactive?: number } {
  const first = parseCSharp(text, source);
  let blanked: ReturnType<typeof blankConditionals>;
  try {
    const scan = first.rootNode.hasError ? scanErrors(first.rootNode) : null;
    blanked = scan?.refusal ? blankConditionals(text) : null;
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

/** The size cap of one side (6.1), checked before any other work on it. */
export function assertSourceSize(content: string, filePath: string, rootDir?: string): void {
  if (content.length > MAX_CSHARP_SIGNATURE_SOURCE_CHARS) throw limitError("source size", content.length, MAX_CSHARP_SIGNATURE_SOURCE_CHARS, filePath, rootDir);
}

/** The surface-relevant declarations of one side of a C# file; throws on every input it cannot read completely. */
export function readCSharpApi(content: string, filePath: string, rootDir?: string, side: "old" | "new" = "new", budget = new OutputBudget(filePath, rootDir)): CSharpApi {
  const ctx: ReadContext = { filePath, rootDir, budget, typeParams: new Map(), declared: 0 };
  assertSourceSize(content, filePath, rootDir);
  const shown = visibleText(path.basename(filePath)).slice(0, 512);
  if (content.includes("\0")) throw new SpiderError(`${shown} is binary (NUL bytes), not C# source`, SpiderErrorCode.PARSE_ERROR, { filePath });
  if (content.trim() === "") return { types: [], notes: [] };
  const { tree, scan, inactive } = parseScanned(content.startsWith("﻿") ? content.slice(1) : content, { side, filePath, rootDir });
  try {
    const root = tree.rootNode;
    const notes: string[] = [];
    if (scan) {
      const { refusal, noted } = scan;
      if (refusal) throw new SpiderError(`C# syntax error in ${side} content of ${shown} at line ${refusal.line}: ${refusal.where}`, SpiderErrorCode.PARSE_ERROR, { filePath });
      if (noted.count > 0) notes.push(budget.charge(`Not compared: ${noted.count} syntax error(s) in code outside the public surface (method bodies, initializers, non-public declarations) (first at line ${noted.firstLine} in ${side} content); only declarations were compared`));
    }
    assertNesting(root, (depth) => limitError("nesting", depth, MAX_NESTING, filePath, rootDir));
    const walk = new Walk(ctx, inactiveTest(root));
    const types = walk.run(root);
    notes.push(...noteTexts(ctx, inactive ?? inactiveRanges(root).length, walk.partials));
    return { types, notes };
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

const NOTE_PREFIX = "Not compared: ";

/** A filtered C# result keeps the file's notes: they say what the whole comparison left out. */
export function withFileNotes(all: readonly SignatureComparisonResult[], filtered: SignatureComparisonResult[], filePath: string): SignatureComparisonResult[] {
  const notes = [...new Set(all.flatMap((result) => result.nonBreakingChanges.filter((line) => line.startsWith(NOTE_PREFIX))))];
  const kept = new Set(filtered.flatMap((result) => result.nonBreakingChanges));
  const missing = notes.filter((note) => !kept.has(note));
  if (missing.length === 0) return filtered;
  if (filtered.length === 0) return [{ symbolName: visibleText(path.basename(filePath)).slice(0, 512), hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: missing }];
  const [first, ...rest] = filtered;
  return [{ ...first, nonBreakingChanges: [...first.nonBreakingChanges, ...missing] }, ...rest];
}
