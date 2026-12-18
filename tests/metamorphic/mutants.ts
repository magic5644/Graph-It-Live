import path from 'node:path';
import { type InvariantName, type RawGraph, type Reader, readTree } from './harness';

// Each mutant is an OUTPUT-LEVEL decorator of the real CLI's JSON (or of the workspace it reads): it models a bug class,
// it is not a patched indexer. It rebuilds edgeCount, otherwise the consumer refuses the truncated edges for another reason.
export const withEdges = (raw: RawGraph, edges: RawGraph['json']['edges']): RawGraph => ({ ...raw, json: { ...raw.json, edges, edgeCount: edges.length } });

const edgeKey = (e: { sourceRelative: string; targetRelative: string }): string => `${e.sourceRelative}>${e.targetRelative}`;

/** A commented `require('./mNN')` read as a real import: one extra edge per stem file holding one. */
const commentAsCode = (read: Reader): Reader => (workspace, mode) => {
  const raw = read(workspace, mode);
  const extra: RawGraph['json']['edges'] = [];
  for (const [rel, text] of readTree(workspace)) {
    const hit = /require\('\.\/(m\d\d)'\)/.exec(text);
    if (hit && /(^|\/)m\d\d\.[^/]+$/.test(rel)) extra.push({ sourceRelative: rel, targetRelative: rel.replace(/m\d\d(\.[^/]+)$/, `${hit[1]}$1`), line: 1 });
  }
  return withEdges(raw, [...raw.json.edges, ...extra]);
};

/** Loses edges when injected lines shift line numbers: K = max line of the first read, later reads drop edges with a line above K. */
const readsFirstLinesOnly = (read: Reader): Reader => {
  let limit: number | undefined;
  return (workspace, mode) => {
    const raw = read(workspace, mode);
    limit ??= Math.max(...raw.json.edges.map((e) => e.line));
    return withEdges(raw, raw.json.edges.filter((e) => e.line <= (limit as number)));
  };
};

/** A name-keyed order bug: a late name is lost (edges whose source sorts at or after the median source). */
const dropsLateNames = (read: Reader): Reader => (workspace, mode) => {
  const raw = read(workspace, mode);
  const names = raw.json.edges.map((e) => e.sourceRelative).sort((a, b) => (a < b ? -1 : Number(a > b)));
  const cut = names[Math.floor(names.length / 2)];
  return withEdges(raw, raw.json.edges.filter((e) => e.sourceRelative < cut));
};

/** A basename-keyed resolver: each edge is retargeted to the last node sharing its target basename. */
const basenameKeyed = (read: Reader): Reader => (workspace, mode) => {
  const raw = read(workspace, mode);
  const last = new Map<string, string>();
  for (const rel of raw.json.nodes.map((n) => n.relativePath).sort((a, b) => (a < b ? -1 : Number(a > b)))) last.set(path.posix.basename(rel), rel);
  return withEdges(raw, raw.json.edges.map((e) => ({ ...e, targetRelative: last.get(path.posix.basename(e.targetRelative)) ?? e.targetRelative })));
};

/** An incremental path that ignores an edit: a warm read returns the first JSON seen for that workspace (real stderr). */
const neverReindexes = (read: Reader): Reader => {
  const seen = new Map<string, RawGraph>();
  return (workspace, mode) => {
    const raw = read(workspace, mode);
    if (mode === 'warm' && seen.has(workspace)) return { ...(seen.get(workspace) as RawGraph), stderr: raw.stderr };
    seen.set(workspace, raw);
    return raw;
  };
};

/** Stale edges kept in the cache after a revert: a read returns its edges plus every edge of earlier reads of that workspace. */
const keepsGhostEdges = (read: Reader): Reader => {
  const earlier = new Map<string, RawGraph['json']['edges']>();
  return (workspace, mode) => {
    const raw = read(workspace, mode);
    const have = new Set(raw.json.edges.map(edgeKey));
    const merged = [...raw.json.edges, ...(earlier.get(workspace) ?? []).filter((e) => !have.has(edgeKey(e)))];
    earlier.set(workspace, merged);
    return withEdges(raw, merged);
  };
};

/** A cache that loses an entry: a warm read drops its last edge. */
const warmLosesLastEdge = (read: Reader): Reader => (workspace, mode) => {
  const raw = read(workspace, mode);
  return mode === 'warm' ? withEdges(raw, raw.json.edges.slice(0, -1)) : raw;
};

/** A cross-root resolution leak: one edge from the first `zzdup/` source to its unprefixed target. */
const leaksAcrossPrefix = (read: Reader): Reader => (workspace, mode) => {
  const raw = read(workspace, mode);
  const leak = raw.json.edges.filter((e) => e.sourceRelative.startsWith('zzdup/')).slice(0, 1).map((e) => ({ ...e, targetRelative: e.targetRelative.replace(/^zzdup\//, '') }));
  return withEdges(raw, [...raw.json.edges, ...leak]);
};

export const MUTANTS: Readonly<Record<InvariantName, Readonly<Record<string, (read: Reader) => Reader>>>> = {
  neutrality: { commentAsCode, readsFirstLinesOnly },
  order: { dropsLateNames },
  isolation: { basenameKeyed },
  incremental: { neverReindexes },
  roundtrip: { keepsGhostEdges },
  coldwarm: { warmLosesLastEdge },
  duplication: { leaksAcrossPrefix },
};
