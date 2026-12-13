/**
 * Text-level `#if` handling for the second parse of a refused C# file: no symbol is defined, so a branch holds when its
 * condition is true with every name false. Lines, not syntax nodes, because a directive that splits a type header is
 * an error node in the tree and carries no condition.
 * shortcut: a line that starts with `#if` inside a verbatim string or a block comment is read as a directive; it only
 * costs a file that was already refused, and upgrade when such a file shows up in a corpus.
 */

const DIRECTIVE = /^[ \t]*#[ \t]*(if|elif|else|endif)\b(.*)$/;
const TOKEN = /&&|\|\||==|!=|[!()]|\w+/g;

/** `a || b`, `a && b`, `a == b`, `a != b`, `!a`, `(a)`, `true`, `false`, any other name is false. */
function holds(condition: string): boolean {
  const comment = condition.indexOf("//");
  const tokens = (comment < 0 ? condition : condition.slice(0, comment)).match(TOKEN) ?? [];
  let at = 0;
  const peek = () => tokens[at];
  const primary = (): boolean => {
    const token = tokens[at++];
    if (token === "(") {
      const value = or();
      at++;
      return value;
    }
    if (token === "!") return !primary();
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
function step(groups: Group[], kind: string, condition: string): boolean {
  const top = groups.at(-1);
  if (kind === "if") {
    const parentActive = top?.active ?? true;
    const active = parentActive && holds(condition);
    groups.push({ parentActive, taken: active, active });
    return !active;
  }
  if (kind === "endif") {
    groups.pop();
    return false;
  }
  if (!top) return false;
  top.active = top.parentActive && !top.taken && (kind === "else" || holds(condition));
  top.taken ||= top.active;
  return !top.active;
}

const blank = (line: string): string => line.replaceAll(/[^\r\n]/g, " ");

/**
 * `text` with every `#if`/`#elif`/`#else`/`#endif` line and every line of an inactive branch replaced by spaces (offsets
 * and line numbers stay), and the number of inactive branches; null when the text holds no such directive.
 */
export function blankConditionals(text: string): { text: string; inactive: number } | null {
  const groups: Group[] = [];
  let inactive = 0;
  let found = false;
  const lines = text.split(/(?<=\n)/).map((line) => {
    const directive = DIRECTIVE.exec(line.replace(/\r?\n$/, ""));
    if (directive) {
      found = true;
      if (step(groups, directive[1], directive[2])) inactive++;
      return blank(line);
    }
    return groups.at(-1)?.active === false ? blank(line) : line;
  });
  return found ? { text: lines.join(""), inactive } : null;
}
