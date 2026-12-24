import path from "node:path";
import { normalizePath } from "../../shared/path";
import { visibleText } from "../utils/skippedFiles";
import type { ProjectNotes } from "../types";
import { closureOf } from "../architecture/dotnetReferences";
import { createFileOwners, filesOutsideProjects, type FileOwners } from "../architecture/dotnetFileOwners";
import { createFileLinks, type FileLinks } from "../architecture/dotnetProjectLinks";
import { getDotnetGraph, MAX_COMPILE_LINKS_TOTAL, rebuildDotnetGraph, shown, type DotnetGraph, type ProjectLink } from "../architecture/dotnetProjects";

/** Says whether a declaring file is visible from the file being read: its project is in the file's project closure (#898). */
export type SiteFilter = (siteFile: string) => boolean;

const isCs = (file: string) => file.toLowerCase().endsWith(".cs");

/** Names the walk of the project model collects: only a created one of these can add a file the model does not know (#958). */
const WALK_NAME = /(?:\.slnx?|\.csproj|\.shproj|(?:^|\/)Directory\.(?:Build\.(?:props|targets)|Packages\.props))$/i;

/** What the compiled-files table needs of the declaration index (#958). */
export interface IndexedCs {
  indexedFiles(): string[];
  readonly membershipRevision: number;
  /** Normalized file to skip reason of the sources the index could not read (#960); its changes move `membershipRevision`. */
  skippedSources?(): ReadonlyMap<string, string>;
}

/** Skipped files a project note names; the count says how many there are. */
const MAX_SKIPPED_NAMED = 5;

/** One note per project: its compiled files the index skipped, so they are not silently missing from its links (#960). */
export function skippedCompiledNote(entries: readonly string[]): string {
  const more = entries.length > MAX_SKIPPED_NAMED ? `, and ${entries.length - MAX_SKIPPED_NAMED} more` : "";
  return `${entries.length} compiled ${entries.length === 1 ? "file" : "files"} not listed: ${entries.slice(0, MAX_SKIPPED_NAMED).join(", ")}${more}`;
}

/** Compiled `.cs` per `.csproj` (workspace-relative keys, absolute normalized files) and the projects the run cap cut. */
interface CompileTable {
  graph: DotnetGraph;
  revision: number;
  byProject: Map<string, string[]>;
  compiled: Set<string>;
  notes: Map<string, string[]>;
}

/**
 * What a C# file can see, from the shared project model (#898): the file's owner projects plus everything they reach
 * through `ProjectReference`s. A file no project owns, or a workspace with no .NET project, sees everything.
 * Built lazily on first use; one walk, and a `.csproj` event replaces it (never a walk per file).
 */
export class CSharpProjects {
  private readonly root: string;
  private graph: DotnetGraph | null = null;
  private owners: FileOwners | null = null;
  private links: FileLinks | null = null;
  private table: CompileTable | null = null;
  private readonly ownerMemo = new Map<string, readonly string[]>();
  private readonly scopeMemo = new Map<string, ReadonlySet<string> | null>();

  constructor(rootDir: string) {
    this.root = normalizePath(rootDir);
  }

  /** The model of the root as the registry holds it now; read once. */
  ensure(): DotnetGraph {
    return this.graph ?? this.install(getDotnetGraph(this.root));
  }

  private install(graph: DotnetGraph): DotnetGraph {
    this.graph = graph;
    // The indexed list only feeds the unmatched-literal warnings the units report; owners never depend on it (the work cap is per file).
    this.owners = createFileOwners(graph, []);
    this.links = createFileLinks(graph);
    this.ownerMemo.clear();
    this.scopeMemo.clear();
    return graph;
  }

  private relative(file: string): string | null {
    const prefix = this.root.endsWith("/") ? this.root : `${this.root}/`;
    return file.startsWith(prefix) ? file.slice(prefix.length) : null;
  }

  /** Sorted owner project folders of a normalized absolute file; [] when none or no model. */
  ownersOf(file: string): readonly string[] {
    const graph = this.ensure();
    if (!graph.found || this.owners === null) return [];
    let owners = this.ownerMemo.get(file);
    if (owners === undefined) {
      const relative = this.relative(file);
      owners = relative === null ? [] : this.owners.ownersOf(relative);
      this.ownerMemo.set(file, owners);
    }
    return owners;
  }

  /**
   * Owners of each `.cs` file among `files` (#899): a key per `.cs` file (`[]` = unowned, also outside the root), none for other
   * files. Undefined when the workspace has no .NET model, so "no model" never reads as "unowned".
   */
  fileOwners(files: readonly string[]): Record<string, readonly string[]> | undefined {
    if (!this.ensure().found || this.owners === null) return undefined;
    const result: Record<string, readonly string[]> = {};
    for (const file of files) {
      const key = normalizePath(file);
      if (isCs(key)) result[key] = this.ownersOf(key);
    }
    return result;
  }

  /** `.csproj` files the reader could not use (unreadable, malformed, skipped), workspace-relative with the reason; [] without a model. */
  unreadableProjects(): { file: string; reason: string }[] {
    const graph = this.ensure();
    const read = new Set(graph.projects.map((project) => project.file.toLowerCase()));
    return graph.warnings.filter((warning) => /\.csproj$/i.test(warning.file) && !read.has(warning.file.toLowerCase()));
  }

  /** The project folders `file` sees: its owners and their closures. Null when it has no owner (nothing is hidden from it). */
  private scopeOf(file: string): ReadonlySet<string> | null {
    const known = this.scopeMemo.get(file);
    if (known !== undefined) return known;
    const owners = this.ownersOf(file);
    let scope: Set<string> | null = null;
    if (owners.length > 0) {
      scope = new Set();
      for (const owner of owners) for (const folder of closureOf(this.ensure(), owner)) scope.add(folder);
    }
    this.scopeMemo.set(file, scope);
    return scope;
  }

  /** Which declaring files `file` sees; null when nothing is hidden from it. A declaring file no project owns is always seen. */
  filterFor(file: string): SiteFilter | null {
    const scope = this.scopeOf(file);
    if (scope === null) return null;
    return (site) => {
      const owners = this.ownersOf(site);
      return owners.length === 0 || owners.some((owner) => scope.has(owner));
    };
  }

  /** Sorted owners and closure of a file, as one comparable string. */
  private fingerprintOf(file: string): string {
    const scope = this.scopeOf(file);
    return scope === null ? "-" : `${this.ownersOf(file).join(",")}|${[...scope].sort((a, b) => (a < b ? -1 : Number(a > b))).join(",")}`;
  }

  /** True when no project of the model owns the `.cs` file; false without a model. */
  isOutside(file: string): boolean {
    return this.ensure().found && isCs(file) && this.ownersOf(file).length === 0;
  }

  /** The `.cs` files no project owns (count, up to five with the reason); undefined when the workspace has no .NET project. */
  outside(files: Iterable<string>): { count: number; examples: { file: string; reason: string }[] } | undefined {
    if (!this.ensure().found || this.owners === null) return undefined;
    const relatives = [...files].flatMap((file) => this.relative(file) ?? []);
    return filesOutsideProjects(this.owners, relatives);
  }

  /** Whether `file` (absolute, normalized) is a project-family file the model read (#958). */
  knows(file: string): boolean {
    const relative = this.relative(file);
    return this.graph !== null && relative !== null && this.graph.known?.has(relative.toLowerCase()) === true;
  }

  /** The file view of the held model (#958). */
  fileLinks(): FileLinks {
    this.ensure();
    return this.links!;
  }

  /** Absolute path of a workspace-relative one. */
  absolute(relative: string): string {
    return normalizePath(path.join(this.root, relative));
  }

  /**
   * The compiled-files table: one per (model, index membership), never per declaration change. `indexedFiles()` is read
   * once (it sorts) and each `.cs` decided once; recording stops at MAX_COMPILE_LINKS_TOTAL and the projects left out get
   * a note. Its FileOwners knows the indexed list, so compile items matching no analysed file become project notes.
   */
  private compiled(index: IndexedCs): CompileTable {
    const graph = this.ensure();
    if (this.table?.graph === graph && this.table.revision === index.membershipRevision) return this.table;
    const files = index.indexedFiles().filter(isCs);
    const relatives = files.map((file) => this.relative(file));
    const owners = createFileOwners(graph, relatives.filter((item): item is string => item !== null));
    const table: CompileTable = { graph, revision: index.membershipRevision, byProject: new Map(), compiled: new Set(), notes: new Map() };
    const cut = recordCompiled(table, files, relatives, owners);
    const note = (project: string, text: string) => table.notes.set(project, [...(table.notes.get(project) ?? []), text]);
    for (const project of cut) note(project, `compiled files not listed (run limit ${MAX_COMPILE_LINKS_TOTAL})`);
    for (const warning of owners.warnings) note(warning.file, warning.reason);
    const skipped = new Map<string, string[]>();
    for (const [file, reason] of [...(index.skippedSources?.() ?? [])].sort(([a], [b]) => (a < b ? -1 : Number(a > b)))) {
      const relative = isCs(file) ? this.relative(file) : null;
      if (relative === null) continue;
      for (const project of owners.projectFilesOf(relative)) {
        const entries = skipped.get(project) ?? [];
        entries.push(`${visibleText(relative)} (${reason})`);
        skipped.set(project, entries);
      }
    }
    for (const [project, entries] of skipped) note(project, skippedCompiledNote(entries));
    this.table = table;
    return table;
  }

  /** Compiled `.cs` files of each `.csproj`, workspace-relative keys (#958). */
  compileTable(index: IndexedCs): ReadonlyMap<string, readonly string[]> {
    return this.compiled(index).byProject;
  }

  /** Links and notes of a project-family file (absolute, normalized), compiled `.cs` included for a `.csproj` (#958). */
  linksFor(file: string, index: IndexedCs): { links: readonly ProjectLink[]; notes: ProjectNotes } {
    const relative = this.relative(file);
    if (relative === null || !this.ensure().found) return { links: [], notes: { problems: [], info: [] } };
    const fileLinks = this.fileLinks();
    const notes = fileLinks.notesOf(relative);
    if (!/\.csproj$/i.test(relative)) return { links: fileLinks.linksOf(relative), notes };
    const table = this.compiled(index);
    const compile = (table.byProject.get(relative) ?? []).map((cs): ProjectLink => ({ from: relative, to: this.relative(cs)!, kind: "compile" }));
    const problems = [...notes.problems, ...(table.notes.get(relative) ?? []).map((text) => shown(text, 400))];
    return { links: [...fileLinks.linksOf(relative), ...compile], notes: { problems, info: notes.info } };
  }

  /**
   * The absolute file a project link names: a project-family file the model read, or a `.cs` of the compiled table;
   * null for anything else (a `missing` link). Never stats.
   */
  resolveLink(specifier: string, index: IndexedCs): string | null {
    const target = this.absolute(specifier);
    if (this.relative(target) === null) return null;
    if (this.graph?.known?.has(specifier.toLowerCase())) return target;
    return isCs(target) && this.compiled(index).compiled.has(target.toLowerCase()) ? target : null;
  }

  /** The intended absolute path of the file's `missing` link `specifier`, or null when it is no such link (#958). */
  missingTargetOf(file: string, specifier: string): string | null {
    const relative = this.relative(file);
    if (relative === null) return null;
    const link = this.fileLinks().linksOf(relative).find((item) => item.missing && item.to === specifier);
    return link === undefined ? null : this.absolute(link.to);
  }

  /**
   * Whether an event on a file the model does not know must walk the root again (#958): only a created file the walk
   * collects, or the target of a `missing` link. `undefined` = create or change (a warm run cannot tell).
   */
  needsWalk(file: string, event: "create" | "change" | "delete" | undefined): boolean {
    if (this.knows(file)) return false;
    if (event === "change" || event === "delete") return false;
    if (WALK_NAME.test(file)) return true;
    const relative = this.relative(file)?.toLowerCase();
    return relative !== undefined && this.graph !== null && (this.graph.links ?? []).some((link) => link.missing && link.to.toLowerCase() === relative);
  }

  /** Sorted `.csproj` files (absolute) compiling a `.cs` file, from its path alone (a deleted file still maps). */
  projectFilesOf(file: string): string[] {
    const relative = this.relative(file);
    if (relative === null || !this.ensure().found || this.owners === null) return [];
    return this.owners.projectFilesOf(relative).map((project) => this.absolute(project));
  }

  /**
   * Reads the model again after a `.csproj` event and says which of `files` changed scope and which changed owners.
   * `changed` is false when the registry still holds the model this parser had (nothing to re-resolve).
   */
  reload(
    file: string,
    files: readonly string[],
    event?: "create" | "change" | "delete",
  ): { changed: boolean; scope: Set<string>; moved: Set<string>; links: Set<string> } {
    // A project file the model knows is re-stat'ed (no walk unless it changed); an unknown one walks only when it can add a file (#958).
    const before = this.graph;
    const beforeLinks = this.links;
    const next = this.nextModel(file, event);
    if (next === null || before === next) return { changed: false, scope: new Set(), moved: new Set(), links: new Set() };
    // Nothing was bound with an earlier model: only edges restored from a cache are in doubt. The caller's flag covers the
    // `.cs` files; no earlier links to compare, so every project file is read again from the model just loaded.
    if (before === null) {
      this.install(next);
      return { changed: true, scope: new Set(), moved: new Set(), links: new Set(this.links!.files().map((item) => this.absolute(item))) };
    }
    // shortcut: `files` is the list at call time; a file indexed while this runs keeps its old-model binding until its next change (narrow window), upgrade by re-queuing files indexed during a reload.
    const was = new Map(files.map((item) => [item, { owners: this.ownersOf(item).join(","), fingerprint: this.fingerprintOf(item), projects: this.projectFilesOf(item) }]));
    this.install(next);
    const scope = new Set<string>();
    const moved = new Set<string>();
    const links = new Set<string>();
    for (const item of files) {
      const old = was.get(item);
      if (old?.owners !== this.ownersOf(item).join(",")) moved.add(item);
      if (old?.fingerprint !== this.fingerprintOf(item)) scope.add(item);
      // A `.cs` that changed projects changes the compiled list of the old and the new ones.
      const now = this.projectFilesOf(item);
      if (old !== undefined && old.projects.join(",") !== now.join(",")) for (const project of [...old.projects, ...now]) links.add(project);
    }
    for (const item of changedSignatures(beforeLinks, this.links!)) links.add(this.absolute(item));
    return { changed: true, scope, moved, links };
  }

  /** The model after an event on `file`: re-stat'ed, walked again, or null when the event cannot change it. */
  private nextModel(file: string, event?: "create" | "change" | "delete"): DotnetGraph | null {
    if (this.graph !== null && this.knows(file)) return getDotnetGraph(this.root);
    if (this.graph === null) return WALK_NAME.test(file) && event !== "change" && event !== "delete" ? rebuildDotnetGraph(this.root) : getDotnetGraph(this.root);
    return this.needsWalk(file, event) ? rebuildDotnetGraph(this.root) : null;
  }
}

/** Project-family files whose links or notes differ between two models (workspace-relative). */
function changedSignatures(before: FileLinks | null, after: FileLinks): string[] {
  return [...new Set([...(before?.files() ?? []), ...after.files()])].filter((item) => before?.signature(item) !== after.signature(item));
}

/** Fills `table` with the compiled `.cs` of each project, at most MAX_COMPILE_LINKS_TOTAL; returns the projects cut. */
function recordCompiled(table: CompileTable, files: readonly string[], relatives: readonly (string | null)[], owners: FileOwners): Set<string> {
  let left = MAX_COMPILE_LINKS_TOTAL;
  const cut = new Set<string>();
  for (const [at, file] of files.entries()) {
    const relative = relatives[at];
    if (relative === null) continue;
    for (const project of owners.projectFilesOf(relative)) {
      if (left <= 0) {
        cut.add(project);
        continue;
      }
      left -= 1;
      const list = table.byProject.get(project);
      if (list === undefined) table.byProject.set(project, [file]);
      else list.push(file);
      table.compiled.add(file.toLowerCase());
    }
  }
  return cut;
}
