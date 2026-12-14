/**
 * Dirty state of the C# attribute identity resolver (#924, ADR-414 addendum C3): `metadata.csharp_resolve`
 * = `{ "all": boolean, "pending": string[], "names"?: string[] }`. A clean pass reads this one key and returns; a partial
 * pass resolves the rows of the pending files and the rows a few added or removed type names can change (R2-11);
 * `all` resolves every C# row. The value is untrusted (a cache may come from elsewhere):
 * its SQL length is checked before it is read, and anything that is not what this module writes reads as `all`.
 */
import type { Database } from "sql.js";

const KEY = "csharp_resolve";
/** Pending files over this count turn the state into `all` (a bulk change is cheaper resolved at once). */
export const MAX_PENDING_FILES = 500;
const MAX_PATH_CHARS = 4096;
/** 500 paths of the path cap with their quotes and commas; a longer value was not written by this module. */
const MAX_STATE_CHARS = MAX_PENDING_FILES * (MAX_PATH_CHARS + 3) + 64;
/** More changed type names than this turn the state into `all`. */
export const MAX_DIRTY_NAMES = 64;
const MAX_NAME_CHARS = 256;
const ALL_JSON = JSON.stringify({ all: true, pending: [] });

export interface ResolveState {
  all: boolean;
  pending: string[];
  /** Simple names of the types added or removed since the last pass; empty when none. */
  names: string[];
}

const ALL: ResolveState = { all: true, pending: [], names: [] };

/** The stored value: null when absent; undefined when over the length cap (never read). */
function rawState(db: Database): string | null | undefined {
  const row = db.exec(
    `SELECT length(value), CASE WHEN length(value) <= ${MAX_STATE_CHARS} THEN value END FROM metadata WHERE key = '${KEY}'`,
  )[0]?.values[0];
  if (!row) return null;
  return typeof row[1] === "string" ? row[1] : undefined;
}

function parseState(raw: string): ResolveState {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return ALL;
    const { all, pending, names = [] } = parsed as { all?: unknown; pending?: unknown; names?: unknown };
    if (typeof all !== "boolean" || !Array.isArray(pending) || pending.length > MAX_PENDING_FILES) return ALL;
    if (!pending.every((entry) => typeof entry === "string" && entry.length <= MAX_PATH_CHARS)) return ALL;
    if (!Array.isArray(names) || names.length > MAX_DIRTY_NAMES || !names.every((entry) => typeof entry === "string" && entry.length <= MAX_NAME_CHARS)) return ALL;
    return { all, pending: pending as string[], names: names as string[] };
  } catch {
    return ALL;
  }
}

/** The state; absent, oversized or foreign values read as `all`. */
export function readResolveState(db: Database): ResolveState {
  const raw = rawState(db);
  return typeof raw === "string" ? parseState(raw) : ALL;
}

function write(db: Database, state: ResolveState): void {
  const { names, ...rest } = state;
  db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)", [KEY, JSON.stringify(names.length > 0 ? state : rest)]);
}

/** Every C# row needs resolving. One key read; nothing is written when the state already says so. */
export function markAllDirty(db: Database): void {
  const raw = rawState(db);
  if (raw === null || raw === ALL_JSON) return;
  if (raw !== undefined && parseState(raw).all) return;
  write(db, ALL);
}

/** The rows of `filePath` need resolving; with `all` already set nothing is read or written beyond the one key. */
export function markFileDirty(db: Database, filePath: string): void {
  const raw = rawState(db);
  if (raw === null || raw === ALL_JSON) return;
  const state = raw === undefined ? ALL : parseState(raw);
  if (state.all || state.pending.includes(filePath)) return;
  write(db, state.pending.length + 1 > MAX_PENDING_FILES ? ALL : { ...state, pending: [...state.pending, filePath] });
}

/** Rows naming one of `names` (suffix variants included) need resolving; more than `MAX_DIRTY_NAMES` in all means `all`. */
export function markNamesDirty(db: Database, names: readonly string[]): void {
  const raw = rawState(db);
  if (raw === null || raw === ALL_JSON) return;
  const state = raw === undefined ? ALL : parseState(raw);
  if (state.all) return;
  const merged = [...new Set([...state.names, ...names])];
  write(db, merged.length > MAX_DIRTY_NAMES || merged.some((name) => name.length > MAX_NAME_CHARS) ? ALL : { ...state, names: merged });
}

export function markClean(db: Database): void {
  write(db, { all: false, pending: [], names: [] });
}
