/**
 * Bulk readers of the C# class tables for the attribute check (#925, spec section 3.1): the classes (S2), their base
 * lists (S3) and the partial methods (S4), each read once per check call, with a read cap, a text cap per column and a
 * cumulative text budget. No JOIN and no per-class lookup: every partial-index statement names its index (sql.js has no
 * `ANALYZE`, a free planner picked `idx_nodes_type` and cost seconds). A row that does not hold what the schema writes is
 * dropped and counted; the caller then never reads a partial result as complete. Pure over a `Database`, no vscode.
 */
import type { Database, SqlValue } from "sql.js";
import { relativePath } from "./decoratorQuery";

export const MAX_CLASS_ROWS = 200_000;
export const MAX_BASE_ROWS = 400_000;
export const MAX_PARTIAL_METHOD_ROWS = 100_000;
/** Characters of text one bulk read may hold (spec B11). */
export const BULK_TEXT_BUDGET = 64 * 1024 * 1024;
const PATH_CAP = 4096;
const NAME_CAP = 512;
const CONTAINER_CAP = 1024;
const KEY_CAP = 2048;
export const MAX_BASE_ORDINAL = 64;

export interface WorkspaceClass { path: string; ordinal: number; name: string; container: string; arity: number; partialKey: string | null; line: number; col: number; usingNs?: string | null }
export interface WorkspaceBase { path: string; classOrdinal: number; ordinal: number; qualifier: string | null; name: string; arity: number }
export interface WorkspacePartialMethod { path: string; ordinal: number; partialKey: string; line: number; col: number }

/** `over`: the row cap or the text budget was reached (the result is partial); `dropped`: at least one row was unreadable. */
export interface BulkRead<T> {
  rows: T[];
  over: boolean;
  dropped: boolean;
}

/** SQL text of S2, S3 and S4 (U54 asserts their plans). Every bound is a literal of this file, no user text is interpolated. */
export const S2_SQL = `SELECT substr(path,1,${PATH_CAP + 1}), ordinal, substr(name,1,${NAME_CAP + 1}), substr(container,1,${CONTAINER_CAP + 1}), arity, substr(partial_key,1,${KEY_CAP + 1}), line, col, substr(using_ns,1,${CONTAINER_CAP + 1})
  FROM class_members INDEXED BY idx_class_members_csclass WHERE kind = 'class' AND container IS NOT NULL LIMIT ${MAX_CLASS_ROWS + 1}`;
export const S3_SQL = `SELECT substr(path,1,${PATH_CAP + 1}), class_ordinal, ordinal, substr(qualifier,1,${NAME_CAP + 1}), substr(name,1,${NAME_CAP + 1}), arity
  FROM class_bases LIMIT ${MAX_BASE_ROWS + 1}`;
export const S4_SQL = `SELECT substr(path,1,${PATH_CAP + 1}), ordinal, substr(partial_key,1,${KEY_CAP + 1}), line, col
  FROM class_members INDEXED BY idx_class_members_partial WHERE partial_key IS NOT NULL AND kind = 'method' LIMIT ${MAX_PARTIAL_METHOD_ROWS + 1}`;

const integer = (value: SqlValue): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);
const textUpTo = (value: SqlValue, cap: number): string | null => (typeof value === "string" && value.length <= cap ? value : null);

function unreadable(reindex: string): Error {
  return new Error(`The decorator index cannot be read; rebuild it with ${reindex}.`);
}

/**
 * Runs one bulk statement and keeps the rows `parse` accepts. A row outside the workspace is dropped without being
 * counted as corrupt (it is a foreign path, never shown); any other rejected row sets `dropped`.
 */
function bulk<T>(db: Database, sql: string, cap: number, root: string, reindex: string, parse: (values: SqlValue[]) => T | null): BulkRead<T> {
  let values: SqlValue[][];
  try {
    values = db.exec(sql)[0]?.values ?? [];
  } catch {
    throw unreadable(reindex);
  }
  const rows: T[] = [];
  let dropped = false;
  let budget = 0;
  let over = values.length > cap;
  for (const value of over ? values.slice(0, cap) : values) {
    const row = parse(value);
    const filePath = value[0];
    if (row === null || typeof filePath !== "string" || relativePath(filePath, root) === null) {
      dropped = true;
      continue;
    }
    budget += value.reduce<number>((sum, cell) => sum + (typeof cell === "string" ? cell.length : 8), 0);
    if (budget > BULK_TEXT_BUDGET) {
      over = true;
      break;
    }
    rows.push(row);
  }
  return { rows, over, dropped };
}

/** S2: every C# class of the index. */
export function readWorkspaceClasses(db: Database, root: string, reindex: string): BulkRead<WorkspaceClass> {
  return bulk(db, S2_SQL, MAX_CLASS_ROWS, root, reindex, ([path, ordinal, name, container, arity, partialKey, line, col, usingNs]) => {
    const [o, a, l, c] = [integer(ordinal), integer(arity), integer(line), integer(col)];
    const key = partialKey === null ? null : textUpTo(partialKey, KEY_CAP);
    const filePath = textUpTo(path, PATH_CAP);
    const text = textUpTo(name, NAME_CAP);
    const where = textUpTo(container, CONTAINER_CAP);
    if (filePath === null || text === null || where === null || o === null || a === null || l === null || c === null) return null;
    const using = usingNs === null ? null : textUpTo(usingNs, CONTAINER_CAP);
    if ((partialKey !== null && key === null) || (usingNs !== null && using === null)) return null;
    return { path: filePath, ordinal: o, name: text, container: where, arity: a, partialKey: key, line: l, col: c, usingNs: using };
  });
}

/** S3: every stored base entry. */
export function readWorkspaceBases(db: Database, root: string, reindex: string): BulkRead<WorkspaceBase> {
  return bulk(db, S3_SQL, MAX_BASE_ROWS, root, reindex, ([path, classOrdinal, ordinal, qualifier, name, arity]) => {
    const [co, o, a] = [integer(classOrdinal), integer(ordinal), integer(arity)];
    const filePath = textUpTo(path, PATH_CAP);
    const text = textUpTo(name, NAME_CAP);
    const qual = qualifier === null ? null : textUpTo(qualifier, NAME_CAP);
    if (filePath === null || text === null || co === null || o === null || a === null || o >= MAX_BASE_ORDINAL || (qualifier !== null && qual === null)) return null;
    return { path: filePath, classOrdinal: co, ordinal: o, qualifier: qual, name: text, arity: a };
  });
}

/** S4: every partial method row, for the parts outside the scope. */
export function readPartialMethods(db: Database, root: string, reindex: string): BulkRead<WorkspacePartialMethod> {
  return bulk(db, S4_SQL, MAX_PARTIAL_METHOD_ROWS, root, reindex, ([path, ordinal, partialKey, line, col]) => {
    const [o, l, c] = [integer(ordinal), integer(line), integer(col)];
    const filePath = textUpTo(path, PATH_CAP);
    const key = textUpTo(partialKey, KEY_CAP);
    if (filePath === null || key === null || o === null || l === null || c === null) return null;
    return { path: filePath, ordinal: o, partialKey: key, line: l, col: c };
  });
}
