/**
 * The .NET project graph (#894): the projects of a workspace and their `ProjectReference`s, read as text from
 * `.sln`, `.slnx` and `.csproj` files. No XML parser, no dependency, nothing is executed or expanded; every file
 * is read through one bounded helper (canonical root check, regular file, size cap).
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { DotnetProjectInfo, ProjectFileWarning } from "../../shared/architecture-model";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { DOTNET_SKIPPED_DIRECTORIES } from "../utils/workspaceBoundary";
import {
  createEvalRun,
  evaluateProject,
  finishEvalRun,
  importLinksOf,
  importProblemsOf,
  isMissingProps as propsMissing,
  parseBuildFile,
  readPropsOf,
  sharedImportsOf,
  type BuildFile,
  type SharedImport,
} from "./dotnetBuildProps";
import {
  ABSOLUTE,
  ancestorsOf,
  byCodeUnit,
  dirOf,
  leaves,
  MAX_SHOWN,
  MAX_TOTAL_BYTES,
  MAX_LINK_PATH_CHARS,
  MAX_XML_DEPTH,
  maskXml,
  printable,
  readProjectText,
  resolveInclude,
  scanXml,
  shown,
  UNRESOLVED,
  type Budget,
  type ProjectLink,
  type Resolved,
  type Tag,
} from "./dotnetXml";

export { maskXml, shown, MAX_FILE_BYTES, MAX_LINK_PATH_CHARS, type ProjectLink, type ProjectLinkKind } from "./dotnetXml";

/** `contains` links stored per solution; resolution stays uncapped (#958). */
export const MAX_SOLUTION_ENTRIES = 1000;
/** `contains` links of solutions, run-wide; its own counter, never the reference budget. */
export const MAX_SOLUTION_ENTRIES_TOTAL = 20_000;
/** Compiled `.cs` links recorded run-wide, charged while recording. */
export const MAX_COMPILE_LINKS_TOTAL = 200_000;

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
  /** The `Compile` items and whether the SDK default glob applies (#898). */
  compile: { defaults: boolean; items: CompileItem[] };
  /** The project names an SDK (`Sdk=`, `<Sdk Name=`, `<Import Sdk=`): only then is there a default compile glob. */
  sdk: boolean;
  /** An `<Import>` with no `Sdk`: it can add items or references the reader does not see. */
  hasImport: boolean;
  /** A `ProjectReference` was refused or not resolved: the reference list may be short (findings turn medium). */
  incomplete: boolean;
}

/** One `Compile Include` or `Compile Remove` pattern; workspace-relative, `/`, wildcards kept. `exclude` is `;`-separated. */
export interface CompileItem {
  op: "include" | "remove";
  pattern: string;
  /** `Exclude` patterns of the tag; one array shared by every item of the tag. */
  exclude?: readonly string[];
}

export interface DotnetRef {
  fromFolder: string;
  toFolder: string;
  /** Workspace-relative `.csproj` holding the reference. */
  declaredIn: string;
}

/** A shared project (`.shproj` + `.projitems`) listed in a solution (#957): a unit of its own, compiled by the projects importing it. */
export type DotnetSharedProject = Pick<DotnetProject, "file" | "name" | "folder" | "solution" | "group">;

/** Notes the model keeps for the file views only (#958), never in `warnings` (units and findings stay as they were). */
export interface LinkNotes {
  problems: string[];
  info: string[];
}

export interface DotnetGraph {
  /** File-to-file links of every project-family file (#958), compiled `.cs` excluded (see FileOwners.projectFilesOf). */
  links?: readonly ProjectLink[];
  /** Lower-case workspace-relative project-family files the model read and found on disk (#958). */
  known?: ReadonlySet<string>;
  /** Per-file notes of the links pass (#958), workspace-relative keys. */
  linkNotes?: ReadonlyMap<string, LinkNotes>;
  projects: DotnetProject[];
  refs: DotnetRef[];
  /** Shared projects listed in a solution (#957); absent in graphs built by hand. */
  shared?: DotnetSharedProject[];
  /** `<Import Project="*.projitems">` of each project to its shared project (#957): declared edges like `refs`, kept apart so reference findings never read them. */
  sharedRefs?: DotnetRef[];
  warnings: ProjectFileWarning[];
  /** Any `.sln`, `.slnx` or `.csproj` was seen: the workspace is a .NET one. */
  found: boolean;
  /** A `Directory.Build.props` or `.targets` sits in the folder or one of its ancestors. */
  hasBuildProps: (folder: string) => boolean;
  /** Packages, central versions and inherited properties per readable `.csproj` (#896), keyed by workspace-relative file. */
  facts: ReadonlyMap<string, DotnetProjectInfo>;
  /** Props files read or named by a valid import (workspace-relative): what an edit of a props file can change. */
  readProps: ReadonlySet<string>;
}

/** Raised when project files exist and not one unit can be drawn from them. */
export class DotnetSolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DotnetSolutionError";
  }
}

// `build`, `out` and `dist` are legit project folders: only these four never hold projects.
const MAX_PROJECT_FILES = 2000;
const MAX_SOLUTION_FILES = 500;
const MAX_DIRECTORIES = 20_000;
const MAX_REFS_PER_PROJECT = 1000;
/** `ProjectReference`s and shared project imports read across the workspace; the surplus is warned about and the project reads as incomplete. */
const MAX_REFS_TOTAL = 20_000;
/** Distinct `.projitems` paths checked (read or found missing) in one run (#957, CWE-400): bounds the stat calls and the stamped files. */
const MAX_PROJITEMS_FILES = 2000;
const MAX_WARNINGS = 500;
// Compile items (#898, CWE-400): matching costs items x indexed files, so literals and wildcards are capped apart.
const MAX_COMPILE_ITEMS = 20_000;
const MAX_COMPILE_ITEMS_TOTAL = 100_000;
const MAX_WILDCARD_ITEMS = 200;
const MAX_WILDCARD_ITEMS_TOTAL = 2000;
/**
 * Pattern and path depth (CWE-400). A wildcard pattern (Include or Exclude) past MAX_PATTERN_SEGMENTS segments after the
 * project folder is refused; a file path past MAX_PATH_SEGMENTS segments matches no wildcard item (fileOwners warns).
 * With both bounds one pattern-against-path test costs at most MAX_PATTERN_SEGMENTS x MAX_PATH_SEGMENTS segment matches.
 */
export const MAX_PATTERN_SEGMENTS = 32;
export const MAX_PATH_SEGMENTS = 128;
/** Characters of one wildcard segment (after `*` runs collapse); a longer one makes each match quadratic on 255-character names. */
const MAX_WILDCARD_SEGMENT = 64;
/**
 * Exclude parts (CWE-400). Two charges: `Exclude` parts read per tag (memory) and `Exclude` parts carried by each kept
 * item (matching work). The matching work of wildcard items and carried excludes is bounded per file by the
 * MATCH_STEPS_PER_FILE of dotnetFileOwners, so files x that cap in all, whatever the nesting.
 */
const MAX_EXCLUDE_PARTS = 2000;
const MAX_EXCLUDE_PARTS_TOTAL = 20_000;
/** Exclude parts carried by kept items, all projects together. */
const MAX_EXCLUDE_WORK_TOTAL = 4000;
/** `;`-separated parts read from one `Include` or `Exclude` value. */
const MAX_PARTS_PER_TAG = 1000;
/** Warnings one project gets about its compile items before the rest is counted in one line. */
const MAX_ITEM_WARNINGS = 10;
const FOLDER_TYPE_GUID = "2150E333-8FDC-42A3-9474-1A3956D46DE8";


interface Walk {
  solutions: string[];
  projects: string[];
  /** Workspace-relative `.shproj` files (#957). */
  shared: string[];
  /** Workspace-relative `Directory.Build.props|targets` and `Directory.Packages.props` files. */
  buildProps: string[];
  warnings: ProjectFileWarning[];
  found: boolean;
  /** The walk stopped early (directories, project files or props files): a props file may have been missed (#896). */
  truncated: boolean;
}

const isSolution = (name: string) => /\.slnx?$/i.test(name);
const isCsproj = (name: string) => /\.csproj$/i.test(name);
const isShproj = (name: string) => /\.shproj$/i.test(name);
const isProjitems = (name: string) => /\.projitems$/i.test(name);
const isBuildProps = (name: string) => /^Directory\.(?:Build\.(?:props|targets)|Packages\.props)$/i.test(name);

/** The entries of a folder, last first (the walk's stack pops them in order); a folder that cannot be read gives a warning. */
/** Appends in a loop: a spread of a large array exceeds the engine's argument limit (RangeError). */
function pushAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item);
}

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
    if (!DOTNET_SKIPPED_DIRECTORIES.has(entry.name)) pending.push(rel);
  } else {
    return collectFile(rel, entry.name, out);
  }
  return { projects: 0, solutions: 0 };
}

/** A regular file: a solution, project or build-props file is collected; the result counts the ones past a cap. */
function collectFile(rel: string, name: string, out: Walk): { projects: number; solutions: number } {
  if (isSolution(name)) {
    if (out.solutions.length < MAX_SOLUTION_FILES) out.solutions.push(rel);
    else return { projects: 0, solutions: 1 };
  } else if (isCsproj(name) || isShproj(name)) {
    const list = isCsproj(name) ? out.projects : out.shared;
    if (list.length < MAX_PROJECT_FILES) list.push(rel);
    else return { projects: 1, solutions: 0 };
  } else if (isBuildProps(name)) {
    if (out.buildProps.length < MAX_PROJECT_FILES) out.buildProps.push(rel);
    else out.truncated = true;
  }
  return { projects: 0, solutions: 0 };
}

/** Bounded iterative walk: no symbolic link followed, node_modules/bin/obj/.git skipped, caps reported. */
function walk(root: string): Walk {
  const out: Walk = { solutions: [], projects: [], shared: [], buildProps: [], warnings: [], found: false, truncated: false };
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
  if (pending.length > 0) out.truncated = true;
  if (pending.length > 0) out.warnings.push({ file: ".", reason: `${pending.length} directories not read (limit ${MAX_DIRECTORIES}); projects below them are missing.` });
  // Entries are visited in reverse so the stack pops them in order (caps cut the same files on every machine); order by path, the order every later step (and the unit order) relies on.
  out.solutions.sort(byCodeUnit);
  out.projects.sort(byCodeUnit);
  out.shared.sort(byCodeUnit);
  if (unreadProjects > 0) out.truncated = true;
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
  // One label per folder, built parent-first and kept at MAX_SHOWN + 1 raw characters (what `shown` needs to cut it the same way): O(1) per entry (#958 D11).
  const labels = new Map<string, string>();
  const groupOf = (guid: string) => {
    const chain: string[] = [];
    const seen = new Set<string>();
    let at = parentOf.get(guid);
    for (; at !== undefined && folderName.has(at) && !labels.has(at) && !seen.has(at) && chain.length < MAX_XML_DEPTH; at = parentOf.get(at)) {
      seen.add(at);
      chain.push(at);
    }
    let label = at === undefined ? undefined : labels.get(at);
    for (const folder of chain.reverse()) {
      label = (label === undefined ? folderName.get(folder)! : `${label} / ${folderName.get(folder)!}`).slice(0, MAX_SHOWN + 1);
      labels.set(folder, label);
    }
    return label;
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

interface ProjectScan {
  /** `ProjectReference` `Include` values, document order. */
  includes: string[];
  /** `Import Project` values naming a `.projitems` (shared project), document order; `at` = `compile` entries written before it. */
  sharedImports: { written: string; at: number }[];
  /** `Compile` items as written (`Include`/`Remove` and `Exclude`), document order. */
  compile: { op: CompileItem["op"]; value: string; exclude?: string }[];
  sdk: boolean;
  hasImport: boolean;
  /** `EnableDefaultCompileItems` or `EnableDefaultItems` is literally false. */
  defaultsOff: boolean;
  failure?: string;
  /** Properties, items and imports of the file (#896). */
  build?: BuildFile;
}

const DEFAULT_SWITCHES = new Set(["EnableDefaultCompileItems", "EnableDefaultItems"]);

/** The `Compile` items of one tag: `Include` (with its `Exclude`) and `Remove`; `Update` changes no membership. */
function compileEntries(tag: Tag): ProjectScan["compile"] {
  const include = tag.attributes.get("Include");
  const remove = tag.attributes.get("Remove");
  const exclude = tag.attributes.get("Exclude");
  return [
    ...(include === undefined ? [] : [{ op: "include" as const, value: include, ...(exclude === undefined ? {} : { exclude }) }]),
    ...(remove === undefined ? [] : [{ op: "remove" as const, value: remove }]),
  ];
}

/** One tag's contribution to the scan; `body` reads the text up to the next tag. */
function noteTag(scan: ProjectScan, tag: Tag, body: () => string): void {
  switch (tag.name) {
    case "ProjectReference":
      if (tag.attributes.has("Include")) scan.includes.push(tag.attributes.get("Include")!);
      return;
    case "Include":
      if (tag.parent === "ProjectReference") scan.includes.push(body());
      return;
    case "Compile":
      scan.compile.push(...compileEntries(tag));
      return;
    case "Import":
      if (tag.attributes.has("Sdk")) scan.sdk = true;
      else scan.hasImport = true;
    {
      const written = tag.attributes.get("Project")?.trim() ?? "";
      if (isProjitems(written)) scan.sharedImports.push({ written, at: scan.compile.length });
      return;
    }
    case "Sdk":
      scan.sdk = true;
      return;
    case "Project":
      if (tag.attributes.has("Sdk")) scan.sdk = true;
      return;
    default:
      if (DEFAULT_SWITCHES.has(tag.name) && !tag.selfClosing && body().toLowerCase() === "false") scan.defaultsOff = true;
  }
}

/** What the reader takes from a project: references, compile items, SDK, imports and the default-glob switches. Conditions are never evaluated. */
function scanProject(text: string): ProjectScan {
  const masked = maskXml(text);
  const scan: ProjectScan = { includes: [], sharedImports: [], compile: [], sdk: false, hasImport: false, defaultsOff: false };
  let root: string | undefined;
  scan.failure = scanXml(masked, {
    open: (tag) => {
      root ??= tag.name;
      noteTag(scan, tag, () => masked.slice(tag.end, masked.indexOf("<", tag.end)).trim());
    },
  });
  if (scan.failure === undefined) scan.build = parseBuildFile(masked);
  // An empty, plain-text or foreign-root file is balanced XML but no project: skip it with a warning, never read it as "no project".
  if (scan.failure === undefined && root !== "Project") scan.failure = root === undefined ? "no XML element, the file is empty or plain text" : `root element <${printable(root)}> instead of <Project>`;
  return scan;
}


const noBuildProps = () => false;

/** Everything the walk found, read and resolved. Never throws. */
export function readDotnetGraph(workspaceRoot: string): DotnetGraph {
  return readModel(workspaceRoot).graph;
}

interface Model {
  graph: DotnetGraph;
  /** Project, solution and build-props files the graph was read from, and their folders (stamped to notice a new file beside them). */
  files: string[];
}

function readModel(workspaceRoot: string): Model {
  try {
    // Absolute from here: the canonical containment checks join a relative root twice (#957).
    return build(path.resolve(workspaceRoot));
  } catch {
    // The message of an unexpected error can hold an absolute path: a fixed text instead.
    const warnings = [{ file: ".", reason: "project files not read (unexpected error); the project graph is unavailable." }];
    return { graph: { projects: [], refs: [], warnings, found: true, hasBuildProps: noBuildProps, facts: new Map(), readProps: new Set() }, files: [] };
  }
}

// One project model per root and thread (#898): the parser refreshes it on `.csproj` events and the units on each call, so a file's owners and the findings agree except in the window between a change and the next event.
const models = new Map<string, { model: Model; stamps: Map<string, string> }>();
const registryKey = (root: string) => normalizePath(path.resolve(root));

/** `mtime:size` of a file, "" when it cannot be read: a change or a deletion changes the stamp. */
function stampOf(root: string, rel: string): string {
  try {
    const stat = fs.lstatSync(path.join(root, rel));
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "";
  }
}

function remember(root: string): Model {
  const model = readModel(root);
  // A workspace with no .NET file is not kept: nothing to share, and a project added later must be seen.
  if (model.graph.found) models.set(registryKey(root), { model, stamps: new Map(model.files.map((file) => [file, stampOf(root, file)])) });
  else models.delete(registryKey(root));
  return model;
}

/**
 * The project model of a root, shared by the parser and the units. Known project, solution and props files are
 * and their folders are re-stat'ed per call (no walk); a change rebuilds the model. A project created in a folder with none is seen by
 * the next `rebuildDotnetGraph` (the parser calls it on a `.csproj` event).
 */
export function getDotnetGraph(workspaceRoot: string): DotnetGraph {
  const held = models.get(registryKey(workspaceRoot));
  if (held !== undefined && [...held.stamps].every(([file, stamp]) => stampOf(workspaceRoot, file) === stamp)) return held.model.graph;
  return remember(workspaceRoot).graph;
}

/** Walks and reads the root again, replacing the shared model. */
export function rebuildDotnetGraph(workspaceRoot: string): DotnetGraph {
  return remember(workspaceRoot).graph;
}

/** Forgets the model of a root (the workspace is released). */
export function dropDotnetGraph(workspaceRoot: string): void {
  models.delete(registryKey(workspaceRoot));
}

type Lookup = (rel: string) => string | undefined;

interface ReadProjects {
  /** Readable project -> what the reader took from it. */
  texts: Map<string, ProjectScan>;
  failed: Set<string>;
}

/** Reads every project file once; one that cannot be read or is malformed is skipped with its warning. */
function readProjects(root: string, files: readonly string[], budget: Budget, warn: (file: string, reason: string) => void): ReadProjects {
  const texts = new Map<string, ProjectScan>();
  const failed = new Set<string>();
  for (const file of files) {
    const read = readProjectText(root, file, "the project is skipped", budget);
    const scan = "text" in read ? scanProject(read.text) : undefined;
    if (scan !== undefined && scan.failure === undefined) {
      texts.set(file, scan);
      continue;
    }
    failed.add(file.toLowerCase());
    warn(file, "reason" in read ? read.reason : `malformed .csproj (${scan!.failure}); the project is skipped. Fix the XML or exclude the file.`);
  }
  return { texts, failed };
}

const parseSolution = (file: string, text: string) => (file.toLowerCase().endsWith(".slnx") ? parseSlnx(text) : parseSln(text));

/** A `missing` link is only recorded for a path a reader can be shown (#958, CWE-400). */
const linkable = (rel: string) => rel.length <= MAX_LINK_PATH_CHARS && rel.split("/").length <= MAX_PATH_SEGMENTS;

/** What the solution pass records for the file views (#958): links and notes, bounded apart from the resolution. */
interface SolutionLinks {
  links: ProjectLink[];
  notes: Map<string, { problems: string[]; info: string[] }>;
  /** `contains` links still storable in this run (MAX_SOLUTION_ENTRIES_TOTAL). */
  remaining: number;
  /** Project files found by the walk, lower case to on-disk path: an unreadable listed project is linked by its real name. */
  onDisk: ReadonlyMap<string, string>;
}

const MAX_NAMED = 5;

/** `2 .fsproj entries, 1 .vbproj entry not listed`: other project types of one solution, one note. */
function otherTypesNote(entries: readonly SolutionEntry[]): string | undefined {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    if (isCsproj(entry.path) || isShproj(entry.path)) continue;
    const ext = /\.(?:fsproj|vbproj)$/i.exec(entry.path)?.[0].toLowerCase() ?? "other";
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  if (counts.size === 0) return undefined;
  const parts = [...counts].sort(([left], [right]) => byCodeUnit(left, right)).map(([ext, count]) => `${count} ${ext} ${count === 1 ? "entry" : "entries"}`);
  return `${parts.join(", ")} not listed`;
}

/** Projects of one solution file, resolved against the known projects; what cannot be listed gets a warning. */
function solutionProjects(
  root: string,
  solution: string,
  lookup: Lookup,
  failed: ReadonlySet<string>,
  budget: Budget,
  warn: (file: string, reason: string) => void,
  out: SolutionLinks,
): { target: string; group?: string }[] {
  const read = readProjectText(root, solution, "the solution is ignored", budget);
  const parsed = "reason" in read ? read : parseSolution(solution, read.text);
  if ("reason" in parsed) {
    warn(solution, parsed.reason);
    return [];
  }
  const folder = path.posix.dirname(solution) === "." ? "" : path.posix.dirname(solution);
  const listed: { target: string; group?: string }[] = [];
  const linked = new Set<string>();
  const unreadable: string[] = [];
  let notLinked = 0;
  const link = (to: string, missing: boolean) => {
    if (linked.has(to)) return;
    if (linked.size >= MAX_SOLUTION_ENTRIES || out.remaining <= 0) {
      notLinked += 1;
      return;
    }
    linked.add(to);
    out.remaining -= 1;
    out.links.push({ from: solution, to, kind: "solution", ...(missing ? { missing: true as const } : {}) });
  };
  for (const entry of parsed.entries.filter((item) => isCsproj(item.path) || isShproj(item.path))) {
    const resolved = resolveInclude(folder, entry.path);
    const target = "rel" in resolved ? lookup(resolved.rel) : undefined;
    if (target !== undefined) {
      listed.push({ target, group: entry.group });
      link(target, false);
    } else if ("reason" in resolved) warn(solution, resolved.reason.replace("project reference", "project"));
    else if (failed.has(resolved.rel.toLowerCase())) {
      const onDisk = out.onDisk.get(resolved.rel.toLowerCase()) ?? resolved.rel;
      unreadable.push(onDisk);
      link(onDisk, false);
    } else {
      warn(solution, `project ${printable(entry.path)} not found; no unit is drawn for it. Fix the path or remove the entry.`);
      if (linkable(resolved.rel)) link(resolved.rel, true);
    }
  }
  const notes = solutionNotes(unreadable, notLinked, parsed.entries);
  if (notes.problems.length + notes.info.length > 0) out.notes.set(solution, notes);
  return listed;
}

/** Notes of one solution: unreadable and unlinked projects (problems), entries of other project types (info). */
function solutionNotes(unreadable: readonly string[], notLinked: number, entries: readonly SolutionEntry[]): LinkNotes {
  const notes: LinkNotes = { problems: [], info: [] };
  if (unreadable.length > 0) notes.problems.push(`${unreadable.length} listed projects unreadable: ${unreadable.slice(0, MAX_NAMED).map((file) => printable(file)).join(", ")}${unreadable.length > MAX_NAMED ? ", ..." : ""}`);
  if (notLinked > 0) notes.problems.push(`${notLinked} listed projects not linked (limit ${MAX_SOLUTION_ENTRIES} per solution, ${MAX_SOLUTION_ENTRIES_TOTAL} in all)`);
  const others = otherTypesNote(entries);
  if (others !== undefined) notes.info.push(others);
  return notes;
}

function build(root: string): Model {
  const found = walk(root);
  const warnings = [...found.warnings];
  const warn = (file: string, reason: string) => warnings.push({ file, reason });
  const propsFolders = new Set(found.buildProps.map((file) => dirOf(file)));
  const hasBuildProps = (folder: string) => ancestorsOf(folder).some((ancestor) => propsFolders.has(ancestor));
  if (!found.found) return { graph: { projects: [], refs: [], warnings: cleaned(warnings), found: false, hasBuildProps, facts: new Map(), readProps: new Set() }, files: [] };

  const budget: Budget = { remaining: MAX_TOTAL_BYTES };
  const { texts, failed } = readProjects(root, found.projects, budget, warn);
  const readable = found.projects.filter((file) => texts.has(file));
  const byLower = new Map<string, string | null>();
  for (const file of readable) byLower.set(file.toLowerCase(), byLower.has(file.toLowerCase()) ? null : file);
  const known = new Set(readable);
  const lookup: Lookup = (rel) => (known.has(rel) ? rel : byLower.get(rel.toLowerCase()) ?? undefined);
  const sharedByLower = new Map(found.shared.map((file) => [file.toLowerCase(), file]));
  // Solutions list shared projects too (#957); a ProjectReference never names one.
  const listedLookup: Lookup = (rel) => lookup(rel) ?? sharedByLower.get(rel.toLowerCase());

  const linkRun: SolutionLinks = { links: [], notes: new Map(), remaining: MAX_SOLUTION_ENTRIES_TOTAL, onDisk: new Map([...found.projects, ...found.shared].map((file) => [file.toLowerCase(), file])) };
  const listed = new Map<string, { solution: string; group?: string }>();
  for (const solution of found.solutions) {
    // The first solution listing a project wins.
    for (const { target, group } of solutionProjects(root, solution, listedLookup, failed, budget, warn, linkRun)) {
      if (!listed.has(target)) listed.set(target, { solution: shown(path.posix.basename(solution)), group: group === undefined ? undefined : shown(group) });
    }
  }
  const itemBudget: ItemBudget = { items: MAX_COMPILE_ITEMS_TOTAL, wildcards: MAX_WILDCARD_ITEMS_TOTAL, excludeRead: MAX_EXCLUDE_PARTS_TOTAL, excludeWork: MAX_EXCLUDE_WORK_TOTAL };
  // Item index of each direct `.projitems` import: its items go there, MSBuild document order (#957).
  const importAt = new Map<string, number[]>();
  const projects = [...listed.keys()].filter(isCsproj).concat(readable.filter((file) => !listed.has(file))).map((file): DotnetProject => {
    const scan = texts.get(file)!;
    const folder = dirOf(file);
    const { items, at } = compileItems(file, folder, scan.compile, warn, itemBudget, scan.sharedImports.map((item) => item.at));
    importAt.set(file, at);
    return {
      file,
      name: shown(path.posix.basename(file).replace(/\.csproj$/i, "")),
      folder,
      ...listed.get(file),
      compile: { defaults: scan.sdk && !scan.defaultsOff, items },
      sdk: scan.sdk,
      hasImport: scan.hasImport,
      incomplete: false,
    };
  });
  warnSharedFolders(readable, warn);
  // One run-wide counter for ProjectReferences and shared project imports (#957).
  const refBudget = { remaining: MAX_REFS_TOTAL };
  const links = linkRun.links;
  const refs = projectEdges(root, projects, texts, lookup, failed, refBudget, { warn, links });
  const run = createEvalRun({ root, budget, warn, propsFiles: found.buildProps, truncated: found.truncated });
  const facts = new Map<string, DotnetProjectInfo>();
  for (const file of readable) facts.set(file, evaluateProject(run, file, texts.get(file)!.build!));
  const notes = linkRun.notes;
  const shared = readShared(root, found.shared.filter((file) => listed.has(file)), listed, budget, warn, (file, buildFile) => {
    const problems = importProblemsOf(run, file, buildFile);
    if (problems.length > 0) notes.set(file, { problems, info: [] });
  });
  // `at`: item index the import's items go before; -1 = the props chain, read before the project body (as the evaluator orders it).
  const importsOf = (project: DotnetProject) => [
    ...texts.get(project.file)!.sharedImports.map(({ written }, index) => ({ importer: project.file, written, at: importAt.get(project.file)![index] })),
    ...sharedImportsOf(run, project.file).map((item) => ({ ...item, at: -1 })),
  ];
  const sharedImports = sharedEdges({ root, budget, warn, refBudget, links }, projects, importsOf, shared, itemBudget);
  finishEvalRun(run);
  pushAll(links, importLinksOf(run, readable).filter((item) => !item.missing || linkable(item.to)));
  const read = [...new Set([...found.projects, ...found.shared, ...sharedImports.read, ...found.solutions, ...found.buildProps, ...readPropsOf(run)])];
  // Their folders and every ancestor up to the root too: a project, solution or props file created there changes a folder's mtime (no walk needed to notice, #896).
  const folders = new Set(read.flatMap((file) => ancestorsOf(dirOf(file))));
  // A folder's mtime does not reliably move when a file is created in it (Windows): stamp the props names themselves, "" while absent.
  const candidates = [...folders].flatMap((folder) => PROPS_NAMES.map((name) => (folder === "" ? name : `${folder}/${name}`)));
  const files = [...new Set([...read, ...folders, ...candidates])];
  const absent = new Set([...sharedImports.missing, ...[...readPropsOf(run)].filter((file) => propsMissing(run, file))]);
  const present = new Set(read.filter((file) => !absent.has(file)).map((file) => file.toLowerCase()));
  return {
    graph: { projects, refs, shared, sharedRefs: sharedImports.refs, warnings: cleaned(warnings), found: true, hasBuildProps, facts, readProps: readPropsOf(run), links, known: present, linkNotes: notes },
    files,
  };
}

const PROPS_NAMES = ["Directory.Build.props", "Directory.Build.targets", "Directory.Packages.props"];
const MAX_PATTERN = 1024;
const PROPERTY = /\$\(|@\(|%\(/;
const WILDCARD = /[*?]/;

/**
 * A `Compile` pattern as a workspace-relative one. The raw text is split into segments before any normalization
 * (`path.posix.normalize` would erase `**` + `..`); a `..` after the first wildcard segment is refused, and only the
 * literal prefix goes through resolveInclude (NUL, absolute, UNC, drive letter, escape refused). A `..` before the
 * wildcard (a linked file) is allowed. Nothing is read or stat'ed.
 */
function resolvePattern(folder: string, raw: string): Resolved {
  if (raw.length > MAX_PATTERN) return { reason: `compile item longer than ${MAX_PATTERN} characters; skipped.` };
  if (PROPERTY.test(raw)) return { reason: `compile item ${printable(raw)} has an unresolved MSBuild property; skipped.` };
  // Before any split: a rooted `/**/*.cs` would otherwise lose its root with the empty first segment.
  if (ABSOLUTE.test(raw) || /^[A-Za-z]:/.test(raw)) return { reason: `compile item leaves the workspace (${printable(raw)}); refused. Move the file inside the workspace.` };
  const segments = raw.replaceAll("\\", "/").split("/");
  const firstWildcard = segments.findIndex((segment) => WILDCARD.test(segment));
  if (firstWildcard >= 0 && segments.slice(firstWildcard).includes("..")) return { reason: `compile item leaves the workspace (${printable(raw)}); refused. A wildcard cannot be followed by "..".` };
  const prefix = (firstWildcard < 0 ? segments : segments.slice(0, firstWildcard)).join("/");
  const resolved = resolveInclude(folder, prefix);
  if ("reason" in resolved) return { reason: resolved.reason.replace("project reference", "compile item").replace("Move the project", "Move the file") };
  // `*` runs inside a segment and `**` runs between segments match what one does: collapsed, they cannot multiply matching work.
  const rest = firstWildcard < 0 ? [] : collapseWildcards(segments.slice(firstWildcard).filter((segment) => segment !== "" && segment !== "."));
  if (rest.length > MAX_PATTERN_SEGMENTS) return { reason: `compile item ${printable(raw)} has more than ${MAX_PATTERN_SEGMENTS} segments after its wildcard; skipped. Use a shorter glob.` };
  if (rest.some((segment) => segment.length > MAX_WILDCARD_SEGMENT)) return { reason: `compile item ${printable(raw)} has a wildcard segment longer than ${MAX_WILDCARD_SEGMENT} characters; skipped. Use a shorter glob.` };
  const base = resolved.rel === "." ? "" : resolved.rel;
  const rel = [base, ...rest].filter((part) => part !== "").join("/");
  if (rest.length > 0 && rel.split("/").length > MAX_PATH_SEGMENTS) return { reason: `compile item ${printable(raw)} is nested deeper than ${MAX_PATH_SEGMENTS} segments; skipped.` };
  return { rel };
}

function collapseWildcards(segments: readonly string[]): string[] {
  const out: string[] = [];
  for (const segment of segments) {
    const one = segment === "**" ? segment : segment.replaceAll(/\*{2,}/g, "*");
    if (one !== "**" || out.at(-1) !== "**") out.push(one);
  }
  return out;
}

const sameParts = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((part, at) => part === right[at]);

/** Compile items still allowed across the workspace in this run. */
interface ItemBudget {
  items: number;
  wildcards: number;
  /** Exclude parts still readable in all projects. */
  excludeRead: number;
  /** Exclude parts still carriable by kept items in all projects. */
  excludeWork: number;
}

/** The warning counting compile items the caps left out. */
const itemsNotRead = (count: number) =>
  `${count} compile item(s) not read (limits: ${MAX_COMPILE_ITEMS} per project, ${MAX_COMPILE_ITEMS_TOTAL} in all, ${MAX_WILDCARD_ITEMS} wildcard items per project, ${MAX_WILDCARD_ITEMS_TOTAL} in all, ${MAX_EXCLUDE_PARTS} Exclude patterns carried per project, ${MAX_EXCLUDE_WORK_TOTAL} in all); files they name may read as owned by no other project. Use fewer, broader globs.`;

/** The compile items of one project as they are read: caps, warnings (10 per project, then one count) and the dropped repeat of the previous item. */
class CompileCollector {
  readonly items: CompileItem[] = [];
  private wildcards = 0;
  private dropped = 0;
  private droppedExcludes = 0;
  private excludeRead = MAX_EXCLUDE_PARTS;
  private excludeWork = MAX_EXCLUDE_PARTS;
  private warned = 0;
  private silenced = 0;

  constructor(
    private readonly file: string,
    private readonly folder: string,
    private readonly warn: (file: string, reason: string) => void,
    private readonly budget: ItemBudget,
  ) {}

  private note(reason: string): void {
    if (this.warned < MAX_ITEM_WARNINGS) this.warn(this.file, reason);
    else this.silenced += 1;
    this.warned += 1;
  }

  /** The workspace-relative patterns of a `;` list; a refused one is warned about, parts past the cap are counted. */
  resolveAll(value: string, tag: string): string[] {
    const parts = value.split(";").map((part) => part.trim()).filter((part) => part !== "");
    if (parts.length > MAX_PARTS_PER_TAG) this.note(`${parts.length - MAX_PARTS_PER_TAG} ${tag} pattern(s) of one compile item not read (limit ${MAX_PARTS_PER_TAG}).`);
    return parts.slice(0, MAX_PARTS_PER_TAG).flatMap((part) => {
      const resolved = resolvePattern(this.folder, part);
      if ("rel" in resolved) return [resolved.rel];
      this.note(resolved.reason);
      return [];
    });
  }

  /** The `Exclude` patterns of a tag, or undefined (counted, one warning at the end) when the read budget cannot hold its parts. */
  readExcludes(value: string): string[] | undefined {
    const count = Math.min(MAX_PARTS_PER_TAG, value.split(";").filter((part) => part.trim() !== "").length);
    if (count > this.excludeRead || count > this.budget.excludeRead) {
      this.droppedExcludes += 1;
      return undefined;
    }
    this.excludeRead -= count;
    this.budget.excludeRead -= count;
    return this.resolveAll(value, "Exclude");
  }

  private isFull(wildcard: boolean, excludes: number): boolean {
    return excludes > this.excludeWork || excludes > this.budget.excludeWork || this.items.length >= MAX_COMPILE_ITEMS || this.budget.items <= 0 || (wildcard && (this.wildcards >= MAX_WILDCARD_ITEMS || this.budget.wildcards <= 0));
  }

  add(op: CompileItem["op"], pattern: string, excludes: readonly string[]): void {
    const last = this.items.at(-1);
    if (last?.op === op && last.pattern === pattern && sameParts(last.exclude ?? [], excludes)) return;
    const wildcard = WILDCARD.test(pattern);
    if (this.isFull(wildcard, excludes.length)) {
      this.dropped += 1;
      return;
    }
    this.items.push({ op, pattern, ...(excludes.length > 0 ? { exclude: excludes } : {}) });
    this.budget.items -= 1;
    this.excludeWork -= excludes.length;
    this.budget.excludeWork -= excludes.length;
    if (wildcard) {
      this.wildcards += 1;
      this.budget.wildcards -= 1;
    }
  }

  /** The warnings that count what the caps left out; call once, at the end. */
  finish(): CompileItem[] {
    if (this.dropped > 0) this.note(itemsNotRead(this.dropped));
    if (this.droppedExcludes > 0) this.note(`${this.droppedExcludes} compile item tag(s) not read: their Exclude patterns pass the limit (${MAX_EXCLUDE_PARTS} Exclude patterns per project, ${MAX_EXCLUDE_PARTS_TOTAL} in all); files they name may read as owned by no other project. Use fewer Exclude patterns.`);
    if (this.silenced > 0) this.warn(this.file, `${this.silenced} more compile item warnings not shown (limit ${MAX_ITEM_WARNINGS}).`);
    return this.items;
  }
}

/**
 * The compile items of one project, patterns resolved; a refused or skipped one gives a warning and is left out (a skipped
 * `Remove` keeps the file owned). `at[i]` = items kept from the raw entries before `cuts[i]` (non-decreasing raw indexes).
 */
function compileItems(
  file: string,
  folder: string,
  raw: ProjectScan["compile"],
  warn: (file: string, reason: string) => void,
  budget: ItemBudget,
  cuts: readonly number[] = [],
): { items: CompileItem[]; at: number[] } {
  const collector = new CompileCollector(file, folder, warn, budget);
  const at: number[] = [];
  for (const [index, { op, value, exclude }] of raw.entries()) {
    while (at.length < cuts.length && cuts[at.length] <= index) at.push(collector.items.length);
    const excludes = exclude === undefined ? [] : collector.readExcludes(exclude);
    if (excludes === undefined) continue;
    for (const pattern of collector.resolveAll(value, "Include")) collector.add(op, pattern, excludes);
  }
  while (at.length < cuts.length) at.push(collector.items.length);
  return { items: collector.finish(), at };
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
  texts: ReadonlyMap<string, ProjectScan>,
  lookup: Lookup,
  failed: ReadonlySet<string>,
  refBudget: { remaining: number },
  { warn, links }: { warn: (file: string, reason: string) => void; links: ProjectLink[] },
): DotnetRef[] {
  const refs = new Map<string, DotnetRef>();
  for (const project of projects) {
    const includes = texts.get(project.file)!.includes;
    const allowed = Math.min(MAX_REFS_PER_PROJECT, refBudget.remaining);
    if (includes.length > allowed) {
      warn(project.file, `${includes.length - allowed} project references not read (limit ${MAX_REFS_PER_PROJECT} per project, ${MAX_REFS_TOTAL} in all).`);
      project.incomplete = true;
    }
    refBudget.remaining -= Math.min(includes.length, allowed);
    for (const include of includes.slice(0, allowed)) {
      const reason = resolveReference(root, project, include, lookup, failed, refs, links);
      if (reason === undefined) continue;
      warn(project.file, reason);
      if (reason !== SELF_REFERENCE) project.incomplete = true;
    }
  }
  return [...refs.values()];
}

const SELF_REFERENCE = "project references itself; the reference is ignored.";

/** Adds the edge to `refs`; returns the warning when the reference gives none. */
function resolveReference(
  root: string,
  project: DotnetProject,
  include: string,
  lookup: Lookup,
  failed: ReadonlySet<string>,
  refs: Map<string, DotnetRef>,
  links: ProjectLink[],
): string | undefined {
  if (UNRESOLVED.test(include) && !ABSOLUTE.test(include)) {
    return `project reference ${printable(include)} has an unresolved MSBuild property or wildcard; no edge drawn. Reference the project by a literal path.`;
  }
  const resolved = resolveInclude(project.folder, include);
  if ("reason" in resolved) return resolved.reason;
  const target = lookup(resolved.rel);
  if (target === undefined) {
    const reason = missingReason(root, resolved.rel, include, failed);
    if (reason === notFound(include) && linkable(resolved.rel)) links.push({ from: project.file, to: resolved.rel, kind: "reference", missing: true });
    return reason;
  }
  if (target === project.file) return SELF_REFERENCE;
  links.push({ from: project.file, to: target, kind: "reference" });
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
  return notFound(include);
}

const notFound = (include: string) => `referenced project ${printable(include)} not found; no edge drawn. Fix the Include path or remove the reference.`;

/** The solution-listed shared projects whose `.shproj` reads as a `<Project>`; one that cannot be read or is malformed is skipped with its warning. */
function readShared(
  root: string,
  files: readonly string[],
  listed: ReadonlyMap<string, { solution: string; group?: string }>,
  budget: Budget,
  warn: (file: string, reason: string) => void,
  importProblems: (file: string, build: BuildFile) => void,
): DotnetSharedProject[] {
  return files.flatMap((file) => {
    const read = readProjectText(root, file, "the shared project is skipped", budget);
    const scan = "text" in read ? scanProject(read.text) : undefined;
    const failure = scan?.failure;
    if ("reason" in read || failure !== undefined) {
      warn(file, "reason" in read ? read.reason : `malformed .shproj (${failure}); the shared project is skipped. Fix the XML.`);
      return [];
    }
    if (scan?.build !== undefined) importProblems(file, scan.build);
    return [{ file, name: shown(path.posix.basename(file).replace(/\.shproj$/i, "")), folder: dirOf(file), ...listed.get(file) }];
  });
}

const THIS_FILE_FOLDER = /^\$\(MSBuildThisFileDirectory\)[/\\]?/i;
const PROJECT_FOLDER = /^\$\(MSBuildProjectDirectory\)[/\\]?/i;

/**
 * A `.projitems` checked once: why it gives nothing, or its `Compile` items resolved once from its folder
 * (`$(MSBuildThisFileDirectory)` dropped), with running counts of wildcard items and carried Exclude parts:
 * `wildcards[k]` and `excludes[k]` count the first k items, so an importer is charged in O(log n), never per raw entry.
 */
type Projitems = { problem: string; missing?: true } | { items: CompileItem[]; wildcards: number[]; excludes: number[] };

const fromThisFolder = (value: string) => value.split(";").map((part) => part.trim().replace(THIS_FILE_FOLDER, "")).join(";");

/** What the shared-import pass of one run shares. */
interface SharedRun {
  root: string;
  budget: Budget;
  warn: (file: string, reason: string) => void;
  /** Run-wide count of ProjectReferences and shared project imports still readable. */
  refBudget: { remaining: number };
  /** Importer to `.projitems` and `.shproj` to `.projitems` links (#958). */
  links: ProjectLink[];
}

interface SharedState extends SharedRun {
  byFolder: ReadonlyMap<string, DotnetSharedProject>;
  checked: Map<string, Projitems>;
  /** Budget of the one resolution of each `.projitems` (memory): importers are charged to the run's item budget apart. */
  resolveBudget: ItemBudget;
  /** Imports refused because MAX_PROJITEMS_FILES distinct `.projitems` were already checked. */
  unchecked: number;
}

/** Listed shared projects by folder (lower case); a later `.shproj` in a taken folder is warned about, never a silent winner. */
function sharedByFolder(shared: readonly DotnetSharedProject[], warn: (file: string, reason: string) => void): Map<string, DotnetSharedProject> {
  const byFolder = new Map<string, DotnetSharedProject>();
  for (const item of shared) {
    const first = byFolder.get(item.folder.toLowerCase());
    if (first === undefined) byFolder.set(item.folder.toLowerCase(), item);
    else warn(item.file, `shares its folder with ${first.file}; imports of a .projitems there draw an edge to ${first.file} only. Keep one shared project per folder.`);
  }
  return byFolder;
}

/**
 * The edges of every `<Import Project="*.projitems">` (#957), in the project or in a props file it reads: project folder
 * -> the folder of the listed shared project beside the `.projitems` (Visual Studio writes both side by side). Each
 * `.projitems` is read and its items resolved once (bounded); what gives no edge is warned about once per import. The
 * importing project also compiles the `.projitems` items, so they join its compile items (file owners, C# scope and
 * reference findings), charged to the run's item budget. Imports share MAX_REFS_TOTAL with ProjectReferences; at most
 * MAX_PROJITEMS_FILES distinct `.projitems` are checked. `read` lists the `.projitems` files to stamp.
 */
/** The `.projitems` found for the read imports of one project; adds their links, edges (to `refs`) and warnings. */
function readSharedImports(
  state: SharedState,
  project: DotnetProject,
  imports: readonly (SharedImport & { at: number })[],
  refs: Map<string, DotnetRef>,
  once: (file: string, reason: string) => void,
): { at: number; projitems: string }[] {
  const found: { at: number; projitems: string }[] = [];
  for (const { importer, written, at } of imports) {
    const { projitems, target } = sharedTarget(state, importer, project.folder, written);
    if (projitems !== undefined) {
      found.push({ at, projitems });
      state.links.push({ from: importer, to: projitems, kind: "shared" });
    }
    // Only an import past MAX_PROJITEMS_FILES gives neither: its items are unread, like a cut ProjectReference.
    else if (target === undefined) project.incomplete = true;
    if (typeof target === "string") once(importer, target);
    else if (target !== undefined && target.folder !== project.folder && !refs.has(`${project.folder}\0${target.folder}`)) {
      refs.set(`${project.folder}\0${target.folder}`, { fromFolder: project.folder, toFolder: target.folder, declaredIn: importer });
    }
  }
  return found;
}

function sharedEdges(
  run: SharedRun,
  projects: readonly DotnetProject[],
  importsOf: (project: DotnetProject) => readonly (SharedImport & { at: number })[],
  shared: readonly DotnetSharedProject[],
  itemBudget: ItemBudget,
): { refs: DotnetRef[]; read: string[]; missing: string[] } {
  const state: SharedState = {
    ...run,
    byFolder: sharedByFolder(shared, run.warn),
    checked: new Map(),
    resolveBudget: { items: MAX_COMPILE_ITEMS_TOTAL, wildcards: MAX_WILDCARD_ITEMS_TOTAL, excludeRead: MAX_EXCLUDE_PARTS_TOTAL, excludeWork: MAX_EXCLUDE_WORK_TOTAL },
    unchecked: 0,
  };
  const warned = new Set<string>();
  // A props file's import, and a .projitems cut by the item budget, is met by every project importing it: one warning each.
  const once = (file: string, reason: string) => {
    if (!warned.has(`${file}\0${reason}`)) run.warn(file, reason);
    warned.add(`${file}\0${reason}`);
  };
  const owned = new Set<string>();
  const refs = new Map<string, DotnetRef>();
  for (const project of projects) {
    const imports = importsOf(project);
    const allowed = Math.min(MAX_REFS_PER_PROJECT, run.refBudget.remaining);
    if (imports.length > allowed) {
      run.warn(project.file, `${imports.length - allowed} shared project imports not read (limit ${MAX_REFS_PER_PROJECT} per project, ${MAX_REFS_TOTAL} project references and shared project imports in all).`);
      project.incomplete = true;
    }
    run.refBudget.remaining -= Math.min(imports.length, allowed);
    const found = readSharedImports(state, project, imports.slice(0, allowed), refs, once);
    // Document order: a .projitems imported twice is read at its first import (MSBuild skips the second).
    const inserts = found.toSorted((left, right) => left.at - right.at).map(({ at, projitems }) => ({ at, added: sharedItems(project, projitems, state.checked, owned, itemBudget, once) }));
    project.compile.items = interleave(project.compile.items, inserts);
  }
  if (state.unchecked > 0) run.warn(".", `${state.unchecked} shared project imports not read (limit ${MAX_PROJITEMS_FILES} distinct .projitems files); no edge drawn for them.`);
  // Visual Studio writes the `.shproj` beside its `.projitems` and imports it there.
  for (const [rel, entry] of state.checked) {
    const owner = state.byFolder.get(dirOf(rel).toLowerCase());
    if (owner !== undefined && "items" in entry) run.links.push({ from: owner.file, to: rel, kind: "shared" });
  }
  const missing = [...state.checked].filter(([, entry]) => "missing" in entry).map(([rel]) => rel);
  return { refs: [...refs.values()], read: [...state.checked.keys()], missing };
}

/** `items` with each insert's items placed before `items[at]`, one pass; `at` is non-decreasing (MSBuild document order). */
function interleave(items: readonly CompileItem[], inserts: readonly { at: number; added: readonly CompileItem[] }[]): CompileItem[] {
  const out: CompileItem[] = [];
  let next = 0;
  for (const { at, added } of inserts) {
    for (; next < at; next++) out.push(items[next]);
    for (const item of added) out.push(item);
  }
  for (; next < items.length; next++) out.push(items[next]);
  return out;
}

/** Largest k <= limit with `counts[k] <= cap`; `counts` is non-decreasing from 0. */
function fitting(counts: readonly number[], limit: number, cap: number): number {
  let low = 0;
  let high = limit;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (counts[middle] <= cap) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * The compile items a `.projitems` adds to one importing project (resolved once, see sharedTarget); none when it gives
 * nothing or the project already has them (`owned`: project file and `.projitems`). The run's item budget is charged in
 * O(log n) per importer; what it cannot hold is cut from the end, with the collector's warning on the `.projitems`.
 */
function sharedItems(
  project: DotnetProject,
  projitems: string,
  checked: ReadonlyMap<string, Projitems>,
  owned: Set<string>,
  itemBudget: ItemBudget,
  warn: (file: string, reason: string) => void,
): CompileItem[] {
  const entry = checked.get(projitems);
  const key = `${project.file}\0${projitems}`;
  if (entry === undefined || !("items" in entry) || owned.has(key)) return [];
  owned.add(key);
  const { items, wildcards, excludes } = entry;
  const byItems = Math.min(items.length, Math.max(0, itemBudget.items));
  const kept = fitting(excludes, fitting(wildcards, byItems, Math.max(0, itemBudget.wildcards)), Math.max(0, itemBudget.excludeWork));
  itemBudget.items -= kept;
  itemBudget.wildcards -= wildcards[kept];
  itemBudget.excludeWork -= excludes[kept];
  if (kept < items.length) warn(projitems, itemsNotRead(items.length - kept));
  return items.slice(0, kept);
}

/** Reads one `.projitems` and resolves its items once; problems go to `checked` as the reason it gives no edge. */
function checkProjitems(state: SharedState, rel: string): Projitems {
  const read = readProjectText(state.root, rel, "no edge drawn", state.budget);
  if ("reason" in read) return read.code === "missing" ? { problem: read.reason, missing: true } : { problem: read.reason };
  const scan = scanProject(read.text);
  if (scan.failure !== undefined) return { problem: `malformed .projitems (${scan.failure}); no edge drawn. Fix the XML.` };
  const raw = scan.compile.map((item) => ({ ...item, value: fromThisFolder(item.value), ...(item.exclude === undefined ? {} : { exclude: fromThisFolder(item.exclude) }) }));
  const { items } = compileItems(rel, dirOf(rel), raw, state.warn, state.resolveBudget);
  const wildcards = [0];
  const excludes = [0];
  for (const item of items) {
    wildcards.push(wildcards.at(-1)! + (WILDCARD.test(item.pattern) ? 1 : 0));
    excludes.push(excludes.at(-1)! + (item.exclude?.length ?? 0));
  }
  return { items, wildcards, excludes };
}

/**
 * The `.projitems` one import names (absent when it gives nothing) and its listed shared project, or the warning saying
 * why it gives no edge (undefined target: past MAX_PROJITEMS_FILES, counted in `unchecked`). `checked` holds each
 * `.projitems` checked.
 */
function sharedTarget(
  state: SharedState,
  importer: string,
  projectFolder: string,
  written: string,
): { projitems?: string; target: DotnetSharedProject | string | undefined } {
  const fromProject = PROJECT_FOLDER.test(written);
  const literal = written.replace(THIS_FILE_FOLDER, "").replace(PROJECT_FOLDER, "");
  if (UNRESOLVED.test(literal) && !ABSOLUTE.test(literal)) return { target: `shared project import ${printable(written)} has an unresolved MSBuild property or wildcard; no edge drawn. Import the .projitems by a literal path.` };
  const resolved = resolveInclude(fromProject ? projectFolder : dirOf(importer), literal);
  if ("reason" in resolved) return { target: resolved.reason.replace("project reference", "shared project import").replace("Move the project", "Move the shared project") };
  if (!state.checked.has(resolved.rel)) {
    if (state.checked.size >= MAX_PROJITEMS_FILES) {
      state.unchecked += 1;
      return { target: undefined };
    }
    state.checked.set(resolved.rel, checkProjitems(state, resolved.rel));
  }
  const entry = state.checked.get(resolved.rel)!;
  if ("problem" in entry) return { target: `shared project import ${printable(written)}: ${entry.problem}` };
  return {
    projitems: resolved.rel,
    target: state.byFolder.get(dirOf(resolved.rel).toLowerCase())
      ?? `shared project import ${printable(written)} names no shared project listed in a solution; no edge drawn. Add its .shproj to the solution.`,
  };
}
