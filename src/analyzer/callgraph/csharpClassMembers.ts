/**
 * C# class and method declarations of one tree (#925, spec section 4.1): the rows the missing-attribute check judges.
 * Pure: one `descendantsOfType` per tree, positions and visibility from the same `siteOf` the attribute rows use, so the
 * join key (path, line, column) cannot drift. A class in a method body is a syntax error in the grammar: no row.
 */
import type { Node as TreeNode } from "web-tree-sitter";
import { TYPE_DECLARATIONS } from "../languages/csharpDeclarations";
import {
  MAX_CSHARP_BASES_PER_TYPE, MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS, MAX_CSHARP_NAME_CHARS, MAX_CSHARP_NAME_SEGMENTS, MAX_CSHARP_NAME_SPAN,
} from "../languages/csharpLimits";
import { flattenChain, leafText } from "../languages/csharpSyntax";
import { MAX_MEMBERS_PER_FILE } from "./decoratorApplications";
import type { ClassMemberRow, CsharpBaseRef, DecoratorApplicationRow } from "./decoratorTypes";
import type { Site } from "./csharpAttributes";
import { csharpContainer, csharpUsingContainers } from "./qualifiedCalls";
import { nearestScope, type ScopeKind } from "./scopeIndex";

export const BASES_TOO_LONG = "base type list too long; not checked";
export const SIGNATURE_TOO_LONG = "partial method signature too long; not checked";
export const TYPE_TOO_DEEP = "type nested too deep; not checked";
/** Longest partial-method signature and stored key (spec B12). */
const MAX_SIGNATURE_CHARS = 1024;
export const MAX_PARTIAL_KEY_CHARS = 2048;
const MEMBER_NODES = ["class_declaration", "record_declaration", "method_declaration"];
const TYPE_KIND: ScopeKind = { types: new Set(Object.keys(TYPE_DECLARATIONS)) };
const PARAMETER_MODIFIERS = new Set(["ref", "out", "in", "params", "this", "scoped", "readonly"]);

/** What the member walk found besides rows: each flag becomes one `parseError` reason of the file. */
export interface ClassMemberExtraction {
  members: ClassMemberRow[];
  tooMany: boolean;
  basesTooLong: boolean;
  signatureTooLong: boolean;
  tooDeep: boolean;
  /** Members skipped in an inactive `#if` branch. */
  skipped: number;
}

/** `class` and `record`/`record class`; a `record struct` is a `record_declaration` with a `struct` token (no `record_struct_declaration` exists in grammar 0.24). */
export function isEligibleClass(node: TreeNode): boolean {
  if (node.type === "class_declaration") return true;
  return node.type === "record_declaration" && !node.children.some((child) => child.type === "struct");
}

function arityOf(node: TreeNode): number {
  const list = node.childForFieldName("type_parameters") ?? node.namedChildren.find((child) => child.type === "type_parameter_list");
  return list ? list.namedChildren.filter((child) => child.type === "type_parameter").length : 0;
}

const stripAt = (text: string) => (text.startsWith("@") ? text.slice(1) : text);

/** One base entry from a type node; null when the entry is no type (argument list, comment). `tooLong` when a cap is passed. */
function baseOf(node: TreeNode, source: string): CsharpBaseRef | "too-long" | null {
  if (node.type === "argument_list" || node.type === "comment") return null;
  if (node.endIndex - node.startIndex > MAX_CSHARP_NAME_SPAN) return "too-long";
  const type = node.type === "primary_constructor_base_type" ? node.childForFieldName("type") ?? node.namedChild(0) : node;
  const chain = type ? flattenChain(type) : null;
  if (!type || !chain) return { qualifier: null, name: source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + MAX_CSHARP_NAME_CHARS)), arity: 0 };
  if (chain.segs.length > MAX_CSHARP_NAME_SEGMENTS) return "too-long";
  const last = chain.segs[chain.segs.length - 1];
  const name = stripAt(last.name);
  const prefix = chain.qualifier === null ? "" : `${chain.qualifier}::`;
  const qualifier = prefix + chain.segs.slice(0, -1).map((seg) => stripAt(seg.name)).join(".");
  if (name.length > MAX_CSHARP_NAME_CHARS || qualifier.length > MAX_CSHARP_NAME_CHARS) return "too-long";
  return { qualifier: qualifier === "" ? null : qualifier, name, arity: last.arity };
}

/** The base list of a class in source order; null when over its caps. */
function basesOf(node: TreeNode, source: string): CsharpBaseRef[] | null {
  const list = node.namedChildren.find((child) => child.type === "base_list");
  if (!list) return [];
  const bases: CsharpBaseRef[] = [];
  for (const child of list.namedChildren) {
    const base = baseOf(child, source);
    if (base === null) continue;
    if (base === "too-long" || bases.length >= MAX_CSHARP_BASES_PER_TYPE) return null;
    bases.push(base);
  }
  return bases;
}

/** One parameter as modifiers plus type: a `parameter` node, or the loose nodes the grammar leaves for `params T[] x`. */
function parameterOf(group: readonly TreeNode[]): string | null {
  const [first] = group;
  const node = group.length === 1 && first.type === "parameter" ? first : null;
  const parts = node ? node.children : group;
  const modifiers = parts.filter((child) => child.type === "modifier" || PARAMETER_MODIFIERS.has(child.type)).map((child) => child.text);
  const lastNamed = parts.findLast((child) => child.isNamed);
  const typed = node?.childForFieldName("type") ?? parts.find((child) => child.isNamed && !["modifier", "attribute_list", "comment", "equals_value_clause"].includes(child.type) && !(child.type === "identifier" && child === lastNamed));
  const text = typed ? leafText(typed, MAX_SIGNATURE_CHARS) : "";
  return text === null ? null : `${modifiers.join(" ")}:${text}`;
}

/** Parameters in order: modifiers as written plus the type without whitespace, names omitted; null over its cap. */
function signatureOf(method: TreeNode): string | null {
  const list = method.childForFieldName("parameters") ?? method.namedChildren.find((child) => child.type === "parameter_list");
  let current: TreeNode[] = [];
  const groups: TreeNode[][] = [current];
  for (const child of list?.children ?? []) {
    if (child.type === ",") {
      current = [];
      groups.push(current);
    } else if (child.type !== "(" && child.type !== ")" && child.type !== "comment") current.push(child);
  }
  const parts: string[] = [];
  let length = 0;
  for (const group of groups) {
    if (group.length === 0) continue;
    const part = parameterOf(group);
    length += (part?.length ?? MAX_SIGNATURE_CHARS) + 1;
    if (part === null || length > MAX_SIGNATURE_CHARS) return null;
    parts.push(part);
  }
  return parts.join(",");
}

/** The site of a declaration node (`siteOf` of `csharpAttributes.ts`, injected: that file imports this one). */
export type SiteOf = (node: TreeNode) => Site;

interface ClassInfo {
  container: string;
  arity: number;
}

/**
 * The deepest namespace of `container` (itself included) whose body holds a `using`; null when none. Usings not read
 * (`null`) give `container` itself, so no outer-level base is ever certain.
 */
function usingNamespaceOf(container: string, usings: ReadonlySet<string> | null): string | null {
  if (usings === null) return container === "" ? null : container;
  if (usings.size === 0) return null;
  for (let level = container; level !== ""; level = level.includes(".") ? level.slice(0, level.lastIndexOf(".")) : "") if (usings.has(level)) return level;
  return null;
}

function containerFits(container: string): boolean {
  return container.length <= MAX_CSHARP_CONTAINER_CHARS && container.split(".").length <= MAX_CSHARP_CONTAINER_SEGMENTS && !container.includes("/");
}

/** Nearest enclosing type first, eligibility second: a method of a struct nested in a class is never the class's. */
function skipsNode(node: TreeNode, enclosing: TreeNode | null, classes: ReadonlyMap<number, ClassInfo>, inactive: ((index: number) => boolean) | null, result: ClassMemberExtraction): boolean {
  const eligible = node.type === "method_declaration" ? enclosing !== null && isEligibleClass(enclosing) : isEligibleClass(node);
  if (!eligible) return true;
  if (inactive?.(node.startIndex)) {
    result.skipped += 1;
    return true;
  }
  // A method whose class was not stored (nested too deep) has no row either.
  return node.type === "method_declaration" && !classes.has(enclosing?.id ?? -1);
}

/**
 * Eligible class and method rows of a tree, in source order, at most `MAX_MEMBERS_PER_FILE`: the count is tested before
 * a row is built, so a file of 20,000 methods costs 2,000 rows. `inactive` skips declarations in an inactive `#if` branch.
 */
export function extractCsharpClassMembers(root: TreeNode, source: string, siteOf: SiteOf, inactive: ((index: number) => boolean) | null): ClassMemberExtraction {
  const result: ClassMemberExtraction = { members: [], tooMany: false, basesTooLong: false, signatureTooLong: false, tooDeep: false, skipped: 0 };
  const classes = new Map<number, ClassInfo>();
  const usings = csharpUsingContainers(root);
  for (const node of root.descendantsOfType(MEMBER_NODES)) {
    const isMethod = node.type === "method_declaration";
    const enclosing = isMethod ? nearestScope(node, TYPE_KIND) : null;
    if (skipsNode(node, enclosing, classes, inactive, result)) continue;
    if (result.members.length >= MAX_MEMBERS_PER_FILE) {
      result.tooMany = true;
      break;
    }
    const row = isMethod ? methodRow(node, siteOf, classes.get(enclosing?.id ?? -1) as ClassInfo, result) : classRow(node, source, siteOf, classes, result, usings);
    if (row) result.members.push({ ordinal: result.members.length, ...row });
  }
  return result;
}

type RowBody = Omit<ClassMemberRow, "ordinal">;

function classRow(node: TreeNode, source: string, siteOf: SiteOf, classes: Map<number, ClassInfo>, result: ClassMemberExtraction, usings: ReadonlySet<string> | null): RowBody | null {
  const container = csharpContainer(node);
  if (!containerFits(container)) {
    result.tooDeep = true;
    return null;
  }
  const site = siteOf(node);
  if (site.declaration === null || site.at === null) return null;
  const bases = basesOf(node, source);
  if (bases === null) result.basesTooLong = true;
  const arity = arityOf(node);
  classes.set(node.id, { container, arity });
  const partialKey = site.modifiers.includes("partial") ? JSON.stringify([container, site.declaration, arity]) : undefined;
  const usingNs = usingNamespaceOf(container, usings);
  return {
    kind: "class", name: site.declaration, className: null, ...visibilityFields(site.visibility), line: site.at.row + 1, col: site.at.column + 1,
    classLine: null, classCol: null, container, arity, ...(usingNs === null ? {} : { usingNs }), ...(partialKey === undefined ? {} : { partialKey }), ...(bases ? { bases } : {}),
  };
}

/** `visibility` keeps the TS/JS type; the C# words travel in `csharpVisibility`. */
function visibilityFields(word: DecoratorApplicationRow["visibility"]): Pick<ClassMemberRow, "visibility" | "csharpVisibility"> {
  const narrowed = word === "public" || word === "private" || word === "protected" ? word : null;
  return { visibility: narrowed, csharpVisibility: word };
}

function methodRow(node: TreeNode, siteOf: SiteOf, info: ClassInfo, result: ClassMemberExtraction): RowBody | null {
  const site = siteOf(node);
  if (site.declaration === null || site.at === null || site.classAt === null || site.className === null) return null;
  let partialKey: string | undefined;
  if (site.modifiers.includes("partial")) {
    const signature = signatureOf(node);
    partialKey = signature === null ? undefined : JSON.stringify([info.container, site.className, info.arity, site.declaration, arityOf(node), signature]);
    if (partialKey === undefined || partialKey.length > MAX_PARTIAL_KEY_CHARS) {
      result.signatureTooLong = true;
      return null;
    }
  }
  return {
    kind: "method", name: site.declaration, className: site.className, ...visibilityFields(site.visibility), line: site.at.row + 1, col: site.at.column + 1,
    classLine: site.classAt.row + 1, classCol: site.classAt.column + 1, ...(partialKey === undefined ? {} : { partialKey }),
    ...(site.modifiers.includes("override") ? { override: true as const } : {}),
  };
}
