import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { mapWithConcurrency } from "../../shared/concurrency";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import { SpiderError } from "../types";
import type { FileReader } from "../FileReader";
import { SourceFileCollector } from "../SourceFileCollector";
import { MISSING_FILE, skipReason, visibleText } from "../utils/skippedFiles";
import { createIgnoreMatcher, shouldSkipDirectory, type IgnoreMatcher } from "../SourceFileFilters";

const log = getLogger("DeclarationIndex");

/** Layout of the persisted payload (#886 A1). Bump when `FileDeclarations` or its serialization changes. */
export const DECLARATIONS_SCHEMA = 2;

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
  /** mtime (ms) and size seen before the read: a restored entry matching both is reused without reading (same rule as ReverseIndex.isFileStale). */
  mtime?: number;
  size?: number;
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
  /** Declared key -> number of sites, in every scope: a name no file declares is external and needs no second lookup (#898). */
  private readonly keyCount = new Map<string, number>();
  /** Declared key -> scope -> sites: the scopes a lookup of the key can hit, counted on every site (sec127 C4). */
  private readonly keyScopes = new Map<string, Map<string, number>>();
  /** Last segment of an opened scope -> its parent scope -> files opening it: `hasScope(parent.name)` without building the name. */
  private readonly childScopes = new Map<string, Map<string, number>>();
  /** Sorted sites per site key, dropped when a site of that key changes: `lookup` is asked once per use. */
  private readonly sorted = new Map<string, readonly DeclarationSite[]>();
  /** Identifier -> files writing it. */
  private readonly writers = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingDiff>();
  private readonly pool = new Map<string, string>();
  private readonly isIgnored: IgnoreMatcher;
  private readyPromise: Promise<void> | null = null;
  private untrusted = false;
  /** Entries came from `restore()`: a change against them is a real diff, not an unknown baseline (A1). */
  private restoredBaseline = false;
  /** Entries differ from what was restored or nothing was restored: `serialize()` has something to write. */
  private dirty = false;
  private scanned = false;
  private wideCache: readonly W[] | null = null;
  private skipped = 0;
  /** Files the last reads could not index, with the skip reason (#960): a `.csproj` notes the ones it compiles. */
  private readonly skippedReasons = new Map<string, string>();
  private revisionCount = 0;
  private membershipCount = 0;

  constructor(private readonly deps: DeclarationIndexDeps<W>) {
    this.root = normalizePath(deps.root);
    this.isIgnored = createIgnoreMatcher(deps.root);
  }

  get skippedFiles(): number {
    return this.skipped;
  }

  /** Normalized file to skip reason of every source the index could not read or extract (#960). */
  skippedSources(): ReadonlyMap<string, string> {
    return this.skippedReasons;
  }

  /** A change of the skipped set moves `membershipRevision`: the compiled-files table notes skipped files (#960). */
  private markSkipped(file: string, reason: string | null): void {
    if (reason === null || reason === MISSING_FILE) {
      if (this.skippedReasons.delete(file)) this.membershipCount++;
      return;
    }
    if (this.skippedReasons.get(file) === reason) return;
    this.skippedReasons.set(file, reason);
    this.membershipCount++;
  }

  /** Bumped on every entry replacement or removal; part of the unresolved-report cache key. */
  /** Moves only when a file joins or leaves the index (#958): the compiled-files table keys on it, not on `revision`. */
  get membershipRevision(): number {
    return this.membershipCount;
  }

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

  /**
   * The entries as a JSON payload for `.graph-it/cache/` (paths relative to the root), or null when the first scan has
   * not run or nothing changed since `restore()` (`always` gives it then too).
   */
  serialize(always = false): string | null {
    if (!this.scanned || !(this.dirty || always)) return null;
    const entries = [...this.entries.entries()]
      .sort(([a], [b]) => byCodeUnit(a, b))
      .map(([file, entry]) => [this.relativeEntryPath(file), entry]);
    return JSON.stringify({ schema: DECLARATIONS_SCHEMA, entries });
  }

  /**
   * Loads a payload written by `serialize()` as the trusted baseline of the first scan, which then re-extracts only the
   * files whose hash changed (A1). False, with the index untouched, only when the payload is corrupt or of another
   * schema; once the scan ran the live index is fresher and the payload is ignored without complaint.
   */
  restore(data: string): boolean {
    if (this.readyPromise !== null) return true;
    let loaded: Array<[string, FileDeclarations<W>]>;
    try {
      loaded = this.parsePayload(data);
    } catch {
      return false;
    }
    this.clear();
    for (const [file, entry] of loaded) this.index(file, entry);
    this.revisionCount++;
    this.restoredBaseline = true;
    this.dirty = false;
    return true;
  }

  /** The strings of a parsed entry through the pool, as a scan does: JSON.parse would keep one copy per occurrence. */
  private interned(entry: FileDeclarations<W>): FileDeclarations<W> {
    const pool = (text: string) => this.intern(text);
    return {
      hash: entry.hash,
      ...(entry.mtime === undefined ? {} : { mtime: entry.mtime }),
      ...(entry.size === undefined ? {} : { size: entry.size }),
      declares: entry.declares.map((d) => ({ ...d, scope: pool(d.scope), key: pool(d.key), display: pool(d.display) })),
      scopes: entry.scopes.map(pool),
      names: entry.names.map(pool),
      workspaceWide: entry.workspaceWide.map((fact) => ({
        ...fact, key: pool(fact.key), identifiers: fact.identifiers.map(pool), ...(fact.alias === undefined ? {} : { alias: pool(fact.alias) }),
      })),
    };
  }

  /** Entry keys are normalized and inside the root: slicing the root off equals path.relative without its cost. */
  private relativeEntryPath(file: string): string {
    const prefix = `${this.root}/`;
    return file.startsWith(prefix) ? file.slice(prefix.length) : normalizePath(path.relative(this.root, file));
  }

  /** Root + relative path of a persisted entry; throws when it leaves the root. A plain `a/b.cs` skips the path helpers (3000 calls on a warm run). */
  private resolveEntryPath(relative: string): string {
    if (!this.root.endsWith("/") && /^(?:[\w.-]+\/)*[\w.-]+$/.test(relative) && !relative.split("/").some((segment) => segment === "." || segment === "..")) {
      return `${this.root}/${relative}`;
    }
    const file = normalizePath(path.join(this.root, relative));
    const outside = path.relative(this.root, file);
    if (outside === ".." || outside.startsWith(`..${path.sep}`) || path.isAbsolute(outside)) throw new Error("entry outside the root");
    return file;
  }

  private parsePayload(data: string): Array<[string, FileDeclarations<W>]> {
    const payload = JSON.parse(data) as { schema?: unknown; entries?: unknown };
    if (payload?.schema !== DECLARATIONS_SCHEMA || !Array.isArray(payload.entries)) throw new Error("schema mismatch");
    return payload.entries.map((item: unknown) => {
      const [relative, entry] = item as [unknown, FileDeclarations<W>];
      if (typeof relative !== "string" || !isFileDeclarations(entry)) throw new Error("malformed entry");
      return [this.resolveEntryPath(relative), this.interned(entry)];
    });
  }

  lookup(scope: string, key: string): readonly DeclarationSite[] {
    const id = siteKey(scope, key);
    const known = this.sorted.get(id);
    if (known) return known;
    const found = this.sites.get(id);
    if (!found) return [];
    const sites = [...found.values()].sort((a, b) => byCodeUnit(a.file, b.file));
    this.sorted.set(id, sites);
    return sites;
  }

  /** The scopes declaring `key`, each with its site count; undefined when none does. */
  scopesOf(key: string): ReadonlyMap<string, number> | undefined {
    return this.keyScopes.get(key);
  }

  /** True when some file declares `key` in `scope`: `lookup` without building the site key. */
  declaresIn(scope: string, key: string): boolean {
    return this.keyScopes.get(key)?.has(scope) === true;
  }

  /** `hasScope(parent + "." + name)` (`name` alone for the global parent) without building the name. */
  hasChildScope(parent: string, name: string): boolean {
    return this.childScopes.get(name)?.has(parent) === true;
  }

  /** True when some indexed file declares `key` (`Repo`1`) in any scope. */
  declaresKey(key: string): boolean {
    return (this.keyCount.get(key) ?? 0) > 0;
  }

  /** Every indexed file, sorted. */
  indexedFiles(): string[] {
    return [...this.entries.keys()].sort(byCodeUnit);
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
    if (this.accepts(normalized)) await this.refresh(normalized);
    // A file an ignore rule leaves out now: the scan removed it and noted who used it.
    else if (!this.pending.has(normalized)) return [];
    const diff = this.pending.get(normalized);
    this.pending.delete(normalized);
    const everyone = this.untrusted || diff?.all === true;
    this.untrusted = false;
    const found = everyone ? new Set(this.entries.keys()) : this.writersOf(this.withAliases(diff?.changed ?? new Set()));
    found.delete(normalized);
    return [...found].sort(byCodeUnit);
  }

  /**
   * Files whose name lookup may change because the project model changed (#898): those whose scope changed, plus the
   * writers of the names declared in files whose owners changed (their declarations moved in or out of other scopes).
   * `everyone` (an unknown baseline) reads and clears the untrusted flag too.
   */
  async affectedByModel(change: { scope: ReadonlySet<string>; moved: ReadonlySet<string>; everyone: boolean }): Promise<string[]> {
    await this.ready();
    const everyone = this.untrusted || change.everyone;
    this.untrusted = false;
    if (everyone) return this.indexedFiles();
    const names = new Set<string>();
    for (const file of change.moved) {
      for (const d of this.entries.get(file)?.declares ?? []) names.add(simpleName(d.key));
    }
    const found = this.writersOf(this.withAliases(names));
    for (const file of change.scope) if (this.entries.has(file)) found.add(file);
    return [...found].sort(byCodeUnit);
  }

  /** The edges of every file were just bound against this index: nothing is left to distrust (a full build, #898). */
  markBound(): void {
    this.untrusted = false;
  }

  /** In the workspace and not ignored, whatever its extension. */
  inWorkspace(file: string): boolean {
    const relative = path.relative(this.root, file);
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    const directories = relative.split(path.sep).slice(0, -1);
    if (directories.some((segment) => shouldSkipDirectory(segment, true))) return false;
    return !this.isIgnored(relative, false);
  }

  /** Bumped by the owner when something other than an entry changed what a name binds to. */
  bumpRevision(): void {
    this.revisionCount++;
  }

  private accepts(file: string): boolean {
    return this.deps.isSource(path.basename(file)) && this.inWorkspace(file);
  }

  private async scan(): Promise<void> {
    const baseline = this.restoredBaseline;
    // A restored baseline may need no extraction at all: the grammar is then never loaded (A1).
    let prepared: Promise<void> | null = baseline ? null : this.deps.prepare();
    await prepared;
    if (!baseline) this.clear();
    const files = await new SourceFileCollector({ excludeNodeModules: true }).collectFiles(this.root, this.deps.isSource);
    const collected = new Set(files.map((file) => normalizePath(file)));
    let firstSkipped: string | undefined;
    const skip = (file: string, reason: string) => {
      this.skipped++;
      firstSkipped ??= file;
      this.markSkipped(normalizePath(file), reason);
    };
    await mapWithConcurrency(files, SCAN_CONCURRENCY, async (file) => {
      const normalized = normalizePath(file);
      // Taken before the read: an edit in between leaves a stale stamp, so the next run reads again.
      const stamp = await fs.stat(file).then((stats) => ({ mtime: stats.mtimeMs, size: stats.size }), () => null);
      const known = this.entries.get(normalized);
      // shortcut: mtime and size only, an edit keeping both is missed until the hash guard reads it; hash every file if that bites.
      if (baseline && stamp !== null && known?.mtime === stamp.mtime && known.size === stamp.size) return;
      let content: string;
      try {
        content = await this.deps.reader.readFile(file);
      } catch (error) {
        skip(file, skipReason(error, file));
        return;
      }
      const hash = createHash("sha256").update(content).digest("hex");
      if (known?.hash === hash) {
        // Touched but unchanged: refresh the stamp so the next run skips the read.
        if (stamp && (known.mtime !== stamp.mtime || known.size !== stamp.size)) {
          Object.assign(known, stamp);
          this.dirty = true;
        }
        return;
      }
      prepared ??= this.deps.prepare();
      await prepared;
      try {
        this.replace(normalized, { hash, ...stamp, ...this.deps.extractor.extract(content, (text) => this.intern(text)) }, baseline);
        this.markSkipped(normalized, null);
      } catch (error) {
        skip(file, error instanceof SpiderError ? skipReason(error, file) : "parse error");
      }
    });
    if (baseline) {
      // Restored entries whose file is gone: a recorded removal, so `affectedBy` names the files that used them.
      for (const file of this.entries.keys()) {
        if (!collected.has(file)) this.replace(file, null, true);
      }
    }
    if (this.skipped > 0) log.warn(`Declaration scan skipped ${this.skipped} file(s), first: ${visibleText(path.relative(this.root, firstSkipped ?? ""))}`);
    this.scanned = true;
    // Without a restored baseline the scan may have read the changed file's new content, so its old declarations are unknown (D7.7).
    this.untrusted = !baseline;
  }

  private clear(): void {
    this.membershipCount++;
    this.entries.clear();
    this.sites.clear();
    this.prefixCount.clear();
    this.keyCount.clear();
    this.keyScopes.clear();
    this.childScopes.clear();
    this.sorted.clear();
    this.writers.clear();
    this.pending.clear();
    this.wideCache = null;
    this.skipped = 0;
    if (this.skippedReasons.size > 0) this.membershipCount++;
    this.skippedReasons.clear();
    this.restoredBaseline = false;
  }

  /** Re-reads `file`, or drops it when the exact-case name no longer exists (a plain stat is case-insensitive on macOS and Windows). */
  private async refresh(file: string): Promise<void> {
    const present = await fs.readdir(path.dirname(file)).then((names) => names.includes(path.basename(file)), () => false);
    if (!present) {
      this.removeEntry(file);
      this.markSkipped(file, null);
      return;
    }
    try {
      const content = await this.deps.reader.readFile(file);
      // The grammar loads on demand: a restored index may not have needed it yet.
      if (this.entries.get(file)?.hash !== createHash("sha256").update(content).digest("hex")) await this.deps.prepare();
      this.factsFor(file, content);
      this.markSkipped(file, null);
    } catch (error) {
      this.removeEntry(file);
      this.markSkipped(file, skipReason(error, file));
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
    if ((previous === undefined) !== (next === null)) this.membershipCount++;
    this.revisionCount++;
    this.dirty = true;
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
      if (!bySite.has(file)) {
        this.keyCount.set(d.key, (this.keyCount.get(d.key) ?? 0) + 1);
        bump(this.keyScopes, d.key, d.scope, 1);
      }
      bySite.set(file, { file, partial: d.partial, attribute: d.attribute, display: d.display });
      this.sorted.delete(key);
    }
    for (const prefix of prefixSet(entry.scopes)) {
      this.prefixCount.set(prefix, (this.prefixCount.get(prefix) ?? 0) + 1);
      bumpChild(this.childScopes, prefix, 1);
    }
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
    for (const d of entry.declares) {
      const key = siteKey(d.scope, d.key);
      if (this.sites.get(key)?.delete(file)) {
        this.keyCount.set(d.key, (this.keyCount.get(d.key) ?? 1) - 1);
        bump(this.keyScopes, d.key, d.scope, -1);
        this.sorted.delete(key);
      }
    }
    for (const prefix of prefixSet(entry.scopes)) {
      this.prefixCount.set(prefix, (this.prefixCount.get(prefix) ?? 1) - 1);
      bumpChild(this.childScopes, prefix, -1);
    }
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

/** Adds `by` to `outer[a][b]`; a count back at 0 leaves the inner map, so `has` and `size` stay exact. */
function bump(outer: Map<string, Map<string, number>>, a: string, b: string, by: number): void {
  let inner = outer.get(a);
  if (!inner) {
    inner = new Map();
    outer.set(a, inner);
  }
  const next = (inner.get(b) ?? 0) + by;
  if (next > 0) inner.set(b, next);
  else inner.delete(b);
}

/** `A.B.C` counts under name `C`, parent `A.B`; `A` under name `A`, parent ``. */
function bumpChild(childScopes: Map<string, Map<string, number>>, prefix: string, by: number): void {
  const dot = prefix.lastIndexOf(".");
  bump(childScopes, prefix.slice(dot + 1), dot < 0 ? "" : prefix.slice(0, dot), by);
}

function prefixSet(scopes: readonly string[] | undefined): Set<string> {
  return new Set((scopes ?? []).flatMap(prefixesOf));
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

function isFileDeclarations(value: unknown): value is FileDeclarations<WorkspaceFact> {
  const entry = value as Partial<FileDeclarations<WorkspaceFact>> | null;
  return typeof entry === "object" && entry !== null && typeof entry.hash === "string"
    && (entry.mtime === undefined || typeof entry.mtime === "number") && (entry.size === undefined || typeof entry.size === "number")
    && isStringArray(entry.scopes) && isStringArray(entry.names)
    && Array.isArray(entry.declares) && entry.declares.every((d) => typeof d?.scope === "string" && typeof d.key === "string" && typeof d.display === "string" && typeof d.partial === "boolean" && typeof d.attribute === "boolean")
    && Array.isArray(entry.workspaceWide) && entry.workspaceWide.every((w) => typeof w?.key === "string" && isStringArray(w.identifiers));
}
