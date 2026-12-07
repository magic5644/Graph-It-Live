/**
 * The .NET project graph (#894): the projects of a workspace and their `ProjectReference`s, read as text from
 * `.sln`, `.slnx` and `.csproj` files. No XML parser, no dependency, nothing is executed or expanded; every file
 * is read through one bounded helper (canonical root check, regular file, size cap).
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ProjectFileWarning } from "../../shared/architecture-model";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { visibleText } from "../utils/skippedFiles";

export interface DotnetProject {
  /** Workspace-relative `.csproj`. */
  file: string;
  /** The file stem. */
  name: string;
  /** Workspace-relative folder ("" at the root). */
  folder: string;
  /** Name of the first solution file listing the project. */
  solution?: string;
  /** Solution folder path, "A / B". */
  group?: string;
}

export interface DotnetRef {
  fromFolder: string;
  toFolder: string;
  /** Workspace-relative `.csproj` holding the reference. */
  declaredIn: string;
}

export interface DotnetGraph {
  projects: DotnetProject[];
  refs: DotnetRef[];
  warnings: ProjectFileWarning[];
  /** Any `.sln`, `.slnx` or `.csproj` was seen: the workspace is a .NET one. */
  found: boolean;
}

/** Raised when project files exist and not one unit can be drawn from them. */
export class DotnetSolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DotnetSolutionError";
  }
}

// `build`, `out` and `dist` are legit project folders: only these four never hold projects.
const SKIPPED_DIRECTORIES = new Set(["node_modules", "bin", "obj", ".git"]);
/** Largest project, solution or manifest text read; the dead-code scan applies the same cap. */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
/** Text read across every project and solution file of one run. */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_PROJECT_FILES = 2000;
const MAX_SOLUTION_FILES = 500;
const MAX_SHOWN = 200;
const MAX_DIRECTORIES = 20_000;
const MAX_REFS_PER_PROJECT = 1000;
const MAX_XML_DEPTH = 200;
const MAX_WARNINGS = 500;
const FOLDER_TYPE_GUID = "2150E333-8FDC-42A3-9474-1A3956D46DE8";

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

interface Tag {
  name: string;
  attributes: Map<string, string>;
  /** Name of the enclosing element ("" at the top). */
  parent: string;
  /** Index after the tag in the masked text. */
  end: number;
  selfClosing: boolean;
}

interface XmlHandlers {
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
function scanXml(masked: string, handlers: XmlHandlers): string | undefined {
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

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : Number(left > right));

const printable = (value: string) => shown(value, 100);

type ReadResult = { text: string } | { reason: string };

/** Bytes still readable in one run. */
interface Budget {
  remaining: number;
}

/**
 * The text of a project file: canonical root check first, then a regular (not symbolic-link) file within the size
 * cap and the run's budget, no NUL byte. `skipped` ends the reason: what happens to the file. Never throws, never
 * echoes an error message (it can hold an absolute path).
 */
function readProjectText(root: string, rel: string, skipped: string, budget: Budget): ReadResult {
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
    const named = typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? ` (${code})` : "";
    return { reason: `cannot read file${named}; ${skipped}. Check the file exists and is readable.` };
  }
}

interface Walk {
  solutions: string[];
  projects: string[];
  warnings: ProjectFileWarning[];
  found: boolean;
}

const isSolution = (name: string) => /\.slnx?$/i.test(name);
const isCsproj = (name: string) => /\.csproj$/i.test(name);

/** The entries of a folder, last first (the walk's stack pops them in order); a folder that cannot be read gives a warning. */
function listFolder(root: string, folder: string, warnings: ProjectFileWarning[]): fs.Dirent[] {
  try {
    return fs.readdirSync(path.join(root, folder), { withFileTypes: true }).toSorted((left, right) => byCodeUnit(right.name, left.name));
  } catch (error) {
    warnings.push({ file: folder || ".", reason: `cannot read directory (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); projects below it are missing.` });
    return [];
  }
}

/** One entry: a project file is collected, a directory queued, a link reported; the result counts project and solution files past their caps. */
function visitEntry(root: string, rel: string, entry: fs.Dirent, out: Walk, pending: string[]): { projects: number; solutions: number } {
  const project = isSolution(entry.name) || isCsproj(entry.name);
  if (project) out.found = true;
  if (entry.isSymbolicLink()) {
    const link = linkWarning(root, rel, entry.name);
    if (link !== undefined) out.warnings.push(link);
  } else if (entry.isDirectory()) {
    if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(rel);
  } else if (isSolution(entry.name)) {
    if (out.solutions.length < MAX_SOLUTION_FILES) out.solutions.push(rel);
    else return { projects: 0, solutions: 1 };
  } else if (isCsproj(entry.name)) {
    if (out.projects.length < MAX_PROJECT_FILES) out.projects.push(rel);
    else return { projects: 1, solutions: 0 };
  }
  return { projects: 0, solutions: 0 };
}

/** Bounded iterative walk: no symbolic link followed, node_modules/bin/obj/.git skipped, caps reported. */
function walk(root: string): Walk {
  const out: Walk = { solutions: [], projects: [], warnings: [], found: false };
  const pending = [""];
  let directories = 0;
  let unreadProjects = 0;
  let unreadSolutions = 0;
  while (pending.length > 0 && directories < MAX_DIRECTORIES) {
    const folder = pending.pop()!;
    directories += 1;
    for (const entry of listFolder(root, folder, out.warnings)) {
      const past = visitEntry(root, folder === "" ? entry.name : `${folder}/${entry.name}`, entry, out, pending);
      unreadProjects += past.projects;
      unreadSolutions += past.solutions;
    }
  }
  if (pending.length > 0) out.warnings.push({ file: ".", reason: `${pending.length} directories not read (limit ${MAX_DIRECTORIES}); projects below them are missing.` });
  // Entries are visited in reverse so the stack pops them in order (caps cut the same files on every machine); order by path, the order every later step (and the unit order) relies on.
  out.solutions.sort(byCodeUnit);
  out.projects.sort(byCodeUnit);
  if (unreadProjects > 0) out.warnings.push({ file: ".", reason: `${unreadProjects} project files not read (limit ${MAX_PROJECT_FILES}).` });
  if (unreadSolutions > 0) out.warnings.push({ file: ".", reason: `${unreadSolutions} solution files not read (limit ${MAX_SOLUTION_FILES}).` });
  return out;
}

/** One warning for a symbolic link to a directory or to a project file; other links are none of our business. */
function linkWarning(root: string, rel: string, name: string): ProjectFileWarning | undefined {
  try {
    if (fs.statSync(path.join(root, rel)).isDirectory()) return { file: rel, reason: "symbolic link to a directory not followed; projects below it are missing." };
  } catch {
    // A broken link holds no project.
  }
  return isSolution(name) || isCsproj(name) ? { file: rel, reason: "symbolic link not followed; the file is skipped." } : undefined;
}

interface SolutionEntry {
  /** Project path as written, relative to the solution file. */
  path: string;
  group?: string;
}

/** `/A/B/` -> `A / B`. */
const folderPath = (name: string) => name.split("/").filter(Boolean).join(" / ");

/** The body of the first `GlobalSection(NestedProjects)`: one opener search and one end search (linear), "" when absent; no end = up to the end of the text. */
function nestedSection(text: string): string {
  const opener = text.indexOf("GlobalSection(NestedProjects)");
  if (opener < 0) return "";
  const bodyStart = text.indexOf("\n", opener);
  if (bodyStart < 0) return "";
  const end = text.indexOf("EndGlobalSection", bodyStart);
  return text.slice(bodyStart + 1, end < 0 ? undefined : end);
}

/** Classic `.sln`: `Project(...)` lines, solution folders from the NestedProjects section. Undefined reason = fine. */
function parseSln(text: string): { entries: SolutionEntry[] } | { reason: string } {
  const lines = text.split(/\r?\n/);
  const starts = lines.filter((line) => line.trimStart().startsWith("Project(")).length;
  const projects = lines.flatMap((line) => {
    const match = /^\s*Project\("\{([0-9A-Fa-f-]+)\}"\)\s*=\s*"([^"]*)"\s*,\s*"([^"]*)"\s*,\s*"\{([0-9A-Fa-f-]+)\}"/.exec(line);
    return match === null ? [] : [{ type: match[1].toUpperCase(), name: match[2], file: match[3], guid: match[4].toUpperCase() }];
  });
  const ends = lines.filter((line) => line.trim() === "EndProject").length;
  if (starts !== projects.length || starts !== ends) return { reason: `malformed .sln (a Project entry is cut or has no EndProject); the solution is ignored, its projects are still read from disk. Fix the file.` };
  if (projects.length === 0) return { reason: "lists no project; the solution is ignored. Add a project or remove the file." };
  const parentOf = new Map<string, string>();
  for (const [, child, parent] of nestedSection(text).matchAll(/\{([0-9A-Fa-f-]+)\}\s*=\s*\{([0-9A-Fa-f-]+)\}/g)) parentOf.set(child.toUpperCase(), parent.toUpperCase());
  const folderName = new Map(projects.filter((project) => project.type === FOLDER_TYPE_GUID).map((project) => [project.guid, project.name]));
  const groupOf = (guid: string) => {
    const chain: string[] = [];
    const seen = new Set<string>();
    for (let at = parentOf.get(guid); at !== undefined && folderName.has(at) && !seen.has(at) && chain.length < MAX_XML_DEPTH; at = parentOf.get(at)) {
      seen.add(at);
      chain.unshift(folderName.get(at)!);
    }
    return chain.length === 0 ? undefined : chain.join(" / ");
  };
  return { entries: projects.filter((project) => project.type !== FOLDER_TYPE_GUID).map((project) => ({ path: project.file, group: groupOf(project.guid) })) };
}

/** `.slnx`: `<Folder Name="/A/B/"><Project Path="x.csproj"/>`. */
function parseSlnx(text: string): { entries: SolutionEntry[] } | { reason: string } {
  const entries: SolutionEntry[] = [];
  const folders: (string | undefined)[] = [];
  const failure = scanXml(maskXml(text), {
    open: (tag) => {
      if (tag.name === "Folder" && !tag.selfClosing) folders.push(folderPath(tag.attributes.get("Name") ?? "") || undefined);
      const project = tag.name === "Project" ? tag.attributes.get("Path") : undefined;
      if (project !== undefined) entries.push({ path: project, group: tag.parent === "Folder" ? folders.at(-1) : undefined });
    },
    close: (name) => {
      if (name === "Folder") folders.pop();
    },
  });
  if (failure !== undefined) return { reason: `malformed .slnx (${failure}); the solution is ignored, its projects are still read from disk. Fix the XML.` };
  return entries.length === 0 ? { reason: "lists no project; the solution is ignored. Add a project or remove the file." } : { entries };
}

/** The `Include` values of the `ProjectReference` items, attribute or child-element form, in document order. */
function projectReferences(text: string): { includes: string[]; failure?: string } {
  const masked = maskXml(text);
  const includes: string[] = [];
  const failure = scanXml(masked, {
    open: (tag) => {
      if (tag.name === "ProjectReference" && tag.attributes.has("Include")) includes.push(tag.attributes.get("Include")!);
      else if (tag.name === "Include" && tag.parent === "ProjectReference") includes.push(masked.slice(tag.end, masked.indexOf("<", tag.end)).trim());
    },
  });
  return { includes, failure };
}

const ABSOLUTE = /^(?:[/\\]|[A-Za-z]:[/\\])/;
const UNRESOLVED = /\$\(|@\(|%\(|[*?]/;

type Resolved = { rel: string } | { reason: string };

const leaves = (include: string) => `project reference leaves the workspace (${printable(include)}); refused. Move the project inside the workspace.`;

/** A workspace-relative path from a path written in a project or solution file; refuses what is absolute, NUL or outside. */
function resolveInclude(folder: string, include: string): Resolved {
  if (include.includes("\0") || ABSOLUTE.test(include)) return { reason: leaves(include) };
  const rel = normalizePath(path.posix.normalize(path.posix.join(folder, include.replaceAll("\\", "/"))));
  return rel === ".." || rel.startsWith("../") ? { reason: leaves(include) } : { rel };
}

/** Everything the walk found, read and resolved. Never throws. */
export function readDotnetGraph(workspaceRoot: string): DotnetGraph {
  try {
    return build(workspaceRoot);
  } catch {
    // The message of an unexpected error can hold an absolute path: a fixed text instead.
    return { projects: [], refs: [], warnings: [{ file: ".", reason: "project files not read (unexpected error); the project graph is unavailable." }], found: true };
  }
}

type Lookup = (rel: string) => string | undefined;

interface ReadProjects {
  /** Readable project -> its `Include` values. */
  texts: Map<string, string[]>;
  failed: Set<string>;
}

/** Reads every project file once; one that cannot be read or is malformed is skipped with its warning. */
function readProjects(root: string, files: readonly string[], budget: Budget, warn: (file: string, reason: string) => void): ReadProjects {
  const texts = new Map<string, string[]>();
  const failed = new Set<string>();
  for (const file of files) {
    const read = readProjectText(root, file, "the project is skipped", budget);
    const references = "text" in read ? projectReferences(read.text) : undefined;
    if (references !== undefined && references.failure === undefined) {
      texts.set(file, references.includes);
      continue;
    }
    failed.add(file.toLowerCase());
    warn(file, "reason" in read ? read.reason : `malformed .csproj (${references!.failure}); the project is skipped. Fix the XML or exclude the file.`);
  }
  return { texts, failed };
}

const parseSolution = (file: string, text: string) => (file.toLowerCase().endsWith(".slnx") ? parseSlnx(text) : parseSln(text));

/** Projects of one solution file, resolved against the known projects; what cannot be listed gets a warning. */
function solutionProjects(
  root: string,
  solution: string,
  lookup: Lookup,
  failed: ReadonlySet<string>,
  budget: Budget,
  warn: (file: string, reason: string) => void,
): { target: string; group?: string }[] {
  const read = readProjectText(root, solution, "the solution is ignored", budget);
  const parsed = "reason" in read ? read : parseSolution(solution, read.text);
  if ("reason" in parsed) {
    warn(solution, parsed.reason);
    return [];
  }
  const folder = path.posix.dirname(solution) === "." ? "" : path.posix.dirname(solution);
  const listed: { target: string; group?: string }[] = [];
  for (const entry of parsed.entries.filter((item) => isCsproj(item.path))) {
    const resolved = resolveInclude(folder, entry.path);
    const target = "rel" in resolved ? lookup(resolved.rel) : undefined;
    if (target !== undefined) listed.push({ target, group: entry.group });
    else if ("reason" in resolved) warn(solution, resolved.reason.replace("project reference", "project"));
    else if (!failed.has(resolved.rel.toLowerCase())) warn(solution, `project ${printable(entry.path)} not found; no unit is drawn for it. Fix the path or remove the entry.`);
  }
  return listed;
}

function build(root: string): DotnetGraph {
  const found = walk(root);
  const warnings = [...found.warnings];
  const warn = (file: string, reason: string) => warnings.push({ file, reason });
  if (!found.found) return { projects: [], refs: [], warnings: cleaned(warnings), found: false };

  const budget: Budget = { remaining: MAX_TOTAL_BYTES };
  const { texts, failed } = readProjects(root, found.projects, budget, warn);
  const readable = found.projects.filter((file) => texts.has(file));
  const byLower = new Map<string, string | null>();
  for (const file of readable) byLower.set(file.toLowerCase(), byLower.has(file.toLowerCase()) ? null : file);
  const known = new Set(readable);
  const lookup: Lookup = (rel) => (known.has(rel) ? rel : byLower.get(rel.toLowerCase()) ?? undefined);

  const listed = new Map<string, { solution: string; group?: string }>();
  for (const solution of found.solutions) {
    // The first solution listing a project wins.
    for (const { target, group } of solutionProjects(root, solution, lookup, failed, budget, warn)) {
      if (!listed.has(target)) listed.set(target, { solution: shown(path.posix.basename(solution)), group: group === undefined ? undefined : shown(group) });
    }
  }
  const projects = [...listed.keys(), ...readable.filter((file) => !listed.has(file))].map((file): DotnetProject => ({
    file,
    name: shown(path.posix.basename(file).replace(/\.csproj$/i, "")),
    folder: path.posix.dirname(file) === "." ? "" : path.posix.dirname(file),
    ...listed.get(file),
  }));
  warnSharedFolders(readable, warn);
  const refs = projectEdges(root, projects, texts, lookup, failed, warn);
  return { projects, refs, warnings: cleaned(warnings), found: true };
}

/**
 * Warning texts come from file names and file content: written visibly and capped before any surface prints them.
 * Past MAX_WARNINGS, one last warning counts the rest so output size never grows with a hostile repository.
 */
function cleaned(warnings: readonly ProjectFileWarning[]): ProjectFileWarning[] {
  const kept = warnings.slice(0, MAX_WARNINGS).map(({ file, reason }) => ({ file: shown(file), reason: shown(reason, 2 * MAX_SHOWN) }));
  const rest = warnings.length - kept.length;
  return rest > 0 ? [...kept, { file: ".", reason: `${rest} more project file warnings not shown (limit ${MAX_WARNINGS}).` }] : kept;
}

/** One warning per project file after the first of its folder: a folder is one unit. */
function warnSharedFolders(files: readonly string[], warn: (file: string, reason: string) => void): void {
  const firstInFolder = new Map<string, string>();
  for (const file of files) {
    const folder = path.posix.dirname(file);
    const first = firstInFolder.get(folder);
    if (first === undefined) firstInFolder.set(folder, file);
    else warn(file, `shares its folder with ${first}; one unit is drawn for both.`);
  }
}

/** The distinct folder-to-folder edges of every project's references; what gives none is warned about. */
function projectEdges(
  root: string,
  projects: readonly DotnetProject[],
  texts: ReadonlyMap<string, string[]>,
  lookup: Lookup,
  failed: ReadonlySet<string>,
  warn: (file: string, reason: string) => void,
): DotnetRef[] {
  const refs = new Map<string, DotnetRef>();
  for (const project of projects) {
    const includes = texts.get(project.file)!;
    if (includes.length > MAX_REFS_PER_PROJECT) warn(project.file, `${includes.length - MAX_REFS_PER_PROJECT} project references not read (limit ${MAX_REFS_PER_PROJECT}).`);
    for (const include of includes.slice(0, MAX_REFS_PER_PROJECT)) {
      const reason = resolveReference(root, project, include, lookup, failed, refs);
      if (reason !== undefined) warn(project.file, reason);
    }
  }
  return [...refs.values()];
}

/** Adds the edge to `refs`; returns the warning when the reference gives none. */
function resolveReference(
  root: string,
  project: DotnetProject,
  include: string,
  lookup: Lookup,
  failed: ReadonlySet<string>,
  refs: Map<string, DotnetRef>,
): string | undefined {
  if (UNRESOLVED.test(include) && !ABSOLUTE.test(include)) {
    return `project reference ${printable(include)} has an unresolved MSBuild property or wildcard; no edge drawn. Reference the project by a literal path.`;
  }
  const resolved = resolveInclude(project.folder, include);
  if ("reason" in resolved) return resolved.reason;
  const target = lookup(resolved.rel);
  if (target === undefined) return missingReason(root, resolved.rel, include, failed);
  if (target === project.file) return "project references itself; the reference is ignored.";
  const toFolder = path.posix.dirname(target) === "." ? "" : path.posix.dirname(target);
  const key = `${project.folder}\0${toFolder}`;
  if (!refs.has(key)) refs.set(key, { fromFolder: project.folder, toFolder, declaredIn: project.file });
  return undefined;
}

/** Why a reference reaches no readable project; undefined when the target has a warning of its own. */
function missingReason(root: string, rel: string, include: string, failed: ReadonlySet<string>): string | undefined {
  if (failed.has(rel.toLowerCase())) return undefined;
  const absolute = path.join(root, rel);
  try {
    if (!isPathWithinRootCanonical(absolute, root)) return leaves(include);
  } catch {
    return `referenced project ${printable(include)} cannot be checked; no edge drawn. Check the path is readable.`;
  }
  try {
    if (fs.lstatSync(absolute).isSymbolicLink()) return `referenced project ${printable(include)} is a symbolic link; not followed, no edge drawn.`;
  } catch {
    // Not there: the common case below.
  }
  return `referenced project ${printable(include)} not found; no edge drawn. Fix the Include path or remove the reference.`;
}
