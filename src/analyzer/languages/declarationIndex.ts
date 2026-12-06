import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { mapWithConcurrency } from "../../shared/concurrency";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import type { FileReader } from "../FileReader";
import { SourceFileCollector } from "../SourceFileCollector";
import { createIgnoreMatcher, shouldSkipDirectory, type IgnoreMatcher } from "../SourceFileFilters";

const log = getLogger("DeclarationIndex");

/** Files read at once by the first scan. */
const SCAN_CONCURRENCY = 16;

export interface DeclarationSite {
  file: string;
  partial: boolean;
  attribute: boolean;
  /** The declared name as an edge shows it (`MyApp.Repo<T>`), identical on every part of a `partial` type. */
  display: string;
}

/** A fact every file sees (C#: a `global using`). `key` is a canonical string used to detect change. */
export interface WorkspaceFact {
  key: string;
  /** Alias name when the fact is `global using U = ...`: affectedBy adds it to `changed` when `identifiers` meet `changed` (ADR round 3, N1). */
  alias?: string;
  /** Simple identifiers of the alias target (`A`, `User` for `A.User`; `List`, `User` for `List<User>`). */
  identifiers: readonly string[];
}

export interface FileDeclarations<W extends WorkspaceFact> {
  /** sha256 of the content read through FileReader */
  hash: string;
  declares: ReadonlyArray<{ scope: string; key: string; partial: boolean; attribute: boolean; display: string }>;
  /** Namespaces the file opens */
  scopes: readonly string[];
  /** Identifiers written, plus `FooAttribute` per `[Foo]` (`[A.Foo]` adds `A`, `Foo`, `FooAttribute`) */
  names: readonly string[];
  workspaceWide: readonly W[];
}

/** Language side: pure, synchronous, called with a content string; interns through the callback. */
export interface DeclarationExtractor<W extends WorkspaceFact> {
  extract(content: string, intern: (text: string) => string): Omit<FileDeclarations<W>, "hash">;
}

export interface DeclarationIndexDeps<W extends WorkspaceFact> {
  root: string;
  extractor: DeclarationExtractor<W>;
  reader: Pick<FileReader, "readFile">;
  /** The parser's `ensureInitialized()`: awaited before the first scan (ADR D3). */
  prepare(): Promise<void>;
  /** `path.extname(name).toLowerCase() === ".cs"` for C#. */
  isSource(fileName: string): boolean;
}

/** What one entry replacement changed, until `affectedBy` reads it. */
interface PendingDiff {
  changed: Set<string>;
  all: boolean;
}

const byCodeUnit = (a: string, b: string): number => {
  if (a < b) return -1;
  return a > b ? 1 : 0;
};

/** `Repo`1` -> `Repo`. */
function simpleName(key: string): string {
  const arity = key.indexOf("`");
  return arity < 0 ? key : key.slice(0, arity);
}

/** `A.B.C` -> `A`, `A.B`, `A.B.C`. */
function prefixesOf(scope: string): string[] {
  const prefixes: string[] = [];
  let at = scope.indexOf(".");
  while (at >= 0) {
    prefixes.push(scope.slice(0, at));
    at = scope.indexOf(".", at + 1);
  }
  if (scope) prefixes.push(scope);
  return prefixes;
}

const siteKey = (scope: string, key: string): string => `${scope}\u0000${key}`;

/**
 * Language-neutral index of what a workspace declares: scope -> key -> declaring files, the scopes (namespaces,
 * packages) files open, and the identifiers each file writes, so that a change in one file names the files whose
 * name lookup it may change (#886, ADR-886). One lazy scan on first use; later changes go through `factsFor`.
 */
export class DeclarationIndex<W extends WorkspaceFact> {
  private readonly root: string;
  private readonly entries = new Map<string, FileDeclarations<W>>();
  private readonly sites = new Map<string, Map<string, DeclarationSite>>();
  private readonly prefixCount = new Map<string, number>();
  /** Identifier -> files writing it. */
  private readonly writers = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingDiff>();
  private readonly pool = new Map<string, string>();
  private readonly isIgnored: IgnoreMatcher;
  private readyPromise: Promise<void> | null = null;
  private untrusted = false;
  private wideCache: readonly W[] | null = null;
  private skipped = 0;
  private revisionCount = 0;

  constructor(private readonly deps: DeclarationIndexDeps<W>) {
    this.root = normalizePath(deps.root);
    this.isIgnored = createIgnoreMatcher(deps.root);
  }

  get skippedFiles(): number {
    return this.skipped;
  }

  /** Bumped on every entry replacement or removal; part of the unresolved-report cache key. */
  get revision(): number {
    return this.revisionCount;
  }

  /** Returns a pooled copy of `text`: a tree-sitter slice would keep the whole source alive. */
  intern(text: string): string {
    const pooled = this.pool.get(text);
    if (pooled !== undefined) return pooled;
    const copy = Buffer.from(text, "utf8").toString("utf8");
    this.pool.set(copy, copy);
    return copy;
  }

  /** The first scan, shared by every caller; a failed scan can be retried. */
  ready(): Promise<void> {
    this.readyPromise ??= this.scan().catch((error: unknown) => {
      this.readyPromise = null;
      throw error;
    });
    return this.readyPromise;
  }

  lookup(scope: string, key: string): readonly DeclarationSite[] {
    const found = this.sites.get(siteKey(scope, key));
    if (!found) return [];
    return [...found.values()].sort((a, b) => byCodeUnit(a.file, b.file));
  }

  /** A namespace is known when any file opens it or a child of it. */
  hasScope(scope: string): boolean {
    return (this.prefixCount.get(scope) ?? 0) > 0;
  }

  workspaceWide(): readonly W[] {
    this.wideCache ??= [...this.entries.entries()]
      .sort(([a], [b]) => byCodeUnit(a, b))
      .flatMap(([, entry]) => entry.workspaceWide);
    return this.wideCache;
  }

  /** The facts of `file` for `content`, refreshed when the content changed; null when the path is not accepted. */
  factsFor(file: string, content: string): FileDeclarations<W> | null {
    const normalized = normalizePath(file);
    if (!this.accepts(normalized)) return null;
    const hash = createHash("sha256").update(content).digest("hex");
    const known = this.entries.get(normalized);
    if (known?.hash === hash) return known;
    const next: FileDeclarations<W> = { hash, ...this.deps.extractor.extract(content, (text) => this.intern(text)) };
    this.replace(normalized, next, true);
    return next;
  }

  /**
   * Files whose name lookup may change because `file` was created, changed or deleted, beyond its importers.
   * Never includes `file`: the caller re-analyses it.
   */
  async affectedBy(file: string): Promise<string[]> {
    await this.ready();
    const normalized = normalizePath(file);
    if (!this.accepts(normalized)) return [];
    await this.refresh(normalized);
    const diff = this.pending.get(normalized);
    this.pending.delete(normalized);
    const everyone = this.untrusted || diff?.all === true;
    this.untrusted = false;
    const found = everyone ? new Set(this.entries.keys()) : this.writersOf(this.withAliases(diff?.changed ?? new Set()));
    found.delete(normalized);
    return [...found].sort(byCodeUnit);
  }

  private accepts(file: string): boolean {
    const relative = path.relative(this.root, file);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    if (!this.deps.isSource(path.basename(file))) return false;
    const directories = relative.split(path.sep).slice(0, -1);
    if (directories.some((segment) => shouldSkipDirectory(segment, true))) return false;
    return !this.isIgnored(relative, false);
  }

  private async scan(): Promise<void> {
    await this.deps.prepare();
    this.clear();
    const files = await new SourceFileCollector({ excludeNodeModules: true }).collectFiles(this.root, this.deps.isSource);
    let firstSkipped: string | undefined;
    await mapWithConcurrency(files, SCAN_CONCURRENCY, async (file) => {
      try {
        const content = await this.deps.reader.readFile(file);
        const facts: FileDeclarations<W> = {
          hash: createHash("sha256").update(content).digest("hex"),
          ...this.deps.extractor.extract(content, (text) => this.intern(text)),
        };
        this.replace(normalizePath(file), facts, false);
      } catch {
        this.skipped++;
        firstSkipped ??= file;
      }
    });
    if (this.skipped > 0) log.warn(`Declaration scan skipped ${this.skipped} file(s), first: ${firstSkipped}`);
    // The scan may have read the changed file's new content, so its old declarations are unknown (D7.7).
    this.untrusted = true;
  }

  private clear(): void {
    this.entries.clear();
    this.sites.clear();
    this.prefixCount.clear();
    this.writers.clear();
    this.pending.clear();
    this.wideCache = null;
    this.skipped = 0;
  }

  /** Re-reads `file`, or drops it when the exact-case name no longer exists (a plain stat is case-insensitive on macOS and Windows). */
  private async refresh(file: string): Promise<void> {
    const present = await fs.readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)), () => false);
    if (!present) {
      this.removeEntry(file);
      return;
    }
    try {
      this.factsFor(file, await this.deps.reader.readFile(file));
    } catch {
      this.removeEntry(file);
    }
  }

  private removeEntry(file: string): void {
    if (this.entries.has(file)) this.replace(file, null, true);
  }

  private replace(file: string, next: FileDeclarations<W> | null, record: boolean): void {
    const previous = this.entries.get(file);
    const diff = record ? this.pendingFor(file) : null;
    const prefixes = new Set([...prefixSet(previous?.scopes), ...prefixSet(next?.scopes)]);
    const before = new Map([...prefixes].map((prefix) => [prefix, this.hasScope(prefix)]));
    if (previous) this.unindex(file, previous);
    if (next) this.index(file, next);
    this.revisionCount++;
    this.wideCache = null;
    if (!diff) return;
    this.diffSites(previous, next, diff);
    for (const [prefix, had] of before) {
      if (had !== this.hasScope(prefix)) diff.changed.add(prefix.slice(prefix.lastIndexOf(".") + 1));
    }
    const wide = (entry: FileDeclarations<W> | null | undefined) => (entry?.workspaceWide ?? []).map((fact) => fact.key).sort(byCodeUnit).join("\u0000");
    if (wide(previous) !== wide(next)) diff.all = true;
  }

  private pendingFor(file: string): PendingDiff {
    let diff = this.pending.get(file);
    if (!diff) {
      diff = { changed: new Set(), all: false };
      this.pending.set(file, diff);
    }
    return diff;
  }

  /** The file's site is compared whole (presence, `partial`, `attribute`): any change adds the simple name. */
  private diffSites(previous: FileDeclarations<W> | undefined, next: FileDeclarations<W> | null, diff: PendingDiff): void {
    const shape = (entry: FileDeclarations<W> | null | undefined) =>
      new Map((entry?.declares ?? []).map((d) => [siteKey(d.scope, d.key), `${d.partial}/${d.attribute}/${d.display}`]));
    const was = shape(previous);
    const now = shape(next);
    for (const key of new Set([...was.keys(), ...now.keys()])) {
      if (was.get(key) !== now.get(key)) diff.changed.add(simpleName(key.slice(key.indexOf("\u0000") + 1)));
    }
  }

  private index(file: string, entry: FileDeclarations<W>): void {
    this.entries.set(file, entry);
    for (const d of entry.declares) {
      const key = siteKey(d.scope, d.key);
      let bySite = this.sites.get(key);
      if (!bySite) {
        bySite = new Map();
        this.sites.set(key, bySite);
      }
      bySite.set(file, { file, partial: d.partial, attribute: d.attribute, display: d.display });
    }
    for (const prefix of prefixSet(entry.scopes)) this.prefixCount.set(prefix, (this.prefixCount.get(prefix) ?? 0) + 1);
    for (const name of entry.names) {
      let files = this.writers.get(name);
      if (!files) {
        files = new Set();
        this.writers.set(name, files);
      }
      files.add(file);
    }
  }

  private unindex(file: string, entry: FileDeclarations<W>): void {
    this.entries.delete(file);
    for (const d of entry.declares) this.sites.get(siteKey(d.scope, d.key))?.delete(file);
    for (const prefix of prefixSet(entry.scopes)) this.prefixCount.set(prefix, (this.prefixCount.get(prefix) ?? 1) - 1);
    for (const name of entry.names) this.writers.get(name)?.delete(file);
  }

  /** A changed name also reaches the global aliases that name it (`global using U = A.User;`): files write `U`, not `User`. */
  private withAliases(changed: Set<string>): Set<string> {
    const expanded = new Set(changed);
    for (const fact of this.workspaceWide()) {
      if (fact.alias && fact.identifiers.some((identifier) => changed.has(identifier))) expanded.add(fact.alias);
    }
    return expanded;
  }

  private writersOf(names: Iterable<string>): Set<string> {
    const found = new Set<string>();
    for (const name of names) {
      for (const file of this.writers.get(name) ?? []) found.add(file);
    }
    return found;
  }
}

function prefixSet(scopes: readonly string[] | undefined): Set<string> {
  return new Set((scopes ?? []).flatMap(prefixesOf));
}
