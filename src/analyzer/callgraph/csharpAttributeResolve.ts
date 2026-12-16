/**
 * Identity pass for C# attribute rows (#924, ADR-414 addendum C3): reads the rows, the workspace classes and the
 * stored directive facts from the database, resolves each row with `AttributeLookup`, writes the changed rows only.
 * The dirty state (`csharpResolveState.ts`) says what to resolve: nothing, the rows of the pending files, or every row.
 * Everything read from the database is untrusted: shapes and sizes are checked, a bad row is `unresolved`, never a throw.
 */
import type { Database, SqlValue } from "sql.js";
import {
  MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS, MAX_CSHARP_DIRECTIVES_BYTES, MAX_CSHARP_GLOBAL_USINGS,
} from "../languages/csharpLimits";
import { csharpAttributeChain, csharpAttributeName } from "../languages/csharpSyntax";
import { readDirectives, readGlobalFacts } from "./csharpAttributeFacts";
import {
  AttributeLookup, COULD_NOT_RESOLVE, DIRECTIVES_UNREADABLE, unresolved, type ClassIndex, type ClassRef, type GlobalFacts, type Resolution,
} from "./csharpAttributeIdentity";
import { markClean, readResolveState } from "./csharpResolveState";
import type { CsharpDirectiveBlock, CsharpGlobalFacts } from "./decoratorTypes";

/** Paths per `IN (...)` list: stays under the SQLite variable limit. */
const CHUNK = 400;

export interface ResolveStats {
  mode: "clean" | "partial" | "all";
  rows: number;
  changed: number;
  memoHits: number;
}

// ---------------------------------------------------------------------------
// Classes: one read of every C# class (`all`), one indexed read per distinct name (partial pass)
// ---------------------------------------------------------------------------

// INDEXED BY with the literal terms: sql.js runs no ANALYZE, and without the hint `name = ?` picks idx_nodes_type.
export const CLASS_SELECT = "SELECT name, owner, path FROM nodes INDEXED BY idx_nodes_csharp_class WHERE lang = 'csharp' AND type = 'class'";

const NONE: readonly ClassRef[] = [];

function bulkClasses(db: Database): ClassIndex {
  const byName = new Map<string, Map<string, ClassRef[]>>();
  const stmt = db.prepare(CLASS_SELECT);
  try {
    while (stmt.step()) {
      const [name, owner, path] = stmt.get();
      if (typeof name !== "string" || typeof owner !== "string" || typeof path !== "string") continue;
      const owners = byName.get(name) ?? new Map<string, ClassRef[]>();
      byName.set(name, owners);
      const list = owners.get(owner);
      if (list) list.push({ owner, path });
      else owners.set(owner, [{ owner, path }]);
    }
  } finally {
    stmt.free();
  }
  return { named: (name, owner) => byName.get(name)?.get(owner) ?? NONE };
}

/** Whether a workspace interface, enum or delegate (`nodes` of type `interface` or `type`) has this owner and name; one statement per pass. */
function otherTypes(db: Database): { has(owner: string, name: string): boolean; free(): void } {
  const stmt = db.prepare("SELECT 1 FROM nodes WHERE lang = 'csharp' AND type IN ('interface', 'type') AND name = ? AND owner = ? LIMIT 1");
  return {
    has(owner, name) {
      stmt.bind([name, owner]);
      const found = stmt.step();
      stmt.reset();
      return found;
    },
    free: () => stmt.free(),
  };
}

function lazyClasses(db: Database): { index: ClassIndex; free(): void } {
  const stmt = db.prepare(`${CLASS_SELECT} AND name = ?`);
  const known = new Map<string, Map<string, ClassRef[]>>();
  const index: ClassIndex = {
    named(name, owner) {
      let owners = known.get(name);
      if (!owners) {
        owners = new Map();
        stmt.bind([name]);
        while (stmt.step()) {
          const [, ownerName, path] = stmt.get();
          if (typeof ownerName !== "string" || typeof path !== "string") continue;
          const list = owners.get(ownerName);
          if (list) list.push({ owner: ownerName, path });
          else owners.set(ownerName, [{ owner: ownerName, path }]);
        }
        stmt.reset();
        known.set(name, owners);
      }
      return owners.get(owner) ?? NONE;
    },
  };
  return { index, free: () => stmt.free() };
}

// ---------------------------------------------------------------------------
// Global facts
// ---------------------------------------------------------------------------

/** The first file to declare a global using or alias wins: files are read in path order. */
function addGlobalFacts(usings: Map<string, string>, aliases: Map<string, { alias: string; target: string; path: string }>, statics: Map<string, string>, path: string, facts: CsharpGlobalFacts): void {
  for (const type of facts.statics ?? []) if (!statics.has(type)) statics.set(type, path);
  for (const ns of facts.usings) if (!usings.has(ns)) usings.set(ns, path);
  for (const [alias, target] of facts.aliases) {
    const key = `${alias}\0${target}`;
    if (!aliases.has(key)) aliases.set(key, { alias, target, path });
  }
}

function readGlobals(db: Database): GlobalFacts {
  const usings = new Map<string, string>();
  const aliases = new Map<string, { alias: string; target: string; path: string }>();
  const statics = new Map<string, string>();
  let unreadFiles = Number(db.exec("SELECT COUNT(*) FROM file_index WHERE lang = 'csharp' AND index_error IS NOT NULL AND csharp_global IS NULL")[0]?.values[0][0] ?? 0);
  const rows = db.exec(
    `SELECT path, length(csharp_global), CASE WHEN length(csharp_global) <= ${MAX_CSHARP_DIRECTIVES_BYTES} THEN csharp_global END
     FROM file_index WHERE csharp_global IS NOT NULL ORDER BY path`,
  )[0]?.values ?? [];
  for (const [path, length, json] of rows) {
    const facts = typeof path === "string" && typeof json === "string" ? readGlobalFacts(json, Number(length)) : null;
    if (!facts || facts.notRead !== undefined) unreadFiles += 1;
    if (facts && typeof path === "string") addGlobalFacts(usings, aliases, statics, path, facts);
  }
  return {
    usings: [...usings].map(([ns, path]) => ({ ns, path })),
    aliases: [...aliases.values()],
    statics: [...statics].map(([type, path]) => ({ type, path })),
    unreadFiles,
    overCap: usings.size + aliases.size > MAX_CSHARP_GLOBAL_USINGS,
  };
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

interface RowInput {
  rowid: number;
  path: string;
  spelled: string;
  block: unknown;
  container: unknown;
  old: string;
}

const ROW_SELECT = `SELECT rowid, path, spelled, lookup_block, lookup_container,
  identity_kind, identity_name, identity_module, module_is_package, imported_from, via, identity_reason, resolved_type
  FROM decorator_applications WHERE lookup_block IS NOT NULL`;

/** The identity columns a resolution writes, as one comparable list. */
type Written = [kind: string, name: string | null, module: string | null, isPackage: number, importedFrom: string | null, via: string | null, reason: string | null, resolvedType: string | null];

function toWritten(resolution: Resolution, name: string): Written {
  return [
    resolution.kind, resolution.name ?? name, resolution.module, Number(resolution.moduleIsPackage), resolution.importedFrom,
    resolution.via === null ? null : JSON.stringify([resolution.via]), resolution.reason, resolution.resolvedType,
  ];
}

/** Names a row's identity can depend on: a changed type name, with and without the `Attribute` suffix. */
function dirtyNameSet(names: readonly string[]): Set<string> {
  return new Set(names.flatMap((name) => [name, name.endsWith("Attribute") && name.length > "Attribute".length ? name.slice(0, -"Attribute".length) : name]));
}

function* rowsOf(db: Database, paths: readonly string[] | null, names: readonly string[] = []): Generator<RowInput> {
  if (names.length > 0) {
    // Names changed: the pending files' rows, the rows that write a changed type name, and those resolved through an alias or
    // a qualifier (their stored name is not what they spell, so `instr` is not 1): decided in SQL, the other rows are never read.
    const dirty = [...dirtyNameSet(names)];
    const marks = dirty.map(() => "?").join(",");
    const pending = paths ?? [];
    const pendingTerm = pending.length > 0 ? ` OR path IN (${pending.map(() => "?").join(",")})` : "";
    const where = ` AND (identity_name IN (${marks}) OR spelled IN (${marks}) OR instr(spelled, identity_name) <> 1${pendingTerm})`;
    yield* rowsFrom(db, where, [...dirty, ...dirty, ...pending]);
    return;
  }
  const chunks = paths === null ? [null] : Array.from({ length: Math.ceil(paths.length / CHUNK) }, (_, at) => paths.slice(at * CHUNK, (at + 1) * CHUNK));
  for (const chunk of chunks) {
    const where = chunk === null ? "" : ` AND path IN (${chunk.map(() => "?").join(",")})`;
    yield* rowsFrom(db, where, chunk ?? []);
  }
}

function* rowsFrom(db: Database, where: string, params: SqlValue[]): Generator<RowInput> {
  const stmt = db.prepare(`${ROW_SELECT}${where} ORDER BY path, ordinal`, params);
  try {
    while (stmt.step()) {
      const [rowid, path, spelled, block, container, ...old] = stmt.get();
      if (typeof rowid !== "number" || typeof path !== "string" || typeof spelled !== "string") continue;
      yield { rowid, path, spelled, block, container, old: JSON.stringify(old) };
    }
  } finally {
    stmt.free();
  }
}

/** The blocks of a file, read once per pass; null when its facts are missing or unreadable (E8). */
class DirectiveReader {
  private readonly known = new Map<string, readonly CsharpDirectiveBlock[] | null>();
  private readonly stmt;

  constructor(db: Database) {
    // The length is checked in SQL first: a huge value is never read, let alone parsed.
    this.stmt = db.prepare(`SELECT length(csharp_directives), CASE WHEN length(csharp_directives) <= ${MAX_CSHARP_DIRECTIVES_BYTES} THEN csharp_directives END FROM file_index WHERE path = ?`);
  }

  blocksOf(path: string): readonly CsharpDirectiveBlock[] | null {
    if (this.known.has(path)) return this.known.get(path) ?? null;
    let blocks: readonly CsharpDirectiveBlock[] | null = null;
    this.stmt.bind([path]);
    if (this.stmt.step()) {
      const [length, json] = this.stmt.get();
      blocks = typeof json === "string" ? readDirectives(json, Number(length))?.blocks ?? null : null;
    }
    this.stmt.reset();
    this.known.set(path, blocks);
    return blocks;
  }

  free(): void {
    this.stmt.free();
  }
}

function containerOk(container: unknown): container is string {
  return typeof container === "string" && container.length <= MAX_CSHARP_CONTAINER_CHARS
    && container.split(".").length <= MAX_CSHARP_CONTAINER_SEGMENTS && !container.includes("/");
}

function resolveRow(row: RowInput, blocks: DirectiveReader, lookup: AttributeLookup): Resolution {
  if (!Number.isInteger(row.block) || !containerOk(row.container)) return unresolved(DIRECTIVES_UNREADABLE);
  const chain = csharpAttributeChain(row.spelled);
  if (!chain) return unresolved(COULD_NOT_RESOLVE);
  const { verbatim } = csharpAttributeName(row.spelled);
  return lookup.resolve({ path: row.path, chain, verbatim, blocks: blocks.blocksOf(row.path), block: row.block as number, container: row.container });
}

// ---------------------------------------------------------------------------
// Writing: the changed rows only, grouped by what they get
// ---------------------------------------------------------------------------

const SET_COLUMNS = "identity_kind = ?, identity_name = ?, identity_module = ?, module_is_package = ?, imported_from = ?, via = ?, identity_reason = ?, resolved_type = ?";

function writeGroups(db: Database, groups: ReadonlyMap<string, { written: Written; rowids: number[] }>): number {
  let changed = 0;
  for (const { written, rowids } of groups.values()) {
    for (let start = 0; start < rowids.length; start += CHUNK) {
      const chunk = rowids.slice(start, start + CHUNK);
      db.run(`UPDATE decorator_applications SET ${SET_COLUMNS} WHERE rowid IN (${chunk.map(() => "?").join(",")})`, [...written, ...chunk] as SqlValue[]);
      changed += chunk.length;
    }
  }
  return changed;
}

/** What a row resolves to; a row whose lookup throws is `unresolved`, never a failed pass. */
function writtenFor(row: RowInput, directives: DirectiveReader, lookup: AttributeLookup): Written {
  let resolution: Resolution;
  try {
    resolution = resolveRow(row, directives, lookup);
  } catch {
    resolution = unresolved(COULD_NOT_RESOLVE);
  }
  return toWritten(resolution, csharpAttributeName(row.spelled).name);
}

/** Groups the rows whose stored identity differs from `written` by the tuple they get. */
function addChange(groups: Map<string, { written: Written; rowids: number[] }>, row: RowInput, written: Written): void {
  const key = JSON.stringify(written);
  if (key === row.old) return;
  const group = groups.get(key);
  if (group) group.rowids.push(row.rowid);
  else groups.set(key, { written, rowids: [row.rowid] });
}

/**
 * Resolves the C# attribute rows the dirty state names and writes the changed ones. A clean state reads one key and
 * returns. The state turns clean only after the rows are written, so a pass cut short is finished by the next one.
 */
export function resolveCsharpAttributeIdentitiesInDb(db: Database): ResolveStats {
  const state = readResolveState(db);
  if (!state.all && state.pending.length === 0 && state.names.length === 0) return { mode: "clean", rows: 0, changed: 0, memoHits: 0 };
  // No row to resolve (a workspace with no C# attribute): clean at once, no class is read.
  if (db.exec("SELECT 1 FROM decorator_applications WHERE lookup_block IS NOT NULL LIMIT 1")[0] === undefined) {
    markClean(db);
    return { mode: state.all ? "all" : "partial", rows: 0, changed: 0, memoHits: 0 };
  }
  const lazy = state.all ? null : lazyClasses(db);
  const directives = new DirectiveReader(db);
  const others = otherTypes(db);
  try {
    const lookup = new AttributeLookup(lazy?.index ?? bulkClasses(db), readGlobals(db), (owner, name) => others.has(owner, name));
    const groups = new Map<string, { written: Written; rowids: number[] }>();
    let rows = 0;
    for (const row of rowsOf(db, state.all ? null : state.pending, state.all ? [] : state.names)) {
      rows += 1;
      addChange(groups, row, writtenFor(row, directives, lookup));
    }
    const changed = writeGroups(db, groups);
    markClean(db);
    return { mode: state.all ? "all" : "partial", rows, changed, memoHits: lookup.memoHits };
  } finally {
    lazy?.free();
    directives.free();
    others.free();
  }
}
