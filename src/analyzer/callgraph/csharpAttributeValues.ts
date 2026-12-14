/**
 * Argument values of a C# attribute (#924, ADR-414 addendum C4): pure data built from `attribute_argument` nodes,
 * never evaluated. Same shapes and caps as the TS decorator arguments (`decoratorApplications.ts`).
 */
import type { Node as TreeNode } from "web-tree-sitter";
import { flattenChain, leafText } from "../languages/csharpSyntax";
import {
  boundedText, capString, MAX_ARGUMENT_TEXT, MAX_ARGUMENTS, MAX_LEAF_TEXT, namedChildrenOf, ValueBudget,
} from "./decoratorApplications";
import type { DecoratorApplicationRow, DecoratorArgument, DecoratorValue } from "./decoratorTypes";

/** Parentheses and chains deeper than this stop and cap the row. */
const MAX_HELPER_DEPTH = 32;

const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", a: "\u0007", "0": "\0", "'": "'", '"': '"', "\\": "\\",
};
const ESCAPE = /\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|x[0-9a-fA-F]{1,4}|[\s\S])/g;
const INTEGER_SUFFIX = /(?:ul|lu|u|l)$/i;
const REAL_SUFFIX = /[fdm]$/i;
const LITERAL_STRINGS = new Set(["string_literal", "verbatim_string_literal", "raw_string_literal", "character_literal"]);

function unresolvedValue(source: string, node: TreeNode): DecoratorValue {
  const { text, truncated } = boundedText(source, node, MAX_ARGUMENT_TEXT);
  return truncated ? { status: "unresolved", text, textTruncated: true } : { status: "unresolved", text };
}

/** Cooked value of a regular string or character body, or null when an escape is not decoded or out of range. */
function decodeEscapes(body: string): string | null {
  let failed = false;
  const decoded = body.replaceAll(ESCAPE, (_match, escape: string) => {
    if (escape.length === 1 && escape in SIMPLE_ESCAPES) return SIMPLE_ESCAPES[escape];
    if (escape.length > 1) {
      const codePoint = Number.parseInt(escape.slice(1), 16);
      if (codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
    }
    failed = true;
    return "";
  });
  return failed ? null : decoded;
}

/** The text between the quotes of a string-like literal, decoded; null when not decodable (multi-line raw string, bad escape). */
function literalText(node: TreeNode, text: string): string | null {
  switch (node.type) {
    case "verbatim_string_literal":
      return text.slice(2, -1).replaceAll('""', '"');
    case "raw_string_literal": {
      if (text.includes("\n")) return null;
      const quotes = text.length - text.replace(/^"+/, "").length;
      return text.slice(quotes, text.length - quotes);
    }
    default:
      return decodeEscapes(text.slice(1, -1));
  }
}

function stringValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  if (!budget.readLeaf(node.endIndex - node.startIndex)) return null;
  const decoded = literalText(node, source.slice(node.startIndex, node.endIndex));
  return decoded === null ? unresolvedValue(source, node) : { status: "resolved", value: capString(decoded) };
}

/** An integer or real literal as a number, null when it is not a safe, finite one. */
function numberOf(node: TreeNode, text: string): number | null {
  const body = text.replaceAll("_", "");
  if (node.type === "real_literal") {
    const value = Number(body.replace(REAL_SUFFIX, ""));
    return Number.isFinite(value) ? value : null;
  }
  const stripped = body.replace(INTEGER_SUFFIX, "");
  const value = /^0[bB]/.test(stripped) ? Number.parseInt(stripped.slice(2), 2) : Number(stripped);
  return Number.isSafeInteger(value) ? value : null;
}

function numberValue(source: string, node: TreeNode, budget: ValueBudget, sign = 1): DecoratorValue | null {
  if (!budget.readLeaf(node.endIndex - node.startIndex)) return null;
  const value = numberOf(node, source.slice(node.startIndex, node.endIndex));
  return value === null ? unresolvedValue(source, node) : { status: "resolved", value: sign * value };
}

/** `a.b.c` as dotted names, null when it holds anything else (a qualifier, a generic, a call). */
function dottedName(node: TreeNode, budget: ValueBudget): string[] | null {
  const chain = flattenChain(node);
  if (!chain) return null;
  if (chain.segs.length > MAX_HELPER_DEPTH) {
    budget.helperCapped = true;
    return null;
  }
  return chain.qualifier !== null || chain.segs.some((seg) => seg.arity > 0) ? null : chain.segs.map((seg) => seg.name);
}

function identifierValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  if (!budget.readLeaf(Math.min(node.endIndex - node.startIndex, MAX_LEAF_TEXT))) return null;
  const names = dottedName(node, budget);
  if (budget.helperCapped) return null;
  return names === null ? unresolvedValue(source, node) : { status: "resolved", value: { identifier: capString(names.join(".")) } };
}

function typeofValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  const type = node.childForFieldName("type") ?? node.namedChildren.find((child) => child.type !== "comment") ?? null;
  if (!type || type.endIndex - type.startIndex > MAX_ARGUMENT_TEXT) return unresolvedValue(source, node);
  const text = leafText(type, MAX_ARGUMENT_TEXT);
  if (text === null || !budget.readLeaf(text.length)) return text === null ? unresolvedValue(source, node) : null;
  return { status: "resolved", value: { type: capString(text) } };
}

function nameofValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  const args = node.childForFieldName("arguments");
  const only = args?.namedChildren.filter((child) => child.type === "argument");
  const expression = only?.length === 1 ? namedChildrenOf(only[0]).at(-1) : undefined;
  const names = expression ? dottedName(expression, budget) : null;
  if (budget.helperCapped) return null;
  return names === null ? unresolvedValue(source, node) : { status: "resolved", value: capString(names.at(-1) ?? "") };
}

function unwrap(node: TreeNode, budget: ValueBudget): TreeNode | null {
  let current = node;
  for (let depth = 0; depth <= MAX_HELPER_DEPTH; depth += 1) {
    if (current.type !== "parenthesized_expression") return current;
    const inner = namedChildrenOf(current)[0];
    if (!inner) return null;
    current = inner;
  }
  budget.helperCapped = true;
  return null;
}

function signedValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null {
  const operator = node.child(0)?.text;
  const operand = namedChildrenOf(node)[0];
  const isNumber = operand?.type === "integer_literal" || operand?.type === "real_literal";
  if ((operator !== "-" && operator !== "+") || !isNumber) return unresolvedValue(source, node);
  return numberValue(source, operand, budget, operator === "-" ? -1 : 1);
}

function elementsOf(node: TreeNode): TreeNode[] {
  const list = node.type === "collection_expression" ? node : node.namedChildren.find((child) => child.type === "initializer_expression") ?? node;
  return namedChildrenOf(list);
}

function arrayValue(source: string, node: TreeNode, depth: number, budget: ValueBudget): DecoratorValue | null {
  const items: DecoratorValue[] = [];
  for (const element of elementsOf(node)) {
    const inner = element.type === "collection_element" ? namedChildrenOf(element)[0] : element;
    const spread = inner?.type === "spread_element";
    const expression = inner?.type === "expression_element" ? (namedChildrenOf(inner)[0] ?? inner) : inner;
    const item = !inner || spread ? unresolvedValue(source, element) : buildValue(source, expression ?? inner, depth + 1, budget);
    if (item === null) return null;
    items.push(item);
  }
  return { status: items.every((item) => item.status === "resolved") ? "resolved" : "partial", value: items };
}

function leafValue(source: string, node: TreeNode, budget: ValueBudget): DecoratorValue | null | undefined {
  if (LITERAL_STRINGS.has(node.type)) return stringValue(source, node, budget);
  switch (node.type) {
    case "integer_literal":
    case "real_literal":
      return numberValue(source, node, budget);
    case "boolean_literal":
      return { status: "resolved", value: node.text === "true" };
    case "null_literal":
      return { status: "resolved", value: null };
    default:
      return undefined;
  }
}

/** Value of an expression node, or null when a cap is hit (the caller drops the whole value). */
function buildValue(source: string, node: TreeNode, depth: number, budget: ValueBudget): DecoratorValue | null {
  if (!budget.visit(depth)) return null;
  const inner = unwrap(node, budget);
  if (!inner) return budget.helperCapped ? null : unresolvedValue(source, node);
  const leaf = leafValue(source, inner, budget);
  if (leaf !== undefined) return leaf;
  switch (inner.type) {
    case "prefix_unary_expression":
      return signedValue(source, inner, budget);
    case "identifier":
    case "member_access_expression":
      return identifierValue(source, inner, budget);
    case "typeof_expression":
      return typeofValue(source, inner, budget);
    case "invocation_expression":
      return inner.childForFieldName("function")?.text === "nameof" ? nameofValue(source, inner, budget) : unresolvedValue(source, inner);
    case "implicit_array_creation_expression":
    case "array_creation_expression":
    case "collection_expression":
      return arrayValue(source, inner, depth, budget);
    default:
      return unresolvedValue(source, inner);
  }
}

/** The name and the value expression of an `attribute_argument`: `Roles = "x"`, `scope: 1`, or a positional value. */
function splitArgument(argument: TreeNode): { name: TreeNode | null; expression: TreeNode | null } {
  const name = argument.childForFieldName("name");
  const parts = namedChildrenOf(argument).filter((child) => child.id !== name?.id);
  return { name, expression: parts.at(-1) ?? null };
}

function nameFields(name: TreeNode | null, argument: TreeNode): Pick<DecoratorArgument, "name" | "nameKind"> {
  if (!name) return {};
  const separator = argument.children.find((child) => child.type === "=" || child.type === ":");
  return { name: capString(name.text), nameKind: separator?.type === ":" ? "parameter" : "property" };
}

function argumentOf(source: string, argument: TreeNode, budget: ValueBudget): DecoratorArgument {
  const { name, expression } = splitArgument(argument);
  const target = expression ?? argument;
  const { text, truncated } = boundedText(source, target, MAX_ARGUMENT_TEXT);
  const textFields = truncated ? { text, textTruncated: true as const } : { text };
  const value = expression ? buildValue(source, expression, 1, budget) : unresolvedValue(source, argument);
  const base = value === null ? { status: "partial" as const, valueTruncated: true as const } : value;
  return { ...base, ...textFields, ...nameFields(name, argument) };
}

/** The arguments of an `attribute` node: at most 20, one budget for the attribute. */
export function readCsharpArguments(source: string, attribute: TreeNode): Pick<DecoratorApplicationRow, "arguments" | "argumentsTruncated" | "argumentCount" | "capped"> {
  const list = attribute.namedChildren.find((child) => child.type === "attribute_argument_list");
  const nodes = list ? list.namedChildren.filter((child) => child.type === "attribute_argument") : [];
  const budget = new ValueBudget();
  const args = nodes.slice(0, MAX_ARGUMENTS).map((node) => argumentOf(source, node, budget));
  const capped = nodes.length > MAX_ARGUMENTS || args.some((arg) => "valueTruncated" in arg) || budget.helperCapped;
  return {
    arguments: args,
    ...(nodes.length > MAX_ARGUMENTS ? { argumentsTruncated: true as const, argumentCount: nodes.length } : {}),
    ...(capped ? { capped: true as const } : {}),
  };
}
