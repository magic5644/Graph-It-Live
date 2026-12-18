import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizePath } from '@/shared/path';
// @ts-expect-error untyped repository script
import { describeDelta, edgeDelta, edgesByKind, reusedCache } from '../../scripts/qa-compare.mjs';

// shortcut: an edit keeping both mtime and size is missed by the indexer (ReverseIndex.isFileStale), not covered, upgrade when that check hashes content

export type Mode = 'cold' | 'warm'; // cold = --reindex, warm = no flag
export interface ArchitectureJson {
  scannedFiles: number;
  edgeCount: number;
  edges: { sourceRelative: string; targetRelative: string; line: number }[];
  nodes: { relativePath: string }[];
}
export interface RawGraph { json: ArchitectureJson; stderr: string }
export type Reader = (workspace: string, mode: Mode) => RawGraph;
export type Canonical = Map<string, Set<string>>;
export type Files = ReadonlyMap<string, string>;
export interface Scenario { read: Reader; files: Files; edit: Files; comment: string }
export type Invariant = (s: Scenario) => string[];
export const INVARIANT_NAMES = ['neutrality', 'order', 'isolation', 'incremental', 'roundtrip', 'coldwarm', 'duplication'] as const;
export type InvariantName = (typeof INVARIANT_NAMES)[number];

/** The scenario proved nothing: a test failure, never a pass. */
export class VacuousError extends Error {}

const STEM = /\bm\d\d\b/g;
const STEM_FILE = /(^|\/)m\d\d\.[^/]+$/;
const MIN_EDGES = 12;
const MIN_NODES = 15;
const MAX_STALE_RATIO = 0.2; // IndexCache STALE_THRESHOLD: above it the indexer rebuilds everything
export const NEUTRAL_TEXT = `require('./m01') import "./m01" from .m01 import x use crate::m01;`;

// ---- I/O

export function readTree(dir: string): Files {
  const files = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name === '.graph-it') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.set(path.relative(dir, full).split(path.sep).join('/'), fs.readFileSync(full, 'utf8').replaceAll('\r\n', '\n'));
    }
  };
  walk(dir);
  return files;
}

export function cliReader(cli: string): Reader {
  return (workspace, mode) => {
    const args = [cli, 'architecture', ...(mode === 'cold' ? ['--reindex'] : []), '--workspace', workspace, '--format', 'json'];
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024 });
    if (result.error) throw new Error(`graph-it ${(result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT' ? 'timed out after 90 s' : result.error.message}`);
    if (result.status !== 0) throw new Error(`graph-it exit ${result.status}: ${result.stderr.trim().split('\n')[0]}`);
    return { json: JSON.parse(result.stdout) as ArchitectureJson, stderr: result.stderr.replaceAll('\r', '\n') };
  };
}

const workspaces: string[] = [];
let clock = 1_700_000_000_000;

/** Every write gets a strictly increasing mtime: staleness is mtime + size, a clock tick must never hide an edit. */
function write(workspace: string, rel: string, text: string): void {
  const file = path.join(workspace, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  clock += 10_000;
  fs.utimesSync(file, new Date(clock), new Date(clock));
}

export function makeWorkspace(files: Files): string {
  // realpathSync.native expands Windows 8.3 temp names; plain realpathSync does not.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-mm-')));
  workspaces.push(dir);
  for (const [rel, text] of files) write(dir, rel, text);
  return dir;
}

export function rewrite(workspace: string, rel: string, text: string): void {
  write(workspace, rel, text);
}

export function disposeWorkspaces(): void {
  for (const dir of workspaces.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---- pure transformations

export function canonicalGraph(json: ArchitectureJson): Canonical {
  const kinds: Canonical = edgesByKind(
    {
      scannedFiles: json.scannedFiles,
      edgeCount: json.edgeCount,
      edges: json.edges.map((e) => ({ sourceRelative: normalizePath(e.sourceRelative), targetRelative: normalizePath(e.targetRelative), line: e.line })),
    },
    { unitEdges: [] },
  );
  kinds.set('node', new Set(json.nodes.map((n) => normalizePath(n.relativePath))));
  return kinds;
}

export function injectComments(files: Files, comment: string): Files {
  return new Map([...files].map(([rel, text]) => [
    rel,
    STEM_FILE.test(rel) ? [...text.split('\n').flatMap((line) => ['', `${comment} ${NEUTRAL_TEXT}`, line]), `${comment} end`].join('\n') : text,
  ]));
}

export function permuteStems(files: Files): { files: Files; map: ReadonlyMap<string, string> } {
  const stems = [...new Set([...files.keys()].flatMap((rel) => rel.match(STEM) ?? []))].sort((a, b) => (a < b ? -1 : Number(a > b)));
  if (stems.length < 2) throw new Error('permuteStems needs at least 2 module stems.');
  const map = new Map(stems.map((stem, i) => [stem, stems[stems.length - 1 - i]]));
  const swap = (text: string): string => text.replaceAll(STEM, (stem) => map.get(stem) ?? stem);
  return { files: new Map([...files].reverse().map(([rel, text]) => [swap(rel), swap(text)])), map };
}

export function mostImportedBasename(graph: Canonical): string {
  const inDegree = new Map<string, number>();
  for (const edge of graph.get('import') ?? []) {
    const target = edge.split(' -> ')[1];
    inDegree.set(target, (inDegree.get(target) ?? 0) + 1);
  }
  if (inDegree.size === 0) throw new Error('mostImportedBasename needs at least one import edge.');
  const [best] = [...inDegree].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : Number(a[0] > b[0])))[0];
  return path.posix.basename(best);
}

export function addIsolated(files: Files, comment: string, basename: string): Files {
  return new Map([...files, [`zz_iso/${basename}`, `${comment} isolated\n`]]);
}

export function prefixCopy(files: Files, prefix: string): Files {
  return new Map([...files, ...[...files].map(([rel, text]): [string, string] => [`${prefix}/${rel}`, text])]);
}

const prefixed = (key: string, prefix: string): string => key.split(' -> ').map((part) => `${prefix}/${part}`).join(' -> ');

export function doubled(graph: Canonical, prefix: string): Canonical {
  return new Map([...graph].map(([kind, keys]) => [kind, new Set([...keys, ...[...keys].map((key) => prefixed(key, prefix))])]));
}

/** Positive control: the NEUTRAL_TEXT uncommented, alone in a new stem file, must make an edge in this language. */
export function neutralityControl(read: Reader, files: Files): string[] {
  const stemFile = [...files.keys()].find((rel) => STEM_FILE.test(rel));
  if (!stemFile) throw new VacuousError('neutrality control: no stem file in the fixture.');
  const rel = `${path.posix.dirname(stemFile)}/m16${path.posix.extname(stemFile)}`;
  const workspace = makeWorkspace(new Map([...files, [rel, `${NEUTRAL_TEXT}\n`]]));
  const made = [...(canonicalGraph(read(workspace, 'cold').json).get('import') ?? [])].filter((edge) => edge.startsWith(`${rel} ->`));
  if (made.length === 0) throw new VacuousError(`neutrality control: the uncommented text makes no edge from ${rel}; it is not resolvable in this language.`);
  return made;
}

// ---- invariants

const lines = (before: Canonical, after: Canonical, label: string): string[] => {
  const delta = edgeDelta(before, after) as unknown[];
  return delta.length === 0 ? [] : (describeDelta(label, delta) as string[]);
};
const count = (graph: Canonical, kind: string): number => graph.get(kind)?.size ?? 0;

function remap(graph: Canonical, map: (name: string) => string): Canonical {
  return new Map([...graph].map(([kind, keys]) => [kind, new Set([...keys].map((key) => key.split(' -> ').map(map).join(' -> ')))]));
}

/** Folders whose readdir order, mapped back through the stem map, differs from the base order. */
export function readdirOrderDiffs(baseDir: string, permutedDir: string, inverse: ReadonlyMap<string, string>): string[] {
  const back = (name: string): string => name.replaceAll(STEM, (stem) => inverse.get(stem) ?? stem);
  const diffs: string[] = [];
  const walk = (rel: string): void => {
    const base = fs.readdirSync(path.join(baseDir, rel));
    const permuted = fs.readdirSync(path.join(permutedDir, rel)).map(back);
    if (base.join() !== permuted.join()) diffs.push(`${rel || '.'}: ${base.slice(0, 3).join(',')}... vs ${permuted.slice(0, 3).join(',')}...`);
    for (const entry of fs.readdirSync(path.join(baseDir, rel), { withFileTypes: true })) if (entry.isDirectory()) walk(path.join(rel, entry.name));
  };
  walk('');
  return diffs;
}

function checkIncremental(stderr: string, nodes: number, step: string): void {
  const k = /re-indexed (\d+) changed/.exec(stderr);
  if (!k) throw new VacuousError(`${step}: warm run was not incremental: ${stderr.trim().split('\n').pop()}`);
  if (Number(k[1]) < 1 || Number(k[1]) > nodes * MAX_STALE_RATIO) throw new VacuousError(`${step}: re-indexed ${k[1]} of ${nodes} files, outside 1..20 %: a full rebuild is not incremental.`);
}

const editedPaths = (s: Scenario): string[] => [...s.edit.keys()];

export const INVARIANTS: Readonly<Record<InvariantName, Invariant>> = {
  neutrality(s) {
    neutralityControl(s.read, s.files);
    const injected = injectComments(s.files, s.comment);
    const size = (files: Files): number => [...files.values()].reduce((n, text) => n + text.length, 0);
    if (size(injected) <= size(s.files)) throw new VacuousError('neutrality: the injected text is not longer.');
    const base = canonicalGraph(s.read(makeWorkspace(s.files), 'cold').json);
    if (count(base, 'import') < MIN_EDGES || count(base, 'node') < MIN_NODES) throw new VacuousError(`neutrality: graph has ${count(base, 'import')} edges and ${count(base, 'node')} nodes (needs ${MIN_EDGES} and ${MIN_NODES}).`);
    return lines(base, canonicalGraph(s.read(makeWorkspace(injected), 'cold').json), 'neutrality');
  },
  order(s) {
    const permuted = permuteStems(s.files);
    const baseDir = makeWorkspace(s.files);
    const permutedDir = makeWorkspace(permuted.files);
    const inverse = new Map([...permuted.map].map(([from, to]) => [to, from]));
    if (readdirOrderDiffs(baseDir, permutedDir, inverse).length === 0) throw new VacuousError('order: readdir order is the same in the base and the permuted folder, the permutation proves nothing.');
    const base = canonicalGraph(s.read(baseDir, 'cold').json);
    const back = remap(canonicalGraph(s.read(permutedDir, 'cold').json), (name) => name.replaceAll(STEM, (stem) => inverse.get(stem) ?? stem));
    return lines(base, back, 'order');
  },
  isolation(s) {
    const before = canonicalGraph(s.read(makeWorkspace(s.files), 'cold').json);
    const isolated = addIsolated(s.files, s.comment, mostImportedBasename(before));
    const after = canonicalGraph(s.read(makeWorkspace(isolated), 'cold').json);
    const extra = [...isolated.keys()].find((rel) => rel.startsWith('zz_iso/')) as string;
    if (!after.get('node')?.delete(extra)) throw new VacuousError(`isolation: ${extra} is not in the nodes.`);
    return lines(before, after, 'isolation');
  },
  incremental(s) {
    const workspace = makeWorkspace(s.files);
    const base = canonicalGraph(s.read(workspace, 'cold').json);
    for (const rel of editedPaths(s)) rewrite(workspace, rel, s.edit.get(rel) as string);
    const warm = s.read(workspace, 'warm');
    checkIncremental(warm.stderr, count(base, 'node'), 'incremental');
    const full = canonicalGraph(s.read(workspace, 'cold').json);
    if (lines(base, full, 'x').length === 0) throw new VacuousError('incremental: the edit does not change the graph.');
    return lines(full, canonicalGraph(warm.json), 'incremental vs full');
  },
  roundtrip(s) {
    const workspace = makeWorkspace(s.files);
    const start = canonicalGraph(s.read(workspace, 'cold').json);
    for (const rel of editedPaths(s)) rewrite(workspace, rel, s.edit.get(rel) as string);
    const edited = s.read(workspace, 'warm');
    checkIncremental(edited.stderr, count(start, 'node'), 'roundtrip edit');
    if (lines(start, canonicalGraph(edited.json), 'x').length === 0) throw new VacuousError('roundtrip: the edit step did not change the graph.');
    for (const rel of editedPaths(s)) rewrite(workspace, rel, s.files.get(rel) as string);
    const back = s.read(workspace, 'warm');
    checkIncremental(back.stderr, count(start, 'node'), 'roundtrip revert');
    return lines(start, canonicalGraph(back.json), 'roundtrip');
  },
  coldwarm(s) {
    const workspace = makeWorkspace(s.files);
    const cold = s.read(workspace, 'cold');
    if (!/Indexed/.test(cold.stderr)) throw new VacuousError(`coldwarm: cold run did not index: ${cold.stderr.trim().split('\n').pop()}`);
    const warm = s.read(workspace, 'warm');
    if (!reusedCache(warm.stderr)) throw new VacuousError(`coldwarm: warm run did not reuse the cache: ${warm.stderr.trim().split('\n').pop()}`);
    return lines(canonicalGraph(cold.json), canonicalGraph(warm.json), 'cold vs warm');
  },
  duplication(s) {
    const base = canonicalGraph(s.read(makeWorkspace(s.files), 'cold').json);
    if (count(base, 'import') === 0) throw new VacuousError('duplication: the base graph has no edge.');
    const got = canonicalGraph(s.read(makeWorkspace(prefixCopy(s.files, 'zzdup')), 'cold').json);
    return lines(doubled(base, 'zzdup'), got, 'duplication');
  },
};
