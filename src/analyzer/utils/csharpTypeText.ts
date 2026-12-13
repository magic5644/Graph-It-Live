import { createHash } from "node:crypto";
import type { Node } from "web-tree-sitter";
import { limitError, MAX_CSHARP_ID_CHARS, MAX_CSHARP_NAME_CHARS, MAX_CSHARP_SYMBOLS_PER_FILE, type OutputBudget } from "../languages/csharpLimits";
import { visibleText } from "./skippedFiles";

/** What a read of one side needs: where errors point, what is charged, which type parameters are in scope. */
export interface ReadContext {
  filePath: string;
  rootDir: string | undefined;
  budget: OutputBudget;
  /** Type parameter name -> `!i` (declaring type) or `!!i` (method); shared, pushed and popped by the walk. */
  typeParams: Map<string, string>;
  /** Declarations met so far (types, members, enum members, accessors). */
  declared: number;
  /** `using X = T;` aliases of the file by name -> canonical target; null when the name has two targets. */
  aliases: Map<string, string | null>;
  /** Canonical texts that name an ambiguous alias. */
  uncertain: Set<string>;
}

export const limit = (ctx: ReadContext, what: string, count: number, cap: number): Error => limitError(what, count, cap, ctx.filePath, ctx.rootDir);

/** Counts one declaration; the cap throws mid-walk, so a huge file stops early. */
export function tick(ctx: ReadContext): void {
  if (++ctx.declared > MAX_CSHARP_SYMBOLS_PER_FILE) throw limit(ctx, "declarations", ctx.declared, MAX_CSHARP_SYMBOLS_PER_FILE);
}

/** Checks the span of `node` BEFORE any text of it is built. */
export function assertSpan(ctx: ReadContext, node: Node, what: string, cap: number): void {
  const span = node.endIndex - node.startIndex;
  if (span > cap) throw limit(ctx, what, span, cap);
}

/** A declared name: bounded, visible, charged. */
export function nameOf(ctx: ReadContext, node: Node | null): string {
  if (!node) return "";
  assertSpan(ctx, node, "name length", MAX_CSHARP_NAME_CHARS);
  return ctx.budget.charge(visibleText(node.text));
}

const ALIASES: Readonly<Record<string, string>> = {
  Int32: "int", Int64: "long", UInt32: "uint", UInt64: "ulong", Int16: "short", UInt16: "ushort", Byte: "byte", SByte: "sbyte",
  Boolean: "bool", Single: "float", Double: "double", Decimal: "decimal", Char: "char", String: "string", Object: "object",
};
const ALIAS_PATTERN = /(?<![\w.@])(?:System\.)?(Int32|Int64|UInt32|UInt64|Int16|UInt16|Byte|SByte|Boolean|Single|Double|Decimal|Char|String|Object)(?![\w@])/g;
const WORD = /\w|@/;

interface Token {
  text: string;
  identifier: boolean;
}

/** `(int a, string b)`: the element names are no part of the type. */
const isTupleElementName = (field: string | null, node: Node): boolean => field === "name" && node.parent?.type === "tuple_element";

/** The leaf tokens of `node` in order, comments and tuple element names left out; one iterative cursor pass. */
function leafTokens(node: Node): Token[] {
  const tokens: Token[] = [];
  const cursor = node.walk();
  const rootDepth = cursor.currentDepth;
  try {
    for (;;) {
      const current = cursor.currentNode;
      const skipped = current.type === "comment" || isTupleElementName(cursor.currentFieldName, current);
      if (!skipped && current.childCount === 0) tokens.push({ text: current.text, identifier: current.type === "identifier" });
      if (!skipped && cursor.gotoFirstChild()) continue;
      for (;;) {
        if (cursor.currentDepth <= rootDepth) return tokens;
        if (cursor.gotoNextSibling()) break;
        cursor.gotoParent();
      }
    }
  } finally {
    cursor.delete();
  }
}

/**
 * The comparable text of a type (or constraint) node: leaf tokens only, `global::` and the keyword aliases folded,
 * type parameters renamed by position. One tokenisation and one `Map` lookup per identifier, so the cost is linear in the text.
 */
export function canonicalText(ctx: ReadContext, node: Node): string {
  assertSpan(ctx, node, "type text length", MAX_CSHARP_ID_CHARS);
  let text = "";
  let previous = "";
  let ambiguous = false;
  for (const token of leafTokens(node)) {
    const free = token.identifier && previous !== "." && previous !== "::";
    const param = free ? ctx.typeParams.get(token.text) : undefined;
    const alias = free && param === undefined ? ctx.aliases.get(token.text) : undefined;
    ambiguous ||= alias === null;
    const next = param ?? alias ?? token.text;
    text += previous !== "" && WORD.test(previous.at(-1) as string) && WORD.test(next[0]) ? ` ${next}` : next;
    // An alias target can be as long as a type text: the expansion of many of them is bounded as it grows.
    if (alias && text.length > MAX_CSHARP_ID_CHARS) throw limit(ctx, "type text length", text.length, MAX_CSHARP_ID_CHARS);
    previous = token.text;
  }
  const folded = visibleText(text.replaceAll("global::", "").replaceAll(ALIAS_PATTERN, (_all, name: string) => ALIASES[name]));
  if (ambiguous) ctx.uncertain.add(folded);
  return ctx.budget.charge(folded);
}

/**
 * The comparable text of a `const` initializer: leaf tokens joined by one space (comments and layout left out). A long one
 * (a text constant can be a whole script) is compared by digest, so a legal file is never refused for it.
 */
export function valueText(ctx: ReadContext, node: Node): string {
  const span = node.endIndex - node.startIndex;
  if (span > MAX_CSHARP_ID_CHARS) return ctx.budget.charge(`#${createHash("sha256").update(node.text).digest("hex").slice(0, 16)} (${span} chars)`);
  return ctx.budget.charge(visibleText(leafTokens(node).map((token) => token.text).join(" ")));
}
