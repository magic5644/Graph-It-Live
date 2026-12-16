/**
 * `global using` facts of a C# file that is not indexed (a bound refused it, #925). The language puts every global
 * using before any other declaration, so a bounded prefix is enough: the scan stops at the first token that is not a
 * using, extern alias, comment or plain preprocessor line. A prefix that ends before the usings end stays unread.
 * Work is linear in the prefix bytes: one pass, every step advances the cursor, nothing is parsed with WASM.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { MAX_CSHARP_GLOBAL_PREFIX_BYTES, MAX_CSHARP_USING_CHARS, MAX_CSHARP_USINGS_PER_FILE } from "../languages/csharpLimits";
import type { CsharpGlobalFacts } from "./decoratorTypes";

const UNREAD = (notRead: string): CsharpGlobalFacts => ({ usings: [], aliases: [], notRead });
const CONDITIONAL = /^#\s*(if|elif|else|endif)\b/;
const WORD = /[A-Za-z_@][\w@]*/y;
const EXTERN = /^extern alias [\w@]+$/;
const USING = /^(global )?using (static )?(?:([\w@]+) ?= ?)?(.+)$/;

/** Index after whitespace, comments and plain preprocessor lines; -1 at a conditional directive (inactive code may hide usings). */
function skipTrivia(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\r" || c === "\n") i += 1;
    else if (c === "/" && text[i + 1] === "/") i = lineEnd(text, i);
    else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
    } else if (c === "#") {
      const end = lineEnd(text, i);
      if (CONDITIONAL.test(text.slice(i, end))) return -1;
      i = end;
    } else break;
  }
  return i;
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end === -1 ? text.length : end;
}

/** The statement up to its `;` with comments blanked and spaces collapsed; null when it has no `;` or is over the cap. */
function statementAt(text: string, from: number): { text: string; end: number } | "over" | null {
  let out = "";
  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === ";") return { text: out.replaceAll(/\s+/g, " ").trim(), end: i + 1 };
    if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      const next = skipTrivia(text, i);
      if (next === -1) return null;
      out += " ";
      i = next;
    } else {
      out += c;
      i += 1;
    }
    if (out.length > MAX_CSHARP_USING_CHARS + 32) return "over";
  }
  return null;
}

/** One directive added to `facts` (a plain `using` adds nothing); false when the statement is not a using. */
function addDirective(statement: string, facts: CsharpGlobalFacts): boolean {
  const match = USING.exec(statement);
  if (!match) return false;
  const [, isGlobal, isStatic, alias, written] = match;
  if (isGlobal === undefined) return true;
  const target = written.replaceAll(" ", "").replace(/^global::/, "");
  if (isStatic !== undefined) facts.statics = [...(facts.statics ?? []), target];
  else if (alias === undefined) facts.usings.push(target);
  else facts.aliases.push([alias, target]);
  return true;
}

/** The index after the directive at `from`; null when the head of declarations starts here; a string is the unread reason. */
function readDirective(text: string, from: number, truncated: boolean, facts: CsharpGlobalFacts): number | null | string {
  WORD.lastIndex = from;
  const word = WORD.exec(text)?.[0];
  if (word !== "global" && word !== "using" && word !== "extern") return null;
  const statement = statementAt(text, from);
  if (statement === "over") return "using directive too long";
  if (statement === null) return truncated ? "prefix" : null;
  const isDirective = word === "extern" ? EXTERN.test(statement.text) : addDirective(statement.text, facts);
  return isDirective ? statement.end : null;
}

/** `truncated`: the text is a prefix of a longer file. Never throws; unread facts carry `notRead`. */
export function scanGlobalUsings(text: string, truncated: boolean): CsharpGlobalFacts {
  const facts: CsharpGlobalFacts = { usings: [], aliases: [] };
  let i = text.codePointAt(0) === 0xfeff ? 1 : 0;
  for (let count = 0; ; count += 1) {
    i = skipTrivia(text, i);
    if (i === -1) return UNREAD("preprocessor conditional");
    if (i >= text.length) return truncated ? UNREAD("prefix") : facts;
    const next = readDirective(text, i, truncated, facts);
    if (next === null) return facts;
    if (typeof next === "string") return UNREAD(next);
    if (count >= MAX_CSHARP_USINGS_PER_FILE) return UNREAD("too many using directives");
    i = next;
  }
}

/** The facts of the first `MAX_CSHARP_GLOBAL_PREFIX_BYTES` of a file; null when it cannot be read. */
export function readGlobalUsingsPrefix(filePath: string): CsharpGlobalFacts | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)); // O_NONBLOCK: a FIFO with no writer must not block the open (undefined on Windows)
    if (!fstatSync(fd).isFile()) return null; // a FIFO or device would block or never end
    const buffer = Buffer.alloc(MAX_CSHARP_GLOBAL_PREFIX_BYTES);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return scanGlobalUsings(buffer.toString("utf8", 0, read), read === buffer.length);
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
