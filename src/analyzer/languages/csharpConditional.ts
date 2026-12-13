/**
 * Text-level `#if` handling for the second parse of a refused C# file: no symbol is defined, so a branch holds when its
 * condition is true with every name false. Lines, not syntax nodes, because a directive that splits a type header is
 * an error node in the tree and carries no condition.
 * shortcut: a line that starts with `#if` inside a verbatim string or a block comment is read as a directive; it only
 * costs a file that was already refused, and upgrade when such a file shows up in a corpus.
 */

import { MAX_NESTING } from "./csharpSyntax";

const DIRECTIVE = /^[ \t]*#[ \t]*(if|elif|else|endif)\b(.*)$/;
const TOKEN = /&&|\|\||==|!=|[!()]|\w+/g;

/** The error of a condition whose `(` and `!` nest deeper than `MAX_NESTING`, when the caller names none. */
const tooDeepError = (depth: number): Error => new Error(`C# conditional directive nested too deep (${depth} > ${MAX_NESTING} levels)`);

/** `a || b`, `a && b`, `a == b`, `a != b`, `!a`, `(a)`, `true`, `false`, any other name is false; `(` and `!` nest at most `MAX_NESTING` deep. */
function holds(condition: string, tooDeep: (depth: number) => Error): boolean {
  const comment = condition.indexOf("//");
  const tokens = (comment < 0 ? condition : condition.slice(0, comment)).match(TOKEN) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  let depth = 0;
  const nested = (read: () => boolean): boolean => {
    if (++depth > MAX_NESTING) throw tooDeep(depth);
    const value = read();
    depth--;
    return value;
  };
  const primary = (): boolean => {
    const token = tokens[at++];
    if (token === "(") {
      const value = nested(or);
      at++;
      return value;
    }
    if (token === "!") return !nested(primary);
    return token === "true";
  };
  const equality = (): boolean => {
    let value = primary();
    while (peek() === "==" || peek() === "!=") value = (tokens[at++] === "==") === (value === primary());
    return value;
  };
  const and = (): boolean => {
    let value = equality();
    while (peek() === "&&") {
      at++;
      value = equality() && value;
    }
    return value;
  };
  function or(): boolean {
    let value = and();
    while (peek() === "||") {
      at++;
      value = and() || value;
    }
    return value;
  }
  return or();
}

interface Group {
  parentActive: boolean;
  taken: boolean;
  active: boolean;
}

/** Moves the open `#if` groups past one directive; true when the branch it starts is inactive. */
function step(groups: Group[], kind: string, condition: string, tooDeep: (depth: number) => Error): boolean {
  const top = groups.at(-1);
  if (kind === "if") {
    const parentActive = top?.active ?? true;
    const active = parentActive && holds(condition, tooDeep);
    groups.push({ parentActive, taken: active, active });
    return !active;
  }
  if (kind === "endif") {
    groups.pop();
    return false;
  }
  if (!top) return false;
  top.active = top.parentActive && !top.taken && (kind === "else" || holds(condition, tooDeep));
  top.taken ||= top.active;
  return !top.active;
}

const blank = (line: string): string => line.replaceAll(/[^\r\n]/g, " ");

/**
 * `text` with every `#if`/`#elif`/`#else`/`#endif` line and every line of an inactive branch replaced by spaces (offsets
 * and line numbers stay), and the number of inactive branches; null when the text holds no such directive.
 * A condition nested deeper than `MAX_NESTING` throws `tooDeep(depth)`.
 */
export function blankConditionals(text: string, tooDeep: (depth: number) => Error = tooDeepError): { text: string; inactive: number } | null {
  const groups: Group[] = [];
  let inactive = 0;
  let found = false;
  const lines = text.split(/(?<=\n)/).map((line) => {
    const directive = DIRECTIVE.exec(line.replace(/\r?\n$/, ""));
    if (directive) {
      found = true;
      if (step(groups, directive[1], directive[2], tooDeep)) inactive++;
      return blank(line);
    }
    return groups.at(-1)?.active === false ? blank(line) : line;
  });
  return found ? { text: lines.join(""), inactive } : null;
}
