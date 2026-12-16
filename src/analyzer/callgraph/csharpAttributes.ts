/**
 * C# attribute applications of one tree (#924, ADR-414 addendum C1/C2): one row per `attribute` node, in source order.
 * Pure: reads the tree and the source text, no I/O, nothing evaluated. Identities stay `unresolved` placeholders here
 * (`identity not resolved yet`); `csharpAttributeResolve.ts` fills them from the stored directive facts after indexing.
 */
import type { Node as TreeNode } from "web-tree-sitter";
import { TYPE_DECLARATIONS } from "../languages/csharpDeclarations";
import {
  MAX_CSHARP_ATTRIBUTE_ARG_BYTES, MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS, MAX_CSHARP_NAME_SPAN,
} from "../languages/csharpLimits";
import { attributeNameOf, inactiveTest, leafText, modifiersOf } from "../languages/csharpSyntax";
import { capString, MAX_DECORATORS_PER_FILE, MAX_STORED_STRING, NOT_EXTRACTED, syntaxError, TOO_MANY_MEMBERS } from "./decoratorApplications";
import { directiveRegionHasError, NOT_READ_SYNTAX, usingFacts, type UsingFacts } from "./csharpAttributeFacts";
import { readCsharpArguments } from "./csharpAttributeValues";
import { BASES_TOO_LONG, extractCsharpClassMembers, SIGNATURE_TOO_LONG, TYPE_TOO_DEEP } from "./csharpClassMembers";
import type { CsharpDirectives, DecoratorApplicationRow, DecoratorIdentity, DecoratorTarget, FileDecorators } from "./decoratorTypes";
import { csharpContainer } from "./qualifiedCalls";
import { nearestScope, type ScopeKind } from "./scopeIndex";

export const TOO_MANY_ATTRIBUTES = `more than ${MAX_DECORATORS_PER_FILE} attributes; first ${MAX_DECORATORS_PER_FILE} listed`;
export const NOT_RESOLVED_YET = "identity not resolved yet";
export const NAME_TOO_LONG = "attribute name too long";
export const SITE_TOO_DEEP = "attribute site nested too deep";
export const ARGUMENTS_OVER_BUDGET = "argument values over 256 KB; later arguments not listed";
export const INACTIVE_NOT_LISTED = "attribute in inactive #if branch not listed";
/** Longest canonical `spelled` of a resolvable row (display strings go through `capString`). */
const MAX_SPELLED_CHARS = 1024;

const TYPE_KIND: ScopeKind = { types: new Set(Object.keys(TYPE_DECLARATIONS)) };
const ACCESS_WORDS = new Set(["public", "private", "protected", "internal"]);
type Visibility = DecoratorApplicationRow["visibility"];

interface OwnerRule {
  target: DecoratorTarget;
  /** Explicit `target:` specifiers C# honours on this owner; any other specifier makes the row `other`. */
  explicit: Readonly<Record<string, DecoratorTarget>>;
}

const TYPE_RULE: OwnerRule = { target: "class", explicit: { type: "class" } };
const METHOD_RULE: OwnerRule = { target: "method", explicit: { method: "method", return: "return" } };
const PROPERTY_RULE: OwnerRule = { target: "property", explicit: { property: "property", field: "field" } };
const EVENT_RULE: OwnerRule = { target: "event", explicit: { event: "event", field: "field", method: "method" } };
const OPERATOR_RULE: OwnerRule = { target: "other", explicit: { return: "return" } };
const OTHER_RULE: OwnerRule = { target: "other", explicit: {} };

/** ADR-414 addendum C2: the owner node types an `attribute_list` can sit on. */
const OWNER_RULES: Readonly<Record<string, OwnerRule>> = {
  class_declaration: TYPE_RULE,
  struct_declaration: TYPE_RULE,
  record_declaration: TYPE_RULE,
  interface_declaration: TYPE_RULE,
  enum_declaration: TYPE_RULE,
  delegate_declaration: { target: "class", explicit: { type: "class", return: "return", param: "parameter" } },
  method_declaration: METHOD_RULE,
  local_function_statement: METHOD_RULE,
  constructor_declaration: OTHER_RULE,
  destructor_declaration: OTHER_RULE,
  operator_declaration: OPERATOR_RULE,
  conversion_operator_declaration: OPERATOR_RULE,
  property_declaration: PROPERTY_RULE,
  indexer_declaration: PROPERTY_RULE,
  field_declaration: { target: "field", explicit: { field: "field" } },
  event_field_declaration: EVENT_RULE,
  event_declaration: EVENT_RULE,
  accessor_declaration: { target: "accessor", explicit: { method: "method", return: "return", param: "parameter" } },
  enum_member_declaration: { target: "field", explicit: { field: "field" } },
  parameter: { target: "parameter", explicit: { param: "parameter" } },
  lambda_expression: OPERATOR_RULE,
  type_parameter: OTHER_RULE,
};
/** Targets a record's primary-constructor parameter also honours (the property and its backing field). */
const PRIMARY_PARAMETER_EXPLICIT: Readonly<Record<string, DecoratorTarget>> = { param: "parameter", property: "property", field: "field" };

/** What a row says about the declaration it sits on. */
export interface Site {
  target: DecoratorTarget;
  declaration: string | null;
  className: string | null;
  isStatic: boolean;
  visibility: Visibility;
  at: { row: number; column: number } | null;
  /** Name position of the nearest enclosing type (the class a method row joins), null when none. */
  classAt: { row: number; column: number } | null;
  /** Modifier words of the member, read once (`partial`, `override`, ...). */
  modifiers: readonly string[];
  /** The node whose enclosing namespaces and types the attribute name is looked up in. */
  scopeNode: TreeNode | null;
}

const NO_SITE: Site = { target: "other", declaration: null, className: null, isStatic: false, visibility: null, at: null, classAt: null, modifiers: [], scopeNode: null };

function textOf(source: string, node: TreeNode): string {
  return capString(source.slice(node.startIndex, Math.min(node.endIndex, node.startIndex + MAX_STORED_STRING + 1)));
}

/** The node that names a declaration: a field's first declarator, an indexer's `this`, an accessor's property. */
function declarationName(owner: TreeNode): TreeNode | null {
  switch (owner.type) {
    case "indexer_declaration":
      return owner.children.find((child) => child.type === "this") ?? null;
    case "field_declaration":
    case "event_field_declaration": {
      const declarator = owner.namedChildren.find((child) => child.type === "variable_declaration")?.namedChildren.find((child) => child.type === "variable_declarator");
      return declarator?.childForFieldName("name") ?? declarator?.namedChildren[0] ?? null;
    }
    case "accessor_declaration": {
      const member = owner.parent?.parent;
      return member ? declarationName(member) : null;
    }
    default:
      return owner.childForFieldName("name");
  }
}

function accessibility(words: readonly string[]): Visibility {
  const has = (word: string) => words.includes(word);
  if (has("protected") && has("internal")) return "protected internal";
  if (has("private") && has("protected")) return "private protected";
  for (const word of ["public", "private", "protected", "internal"] as const) if (has(word)) return word;
  return null;
}

/** Written accessibility, else the C# default: top-level types `internal`, members `private`, interface and enum members `public`. */
function visibilityOf(owner: TreeNode, enclosing: TreeNode | null, modifiers: readonly string[] = modifiersOf(owner)): Visibility {
  const written = accessibility(modifiers.filter((word) => ACCESS_WORDS.has(word)));
  if (written) return written;
  if (owner.type === "enum_member_declaration" || enclosing?.type === "interface_declaration") return "public";
  return enclosing === null && owner.type in TYPE_DECLARATIONS ? "internal" : "private";
}

function targetOf(owner: TreeNode, specifier: string | null): DecoratorTarget {
  const rule = OWNER_RULES[owner.type] ?? OTHER_RULE;
  if (specifier === null) return rule.target;
  const primary = owner.type === "parameter" && owner.parent?.parent?.type === "record_declaration";
  return (primary ? PRIMARY_PARAMETER_EXPLICIT : rule.explicit)[specifier] ?? "other";
}

/** The site of an attribute list on `owner`; an owner no rule names, or a misplaced target, is `other` with nothing declared. */
export function siteOf(source: string, owner: TreeNode, specifier: string | null): Site {
  const target = targetOf(owner, specifier);
  if (target === "other") return { ...NO_SITE, scopeNode: owner };
  const name = declarationName(owner);
  const enclosing = nearestScope(owner, TYPE_KIND);
  const enclosingName = enclosing?.childForFieldName("name");
  const member = owner.type === "accessor_declaration" ? owner.parent?.parent ?? owner : owner;
  const hasVisibility = target !== "parameter";
  const scopeOfMember = hasVisibility && member !== owner ? nearestScope(member, TYPE_KIND) : enclosing;
  const modifiers = modifiersOf(member);
  return {
    target,
    declaration: name ? textOf(source, name) : null,
    className: enclosingName ? textOf(source, enclosingName) : null,
    isStatic: modifiers.includes("static"),
    visibility: hasVisibility ? visibilityOf(member, scopeOfMember, modifiers) : null,
    at: name ? name.startPosition : null,
    classAt: enclosingName ? enclosingName.startPosition : null,
    modifiers,
    scopeNode: owner,
  };
}

/** The owner of an `attribute_list`, through the `#if` wrappers the grammar puts around a list. */
function ownerOfList(list: TreeNode): TreeNode | null {
  let up = list.parent;
  while (up?.type.startsWith("preproc_")) up = up.parent;
  return up;
}

function specifierOf(list: TreeNode): string | null {
  return list.namedChildren.find((child) => child.type === "attribute_target_specifier")?.child(0)?.type ?? null;
}

/** The site of the list (or `global_attribute`) holding an attribute. Read once per list, shared by its attributes. */
function listSite(source: string, list: TreeNode | null, owners: Map<string, Site>): Site {
  if (list?.type === "global_attribute") {
    const keyword = list.children.find((child) => child.type === "assembly" || child.type === "module");
    return { ...NO_SITE, target: (keyword?.type as DecoratorTarget | undefined) ?? "other" };
  }
  const owner = list?.type === "attribute_list" ? ownerOfList(list) : null;
  if (!list || !owner || owner.type === "ERROR") return { ...NO_SITE, scopeNode: owner };
  // Many lists can sit on one owner (a class with thousands of attribute lines): its modifiers are read once.
  const key = `${owner.id}:${specifierOf(list)}`;
  const known = owners.get(key);
  if (known) return known;
  const site = siteOf(source, owner, specifierOf(list));
  owners.set(key, site);
  return site;
}

function unresolvedIdentity(name: string, reason: string): DecoratorIdentity {
  return { kind: "unresolved", name, module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: [], reason };
}

interface Lookup {
  lookup?: { block: number; container: string };
  reason: string;
}

/** The container text of a site and the block it reads its `using` directives from; over a cap the row is `unresolved`, never cut. */
function lookupOf(site: Site, facts: UsingFacts): Lookup {
  if (facts.capped !== null) return { reason: `${facts.capped}; identity not resolved` };
  const scope = site.scopeNode;
  const container = scope ? csharpContainer(scope) : "";
  if (container.length > MAX_CSHARP_CONTAINER_CHARS || container.split(".").length > MAX_CSHARP_CONTAINER_SEGMENTS || container.includes("/")) {
    return { reason: SITE_TOO_DEEP };
  }
  return { lookup: { block: scope ? facts.blockOf(scope) : 0, container }, reason: NOT_RESOLVED_YET };
}

/** Canonical `spelled`: the leaves of the name joined, no whitespace or comment; null when the name is over its caps. */
function spelledOf(attribute: TreeNode): string | null {
  const name = attribute.childForFieldName("name");
  if (!name || name.endIndex - name.startIndex > MAX_CSHARP_NAME_SPAN) return null;
  return leafText(name, MAX_SPELLED_CHARS);
}

function rowOf(source: string, attribute: TreeNode, ordinal: number, site: Site, facts: UsingFacts): DecoratorApplicationRow {
  const name = attributeNameOf(attribute, source);
  const spelled = spelledOf(attribute);
  const fallback = capString(source.slice(attribute.startIndex, Math.min(attribute.endIndex, attribute.startIndex + MAX_STORED_STRING + 1)));
  const isCall = attribute.namedChildren.some((child) => child.type === "attribute_argument_list");
  const lookup = name.tooLong || spelled === null ? ({ reason: NAME_TOO_LONG } satisfies Lookup) : lookupOf(site, facts);
  return {
    ordinal,
    target: site.target,
    declaration: site.declaration,
    className: site.className,
    isStatic: site.isStatic,
    visibility: site.visibility,
    spelled: spelled ?? capString(fallback.split("(")[0]),
    isCall,
    identity: unresolvedIdentity(name.name, lookup.reason),
    ...(isCall ? readCsharpArguments(source, attribute) : { arguments: [] }),
    decoratorLine: attribute.startPosition.row + 1,
    decoratorCol: attribute.startPosition.column + 1,
    declarationLine: site.at ? site.at.row + 1 : null,
    declarationCol: site.at ? site.at.column + 1 : null,
    ...(lookup.lookup ? { lookup: lookup.lookup } : {}),
  };
}

/** The row with its arguments dropped (the file's argument budget is spent): the count stays real. */
function withoutArguments(row: DecoratorApplicationRow, attribute: TreeNode): DecoratorApplicationRow {
  const list = attribute.namedChildren.find((child) => child.type === "attribute_argument_list");
  const count = list ? list.namedChildren.filter((child) => child.type === "attribute_argument").length : 0;
  return { ...row, arguments: [], argumentsTruncated: true, argumentCount: count, capped: true };
}

/** True when a skipped inactive attribute can be a missed one: the file defines or undefines a symbol (`#define X`). */
function definesSymbols(root: TreeNode): boolean {
  return root.descendantsOfType(["preproc_define", "preproc_undef"]).length > 0;
}

/**
 * Rows for the `attribute` nodes of one C# tree, in source order, at most `MAX_DECORATORS_PER_FILE` (the loop stops
 * at the next one), and the directive facts a later pass resolves them with. An attribute in an inactive `#if` branch
 * is not listed; a syntax error keeps every attribute the parser still found.
 */
/** A file with no `global` followed by `using` (or a comment) cannot declare a global using, whatever its syntax errors: skip the notRead mark. */
const MAY_HOLD_GLOBAL_USING = /\bglobal\s*(?:using\b|\/[*/])/;

export function extractCsharpAttributes(root: TreeNode, source: string): { decorators: FileDecorators } {
  try {
    return { decorators: readAttributes(root, source) };
  } catch {
    return { decorators: { applications: [], members: [], parseError: NOT_EXTRACTED, csharp: unreadDirectives(NOT_EXTRACTED) } };
  }
}

/** The facts of a file whose directives were never read: no blocks, and other files count it as unread. */
export function unreadDirectives(reason: string): CsharpDirectives {
  return { blocks: [], global: { usings: [], aliases: [], notRead: reason } };
}

/** The site of the list an attribute sits in, read once per list. */
function siteOfAttribute(source: string, attribute: TreeNode, sites: Map<number, Site>, owners: Map<string, Site>): Site {
  const list = attribute.parent;
  const key = list?.id ?? -1;
  const site = sites.get(key) ?? listSite(source, list, owners);
  sites.set(key, site);
  return site;
}

function argumentBytesOf(row: DecoratorApplicationRow): number {
  return row.arguments.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(row.arguments), "utf8");
}

/** A skipped attribute in a file that defines symbols may be active under another build: flag the file. */
function inactiveFlag(root: TreeNode, skipped: number): string | null {
  return skipped > 0 && definesSymbols(root) ? INACTIVE_NOT_LISTED : null;
}

interface Collected {
  applications: DecoratorApplicationRow[];
  skipped: number;
  argumentsDropped: boolean;
  tooMany: boolean;
}

/** The rows of the active attributes, in order, with what the file budgets cut. */
function collectApplications(attributes: readonly TreeNode[], source: string, facts: UsingFacts, inactive: ((index: number) => boolean) | null): Collected {
  const collected: Collected = { applications: [], skipped: 0, argumentsDropped: false, tooMany: false };
  const sites = new Map<number, Site>();
  const owners = new Map<string, Site>();
  let argumentBytes = 0;
  for (const attribute of attributes) {
    if (inactive?.(attribute.startIndex)) {
      collected.skipped += 1;
      continue;
    }
    if (collected.applications.length >= MAX_DECORATORS_PER_FILE) {
      collected.tooMany = true;
      break;
    }
    const site = siteOfAttribute(source, attribute, sites, owners);
    let row = rowOf(source, attribute, collected.applications.length, site, facts);
    if (argumentBytes > MAX_CSHARP_ATTRIBUTE_ARG_BYTES) {
      row = withoutArguments(row, attribute);
      collected.argumentsDropped = true;
    }
    argumentBytes += argumentBytesOf(row);
    collected.applications.push(row);
  }
  return collected;
}

function readAttributes(root: TreeNode, source: string): FileDecorators {
  // No `[` and no `extern` means no attribute and no extern alias: skip the tree walk.
  const nodes = source.includes("[") || source.includes("extern") ? root.descendantsOfType(["attribute", "extern_alias_directive"]) : [];
  const attributes = nodes.filter((node) => node.type === "attribute");
  const syntax = syntaxError(root);
  const directiveError = syntax !== null && MAY_HOLD_GLOBAL_USING.test(source) && directiveRegionHasError(root);
  const facts = usingFacts(root, attributes.length > 0, nodes.filter((node) => node.type === "extern_alias_directive"));
  // A syntax error in the directive region may have hidden a `global using`: other files count this one as unread.
  const global = directiveError ? { usings: [], aliases: [], ...facts.global, notRead: facts.global?.notRead ?? NOT_READ_SYNTAX } : facts.global;
  const inactive = source.includes("#if") ? inactiveTest(root) : null;
  const { applications, skipped, argumentsDropped, tooMany } = collectApplications(attributes, source, facts, inactive);
  const extraction = extractCsharpClassMembers(root, source, (node) => siteOf(source, node, null), inactive);
  const reason = syntax
    ?? (tooMany ? TOO_MANY_ATTRIBUTES : null)
    ?? (extraction.tooMany ? TOO_MANY_MEMBERS : null)
    ?? (extraction.tooDeep ? TYPE_TOO_DEEP : null)
    ?? (extraction.basesTooLong ? BASES_TOO_LONG : null)
    ?? (extraction.signatureTooLong ? SIGNATURE_TOO_LONG : null)
    ?? inactiveFlag(root, skipped + extraction.skipped);
  // Arguments over budget only drop values: it never masks another reason of the file.
  let parseError = reason;
  if (argumentsDropped) parseError = reason === null ? ARGUMENTS_OVER_BUDGET : `${reason}; ${ARGUMENTS_OVER_BUDGET}`;
  return { applications, members: extraction.members, parseError, csharp: { blocks: applications.length > 0 ? facts.blocks : [], global } };
}
