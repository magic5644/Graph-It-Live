import * as path from "node:path";
import { visibleText } from "./skippedFiles";

/** Candidate consumer files read for the removed C# types of one review (git grep hits over this are cut, sorted). */
export const MAX_CSHARP_GREP_FILES = 200;
/** Removed C# types searched per review (one batched `git grep -e` each); the others get a partial impact. */
export const MAX_CSHARP_REMOVED_TYPES = 200;
/** Review-wide wall-clock budget of the C# comparisons: the review runs in the extension host. */
export const CSHARP_REVIEW_COMPARE_DEADLINE_MS = 30_000;
/** Text of consumer files one review keeps in memory (characters); over it a consumer is kept unverified. */
export const MAX_REVIEW_RETAINED_CHARS = 32 * 1024 * 1024;
/** Git processes of one review running at once. */
export const MAX_REVIEW_GIT_PROCESSES = 8;
/** Output of the removed-type search. */
export const CSHARP_GREP_MAX_BUFFER = 4 * 1024 * 1024;
const NAMES_SHOWN = 20;

/** Limitation prefixes a result carrying them must never be cached: they describe this run, not the inputs. */
export const CSHARP_INIT_LIMITATION = "C# signature comparison unavailable";
export const CSHARP_DEADLINE_LIMITATION = "C# comparison deadline reached";
/** The 919 per-file parse-time refusal (`limitError("parse time", ...)`): it depends on the machine, not on the inputs. */
export const CSHARP_PARSE_TIME_REFUSAL = "C# analysis limit exceeded: parse time (";

const escaped = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** A type name as a word: not part of a longer identifier (letters, digits, `_`, `$` on both sides). */
export const typeWord = (name: string): RegExp => new RegExp(String.raw`(?<![\p{L}\p{N}_$])${escaped(name)}(?![\p{L}\p{N}_$])`, "u");

/** Whether `content` writes `name` as a whole identifier. */
export function namesType(content: string, name: string): boolean {
  return typeWord(name).test(content);
}

/** The simple name of a type to search for, and whether normalising changed it (`@`, `\uXXXX` or format characters). */
export function searchName(display: string): { name: string; changed: boolean } {
  const last = display.slice(display.lastIndexOf(".") + 1);
  const decoded = last.replaceAll(/\\u([0-9a-fA-F]{4})/g, (_match, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
  const name = decoded.replaceAll(/\p{Cf}/gu, "").replace(/^@/, "");
  return { name, changed: name !== last };
}

/** What a removed type is searched as: an `XAttribute` class is also written `[X]`, so its stem is searched and word-checked too. */
export function searchTerms(name: string): string[] {
  return name.endsWith("Attribute") && name.length > "Attribute".length ? [name, name.slice(0, -"Attribute".length)] : [name];
}

/** `git grep` argv: one `-e` per name, `-I -F -w`, only `.cs`; at "HEAD" the working tree and untracked files. */
export function grepArgs(names: readonly string[], headRef: string): string[] {
  const atHead = headRef === "HEAD";
  return ["grep", "-l", "-z", "-I", "-F", "-w", "--no-full-name", ...(atHead ? ["--untracked"] : []),
    ...names.flatMap((name) => ["-e", name]), ...(atHead ? [] : [headRef]), "--", "*.cs"];
}

/** `git grep` argv of the lines that import a namespace for a whole project: `global using` directives and MSBuild `<Using>` items. */
export function globalImportArgs(headRef: string): string[] {
  const atHead = headRef === "HEAD";
  return ["grep", "-h", "-I", "-E", ...(atHead ? ["--untracked"] : []), "-e", "global[[:space:]]+using", "-e", "<Using([[:space:]]|/|>|$)",
    ...(atHead ? [] : [headRef]), "--", "*.cs", "*.csproj", "*.props", "*.targets"];
}

/** Namespace roots the SDK implicit usings import into every file without a line in the repository. */
const IMPLICIT_ROOTS = new Set(["System", "Microsoft"]);
const ESCAPE = /\\u/i;

/**
 * Whether a file may name a top-level type of `namespace` by its simple name. Every file-level way to reach it (a `using`, an
 * enclosing or child namespace, a qualified name, a local alias) writes the namespace's last segment; project-wide imports are
 * `globalImports`. Anything unknown counts as visible: unread content, failed import search, escapes, implicit usings.
 */
export function seesNamespace(content: string | null, namespace: string, globalImports: readonly string[] | null): boolean {
  if (content === null || globalImports === null || namespace === "" || IMPLICIT_ROOTS.has(namespace.split(".")[0])) return true;
  const segment = searchName(namespace);
  if (segment.changed || ESCAPE.test(content)) return true;
  if (globalImports.some((line) => ESCAPE.test(line) || namesType(line, segment.name))) return true;
  return namesType(content.replaceAll(/\p{Cf}/gu, ""), segment.name);
}

/** Why a git process failed, in fixed words: never its message or stderr (they hold absolute paths). */
export function gitFailureReason(error: unknown, subject = "git grep"): string {
  const { code } = error as { code?: unknown };
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "output over 4 MiB";
  return typeof code === "number" ? `${subject} failed (exit ${code})` : "git unavailable";
}

/** `A, B, C and N more`-style list of at most `NAMES_SHOWN` names. */
export function listNames(names: readonly string[], shown = NAMES_SHOWN): string {
  const sorted = [...names].sort((left, right) => left.localeCompare(right));
  const head = sorted.slice(0, shown).map((name) => visibleText(name).slice(0, 512)).join(", ");
  return sorted.length > shown ? `${head} and ${sorted.length - shown} more` : head;
}

/** A name of a type or file as it may be shown in a limitation: visible characters, at most 512. */
export const shown = (text: string): string => visibleText(text).slice(0, 512);

/**
 * Files whose name marks a C# test: `UserServiceTests.cs`, `Test.cs` (case-sensitive, so `Contest.cs` and `Latest.cs` are not
 * tests), or a path segment named like a test project (`Foo.Tests/`, `Foo.UnitTests/`).
 */
export function isCSharpTestPath(file: string): boolean {
  return file.endsWith(".cs") && (/Tests?\.cs$/.test(file) || /(?:^|\/)[^/]*\.(?:Tests?|UnitTests|IntegrationTests)\//.test(file));
}

/** Conventional test files of a C# source file: beside it, and in the sibling test project (at most 10 probes). */
export function csharpTestCandidates(relativePath: string): string[] {
  const baseName = path.posix.basename(relativePath, ".cs");
  const sourceDir = path.posix.dirname(relativePath);
  const beside = [`${baseName}Tests.cs`, `${baseName}Test.cs`].map((name) => path.posix.join(sourceDir, name));
  const segments = sourceDir === "." ? [] : sourceDir.split("/");
  // `src/<Proj>/<rest>` mirrors as `tests/<Proj>.UnitTests/<rest>`, `<Proj>/<rest>` as `<Proj>.Tests/<rest>`.
  const mirrored = segments[0] === "src" ? segments.slice(1) : segments;
  if (mirrored.length === 0) return beside;
  const [project, ...rest] = mirrored;
  const projects = [".Tests", ".UnitTests"].flatMap((suffix) => ["", "tests"].map((root) => path.posix.join(root, `${project}${suffix}`, ...rest)));
  const forms = projects.flatMap((dir) => [`${baseName}Tests.cs`, `${baseName}Test.cs`].map((name) => path.posix.join(dir, name)));
  return [...beside, ...forms];
}

/** What one review learned about its C# files, reported once at the end instead of once per file or per symbol. */
export class CSharpReviewState {
  private readonly noteFiles = new Map<string, Set<string>>();
  private readonly unreadable = new Set<string>();
  private readonly overBudget = new Set<string>();
  /** Files the compare deadline left out. */
  readonly notCompared: string[] = [];
  retained = 0;

  /** A file-level note of the comparison of `file`, by kind. */
  addNote(kind: string, file: string): void {
    const files = this.noteFiles.get(kind) ?? new Set<string>();
    this.noteFiles.set(kind, files.add(file));
  }

  addUnreadable(file: string): void {
    this.unreadable.add(file);
  }

  addOverBudget(file: string): void {
    this.overBudget.add(file);
  }

  isOverBudget(file: string): boolean {
    return this.overBudget.has(file);
  }

  /** The review's C# lines, in a fixed order. */
  limitations(): string[] {
    const lines = [...this.noteFiles.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([kind, files]) => `${files.size} file(s): ${kind} (first 3: ${listNames([...files], 3)})`);
    if (this.notCompared.length > 0) {
      lines.push(`${CSHARP_DEADLINE_LIMITATION} (${CSHARP_REVIEW_COMPARE_DEADLINE_MS / 1000} s): ${this.notCompared.length} file(s) not compared: ${listNames(this.notCompared)}`);
    }
    if (this.unreadable.size > 0) {
      lines.push(`${this.unreadable.size} C# consumer file(s) unreadable (over 2 MiB, binary or a symbolic link), kept unverified: ${listNames([...this.unreadable])}`);
    }
    if (this.overBudget.size > 0) {
      lines.push(`${this.overBudget.size} consumer file(s) over the ${MAX_REVIEW_RETAINED_CHARS / (1024 * 1024)} MiB text budget of one review, kept unverified: ${listNames([...this.overBudget])}`);
    }
    return lines;
  }
}

/** Whether `error` is an abort or cancellation: a review stopped on purpose is not a partial one. */
export function isAbort(error: unknown): boolean {
  const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
  return name === "AbortError" || code === "ABORT_ERR";
}
