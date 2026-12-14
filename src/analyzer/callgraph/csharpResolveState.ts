/**
 * Dirty state of the C# attribute identity resolver (#924, ADR-414 addendum C3): `metadata.csharp_resolve`
 * = `{ "all": boolean, "pending": string[] }`. A clean pass reads this one key and returns; a partial pass resolves the
 * rows of the pending files; `all` resolves every C# row. The value is untrusted (a cache may come from elsewhere):
 * its SQL length is checked before it is read, and anything that is not what this module writes reads as `all`.
 */
import type { Database } from "sql.js";

const KEY = "csharp_resolve";
/** Pending files over this count turn the state into `all` (a bulk change is cheaper resolved at once). */
export const MAX_PENDING_FILES = 500;
const MAX_PATH_CHARS = 4096;
/** 500 paths of the path cap with their quotes and commas; a longer value was not written by this module. */
const MAX_STATE_CHARS = MAX_PENDING_FILES * (MAX_PATH_CHARS + 3) + 64;
const ALL_JSON = JSON.stringify({ all: true, pending: [] });

export interface ResolveState {
  all: boolean;
  pending: string[];
}

const ALL: ResolveState = { all: true, pending: [] };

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
    const { all, pending } = parsed as { all?: unknown; pending?: unknown };
    if (typeof all !== "boolean" || !Array.isArray(pending) || pending.length > MAX_PENDING_FILES) return ALL;
    if (!pending.every((entry) => typeof entry === "string" && entry.length <= MAX_PATH_CHARS)) return ALL;
    return { all, pending: pending as string[] };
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
  db.run("INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)", [KEY, JSON.stringify(state)]);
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
  write(db, state.pending.length + 1 > MAX_PENDING_FILES ? ALL : { all: false, pending: [...state.pending, filePath] });
}

export function markClean(db: Database): void {
  write(db, { all: false, pending: [] });
}
