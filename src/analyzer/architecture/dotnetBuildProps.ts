/**
 * Build props and NuGet packages of the .NET projects (#896): `Directory.Build.props` and `Directory.Packages.props`
 * chains, central package management (CPM), conditions and property values, read as text. MSBuild is never run and no
 * expression engine exists: conditions are not evaluated (see ADR-886, addendum #896), nothing from the environment is
 * expanded, and every file goes through the one bounded reader `readProjectText` (CWE-22).
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import { normalizePath } from "../../shared/path";
import type { DotnetPackage, DotnetProjectInfo, DotnetProjectProperty, DotnetVersionSource } from "../../shared/architecture-model";
import {
  ancestorsOf,
  byCodeUnit,
  dirOf,
  maskXml,
  printable,
  readProjectText,
  resolveInclude,
  scanXml,
  shown,
  leaves,
  type Budget,
  type ProjectLink,
  type Tag,
} from "./dotnetXml";

/** Units (one item or property assignment examined for one project) of a whole run. */
export const EVAL_BUDGET = 5_000_000;
const MAX_IMPORT_DEPTH = 10;
const MAX_IMPORTS_PER_FILE = 20;
const MAX_PROPS_PER_PROJECT = 50;
export const MAX_PROPS_PER_RUN = 2000;
export const MAX_ITEMS_PER_FILE = 5000;
export const MAX_PROPERTIES_PER_FILE = 2000;
export const MAX_VALUE = 1024;
const MAX_DOLLARS = 20;
const MAX_TEXT = 100;
export const MAX_PACKAGES_PER_PROJECT = 500;
export const MAX_PACKAGE_ROWS = 10_000;
const MAX_PARTIAL = 8;
const MAX_CONDITIONAL_VALUES = 8;
const MAX_KIND_PROJECTS = 20;
const MAX_FIRST = 3;

const CPM = "managepackageversionscentrally";
const OVERRIDE_SWITCH = "centralpackageversionoverrideenabled";
const RESERVED = new Set(["msbuildprojectname", "msbuildthisfiledirectory"]);

// ---------------------------------------------------------------------------
// One mapper for every text that reaches a surface
// ---------------------------------------------------------------------------

const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}]/gu;

/**
 * Control, format (bidi, tag), line/paragraph separator and variation-selector characters written as `\u{XXXX}`, then cut
 * to `max` characters, so the output is bounded. The input is cut first: a character grows to at most 9 characters, never
 * more than `max` are needed. `\` is never touched.
 */
export function neutralize(value: string, max = MAX_TEXT): string {
  const visible = value.slice(0, max).toWellFormed().replaceAll(UNSAFE, (char) => String.raw`\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`);
  return visible.slice(0, max).toWellFormed();
}

// ---------------------------------------------------------------------------
// Parsing: one pass per file, never evaluated
// ---------------------------------------------------------------------------

interface PropertyDecl {
  /** Lowercase: MSBuild property names are case-insensitive. */
  name: string;
  value: string;
  conditional: boolean;
}

type ItemKind = "packagereference" | "packageversion" | "globalpackagereference";

interface ItemDecl {
  kind: ItemKind;
  include?: string;
  update?: string;
  remove?: string;
  version?: string;
  versionOverride?: string;
  conditional: boolean;
}

interface ImportDecl {
  project: string;
  conditional: boolean;
  /** Properties and items the file declares before this `<Import>`: MSBuild applies them first, the evaluator applies the whole imported tree first. */
  propsBefore: number;
  itemsBefore: number;
}

/** What one project, props or targets file declares. Parsed once per run. */
export interface BuildFile {
  /** Why the text is not a usable MSBuild file (unbalanced, empty, root not `<Project>`). */
  failure?: string;
  properties: PropertyDecl[];
  items: ItemDecl[];
  imports: ImportDecl[];
  /** One-time warnings about the file (caps). */
  warnings: string[];
}

type Scope = "container" | "propgroup" | "itemgroup" | "choose" | "property" | "item" | "meta" | "none";

interface Frame {
  scope: Scope;
  conditional: boolean;
  item?: ItemDecl;
}

const ITEM_KINDS = new Set<string>(["packagereference", "packageversion", "globalpackagereference"]);
const CONTAINER_CHILD = new Map<string, Scope>([
  ["propertygroup", "propgroup"],
  ["itemgroup", "itemgroup"],
  ["choose", "choose"],
]);

/**
 * Where an element sits: properties and items count only under `Project > PropertyGroup|ItemGroup` or through
 * `Choose > When|Otherwise` (never inside a `<Target>`, which runs at build, not at evaluation).
 */
function scopeOf(parent: Scope | undefined, name: string): Scope {
  switch (parent) {
    case undefined:
      return name === "project" ? "container" : "none";
    case "container":
      return CONTAINER_CHILD.get(name) ?? "none";
    case "choose":
      return name === "when" || name === "otherwise" ? "container" : "none";
    case "propgroup":
      return "property";
    case "itemgroup":
      return ITEM_KINDS.has(name) ? "item" : "none";
    case "item":
      return name === "version" || name === "versionoverride" ? "meta" : "none";
    default:
      return "none";
  }
}

/** Text between the end of a tag and the next `<`, cut to MAX_VALUE BEFORE trimming (an element is read once). */
function elementText(masked: string, tag: Tag): string {
  if (tag.selfClosing) return "";
  const stop = masked.indexOf("<", tag.end);
  return masked.slice(tag.end, Math.min(stop < 0 ? masked.length : stop, tag.end + MAX_VALUE)).trim();
}

class Reader {
  readonly file: BuildFile = { properties: [], items: [], imports: [], warnings: [] };
  private readonly stack: Frame[] = [];
  private propertiesCut = false;
  private itemsCut = false;
  private importsCut = false;
  root: string | undefined;

  constructor(private readonly masked: string) {}

  open(tag: Tag): void {
    this.root ??= tag.name;
    const name = tag.name.toLowerCase();
    const parent = this.stack.at(-1);
    const frame: Frame = { scope: scopeOf(parent?.scope, name), conditional: (parent?.conditional ?? false) || tag.attributes.has("Condition") || name === "otherwise" };
    this.note(tag, name, frame, parent);
    if (!tag.selfClosing) this.stack.push(frame);
  }

  close(): void {
    this.stack.pop();
  }

  finish(): void {
    if (this.propertiesCut) this.file.warnings.push(`more than ${MAX_PROPERTIES_PER_FILE} properties; the rest is ignored.`);
    if (this.itemsCut) this.file.warnings.push(`more than ${MAX_ITEMS_PER_FILE} items; the rest is ignored.`);
    if (this.importsCut) this.file.warnings.push(`more than ${MAX_IMPORTS_PER_FILE} imports; the rest is ignored.`);
  }

  private note(tag: Tag, name: string, frame: Frame, parent: Frame | undefined): void {
    switch (frame.scope) {
      case "property":
        this.addProperty(tag, name, frame);
        return;
      case "item":
        this.addItem(tag, name as ItemKind, frame);
        return;
      case "meta":
        this.addMeta(tag, name, parent);
        return;
      default:
        if (name === "import" && this.stack.length === 1) this.addImport(tag, frame);
    }
  }

  private addProperty(tag: Tag, name: string, frame: Frame): void {
    if (this.file.properties.length >= MAX_PROPERTIES_PER_FILE) {
      this.propertiesCut = true;
      return;
    }
    this.file.properties.push({ name, value: elementText(this.masked, tag), conditional: frame.conditional });
  }

  private addItem(tag: Tag, kind: ItemKind, frame: Frame): void {
    if (this.file.items.length >= MAX_ITEMS_PER_FILE) {
      this.itemsCut = true;
      return;
    }
    const { attributes } = tag;
    const item: ItemDecl = {
      kind,
      include: attributes.get("Include"),
      update: attributes.get("Update"),
      remove: attributes.get("Remove"),
      version: attributes.get("Version"),
      versionOverride: attributes.get("VersionOverride"),
      conditional: frame.conditional,
    };
    this.file.items.push(item);
    frame.item = item;
  }

  private addMeta(tag: Tag, name: string, parent: Frame | undefined): void {
    const item = parent?.item;
    if (item === undefined) return;
    const text = elementText(this.masked, tag);
    if (name === "version") item.version ??= text;
    else item.versionOverride ??= text;
  }

  private addImport(tag: Tag, frame: Frame): void {
    const project = tag.attributes.get("Project");
    if (project === undefined || tag.attributes.has("Sdk")) return;
    if (this.file.imports.length >= MAX_IMPORTS_PER_FILE) this.importsCut = true;
    else this.file.imports.push({ project, conditional: frame.conditional, propsBefore: this.file.properties.length, itemsBefore: this.file.items.length });
  }
}

/** The declarations of an MSBuild file from its masked text. A file that is not balanced XML under `<Project>` has a `failure`. */
export function parseBuildFile(masked: string): BuildFile {
  const reader = new Reader(masked);
  const failure = scanXml(masked, { open: (tag) => reader.open(tag), close: () => reader.close() });
  reader.finish();
  const { file, root } = reader;
  if (failure !== undefined) file.failure = failure;
  else if (root !== "Project") file.failure = root === undefined ? "no XML element, the file is empty or plain text" : `root element <${printable(root)}> instead of <Project>`;
  return file;
}

// ---------------------------------------------------------------------------
// Run state: files read once, one evaluation budget, aggregated warnings
// ---------------------------------------------------------------------------

type Loaded = { build: BuildFile } | { missing: true } | { unreadable: true };

interface ResolvedImports {
  targets: { rel: string; conditional: boolean; decl: ImportDecl }[];
  /** Imports that could not be followed: every project reading the file is partial. */
  problems: string[];
}

export interface EvalRun {
  root: string;
  budget: Budget;
  warn: (file: string, reason: string) => void;
  /** Walk-collected `Directory.*` files, keyed by lowercase relative path. */
  names: Map<string, string>;
  /** The walk was cut (directories or project files): a props file may have been missed. */
  truncated: boolean;
  /** Every props file read or named by a valid import, once per run; the watcher's read set. */
  files: Map<string, Loaded>;
  imports: Map<string, ResolvedImports>;
  /** Units spent; never past `limit`. */
  used: number;
  limit: number;
  tripped: boolean;
  rows: number;
  once: Set<string>;
  kindProjects: Map<Kind, number>;
  /** Per evaluated project: the `.projitems` imports of the props files it reads (#957). */
  sharedImports: Map<string, SharedImport[]>;
}

/** One `<Import Project="*.projitems">` (#957): the file holding it and the path as written. */
export interface SharedImport {
  importer: string;
  written: string;
}

const SHARED_ITEMS = /\.projitems$/i;

/** The `.projitems` imports of the props files `file` read in its evaluation; none when the run was cut before it. */
export const sharedImportsOf = (run: EvalRun, file: string): readonly SharedImport[] => run.sharedImports.get(file) ?? [];

export interface EvalInput {
  root: string;
  budget: Budget;
  warn: (file: string, reason: string) => void;
  /** Workspace-relative `Directory.Build.props|targets` and `Directory.Packages.props` found by the walk. */
  propsFiles: readonly string[];
  truncated: boolean;
  limit?: number;
}

export function createEvalRun(input: EvalInput): EvalRun {
  return {
    root: input.root,
    budget: input.budget,
    warn: input.warn,
    names: new Map(input.propsFiles.map((file) => [normalizePath(file).toLowerCase(), normalizePath(file)])),
    truncated: input.truncated,
    files: new Map(),
    imports: new Map(),
    used: 0,
    limit: input.limit ?? EVAL_BUDGET,
    tripped: false,
    rows: 0,
    once: new Set(),
    kindProjects: new Map(),
    sharedImports: new Map(),
  };
}

function warnOnce(run: EvalRun, key: string, file: string, reason: string): void {
  if (run.once.has(key)) return;
  run.once.add(key);
  run.warn(file, reason);
}

/** The props files a run read or named, workspace-relative (the watcher filter). */
export const readPropsOf = (run: EvalRun): Set<string> => new Set(run.files.keys());

/** A props file the run named and found absent (#958): no file to link to. */
export const isMissingProps = (run: EvalRun, rel: string): boolean => {
  const loaded = run.files.get(rel);
  return loaded !== undefined && "missing" in loaded;
};

function load(run: EvalRun, rel: string): Loaded | undefined {
  const held = run.files.get(rel);
  if (held !== undefined) return held;
  if (run.files.size >= MAX_PROPS_PER_RUN) {
    warnOnce(run, "props-run-cap", ".", `more than ${MAX_PROPS_PER_RUN} props files in the workspace; the rest are not read.`);
    return undefined;
  }
  const loaded = readLoaded(run, rel);
  run.files.set(rel, loaded);
  return loaded;
}

function readLoaded(run: EvalRun, rel: string): Loaded {
  const read = readProjectText(run.root, rel, "the file is skipped", run.budget);
  if ("reason" in read) {
    if (read.code === "missing") return { missing: true };
    run.warn(rel, read.reason);
    return { unreadable: true };
  }
  const build = parseBuildFile(maskXml(read.text));
  if (build.failure !== undefined) {
    run.warn(rel, `malformed props file (${build.failure}); it is skipped, versions and packages it defines are missing. Fix the XML.`);
    return { unreadable: true };
  }
  for (const warning of build.warnings) run.warn(rel, warning);
  return { build };
}

/** The nearest `name` (a walk-collected file) in `folder` or an ancestor, inside the workspace. */
function nearest(run: EvalRun, name: string, folder: string): string | undefined {
  for (const ancestor of ancestorsOf(folder)) {
    const found = run.names.get((ancestor === "" ? name : `${ancestor}/${name}`).toLowerCase());
    if (found !== undefined) return found;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

const IDIOM = /^\$\(\[MSBuild\]::GetPathOfFileAbove\(\s*(['"])(Directory\.(?:Build|Packages)\.props)\1\s*,\s*(['"])\$\(MSBuildThisFileDirectory\)\.\.[/\\]?\3\s*\)\)$/i;
const THIS_DIRECTORY = /^\$\(MSBuildThisFileDirectory\)[/\\]?/i;
const COMPUTED = /\$\(|@\(|%\(/;
const IMPORTABLE = /\.(?:props|targets|csproj)$/i;

type ImportResult = { rel: string } | { warning: string } | { skip: true };

/** `GetPathOfFileAbove('Directory.X.props', '$(MSBuildThisFileDirectory)../')`: the nearest file above this one, inside the workspace. */
function idiomTarget(run: EvalRun, importer: string, name: string): ImportResult {
  const folder = dirOf(importer);
  // Above the root: never read, never stat'ed (the root note says so).
  if (folder === "") return { skip: true };
  const found = nearest(run, name, dirOf(folder));
  return found === undefined ? { skip: true } : { rel: found };
}

const PROJECT_DIRECTORY = /^\$\(MSBuildProjectDirectory\)[/\\]?/i;
const PROJECT_NAME = /\$\(MSBuildProjectName\)/gi;
const PER_PROJECT = /\$\(MSBuildProject(?:Directory|Name)\)/i;

/** The project an import is read for: its file (workspace-relative) and its name. */
interface ImportScope {
  file: string;
  name: string;
}

function resolveImport(run: EvalRun, importer: string, project: string, scope: ImportScope): ImportResult {
  const written = project.trim();
  // A shared project's items (#957): the project reader draws the edge or warns (sharedImportsOf), the props evaluator has nothing to read.
  if (SHARED_ITEMS.test(written)) return { skip: true };
  const idiom = IDIOM.exec(written);
  if (idiom !== null) return idiomTarget(run, importer, idiom[2]);
  let literal = written.replace(THIS_DIRECTORY, "");
  // Workspace-relative folder of the project, never absolute; `.` and `..` are no names (`..csproj`): a traversal through the name.
  const fromProject = PROJECT_DIRECTORY.test(literal);
  if (fromProject) literal = literal.replace(PROJECT_DIRECTORY, () => `${dirOf(scope.file) || "."}/`);
  if (scope.name !== "." && scope.name !== "..") literal = literal.replaceAll(PROJECT_NAME, () => scope.name);
  if (COMPUTED.test(literal)) return { warning: `import ${printable(written)} is computed (a property or function); not followed. Use a literal relative path.` };
  if (/[*?]/.test(literal)) return { warning: `import ${printable(written)} has a wildcard; not followed.` };
  if (/^[A-Za-z]:/.test(literal)) return { warning: leaves(written).replace("project reference", "import") };
  const resolved = resolveInclude(fromProject ? "" : dirOf(importer), literal);
  if ("reason" in resolved) return { warning: resolved.reason.replace("project reference", "import").replace("Move the project", "Move the file") };
  if (!IMPORTABLE.test(resolved.rel)) return { warning: `import ${printable(written)} is not a .props, .targets or .csproj file; not read.` };
  return { rel: resolved.rel };
}

/** The imports of `rel` as seen from one project; shared between projects unless a path names the project. */
function importsOf(state: ProjectState, rel: string, build: BuildFile): ResolvedImports {
  const { run } = state;
  const perProject = build.imports.some((decl) => PER_PROJECT.test(decl.project));
  const key = perProject ? `${state.file}\0${rel}` : rel;
  const held = run.imports.get(key);
  if (held !== undefined) return held;
  const resolved: ResolvedImports = { targets: [], problems: [] };
  for (const decl of build.imports) {
    const result = resolveImport(run, rel, decl.project, state);
    if ("rel" in result) resolved.targets.push({ rel: result.rel, conditional: decl.conditional, decl });
    else if ("warning" in result) {
      run.warn(rel, result.warning);
      resolved.problems.push(`import not followed in ${printable(rel)}`);
    }
  }
  run.imports.set(key, resolved);
  return resolved;
}

const IMPLICIT_NAMES = ["Directory.Build.props", "Directory.Packages.props", "Directory.Build.targets"] as const;

/**
 * The import links of a finished run (#958): every followed import of a file the run read (a target the caps never let it
 * load, or one it could not read, gives none; one found missing is a `missing` link), then each project's nearest `Directory.*` files (implicit;
 * `Directory.Build.targets` is never read). No second resolution: the run's own results.
 */
export function importLinksOf(run: EvalRun, projects: readonly string[]): ProjectLink[] {
  const links: ProjectLink[] = [];
  // One link per (importer, target): per-project keys repeat the same file once per project (#958, nathan: 191k links at 500 projects).
  const byPair = new Map<string, ProjectLink>();
  for (const [key, resolved] of run.imports) {
    // A per-project key is `project\0file`: the importer is the file.
    const from = key.slice(key.indexOf("\0") + 1);
    for (const target of resolved.targets) addLink(byPair, links, importLink(run, from, target));
  }
  for (const file of projects) {
    for (const name of IMPLICIT_NAMES) {
      const rel = nearest(run, name, dirOf(file));
      if (rel !== undefined) links.push({ from: file, to: rel, kind: "import", implicit: true });
    }
  }
  return links;
}

/** Adds a link once per (importer, target); a repeat that is unconditional clears the first one's flag. */
function addLink(byPair: Map<string, ProjectLink>, links: ProjectLink[], link: ProjectLink | null): void {
  if (link === null) return;
  const pair = `${link.from}\0${link.to}`;
  const seen = byPair.get(pair);
  if (seen === undefined) {
    byPair.set(pair, link);
    links.push(link);
  } else if (!link.conditional) {
    delete seen.conditional;
  }
}

/** The link of one followed import; a read failure (symbolic link, too large, malformed) is a note, never a link. */
function importLink(run: EvalRun, from: string, target: { rel: string; conditional?: boolean }): ProjectLink | null {
  const loaded = run.files.get(target.rel);
  if (loaded === undefined || "unreadable" in loaded) return null;
  const link: ProjectLink = { from, to: target.rel, kind: "import" };
  if (target.conditional) link.conditional = true;
  if ("missing" in loaded) link.missing = true;
  return link;
}

/** Why the non-shared imports of a file nobody evaluates (a `.shproj`) are not followed; the project model never warns about them (#958). */
export function importProblemsOf(run: EvalRun, file: string, build: BuildFile): string[] {
  const scope = { file, name: file.replace(/^.*\//, "").replace(/\.[^.]*$/, "") };
  return build.imports.flatMap((decl) => {
    const result = resolveImport(run, file, decl.project, scope);
    return "warning" in result ? [result.warning] : [];
  });
}

// ---------------------------------------------------------------------------
// Per-project evaluation state
// ---------------------------------------------------------------------------

const KINDS = {
  noVersion: { noun: "packages", reason: "no PackageVersion found, so no version is known" },
  inlineCpm: { noun: "packages", reason: "inline Version while central package management is on (NU1008)" },
  overrideNoEffect: { noun: "packages", reason: "VersionOverride has no effect while central package management is off" },
  wildcard: { noun: "items", reason: "wildcard Include skipped", partial: "wildcard package items skipped" },
  unresolved: { noun: "values", reason: "unresolved MSBuild property (environment variables, functions and absolute directories are never expanded)", partial: "unresolved MSBuild property" },
  cap: { noun: "items", reason: "item, property or value cap reached; the rest is ignored", partial: "item or property cap reached" },
} as const;

type Kind = keyof typeof KINDS;

/** Partial notes of one project: deduped, 8 shown then "N more notes". */
class Notes {
  private readonly seen = new Set<string>();
  private readonly list: string[] = [];

  add(note: string): void {
    const text = shown(note, 200);
    if (this.seen.has(text)) return;
    this.seen.add(text);
    this.list.push(text);
  }

  toArray(): string[] | undefined {
    if (this.list.length === 0) return undefined;
    return this.list.length > MAX_PARTIAL ? [...this.list.slice(0, MAX_PARTIAL), `${this.list.length - MAX_PARTIAL} more notes`] : this.list;
  }
}

interface ProjectState {
  run: EvalRun;
  file: string;
  name: string;
  /** Lowercase property name -> expanded value; a `Map` (`__proto__` is a legal name). */
  bag: Map<string, string>;
  origin: Map<string, string>;
  conditional: Map<string, string[]>;
  skipped: Set<string>;
  notes: Notes;
  kinds: Map<Kind, { count: number; first: string[] }>;
}

function addKind(state: ProjectState, kind: Kind, subject: string): void {
  const held = state.kinds.get(kind) ?? { count: 0, first: [] };
  held.count += 1;
  if (held.first.length < MAX_FIRST) held.first.push(neutralize(subject));
  state.kinds.set(kind, held);
}

/** One warning per (project, kind); past 20 projects of one kind the rest fold into one line at the end of the run. */
function flushKinds(state: ProjectState): void {
  const { run } = state;
  for (const [kind, { count, first }] of state.kinds) {
    const known = KINDS[kind];
    if ("partial" in known) state.notes.add(kind === "unresolved" ? `${known.partial}: ${first[0]}` : known.partial);
    const projects = (run.kindProjects.get(kind) ?? 0) + 1;
    run.kindProjects.set(kind, projects);
    if (projects <= MAX_KIND_PROJECTS) run.warn(state.file, `${count} ${known.noun}: ${known.reason} (first: ${first.join(", ")}).`);
  }
}

/** The folded lines of a run; call once after the last project. */
export function finishEvalRun(run: EvalRun): void {
  for (const [kind, projects] of run.kindProjects) {
    if (projects > MAX_KIND_PROJECTS) run.warn(".", `${KINDS[kind].reason}: ${projects - MAX_KIND_PROJECTS} more projects.`);
  }
}

function spend(state: ProjectState): boolean {
  const { run } = state;
  if (run.used >= run.limit) {
    run.tripped = true;
    warnOnce(run, "budget", ".", `evaluation budget of ${run.limit} units reached; the remaining .NET projects are not fully evaluated.`);
    return false;
  }
  run.used += 1;
  return true;
}

// ---------------------------------------------------------------------------
// Expansion: one pass, no recursion, bounded while it grows
// ---------------------------------------------------------------------------

interface Expander {
  bag: Map<string, string>;
  project: string;
  /** Workspace-relative folder of the file being read, with a trailing `/` (`./` at the root). */
  dir: string;
  /** Lowercase names assigned only under a Condition so far: expanded as empty (the condition is not evaluated), the note says so. */
  skipped?: ReadonlySet<string>;
  unresolved: (text: string) => void;
  cut: () => void;
}

const PROPERTY_REF = /\$\(([A-Za-z_][\w.-]*)\)/y;

function lookup(ctx: Expander, name: string): string | undefined {
  const lower = name.toLowerCase();
  if (lower === "msbuildprojectname") return ctx.project;
  if (lower === "msbuildthisfiledirectory") return ctx.dir;
  return ctx.bag.get(lower) ?? (ctx.skipped?.has(lower) ? "" : undefined);
}

/** One `$(` at `open`: the text it stands for (as written when unknown, and reported) and where scanning goes on. */
function reference(value: string, open: number, ctx: Expander): { text: string; next: number } {
  PROPERTY_REF.lastIndex = open;
  const match = PROPERTY_REF.exec(value);
  if (match === null) {
    ctx.unresolved(value.slice(open, open + 40));
    return { text: "$(", next: open + 2 };
  }
  const resolved = lookup(ctx, match[1]);
  if (resolved === undefined) ctx.unresolved(match[0]);
  return { text: resolved ?? match[0], next: open + match[0].length };
}

/** The next `$(` to expand, -1 past the 20th (the rest is copied as written). */
const nextOpen = (value: string, at: number, dollars: number) => (dollars >= MAX_DOLLARS ? -1 : value.indexOf("$(", at));

/**
 * `$(Name)` for a property of the chain or one of the two reserved names; anything else stays as written and is reported
 * (environment, `$([...])`, `@(`, `%(`). The result never passes 1024 characters, whatever the input: appending stops there.
 */
export function expand(value: string, caller: Expander): string {
  let reported = false;
  const ctx: Expander = { ...caller, unresolved: (text) => {
    reported = true;
    caller.unresolved(text);
  } };
  let out = "";
  let at = 0;
  let dollars = 0;
  while (at < value.length) {
    const open = nextOpen(value, at, dollars);
    const end = open < 0 ? value.length : open;
    const room = MAX_VALUE - out.length;
    out += value.slice(at, Math.min(end, at + Math.max(room, 0)));
    if (end > at + room) {
      ctx.cut();
      break;
    }
    if (open < 0) {
      if (dollars >= MAX_DOLLARS && value.includes("$(", at)) ctx.cut();
      break;
    }
    dollars += 1;
    const piece = reference(value, open, ctx);
    const fits = MAX_VALUE - out.length;
    out += piece.text.slice(0, fits);
    if (piece.text.length > fits) ctx.cut();
    at = piece.next;
  }
  // A bag value kept as written (`$(X)` assigned while quiet) is not substituted again: it still counts when it reaches here.
  const left = (reported ? /[@%]\(/ : /\$\(|[@%]\(/).exec(out);
  if (left !== null) ctx.unresolved(out.slice(left.index, left.index + 40));
  return out.slice(0, MAX_VALUE);
}

/** `quiet`: a property no output reads is never reported; the bag keeps `$(X)` as written and the output that reads it reports. */
function expanderFor(state: ProjectState, rel: string, quiet = false): (value: string) => string {
  const folder = dirOf(rel);
  const ctx: Expander = {
    bag: state.bag,
    skipped: state.skipped,
    project: state.name,
    dir: folder === "" ? "./" : `${folder}/`,
    unresolved: quiet ? () => undefined : (text) => addKind(state, "unresolved", text),
    cut: () => addKind(state, "cap", rel),
  };
  return (value) => expand(value, ctx);
}

// ---------------------------------------------------------------------------
// Chains
// ---------------------------------------------------------------------------

type Role = "build" | "packages" | "project";

interface Ordered {
  rel: string;
  build: BuildFile;
  role: Role;
}

interface Chain {
  state: ProjectState;
  visited: Set<string>;
  onPath: Set<string>;
  order: Ordered[];
}

interface Edge {
  rel: string;
  from: string;
  optional: boolean;
}

/** What the traversal gets from a file; undefined = nothing to evaluate (the project is partial when that is a loss). */
function readEdge(chain: Chain, edge: Edge): BuildFile | undefined {
  const { run, notes } = chain.state;
  const loaded = load(run, edge.rel);
  if (loaded === undefined) {
    notes.add("props files limit reached");
    return undefined;
  }
  if ("build" in loaded) return loaded.build;
  if ("missing" in loaded) {
    if (edge.optional) return undefined;
    warnOnce(run, `missing:${edge.from}>${edge.rel}`, edge.from === "" ? edge.rel : edge.from, `import ${printable(edge.rel)} not found; skipped. Fix the path or add the file.`);
    notes.add(`import ${printable(edge.rel)} not found`);
    return undefined;
  }
  notes.add(`${printable(edge.rel)} not read`);
  return undefined;
}

/** Imports of a file first (position ignored: the parent applies first), then the file: outermost first. */
function visit(chain: Chain, edge: Edge, depth: number, role: Role): void {
  const { run, notes } = chain.state;
  if (chain.onPath.has(edge.rel)) {
    warnOnce(run, `cycle:${edge.rel}`, edge.rel, `import cycle at ${printable(edge.rel)}; the import is skipped.`);
    notes.add(`import cycle at ${printable(edge.rel)}`);
    return;
  }
  if (chain.visited.has(edge.rel)) return;
  if (chain.visited.size >= MAX_PROPS_PER_PROJECT) {
    warnOnce(run, `props-cap:${edge.rel}`, edge.from === "" ? edge.rel : edge.from, `more than ${MAX_PROPS_PER_PROJECT} props files for one project; ${printable(edge.rel)} and the rest are not followed.`);
    notes.add(`more than ${MAX_PROPS_PER_PROJECT} props files`);
    return;
  }
  chain.visited.add(edge.rel);
  const build = readEdge(chain, edge);
  if (build === undefined) return;
  chain.onPath.add(edge.rel);
  followImports(chain, edge.rel, build, depth, role);
  chain.onPath.delete(edge.rel);
  chain.order.push({ rel: edge.rel, build, role });
}

const itemKey = (item: ItemDecl): string | undefined => {
  const id = item.include ?? item.update ?? item.remove;
  return id === undefined ? undefined : `${item.kind}:${id.trim().toLowerCase()}`;
};

/**
 * Every property name and item key declared by the imported tree of `imports` (each file once, depth-bounded). Each file and
 * each name costs budget; past MAX_PROPS_PER_PROJECT files or a tripped budget it returns undefined (treated as a conflict: the safe side).
 */
function treeNames(state: ProjectState, imports: ResolvedImports): { props: Set<string>; items: Set<string> } | undefined {
  const names = { props: new Set<string>(), items: new Set<string>() };
  const seen = new Set<string>();
  const add = (set: Set<string>, name: string): boolean => spend(state) && (set.add(name), true);
  const walk = (targets: ResolvedImports["targets"], depth: number): boolean => {
    for (const target of targets) {
      if (seen.has(target.rel) || depth > MAX_IMPORT_DEPTH) continue;
      if (seen.size >= MAX_PROPS_PER_PROJECT || !spend(state)) return false;
      seen.add(target.rel);
      const loaded = load(state.run, target.rel);
      if (loaded === undefined || !("build" in loaded)) continue;
      if (!loaded.build.properties.every((prop) => add(names.props, prop.name))) return false;
      const keys = loaded.build.items.map(itemKey).filter((key) => key !== undefined);
      if (!keys.every((key) => add(names.items, key))) return false;
      if (!walk(importsOf(state, target.rel, loaded.build).targets, depth + 1)) return false;
    }
    return true;
  };
  return walk(imports.targets, 1) ? names : undefined;
}

/**
 * MSBuild applies a file's declarations before an `<Import>` first, then the import; the evaluator applies the imported tree
 * first. Only a property or package assigned before the import AND by the imported tree can change a value.
 */
function lateConflict(state: ProjectState, build: BuildFile, imports: ResolvedImports): boolean {
  const late = imports.targets.filter(({ decl }) => decl.propsBefore + decl.itemsBefore > 0);
  if (late.length === 0) return false;
  for (const target of late) {
    const names = treeNames(state, { targets: [target], problems: [] });
    if (names === undefined) return true;
    const { propsBefore, itemsBefore } = target.decl;
    if (build.properties.slice(0, propsBefore).some((prop) => names.props.has(prop.name))) return true;
    if (build.items.slice(0, itemsBefore).some((item) => names.items.has(itemKey(item) ?? ""))) return true;
  }
  return false;
}

function followImports(chain: Chain, rel: string, build: BuildFile, depth: number, role: Role): void {
  const { run, notes } = chain.state;
  const imports = importsOf(chain.state, rel, build);
  for (const problem of imports.problems) notes.add(problem);
  if (imports.targets.length === 0) return;
  if (lateConflict(chain.state, build, imports)) notes.add(`import position ignored in ${printable(rel)}`);
  if (depth >= MAX_IMPORT_DEPTH) {
    warnOnce(run, `depth:${rel}`, rel, `import chain deeper than ${MAX_IMPORT_DEPTH} files; the imports of ${printable(rel)} are not followed.`);
    notes.add(`import chain too deep at ${printable(rel)}`);
    return;
  }
  for (const target of imports.targets) visit(chain, { rel: target.rel, from: rel, optional: target.conditional }, depth + 1, role);
}

function hasTargetsAbove(run: EvalRun, folder: string): boolean {
  return nearest(run, "Directory.Build.targets", folder) !== undefined;
}

/** Build.props chain, Packages.props chain, the project's own imports, then the project: the order values apply in. */
function orderOf(state: ProjectState, build: BuildFile): Ordered[] {
  const { run, file } = state;
  const chain: Chain = { state, visited: new Set(), onPath: new Set(), order: [] };
  const folder = dirOf(file);
  for (const [name, role] of [["Directory.Build.props", "build"], ["Directory.Packages.props", "packages"]] as const) {
    const rel = nearest(run, name, folder);
    if (rel !== undefined) visit(chain, { rel, from: "", optional: false }, 1, role);
  }
  followImports(chain, file, build, 0, "build");
  chain.order.push({ rel: file, build, role: "project" });
  if (run.truncated) state.notes.add("props lookup incomplete");
  if (hasTargetsAbove(run, folder)) state.notes.add("Directory.Build.targets above (not read); packages and property values may differ");
  return chain.order;
}

// ---------------------------------------------------------------------------
// Pass 1: properties
// ---------------------------------------------------------------------------

const DISPLAY = new Set(["targetframework", "targetframeworks", "outputtype", "rootnamespace", "assemblyname", CPM]);

function applyProperty(state: ProjectState, prop: PropertyDecl, rel: string, loud: (value: string) => string, quiet: (value: string) => string): void {
  const expandIn = DISPLAY.has(prop.name) ? loud : quiet;
  if (prop.conditional) {
    state.skipped.add(prop.name);
    if (DISPLAY.has(prop.name)) state.conditional.set(prop.name, [...(state.conditional.get(prop.name) ?? []), expandIn(prop.value)]);
    return;
  }
  if (RESERVED.has(prop.name)) return;
  state.bag.set(prop.name, expandIn(prop.value).trim());
  state.origin.set(prop.name, rel);
}

/** Every unconditional assignment of the chain in order, against the bag so far. False when the budget ran out. */
function evaluateProperties(state: ProjectState, order: readonly Ordered[]): boolean {
  for (const file of order) {
    const loud = expanderFor(state, file.rel);
    const quiet = expanderFor(state, file.rel, true);
    for (const prop of file.build.properties) {
      if (!spend(state)) return false;
      applyProperty(state, prop, file.rel, loud, quiet);
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Pass 2: items
// ---------------------------------------------------------------------------

interface Ref {
  id: string;
  version?: string;
  versionOverride?: string;
  declaredIn: string;
  conditional: boolean;
}

interface Central {
  version?: string;
  file: string;
  conditional: boolean;
}

interface Collected {
  refs: Map<string, Ref>;
  globals: Map<string, Ref>;
  central: Map<string, Central>;
}

/** A global reference comes from the Packages.props chain, a plain reference from the Build.props chain or the project; a PackageVersion from anywhere. */
function applies(kind: ItemKind, role: Role): boolean {
  if (kind === "globalpackagereference") return role === "packages";
  return kind === "packageversion" || role !== "packages";
}

/** The `;`-separated parts of an expanded attribute, trimmed, split one at a time so a huge list stops at `left`. */
function* partsOf(value: string, left: () => number): Generator<string> {
  let at = 0;
  while (at <= value.length && left() > 0) {
    const stop = value.indexOf(";", at);
    const end = stop < 0 ? value.length : stop;
    const part = value.slice(at, end).trim();
    at = end + 1;
    if (part !== "") yield part;
  }
}

class ItemApplier {
  private produced = 0;

  constructor(
    private readonly state: ProjectState,
    private readonly collected: Collected,
    private readonly file: Ordered,
    private readonly expandIn: (value: string) => string,
  ) {}

  apply(item: ItemDecl): void {
    const refs = item.kind === "globalpackagereference" ? this.collected.globals : this.collected.refs;
    const version = item.version === undefined ? undefined : this.expandIn(item.version);
    const override = item.versionOverride === undefined ? undefined : this.expandIn(item.versionOverride);
    for (const id of this.ids(item.remove)) this.remove(item.kind, refs, id);
    for (const id of this.ids(item.include)) this.add(item, refs, id, version, override);
    for (const id of this.ids(item.update)) this.update(item.kind, refs, id, version, override);
  }

  private ids(attribute: string | undefined): string[] {
    if (attribute === undefined) return [];
    const found: string[] = [];
    for (const part of partsOf(this.expandIn(attribute), () => MAX_ITEMS_PER_FILE - this.produced)) {
      this.produced += 1;
      if (/[*?]/.test(part)) addKind(this.state, "wildcard", part);
      else found.push(part);
    }
    if (this.produced >= MAX_ITEMS_PER_FILE) addKind(this.state, "cap", this.file.rel);
    return found;
  }

  private remove(kind: ItemKind, refs: Map<string, Ref>, id: string): void {
    (kind === "packageversion" ? this.collected.central : refs).delete(id.toLowerCase());
  }

  private add(item: ItemDecl, refs: Map<string, Ref>, id: string, version: string | undefined, override: string | undefined): void {
    const key = id.toLowerCase();
    if (item.kind === "packageversion") {
      this.collected.central.set(key, { version, file: this.file.rel, conditional: item.conditional });
      return;
    }
    const earlier = refs.get(key);
    // An unconditional entry of the same id wins the flag; the later Include wins the rest (NuGet takes the last).
    refs.set(key, { id: earlier?.id ?? id, version, versionOverride: override, declaredIn: this.file.rel, conditional: item.conditional && (earlier?.conditional ?? true) });
  }

  private update(kind: ItemKind, refs: Map<string, Ref>, id: string, version: string | undefined, override: string | undefined): void {
    const key = id.toLowerCase();
    if (kind === "packageversion") {
      const held = this.collected.central.get(key);
      if (held !== undefined && version !== undefined) held.version = version;
      return;
    }
    const held = refs.get(key);
    if (held === undefined) return;
    if (version !== undefined) held.version = version;
    if (override !== undefined) held.versionOverride = override;
  }
}

function evaluateItems(state: ProjectState, order: readonly Ordered[]): Collected | undefined {
  const collected: Collected = { refs: new Map(), globals: new Map(), central: new Map() };
  for (const file of order) {
    const applier = new ItemApplier(state, collected, file, expanderFor(state, file.rel));
    for (const item of file.build.items) {
      if (!applies(item.kind, file.role)) continue;
      if (!spend(state)) return undefined;
      applier.apply(item);
    }
  }
  return collected;
}

// ---------------------------------------------------------------------------
// Versions and packages
// ---------------------------------------------------------------------------

interface Cpm {
  on: boolean;
  conditional: boolean;
  overrideEnabled: boolean;
}

function centralOf(state: ProjectState): Cpm {
  const own = state.bag.get(CPM)?.toLowerCase() === "true";
  const only = !own && (state.conditional.get(CPM) ?? []).some((value) => value.trim().toLowerCase() === "true");
  return { on: own || only, conditional: only, overrideEnabled: state.bag.get(OVERRIDE_SWITCH)?.toLowerCase() !== "false" };
}

interface Resolution {
  source: DotnetVersionSource;
  version?: string;
  versionIn?: string;
  conditional: boolean;
}

function resolveVersion(state: ProjectState, ref: Ref, cpm: Cpm, central: Map<string, Central>): Resolution {
  if (!cpm.on) {
    if (ref.versionOverride !== undefined) addKind(state, "overrideNoEffect", ref.id);
    return ref.version === undefined ? { source: "none", conditional: false } : { source: "inline", version: ref.version, conditional: false };
  }
  if (ref.versionOverride !== undefined && cpm.overrideEnabled) return { source: "override", version: ref.versionOverride, conditional: false };
  if (ref.version !== undefined) {
    addKind(state, "inlineCpm", ref.id);
    return { source: "inline", version: ref.version, conditional: false };
  }
  const held = central.get(ref.id.toLowerCase());
  if (held?.version === undefined) {
    addKind(state, "noVersion", ref.id);
    return { source: "none", conditional: false };
  }
  return { source: "central", version: held.version, versionIn: held.file, conditional: held.conditional };
}

function toPackage(ref: Ref, resolution: Resolution, cpm: Cpm): DotnetPackage {
  const version = resolution.version === undefined || resolution.version === "" ? undefined : neutralize(resolution.version);
  const conditional = ref.conditional || resolution.conditional || cpm.conditional;
  return {
    id: neutralize(ref.id),
    ...(version === undefined ? {} : { version }),
    source: resolution.source,
    declaredIn: shown(ref.declaredIn, 200),
    ...(resolution.versionIn === undefined || resolution.versionIn === ref.declaredIn ? {} : { versionIn: shown(resolution.versionIn, 200) }),
    ...(conditional ? { conditional: true as const } : {}),
  };
}

function packagesOf(state: ProjectState, collected: Collected, cpm: Cpm): DotnetPackage[] {
  const result = new Map<string, DotnetPackage>();
  for (const [key, ref] of collected.refs) result.set(key, toPackage(ref, resolveVersion(state, ref, cpm, collected.central), cpm));
  for (const [key, ref] of collected.globals) {
    result.set(key, toPackage(ref, { source: "global", version: ref.version, conditional: false }, cpm));
  }
  const byId = (left: DotnetPackage, right: DotnetPackage) => byCodeUnit(left.id.toLowerCase(), right.id.toLowerCase()) || byCodeUnit(left.id, right.id);
  return [...result.values()].toSorted(byId);
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

const split = (value: string | undefined) => [...new Set((value ?? "").split(";").map((part) => part.trim()).filter((part) => part !== ""))];

const LABELS: Record<DotnetProjectProperty, string> = { targetFrameworks: "TargetFramework", outputType: "OutputType", rootNamespace: "RootNamespace", assemblyName: "AssemblyName" };

function winnerOf(state: ProjectState, names: readonly string[]): { value: string; from: string | undefined } | undefined {
  for (const name of names) {
    const value = state.bag.get(name);
    if (value !== undefined && value !== "") return { value, from: state.origin.get(name) };
  }
  return undefined;
}

interface Properties {
  values: Partial<Record<DotnetProjectProperty, string[]>>;
  inheritedFrom: Partial<Record<DotnetProjectProperty, string>>;
  conditionalValues: Partial<Record<DotnetProjectProperty, string[]>>;
}

const PROPERTY_NAMES: Record<DotnetProjectProperty, string[]> = {
  targetFrameworks: ["targetframeworks", "targetframework"],
  outputType: ["outputtype"],
  rootNamespace: ["rootnamespace"],
  assemblyName: ["assemblyname"],
};

/** Display properties: the value, where it came from, or its candidates when only conditions set it. */
function propertiesOf(state: ProjectState): Properties {
  const result: Properties = { values: {}, inheritedFrom: {}, conditionalValues: {} };
  let shadowed = 0;
  for (const property of Object.keys(PROPERTY_NAMES) as DotnetProjectProperty[]) {
    const names = PROPERTY_NAMES[property];
    const candidates = names.flatMap((name) => state.conditional.get(name) ?? []);
    const winner = winnerOf(state, names);
    if (winner !== undefined) {
      result.values[property] = property === "targetFrameworks" ? split(winner.value) : [winner.value];
      if (winner.from !== undefined && winner.from !== state.file) result.inheritedFrom[property] = winner.from;
      shadowed += candidates.length;
    } else if (candidates.length > 0) {
      const distinct = [...new Set(candidates.flatMap((value) => (property === "targetFrameworks" ? split(value) : [value.trim()])).filter((value) => value !== ""))];
      if (distinct.length > 0) {
        result.conditionalValues[property] = distinct.slice(0, MAX_CONDITIONAL_VALUES).map((value) => neutralize(value));
        state.notes.add(`${LABELS[property]} conditionally: ${distinct.slice(0, MAX_CONDITIONAL_VALUES).map((value) => neutralize(value)).join(", ")}`);
      }
    }
  }
  if (shadowed > 0) state.notes.add(`${shadowed} conditional property assignment(s) not evaluated`);
  return result;
}

function capPackages(state: ProjectState, all: DotnetPackage[]): { packages: DotnetPackage[]; total?: number } {
  const { run } = state;
  const room = Math.max(0, Math.min(MAX_PACKAGES_PER_PROJECT, MAX_PACKAGE_ROWS - run.rows));
  const packages = all.slice(0, room);
  run.rows += packages.length;
  if (packages.length === all.length) return { packages };
  if (room < MAX_PACKAGES_PER_PROJECT) {
    state.notes.add("package row limit reached");
    warnOnce(run, "package-rows", ".", `more than ${MAX_PACKAGE_ROWS} package rows in the workspace; later projects list no package (their packagesTotal is set).`);
  } else {
    state.notes.add(`${all.length - room} packages not listed (limit ${MAX_PACKAGES_PER_PROJECT} per project)`);
  }
  return { packages, total: all.length };
}

function skippedInfo(file: string): DotnetProjectInfo {
  return { file, targetFrameworks: [], centralVersions: false, packages: [], props: [], partial: ["evaluation budget reached"] };
}

/**
 * Packages, central package management and properties of one project, from its own file and the chains above it. Never
 * throws; a project evaluated after the run's budget is spent is returned empty and partial.
 */
export function evaluateProject(run: EvalRun, file: string, build: BuildFile): DotnetProjectInfo {
  if (run.tripped) return skippedInfo(file);
  const stem = file.slice(file.lastIndexOf("/") + 1).replace(/\.csproj$/i, "");
  const state: ProjectState = { run, file, name: stem, bag: new Map(), origin: new Map(), conditional: new Map(), skipped: new Set(), notes: new Notes(), kinds: new Map() };
  const order = orderOf(state, build);
  // The project's own imports are read by the project reader; its props chain only here (one pass over the chain).
  run.sharedImports.set(file, order.filter((entry) => entry.role !== "project").flatMap((entry) =>
    entry.build.imports.filter((decl) => SHARED_ITEMS.test(decl.project.trim())).map((decl) => ({ importer: entry.rel, written: decl.project.trim() }))));
  const complete = evaluateProperties(state, order);
  const cpm = centralOf(state);
  const collected = complete ? evaluateItems(state, order) : undefined;
  if (collected === undefined) state.notes.add("evaluation budget reached");
  if (cpm.conditional) state.notes.add("central package management is conditional");
  const all = collected === undefined ? [] : packagesOf(state, collected, cpm);
  const { packages, total } = capPackages(state, all);
  const properties = propertiesOf(state);
  flushKinds(state);
  const partial = state.notes.toArray();
  const outputType = properties.values.outputType?.[0];
  const rootNamespace = properties.values.rootNamespace?.[0];
  const assemblyName = properties.values.assemblyName?.[0];
  return {
    file,
    targetFrameworks: (properties.values.targetFrameworks ?? []).map((value) => neutralize(value)),
    ...(outputType === undefined ? {} : { outputType: neutralize(outputType) }),
    ...(rootNamespace === undefined ? {} : { rootNamespace: neutralize(rootNamespace) }),
    ...(assemblyName === undefined ? {} : { assemblyName: neutralize(assemblyName) }),
    centralVersions: cpm.on,
    packages,
    ...(total === undefined ? {} : { packagesTotal: total }),
    props: order.filter((entry) => entry.role !== "project").map((entry) => neutralize(entry.rel)),
    ...(Object.keys(properties.inheritedFrom).length === 0 ? {} : { inheritedFrom: mapped(properties.inheritedFrom) }),
    ...(Object.keys(properties.conditionalValues).length === 0 ? {} : { conditionalValues: properties.conditionalValues }),
    ...(partial === undefined ? {} : { partial }),
  };
}

function mapped(values: Partial<Record<DotnetProjectProperty, string>>): Partial<Record<DotnetProjectProperty, string>> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, neutralize(value)]));
}
