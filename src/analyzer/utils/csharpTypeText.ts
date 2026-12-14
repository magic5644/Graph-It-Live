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

const INTEGER_LITERAL = /^(-?)(0[xX][0-9a-fA-F_]+|0[bB][01_]+|\d[\d_]*)[uUlL]{0,2}$/;

/** The value of an integer literal (`-1`, `0x10`, `1_000L`); undefined for any other expression. */
export function integerValue(text: string | undefined): bigint | undefined {
  const match = text !== undefined && text.length <= 40 ? INTEGER_LITERAL.exec(text) : null;
  if (!match) return undefined;
  const value = BigInt(match[2].replaceAll("_", ""));
  return match[1] ? -value : value;
}

const REAL_SHAPE = /^([+-]?)([\d_.]+(?:[eE][+-]?\d+)?)([fFdD]?)$/;
const REAL_NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** The value and the lower-case suffix (`f`, `d` or none) of a real literal; undefined for an integer, `decimal`, or a value that is not finite. */
function realParts(text: string): { value: number; suffix: string } | undefined {
  const match = REAL_SHAPE.exec(text);
  if (!match || /(^|[^\d])_|_([^\d]|$)/.test(match[2])) return undefined;
  const [, sign, body, suffix] = match;
  const digits = body.replaceAll("_", "");
  // An integer without a suffix is not a real literal; `1d` and `1e1` are.
  if (!REAL_NUMBER.test(digits) || (suffix === "" && /^\d+$/.test(digits))) return undefined;
  const value = Number(`${sign}${digits}`);
  return Number.isFinite(value) ? { value, suffix: suffix.toLowerCase() } : undefined;
}

/** The number as text, keeping the sign of zero (`-0.0` and `0.0` store different values: `1 / x` tells them apart). */
const numberText = (value: number): string => (Object.is(value, -0) ? "-0" : String(value));

/** `r:f:1` for `1f` and `1.0F`, `r:d:1` for `1d` and `1.0`: the type by suffix and the value as a number. */
function realKey(text: string): string | undefined {
  const real = realParts(text);
  return real ? `r:${real.suffix || "d"}:${numberText(real.value)}` : undefined;
}

/** The value a `float` or `double` constant stores for a numeric literal (`1`, `0x10`, `1e2`, `1f`): `n:` and the number, `float` rounded to single precision; undefined for any other text. */
function storedKey(text: string, declared: string): string | undefined {
  const compact = text.replace(/^\+/, "");
  const integer = integerValue(compact);
  const real = integer === undefined ? realParts(compact) : undefined;
  let value = integer === undefined ? real?.value : Number(integer);
  if (value === undefined) return undefined;
  if (declared === "float" || real?.suffix === "f") value = Math.fround(value);
  return Number.isFinite(value) ? `n:${numberText(value)}` : undefined;
}

/** `(-1)` and `(1)` are `-1` and `1`: parentheses around a numeric literal or a signed one change nothing. Any other expression keeps its tokens. */
function unwrapNumber(tokens: string[]): string[] {
  let from = 0;
  let to = tokens.length;
  while (to - from >= 3 && tokens[from] === "(" && tokens[to - 1] === ")") {
    from++;
    to--;
  }
  const inner = tokens.slice(from, to);
  const signed = inner.length === 2 && (inner[0] === "-" || inner[0] === "+");
  const literal = (inner.length === 1 || signed) && /^[\d.]/.test(inner.at(-1) as string);
  return from > 0 && literal ? inner : tokens;
}

/** The code unit of a character literal (`'a'`, `'\x61'` and `'\u0061'` are one value). */
function charKey(literal: string): string {
  const inner = literal.slice(1, -1);
  return String((inner.startsWith("\\") ? decodeEscape(inner) : inner).codePointAt(0));
}

const ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", r: "\r", "0": "\0", a: "\u0007", b: "\b", f: "\f", v: "\v", "\\": "\\", '"': '"', "'": "'" };

/** The character an escape sequence of a string literal stands for; the sequence itself when it is not one we know. */
function decodeEscape(text: string): string {
  const kind = text[1];
  if (kind === "u" || kind === "U" || kind === "x") {
    const code = Number.parseInt(text.slice(2), 16);
    return Number.isNaN(code) || code > 0x10_ff_ff ? text : String.fromCodePoint(code);
  }
  return ESCAPES[kind] ?? text;
}

/** One child of a plain string literal: its decoded value (the quotes are no part of it). */
function literalPart(child: Node): string {
  if (child.type === "escape_sequence") return decodeEscape(child.text);
  return child.type === "string_literal_content" ? child.text : "";
}

/** The value of a plain or verbatim string literal (`"a"` and `@"a"` are the same string); undefined for any other node. */
function stringValue(node: Node): string | undefined {
  if (node.type === "verbatim_string_literal") return node.text.slice(2, -1).replaceAll('""', '"');
  if (node.type !== "string_literal") return undefined;
  return node.children.map(literalPart).join("");
}

/**
 * A `const` initializer as the text shown and the key compared. Integer literals compare by value (`1` = `0x1` = `1L`),
 * string literals by their decoded value (`"a"` = `@"a"`), anything else by its leaf tokens joined by one space (comments
 * and layout left out). A long one (a text constant can be a whole script) is compared by digest, so a legal file is never refused for it.
 */
export function valueTexts(ctx: ReadContext, node: Node, declared = ""): { text: string; key: string } {
  const span = node.endIndex - node.startIndex;
  if (span > MAX_CSHARP_ID_CHARS) {
    const digest = ctx.budget.charge(`#${createHash("sha256").update(node.text).digest("hex").slice(0, 16)} (${span} chars)`);
    return { text: digest, key: digest };
  }
  const tokens = unwrapNumber(leafTokens(node).map((token) => token.text));
  const compact = tokens.join("");
  // `-1` is one literal for the reader, though the tokens are two.
  const signed = tokens.length === 2 && (tokens[0] === "-" || tokens[0] === "+");
  const text = ctx.budget.charge(visibleText(signed ? compact : tokens.join(" ")));
  const stored = span <= 40 && (declared === "float" || declared === "double") ? storedKey(compact, declared) : undefined;
  if (stored !== undefined) return { text, key: ctx.budget.charge(stored) };
  const number = span <= 40 ? integerValue(compact) : undefined;
  if (number !== undefined) return { text, key: ctx.budget.charge(`i:${number}`) };
  const real = span <= 40 ? realKey(compact) : undefined;
  if (real !== undefined) return { text, key: ctx.budget.charge(real) };
  if (node.type === "character_literal") return { text: ctx.budget.charge(visibleText(node.text)), key: ctx.budget.charge(`c:${charKey(node.text)}`) };
  const value = stringValue(node);
  if (value === undefined) return { text, key: text };
  // A string literal is shown as written, not as its tokens joined by spaces.
  return { text: ctx.budget.charge(visibleText(node.text)), key: ctx.budget.charge(`s:${JSON.stringify(value)}`) };
}
