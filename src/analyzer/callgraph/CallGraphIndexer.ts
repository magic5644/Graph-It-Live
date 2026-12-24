/**
 * CallGraphIndexer — sql.js (SQLite WASM) in-memory database manager.
 *
 * Responsibilities:
 * - Initialize the in-memory SQLite database with the schema from db-schema.sql
 * - Upsert nodes and edges for a given source file (atomic transaction)
 * - Invalidate (delete + re-index) all data for a given file path
 * - Resolve cross-file stubs, then recompute is_cyclic flags on the whole graph
 *
 * NO vscode imports — this module is VS Code-agnostic.
 *
 * SPEC: specs/001-live-call-graph/data-model.md
 * SCHEMA: specs/001-live-call-graph/contracts/db-schema.sql
 */

import { readGlobalUsingsPrefix } from "./csharpGlobalPrefix";
import type { RelationType, SupportedLang, SymbolType } from "@/shared/callgraph-types";
import { isFramework } from "@/shared/constants";
import type { Framework } from "@/shared/graph-types";
import { detectCycleEdges } from "@/shared/cycleUtils";
import fs from "node:fs/promises";
import path from "node:path";
import { MAX_CALLGRAPH_BYTES, readCacheFile, refusalMessage, refusalOf } from "../cache/cacheRead";
import { getLogger } from "../../shared/logger";
import { SpiderError, SpiderErrorCode } from "../types";
import type { Database, SqlJsStatic, SqlValue } from "sql.js";
import { resolveCsharpAttributeIdentitiesInDb, type ResolveStats } from "./csharpAttributeResolve";
import { markAllDirty, markFileDirty, markNamesDirty, readResolveState } from "./csharpResolveState";
import { type INDEX_ERROR_REASONS, knownIndexErrorReason } from "./CallGraphSymbolLookup";
import type { ClassMemberRow, DecoratorApplicationRow, FileDecorators } from "./decoratorTypes";
import { nearestCandidatePicker } from "./nearestCandidate";
import { type FileDeclaration, ownedMethod, parseQualifiedTarget, QUALIFIED_PREFIX, qualifiedCandidates, type QualifiedMember, type QualifiedType } from "./qualifiedCalls";

const log = getLogger("CallGraphIndexer");

// ---------------------------------------------------------------------------
// Input types (used by GraphExtractor / callers)
// ---------------------------------------------------------------------------

export interface CallGraphNode {
  framework?: Framework;
  /** False for a non-JS/TS file or an explicit competing JSX runtime. */
  reactEligible?: boolean;
  /** Stable ID: normalizedFilePath:symbolName:startLine */
  id: string;
  name: string;
  type: SymbolType;
  lang: SupportedLang;
  /** Normalized absolute path */
  path: string;
  /** Workspace-relative folder (for compound nodes) */
  folder: string;
  startLine: number;
  endLine: number;
  startCol: number;
  isExported: boolean;
  /**
   * Rust: comma-separated type and trait an impl method belongs to (`impl Tr for Foo { fn f() }` -> `Foo,Tr`).
   * C#: dotted namespaces and types enclosing the declaration (`namespace A { class B { void F() {} } }` -> `A.B` for `F`). Absent elsewhere.
   */
  owner?: string;
  /** TS/JS and Python: the return annotation as written (`Calculator`, `this`), so a change re-links the callers that chain on it (#623). */
  returns?: string;
}

export interface CallGraphEdge {
  /** JSX element in a proven React context, unlike a generic REFERENCES edge. */
  reactComponent?: boolean;
  sourceId: string;
  targetId: string;
  typeRelation: RelationType;
  sourceLine: number;
}

/** Immutable-shaped row returned by the read-only graph snapshot accessor. */
export interface IndexedCallGraphFile {
  path: string;
  lang: SupportedLang;
  lastModified: number;
  indexedAt: number;
}

/** Why a file is not indexed: a fixed vocabulary, never an error message (it may hold paths or source text). */
export type IndexErrorReason = (typeof INDEX_ERROR_REASONS)[number];

/**
 * Why an extraction failed: a bound of bounded work per file (source size, nesting, captures) is `limit exceeded`,
 * a file system error (`ENOENT`, `EACCES`, …) a read failure, anything else the extractor's.
 */
export function extractionFailure(error: unknown): IndexErrorReason {
  if (error instanceof SpiderError && error.code === SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED) return "limit exceeded";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^E[A-Z]+$/.test(code) ? "read failed" : "extraction failed";
}

/**
 * Every language records why a file is not indexed: a silent skip would leave a file missing with no word said.
 * shortcut: always true, kept because CallGraphViewService calls it and that service is under the touched-file
 * coverage floor; inline it when that service gets its tests.
 */
export function recordsIndexFailures(_lang: SupportedLang): boolean {
  return true;
}

/** Complete read-only view of the call graph index. */
export interface CallGraphIndexSnapshot {
  files: readonly IndexedCallGraphFile[];
  nodes: readonly (CallGraphNode & { indexedAt: number })[];
  edges: readonly (CallGraphEdge & { isCyclic: boolean; indexedAt: number })[];
}

// ---------------------------------------------------------------------------
// SQLite schema (inlined — matches contracts/db-schema.sql)
// ---------------------------------------------------------------------------

/**
 * The node's framework: a stored `vue` (SFC component node), else React, whose JSX target evidence is derived at read
 * time so removing an importer removes its badge too.
 */
export const REACT_FRAMEWORK_SQL = `CASE WHEN framework = 'vue' THEN 'vue' WHEN framework = 'react' OR
  (react_eligible = 1 AND EXISTS (SELECT 1 FROM edges AS react_edges
    WHERE react_edges.target_id = nodes.id AND react_edges.react_component = 1))
  THEN 'react' ELSE NULL END`;

const SCHEMA_SQL = `
PRAGMA journal_mode = MEMORY;
PRAGMA synchronous = OFF;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS file_index (
    path          TEXT     NOT NULL,
    lang          TEXT     NOT NULL,
    last_modified INTEGER  NOT NULL,
    indexed_at    INTEGER  NOT NULL,
    parse_error   TEXT,               -- TS/JS and C#: why decorators are incomplete (incompleteFiles)
    index_error   TEXT,               -- marker row: why the file is not indexed (notIndexedFiles)
    csharp_directives TEXT,           -- C#: using directives per namespace level (JSON blocks); NULL for other languages and C# files with no attribute
    csharp_global     TEXT,           -- C#: global using facts and the notRead marker (JSON); NULL when the file has neither
    PRIMARY KEY (path)
);

CREATE TABLE IF NOT EXISTS nodes (
    id          TEXT     NOT NULL,
    name        TEXT     NOT NULL,
    type        TEXT     NOT NULL
                         CHECK (type IN ('function','class','method','interface','type','variable')),
    lang        TEXT     NOT NULL,
    path        TEXT     NOT NULL,
    folder      TEXT     NOT NULL,
    start_line  INTEGER  NOT NULL,
    end_line    INTEGER  NOT NULL,
    start_col   INTEGER  NOT NULL,
    is_exported INTEGER  NOT NULL DEFAULT 0,
    owner       TEXT     NOT NULL DEFAULT '',
    returns     TEXT     NOT NULL DEFAULT '',
    framework   TEXT     CHECK (framework IS NULL OR framework IN ('react', 'vue')),
    react_eligible INTEGER NOT NULL DEFAULT 1,
    indexed_at  INTEGER  NOT NULL,
    PRIMARY KEY (id),
    FOREIGN KEY (path) REFERENCES file_index(path) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_nodes_path   ON nodes(path);
CREATE INDEX IF NOT EXISTS idx_nodes_folder ON nodes(folder);
CREATE INDEX IF NOT EXISTS idx_nodes_type   ON nodes(type);
-- Partial: the candidate classes of a C# attribute name (sql.js runs no ANALYZE, the query names it with INDEXED BY).
CREATE INDEX IF NOT EXISTS idx_nodes_csharp_class ON nodes(name) WHERE lang = 'csharp' AND type = 'class';

CREATE TABLE IF NOT EXISTS edges (
    source_id     TEXT     NOT NULL,
    target_id     TEXT     NOT NULL,
    type_relation TEXT     NOT NULL
                           CHECK (type_relation IN ('CALLS','INHERITS','IMPLEMENTS','USES','REFERENCES')),
    is_cyclic     INTEGER  NOT NULL DEFAULT 0,
    react_component INTEGER NOT NULL DEFAULT 0,
    source_line   INTEGER  NOT NULL,
    indexed_at    INTEGER  NOT NULL,
    PRIMARY KEY (source_id, target_id, type_relation)
    -- FK constraints removed intentionally: @@external: stubs are stored here temporarily
    -- and resolved to real node IDs by resolveExternalEdges() after workspace indexing.
    -- Cascade cleanup is handled manually in indexFile() instead.
);

CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
CREATE INDEX IF NOT EXISTS idx_edges_cyclic ON edges(is_cyclic) WHERE is_cyclic = 1;

-- FTS5 virtual table for fast symbol name search (requires FTS5 WASM build).
-- Applied separately via tryApplyFts5Schema() — skipped gracefully if FTS5 unavailable.
-- SCHEMA_FTS5_SQL constant defined below.

CREATE TABLE IF NOT EXISTS decorator_applications (
    path              TEXT    NOT NULL,
    ordinal           INTEGER NOT NULL,
    target            TEXT    NOT NULL
                      CHECK (target IN ('class','method','property','accessor','parameter','other',
                                        'field','event','return','assembly','module')),
    declaration       TEXT,
    class_name        TEXT,
    is_static         INTEGER NOT NULL DEFAULT 0,
    visibility        TEXT,
    spelled           TEXT    NOT NULL,
    is_call           INTEGER NOT NULL,
    identity_kind     TEXT    NOT NULL CHECK (identity_kind IN ('local','imported','global','unresolved')),
    identity_name     TEXT,
    identity_module   TEXT,
    module_is_package INTEGER NOT NULL DEFAULT 0,
    imported_from     TEXT,
    specifier         TEXT,
    via               TEXT,
    identity_reason   TEXT,
    resolved_type     TEXT,              -- C#: full type name when proved
    lookup_block      INTEGER,           -- C#: index into file_index.csharp_directives blocks
    lookup_container  TEXT,              -- C#: namespaces and types enclosing the attribute site
    arguments         TEXT    NOT NULL DEFAULT '[]',
    argument_count    INTEGER,           -- real count when the arguments list was cut
    capped            INTEGER NOT NULL DEFAULT 0,
    decorator_line    INTEGER NOT NULL,
    decorator_col     INTEGER NOT NULL,
    declaration_line  INTEGER,
    declaration_col   INTEGER,
    PRIMARY KEY (path, ordinal),
    FOREIGN KEY (path) REFERENCES file_index(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS class_members (
    path        TEXT    NOT NULL,
    ordinal     INTEGER NOT NULL,
    kind        TEXT    NOT NULL CHECK (kind IN ('class','method')),
    name        TEXT    NOT NULL,
    class_name  TEXT,
    visibility  TEXT,
    line        INTEGER NOT NULL,
    col         INTEGER NOT NULL,
    class_line  INTEGER,
    class_col   INTEGER,
    container   TEXT,                        -- C# class: csharpContainer; NULL for TS rows and methods
    arity       INTEGER,                     -- C# class: type parameter count
    partial_key TEXT,                        -- C# partial class or method; NULL otherwise
    using_ns    TEXT,                        -- C# class: deepest enclosing namespace whose body holds a using; NULL otherwise
    is_override INTEGER NOT NULL DEFAULT 0,  -- C# method with the override modifier
    PRIMARY KEY (path, ordinal),
    FOREIGN KEY (path) REFERENCES file_index(path) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_class_members_csclass ON class_members(path) WHERE kind = 'class' AND container IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_class_members_partial ON class_members(partial_key) WHERE partial_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS class_bases (
    path TEXT NOT NULL, class_ordinal INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    qualifier TEXT, name TEXT NOT NULL, arity INTEGER NOT NULL,
    PRIMARY KEY (path, class_ordinal, ordinal),
    FOREIGN KEY (path) REFERENCES file_index(path) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS metadata (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
`;

/**
 * Bump when the schema or the extracted nodes change (e.g. a .scm query edit):
 * a mismatch forces a full rebuild on load, since mtime-fresh files are skipped.
 * v5: named import calls retain their module and binding (#398).
 * v6: namespace member calls (`ns.fn()`) retain their module (#498).
 * v7: the local name of a default export is not a named export (#508).
 * v8: Python calls retain their import binding; unimported bare names link nowhere (#497).
 * v9: qualified Go/Rust/Java/C# calls retain their package, module or type (#507).
 * v10: Rust impl methods retain their type (`nodes.owner`); aliased `use` and typed receivers link (#522).
 * v11: C# declarations retain their enclosing namespaces and types (`nodes.owner`); a `using` alias links in its namespace only (#537).
 * v12: .tsx/.jsx parse with the tsx grammar; JSX components are USES edges (#574).
 * v13: JSX components, attribute values and functions passed as arguments are REFERENCES edges (every language); default imports and memo/forwardRef/lazy resolve (#575).
 * v14: persist local React identity, competing-runtime exclusion and JSX-specific target evidence (#577).
 * v15: a call reaches the same-file method of its receiver's type, never the first same-named one (#505).
 * v16: a call on a receiver of proven type reaches that type's method across files; Go methods retain their receiver
 *      type (`nodes.owner`); TS abstract classes are class nodes (#499).
 * v17: a method called on a returned value reaches the method of the annotated return type; TS/JS and Python
 *      declarations retain their return annotation (`nodes.returns`) (#623).
 * v18: Vue/Svelte nodes and edges carry the lines/columns of the SFC, not of its concatenated script blocks; the
 *      grammar follows the `<script lang>` (#644).
 * v19: a Vue SFC has a component node at its `<template>`, with template REFERENCES/CALLS edges; compiler macros
 *      are no call targets; `defineAsyncComponent(() => import('./literal'))` resolves like `lazy()` (#645).
 * v20: the Vue SFC component node carries `framework = 'vue'`; an HTML `<template src>` inside the workspace is read (#646).
 * v21: in a TS/JS ES module an unimported bare name (`new Error()`, `extends Error`, `: Promise<T>`) links nowhere
 *      but to a same-file declaration; a bare name never resolves to a Vue SFC component node.
 * v22: TS/JS decorator applications and parse/index errors are stored per file (#414).
 * v23: TS/JS class and method declarations are stored per file for the decorator check (#868).
 * v24: C# attribute applications are stored per file with their using directives; identities are resolved after each pass (#924).
 * v25: C# class and method declarations and class base lists are stored per file for the attribute check (#925).
 */
const CURRENT_SCHEMA_VERSION = 25;

/**
 * Optional FTS5 schema for fast symbol name search.
 * Applied after the main schema via tryApplyFts5Schema().
 * Silently skipped when the sql.js WASM build does not include FTS5.
 */
const SCHEMA_FTS5_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
    name,
    content='nodes',
    content_rowid='rowid'
);
CREATE TRIGGER IF NOT EXISTS nodes_fts_ai AFTER INSERT ON nodes BEGIN
    INSERT INTO nodes_fts(rowid, name) VALUES (new.rowid, new.name);
END;
CREATE TRIGGER IF NOT EXISTS nodes_fts_ad AFTER DELETE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
END;
CREATE TRIGGER IF NOT EXISTS nodes_fts_au AFTER UPDATE ON nodes BEGIN
    INSERT INTO nodes_fts(nodes_fts, rowid, name) VALUES ('delete', old.rowid, old.name);
    INSERT INTO nodes_fts(rowid, name) VALUES (new.rowid, new.name);
END;
`;

// ---------------------------------------------------------------------------
// CallGraphIndexer
// ---------------------------------------------------------------------------

/**
 * Singleton-per-instance in-memory SQLite graph store.
 * Designed to be created once during extension activation and reused.
 */
export class CallGraphIndexer {
  private db: Database | null = null;
  private SQL: SqlJsStatic | null = null;
  private initPromise: Promise<void> | null = null;
  private readonly wasmPath: string;
  /** True when an explicit batch transaction is active (beginBatch/commitBatch). */
  private inBatch = false;

  constructor(wasmPath: string) {
    this.wasmPath = wasmPath;
  }

  // ---------------------------------------------------------------------------
  // Initialization
  // ---------------------------------------------------------------------------

  /**
   * Initialize the sql.js database with the WASM binary and apply the schema.
   * Safe to call multiple times — subsequent calls wait for the first.
   */
  async init(): Promise<void> {
    if (this.db !== null) return;
    if (this.initPromise !== null) return this.initPromise;

    this.initPromise = (async () => {
      const wasmBinary = await fs.readFile(this.wasmPath);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const initSqlJs = require("sql.js") as (config: { wasmBinary: Uint8Array }) => Promise<SqlJsStatic>;
      this.SQL = await initSqlJs({ wasmBinary });
      this.db = new this.SQL.Database();
      this.db.run(SCHEMA_SQL);
      // FTS5 is optional — silently skip if the WASM build does not include it
      try {
        this.db.run(SCHEMA_FTS5_SQL);
      } catch {
        // FTS5 not available in this WASM build — keyword search falls back to LIKE
      }
      this.db.run(
        "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_version', ?)",
        [String(CURRENT_SCHEMA_VERSION)],
      );
    })();

    return this.initPromise;
  }

  /**
   * Returns the underlying sql.js Database object.
   * Throws if `init()` has not been called.
   */
  getDb(): Database {
    if (!this.db) {
      throw new Error("CallGraphIndexer not initialized — call init() first");
    }
    return this.db;
  }

  // ---------------------------------------------------------------------------
  // Batch transaction API (multi-file indexing)
  // ---------------------------------------------------------------------------

  /**
   * Begin an explicit batch transaction.
   * While a batch is active, `indexFile()` skips its own BEGIN/COMMIT,
   * reducing per-file transaction overhead when indexing many files.
   */
  beginBatch(): void {
    if (this.inBatch) return; // idempotent
    this.getDb().run("BEGIN TRANSACTION");
    this.inBatch = true;
  }

  /**
   * Commit the current batch transaction.
   */
  commitBatch(): void {
    if (!this.inBatch) return;
    this.getDb().run("COMMIT");
    this.inBatch = false;
  }

  /**
   * Roll back the current batch transaction.
   */
  rollbackBatch(): void {
    if (!this.inBatch) return;
    this.getDb().run("ROLLBACK");
    this.inBatch = false;
  }

  // ---------------------------------------------------------------------------
  // Indexation
  // ---------------------------------------------------------------------------

  /**
   * Atomically index all nodes and edges for a given source file.
   * Existing data for this file is deleted first (DELETE + INSERT in transaction).
   * After insertion the caller should call `markCycles()` with the cyclic edge IDs.
   *
   * @param nodes - Extracted nodes for the file
   * @param edges - Extracted edges for the file
   * @param filePath - Normalized absolute file path
   * @param lang - Language key
   * @param mtime - File mtime at extraction time (Unix ms)
   * @param decorators - TS/JS decorator applications; null for a language without decorators
   */
  indexFile(
    nodes: CallGraphNode[],
    edges: CallGraphEdge[],
    filePath: string,
    lang: SupportedLang,
    mtime: number,
    decorators: FileDecorators | null,
  ): void {
    this.inFileSavepoint(() => this.writeFile(nodes, edges, filePath, lang, mtime, decorators));
  }

  /**
   * Runs `write` atomically for one file: a savepoint inside the caller's batch, its own transaction
   * outside one. On failure the file's previous rows are restored, then the error is rethrown.
   */
  private inFileSavepoint(write: () => void): void {
    const db = this.getDb();
    const ownTransaction = !this.inBatch;
    if (ownTransaction) db.run("BEGIN TRANSACTION");
    db.run("SAVEPOINT index_file");
    try {
      write();
      db.run("RELEASE index_file");
      if (ownTransaction) db.run("COMMIT");
    } catch (err) {
      db.run("ROLLBACK TO index_file");
      db.run("RELEASE index_file");
      if (ownTransaction) db.run("COMMIT");
      throw err;
    }
  }

  private writeFile(
    nodes: CallGraphNode[],
    edges: CallGraphEdge[],
    filePath: string,
    lang: SupportedLang,
    mtime: number,
    decorators: FileDecorators | null,
  ): void {
    const db = this.getDb();
    const now = Date.now();
    // Collect old node IDs BEFORE any mutation — needed to clean up dangling
    // incoming edges later. Must happen before file_index upsert because
    // INSERT OR REPLACE triggers FK CASCADE which deletes nodes.
    const oldNodeIds = new Set<string>();
    const oldRows = db.exec("SELECT id FROM nodes WHERE path = ?", [filePath]);
    if (oldRows[0]) {
      for (const r of oldRows[0].values) oldNodeIds.add(r[0] as string);
    }
    // C#: what the identity pass depends on, read before the rows are replaced (#924).
    const before = lang === "csharp" ? this.csharpFileState(filePath) : null;

    // Delete only OUTGOING edges (source is in this file).
    // Incoming edges (from other files targeting nodes in this file) are preserved
    // so that cross-file call relationships survive incremental re-indexation.
    // Must also happen before file_index upsert (FK CASCADE would delete nodes
    // that the subselect references).
    db.run(
      `DELETE FROM edges
       WHERE source_id IN (SELECT id FROM nodes WHERE path = ?)`,
      [filePath],
    );

    // Upsert file_index record.
    // INSERT OR REPLACE triggers FK CASCADE which deletes all nodes and decorator rows for this file.
    const { directives, globalFacts } = csharpFactsJson(decorators);
    db.run(
      `INSERT OR REPLACE INTO file_index (path, lang, last_modified, indexed_at, parse_error, index_error, csharp_directives, csharp_global)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
      [filePath, lang, mtime, now, decorators?.parseError ?? null, directives, globalFacts],
    );
    // One key read tells a later type-set change whether any `using static` exists (see markTypeSetChange); never cleared before a rebuild.
    if (directives?.includes(STATICS_MARK) || globalFacts?.includes(STATICS_MARK)) db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES ('csharp_static', '1')");

    // Insert all nodes (old nodes were cascade-deleted by file_index upsert)
    const nodeStmt = db.prepare(
      `INSERT OR REPLACE INTO nodes
         (id, name, type, lang, path, folder, start_line, end_line, start_col, is_exported, owner, returns, indexed_at, framework, react_eligible)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const n of nodes) {
      nodeStmt.run([
        n.id,
        n.name,
        n.type,
        n.lang,
        n.path,
        n.folder,
        n.startLine,
        n.endLine,
        n.startCol,
        n.isExported ? 1 : 0,
        n.owner ?? "",
        n.returns ?? "",
        now,
        n.framework ?? null,
        Number(n.reactEligible !== false),
      ]);
    }
    nodeStmt.free();

    // Insert ALL edges, including @@external: stubs for cross-file calls.
    // @@external: targets are resolved to real node IDs later by resolveExternalEdges().
    const edgeStmt = db.prepare(
      `INSERT OR REPLACE INTO edges
         (source_id, target_id, type_relation, is_cyclic, source_line, indexed_at, react_component)
       VALUES (?, ?, ?, 0, ?, ?, ?)`,
    );
    for (const e of edges) {
      // Skip edges from an external stub source (should not occur, but defensive)
      if (e.sourceId.startsWith("@@external:")) continue;
      edgeStmt.run([e.sourceId, e.targetId, e.typeRelation, e.sourceLine, now, Number(e.reactComponent === true)]);
    }
    edgeStmt.free();

    // Clean up dangling incoming edges: if a node was removed or renamed (ID changed),
    // incoming edges targeting its old ID are now orphaned and must be deleted.
    const newNodeIds = new Set(nodes.map((n) => n.id));
    const removedIds = [...oldNodeIds].filter((id) => !newNodeIds.has(id));
    for (const removedId of removedIds) {
      db.run("DELETE FROM edges WHERE target_id = ?", [removedId]);
    }

    if (decorators) {
      this.writeDecorators(filePath, decorators.applications);
      this.writeMembers(filePath, decorators.members);
    }
    if (before) this.markCsharpFileChange(filePath, before, nodes, globalFacts, decorators?.applications.some((row) => row.lookup !== undefined) === true);
  }

  /** What a C# file contributes to other files' identities: its marker, its type set (a `using static` target may be any type) and its `global using` facts. */
  private csharpFileState(filePath: string): { marker: string | null; classes: string; global: string | null } {
    const db = this.getDb();
    const file = db.exec("SELECT index_error, csharp_global FROM file_index WHERE path = ?", [filePath])[0]?.values[0];
    const rows = db.exec("SELECT name, owner FROM nodes WHERE path = ? AND type IN ('class', 'interface', 'type')", [filePath])[0]?.values ?? [];
    return { marker: (file?.[0] as string | null | undefined) ?? null, classes: classSetOf(rows.map(([name, owner]) => `${String(name)}|${String(owner)}`)), global: (file?.[1] as string | null | undefined) ?? null };
  }

  /**
   * Tells the identity pass what changed: every C# row when the file's class set, `global using` facts or marker
   * state changed (a class appeared, a directive moved), else only this file's rows. A file that fails the same way on
   * every pass changes nothing.
   */
  private markCsharpFileChange(
    filePath: string,
    before: { marker: string | null; classes: string; global: string | null },
    nodes: readonly CallGraphNode[],
    globalFacts: string | null,
    hasRows: boolean,
  ): void {
    const classes = classSetOf(nodes.filter((node) => node.type === "class" || node.type === "interface" || node.type === "type").map((node) => `${node.name}|${node.owner ?? ""}`));
    if (before.marker !== null || before.global !== globalFacts) markAllDirty(this.getDb());
    else if (before.classes !== classes) this.markTypeSetChange(filePath, before.classes, classes, hasRows);
    else if (hasRows) markFileDirty(this.getDb(), filePath);
  }

  /**
   * The type set of a file changed: only the rows that write an added or removed name can resolve differently (R2-11),
   * unless a `using static` exists anywhere (its target may be one of the names, and it changes a notice of every row).
   */
  private markTypeSetChange(filePath: string, before: string, after: string, hasRows: boolean): void {
    const db = this.getDb();
    if (readResolveState(db).all) return;
    const lines = (set: string): string[] => (set === "" ? [] : set.split("\n"));
    const [oldLines, newLines] = [new Set(lines(before)), new Set(lines(after))];
    const names = [...new Set([...oldLines].filter((line) => !newLines.has(line)).concat([...newLines].filter((line) => !oldLines.has(line))).map((line) => line.slice(0, line.lastIndexOf("|"))))];
    if (db.exec("SELECT 1 FROM metadata WHERE key = 'csharp_static'")[0] !== undefined) {
      markAllDirty(db);
      return;
    }
    markNamesDirty(db, names);
    if (hasRows) markFileDirty(db, filePath);
  }

  private writeMembers(filePath: string, members: readonly ClassMemberRow[]): void {
    if (members.length === 0) return;
    const db = this.getDb();
    const stmt = db.prepare(
      `INSERT INTO class_members (path, ordinal, kind, name, class_name, visibility, line, col, class_line, class_col, container, arity, partial_key, is_override, using_ns)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const baseStmt = db.prepare("INSERT INTO class_bases (path, class_ordinal, ordinal, qualifier, name, arity) VALUES (?, ?, ?, ?, ?, ?)");
    try {
      for (const row of members) {
        stmt.run([
          filePath, row.ordinal, row.kind, row.name, row.className, row.csharpVisibility ?? row.visibility, row.line, row.col, row.classLine, row.classCol,
          row.container ?? null, row.arity ?? null, row.partialKey ?? null, row.override ? 1 : 0, row.usingNs ?? null,
        ]);
        row.bases?.forEach((base, index) => baseStmt.run([filePath, row.ordinal, index, base.qualifier, base.name, base.arity]));
      }
    } finally {
      stmt.free();
      baseStmt.free();
    }
  }

  private writeDecorators(filePath: string, applications: readonly DecoratorApplicationRow[]): void {
    if (applications.length === 0) return;
    const stmt = this.getDb().prepare(
      `INSERT INTO decorator_applications
         (path, ordinal, target, declaration, class_name, is_static, visibility, spelled, is_call,
          identity_kind, identity_name, identity_module, module_is_package, imported_from, specifier, via,
          identity_reason, arguments, argument_count, capped, decorator_line, decorator_col, declaration_line, declaration_col,
          resolved_type, lookup_block, lookup_container)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    try {
      for (const row of applications) {
        const { identity } = row;
        stmt.run([
          filePath, row.ordinal, row.target, row.declaration, row.className, Number(row.isStatic), row.visibility,
          row.spelled, Number(row.isCall), identity.kind, identity.name, identity.module, Number(identity.moduleIsPackage),
          identity.importedFrom, identity.specifier, identity.via.length > 0 ? JSON.stringify(identity.via) : null,
          identity.reason, JSON.stringify(row.arguments), row.argumentsTruncated ? row.argumentCount ?? null : null,
          Number(row.capped === true), row.decoratorLine, row.decoratorCol, row.declarationLine, row.declarationCol,
          identity.resolvedType ?? null, row.lookup?.block ?? null, row.lookup?.container ?? null,
        ]);
      }
    } finally {
      stmt.free();
    }
  }

  /**
   * Records that `filePath` could not be indexed: its previous rows are removed and a marker row keeps
   * `reason` (a fixed word, never an error message). `last_modified = -1` makes every later pass retry it.
   */
  markNotIndexed(filePath: string, lang: SupportedLang, reason: IndexErrorReason): void {
    // A bound refused the file, but its `global using` directives sit in a bounded prefix other files still need (#925).
    const prefix = lang === "csharp" && (reason === "limit exceeded" || reason === "file too large") ? readGlobalUsingsPrefix(filePath) : null;
    const globalFacts = prefix ? JSON.stringify(prefix) : null;
    this.inFileSavepoint(() => {
      // A C# file that fails the same way on every pass changes nothing; any other marker or global-facts change shifts the unread count.
      if (lang === "csharp") {
        const state = this.csharpFileState(filePath);
        if (state.marker !== reason || state.global !== globalFacts) markAllDirty(this.getDb());
      }
      this.removeFile(filePath);
      this.getDb().run(
        `INSERT INTO file_index (path, lang, last_modified, indexed_at, parse_error, index_error, csharp_global)
         VALUES (?, ?, -1, ?, NULL, ?, ?)`,
        [filePath, lang, Date.now(), reason, globalFacts],
      );
    });
  }

  /** Every path of `file_index`, marker rows included: what a pass compares with the files on disk. */
  getIndexedPaths(): string[] {
    return (this.getDb().exec("SELECT path FROM file_index")[0]?.values ?? []).map(([value]) => String(value));
  }

  /**
   * Files whose decorator identities may change with `changed` (saved or deleted) and `created` files:
   * rows importing from or resolved to a changed file, rows whose barrel chain read one, and unresolved
   * rows whose specifier names a created file (its stem, or its directory for an `index` file). False
   * positives only cost a re-extraction. The input files themselves are left out.
   * shortcut: a file created as the missing target of a barrel's own re-export, and a tsconfig `paths`
   * change, re-resolve nothing until the importing file changes (call edges share both gaps).
   */
  getDecoratorDependentFiles(changed: readonly string[], created: readonly string[]): string[] {
    const db = this.getDb();
    // One cheap read when the workspace has no decorators.
    if (!db.exec("SELECT 1 FROM decorator_applications LIMIT 1")[0]) return [];
    const found = new Set<string>();
    const add = (rows: SqlValue[][]) => rows.forEach(([file]) => found.add(String(file)));
    // `IN` lists stay under the SQLite variable limit; no OR chain (its expression depth is bounded too).
    for (let start = 0; start < changed.length; start += DEPENDENT_CHUNK) {
      const chunk = changed.slice(start, start + DEPENDENT_CHUNK);
      const marks = chunk.map(() => "?").join(",");
      add(db.exec(
        `SELECT DISTINCT path FROM decorator_applications WHERE (imported_from IN (${marks}) OR identity_module IN (${marks})) AND path NOT LIKE '%.cs'`,
        [...chunk, ...chunk],
      )[0]?.values ?? []);
    }
    if (changed.length > 0) add(this.rowsReadingBarrels(new Set(changed)));
    if (created.length > 0) add(this.rowsNamingCreatedFiles(created));
    for (const file of [...changed, ...created]) found.delete(file);
    // Binary order, the same on every machine.
    return [...found].sort((a, b) => (a < b ? -1 : Number(a > b)));
  }

  private rowsReadingBarrels(changed: ReadonlySet<string>): SqlValue[][] {
    const rows = this.getDb().exec("SELECT DISTINCT path, via FROM decorator_applications WHERE via IS NOT NULL AND path NOT LIKE '%.cs'")[0]?.values ?? [];
    return rows.filter(([, via]) => {
      try {
        const barrels: unknown = JSON.parse(String(via));
        return Array.isArray(barrels) && barrels.some((barrel) => typeof barrel === "string" && changed.has(barrel));
      } catch {
        return false; // A cache row that is not JSON names no barrel.
      }
    });
  }

  private rowsNamingCreatedFiles(created: readonly string[]): SqlValue[][] {
    const names = new Set(created.flatMap((file) => {
      const stem = path.posix.basename(file).replace(/\.[^.]+$/, "");
      return stem === "index" ? [stem, path.posix.basename(path.posix.dirname(file))] : [stem];
    }));
    const rows = this.getDb().exec(
      "SELECT DISTINCT path, specifier FROM decorator_applications WHERE identity_kind = 'unresolved' AND specifier IS NOT NULL AND path NOT LIKE '%.cs'",
    )[0]?.values ?? [];
    return rows.filter(([, specifier]) => {
      const last = String(specifier).split("/").pop() ?? "";
      return names.has(last) || names.has(last.replace(/\.[^.]+$/, ""));
    });
  }

  /** Files with a marker row (`markNotIndexed`), by path, with their reason: a stored value outside the vocabulary reads `unknown`. */
  getNotIndexedFiles(): Array<{ path: string; lang: SupportedLang; reason: IndexErrorReason | "unknown" }> {
    const rows = this.getDb().exec("SELECT path, lang, index_error FROM file_index WHERE index_error IS NOT NULL ORDER BY path ASC");
    return (rows[0]?.values ?? []).map(([file, lang, reason]) => ({
      path: String(file),
      lang: lang as SupportedLang,
      reason: knownIndexErrorReason(reason),
    }));
  }

  /**
   * Remove all nodes and edges associated with the given file path.
   * Also removes the file's record from `file_index`.
   * FK CASCADE is not used on edges, so we clean them up manually first.
   *
   * @param filePath - Normalized absolute file path
   */
  invalidateFile(filePath: string): void {
    const db = this.getDb();
    const state = db.exec("SELECT lang FROM file_index WHERE path = ?", [filePath])[0]?.values[0]?.[0] === "csharp" ? this.csharpFileState(filePath) : null;
    if (state && (state.marker !== null || state.classes !== "" || state.global !== null)) markAllDirty(db);
    this.removeFile(filePath);
  }

  /** Removes the file's nodes, edges and `file_index` row; the identity pass is told by the callers. */
  private removeFile(filePath: string): void {
    const db = this.getDb();
    // Manually remove edges before nodes (no FK CASCADE on edges table)
    db.run(
      `DELETE FROM edges
       WHERE source_id IN (SELECT id FROM nodes WHERE path = ?)
          OR target_id IN (SELECT id FROM nodes WHERE path = ?)`,
      [filePath, filePath],
    );
    db.run("DELETE FROM file_index WHERE path = ?", [filePath]);
  }

  /**
   * Mark a set of edges as cyclic (is_cyclic = 1).
   * Edges are identified by (source_id, target_id) pairs.
   *
   * @param edgePairs - Array of { sourceId, targetId } pairs to mark
   */
  markCycles(edgePairs: Array<{ sourceId: string; targetId: string }>): void {
    if (edgePairs.length === 0) return;
    const db = this.getDb();

    // First reset all is_cyclic flags for these source nodes
    const sourceIds = [...new Set(edgePairs.map((e) => e.sourceId))];
    const placeholders = sourceIds.map(() => "?").join(",");
    db.run(
      `UPDATE edges SET is_cyclic = 0 WHERE source_id IN (${placeholders})`,
      sourceIds,
    );

    // Mark cyclic edges
    const stmt = db.prepare(
      `UPDATE edges SET is_cyclic = 1
       WHERE source_id = ? AND target_id = ?`,
    );
    for (const { sourceId, targetId } of edgePairs) {
      stmt.run([sourceId, targetId]);
    }
    stmt.free();
  }

  /**
   * Resolve module-bound `@@import:` targets first, then `@@external:<name>` stubs.
   *
   * After workspace-wide indexing, call this once to replace cross-file stubs
   * with the IDs of the matching nodes in the workspace.  Ambiguous names
   * (same symbol name in multiple files) prefer exported symbols, then most
   * recently indexed.  Stubs that cannot be resolved are deleted.
   *
   * Must be called AFTER all files have been indexed for the result to be correct.
   *
   * Resolution strategy: for each @@external:name stub, find all nodes in the DB
   * that share both the same language AND the same symbol name, then pick the one
   * whose file path shares the most leading path segments with the caller's file.
   * Ties are broken by preferring exported symbols and then most-recently indexed
   * files.  Restricting to same-language candidates prevents cross-language
   * false matches (e.g. a Java `User` binding to a Go `User` struct).
   */
  resolveExternalEdges(): { before: number; resolved: number; deleted: number } {
    const db = this.getDb();
    // First, before the `before === 0` return below: edges and cycles are resolved whatever the identity pass does (#924).
    this.resolveCsharpAttributeIdentities();
    const first = this.resolveImportedEdges();
    const second = this.resolveQualifiedEdges();
    const imports = { before: first.before + second.before, resolved: first.resolved + second.resolved, deleted: first.deleted + second.deleted };

    // Count stubs before resolution.
    const beforeRows = db.exec("SELECT COUNT(*) FROM edges WHERE target_id LIKE '@@external:%'");
    const before = (beforeRows[0]?.values[0][0] as number | null) ?? 0;

    if (before === 0) {
      this.recomputeCycles();
      return imports;
    }

    // Fetch all external stub edges together with the source node's file path and lang.
    // Joining nodes gives us the source file path + lang without parsing the composite ID.
    const stubRows = db.exec(`
      SELECT e.rowid, s.path AS source_path, s.lang AS source_lang, SUBSTR(e.target_id, 12) AS sym_name, e.type_relation
      FROM edges e
      JOIN nodes s ON s.id = e.source_id
      WHERE e.target_id LIKE '@@external:%'
    `);

    // Fetch all candidate target nodes that could satisfy any stub.
    // Include lang so we can restrict resolution to same-language candidates only.
    // ORDER BY id keeps the candidate order stable from one run to the next; the
    // picker breaks ties by id, so the same workspace always resolves the same way.
    const candidateRows = db.exec(`
      SELECT name, id, path, is_exported, lang, type
      FROM nodes
      WHERE name IN (
        SELECT DISTINCT SUBSTR(target_id, 12) FROM edges WHERE target_id LIKE '@@external:%'
      )
      -- A Vue SFC component node is named after its file: only an import or a template reaches it, never a bare name.
      AND (framework IS NULL OR framework != 'vue')
      ORDER BY id ASC
    `);

    // Build (lang + "\0" + name) → candidates map so lookups are language-scoped.
    const candidateMap = new Map<string, NodeCandidate[]>();
    if (candidateRows[0]) {
      for (const row of candidateRows[0].values as [string, string, string, number, string, string][]) {
        const [name, id, nodePath, isExported, lang, type] = row;
        const key = `${lang}\0${name}`;
        const existing = candidateMap.get(key);
        if (existing) {
          existing.push({ id, path: nodePath, isExported, type });
        } else {
          candidateMap.set(key, [{ id, path: nodePath, isExported, type }]);
        }
      }
    }

    // Apply best-match updates: for each stub, pick the same-language candidate
    // whose file shares the most leading path segments with the caller's file.
    // One picker per candidate list (and GraphQL namespace), built once: many stubs share a name.
    const pickers = new Map<string, ((sourcePath: string) => NodeCandidate) | null>();
    const pickerOf = (lang: string, name: string, relation: string) => {
      const calls = lang === "graphql" && relation === "CALLS";
      const key = `${lang}\0${name}\0${calls}`;
      if (!pickers.has(key)) {
        const candidates = candidateMap.get(`${lang}\0${name}`)?.filter((c) => inGraphQLNamespace(lang, relation, c.type)) ?? [];
        pickers.set(key, candidates.length === 0 ? null : nearestCandidatePicker(candidates));
      }
      return pickers.get(key);
    };
    const updateStmt = db.prepare("UPDATE OR IGNORE edges SET target_id = ? WHERE rowid = ?");
    let resolved = 0;
    if (stubRows[0]) {
      for (const row of stubRows[0].values as [number, string, string, string, string][]) {
        const [rowid, sourcePath, sourceLang, symName, relation] = row;
        const pick = pickerOf(sourceLang, symName, relation);
        if (!pick) { continue; }
        const best = pick(sourcePath);
        updateStmt.run([best.id, rowid]);
        resolved++;
      }
    }
    updateStmt.free();

    // Remove remaining unresolved stubs (library calls, builtins, etc.)
    db.run("DELETE FROM edges WHERE target_id LIKE '@@external:%'");
    // Defensive: remove any orphaned external sources.
    db.run("DELETE FROM edges WHERE source_id LIKE '@@external:%'");

    this.recomputeCycles();
    const deleted = before - resolved;
    return { before: before + imports.before, resolved: resolved + imports.resolved, deleted: deleted + imports.deleted };
  }

  /**
   * Resolves the identities of C# attribute rows the dirty state names (a clean pass reads one key). It never throws:
   * on a failure the state stays `all`, a fixed word is logged, and the call edges and cycles still resolve.
   */
  resolveCsharpAttributeIdentities(): ResolveStats | null {
    try {
      return resolveCsharpAttributeIdentitiesInDb(this.getDb());
    } catch {
      log.warn("C# attribute identities could not be resolved; the next pass retries");
      try {
        this.getDb().run("INSERT OR REPLACE INTO metadata (key, value) VALUES ('csharp_resolve', ?)", [JSON.stringify({ all: true, pending: [] })]);
      } catch {
        // The database itself is unusable: the caller's next statement reports it.
      }
      return null;
    }
  }

  private resolveImportedEdges(): { before: number; resolved: number; deleted: number } {
    const db = this.getDb();
    const rows = db.exec("SELECT rowid, target_id FROM edges WHERE target_id LIKE '@@import:%'")[0]?.values ?? [];
    const lookup = db.prepare("SELECT id FROM nodes WHERE path = ? AND name = ? AND is_exported = 1 ORDER BY id LIMIT 2");
    const declarationsStmt = db.prepare("SELECT id, name, type, start_line, end_line FROM nodes WHERE path = ? AND type IN ('class','function','method')");
    const update = db.prepare("UPDATE OR IGNORE edges SET target_id = ? WHERE rowid = ?");
    // Many calls reach one module: read its declarations once.
    const declarations = new Map<string, FileDeclaration[]>();
    const declarationsOf = (modulePath: string) => {
      let found = declarations.get(modulePath);
      if (!found) {
        found = [];
        declarationsStmt.bind([modulePath]);
        while (declarationsStmt.step()) {
          const [id, name, type, startLine, endLine] = declarationsStmt.get();
          found.push({ id: String(id), name: String(name), type: String(type), startLine: Number(startLine), endLine: Number(endLine) });
        }
        declarationsStmt.reset();
        declarations.set(modulePath, found);
      }
      return found;
    };
    let resolved = 0;
    try {
      for (const [rowid, target] of rows) {
        const [modulePath, name, className] = JSON.parse(String(target).slice(9)) as [string, string, string?];
        // A method call on a receiver of an imported class (#499): the method that class declares.
        if (className !== undefined) {
          const id = ownedMethod(declarationsOf(modulePath), className, name);
          if (id) {
            update.run([id, rowid]);
            resolved += db.getRowsModified();
          }
          continue;
        }
        lookup.bind([modulePath, name]);
        if (!lookup.step()) continue;
        const id = lookup.get()[0];
        // Multiple exported definitions are ambiguous; do not choose an arbitrary target.
        if (lookup.step()) continue;
        update.run([id, rowid]);
        resolved++;
      }
    } finally {
      lookup.free();
      declarationsStmt.free();
      update.free();
    }
    db.run("DELETE FROM edges WHERE target_id LIKE '@@import:%'");
    return { before: rows.length, resolved, deleted: rows.length - resolved };
  }

  /** Resolve `@@qualified:` targets to a member of the stub's container; unmatched stubs are deleted. */
  private resolveQualifiedEdges(): { before: number; resolved: number; deleted: number } {
    const db = this.getDb();
    const rows = db.exec(`
      SELECT e.rowid, e.target_id, s.path, s.lang
      FROM edges e JOIN nodes s ON s.id = e.source_id
      WHERE e.target_id LIKE '${QUALIFIED_PREFIX}%'
    `)[0]?.values as [number, string, string, string][] | undefined;
    if (!rows) return { before: 0, resolved: 0, deleted: 0 };
    // The (language, name) pairs the distinct targets need, so each row kind is read in one pass.
    const neededMembers = new Set<string>();
    const neededTypes = new Set<string>();
    for (const [lang, target] of new Map(rows.map(([, target, , lang]) => [`${lang}\0${target}`, [lang, target]])).values()) {
      const { mode, key, name } = parseQualifiedTarget(target);
      neededMembers.add(`${lang}\0${name}`);
      if (mode === "type") neededTypes.add(`${lang}\0${key}`);
    }
    // `nodes.name` is not indexed: one scan per name would be quadratic, so each kind is one ordered pass kept to the needed names.
    const readNeeded = <T>(types: string, columns: string, needed: Set<string>, build: (row: Array<string | number>) => T) => {
      const found = new Map<string, T[]>();
      if (needed.size === 0) return found;
      const stmt = db.prepare(`SELECT lang || char(0) || name, ${columns} FROM nodes WHERE type IN (${types}) ORDER BY id`);
      try {
        while (stmt.step()) {
          const [key, ...row] = stmt.get() as Array<string | number>;
          if (!needed.has(String(key))) continue;
          const list = found.get(String(key));
          if (list) list.push(build(row));
          else found.set(String(key), [build(row)]);
        }
      } finally {
        stmt.free();
      }
      return found;
    };
    const memberRows = readNeeded("'function','method','variable'", "id, path, folder, start_line, end_line, is_exported, owner", neededMembers,
      ([id, file, folder, startLine, endLine, isExported, owner]): QualifiedMember =>
        ({ id: String(id), path: String(file), folder: String(folder), startLine: Number(startLine), endLine: Number(endLine), isExported: Number(isExported), owner: String(owner) }));
    const typeRows = readNeeded("'class','interface','type'", "path, start_line, end_line, owner", neededTypes,
      ([file, startLine, endLine, owner]): QualifiedType => ({ path: String(file), startLine: Number(startLine), endLine: Number(endLine), owner: String(owner) }));
    const update = db.prepare("UPDATE OR IGNORE edges SET target_id = ? WHERE rowid = ?");
    // Many calls share one stub (`Util.add` from every caller): look each up, and build its picker, once.
    const known = new Map<string, ((sourcePath: string) => QualifiedMember) | null>();
    const pickerOf = (target: string, lang: string) => {
      const key = `${lang}\0${target}`;
      if (!known.has(key)) {
        const candidates = qualifiedCandidates(target, (name) => memberRows.get(`${lang}\0${name}`) ?? [], (name) => typeRows.get(`${lang}\0${name}`) ?? []);
        known.set(key, candidates.length === 0 ? null : nearestCandidatePicker(candidates));
      }
      return known.get(key);
    };
    let resolved = 0;
    try {
      for (const [rowid, target, sourcePath, lang] of rows) {
        const pick = pickerOf(target, lang);
        if (!pick) continue;
        update.run([pick(sourcePath).id, rowid]);
        resolved += db.getRowsModified();
      }
    } finally {
      update.free();
    }
    db.run(`DELETE FROM edges WHERE target_id LIKE '${QUALIFIED_PREFIX}%'`);
    return { before: rows.length, resolved, deleted: rows.length - resolved };
  }

  /**
   * Recompute every is_cyclic flag from the whole resolved graph. Runs at the
   * end of resolveExternalEdges(): a cross-file cycle only closes once its
   * stubs point at real nodes, and re-extracting one file can open or break a
   * cycle that runs through files that were not re-extracted. Type-only USES
   * edges are not calls and never close a cycle.
   */
  private recomputeCycles(): void {
    const db = this.getDb();
    const rows = db.exec("SELECT source_id, target_id FROM edges WHERE type_relation != 'USES'");
    const edges = (rows[0]?.values ?? []).map(([source, target]) => ({
      source: source as string,
      target: target as string,
    }));
    const cycleEdgeKeys = detectCycleEdges(edges);

    db.run("UPDATE edges SET is_cyclic = 0 WHERE is_cyclic = 1");
    if (cycleEdgeKeys.size === 0) return;
    const stmt = db.prepare(
      "UPDATE edges SET is_cyclic = 1 WHERE source_id = ? AND target_id = ? AND type_relation != 'USES'",
    );
    for (const { source, target } of edges) {
      if (cycleEdgeKeys.delete(`${source}->${target}`)) stmt.run([source, target]);
    }
    stmt.free();
  }

  /**
   * Retrieve file_index record if it exists.
   * Used to check whether a file is already indexed and if mtime is fresh.
   */
  getFileRecord(filePath: string): { lang: string; lastModified: number; indexedAt: number } | null {
    const db = this.getDb();
    const stmt = db.prepare(
      "SELECT lang, last_modified, indexed_at FROM file_index WHERE path = ?",
    );
    stmt.bind([filePath]);
    let result: { lang: string; lastModified: number; indexedAt: number } | null = null;
    if (stmt.step()) {
      const row = stmt.getAsObject() as { lang: string; last_modified: number; indexed_at: number };
      result = {
        lang: row.lang,
        lastModified: row.last_modified,
        indexedAt: row.indexed_at,
      };
    }
    stmt.free();
    return result;
  }

  /** A value stored with the index (e.g. the auto-import declarations it was built from), or null when unset. */
  getMetadata(key: string): string | null {
    const value = this.getDb().exec("SELECT value FROM metadata WHERE key = ?", [key])[0]?.values[0]?.[0];
    return typeof value === "string" ? value : null;
  }

  setMetadata(key: string, value: string): void {
    this.getDb().run("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)", [key, value]);
  }

  /** Other files with a resolved edge into a node of `filePath`, whatever bound it (an import or an auto-import). */
  getCallerFiles(filePath: string): string[] {
    const rows = this.getDb().exec(
      `SELECT DISTINCT source.path FROM edges
       JOIN nodes source ON source.id = edges.source_id
       JOIN nodes target ON target.id = edges.target_id
       WHERE target.path = ? AND source.path != ?`,
      [filePath, filePath],
    );
    return (rows[0]?.values ?? []).map(([value]) => String(value));
  }

  /**
   * Row counts for the three tables, via COUNT(*) rather than materializing rows.
   * Cheap enough to call on every status query, unlike getIndexSnapshot().
   */
  getCounts(): { files: number; symbols: number; relations: number } {
    const db = this.getDb();
    const count = (table: string): number =>
      (db.exec(`SELECT COUNT(*) FROM ${table}`)[0]?.values[0]?.[0] as number) ?? 0;
    const files = (db.exec("SELECT COUNT(*) FROM file_index WHERE index_error IS NULL")[0]?.values[0]?.[0] as number) ?? 0;
    return {
      files,
      symbols: count("nodes"),
      relations: count("edges"),
    };
  }

  /**
   * Return a deterministic, read-only view of every indexed file, symbol, and relation.
   * Marker rows of files that could not be indexed are not files here: see `getNotIndexedFiles()`.
   * Callers receive newly allocated values, so inspecting this snapshot cannot alter the
   * SQLite index or its query state.
   */
  getIndexSnapshot(): CallGraphIndexSnapshot {
    const db = this.getDb();
    const fileRows = db.exec(
      'SELECT path, lang, last_modified, indexed_at FROM file_index WHERE index_error IS NULL ORDER BY path ASC',
    );
    const nodeRows = db.exec(
      `SELECT id, name, type, lang, path, folder, start_line, end_line, start_col, is_exported, indexed_at,
         ${REACT_FRAMEWORK_SQL} AS framework
       FROM nodes
       ORDER BY path ASC, start_line ASC, id ASC`,
    );
    const edgeRows = db.exec(
      `SELECT source_id, target_id, type_relation, source_line, is_cyclic, indexed_at
       FROM edges
       ORDER BY source_id ASC, target_id ASC, type_relation ASC, source_line ASC`,
    );

    return {
      files: (fileRows[0]?.values ?? []).map((row) => ({
        path: row[0] as string,
        lang: row[1] as SupportedLang,
        lastModified: row[2] as number,
        indexedAt: row[3] as number,
      })),
      nodes: (nodeRows[0]?.values ?? []).map((row) => ({
        id: row[0] as string,
        name: row[1] as string,
        type: row[2] as SymbolType,
        lang: row[3] as SupportedLang,
        path: row[4] as string,
        folder: row[5] as string,
        startLine: row[6] as number,
        endLine: row[7] as number,
        startCol: row[8] as number,
        isExported: row[9] === 1,
        indexedAt: row[10] as number,
        ...(isFramework(row[11]) ? { framework: row[11] } : {}),
      })),
      edges: (edgeRows[0]?.values ?? []).map((row) => ({
        sourceId: row[0] as string,
        targetId: row[1] as string,
        typeRelation: row[2] as RelationType,
        sourceLine: row[3] as number,
        isCyclic: row[4] === 1,
        indexedAt: row[5] as number,
      })),
    };
  }

  // ---------------------------------------------------------------------------
  // Persistence (export / import)
  // ---------------------------------------------------------------------------

  /**
   * Export the current database as a binary blob.
   * Returns a Uint8Array that can be written to disk and later loaded with `loadFromBytes()`.
   */
  exportDb(): Uint8Array {
    const db = this.getDb();
    const data = db.export();
    // sql.js reopens the connection on export, resetting connection-local pragmas.
    db.run("PRAGMA foreign_keys = ON");
    return data;
  }

  /**
   * Save the current database to a file on disk.
   */
  async saveToFile(filePath: string): Promise<void> {
    const data = this.exportDb();
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(filePath, data);
  }

  /**
   * Load a database from a file on disk, replacing the current in-memory DB.
   * Returns `true` if the file was loaded successfully AND the schema version matches.
   * Returns `false` if the file doesn't exist, is corrupted, or has a stale schema version
   * (in which case the caller should fall back to a full re-index with a fresh DB).
   */
  async loadFromFile(filePath: string): Promise<boolean> {
    if (!this.SQL) {
      const wasmBinary = await fs.readFile(this.wasmPath);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const initSqlJs = require("sql.js") as (config: { wasmBinary: Uint8Array }) => Promise<SqlJsStatic>;
      this.SQL = await initSqlJs({ wasmBinary });
    }

    let data: Buffer;
    try {
      data = readCacheFile(filePath, MAX_CALLGRAPH_BYTES);
    } catch (error) {
      // Missing or unreadable: rebuilt quietly as before; refused (a link, a pipe, above the cap): say so.
      const refusal = refusalOf(error);
      if (refusal) log.warn(refusalMessage(path.basename(filePath), refusal));
      return false;
    }

    let loadedDb: Database | null = null;
    try {
      if (!hasSmallSchemaTree(data)) return false; // not written here → caller should rebuild
      loadedDb = new this.SQL.Database(new Uint8Array(data));
      // The schema first: a foreign object named like one of ours must not be queried.
      if (!matchesSchemaReference(loadedDb, this.SQL)) {
        loadedDb.close();
        return false; // stale or foreign schema → caller should rebuild
      }
      const defect = contentDefect(loadedDb, this.SQL);
      if (defect) {
        loadedDb.close();
        log.warn(`${path.basename(filePath)} ${defect}: the call graph index is rebuilt.`);
        return false;
      }
      const storedVersion = loadedDb.exec("SELECT value FROM metadata WHERE key = 'schema_version'")[0]?.values?.[0]?.[0];
      if (Number(storedVersion) !== CURRENT_SCHEMA_VERSION) {
        loadedDb.close();
        return false; // stale version → caller should rebuild
      }
      // Replace current DB
      loadedDb.run("PRAGMA foreign_keys = ON");
      this.db?.close();
      this.db = loadedDb;
      return true;
    } catch {
      loadedDb?.close();
      return false; // corrupted DB
    }
  }

  /**
   * Close the database and release resources.
   */
  dispose(): void {
    this.db?.close();
    this.db = null;
    this.SQL = null;
    this.initPromise = null;
  }
} // end class CallGraphIndexer

// ---------------------------------------------------------------------------
// Cache validation: a loaded database holds exactly the objects this schema creates
// ---------------------------------------------------------------------------

interface SchemaReference {
  /** Objects `SCHEMA_SQL` creates: all required. */
  core: Set<string>;
  /** Objects `SCHEMA_FTS5_SQL` adds: all present or all absent. */
  fts5: Set<string>;
  /** Returns a row when a value has a type its column never holds. */
  wrongTypeQuery: string;
}

let schemaReference: SchemaReference | null = null;

/** The C# directive facts of a file as the JSON its `file_index` columns hold; NULL when it has none. */
function csharpFactsJson(decorators: FileDecorators | null): { directives: string | null; globalFacts: string | null } {
  const csharp = decorators?.csharp;
  return {
    directives: csharp && csharp.blocks.length > 0 ? JSON.stringify({ blocks: csharp.blocks }) : null,
    globalFacts: csharp?.global ? JSON.stringify(csharp.global) : null,
  };
}

const STATICS_MARK = '"statics"';

/** The class set of a file as one comparable string: sorted `name|owner` lines. */
function classSetOf(entries: readonly string[]): string {
  return entries.toSorted((a, b) => a.localeCompare(b)).join("\n");
}

/** Paths per `IN (…)` list of getDecoratorDependentFiles: two lists per query stay under 999 variables. */
const DEPENDENT_CHUNK = 400;

function schemaObjects(db: Database): Set<string> {
  const rows = db.exec("SELECT type, name, tbl_name, sql FROM sqlite_master")[0]?.values ?? [];
  return new Set(rows.map((row) => JSON.stringify(row)));
}

/**
 * SQLite stores any type in any column, and the readers trust the declared one: text in a line number
 * would reach an answer uncounted. Fractional numbers are legitimate (file dates).
 */
function wrongTypeQueryOf(db: Database): string {
  const columns = db.exec(`SELECT t.name, c.name, c.type FROM sqlite_master t JOIN pragma_table_info(t.name) c WHERE t.type = 'table'`)[0].values;
  const checks = new Map<string, string[]>();
  for (const [table, column, type] of columns) {
    const refused = type === "INTEGER" ? "'text', 'blob'" : "'blob'";
    checks.set(String(table), [...(checks.get(String(table)) ?? []), `typeof("${column}") IN (${refused})`]);
  }
  return [...checks].map(([table, conditions]) => `SELECT 1 FROM "${table}" WHERE ${conditions.join(" OR ")}`).join(" UNION ALL ") + " LIMIT 1";
}

/** Far above the objects of our schema. */
const MAX_SCHEMA_ROWS = 1000;

/**
 * SQLite reads the whole schema table before its first query, `quick_check` included, and follows a page as often
 * as the tree names it. Ours holds a few rows, so its tree (page 1) is a leaf, or one level above leaves.
 */
function hasSmallSchemaTree(data: Buffer): boolean {
  const LEAF = 13;
  const INTERIOR = 5;
  const HEADER = 100; // the file header, before the page header of page 1
  const storedSize = data.readUInt16BE(16);
  const pageSize = storedSize === 1 ? 65536 : storedSize;
  const cells = data.readUInt16BE(HEADER + 3);
  if (cells > MAX_SCHEMA_ROWS) return false;
  if (data[HEADER] !== INTERIOR) return data[HEADER] === LEAF;
  let rows = 0;
  for (let i = 0; i <= cells; i++) {
    // The last child is in the page header, the others in the cells its pointer array names.
    const child = data.readUInt32BE(i === cells ? HEADER + 8 : data.readUInt16BE(HEADER + 12 + 2 * i));
    const page = (child - 1) * pageSize;
    if (data[page] !== LEAF) return false;
    rows += data.readUInt16BE(page + 3);
  }
  return rows <= MAX_SCHEMA_ROWS;
}

/** Why the content of a database with the right schema cannot be trusted, or null. */
function contentDefect(db: Database, SQL: SqlJsStatic): string | null {
  // First: a page tree that repeats a page would make the full read below, and any later one, endless.
  if (db.exec("PRAGMA quick_check(1)")[0]?.values[0]?.[0] !== "ok") return "is damaged";
  return db.exec(getSchemaReference(SQL).wrongTypeQuery).length > 0 ? "holds a value of the wrong type" : null;
}

/** Built once per process from an empty database, so it follows any schema change. */
function getSchemaReference(SQL: SqlJsStatic): SchemaReference {
  if (schemaReference) return schemaReference;
  const db = new SQL.Database();
  try {
    db.run(SCHEMA_SQL);
    const core = schemaObjects(db);
    const wrongTypeQuery = wrongTypeQueryOf(db);
    try {
      db.run(SCHEMA_FTS5_SQL);
    } catch {
      // FTS5 not available in this WASM build: a cache cannot hold its objects either.
    }
    const fts5 = new Set([...schemaObjects(db)].filter((key) => !core.has(key)));
    schemaReference = { core, fts5, wrongTypeQuery };
    return schemaReference;
  } finally {
    db.close();
  }
}

/**
 * True when `db` holds every object of the schema, the FTS5 objects all or none,
 * and nothing else (no extra table, index, view or trigger, no altered definition).
 */
function matchesSchemaReference(db: Database, SQL: SqlJsStatic): boolean {
  const reference = getSchemaReference(SQL);
  const loaded = schemaObjects(db);
  let fts5Count = 0;
  for (const key of loaded) {
    if (reference.fts5.has(key)) fts5Count += 1;
    else if (!reference.core.has(key)) return false;
  }
  const coreCount = loaded.size - fts5Count;
  return coreCount === reference.core.size && (fts5Count === 0 || fts5Count === reference.fts5.size);
}

// ---------------------------------------------------------------------------
// Utility: resolve sql.js WASM path from extension path
// ---------------------------------------------------------------------------

/**
 * Returns the canonical path to sqljs.wasm given the VS Code extension path.
 * Uses path.join for cross-platform safety.
 */
export function getSqlJsWasmPath(extensionPath: string): string {
  return path.join(extensionPath, "dist", "wasm", "sqljs.wasm");
}

// ---------------------------------------------------------------------------
// Module-level helpers for resolveExternalEdges
// ---------------------------------------------------------------------------

type NodeCandidate = { id: string; path: string; isExported: number; type: string };

/**
 * GraphQL fragments and types live in separate namespaces (`fragment User on User`
 * is common): a spread (CALLS) reaches executable definitions only, a type
 * reference (USES/IMPLEMENTS) reaches type-system definitions only. Other
 * languages keep one namespace.
 */
export function inGraphQLNamespace(sourceLang: string, relation: string, candidateType: string): boolean {
  if (sourceLang !== "graphql") return true;
  return (relation === "CALLS") === (candidateType === "function");
}
