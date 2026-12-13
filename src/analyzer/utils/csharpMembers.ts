import type { Node } from "web-tree-sitter";
import { MAX_CSHARP_BASES_PER_TYPE, MAX_CSHARP_CONSTRAINTS_PER_TYPE_PARAM, MAX_CSHARP_ID_CHARS, MAX_CSHARP_PARAMS_PER_MEMBER, MAX_CSHARP_TYPE_PARAMS } from "../languages/csharpLimits";
import { modifiersOf } from "../languages/csharpSyntax";
import { accessName, maskOfModifiers, withoutDerived, type CSharpMember, type CSharpParam } from "./csharpApiModel";
import { visibleText } from "./skippedFiles";
import { assertSpan, canonicalText, limit, nameOf, tick, valueText, type ReadContext } from "./csharpTypeText";

/** What a member needs to know of the type that declares it. */
export interface Declaring {
  /** Most the members may be, at most (declaring types applied, derived types removed for sealed ones). */
  base: number;
  /** Accessibility of a member that writes none. */
  fallback: number;
  isInterface: boolean;
  /** Sealed, static, struct: no derived type, so `protected` reaches nobody. */
  noDerived: boolean;
  /** Type parameters in scope from the declaring types, so a method's start after them. */
  typeParamCount: number;
}

/** Declared type parameter names; the count is checked before any name is read. */
export function typeParameterList(ctx: ReadContext, decl: Node): string[] {
  const list = decl.childForFieldName("type_parameters") ?? decl.namedChildren.find((child) => child.type === "type_parameter_list") ?? null;
  if (!list) return [];
  if (list.namedChildCount > MAX_CSHARP_TYPE_PARAMS) throw limit(ctx, "type parameters", list.namedChildCount, MAX_CSHARP_TYPE_PARAMS);
  return list.namedChildren.filter((child) => child.type === "type_parameter").map((child) => nameOf(ctx, child.childForFieldName("name") ?? child));
}

/** Brings `names` into scope as `<prefix><index>`; returns what to restore. */
export function pushScope(ctx: ReadContext, names: readonly string[], prefix: string, start: number): () => void {
  const saved = names.map((name) => [name, ctx.typeParams.get(name)] as const);
  for (const [index, name] of names.entries()) ctx.typeParams.set(name, `${prefix}${start + index}`);
  return () => {
    for (const [name, previous] of saved) {
      if (previous === undefined) ctx.typeParams.delete(name);
      else ctx.typeParams.set(name, previous);
    }
  };
}

/** Canonical `where` constraint texts per type parameter, counted across duplicate clauses before any text is built. */
export function readConstraints(ctx: ReadContext, decl: Node, names: readonly string[]): string[][] {
  const constraints = names.map((): string[] => []);
  if (names.length === 0) return constraints;
  for (const clause of decl.children) {
    if (clause.type !== "type_parameter_constraints_clause") continue;
    const index = names.indexOf(clause.namedChild(0)?.text ?? "");
    if (index < 0) continue;
    const total = constraints[index].length + clause.namedChildCount - 1;
    if (total > MAX_CSHARP_CONSTRAINTS_PER_TYPE_PARAM) throw limit(ctx, "constraints per type parameter", total, MAX_CSHARP_CONSTRAINTS_PER_TYPE_PARAM);
    for (const constraint of clause.namedChildren.slice(1)) {
      if (constraint.type === "type_parameter_constraint") constraints[index].push(canonicalText(ctx, constraint));
    }
  }
  return constraints;
}

/** Canonical texts of the base class and interfaces (`: B(a), I`: the arguments of a primary-constructor base are no part of it). */
export function readBases(ctx: ReadContext, decl: Node): string[] {
  const list = decl.namedChildren.find((child) => child.type === "base_list");
  if (!list) return [];
  if (list.namedChildCount > MAX_CSHARP_BASES_PER_TYPE) throw limit(ctx, "bases per type", list.namedChildCount, MAX_CSHARP_BASES_PER_TYPE);
  return list.namedChildren
    .filter((child) => child.type !== "comment")
    .map((child) => canonicalText(ctx, child.type === "primary_constructor_base_type" ? child.childForFieldName("type") ?? child : child));
}

function refKindOf(mods: readonly string[]): CSharpParam["refKind"] {
  if (mods.includes("ref")) return mods.includes("readonly") ? "ref readonly" : "ref";
  if (mods.includes("out")) return "out";
  return mods.includes("in") ? "in" : "";
}

/** An ERROR node whose first token is `token`: the code part of a declaration the parser could not read. */
const isBroken = (node: Node | undefined, token: string): boolean => node?.type === "ERROR" && node.child(0)?.type === token;

function readParam(ctx: ReadContext, node: Node): CSharpParam {
  const mods = node.children.filter((child) => child.type === "modifier").map((child) => child.text);
  const type = node.childForFieldName("type");
  return {
    name: nameOf(ctx, node.childForFieldName("name")),
    type: type ? canonicalText(ctx, type) : "",
    refKind: refKindOf(mods),
    isParams: false,
    hasDefault: node.children.some((child) => child.type === "="),
    isThis: mods.includes("this"),
    isScoped: mods.includes("scoped"),
  };
}

/** `params T[] a` is not a `parameter` node in this grammar: its `params`, type and name are loose children of the list. */
function readParamsArray(ctx: ReadContext, type: Node | undefined, name: Node | undefined): CSharpParam {
  return { name: nameOf(ctx, name ?? null), type: type ? canonicalText(ctx, type) : "", refKind: "", isParams: true, hasDefault: false, isThis: false, isScoped: false };
}

/** Parameters in order; the count is checked on `namedChildCount` before any is read. */
export function readParams(ctx: ReadContext, list: Node | null | undefined): CSharpParam[] {
  if (!list) return [];
  if (list.namedChildCount > MAX_CSHARP_PARAMS_PER_MEMBER) throw limit(ctx, "parameters per member", list.namedChildCount, MAX_CSHARP_PARAMS_PER_MEMBER);
  const params: CSharpParam[] = [];
  const items = list.children;
  for (let i = 0; i < items.length; i++) {
    if (items[i].type === "parameter") {
      const param = readParam(ctx, items[i]);
      // `int a = )`: the default is unreadable, the parameter still has one (an ERROR sibling that starts with `=`).
      param.hasDefault ||= isBroken(items[i + 1], "=");
      params.push(param);
    } else if (items[i].type === "params") {
      params.push(readParamsArray(ctx, items[i + 1], items[i + 2]));
      i += 2;
    }
  }
  return params;
}

const CALLABLE = new Set<CSharpMember["kind"]>(["method", "constructor", "indexer", "operator", "conversion"]);

/** The overload identity (3.4): name, type parameter arity and parameter types, `ref`/`out`/`in` all `&`. */
function identityOf(ctx: ReadContext, member: Pick<CSharpMember, "kind" | "name" | "typeParamArity" | "params">): string {
  if (!CALLABLE.has(member.kind)) return member.name;
  const arity = member.kind === "method" ? `\`${member.typeParamArity}` : "";
  const identity = `${member.name}${arity}(${member.params.map((param) => (param.refKind ? "&" : "") + param.type).join(",")})`;
  if (identity.length > MAX_CSHARP_ID_CHARS) throw limit(ctx, "identity length", identity.length, MAX_CSHARP_ID_CHARS);
  return ctx.budget.charge(identity);
}

interface Shape {
  node: Node;
  kind: CSharpMember["kind"];
  name: string;
  mods: readonly string[];
  typeParamArity?: number;
  params?: CSharpParam[];
  returnType?: string;
  constraints?: string[][];
  accessors?: CSharpMember["accessors"];
  hasBody?: boolean;
  enumValue?: string;
  constValue?: string;
}

/** What the modifiers allow, inside what the declaring types allow. */
function declaredMask(mods: readonly string[], declaring: Declaring): number {
  const own = maskOfModifiers(mods, declaring.fallback);
  return (declaring.noDerived ? withoutDerived(own) : own) & declaring.base;
}

/** Fills the flags every member shares from its modifiers and the declaring type. */
function build(ctx: ReadContext, declaring: Declaring, shape: Shape): CSharpMember {
  const { mods, kind } = shape;
  const mask = declaredMask(mods, declaring);
  const isConst = mods.includes("const");
  const hasBody = shape.hasBody ?? false;
  const implicitAbstract = declaring.isInterface && !hasBody && !mods.includes("static") && kind !== "field" && kind !== "enum-member" && kind !== "constructor";
  const member: CSharpMember = {
    kind, name: shape.name, typeParamArity: shape.typeParamArity ?? 0, params: shape.params ?? [], returnType: shape.returnType ?? "",
    accessibility: accessName(mask), mask,
    isStatic: mods.includes("static") || isConst, isAbstract: mods.includes("abstract") || implicitAbstract, isSealed: mods.includes("sealed"),
    isReadonly: mods.includes("readonly") || isConst, isVirtual: mods.includes("virtual"), isOverride: mods.includes("override"), isRequired: mods.includes("required"),
    constraints: shape.constraints ?? [], accessors: shape.accessors, hasBody, enumValue: shape.enumValue,
    isConst, constValue: shape.constValue,
    line: shape.node.startPosition.row + 1, identity: "",
  };
  member.identity = identityOf(ctx, member);
  tick(ctx);
  return member;
}

const typeOf = (ctx: ReadContext, node: Node, field = "type"): string => {
  const type = node.childForFieldName(field);
  return type ? canonicalText(ctx, type) : "";
};

function methodOf(ctx: ReadContext, declaring: Declaring, node: Node): CSharpMember[] {
  if (node.children.some((child) => child.type === "explicit_interface_specifier")) return [];
  const names = typeParameterList(ctx, node);
  const restore = pushScope(ctx, names, "!!", 0);
  try {
    return [build(ctx, declaring, {
      node, kind: "method", name: nameOf(ctx, node.childForFieldName("name")), mods: modifiersOf(node), typeParamArity: names.length,
      params: readParams(ctx, node.childForFieldName("parameters")), returnType: typeOf(ctx, node, "returns"),
      constraints: readConstraints(ctx, node, names), hasBody: node.childForFieldName("body") !== null,
    })];
  } finally {
    restore();
  }
}

/** `get`, `set`, `init` with the mask each is reachable by: its own modifier narrows the property's. */
function accessorsOf(ctx: ReadContext, node: Node, mask: number): { accessors: CSharpMember["accessors"]; hasBody: boolean } {
  const list = node.childForFieldName("accessors");
  if (!list) return { accessors: { get: mask }, hasBody: node.childForFieldName("value") !== null };
  const accessors: NonNullable<CSharpMember["accessors"]> = {};
  let hasBody = false;
  for (const accessor of list.namedChildren) {
    const kind = accessor.childForFieldName("name")?.text;
    if (accessor.type !== "accessor_declaration" || (kind !== "get" && kind !== "set" && kind !== "init")) continue;
    tick(ctx);
    accessors[kind] = maskOfModifiers(modifiersOf(accessor), mask) & mask;
    hasBody ||= accessor.childForFieldName("body") !== null;
  }
  return { accessors, hasBody };
}

function propertyOf(ctx: ReadContext, declaring: Declaring, node: Node): CSharpMember[] {
  if (node.children.some((child) => child.type === "explicit_interface_specifier")) return [];
  const mods = modifiersOf(node);
  const mask = declaredMask(mods, declaring);
  const { accessors, hasBody } = accessorsOf(ctx, node, mask);
  return [build(ctx, declaring, { node, kind: "property", name: nameOf(ctx, node.childForFieldName("name")), mods, returnType: typeOf(ctx, node), accessors, hasBody })];
}

/** The expression after the `=` of a declarator. */
const initializerOf = (declarator: Node): Node | undefined => {
  const children = declarator.children;
  const equals = children.findIndex((child) => child.type === "=");
  return equals < 0 ? undefined : children.slice(equals + 1).find((child) => child.type !== "comment");
};

/** One member per declarator: `int A, B;` declares two fields. */
function fieldsOf(ctx: ReadContext, declaring: Declaring, node: Node, kind: "field" | "event"): CSharpMember[] {
  const declaration = node.namedChildren.find((child) => child.type === "variable_declaration");
  if (!declaration) return [];
  const mods = modifiersOf(node);
  const returnType = typeOf(ctx, declaration);
  const declarators = declaration.namedChildren.filter((child) => child.type === "variable_declarator");
  // `int P => ;`: the grammar reads a field and an ERROR sibling that starts with `=>`; it is an expression-bodied property.
  if (kind === "field" && declarators.length === 1 && node.children.some((child) => isBroken(child, "=>"))) {
    const [declarator] = declarators;
    const accessors = { get: declaredMask(mods, declaring) };
    return [build(ctx, declaring, { node: declarator, kind: "property", name: nameOf(ctx, declarator.childForFieldName("name")), mods, returnType, accessors, hasBody: true })];
  }
  const isConst = kind === "field" && mods.includes("const");
  return declarators.map((declarator) => {
    const value = isConst ? initializerOf(declarator) : undefined;
    return build(ctx, declaring, { node: declarator, kind, name: nameOf(ctx, declarator.childForFieldName("name")), mods, returnType, constValue: value ? valueText(ctx, value) : undefined });
  });
}

function enumMemberOf(ctx: ReadContext, declaring: Declaring, node: Node): CSharpMember[] {
  const value = node.childForFieldName("value");
  if (value) assertSpan(ctx, value, "enum initializer length", MAX_CSHARP_ID_CHARS);
  const enumValue = value ? ctx.budget.charge(visibleText(value.text.replaceAll(/\s+/g, ""))) : undefined;
  return [build(ctx, declaring, { node, kind: "enum-member", name: nameOf(ctx, node.childForFieldName("name")), mods: ["public"], enumValue })];
}

/** Members of a type body from one declaration node; empty for what is not on any surface (explicit implementations, static constructors, finalizers). */
export function membersOf(ctx: ReadContext, declaring: Declaring, node: Node): CSharpMember[] {
  switch (node.type) {
    case "method_declaration": return methodOf(ctx, declaring, node);
    case "property_declaration": return propertyOf(ctx, declaring, node);
    case "field_declaration": return fieldsOf(ctx, declaring, node, "field");
    case "event_field_declaration": return fieldsOf(ctx, declaring, node, "event");
    case "event_declaration":
      return node.children.some((child) => child.type === "explicit_interface_specifier") ? [] : [build(ctx, declaring, { node, kind: "event", name: nameOf(ctx, node.childForFieldName("name")), mods: modifiersOf(node), returnType: typeOf(ctx, node) })];
    case "indexer_declaration": {
      const mods = modifiersOf(node);
      if (node.children.some((child) => child.type === "explicit_interface_specifier")) return [];
      return [build(ctx, declaring, { node, kind: "indexer", name: "this[]", mods, params: readParams(ctx, node.childForFieldName("parameters")), returnType: typeOf(ctx, node), hasBody: node.childForFieldName("accessors") !== null || node.childForFieldName("value") !== null })];
    }
    case "operator_declaration":
      return [build(ctx, declaring, { node, kind: "operator", name: `operator ${nameOf(ctx, node.childForFieldName("operator"))}`, mods: modifiersOf(node), params: readParams(ctx, node.childForFieldName("parameters")), returnType: typeOf(ctx, node), hasBody: node.childForFieldName("body") !== null })];
    case "conversion_operator_declaration": {
      const returnType = typeOf(ctx, node);
      const direction = node.children.find((child) => child.type === "implicit" || child.type === "explicit")?.type ?? "implicit";
      return [build(ctx, declaring, { node, kind: "conversion", name: `${direction} operator ${returnType}`, mods: modifiersOf(node), params: readParams(ctx, node.childForFieldName("parameters")), returnType, hasBody: node.childForFieldName("body") !== null })];
    }
    case "constructor_declaration": {
      const mods = modifiersOf(node);
      if (mods.includes("static")) return [];
      return [build(ctx, declaring, { node, kind: "constructor", name: ".ctor", mods, params: readParams(ctx, node.childForFieldName("parameters")), hasBody: true })];
    }
    case "enum_member_declaration": return enumMemberOf(ctx, declaring, node);
    default: return [];
  }
}

/** The `.ctor` a primary constructor declares, plus (record only) one `init` property per parameter. */
export function primaryMembers(ctx: ReadContext, declaring: Declaring, owner: Node, list: Node, synthesize: boolean): CSharpMember[] {
  const params = readParams(ctx, list);
  const members = [build(ctx, declaring, { node: list, kind: "constructor", name: ".ctor", mods: ["public"], params, hasBody: true })];
  if (!synthesize) return members;
  for (const param of params) {
    const property = build(ctx, declaring, { node: owner, kind: "property", name: param.name, mods: ["public"], returnType: param.type });
    property.accessors = { get: property.mask, init: property.mask };
    members.push(property);
  }
  return members;
}

/** A delegate is a type with one `Invoke` method. */
export function delegateInvoke(ctx: ReadContext, declaring: Declaring, node: Node): CSharpMember {
  return build(ctx, declaring, { node, kind: "method", name: "Invoke", mods: ["public"], params: readParams(ctx, node.childForFieldName("parameters")), returnType: typeOf(ctx, node), hasBody: true });
}

/** The parameterless constructor a class or struct gets from the compiler: `protected` on an abstract class. */
export function implicitConstructor(ctx: ReadContext, declaring: Declaring, node: Node, isAbstract: boolean): CSharpMember {
  ctx.declared--; // not a declaration of the file: `build` counts it, the declaration cap (6.2) must not
  const member = build(ctx, declaring, { node, kind: "constructor", name: ".ctor", mods: [isAbstract ? "protected" : "public"], hasBody: true });
  member.isImplicit = true;
  return member;
}

const INTEGER_LITERAL = /^(-?)(0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*)[uUlL]{0,2}$/;

/** The value of an integer literal (`-1`, `0x10`, `1_000L`); undefined for any other expression. */
export function integerValue(text: string | undefined): bigint | undefined {
  const match = text !== undefined && text.length <= 40 ? INTEGER_LITERAL.exec(text) : null;
  if (!match) return undefined;
  const value = BigInt(match[2].replaceAll("_", ""));
  return match[1] ? -value : value;
}

/** Sets `enumNumber` on each member of an enum: an integer literal, or the previous value plus one; unknown after any other expression. */
export function numberEnumMembers(members: readonly CSharpMember[]): void {
  let next: bigint | undefined = 0n;
  for (const member of members) {
    if (member.kind !== "enum-member") continue;
    member.enumNumber = member.enumValue === undefined ? next : integerValue(member.enumValue);
    next = member.enumNumber === undefined ? undefined : member.enumNumber + 1n;
  }
}
