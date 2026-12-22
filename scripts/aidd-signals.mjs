#!/usr/bin/env node
// Says which on-demand AIDD tier a change calls for, from its diff: optimize, leak-check, adr.
//   node scripts/aidd-signals.mjs [--base <ref>]     default origin/main; a release uses the last tag
// Thresholds come from a back-test on the 25 items merged from 2026-11-25 to 2026-12-22: 13 of them had a correction
// round about cost or bounds, found after the code was written. "optimize" would have named 10 of those 13, with 3 false alarms.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ANALYZER_LINES = 1000;
const LONG_LIVED = /new Worker\(|setInterval\(|createFileSystemWatcher|chokidar|\.on\(\s*['"]|\bonDid\w+\(|addEventListener\(/;
const PERSISTED = /(?:SCHEMA|CACHE|INDEX|STATE)_VERSION\s*=/;

/** Added lines per file of a unified diff. */
export function addedLines(diff) {
  const files = {};
  let current = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      current = line.startsWith('+++ b/') ? line.slice(6) : null; // null: a deleted file
      if (current) files[current] = [];
    } else if (current && line.startsWith('+')) files[current].push(line.slice(1));
  }
  return files;
}

/** Tiers a change calls for: [{ tier, why }]. */
export function signals(diff) {
  const files = Object.entries(addedLines(diff));
  const source = files.filter(([file]) => file.startsWith('src/'));
  const matching = (pattern) => source.filter(([, lines]) => lines.some((line) => pattern.test(line))).map(([file]) => file);
  const analyzer = source.filter(([file]) => file.startsWith('src/analyzer/')).reduce((sum, [, lines]) => sum + lines.length, 0);
  const longLived = matching(LONG_LIVED);
  const formats = matching(PERSISTED);
  const config = files.some(([file]) => file === 'graphit.architecture.json');
  return [
    ...(analyzer >= ANALYZER_LINES ? [{ tier: 'optimize', why: `${analyzer} lines added to src/analyzer (${ANALYZER_LINES} or more): cost or bound defects are likely` }] : []),
    ...(longLived.length > 0 ? [{ tier: 'leak-check', why: `new worker, timer, watcher or listener in ${longLived.join(', ')}` }] : []),
    ...(formats.length > 0 ? [{ tier: 'adr', why: `persisted format version changed in ${formats.join(', ')}` }] : []),
    ...(config ? [{ tier: 'adr', why: 'graphit.architecture.json changed: a layer or its rules moved' }] : []),
  ];
}

export function main(argv, readDiff) {
  const at = argv.indexOf('--base');
  const base = at === -1 ? 'origin/main' : argv[at + 1];
  if (!base || base.startsWith('-') || (at === -1 && argv.length > 0)) return { code: 2, out: 'Usage: node scripts/aidd-signals.mjs [--base <ref>]' };
  const found = signals(readDiff(base));
  return { code: 0, out: found.length > 0 ? found.map(({ tier, why }) => `/aidd-${tier}: ${why}`).join('\n') : `No on-demand tier called for since ${base}.` };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const git = (base) => execFileSync('git', ['diff', '--unified=0', '--no-ext-diff', `${base}...HEAD`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); // NOSONAR S4036: developer tool, trusted PATH
  try {
    const { code, out } = main(process.argv.slice(2), git);
    console.log(out);
    process.exitCode = code;
  } catch (error) {
    console.error(`aidd-signals: ${error.message.split('\n')[0]}`);
    process.exitCode = 2;
  }
}
