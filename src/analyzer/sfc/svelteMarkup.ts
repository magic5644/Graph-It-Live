import type { TemplateUsage } from "./vueTemplate";

const anyOf = (flags: string, ...parts: RegExp[]): RegExp => new RegExp(parts.map((part) => part.source).join("|"), flags);
const inOrder = (...parts: RegExp[]): RegExp => new RegExp(parts.map((part) => part.source).join(""));

/** Captures the name after a dot without reading past the name before it. */
const MEMBER_AHEAD = /(?=(?:\s{0,99}\??\.\s{0,99}([A-Za-z_$][\w$]*))?)/;

/**
 * Outside `{...}`: the start of a block to skip, an expression start, a directive naming a value (`use:tip`, the
 * `class:on` shorthand), a component tag (`<Card>`, `<ui.Card>`). The repeats of this file are bounded: a hostile file
 * stays linear to read.
 */
const MARKUP_TOKEN = anyOf("g",
  /<(?:script|style)(?=[\s>])|<!--/,
  /\{/,
  inOrder(/(?<=\s)/, /(?:use|transition|in|out|animate|(?:class|style|bind)(?=:[\w$|]+[^\w$|=]))/, /:([\w$]+)/, MEMBER_AHEAD),
  inOrder(/<([A-Z][\w$]*|[a-z_$][\w$]*(?=\.))/, MEMBER_AHEAD),
);

/** What ends a skipped block; an unclosed one runs to the end of the file. `<Style>` is a component, not a block. */
const BLOCK_END = new Map([["<script", "</script"], ["<style", "</style"], ["<!--", "-->"]]);

/** Inside `{...}`: text to skip (comments, one-line strings, regex literals), a delimiter, or a name and its dots. */
const EXPRESSION_TOKEN = anyOf("g",
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*/,
  /'(?:\\.|[^'\\\n]){0,999}'/,
  /"(?:\\.|[^"\\\n]){0,999}"/,
  /(?<=[(,=>:!&|?] ?)\/(?:\\.|[^/\\\n]){1,999}\//,
  /[{}`]/,
  inOrder(/(?:(\.{3}|\.)\s*)?([A-Za-z_$][\w$]*)/, MEMBER_AHEAD),
);

/** Inside a template literal: only `${` and the closing backtick matter. */
const LITERAL_TOKEN = /\\[\s\S]|\$\{|`/g;

/** `member`: the name after the dot (`ui.Card`), the export used when `name` is a namespace import. */
export type SvelteMarkupUsage = TemplateUsage & { member?: string };

type MarkupName = Pick<SvelteMarkupUsage, "kind" | "name" | "member"> & { start: number };

/**
 * The script bindings a `.svelte` file's markup uses, at their lines in the file.
 * shortcut: scopes are not tracked, so a local of the same name (`{#each xs as fmt}`) counts as a use; parse with the
 * Svelte compiler if exact uses are needed.
 */
export function analyzeSvelteMarkup(content: string, bindings: ReadonlySet<string>): SvelteMarkupUsage[] {
  const usages: SvelteMarkupUsage[] = [];
  let line = 1;
  let lineStart = 0;
  let lineEnd = content.indexOf("\n");
  for (const { kind, name, member, start } of markupNames(content)) {
    // `$count` reads the store `count`.
    const bound = !bindings.has(name) && name.startsWith("$") ? name.slice(1) : name;
    if (!bindings.has(bound)) continue;
    while (lineEnd !== -1 && lineEnd < start) {
      line++;
      lineStart = lineEnd + 1;
      lineEnd = content.indexOf("\n", lineStart);
    }
    usages.push({ kind, name: bound, member, line, column: start - lineStart });
  }
  return usages;
}

function* markupNames(markup: string): Generator<MarkupName> {
  // The open `{` and backticks: empty in plain markup.
  const open: string[] = [];
  let position = 0;
  for (;;) {
    const top = open.at(-1);
    const token = tokenFor(top);
    token.lastIndex = position;
    const match = token.exec(markup);
    if (!match) return;
    position = token.lastIndex;
    const blockEnd = BLOCK_END.get(match[0]);
    if (blockEnd) {
      const end = markup.indexOf(blockEnd, position);
      if (end === -1) return;
      position = end + blockEnd.length;
      continue;
    }
    if (moveDelimiter(open, match[0])) continue;
    const name = top === undefined ? markupName(match) : expressionName(match, markup.slice(position, position + 20));
    if (name) yield { ...name, start: position - name.name.length };
  }
}

function tokenFor(top: string | undefined): RegExp {
  if (top === undefined) return MARKUP_TOKEN;
  return top === "`" ? LITERAL_TOKEN : EXPRESSION_TOKEN;
}

/** Opens or closes a `{` or a template literal; false when `text` is no delimiter. */
function moveDelimiter(open: string[], text: string): boolean {
  if (text === "}" || (text === "`" && open.at(-1) === "`")) open.pop();
  else if (text === "{" || text === "${") open.push("{");
  else if (text === "`") open.push("`");
  else return false;
  return true;
}

function markupName([, directive, exported, component, part]: RegExpExecArray): Omit<MarkupName, "start"> {
  return directive ? { kind: "reference", name: directive, member: exported } : { kind: "component", name: component, member: part };
}

/** Undefined for skipped text and for a property (`x.name`). */
function expressionName([, dots, name, member]: RegExpExecArray, after: string): Omit<MarkupName, "start"> | undefined {
  if (!name || dots === ".") return undefined;
  return { kind: /^\s*\(/.test(after) ? "call" : "reference", name, member };
}
