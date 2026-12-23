/**
 * Relations of a call graph node: the BFS behind `query_call_graph` and the C# trace/impact tools, and the
 * id and line conventions of what they show. NO vscode imports.
 */

import type { RelationType } from "@/shared/callgraph-types";
import { normalizePath } from "@/shared/path";
import path from "node:path";
import type { Database, SqlValue } from "sql.js";
import type { CallGraphSymbol } from "./CallGraphSymbolLookup";

export interface CallGraphRelation {
  sourceId: string;
  sourceName: string;
  sourceFile: string;
  targetId: string;
  targetName: string;
  targetFile: string;
  relation: string;
  /** 1-based line of the call in the caller's file */
  sourceLine: number;
  isCyclic: boolean;
  /** BFS hop, 1 = direct. `shownRelation` strips it, so `query_call_graph` output does not carry it. */
  depth?: number;
}

export interface RelationWalk {
  relations: CallGraphRelation[];
  /** More relations exist than `limit`: only the first `limit` are returned. */
  truncated: boolean;
  /** `maxDepth` hops were walked and a node of the last hop still has an edge (only probed when `limit` is set). */
  depthReached: boolean;
}

/**
 * BFS of the callers or callees of `rootId`, nearest hop first, in a stable order.
 * `limit` absent = unbounded (`query_call_graph`). With `limit`, expansion stops once `limit + 1` relations are
 * held and each node's query reads at most the rows still missing, so a hub of 10,000 callers costs about
 * `limit` rows, not 10,000. Relations returned are a prefix of the unbounded walk.
 */
export function bfsRelations(
  db: Database,
  rootId: string,
  dir: "callers" | "callees",
  maxDepth: number,
  relationFilter: RelationType[] | null,
  limit?: number,
): RelationWalk {
  const visited = new Set<string>();
  const results: CallGraphRelation[] = [];
  const cap = limit === undefined ? Infinity : limit + 1;
  let frontier = new Set<string>([rootId]);
  let hop = 0;

  for (; hop < maxDepth && frontier.size > 0 && results.length < cap; hop++) {
    const nextFrontier = new Set<string>();
    for (const nodeId of frontier) {
      if (visited.has(nodeId)) continue;
      if (results.length >= cap) break;
      visited.add(nodeId);
      expandNode(db, nodeId, dir, relationFilter, { results, visited, nextFrontier, depth: hop + 1, rows: cap - results.length });
    }
    frontier = nextFrontier;
  }

  const truncated = results.length >= cap;
  const relations = truncated ? results.slice(0, limit) : results;
  const depthReached = limit !== undefined && !truncated && hop === maxDepth && continues(db, frontier, visited, dir, relationFilter);
  return { relations, truncated, depthReached };
}

/** Whether a node of the frontier, not yet expanded, has an edge: one `LIMIT 1` probe each, stopping at the first. */
function continues(db: Database, frontier: Set<string>, visited: Set<string>, dir: "callers" | "callees", relationFilter: RelationType[] | null): boolean {
  for (const nodeId of frontier) {
    if (!visited.has(nodeId) && queryEdges(db, nodeId, dir, relationFilter, 1).length > 0) return true;
  }
  return false;
}

interface Expansion {
  results: CallGraphRelation[];
  visited: Set<string>;
  nextFrontier: Set<string>;
  depth: number;
  /** Most rows this node may add (`Infinity` = all). */
  rows: number;
}

function expandNode(
  db: Database,
  nodeId: string,
  dir: "callers" | "callees",
  relationFilter: RelationType[] | null,
  { results, visited, nextFrontier, depth, rows }: Expansion,
): void {
  for (const edge of queryEdges(db, nodeId, dir, relationFilter, rows)) {
    results.push({ ...edge, depth });
    const nextId = dir === "callers" ? edge.sourceId : edge.targetId;
    if (!visited.has(nextId)) nextFrontier.add(nextId);
  }
}

/**
 * The distinct callers of several roots, nearest hop first, each once with its first call at its smallest depth.
 * `limit` counts callers, where `bfsRelations` counts edges: callers shared by many roots cannot use it up. One query
 * per hop, whatever the number of roots. No resume offset: this order is not the one of `query_call_graph`.
 */
export function nearestCallers(
  db: Database,
  rootIds: readonly string[],
  maxDepth: number,
  relationFilter: readonly RelationType[],
  limit: number,
): Pick<RelationWalk, "relations" | "truncated"> {
  const known = new Set(rootIds);
  const relations: CallGraphRelation[] = [];
  let frontier = [...known];
  for (let hop = 1; hop <= maxDepth && frontier.length > 0 && relations.length <= limit; hop++) {
    // MIN() makes SQLite take the other columns from the row of the first call.
    const rows = db.exec(`
      SELECT ${EDGE_COLUMNS}
      FROM (
        SELECT source_id, target_id, type_relation, is_cyclic, MIN(source_line) AS source_line
        FROM edges
        WHERE target_id IN (SELECT value FROM json_each(?))
          AND source_id NOT IN (SELECT value FROM json_each(?))
          AND type_relation IN (SELECT value FROM json_each(?))
          AND source_id NOT LIKE '@@external:%'
        GROUP BY source_id
      ) e
      JOIN nodes src ON src.id = e.source_id
      JOIN nodes tgt ON tgt.id = e.target_id
      ORDER BY e.source_id
      LIMIT ?`, [JSON.stringify(frontier), JSON.stringify([...known]), JSON.stringify(relationFilter), limit + 1 - relations.length]);
    const found = (rows[0]?.values ?? []).map(edgeRelation);
    for (const relation of found) {
      relations.push({ ...relation, depth: hop });
      known.add(relation.sourceId);
    }
    frontier = found.map((relation) => relation.sourceId);
  }
  return { relations: relations.slice(0, limit), truncated: relations.length > limit };
}

/** Columns of an edge `e` and its two nodes, in the order `edgeRelation` reads. */
const EDGE_COLUMNS = `e.source_id, e.target_id, e.type_relation, e.is_cyclic, e.source_line,
           src.name AS src_name, src.path AS src_path,
           tgt.name AS tgt_name, tgt.path AS tgt_path`;

const edgeRelation = (r: SqlValue[]): CallGraphRelation => ({
  sourceId: r[0] as string,
  targetId: r[1] as string,
  relation: r[2] as string,
  isCyclic: (r[3] as number) === 1,
  sourceLine: (r[4] as number) + 1,
  sourceName: r[5] as string,
  sourceFile: r[6] as string,
  targetName: r[7] as string,
  targetFile: r[8] as string,
});

export function queryEdges(
  db: Database,
  nodeId: string,
  dir: "callers" | "callees",
  relationFilter: RelationType[] | null,
  rowLimit = Infinity,
): CallGraphRelation[] {
  const isCallers = dir === "callers";
  const joinCol = isCallers ? "e.target_id" : "e.source_id";
  const otherCol = isCallers ? "e.source_id" : "e.target_id";

  let sql = `
    SELECT ${EDGE_COLUMNS}
    FROM edges e
    JOIN nodes src ON src.id = e.source_id
    JOIN nodes tgt ON tgt.id = e.target_id
    WHERE ${joinCol} = ?`;

  const sqlParams: (string | number)[] = [nodeId];

  if (relationFilter && relationFilter.length > 0) {
    const placeholders = relationFilter.map(() => "?").join(",");
    sql += ` AND e.type_relation IN (${placeholders})`;
    sqlParams.push(...relationFilter);
  }

  // Skip edges pointing at unresolved external stubs
  sql += ` AND ${otherCol} NOT LIKE '@@external:%'`;
  // Stable order so offset pages line up between calls.
  sql += " ORDER BY e.source_id, e.target_id, e.source_line";
  if (Number.isFinite(rowLimit)) {
    sql += " LIMIT ?";
    sqlParams.push(rowLimit);
  }

  const rows = db.exec(sql, sqlParams);
  if (!rows[0]) return [];

  return rows[0].values.map(edgeRelation);
}

/** Indexed files; marker rows of files that could not be indexed are not counted. */
export function countIndexedFiles(db: Database): number {
  const result = db.exec("SELECT COUNT(*) FROM file_index WHERE index_error IS NULL");
  if (!result[0]) return 0;
  return result[0].values[0][0] as number;
}

/**
 * MCP responses show workspace-relative ids while the index stores absolute ones,
 * so an id copied from a result must be mapped back. Only the prefix of the
 * requested file is rewritten: an id of another file stays foreign and misses.
 */
export function toIndexedSymbolId(
  symbolId: string | undefined,
  filePath: string,
  rootDir: string | undefined,
): string | undefined {
  if (!symbolId || !rootDir) return symbolId;
  const stored = shiftIdLine(symbolId, -1);
  const relative = normalizePath(path.relative(rootDir, filePath));
  if (!stored.startsWith(`${relative}:`)) return stored;
  return `${normalizePath(filePath)}${stored.slice(relative.length)}`;
}

/**
 * Node ids end with the stored 0-based declaration row; results show it 1-based, the line of
 * `startLine` (#793), and toIndexedSymbolId shifts it back. Only the trailing `:<row>` changes.
 */
export function shiftIdLine(id: string, delta: 1 | -1): string {
  return id.replace(/:(\d+)$/, (_match, row: string) => `:${Number(row) + delta}`);
}

export const shownSymbol = (symbol: CallGraphSymbol): CallGraphSymbol => ({ ...symbol, id: shiftIdLine(symbol.id, 1) });

/** The relation as shown: ids 1-based, the BFS `depth` left out (the `query_call_graph` output has no such key). */
export const shownRelation = (relation: CallGraphRelation): CallGraphRelation => {
  const { depth: _depth, ...shown } = relation;
  return { ...shown, sourceId: shiftIdLine(relation.sourceId, 1), targetId: shiftIdLine(relation.targetId, 1) };
};
