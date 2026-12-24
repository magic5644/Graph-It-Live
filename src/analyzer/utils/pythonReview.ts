import { PYTHON_PARSE_TIME_LIMIT } from "../languages/pythonSignatureParser";
import { NOTE_PREFIX } from "./csharpSignatures";

/** Limitation prefix of a review whose Python files were not compared; such a result must never be cached: it describes the run. */
export const PYTHON_INIT_LIMITATION = "Python signature comparison unavailable";

interface NotedResult { breakingChanges: unknown[]; nonBreakingChanges: string[] }

/**
 * Moves what was not compared to `limitations`, and drops the results it leaves empty. A result without a note is
 * returned as it is: the gate finds its removals by identity.
 */
export function takeNotes<T extends NotedResult>(results: T[], relativePath: string, limitations: string[]): T[] {
  return results.flatMap((result) => {
    const kept = result.nonBreakingChanges.filter((line) => !line.startsWith(NOTE_PREFIX));
    if (kept.length === result.nonBreakingChanges.length) return [result];
    for (const note of result.nonBreakingChanges.filter((line) => line.startsWith(NOTE_PREFIX))) {
      const limitation = `${relativePath}: ${note}`;
      if (!limitations.includes(limitation)) limitations.push(limitation);
    }
    return kept.length === 0 && result.breakingChanges.length === 0 ? [] : [{ ...result, nonBreakingChanges: kept }];
  });
}

/** Whether a comparison was cut by the parse-time limit, which depends on the machine and not on the inputs. */
export function hitTimeLimit(results: readonly NotedResult[]): boolean {
  return results.some((result) => result.nonBreakingChanges.some((line) => line.includes(PYTHON_PARSE_TIME_LIMIT)));
}

/** How one Python file uses a name. */
export interface NameUse {
  /** Most arguments one call passes: Infinity when it cannot be counted (keyword, `*args`, unclosed), -1 without a call. */
  args: number;
  /** Named outside a call: passed as a value, read as an attribute, or quoted alone (`getattr(s, "name")`). */
  other: boolean;
  /** Imported under another name, or a base class: its calls can be written with another name. */
  renamed: boolean;
}

export type PythonUses = ReadonlyMap<string, NameUse>;

interface Frame { callee?: string; bases: boolean; commas: number; filled: boolean; uncounted: boolean }

const WORD = /[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*/uy;
const WORDS = new RegExp(WORD.source, "gu");
const IMPORT = /(?:from[ \t]+\S+[ \t]+)?import\b[ \t]*/y;
// shortcut: a parenthesised import over 4,000 characters is read as code, so its names count as used; raise the bound if that noise shows up.
const MAX_IMPORT_LIST = 4000;
const QUOTED_NAME = /^[\p{L}_][\p{L}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*$/u;

/** Every name a Python file uses, in one linear pass: the file is read once whatever the number of changed methods. */
export function readPythonUses(content: string): PythonUses {
  // Python compares identifiers after NFKC: full-width `init` is `init`.
  const scanner = new UseScanner(new Map(), false);
  scanner.scan(content.normalize("NFKC"));
  return scanner.uses;
}

class UseScanner {
  private readonly frames: Frame[] = [];
  private text = "";
  private previousWord = "";
  private classHead = false;

  /** `callsOnly`: the text of an f-string, where a word outside a call is prose. */
  constructor(readonly uses: Map<string, NameUse>, private readonly callsOnly: boolean) {}

  scan(text: string): void {
    this.text = text;
    let at = 0;
    while (at < text.length) at = this.step(at);
    // A call left open cannot be counted.
    for (const frame of this.frames) this.close({ ...frame, uncounted: true });
  }

  /** Reads one token and returns the index after it. */
  private step(at: number): number {
    const char = this.text[at];
    if (char === "#" && !this.callsOnly) return lineEnd(this.text, at);
    if (char === '"' || char === "'") return this.string(at, "");
    WORD.lastIndex = at;
    const word = WORD.exec(this.text)?.[0];
    if (word) return this.word(word, at);
    this.punctuation(char, at);
    return at + 1;
  }

  private string(at: number, prefix: string): number {
    const end = stringEnd(this.text, at);
    this.fill();
    const body = this.text.slice(at + 1, end - 1);
    if (/f/i.test(prefix)) new UseScanner(this.uses, true).scan(unquoted(this.text.slice(at, end)));
    else if (QUOTED_NAME.test(body)) this.use(body).other = true;
    return end;
  }

  private word(word: string, at: number): number {
    const end = at + word.length;
    const next = this.text[end];
    if ((next === '"' || next === "'") && /^[a-z]{1,2}$/i.test(word)) return this.string(end, word);
    if ((word === "import" || word === "from") && this.startsStatement(at)) {
      IMPORT.lastIndex = at;
      if (IMPORT.test(this.text)) return this.importNames(IMPORT.lastIndex, at);
    }
    this.fill();
    this.name(word, end);
    if (word === "class") this.classHead = true;
    this.previousWord = word;
    return end;
  }

  /** Marks the names an import renames, and returns the index after the statement. */
  private importNames(names: number, at: number): number {
    const list = this.text[names] === "(" ? this.text.slice(names, names + MAX_IMPORT_LIST).indexOf(")") : -1;
    const end = list < 0 ? statementEnd(this.text, names) : names + list + 1;
    const words = Array.from(this.text.slice(at, end).matchAll(WORDS), ([word]) => word);
    for (const [index, word] of words.entries()) if (words[index + 1] === "as") this.use(word).renamed = true;
    return end;
  }

  private name(word: string, end: number): void {
    const use = this.use(word);
    if (this.previousWord === "def" || this.previousWord === "class") return;
    if (this.frames.at(-1)?.bases) use.renamed = true;
    const after = /^[ \t]*(\(|=(?!=))?/.exec(this.text.slice(end, end + 200))?.[1];
    // A keyword argument or an assignment target is another name.
    if (after === undefined && !this.callsOnly) use.other = true;
  }

  private punctuation(char: string, at: number): void {
    const top = this.frames.at(-1);
    if (char === "(" || char === "[" || char === "{") this.open(char, at);
    else if (char === ")" || char === "]" || char === "}") {
      const frame = this.frames.pop();
      if (frame) this.close(frame);
    } else if (top) feed(top, char, this.text[at - 1], this.text[at + 1]);
    if (char === ":" || char === "(") this.classHead = false;
    if (!/\s/.test(char)) this.previousWord = "";
  }

  private open(char: string, at: number): void {
    this.fill();
    const callee = char === "(" ? this.calleeBefore(at) : undefined;
    this.frames.push({ callee, bases: char === "(" && this.classHead, commas: 0, filled: false, uncounted: false });
  }

  /** The name called by the `(` at `at`; none after `def f` or `class C`. */
  private calleeBefore(at: number): string | undefined {
    if (this.previousWord === "" || this.classHead) return undefined;
    const before = this.text.slice(Math.max(0, at - 400), at).trimEnd();
    if (!before.endsWith(this.previousWord)) return undefined;
    return /(?:^|\s)def\s+$/.test(before.slice(0, before.length - this.previousWord.length)) ? undefined : this.previousWord;
  }

  private close(frame: Frame): void {
    if (frame.callee === undefined) return;
    const use = this.use(frame.callee);
    use.args = Math.max(use.args, frame.uncounted ? Infinity : frame.commas + Number(frame.filled));
  }

  private use(name: string): NameUse {
    let use = this.uses.get(name);
    if (!use) {
      use = { args: -1, other: false, renamed: false };
      this.uses.set(name, use);
    }
    return use;
  }

  private fill(): void {
    const top = this.frames.at(-1);
    if (top) top.filled = true;
  }

  private startsStatement(at: number): boolean {
    let before = at - 1;
    while (before >= 0 && (this.text[before] === " " || this.text[before] === "\t")) before--;
    return before < 0 || "\n\r;:".includes(this.text[before]);
  }
}

/** One character directly inside a bracket: `,` ends an argument; `*` first or a lone `=` makes the call uncountable. */
function feed(frame: Frame, char: string, before: string | undefined, after: string | undefined): void {
  if (char === ",") {
    frame.commas++;
    frame.filled = false;
  } else if (/[^\s\\]/.test(char)) {
    if (char === "*" && !frame.filled) frame.uncounted = true;
    if (char === "=" && after !== "=" && !"=!<>:".includes(before ?? "=")) frame.uncounted = true;
    frame.filled = true;
  }
}

function lineEnd(text: string, at: number): number {
  const end = text.indexOf("\n", at);
  return end < 0 ? text.length : end;
}

/** Index after the string opening at `at`; an unterminated one-line string ends with its line. */
function stringEnd(text: string, at: number): number {
  const triple = text[at].repeat(3);
  const quote = text.startsWith(triple, at) ? triple : text[at];
  for (let index = at + quote.length; index < text.length; index++) {
    if (text[index] === "\\") index++;
    else if (text.startsWith(quote, index)) return index + quote.length;
    else if (quote.length === 1 && text[index] === "\n") return index;
  }
  return text.length;
}

/** A changed Python function or method, as its callers write it. */
export interface PythonCallee {
  name: string;
  /** For `__init__` and `__new__`: the class whose call runs them. */
  constructs?: string;
  /** Fewest arguments of a call the change breaks; absent when it breaks every call. */
  minArgs?: number;
}

/** The callee of a changed `Class.member`; only `__init__` and `__new__` are constructors, `constructor` is a plain name. */
export function pythonCallee(symbolName: string, minArgs: number | undefined): PythonCallee {
  const parts = symbolName.normalize("NFKC").split(".");
  const name = parts.at(-1)!;
  const constructs = (name === "__init__" || name === "__new__") && parts.length > 1 ? parts.at(-2) : undefined;
  return { name, ...(constructs === undefined ? {} : { constructs }), ...(minArgs === undefined ? {} : { minArgs }) };
}

/** Whether a file may use the changed member: a call that can break, or a use no call shows. */
export function mayUseMember(uses: PythonUses, callee: PythonCallee): boolean {
  const use = uses.get(callee.name);
  const breaks = (candidate: NameUse | undefined) => candidate !== undefined && candidate.args >= (callee.minArgs ?? 0);
  if (callee.constructs !== undefined) {
    const owner = uses.get(callee.constructs);
    return breaks(owner) || owner?.renamed === true || breaks(use);
  }
  if (use === undefined) return false;
  return callee.minArgs === undefined || breaks(use) || use.other || use.renamed;
}

/** What a file's calls to a function say: one that can break, none that can, or no answer (alias, passed as a value, no call written). */
export function functionCalls(uses: PythonUses, name: string, minArgs: number): "break" | "safe" | "unclear" {
  const use = uses.get(name.normalize("NFKC"));
  if (use && use.args >= minArgs) return "break";
  return !use || use.args < 0 || use.other || use.renamed ? "unclear" : "safe";
}

/** End of a statement that a backslash may continue on the next line. */
function statementEnd(text: string, from: number): number {
  let end = from;
  while (end < text.length && text[end] !== ";" && (text[end] !== "\n" || /\\\r?$/.test(text.slice(Math.max(from, end - 2), end)))) end++;
  return end;
}

/** The text between the quotes of a string literal, single or triple. */
function unquoted(literal: string): string {
  const width = literal.startsWith(literal[0].repeat(3)) ? 3 : 1;
  return literal.slice(width, literal.length - width);
}
