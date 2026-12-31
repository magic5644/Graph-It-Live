#!/usr/bin/env node
// Black-box parity for QA: runs `check` and `init --dry-run` (JSON) with a main build and with this branch's build
// on each workspace, then reports which JSON paths differ: main vs branch, and branch warm vs cold (--reindex).
// It also lists the edges the branch adds or loses against main, per workspace and edge kind (`architecture`):
// `import` (file → file) and `unit:<down|upward|cycle>` (unit → unit); --delta saves them as JSON.
// With --base <ref>, `review-pr --base <ref>` is compared too: the commit checked out in the workspace, against that ref.
// Usage: node scripts/qa-compare.mjs --main <main checkout>/dist/graph-it.js [--branch <graph-it.js>] [--delta <file.json>] [--base <ref>] <workspace>...
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Fields that change on every run, never a behaviour difference.
const VOLATILE = /(?:TimeMs|indexedAt|timestamp|generatedAt|durationMs)$/;
const MAX_PATHS = 20;

function shown(value) {
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object' && value !== null) return 'object';
  return String(JSON.stringify(value)).slice(0, 40);
}

/** JSON paths where two parsed outputs differ, volatile fields left out. */
export function jsonDiff(a, b, at = '$') {
  if (Object.is(a, b)) return [];
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return [`${at} (${shown(a)} vs ${shown(b)})`];
  if (Array.isArray(a) && a.length !== b.length) return [`${at}.length (${a.length} vs ${b.length})`];
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((key) => !VOLATILE.test(key)).flatMap((key) => jsonDiff(a[key], b[key], Array.isArray(a) ? `${at}[${key}]` : `${at}.${key}`));
}

/** One line per comparison: identical, or the first differing paths. */
export function describe(label, a, b) {
  if (a.error || b.error) return `${label}: cannot compare (${a.error ?? b.error})`;
  const paths = jsonDiff(a.json, b.json);
  if (paths.length === 0) return `${label}: identical`;
  const more = paths.length > MAX_PATHS ? ` (+${paths.length - MAX_PATHS} more)` : '';
  return `${label}: ${paths.length} difference(s): ${paths.slice(0, MAX_PATHS).join(', ')}${more}`;
}

// Code-unit order, the same on every locale.
const byCode = (a, b) => (a < b ? -1 : Number(a > b));

/** Edge keys per kind, from `architecture` (file imports) and `architecture --level units` JSON. */
export function edgesByKind(files, units) {
  // An empty delta on a folder without source files would be an empty success.
  if (files.scannedFiles === 0) throw new Error('architecture found no source file: check the workspace path.');
  if (!Array.isArray(files.edges) || files.edges.length !== files.edgeCount) throw new Error('architecture JSON: edges missing or truncated.');
  if (!Array.isArray(units.unitEdges)) throw new Error('architecture --level units JSON: unitEdges missing.');
  const kinds = new Map();
  const add = (kind, key) => kinds.set(kind, (kinds.get(kind) ?? new Set()).add(key));
  for (const edge of files.edges) add('import', `${edge.sourceRelative} -> ${edge.targetRelative}`);
  for (const edge of units.unitEdges) add(`unit:${edge.kind}`, `${edge.from} -> ${edge.to}`);
  return kinds;
}

/** Edges added and lost from `before` to `after`, per kind sorted by name; unchanged kinds left out. */
export function edgeDelta(before, after) {
  const none = new Set();
  return [...new Set([...before.keys(), ...after.keys()])].sort(byCode).map((kind) => {
    const was = before.get(kind) ?? none;
    const is = after.get(kind) ?? none;
    return { kind, added: [...is].filter((edge) => !was.has(edge)).sort(byCode), lost: [...was].filter((edge) => !is.has(edge)).sort(byCode) };
  }).filter(({ added, lost }) => added.length > 0 || lost.length > 0);
}

/** One line per changed kind, or one line saying no edge changed. */
export function describeDelta(label, delta) {
  if (delta.length === 0) return [`${label}: no edge added or lost`];
  const list = (sign, edges) => edges.slice(0, MAX_PATHS).map((edge) => `${sign} ${edge}`).concat(edges.length > MAX_PATHS ? [`(+${edges.length - MAX_PATHS} more)`] : []);
  return delta.map(({ kind, added, lost }) => `${label} ${kind}: +${added.length} -${lost.length}: ${[...list('+', added), ...list('-', lost)].join(', ')}`);
}

/** Command-line options, validated. */
export function parseOptions(argv) {
  const value = (name) => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`${name} needs a ${name === '--base' ? 'Git ref' : 'path'}.`);
    return argv[index + 1];
  };
  const main = value('--main');
  if (!main) throw new Error('--main <path to the main build graph-it.js> is required.');
  const branch = value('--branch') ?? path.join(ROOT, 'dist/graph-it.js');
  const delta = value('--delta');
  const base = value('--base');
  const workspaces = argv.filter((arg, i) => !arg.startsWith('--') && !['--main', '--branch', '--delta', '--base'].includes(argv[i - 1]));
  if (workspaces.length === 0) throw new Error('Give at least one workspace.');
  for (const file of [main, branch, ...workspaces, ...(delta ? [path.dirname(path.resolve(delta))] : [])]) if (!existsSync(file)) throw new Error(`Not found: ${file}`);
  return { main: path.resolve(main), branch: path.resolve(branch), delta: delta && path.resolve(delta), base, workspaces: workspaces.map((w) => path.resolve(w)) };
}

function run(cli, workspace, args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--workspace', workspace, '--format', 'json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  try {
    return { json: JSON.parse(result.stdout), stderr: result.stderr ?? '' };
  } catch {
    return { error: `exit ${result.status}: ${(result.stderr || result.stdout).trim().split('\n')[0]}` };
  }
}

/** `review-pr` of one build, evidence sorted (listed in the order files were read), or why the run proves nothing. */
function review(cli, workspace, args) {
  // Off a terminal, review-pr does not say which cache it read: drop the saved reviews, and ask `architecture` about the index.
  rmSync(path.join(workspace, '.graph-it/cache/review'), { recursive: true, force: true });
  if (!args.includes('--no-cache') && !args.includes('--reindex')) {
    const index = run(cli, workspace, ['architecture']);
    if (index.error) return index;
    if (!reusedCache(index.stderr)) return { error: 'warm run did not reuse the index cache' };
  }
  const result = run(cli, workspace, args);
  if (result.error) return result;
  for (const symbol of result.json.symbols ?? []) symbol.evidence.sort((a, b) => byCode(JSON.stringify(a), JSON.stringify(b)));
  return result;
}

/** The edges of one build on one workspace, or why they cannot be read. */
function edges(cli, workspace, flags = ['--no-cache']) {
  // --no-cache by default on both builds: the delta shows the code change, never a cache effect.
  const files = run(cli, workspace, ['architecture', ...flags]);
  const units = run(cli, workspace, ['architecture', '--level', 'units', ...flags]);
  const error = files.error ?? units.error;
  if (error) return { error };
  try {
    return { kinds: edgesByKind(files.json, units.json), stderr: [files.stderr, units.stderr] };
  } catch (error_) {
    return { error: error_.message };
  }
}

/** True when a run says it read the index cache with nothing to re-index (\r tolerated). */
export function reusedCache(stderr) {
  return /from cache \(nothing changed\)/.test(String(stderr).replaceAll('\r', '\n'));
}

/** Cold (--reindex) vs warm (cache) edges of one build on one workspace: a warm run that did not reuse the cache is an error, never an empty delta. */
export function compareColdWarm(cli, workspace) {
  const label = 'edges branch warm vs --reindex';
  const fail = (error) => ({ entry: { workspace, error }, lines: [`${label}: cannot compare (${error})`] });
  const cold = edges(cli, workspace, ['--reindex']);
  const warm = edges(cli, workspace, []);
  if (cold.error ?? warm.error) return fail(cold.error ?? warm.error);
  const stale = warm.stderr.find((text) => !reusedCache(text));
  if (stale !== undefined) return fail(`warm run did not reuse the index cache: ${stale.trim().split('\n')[0]}`);
  const delta = edgeDelta(cold.kinds, warm.kinds);
  return { entry: { workspace, delta }, lines: describeDelta(label, delta) };
}

/** The edge delta of one workspace, main vs branch: its saved entry and its printed lines. */
function compareEdges(mainCli, branch, workspace) {
  const before = edges(mainCli, workspace);
  const after = edges(branch, workspace);
  const error = before.error ?? after.error;
  if (error) return { entry: { workspace, error }, lines: [`edges main vs branch: cannot compare (${error})`] };
  const delta = edgeDelta(before.kinds, after.kinds);
  return { entry: { workspace, delta }, lines: describeDelta('edges main vs branch', delta) };
}

/** One line per command and comparison, main vs branch then branch warm vs cold, printed as soon as it is known. */
function* compareAnswers(mainCli, branch, workspace, base) {
  for (const [name, args, read = run] of [['check', ['check']], ['init', ['init', '--dry-run']], ...(base ? [['review-pr', ['review-pr', '--base', base], review]] : [])]) {
    // main never reads or writes the cache, so its format cannot clash with the branch's.
    const reference = read(mainCli, workspace, [...args, '--no-cache']);
    const cold = read(branch, workspace, [...args, '--reindex']);
    yield describe(`${name} main vs branch`, reference, cold);
    yield describe(`${name} branch warm vs --reindex`, cold, read(branch, workspace, args));
  }
}

export function main(argv) {
  const { main: mainCli, branch, delta: deltaFile, base, workspaces } = parseOptions(argv);
  let differs = false;
  const corpora = [];
  for (const workspace of workspaces) {
    console.log(`== ${workspace}`);
    for (const line of compareAnswers(mainCli, branch, workspace, base)) {
      differs ||= !line.endsWith(': identical');
      console.log(line);
    }
    const { entry, lines } = compareEdges(mainCli, branch, workspace);
    differs ||= Boolean(entry.error) || entry.delta.length > 0;
    corpora.push(entry);
    for (const line of lines) console.log(line);
    const coldWarm = compareColdWarm(branch, workspace);
    differs ||= Boolean(coldWarm.entry.error) || coldWarm.entry.delta.length > 0;
    entry.coldWarm = coldWarm.entry.delta;
    if (coldWarm.entry.error) entry.coldWarmError = coldWarm.entry.error;
    for (const line of coldWarm.lines) console.log(line);
  }
  if (deltaFile) writeFileSync(deltaFile, `${JSON.stringify({ main: mainCli, branch, corpora }, null, 2)}\n`);
  return differs ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 2;
  }
}
