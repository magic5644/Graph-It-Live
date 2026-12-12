#!/usr/bin/env node
// Black-box parity for QA: runs `check` and `init --dry-run` (JSON) with a main build and with this branch's build
// on each workspace, then reports which JSON paths differ: main vs branch, and branch warm vs cold (--reindex).
// Usage: node scripts/qa-compare.mjs --main <main checkout>/dist/graph-it.js [--branch <graph-it.js>] <workspace>...
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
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

/** Command-line options, validated. */
export function parseOptions(argv) {
  const value = (name) => {
    const index = argv.indexOf(name);
    if (index === -1) return undefined;
    if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`${name} needs a path.`);
    return argv[index + 1];
  };
  const main = value('--main');
  if (!main) throw new Error('--main <path to the main build graph-it.js> is required.');
  const branch = value('--branch') ?? path.join(ROOT, 'dist/graph-it.js');
  const workspaces = argv.filter((arg, i) => !arg.startsWith('--') && argv[i - 1] !== '--main' && argv[i - 1] !== '--branch');
  if (workspaces.length === 0) throw new Error('Give at least one workspace.');
  for (const file of [main, branch, ...workspaces]) if (!existsSync(file)) throw new Error(`Not found: ${file}`);
  return { main: path.resolve(main), branch: path.resolve(branch), workspaces: workspaces.map((w) => path.resolve(w)) };
}

function run(cli, workspace, args) {
  const result = spawnSync(process.execPath, [cli, ...args, '--workspace', workspace, '--format', 'json'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  try {
    return { json: JSON.parse(result.stdout) };
  } catch {
    return { error: `exit ${result.status}: ${(result.stderr || result.stdout).trim().split('\n')[0]}` };
  }
}

export function main(argv) {
  const { main: mainCli, branch, workspaces } = parseOptions(argv);
  let differs = false;
  for (const workspace of workspaces) {
    console.log(`== ${workspace}`);
    for (const [name, args] of [['check', ['check']], ['init', ['init', '--dry-run']]]) {
      // main never reads or writes the cache, so its format cannot clash with the branch's.
      const reference = run(mainCli, workspace, [...args, '--no-cache']);
      const cold = run(branch, workspace, [...args, '--reindex']);
      const warm = run(branch, workspace, args);
      for (const line of [describe(`${name} main vs branch`, reference, cold), describe(`${name} branch warm vs --reindex`, cold, warm)]) {
        differs ||= !line.endsWith(': identical');
        console.log(line);
      }
    }
  }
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
