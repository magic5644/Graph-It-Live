/**
 * Deepest nesting of `(`, `[` and `{` in a source text, string literals and comments left out; stops counting
 * past `cap` and returns `cap + 1`. The TypeScript parser recurses once per level: the shallowest overflow
 * measured is 594 levels (`foo(` nested, 1 MB main-thread stack), the deepest bracket nesting across 22,015
 * source files of this repository and its dependencies is 37. shortcut: a regex literal holding a bracket
 * can inflate the count by a few levels, far below the cap; use the TypeScript scanner if that ever matters.
 */
export function bracketDepth(text: string, cap: number): number {
  let depth = 0;
  let deepest = 0;
  const end = text.length;
  let i = 0;
  while (i < end) {
    const code = text.codePointAt(i);
    if (code === 40 || code === 91 || code === 123) {
      depth++;
      if (depth > deepest) deepest = depth;
      if (deepest > cap) return cap + 1;
    } else if (code === 41 || code === 93 || code === 125) {
      if (depth > 0) depth--;
    } else if (code === 34 || code === 39 || code === 96) {
      i = skipString(text, i, code);
    } else if (code === 47) {
      i = skipComment(text, i);
    }
    i++;
  }
  return deepest;
}

/** Index of the last char of the string literal opened at `start`; an unclosed `'` or `"` ends at its line. */
function skipString(text: string, start: number, quote: number): number {
  let i = start + 1;
  while (i < text.length) {
    const code = text.codePointAt(i);
    if (code === 92) i++;
    else if (code === quote) return i;
    else if (code === 10 && quote !== 96) return i - 1;
    i++;
  }
  return text.length;
}

/** Index of the last char of the comment opened at `start`, or `start` when it is not a comment. */
function skipComment(text: string, start: number): number {
  const next = text.codePointAt(start + 1);
  if (next === 47) {
    const end = text.indexOf("\n", start);
    return end < 0 ? text.length : end - 1;
  }
  if (next !== 42) return start;
  const end = text.indexOf("*/", start + 2);
  return end < 0 ? text.length : end + 1;
}
