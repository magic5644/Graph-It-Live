/**
 * XML and file-reading helpers shared by the .NET project graph (#894) and the build-props evaluator (#896): a masked
 * text scanner (no XML parser), one bounded file reader, and the include resolver. Moved from dotnetProjects.ts, logic unchanged.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { visibleText } from "../utils/skippedFiles";

/** Largest project, solution or manifest text read; the dead-code scan applies the same cap. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Text read across every project and solution file of one run. */
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** Characters echoed from a file. */
export const MAX_SHOWN = 200;
export const MAX_XML_DEPTH = 200;

const blank = (part: string) => part.replaceAll(/[^\n]/g, " ");

/** Text from a file or manifest as shown to a reader: control characters written visibly, length capped. */
export function shown(value: string, max = MAX_SHOWN): string {
  const visible = visibleText(value.slice(0, max));
  // Well-formed: a cut or lone surrogate would make encodeURI throw further on.
  return (value.length > max || visible.length > max ? `${visible.slice(0, max)}…` : visible).toWellFormed();
}

/**
 * Comment and CDATA bodies become spaces (newlines kept, so lines still count): their text is never read as markup.
 * One forward pass; an opener with no closer ends the masking (the rest stays as written and scanXml reports it).
 */
export function maskXml(text: string): string {
  const out: string[] = [];
  let from = 0;
  let comment = text.indexOf("<!--");
  let cdata = text.indexOf("<![CDATA[");
  while (comment >= 0 || cdata >= 0) {
    const isComment = cdata < 0 || (comment >= 0 && comment < cdata);
    const start = isComment ? comment : cdata;
    const end = blockEnd(text, start, isComment);
    if (end < 0) break;
    out.push(text.slice(from, start), blank(text.slice(start, end)));
    from = end;
    // An absent opener (-1) is not searched again: that would rescan the text for every block.
    if (comment >= 0 && comment < end) comment = text.indexOf("<!--", end);
    if (cdata >= 0 && cdata < end) cdata = text.indexOf("<![CDATA[", end);
  }
  out.push(text.slice(from));
  return out.join("");
}

/** Index after the closer of the comment or CDATA block opening at `start`, -1 when it has none. */
function blockEnd(text: string, start: number, isComment: boolean): number {
  const closer = isComment ? "-->" : "]]>";
  const stop = text.indexOf(closer, start + (isComment ? 4 : 9));
  return stop < 0 ? -1 : stop + closer.length;
}

export interface Tag {
  name: string;
  attributes: Map<string, string>;
  /** Name of the enclosing element ("" at the top). */
  parent: string;
  /** Index after the tag in the masked text. */
  end: number;
  selfClosing: boolean;
}

export interface XmlHandlers {
  open?: (tag: Tag) => void;
  close?: (name: string) => void;
}

// Name then rest are told apart by a lookahead, quoted values by their quotes: no ambiguity, so no backtracking.
const TAG = /<(\/?)([^\s/>!?"']+)(?=[\s/>])((?:"[^"]*"|'[^']*'|[^>"'])*)>/y;
const ATTRIBUTE = /(?<!\S)([^\s="'<>/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

type Step = { next: number } | { error: string };
type Open = { name: string; index: number };

/** One tag at `at`, pushed on or popped from `stack`; `next` is where to look for the following `<`. */
function tagStep(masked: string, at: number, stack: Open[], handlers: XmlHandlers): Step {
  TAG.lastIndex = at;
  const match = TAG.exec(masked);
  if (match === null) return { error: `unterminated tag at line ${lineAt(masked, at)}` };
  const [whole, closing, name, rest] = match;
  const next = masked.indexOf("<", at + whole.length);
  if (closing === "/") {
    const top = stack.pop();
    if (top === undefined) return { error: `unexpected </${shown(name, 40)}> at line ${lineAt(masked, at)}` };
    if (top.name !== name) return { error: `unclosed <${shown(top.name, 40)}> at line ${lineAt(masked, top.index)}` };
    handlers.close?.(name);
    return { next };
  }
  const attributes = new Map<string, string>();
  for (const [, key, double, single] of rest.matchAll(ATTRIBUTE)) attributes.set(key, double ?? single);
  const selfClosing = rest.endsWith("/");
  handlers.open?.({ name, attributes, parent: stack.at(-1)?.name ?? "", end: at + whole.length, selfClosing });
  if (selfClosing) return { next };
  if (stack.length >= MAX_XML_DEPTH) return { error: `nesting too deep at line ${lineAt(masked, at)}` };
  stack.push({ name, index: at });
  return { next };
}

/**
 * Walks the tags of masked text with a stack (self-closing tags and `<?...?>`/`<!...>` skipped) and tells `handlers`.
 * Returns why the text is malformed (first unclosed tag and its line), undefined when it is balanced.
 */
export function scanXml(masked: string, handlers: XmlHandlers): string | undefined {
  if (/<!--|<!\[CDATA\[/.test(masked)) return `unterminated comment or CDATA at line ${lineAt(masked, Math.max(masked.indexOf("<!--"), masked.indexOf("<![CDATA[")))}`;
  const stack: Open[] = [];
  let at = masked.indexOf("<");
  while (at >= 0) {
    const declaration = masked.startsWith("<?", at) || masked.startsWith("<!", at);
    const stop = declaration ? masked.indexOf(">", at) : -1;
    if (declaration && stop < 0) return `unterminated declaration at line ${lineAt(masked, at)}`;
    const step: Step = declaration ? { next: masked.indexOf("<", stop) } : tagStep(masked, at, stack, handlers);
    if ("error" in step) return step.error;
    at = step.next;
  }
  const open = stack.at(-1);
  return open === undefined ? undefined : `unclosed <${shown(open.name, 40)}> at line ${lineAt(masked, open.index)}`;
}

export const byCodeUnit = (left: string, right: string) => (left < right ? -1 : Number(left > right));

export const printable = (value: string) => shown(value, 100);

/** `code: "missing"` = the file does not exist (ENOENT), so callers never match on the message. */
export type ReadResult = { text: string } | { reason: string; code?: "missing" };

/** Bytes still readable in one run. */
export interface Budget {
  remaining: number;
}

/**
 * The text of a project file: canonical root check first, then a regular (not symbolic-link) file within the size
 * cap and the run's budget, no NUL byte. `skipped` ends the reason: what happens to the file. Never throws, never
 * echoes an error message (it can hold an absolute path).
 */
export function readProjectText(root: string, rel: string, skipped: string, budget: Budget): ReadResult {
  const absolute = path.join(root, rel);
  try {
    if (!isPathWithinRootCanonical(absolute, root)) return { reason: `file leaves the workspace; refused. Move it inside the workspace.` };
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) return { reason: `symbolic link not followed; ${skipped}.` };
    if (!stat.isFile()) return { reason: `not a regular file; ${skipped}.` };
    if (stat.size > MAX_FILE_BYTES) return { reason: `larger than 2 MiB; ${skipped}.` };
    if (stat.size > budget.remaining) return { reason: `read limit of 64 MiB for all project files reached; ${skipped}.` };
    budget.remaining -= stat.size;
    const text = fs.readFileSync(absolute, "utf8");
    return text.includes("\0") ? { reason: `binary file (NUL byte); ${skipped}.` } : { text };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { reason: `file not found; ${skipped}.`, code: "missing" };
    const named = typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
    return { reason: `cannot read file${named}; ${skipped}. Check the file exists and is readable.` };
  }
}

export const ABSOLUTE = /^(?:[/\\]|[A-Za-z]:[/\\])/;
export const UNRESOLVED = /\$\(|@\(|%\(|[*?]/;

export type Resolved = { rel: string } | { reason: string };

export const leaves = (include: string) => `project reference leaves the workspace (${printable(include)}); refused. Move the project inside the workspace.`;

/** A workspace-relative path from a path written in a project or solution file; refuses what is absolute, NUL or outside. */
export function resolveInclude(folder: string, include: string): Resolved {
  if (include.includes("\0") || ABSOLUTE.test(include)) return { reason: leaves(include) };
  const rel = normalizePath(path.posix.normalize(path.posix.join(folder, include.replaceAll("\\", "/"))));
  return rel === ".." || rel.startsWith("../") ? { reason: leaves(include) } : { rel };
}

/** Workspace-relative folder of a workspace-relative file ("" at the root). */
export const dirOf = (file: string) => (path.posix.dirname(file) === "." ? "" : path.posix.dirname(file));

/** The folder and its ancestors up to the root (""). */
export function ancestorsOf(folder: string): string[] {
  const parts = folder === "" ? [] : folder.split("/");
  return [...parts.map((_, index) => parts.slice(0, parts.length - index).join("/")), ""];
}

export type ProjectLinkKind = "solution" | "reference" | "import" | "shared" | "compile";

/** One file-to-file link of the .NET project model (#958), workspace-relative paths. */
export interface ProjectLink {
  /** Project-family file holding the link. */
  from: string;
  /** Target file; the intended path when `missing` (at most MAX_LINK_PATH_CHARS). */
  to: string;
  kind: ProjectLinkKind;
  /** Directory.Build.props|targets or Directory.Packages.props, never written in the file. */
  implicit?: true;
  /** Inside the root, not found. */
  missing?: true;
  /** An `<Import>` with a Condition (read, not evaluated). */
  conditional?: true;
}

export const MAX_LINK_PATH_CHARS = 1024;
