import { normalizePath } from "../../shared/path";
import { closureOf } from "../architecture/dotnetReferences";
import { createFileOwners, filesOutsideProjects, type FileOwners } from "../architecture/dotnetFileOwners";
import { getDotnetGraph, rebuildDotnetGraph, type DotnetGraph } from "../architecture/dotnetProjects";

/** Says whether a declaring file is visible from the file being read: its project is in the file's project closure (#898). */
export type SiteFilter = (siteFile: string) => boolean;

const isCs = (file: string) => file.toLowerCase().endsWith(".cs");

/**
 * What a C# file can see, from the shared project model (#898): the file's owner projects plus everything they reach
 * through `ProjectReference`s. A file no project owns, or a workspace with no .NET project, sees everything.
 * Built lazily on first use; one walk, and a `.csproj` event replaces it (never a walk per file).
 */
export class CSharpProjects {
  private readonly root: string;
  private graph: DotnetGraph | null = null;
  private owners: FileOwners | null = null;
  private readonly ownerMemo = new Map<string, readonly string[]>();
  private readonly scopeMemo = new Map<string, ReadonlySet<string> | null>();

  constructor(rootDir: string) {
    this.root = normalizePath(rootDir);
  }

  /** The model of the root as the registry holds it now; read once. */
  private ensure(): DotnetGraph {
    return this.graph ?? this.install(getDotnetGraph(this.root));
  }

  private install(graph: DotnetGraph): DotnetGraph {
    this.graph = graph;
    // The indexed list only feeds the unmatched-literal warnings the units report; owners never depend on it (the work cap is per file).
    this.owners = createFileOwners(graph, []);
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

  /** Whether `file` is a project file the model was read from. */
  knows(file: string): boolean {
    const graph = this.graph;
    return graph !== null && graph.projects.some((project) => `${this.root}/${project.file}`.toLowerCase() === file.toLowerCase());
  }

  /**
   * Reads the model again after a `.csproj` event and says which of `files` changed scope and which changed owners.
   * `changed` is false when the registry still holds the model this parser had (nothing to re-resolve).
   */
  reload(file: string, files: readonly string[]): { changed: boolean; scope: Set<string>; moved: Set<string> } {
    // A project file the model knows is re-stat'ed (no walk unless it changed); one it does not know needs the walk.
    const before = this.graph;
    const next = this.knows(file) ? getDotnetGraph(this.root) : rebuildDotnetGraph(this.root);
    if (before === next) return { changed: false, scope: new Set(), moved: new Set() };
    // Nothing was bound with an earlier model: only edges restored from a cache are in doubt, and the caller's flag covers them.
    if (before === null) {
      this.install(next);
      return { changed: true, scope: new Set(), moved: new Set() };
    }
    // shortcut: `files` is the list at call time; a file indexed while this runs keeps its old-model binding until its next change (narrow window), upgrade by re-queuing files indexed during a reload.
    const was = new Map(files.map((item) => [item, { owners: this.ownersOf(item).join(","), fingerprint: this.fingerprintOf(item) }]));
    this.install(next);
    const scope = new Set<string>();
    const moved = new Set<string>();
    for (const item of files) {
      const old = was.get(item);
      if (old?.owners !== this.ownersOf(item).join(",")) moved.add(item);
      if (old?.fingerprint !== this.fingerprintOf(item)) scope.add(item);
    }
    return { changed: true, scope, moved };
  }
}
