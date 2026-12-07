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
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PROJECT_FILES = 2000;
const MAX_DIRECTORIES = 20_000;
const MAX_REFS_PER_PROJECT = 1000;
const MAX_XML_DEPTH = 200;
const FOLDER_TYPE_GUID = "2150E333-8FDC-42A3-9474-1A3956D46DE8";

/** Comment and CDATA bodies become spaces (newlines kept, so lines still count): their text is never read as markup. */
export function maskXml(text: string): string {
  return text.replaceAll(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, (part) => part.replaceAll(/[^\n]/g, " "));
}

interface Tag {
  name: string;
  attributes: Map<string, string>;
  /** Name of the enclosing element ("" at the top). */
  parent: string;
  /** Index after the tag in the masked text. */
  end: number;
}

interface XmlHandlers {
  open?: (tag: Tag) => void;
  close?: (name: string) => void;
}

const TAG = /<(\/?)([^\s/>!?]+)((?:"[^"]*"|'[^']*'|[^>"'])*?)(\/?)>/y;
const ATTRIBUTE = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

const lineAt = (text: string, index: number) => text.slice(0, index).split("\n").length;

/**
 * Walks the tags of masked text with a stack (self-closing tags and `<?...?>`/`<!...>` skipped) and tells `handlers`.
 * Returns why the text is malformed (first unclosed tag and its line), undefined when it is balanced.
 */
function scanXml(masked: string, handlers: XmlHandlers): string | undefined {
  if (/<!--|<!\[CDATA\[/.test(masked)) return `unterminated comment or CDATA at line ${lineAt(masked, Math.max(masked.indexOf("<!--"), masked.indexOf("<![CDATA[")))}`;
  const stack: { name: string; index: number }[] = [];
  let at = masked.indexOf("<");
  while (at >= 0) {
    if (masked.startsWith("<?", at) || masked.startsWith("<!", at)) {
      const stop = masked.indexOf(">", at);
      if (stop < 0) return `unterminated declaration at line ${lineAt(masked, at)}`;
      at = masked.indexOf("<", stop);
      continue;
    }
    TAG.lastIndex = at;
    const match = TAG.exec(masked);
    if (match === null) return `unterminated tag at line ${lineAt(masked, at)}`;
    const [whole, closing, name, rest, selfClosing] = match;
    if (closing === "/") {
      const top = stack.pop();
      if (top === undefined) return `unexpected </${name}> at line ${lineAt(masked, at)}`;
      if (top.name !== name) return `unclosed <${top.name}> at line ${lineAt(masked, top.index)}`;
      handlers.close?.(name);
    } else {
      const attributes = new Map<string, string>();
      for (const [, key, double, single] of rest.matchAll(ATTRIBUTE)) attributes.set(key, double ?? single);
      handlers.open?.({ name, attributes, parent: stack.at(-1)?.name ?? "", end: at + whole.length });
      if (selfClosing !== "/") {
        if (stack.length >= MAX_XML_DEPTH) return `nesting too deep at line ${lineAt(masked, at)}`;
        stack.push({ name, index: at });
      }
    }
    at = masked.indexOf("<", at + whole.length);
  }
  const open = stack.at(-1);
  return open === undefined ? undefined : `unclosed <${open.name}> at line ${lineAt(masked, open.index)}`;
}

const byCodeUnit = (left: string, right: string) => (left < right ? -1 : Number(left > right));

const printable = (value: string) => value.replaceAll(/[\u0000-\u001f\u007f]/g, "?").slice(0, 100);

type ReadResult = { text: string } | { reason: string };

/**
 * The text of a project file: canonical root check first, then a regular (not symbolic-link) file within the size
 * cap, no NUL byte. `skipped` ends the reason: what happens to the file.
 */
function readProjectText(root: string, rel: string, skipped: string): ReadResult {
  const absolute = path.join(root, rel);
  if (!isPathWithinRootCanonical(absolute, root)) return { reason: `file leaves the workspace; refused. Move it inside the workspace.` };
  try {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) return { reason: `symbolic link not followed; ${skipped}.` };
    if (!stat.isFile()) return { reason: `not a regular file; ${skipped}.` };
    if (stat.size > MAX_FILE_BYTES) return { reason: `larger than 2 MiB; ${skipped}.` };
    const text = fs.readFileSync(absolute, "utf8");
    return text.includes("\0") ? { reason: `binary file (NUL byte); ${skipped}.` } : { text };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
    return { reason: `cannot read file (${code}); ${skipped}. Check the file exists and is readable.` };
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

/** Bounded iterative walk: no symbolic link followed, node_modules/bin/obj/.git skipped, caps reported. */
function walk(root: string): Walk {
  const out: Walk = { solutions: [], projects: [], warnings: [], found: false };
  const pending = [""];
  let directories = 0;
  let unreadProjects = 0;
  while (pending.length > 0) {
    const folder = pending.pop()!;
    if (directories >= MAX_DIRECTORIES) {
      out.warnings.push({ file: ".", reason: `${pending.length + 1} directories not read (limit ${MAX_DIRECTORIES}); projects below them are missing.` });
      break;
    }
    directories += 1;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, folder), { withFileTypes: true });
    } catch (error) {
      out.warnings.push({ file: folder || ".", reason: `cannot read directory (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); projects below it are missing.` });
      continue;
    }
    for (const entry of entries.toSorted((left, right) => byCodeUnit(right.name, left.name))) {
      const rel = folder === "" ? entry.name : `${folder}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const link = linkWarning(root, rel, entry.name);
        if (link !== undefined) out.warnings.push(link);
        if (isSolution(entry.name) || isCsproj(entry.name)) out.found = true;
      } else if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(rel);
      } else if (isSolution(entry.name)) {
        out.found = true;
        out.solutions.push(rel);
      } else if (isCsproj(entry.name)) {
        out.found = true;
        if (out.projects.length < MAX_PROJECT_FILES) out.projects.push(rel);
        else unreadProjects += 1;
      }
    }
  }
  // Entries are visited in reverse so the stack pops them in order (caps cut the same files on every machine); order by path, the order every later step (and the unit order) relies on.
  out.solutions.sort(byCodeUnit);
  out.projects.sort(byCodeUnit);
  if (unreadProjects > 0) out.warnings.push({ file: ".", reason: `${unreadProjects} project files not read (limit ${MAX_PROJECT_FILES}).` });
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
  const nested = /GlobalSection\(NestedProjects\)[^\n]*\n([\s\S]*?)EndGlobalSection/.exec(text);
  for (const [, child, parent] of (nested?.[1] ?? "").matchAll(/\{([0-9A-Fa-f-]+)\}\s*=\s*\{([0-9A-Fa-f-]+)\}/g)) parentOf.set(child.toUpperCase(), parent.toUpperCase());
  const folderName = new Map(projects.filter((project) => project.type === FOLDER_TYPE_GUID).map((project) => [project.guid, project.name]));
  const groupOf = (guid: string) => {
    const chain: string[] = [];
    for (let at = parentOf.get(guid); at !== undefined && folderName.has(at) && chain.length < MAX_XML_DEPTH; at = parentOf.get(at)) chain.unshift(folderName.get(at)!);
    return chain.length === 0 ? undefined : chain.join(" / ");
  };
  return { entries: projects.filter((project) => project.type !== FOLDER_TYPE_GUID).map((project) => ({ path: project.file, group: groupOf(project.guid) })) };
}

/** `.slnx`: `<Folder Name="/A/B/"><Project Path="x.csproj"/>`. */
function parseSlnx(text: string): { entries: SolutionEntry[] } | { reason: string } {
  const entries: SolutionEntry[] = [];
  let folder: string | undefined;
  const failure = scanXml(maskXml(text), {
    open: (tag) => {
      if (tag.name === "Folder") folder = folderPath(tag.attributes.get("Name") ?? "") || undefined;
      const project = tag.name === "Project" ? tag.attributes.get("Path") : undefined;
      if (project !== undefined) entries.push({ path: project, group: tag.parent === "Folder" ? folder : undefined });
    },
    close: (name) => {
      if (name === "Folder") folder = undefined;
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
  } catch (error) {
    return { projects: [], refs: [], warnings: [{ file: ".", reason: `project files not read (${(error as Error).message}).` }], found: true };
  }
}

function build(root: string): DotnetGraph {
  const found = walk(root);
  const warnings = [...found.warnings];
  const warn = (file: string, reason: string) => warnings.push({ file, reason });
  if (!found.found) return { projects: [], refs: [], warnings, found: false };

  // Projects and their references, as written.
  const texts = new Map<string, string[]>();
  const failed = new Set<string>();
  for (const file of found.projects) {
    const read = readProjectText(root, file, "the project is skipped");
    if ("reason" in read) {
      failed.add(file);
      warn(file, read.reason);
      continue;
    }
    const { includes, failure } = projectReferences(read.text);
    if (failure === undefined) texts.set(file, includes);
    else {
      failed.add(file);
      warn(file, `malformed .csproj (${failure}); the project is skipped. Fix the XML or exclude the file.`);
    }
  }
  const readable = found.projects.filter((file) => texts.has(file));
  const byLower = new Map<string, string | null>();
  for (const file of readable) byLower.set(file.toLowerCase(), byLower.has(file.toLowerCase()) ? null : file);
  const known = new Set(readable);
  const lookup = (rel: string) => (known.has(rel) ? rel : byLower.get(rel.toLowerCase()) ?? undefined);

  // Solutions: order, solution name and folder of the projects they list.
  const listed = new Map<string, { solution: string; group?: string }>();
  for (const solution of found.solutions) {
    const read = readProjectText(root, solution, "the solution is ignored");
    if ("reason" in read) {
      warn(solution, read.reason);
      continue;
    }
    const parsed = solution.toLowerCase().endsWith(".slnx") ? parseSlnx(read.text) : parseSln(read.text);
    if ("reason" in parsed) {
      warn(solution, parsed.reason);
      continue;
    }
    for (const entry of parsed.entries.filter((item) => isCsproj(item.path))) {
      const resolved = resolveInclude(path.posix.dirname(solution) === "." ? "" : path.posix.dirname(solution), entry.path);
      if ("reason" in resolved) {
        warn(solution, resolved.reason.replace("project reference", "project"));
        continue;
      }
      const target = lookup(resolved.rel);
      if (target === undefined) {
        if (!failed.has(resolved.rel)) warn(solution, `project ${printable(entry.path)} not found; no unit is drawn for it. Fix the path or remove the entry.`);
      } else if (!listed.has(target)) listed.set(target, { solution: path.posix.basename(solution), group: entry.group });
    }
  }
  const ordered = [...listed.keys(), ...readable.filter((file) => !listed.has(file))];
  const projects = ordered.map((file): DotnetProject => ({
    file,
    name: path.posix.basename(file).replace(/\.csproj$/i, ""),
    folder: path.posix.dirname(file) === "." ? "" : path.posix.dirname(file),
    ...listed.get(file),
  }));
  const firstInFolder = new Map<string, string>();
  for (const file of readable) {
    const folder = path.posix.dirname(file);
    if (!firstInFolder.has(folder)) firstInFolder.set(folder, file);
    else warn(file, `shares its folder with ${firstInFolder.get(folder)}; one unit is drawn for both.`);
  }

  const refs = new Map<string, DotnetRef>();
  for (const project of projects) {
    const includes = texts.get(project.file)!;
    if (includes.length > MAX_REFS_PER_PROJECT) warn(project.file, `${includes.length - MAX_REFS_PER_PROJECT} project references not read (limit ${MAX_REFS_PER_PROJECT}).`);
    for (const include of includes.slice(0, MAX_REFS_PER_PROJECT)) {
      const reason = resolveReference(root, project, include, lookup, failed, refs);
      if (reason !== undefined) warn(project.file, reason);
    }
  }
  return { projects, refs: [...refs.values()], warnings, found: true };
}

/** Adds the edge to `refs`; returns the warning when the reference gives none. */
function resolveReference(
  root: string,
  project: DotnetProject,
  include: string,
  lookup: (rel: string) => string | undefined,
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
  if (failed.has(rel)) return undefined;
  const absolute = path.join(root, rel);
  if (!isPathWithinRootCanonical(absolute, root)) return leaves(include);
  try {
    if (fs.lstatSync(absolute).isSymbolicLink()) return `referenced project ${printable(include)} is a symbolic link; not followed, no edge drawn.`;
  } catch {
    // Not there: the common case below.
  }
  return `referenced project ${printable(include)} not found; no edge drawn. Fix the Include path or remove the reference.`;
}
