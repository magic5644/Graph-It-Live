/**
 * Complexity probe (scripts/complexity-probe.mjs, #938): template rules, rendering, V8 coverage sums,
 * the work and CPU verdicts, the child run, the probe loop and its CLI, and the shipped templates.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  CPU_FLOOR_MS,
  CPU_SAMPLES,
  ProbeError,
  checkInputSize,
  editDotnetLayout,
  fastest,
  formatLine,
  loadTemplate,
  main,
  measureRun,
  netWork,
  pairNets,
  parseArgs,
  parseTemplate,
  renderFiles,
  renderLib,
  renderShape,
  runProbe,
  sumCoverage,
  verdict,
  writeDotnetLayout,
} from '../../scripts/complexity-probe.mjs';

const REPO = path.resolve(__dirname, '..', '..');
const TEMPLATES = path.join(REPO, 'scripts', 'complexity');
const CPU_PRELOAD = path.join(REPO, 'scripts', 'complexity-cpu.cjs');
const LINEAR = { maxRatio: 2.2, cpu: { netN: 0, net2N: 0 } };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'complexity-test-'));
});
afterEach(() => {
  // Windows releases a killed child's handles on the directory a moment after it exits: rmSync retries EPERM/EBUSY itself.
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const shape = (over: Record<string, unknown> = {}) => ({ name: 's', kind: 'repeat', n: 100, head: '', tail: '', unit: 'x', ...over });
const template = (over: Record<string, unknown> = {}, shapes: unknown[] = [shape()]) => JSON.stringify({ language: 'go', file: 'a.go', shapes, ...over });
const errorOf = (fn: () => unknown): Error => {
  try {
    fn();
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected an error');
};
const rejection = async (promise: Promise<unknown>): Promise<Error> => promise.then(
  () => {
    throw new Error('expected a rejection');
  },
  (error: Error) => error,
);
const writeJson = (name: string, data: unknown) => writeFileSync(path.join(dir, name), JSON.stringify(data));
const coverage = (...scripts: [string, number[][]][]) => ({ result: scripts.map(([url, fns]) => ({ url, functions: fns.map((ranges) => ({ functionName: 'f', ranges: ranges.map((count) => ({ startOffset: 0, endOffset: 1, count })) })) })) });

describe('parseTemplate', () => {
  it('accepts a valid template and applies defaults', () => {
    const parsed = parseTemplate(template(), 'go');
    expect(parsed).toMatchObject({ language: 'go', file: 'a.go' });
    expect(parsed.shapes[0]).toMatchObject({ command: 'scan', separator: '', coreScale: 0, core: '', close: '' });
  });

  it('rejects a stem different from language', () => {
    expect(errorOf(() => parseTemplate(template(), 'rust')).message).toContain('language must equal the file stem');
  });

  it('rejects n 49 and 8001, accepts 50 and 8000; rejects coreScale 17, accepts 16', () => {
    for (const n of [49, 8001]) expect(errorOf(() => parseTemplate(template({}, [shape({ n })]), 'go')).message).toContain('n must be an integer in 50..8000');
    for (const n of [50, 8000]) expect(parseTemplate(template({}, [shape({ n })]), 'go').shapes[0].n).toBe(n);
    expect(errorOf(() => parseTemplate(template({}, [shape({ coreScale: 17 })]), 'go')).message).toContain('coreScale');
    expect(parseTemplate(template({}, [shape({ coreScale: 16 })]), 'go').shapes[0].coreScale).toBe(16);
  });

  it('rejects a string field of 4097 chars, accepts 4096', () => {
    expect(errorOf(() => parseTemplate(template({}, [shape({ head: 'a'.repeat(4097) })]), 'go')).message).toContain('head must be a string of at most 4096');
    expect(parseTemplate(template({}, [shape({ head: 'a'.repeat(4096) })]), 'go').shapes[0].head).toHaveLength(4096);
    expect(errorOf(() => parseTemplate(template({}, [shape({ head: 5 })]), 'go')).message).toContain('head');
    expect(errorOf(() => parseTemplate(template({}, [{ name: 's', kind: 'repeat', n: 100, head: '', tail: '' }]), 'go')).message).toContain('unit is required');
  });

  it('rejects 17 shapes, 0 shapes, a duplicate name and a bad name charset', () => {
    const many = Array.from({ length: 17 }, (_, i) => shape({ name: `s${i}` }));
    expect(errorOf(() => parseTemplate(template({}, many), 'go')).message).toContain('1..16');
    expect(parseTemplate(template({}, many.slice(0, 16)), 'go').shapes).toHaveLength(16);
    expect(errorOf(() => parseTemplate(template({}, []), 'go')).message).toContain('1..16');
    expect(errorOf(() => parseTemplate(template({}, [shape(), shape()]), 'go')).message).toContain('duplicate shape name');
    expect(errorOf(() => parseTemplate(template({}, [shape({ name: 'Bad_Name' })]), 'go')).message).toContain('name must match');
    expect(errorOf(() => parseTemplate(template({}, [shape({ kind: 'loop' })]), 'go')).message).toContain('kind');
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'run' })]), 'go')).message).toContain('command');
  });

  it('rejects a file holding a path separator or ..', () => {
    for (const file of ['../a.go', 'sub/a.go', 'sub\\a.go', 'a..go', '', '.', '.hidden']) expect(errorOf(() => parseTemplate(template({ file }), 'go')).message).toContain('file must be a basename');
  });

  it('rejects nest without close and call-graph without entry', () => {
    expect(errorOf(() => parseTemplate(template({}, [shape({ kind: 'nest' })]), 'go')).message).toContain('nest needs a close');
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'call-graph' })]), 'go')).message).toContain('call-graph needs an entry');
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'call-graph', entry: 'x'.repeat(4097) })]), 'go')).message).toContain('entry must be a string');
  });

  it('rejects review-pr without a lib pair or with a files kind', () => {
    const lib = { libBefore: 'export const a = 1;', libAfter: 'export const a = 2;' };
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'review-pr' })]), 'go')).message).toContain('review-pr needs libBefore and libAfter');
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'review-pr', libBefore: 'x' })]), 'go')).message).toContain('review-pr needs');
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'review-pr', kind: 'files', unit: 'u', peer: 'p', ...lib })]), 'go')).message).toContain('review-pr needs');
    expect(parseTemplate(template({}, [shape({ command: 'review-pr', ...lib })]), 'go').shapes[0]).toMatchObject({ command: 'review-pr', ...lib });
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'merge' })]), 'go')).message).toContain('"review-pr"');
  });

  it('rejects invalid JSON and a file over 64 KiB (stat before read)', () => {
    expect(errorOf(() => parseTemplate('{', 'go')).message).toContain('invalid JSON');
    const big = path.join(dir, 'go.json');
    writeFileSync(big, ' '.repeat(64 * 1024 + 1));
    expect(errorOf(() => loadTemplate(big)).message).toContain('over 65536 bytes');
    expect(errorOf(() => parseTemplate(' '.repeat(64 * 1024 + 1), 'go')).message).toContain('over 65536 bytes');
    writeFileSync(big, template());
    expect(loadTemplate(big).language).toBe('go');
  });
});

describe('renderShape', () => {
  const parse = (over: Record<string, unknown>) => parseTemplate(template({}, [shape(over)]), 'go').shapes[0];

  it('repeat: N items, separator between, {i} 0-based', () => {
    expect(renderShape(parse({ head: '<', tail: '>', unit: 'f{i}', separator: ',' }), 3)).toBe('<f0,f1,f2>');
  });

  it('nest: N openers, core once when coreScale is 0, closers balanced', () => {
    expect(renderShape(parse({ kind: 'nest', unit: '(', core: 'c', close: ')' }), 3)).toBe('(((c)))');
  });

  it('nest with coreScale 4: 4N core items, coreHead and coreTail once, separator between', () => {
    const text = renderShape(parse({ kind: 'nest', unit: '(', coreHead: 'm(', core: 'c()', coreTail: ')', separator: ', ', coreScale: 4, close: ')' }), 2);
    expect(text).toBe(`((m(${Array(8).fill('c()').join(', ')})))`);
    expect(text.match(/c\(\)/g)).toHaveLength(8);
    expect(text.split('m(')).toHaveLength(2);
  });

  it('leaves other braces and $ untouched', () => {
    expect(renderShape(parse({ unit: '{x}${a}{i}' }), 2)).toBe('{x}${a}0{x}${a}1');
  });
  it('files: N unit files and N peer files named after the template extension, {i} in both', () => {
    const files = parse({ kind: 'files', unit: 'u{i};', peer: 'p{i};' });
    expect(files).toMatchObject({ head: '', tail: '' });
    expect(renderFiles(files, 2, 'A.cs')).toEqual([['u0.cs', 'u0;'], ['p0.cs', 'p0;'], ['u1.cs', 'u1;'], ['p1.cs', 'p1;']]);
    expect(renderShape(files, 2)).toBe('u0;p0;u1;p1;');
  });

  it('files: a peer is required, head and tail are not', () => {
    expect(errorOf(() => parse({ kind: 'files', head: undefined, tail: undefined, unit: 'u' })).message).toMatch(/peer is required/);
    expect(errorOf(() => parse({ kind: 'other' })).message).toMatch(/kind must be "repeat", "nest", "files" or "dotnet"/);
  });

  it('files: R3 judges the largest single file, so many small files stay under the analyzer cap', () => {
    const files = { ...parse({ kind: 'files', unit: 'u{i}', peer: 'p' }), language: 'go' };
    expect(() => checkInputSize(files, 8000)).not.toThrow();
    const big = { ...parse({ kind: 'files', unit: 'u', peer: 'p' }), peer: 'x'.repeat(950 * 1024), language: 'go' };
    expect(errorOf(() => checkInputSize(big, 100)).message).toMatch(/R3/);
  });
});

describe('checkInputSize', () => {
  const parse = (over: Record<string, unknown>) => ({ ...parseTemplate(template({}, [shape(over)]), 'go').shapes[0], language: 'go' });

  it('rejects an input that does not grow with N (rule R2)', () => {
    expect(errorOf(() => checkInputSize(parse({ head: 'h'.repeat(100) }))).message).toContain('R2');
  });

  it('accepts a linear repeat and both 1.8 bounds inclusive', () => {
    expect(() => checkInputSize(parse({ unit: 'ab' }))).not.toThrow();
    expect(() => checkInputSize(parse({ head: 'h'.repeat(25) }))).not.toThrow();
    expect(errorOf(() => checkInputSize(parse({ head: 'h'.repeat(26) }))).message).toContain('1.79x');
    expect(() => checkInputSize(parse({ unit: '{i}', n: 50 }))).not.toThrow();
  });

  it('rejects 2N over 900 KiB before building the string, core terms counted', () => {
    expect(errorOf(() => checkInputSize(parse({ unit: 'x'.repeat(3000), n: 8000 }))).message).toContain('R3');
    const nest = parse({ kind: 'nest', unit: '(', close: ')', core: 'c'.repeat(100), coreScale: 16, n: 8000 });
    expect(errorOf(() => checkInputSize(nest)).message).toContain('R3');
    expect(() => checkInputSize(parse({ unit: 'x'.repeat(100), n: 100 }), 100)).not.toThrow();
  });

  it('uses the effective n of --n', () => {
    expect(errorOf(() => checkInputSize(parse({ head: 'h'.repeat(100), n: 5000 }), 50)).message).toContain('R2');
  });
});

describe('sumCoverage', () => {
  it('sums every range of every function per script basename, skips node: and empty URLs', () => {
    writeJson('c.json', coverage(['file:///x/dist/graph-it.js', [[1, 2], [3]]], ['node:internal/a', [[9]]], ['', [[9]]], ['file:///x/dist/empty.js', [[0]]]));
    expect(sumCoverage(dir)).toEqual({ 'graph-it.js': 6 });
  });

  it('keeps web-tree-sitter.cjs apart from other node_modules scripts', () => {
    writeJson('c.json', coverage(['file:///x/node_modules/web-tree-sitter/web-tree-sitter.cjs', [[5]]], ['file:///x/node_modules/ts-morph/dist/index.js', [[7]]]));
    expect(sumCoverage(dir)).toEqual({ 'web-tree-sitter.cjs': 5, 'index.js': 7 });
  });

  it('merges several JSON files (main plus worker)', () => {
    writeJson('a.json', coverage(['file:///x/dist/astWorker.js', [[4]]], ['file:///x/dist/graph-it.js', [[1]]]));
    writeJson('b.json', coverage(['file:///x/dist/astWorker.js', [[6]]]));
    expect(sumCoverage(dir)).toEqual({ 'astWorker.js': 10, 'graph-it.js': 1 });
  });

  it('a calls-only quadratic gives ratio > 3 on ranges and 2.0 on ranges[0].count', () => {
    const at = (n: number) => {
      const sub = path.join(dir, `n${n}`);
      mkdirSync(sub);
      writeFileSync(path.join(sub, 'c.json'), JSON.stringify(coverage(['file:///x/a.js', [[n, n * n]]])));
      return sub;
    };
    expect(sumCoverage(at(2000))['a.js'] / sumCoverage(at(1000))['a.js']).toBeGreaterThan(3);
    expect(2000 / 1000).toBe(2);
  });

  it('refuses a JSON over 128 MiB, a folder over 64 files and an aggregate over 256 MiB before reading', () => {
    const big = path.join(dir, 'big');
    mkdirSync(big);
    truncateSync(writeAndReturn(path.join(big, 'a.json')), 129 * 1024 * 1024);
    expect(errorOf(() => sumCoverage(big))).toBeInstanceOf(ProbeError);
    expect(errorOf(() => sumCoverage(big)).message).toContain('max 134217728');

    const many = path.join(dir, 'many');
    mkdirSync(many);
    for (let i = 0; i < 65; i++) writeFileSync(path.join(many, `${i}.json`), '{}');
    expect(errorOf(() => sumCoverage(many)).message).toContain('max 64');

    const total = path.join(dir, 'total');
    mkdirSync(total);
    for (const name of ['a', 'b', 'c']) truncateSync(writeAndReturn(path.join(total, `${name}.json`)), 100 * 1024 * 1024);
    expect(errorOf(() => sumCoverage(total)).message).toContain('max 268435456');
  });

  it('a truncated coverage JSON is a ProbeError, not a skip', () => {
    writeFileSync(path.join(dir, 'c.json'), '{"result":[{"url":"file:///x/a.js"');
    const error = errorOf(() => sumCoverage(dir));
    expect(error).toBeInstanceOf(ProbeError);
    expect(error.message).toContain('unreadable');
  });
});

function writeAndReturn(file: string): string {
  writeFileSync(file, '');
  return file;
}

describe('netWork and pairNets', () => {
  it('netWork subtracts the base per script, never below 0, a script missing in base counts 0', () => {
    expect(netWork({ a: 10, b: 5, c: 7 }, { a: 4, b: 9 })).toEqual({ a: 6, b: 0, c: 7 });
  });

  it('pairNets unions the scripts of N and 2N, a script only in 2N has netN 0', () => {
    expect(pairNets({ a: 1 }, { a: 2, b: 3 })).toEqual([{ script: 'a', netN: 1, net2N: 2 }, { script: 'b', netN: 0, net2N: 3 }]);
  });
});

describe('verdict on successive differences (#958)', () => {
  // netN = W(N) - W(N/2), net2N = W(2N) - W(N): what runProbe hands to verdict.
  const nets = (n: number, f: (x: number) => number) => [{ script: 's.js', netN: f(n) - f(n / 2), net2N: f(2 * n) - f(n) }];
  const cpuOf = (n: number, f: (x: number) => number) => ({ netN: f(n) - f(n / 2), net2N: f(2 * n) - f(n) });
  const linear = (x: number) => 5000 + 30_000 * x;

  it.each([50, 200, 1000])('exact linear work passes at 2.0 for n=%i, in V8 and CPU', (n) => {
    expect(verdict(nets(n, linear), { maxRatio: 2, cpu: cpuOf(n, (x) => 2 * linear(x)) })).toMatchObject({ status: 'pass', ratio: 2, cpuRatio: 2 });
  });

  it('a startup cost off the line (a large size-1 run) leaves linear work at exactly 2', () => {
    const offLine = (x: number) => (x <= 1 ? 9_000_000 : 5000 + 3000 * x);
    expect(verdict(nets(200, offLine), { maxRatio: 2, cpu: cpuOf(200, () => 0) })).toMatchObject({ status: 'pass', ratio: 2 });
  });

  it.each([50, 200, 1000])('quadratic work fails at 2.0 for n=%i (ratio 4)', (n) => {
    expect(verdict(nets(n, (x) => x * x * 100), { maxRatio: 2, cpu: cpuOf(n, (x) => x) })).toMatchObject({ status: 'fail', cause: 'v8', ratio: 4 });
  });

  it('the verdict uses the reported 2-decimal ratio: 2.004 passes at 2.0, 2.005 fails', () => {
    const cpu = { netN: 0, net2N: 0 };
    expect(verdict([{ script: 's.js', netN: 1_000_000, net2N: 2_004_000 }], { maxRatio: 2, cpu })).toMatchObject({ status: 'pass', ratio: 2 });
    expect(verdict([{ script: 's.js', netN: 1_000_000, net2N: 2_005_000 }], { maxRatio: 2, cpu })).toMatchObject({ status: 'fail', ratio: 2.01 });
  });

  it('n log n work fails at 2.0', () => {
    expect(verdict(nets(1000, (x) => 1000 * x * Math.log2(x)), { maxRatio: 2, cpu: cpuOf(1000, () => 0) }).status).toBe('fail');
  });
});

describe('verdict', () => {
  const net = (netN: number, net2N: number, script = 's.js') => [{ script, netN, net2N }];

  it('passes a linear run at 2.0', () => {
    expect(verdict(net(1_000_000, 2_000_000), LINEAR)).toMatchObject({ status: 'pass', cause: null, ratio: 2, script: 's.js' });
  });

  it('fails a quadratic run; 2.2 passes, 2.21 fails', () => {
    expect(verdict(net(1_000_000, 4_000_000), LINEAR)).toMatchObject({ status: 'fail', cause: 'v8', ratio: 4 });
    expect(verdict(net(1_000_000, 2_200_000), LINEAR).status).toBe('pass');
    expect(verdict(net(1_000_000, 2_210_000), LINEAR).status).toBe('fail');
  });

  it('flat work is no-work, and so is nothing considered', () => {
    expect(verdict(net(1_000_000, 1_100_000), LINEAR).status).toBe('no-work');
    expect(verdict([], LINEAR)).toMatchObject({ status: 'no-work', script: '', ratio: 0 });
  });

  it('a late quadratic (netN 150_000, net2N 900_000) is considered and fails', () => {
    expect(verdict(net(150_000, 900_000), LINEAR)).toMatchObject({ status: 'fail', ratio: 6 });
  });

  it('a script under 200_000 is ignored; all under the floor is no-work', () => {
    expect(verdict([...net(2_448, 31_918, 'tiny.js'), ...net(1_000_000, 2_000_000)], LINEAR).status).toBe('pass');
    expect(verdict(net(2_448, 31_918), LINEAR).status).toBe('no-work');
  });

  it('picks the maximum ratio over considered scripts and names it', () => {
    const result = verdict([...net(1_000_000, 2_000_000, 'a.js'), ...net(500_000, 1_500_000, 'b.js')], LINEAR);
    expect(result).toMatchObject({ status: 'fail', script: 'b.js', ratio: 3, netN: 500_000, net2N: 1_500_000 });
  });

  it('CPU: 499 ms is not judged, 500 ms is; ratio 2.5 passes, 2.51 fails with V8 ratios at 2.0', () => {
    const v8 = net(1_000_000, 2_000_000);
    expect(CPU_FLOOR_MS).toBe(500);
    expect(verdict(v8, { maxRatio: 2.2, cpu: { netN: 10, net2N: 499 } })).toMatchObject({ status: 'pass', cpuRatio: null });
    expect(verdict(v8, { maxRatio: 2.2, cpu: { netN: 200, net2N: 500 } })).toMatchObject({ status: 'pass', cpuRatio: 2.5 });
    expect(verdict(v8, { maxRatio: 2.2, cpu: { netN: 1000, net2N: 2510 } })).toMatchObject({ status: 'fail', cause: 'cpu', cpuRatio: 2.51 });
  });

  it('reports a V8 and CPU fail together; a CPU not judged never turns a V8 fail into a pass', () => {
    expect(verdict(net(1_000_000, 4_000_000), { maxRatio: 2.2, cpu: { netN: 100, net2N: 900 } }).cause).toBe('v8+cpu');
    expect(verdict(net(1_000_000, 4_000_000), { maxRatio: 2.2, cpu: { netN: 10, net2N: 20 } })).toMatchObject({ status: 'fail', cause: 'v8', cpuRatio: null });
  });
});

describe('parseArgs', () => {
  it('has defaults (2.2, dist/graph-it.js)', () => {
    const args = parseArgs([]);
    expect(args).toMatchObject({ maxRatio: 2.2, json: false, keep: false });
    expect(args.cli).toBe(path.resolve('dist', 'graph-it.js'));
  });

  it('accepts every option and resolves --cli against the cwd', () => {
    expect(parseArgs(['--language', 'go,rust', '--shape', 'nest', '--n', '60', '--max-ratio', '3', '--cli', 'x/y.js', '--json', '--keep']))
      .toMatchObject({ languages: ['go', 'rust'], shape: 'nest', n: 60, maxRatio: 3, cli: path.resolve('x/y.js'), json: true, keep: true });
  });

  it('rejects --n 49 and 8001, accepts 50 and 8000', () => {
    for (const n of ['49', '8001', '1.5', 'x']) expect(errorOf(() => parseArgs(['--n', n])).message).toContain('--n must be');
    expect(parseArgs(['--n', '50']).n).toBe(50);
    expect(parseArgs(['--n', '8000']).n).toBe(8000);
  });

  it('rejects --max-ratio 1 and 11, an unknown option and a missing value', () => {
    for (const ratio of ['1', '11', 'x']) expect(errorOf(() => parseArgs(['--max-ratio', ratio])).message).toContain('--max-ratio');
    expect(parseArgs(['--max-ratio', '10']).maxRatio).toBe(10);
    expect(errorOf(() => parseArgs(['--nope'])).message).toContain('unknown option --nope');
    expect(errorOf(() => parseArgs(['--shape'])).message).toContain('needs a value');
    expect(errorOf(() => parseArgs(['--shape', '--json'])).message).toContain('needs a value');
  });
});

describe('formatLine', () => {
  const base = { status: 'pass', language: 'go', shape: 'nest', ratio: 2, script: 'a.js', netN: 1_234_567, net2N: 2_469_134, cpuNetN: 10, cpuNet2N: 20 };

  it('prints cpu n/j when not judged and cpu <x.xx> when judged', () => {
    expect(formatLine({ ...base, cpuRatio: null })).toBe('PASS go/nest ratio 2.00 (a.js 1_234_567 -> 2_469_134) cpu n/j (10 -> 20 ms)');
    expect(formatLine({ ...base, status: 'fail', cpuRatio: 3.95 })).toContain('FAIL go/nest ratio 2.00');
    expect(formatLine({ ...base, status: 'fail', cpuRatio: 3.95 })).toContain('cpu 3.95 (10 -> 20 ms)');
    expect(formatLine({ ...base, status: 'no-work', script: '', cpuRatio: null })).toContain('NO-WORK go/nest ratio 2.00 (- ');
  });
});

/** A fixture CLI: behavior chosen by FIXTURE_MODE, argv and cwd written to FIXTURE_OUT. */
const FIXTURE = [
  "const fs = require('node:fs');",
  "const mode = process.env.FIXTURE_MODE || 'ok';",
  "fs.writeFileSync(process.env.FIXTURE_OUT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), pid: process.pid, cov: !!process.env.NODE_V8_COVERAGE, execArgv: process.execArgv }));",
  "function work() { let s = 0; for (let i = 0; i < 1000; i++) s += i; return s; }",
  "work();",
  "if (mode === 'exit1') { process.stderr.write('x'.repeat(1000) + 'LAST-LINE'); process.exit(1); }",
  "if (mode === 'noisy') { process.stderr.write('e'.repeat(5 * 1024 * 1024)); }",
  "if (mode === 'sleep') setInterval(() => {}, 1000);",
  "if (mode === 'nocpu') process.on('exit', () => fs.rmSync(process.env.GRAPH_IT_PROBE_CPU_OUT, { force: true }));",
].join('\n');

describe('measureRun', () => {
  let cli: string;
  let out: string;
  const request = (over: Record<string, unknown> = {}) => ({ cli, command: 'scan', file: 'a.go', text: 'package p\n', root: dir, k: 1, timeoutMs: 30_000, ...over });
  const withMode = async (mode: string, run: () => Promise<unknown>) => {
    process.env.FIXTURE_MODE = mode;
    process.env.FIXTURE_OUT = out;
    try {
      return await run();
    } finally {
      delete process.env.FIXTURE_MODE;
      delete process.env.FIXTURE_OUT;
    }
  };
  beforeEach(() => {
    cli = path.join(dir, 'fixture-cli.cjs');
    out = path.join(dir, 'fixture-out.json');
    writeFileSync(cli, FIXTURE);
  });

  it('review-pr: commits the base, then lib.ts after the change, and reviews HEAD~1..HEAD without the cache (real git, real child)', async () => {
    const lib = renderLib({ libBefore: 'export function foo(a, b?) {}', libAfter: 'export function foo(a) {}' });
    await withMode('ok', () => measureRun(request({ command: 'review-pr', file: 'a.ts', text: 'ignored', files: [['lib.ts', lib.before], ['a.ts', 'foo(1);\n']], libAfter: lib.after })));
    const ws = path.join(dir, 'ws-1');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws, encoding: 'utf8' });
    expect(git('log', '--format=%s').trim().split('\n')).toEqual(['head', 'base']);
    expect(git('show', 'HEAD~1:lib.ts')).toBe(lib.before);
    expect(git('show', 'HEAD:lib.ts')).toBe(lib.after);
    expect(git('status', '--porcelain', '--', 'lib.ts', 'a.ts')).toBe('');
    const { argv } = JSON.parse(readFileSync(out, 'utf8')) as { argv: string[] };
    expect(argv.slice(0, 7)).toEqual(['review-pr', '--base', 'HEAD~1', '--head', 'HEAD', '--no-cache', '-w']);
  }, 60_000);

  it('writes every file of a files request into the workspace (real child)', async () => {
    await withMode('ok', () => measureRun(request({ file: 'u0.go', text: 'ignored', files: [['u0.go', 'package u\n'], ['p0.go', 'package p\n']] })));
    const ws = path.join(dir, 'ws-1');
    expect(readFileSync(path.join(ws, 'u0.go'), 'utf8')).toBe('package u\n');
    expect(readFileSync(path.join(ws, 'p0.go'), 'utf8')).toBe('package p\n');
  }, 60_000);

  it('spawns without a shell, the argv of scan and call-graph, NODE_V8_COVERAGE set, returns counts and a positive CPU (real child)', async () => {
    const scan = (await withMode('ok', () => measureRun(request()))) as { counts: Record<string, number>; cpuMs: number };
    const seen = JSON.parse(readFileSync(out, 'utf8'));
    const ws = path.join(dir, 'ws-1');
    expect(seen.argv).toEqual(['scan', '-w', ws]);
    expect(readFileSync(path.join(ws, 'a.go'), 'utf8')).toBe('package p\n');
    expect(path.basename(seen.cwd)).toBe('ws-1');
    expect(seen.cov).toBe(true);
    expect(scan.cpuMs).toBeGreaterThan(0);
    expect(scan.counts['fixture-cli.cjs']).toBeGreaterThan(1000);
    expect(existsSync(path.join(dir, 'cov-1'))).toBe(false);

    await withMode('ok', () => measureRun(request({ command: 'call-graph', entry: 'run', k: 2 })));
    expect(JSON.parse(readFileSync(out, 'utf8')).argv).toEqual(['tool', 'query_call_graph', '--filePath', 'a.go', '--symbolName', 'run', '--direction', 'callees', '--depth', '1', '-w', path.join(dir, 'ws-2')]);
    expect(JSON.parse(readFileSync(out, 'utf8')).execArgv).toEqual(['-r', CPU_PRELOAD]);
  }, 60_000);

  it('a child that writes no CPU file is a ProbeError', async () => {
    const error = await withMode('nocpu', () => rejection(measureRun(request())));
    expect(error).toBeInstanceOf(ProbeError);
    expect(error.message).toContain('no valid CPU time');
  }, 60_000);

  it('a child exiting 1 is a ProbeError carrying the last 400 chars of stderr, not "no CPU value"', async () => {
    const error = await withMode('exit1', () => rejection(measureRun(request())));
    expect(error).toBeInstanceOf(ProbeError);
    expect(error.message).toContain('LAST-LINE');
    expect(error.message).toContain('exited with 1');
    expect(error.message).not.toContain('CPU');
    expect(error.message.length).toBeLessThan(500);
  }, 60_000);

  it('a child writing 5 MiB on stderr does not throw and a clean exit still counts', async () => {
    const result = (await withMode('noisy', () => measureRun(request()))) as { cpuMs: number };
    expect(result.cpuMs).toBeGreaterThan(0);
  }, 60_000);

  it('a child over timeoutMs is killed and rejects', async () => {
    const error = await withMode('sleep', () => rejection(measureRun(request({ timeoutMs: 700 }))));
    expect(error).toBeInstanceOf(ProbeError);
    expect(error.message).toContain('timed out');
  }, 60_000);

  it('an aborted signal kills a running child and rejects', async () => {
    const controller = new AbortController();
    const running = withMode('sleep', () => rejection(measureRun(request({ signal: controller.signal }))));
    for (let i = 0; i < 100 && !existsSync(out); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    const { pid } = JSON.parse(readFileSync(out, 'utf8'));
    controller.abort();
    expect((await running).message).toBe('interrupted');
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  }, 60_000);

  it('project-links: writes the layout and runs analyze_dependencies on the entry (#958, real child)', async () => {
    await withMode('ok', () => measureRun(request({ command: 'project-links', entry: 'Corpus.sln', file: 'Corpus.sln', text: '', layout: 'projects', size: 3 })));
    const ws = path.join(dir, 'ws-1');
    expect(JSON.parse(readFileSync(out, 'utf8')).argv).toEqual(['tool', 'analyze_dependencies', '--filePath', 'Corpus.sln', '-w', ws]);
    const sln = readFileSync(path.join(ws, 'Corpus.sln'), 'utf8');
    expect(sln.match(/^Project\(/gm)).toHaveLength(3);
    expect(sln).toContain('"src\\p000002\\P000002.csproj"');
    expect(readFileSync(path.join(ws, 'src', 'p000002', 'P000002.csproj'), 'utf8')).toContain('../p000000/P000000.csproj');
    expect(existsSync(path.join(ws, 'src', 'p000002', 'B000002.cs'))).toBe(true);
  }, 60_000);

  it('a missing CLI file is a child failure', async () => {
    const error = await rejection(measureRun(request({ cli: path.join(dir, 'missing.cjs') })));
    expect(error.message).toContain('exited with 1');
  }, 60_000);
});

describe('cpu preload', () => {
  it('writes once from the main thread (workers write nothing) and counts the CPU of a worker busy loop', async () => {
    const script = path.join(dir, 'workers.cjs');
    const log = path.join(dir, 'writes.log');
    const counter = path.join(dir, 'count-writes.cjs');
    const out = path.join(dir, 'cpu-out');
    writeFileSync(counter, [
      "const fs = require('node:fs');",
      'const real = fs.writeFileSync;',
      // paths come from the environment, never spliced into the generated code
      "fs.writeFileSync = function (file, ...rest) { if (file === process.env.GRAPH_IT_PROBE_CPU_OUT) fs.appendFileSync(process.env.WRITES_LOG, 'w\\n'); return real.call(this, file, ...rest); };",
    ].join('\n'));
    writeFileSync(script, [
      "const { Worker, isMainThread } = require('node:worker_threads');",
      "if (isMainThread) { for (let i = 0; i < 2; i++) new Worker(__filename); }",
      // CPU time, not wall time: on a busy machine 300 ms of wall time give less than the 250 ms expected below.
      "else { const start = process.cpuUsage(); while (process.cpuUsage(start).user < 300_000); }",
    ].join('\n'));
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['-r', counter, '-r', CPU_PRELOAD, script], { env: { ...process.env, GRAPH_IT_PROBE_CPU_OUT: out, WRITES_LOG: log }, stdio: 'ignore' });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}`))));
    });
    expect(readFileSync(log, 'utf8')).toBe('w\n');
    expect(Number(readFileSync(out, 'utf8'))).toBeGreaterThanOrEqual(250);
  }, 60_000);

  it('does nothing without GRAPH_IT_PROBE_CPU_OUT', async () => {
    const env = { ...process.env };
    delete env.GRAPH_IT_PROBE_CPU_OUT;
    const script = path.join(dir, 'noop.cjs');
    writeFileSync(script, '');
    const code = await new Promise<number | null>((resolve) => spawn(process.execPath, ['-r', CPU_PRELOAD, script], { env, stdio: 'ignore' }).on('close', resolve));
    expect(code).toBe(0);
  }, 60_000);
});

describe('runProbe', () => {
  const GO = (shapes: unknown[]) => template({}, shapes);
  const tmpRoots = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('graph-it-complexity-')));
  let templates: string;
  beforeEach(() => {
    templates = path.join(dir, 'templates');
    mkdirSync(templates);
  });
  const useTemplate = (shapes: unknown[] = [shape({ unit: 'abc', n: 200 })], name = 'go') => writeFileSync(path.join(templates, `${name}.json`), GO(shapes));
  const linear = async (req: { text: string }) => ({ counts: { 'a.js': req.text.length * 1000 }, cpuMs: 0 });
  const options = (over: Record<string, unknown> = {}) => ({ cli: 'cli.js', maxRatio: 2.2, templatesDir: templates, measure: linear, ...over });

  it('a files shape passes its files, and its first unit file as the query file, to the measure', async () => {
    useTemplate([shape({ kind: 'files', unit: 'unit{i}', peer: 'peer{i}', n: 100, command: 'call-graph', entry: 'run' })]);
    const seen: Array<{ file: string; files: Array<[string, string]> }> = [];
    const report = await runProbe(options({ measure: async (req: { text: string; file: string; files: Array<[string, string]> }) => {
      seen.push({ file: req.file, files: req.files });
      // Work linear in the file count (the joined text grows faster: its ids gain digits).
      return { counts: { 'a.js': req.files.length * 10_000 }, cpuMs: 0 };
    } }));
    expect(report.ok).toBe(true);
    expect(seen.map(({ files }) => files.length)).toEqual([100, 100, 100, 200, 200, 200, 400, 400, 400]);
    expect(seen[CPU_SAMPLES].file).toBe('u0.go');
    expect(seen[CPU_SAMPLES].files[3]).toEqual(['p1.go', 'peer1']);
  });

  it('a linear stub passes with ok true and one result per shape', async () => {
    useTemplate();
    const report = await runProbe(options());
    expect(report).toMatchObject({ ok: true, maxRatio: 2.2, cli: 'cli.js' });
    expect(report.shapes).toHaveLength(1);
    expect(report.shapes[0]).toMatchObject({ language: 'go', shape: 's', n: 200, status: 'pass' });
  });

  it('a stub building a quadratic gives ok false (known quadratic case)', async () => {
    useTemplate();
    const report = await runProbe(options({ measure: async (req: { text: string }) => ({ counts: { 'a.js': req.text.length ** 2 }, cpuMs: 0 }) }));
    expect(report.ok).toBe(false);
    expect(report.shapes[0]).toMatchObject({ status: 'fail', cause: 'v8' });
    expect(report.shapes[0].ratio).toBeGreaterThan(3);
  });

  it('fastest keeps the first run counts and the minimum CPU time', () => {
    expect(fastest([{ counts: { 'a.js': 1 }, cpuMs: 30 }, { counts: { 'a.js': 2 }, cpuMs: 10 }, { counts: { 'a.js': 3 }, cpuMs: 20 }])).toEqual({ counts: { 'a.js': 1 }, cpuMs: 10 });
    expect(fastest([{ counts: {}, cpuMs: 0 }])).toEqual({ counts: {}, cpuMs: 0 });
  });

  it('a load spike on one run of each size does not fail a linear shape', async () => {
    useTemplate();
    let call = 0;
    // Fastest per size: 0, 600, 1200 (linear, ratio 1); each size has one run 10 s slower.
    const cpu = [10_000, 0, 5, 600, 10_600, 610, 1200, 1210, 11_200];
    const report = await runProbe(options({ measure: async (req: { text: string }) => ({ counts: { 'a.js': req.text.length * 1000 }, cpuMs: cpu[call++] }) }));
    expect(call).toBe(3 * CPU_SAMPLES);
    expect(report.shapes[0]).toMatchObject({ status: 'pass', cpuNetN: 600, cpuNet2N: 600, cpuRatio: 1 });
  });

  it('measures again a shape only the CPU time fails, and passes it when the load is gone', async () => {
    useTemplate();
    let call = 0;
    // Every 2N run of the first pass is slow (busy machine); the second pass is linear.
    const cpu = [0, 0, 0, 600, 600, 600, 9000, 9000, 9000, 0, 0, 0, 600, 600, 600, 1200, 1200, 1200];
    const report = await runProbe(options({ measure: async (req: { text: string }) => ({ counts: { 'a.js': req.text.length * 1000 }, cpuMs: cpu[call++] }) }));
    expect(call).toBe(2 * 3 * CPU_SAMPLES);
    expect(report.shapes[0]).toMatchObject({ status: 'pass', cpuRatio: 1 });
  });

  it('linear V8 counts with a quadratic cpuMs fail with cause cpu', async () => {
    useTemplate();
    let call = 0;
    // Three runs per size; one slow run per size (load) never decides: the fastest of the three does.
    const cpu = [50, 0, 9000, 600, 9000, 700, 2400, 2500, 9000];
    const report = await runProbe(options({ measure: async (req: { text: string }) => ({ counts: { 'a.js': req.text.length * 1000 }, cpuMs: cpu[call++ % cpu.length] }) }));
    expect(call).toBe(2 * 3 * CPU_SAMPLES); // measured again, still quadratic
    expect(report.ok).toBe(false);
    // base N/2 = 0, N = 600, 2N = 2400: netN 600, net2N 1800, ratio 3
    expect(report.shapes[0]).toMatchObject({ status: 'fail', cause: 'cpu', cpuNetN: 600, cpuNet2N: 1800, cpuRatio: 3 });
  });

  it('runs the base, N and 2N measures of each shape in sequence, one at a time', async () => {
    useTemplate([shape({ name: 'a', unit: 'abc', n: 100 }), shape({ name: 'b', unit: 'abc', n: 100 })]);
    const sizes: number[] = [];
    let running = 0;
    let overlap = false;
    await runProbe(options({
      measure: async (req: { text: string; k: number }) => {
        overlap ||= running++ > 0;
        sizes.push(req.text.length);
        await new Promise((resolve) => setTimeout(resolve, 5));
        running--;
        return linear(req);
      },
    }));
    expect(sizes).toEqual([150, 150, 150, 300, 300, 300, 600, 600, 600, 150, 150, 150, 300, 300, 300, 600, 600, 600]);
    expect(overlap).toBe(false);
  });

  it('a stub that throws gives a ProbeError, never a pass, and the root is removed', async () => {
    useTemplate();
    const before = tmpRoots();
    const error = await rejection(runProbe(options({ measure: async () => { throw new ProbeError('child failed'); } })));
    expect(error.message).toBe('child failed');
    expect([...tmpRoots()].filter((name) => !before.has(name))).toEqual([]);
  });

  it('filters by language and shape; unknown names and an empty selection are errors', async () => {
    useTemplate([shape({ name: 'a', unit: 'abc', n: 100 }), shape({ name: 'b', unit: 'abc', n: 100 })]);
    writeFileSync(path.join(templates, 'rust.json'), template({ language: 'rust', file: 'a.rs' }, [shape({ name: 'a', unit: 'abc', n: 100 })]));
    expect((await runProbe(options({ shape: 'a' }))).shapes.map((s) => `${s.language}/${s.shape}`)).toEqual(['go/a', 'rust/a']);
    expect((await runProbe(options({ languages: ['rust'] }))).shapes).toHaveLength(1);
    expect((await rejection(runProbe(options({ languages: ['nope'] })))).message).toContain('unknown language nope');
    expect((await rejection(runProbe(options({ shape: 'nope' })))).message).toContain('unknown shape nope');
    expect((await rejection(runProbe(options({ languages: ['rust'], shape: 'b' })))).message).toContain('unknown shape b');
  });

  it('applies --n to every shape, checks it, and rejects an invalid one', async () => {
    useTemplate();
    expect((await runProbe(options({ n: 60 }))).shapes[0].n).toBe(60);
    expect((await rejection(runProbe(options({ n: 49 })))).message).toContain('--n');
  });

  it('a template rule violation is an error before any run and leaves no root', async () => {
    useTemplate([shape({ head: 'h'.repeat(500) })]);
    const before = tmpRoots();
    expect((await rejection(runProbe(options()))).message).toContain('R2');
    expect(tmpRoots()).toEqual(before);
    rmSync(path.join(templates, 'go.json'));
    expect((await rejection(runProbe(options()))).message).toContain('no template');
    expect((await rejection(runProbe(options({ templatesDir: path.join(dir, 'absent') })))).message).toContain('no template');
  });

  it('an exhausted budget gives "total time budget exceeded" and the root is removed', async () => {
    useTemplate();
    const before = tmpRoots();
    const error = await rejection(runProbe(options({ deadlineMs: 0 })));
    expect(error.message).toContain('total time budget exceeded: 0 of 1 shapes done');
    expect([...tmpRoots()].filter((name) => !before.has(name))).toEqual([]);
  });

  it('passes min(120 s, remaining) as the run timeout and the signal to the measure', async () => {
    useTemplate();
    const controller = new AbortController();
    const seen: { timeoutMs: number; signal?: AbortSignal }[] = [];
    await runProbe(options({ signal: controller.signal, measure: async (req: { text: string; timeoutMs: number; signal?: AbortSignal }) => { seen.push(req); return linear(req); } }));
    expect(seen[0].timeoutMs).toBeLessThanOrEqual(120_000);
    expect(seen[0].signal).toBe(controller.signal);
    seen.length = 0;
    await runProbe(options({ deadlineMs: 5_000, measure: async (req: { text: string; timeoutMs: number }) => { seen.push(req as never); return linear(req); } }));
    expect(seen[0].timeoutMs).toBeLessThanOrEqual(5_000);
  });

  it('an abort mid-run rejects with interrupted and the root is gone', async () => {
    useTemplate();
    const controller = new AbortController();
    let root = '';
    let calls = 0;
    const error = await rejection(runProbe(options({
      signal: controller.signal,
      measure: async (req: { text: string; root: string }) => {
        root = req.root;
        if (++calls === 2) controller.abort();
        return linear(req);
      },
    })));
    expect(error.message).toBe('interrupted');
    expect(existsSync(root)).toBe(false);
  });

  it('--keep leaves the root and logs it', async () => {
    useTemplate();
    const lines: string[] = [];
    let root = '';
    await runProbe(options({ keep: true, log: (line: string) => lines.push(line), measure: async (req: { text: string; root: string }) => { root = req.root; return linear(req); } }));
    try {
      expect(existsSync(root)).toBe(true);
      expect(lines).toContain(`kept ${root}`);
      expect(lines[0]).toMatch(/^PASS go\/s ratio/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('main', () => {
  let cli: string;
  beforeEach(() => {
    cli = path.join(dir, 'graph-it.js');
    writeFileSync(cli, '');
    writeFileSync(path.join(dir, 'astWorker.js'), '');
  });
  const report = (ok: boolean) => ({ ok, maxRatio: 2.2, cli, elapsedMs: 1500, shapes: [{ language: 'go', shape: 's', status: ok ? 'pass' : 'fail' }] });
  const capture = async (argv: string[], run: (o: Record<string, unknown>) => Promise<unknown>) => {
    const lines: string[] = [];
    const code = await main(argv, { run, log: (line: string) => lines.push(line) });
    return { code, lines };
  };

  it('returns 0 on a green report with a summary, 1 on a red one', async () => {
    const green = await capture(['--cli', cli], async () => report(true));
    expect(green.code).toBe(0);
    expect(green.lines.at(-1)).toBe('1 shape(s): 1 pass, 0 fail, 0 no-work; 2 s');
    expect((await capture(['--cli', cli], async () => report(false))).code).toBe(1);
  });

  it('--json prints one parseable ComplexityReport and nothing else', async () => {
    const { code, lines } = await capture(['--cli', cli, '--json'], async (o) => {
      (o.log as (line: string) => void)('PASS noise');
      return report(true);
    });
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ ok: true, shapes: [{ language: 'go' }] });
  });

  it('passes the parsed options to runProbe', async () => {
    let seen: Record<string, unknown> = {};
    await capture(['--cli', cli, '--language', 'go', '--shape', 's', '--n', '60', '--max-ratio', '3', '--keep'], async (o) => {
      seen = o;
      return report(true);
    });
    expect(seen).toMatchObject({ cli, maxRatio: 3, languages: ['go'], shape: 's', n: 60, keep: true });
  });

  it('exits 2 on an unknown option, a missing --cli and a missing sibling astWorker.js', async () => {
    const never = async () => report(true);
    expect((await capture(['--bogus'], never)).code).toBe(2);
    expect((await capture(['--cli', path.join(dir, 'missing.js')], never)).code).toBe(2);
    rmSync(path.join(dir, 'astWorker.js'));
    expect((await capture(['--cli', cli], never)).code).toBe(2);
  });

  it('exits 2 on a ProbeError and on any other error of the run', async () => {
    expect((await capture(['--cli', cli], async () => { throw new ProbeError('x'); })).code).toBe(2);
    expect((await capture(['--cli', cli], async () => { throw new Error('y'); })).code).toBe(2);
  });

  it('exits 2 for an unknown --language, an unknown --shape and an empty selection (real runProbe)', async () => {
    for (const argv of [['--language', 'nope'], ['--shape', 'nope'], ['--language', 'go', '--shape', 'chain']]) {
      expect(await main(['--cli', cli, ...argv], { log: () => {} })).toBe(2);
    }
  });

  it('registers SIGINT and SIGTERM handlers, removes them on return, and returns 2 on abort', async () => {
    const before = process.listeners('SIGINT');
    let handler: ((...args: unknown[]) => void) | undefined;
    const code = await main(['--cli', cli], {
      log: () => {},
      run: (o: Record<string, unknown>) => new Promise((_resolve, reject) => {
        handler = process.listeners('SIGINT').find((listener) => !before.includes(listener)) as typeof handler;
        expect(process.listeners('SIGTERM').length).toBeGreaterThan(0);
        (o.signal as AbortSignal).addEventListener('abort', () => reject(new ProbeError('interrupted')));
        handler?.();
      }),
    });
    expect(handler).toBeTypeOf('function');
    expect(code).toBe(2);
    expect(process.listeners('SIGINT')).toEqual(before);
  });
});

describe('dotnet shapes (#958)', () => {
  const dotnet = (over: Record<string, unknown> = {}) => template({ language: 'dotnet', file: 'Corpus.sln' }, [{ name: 'p', kind: 'dotnet', command: 'project-links', layout: 'projects', entry: 'Corpus.sln', n: 100, ...over }]);

  it('accepts a dotnet shape and keeps only its fields', () => {
    expect(parseTemplate(dotnet(), 'dotnet').shapes[0]).toEqual({ name: 'p', kind: 'dotnet', command: 'project-links', layout: 'projects', entry: 'Corpus.sln', n: 100 });
  });

  it('rejects another command, an unknown layout, an entry climbing out and n out of range', () => {
    expect(errorOf(() => parseTemplate(dotnet({ command: 'scan' }), 'dotnet')).message).toContain('runs the project-links command');
    expect(errorOf(() => parseTemplate(dotnet({ layout: 'tree' }), 'dotnet')).message).toContain('layout must be one of files, projects, one-folder, warm-burst');
    expect(errorOf(() => parseTemplate(dotnet({ entry: '../x.sln' }), 'dotnet')).message).toContain('workspace-relative');
    expect(errorOf(() => parseTemplate(dotnet({ n: 49 }), 'dotnet')).message).toContain('n must be');
  });

  it('a project-links command on a source shape is refused', () => {
    expect(errorOf(() => parseTemplate(template({}, [shape({ command: 'project-links' })]), 'go')).message).toContain('project-links needs a dotnet shape');
  });

  it('writes each layout: one-folder shares its files, warm-burst edits every .cs', () => {
    writeDotnetLayout(dir, 'one-folder', 4);
    expect(readdirSync(path.join(dir, 'src')).filter((name) => name.endsWith('.csproj'))).toHaveLength(4);
    expect(readdirSync(path.join(dir, 'src')).filter((name) => name.endsWith('.cs'))).toHaveLength(20);
    const burst = path.join(dir, 'burst');
    writeDotnetLayout(burst, 'warm-burst', 100);
    expect(readdirSync(path.join(burst, 'src')).filter((name) => /^p\d{6}$/.test(name))).toHaveLength(5);
    editDotnetLayout(burst);
    expect(readFileSync(path.join(burst, 'src', 'p000000', 'Core', 'Hub.cs'), 'utf8').endsWith('// edited\n')).toBe(true);
    expect(readFileSync(path.join(burst, 'Corpus.sln'), 'utf8').match(/^Project\(/gm)).toHaveLength(5);
  });
});

describe('templates', () => {
  const files = readdirSync(TEMPLATES).filter((name) => name.endsWith('.json')).sort();
  const loaded = files.map((name) => loadTemplate(path.join(TEMPLATES, name)));

  it('ships the six languages and dotnet, 40 shapes, each passing R1-R3 with nest depth at most 784 levels at 2N', () => {
    expect(loaded.map((t) => t.language)).toEqual(['csharp', 'dotnet', 'go', 'java', 'python', 'rust', 'typescript']);
    expect(loaded.flatMap((t) => t.shapes)).toHaveLength(40);
    for (const t of loaded) {
      for (const s of t.shapes) {
        expect(() => checkInputSize({ ...s, language: t.language }), `${t.language}/${s.name}`).not.toThrow();
        // A nest whose close is blank (C# `binder-dup`) repeats a header n times without nesting anything.
        // A review-pr nest is parsed by the TypeScript walker, whose own depth limit is far above the scan cap.
        if (s.kind === 'nest' && s.command !== 'review-pr' && (s.close ?? '').trim() !== '') expect(2 * s.n).toBeLessThanOrEqual(784);
      }
    }
    expect(loaded.find((t) => t.language === 'typescript')?.shapes.map((s) => s.name)).toEqual(['repeat-distinct', 'nest', 'chain', 'plain', 'homonym-bare', 'rp-nested', 'rp-spaces', 'rp-lt', 'rp-many', 'members-bindings', 'one-line', 'jsdoc-links']);
  });

  it('keeps the shipped names fixed and file names path-free', () => {
    for (const t of loaded) {
      expect(path.basename(t.file)).toBe(t.file);
      expect(t.shapes[0].name).toBe(t.language === 'dotnet' ? 'files' : 'repeat-distinct');
    }
  });
});

describe.runIf(existsSync(path.join(REPO, 'dist', 'graph-it.js')) && existsSync(path.join(REPO, 'dist', 'astWorker.js')))('real build', () => {
  const cli = path.join(REPO, 'dist', 'graph-it.js');
  // The probe runs every size CPU_SAMPLES times; 150 s was sized for one run on the slowest runner (Windows).
  const REAL_BUILD_TIMEOUT_MS = 150_000 * CPU_SAMPLES;

  /**
   * Verdict on V8 counts only: CPU time on a loaded CI runner crosses the 500 ms floor with noisy ratios (go/nest, rust/repeat-distinct
   * failed there, never locally), so the CPU criterion is judged by the prepush `complexity` check, where the probe runs alone.
   */
  const v8Status = (result: { status: string; cause: string | null }) => (result.cause === 'cpu' ? 'pass' : result.status);

  /** Runs a language with the real CLI, recording the counts of every run to find the best script of each shape. */
  async function probeLanguage(language: string, extra: Record<string, unknown> = {}) {
    const runs: Record<string, number>[] = [];
    const report = await runProbe({
      cli, maxRatio: 2.2, languages: [language], ...extra,
      measure: async (req: Parameters<typeof measureRun>[0]) => {
        const result = await measureRun(req);
        runs.push(result.counts);
        return result;
      },
    });
    const bestNet = (index: number) => {
      const [base, atN] = [runs[index * 3 * CPU_SAMPLES], runs[(index * 3 + 1) * CPU_SAMPLES]];
      return Math.max(...Object.entries(atN).map(([script, count]) => count - (base[script] ?? 0)));
    };
    return { report, bestNet };
  }

  it('typescript/repeat-distinct passes at --n 100', async () => {
    const { report } = await probeLanguage('typescript', { shape: 'repeat-distinct', n: 100 });
    expect(report.shapes).toHaveLength(1);
    expect(v8Status(report.shapes[0]), JSON.stringify(report.shapes[0])).toBe('pass');
  }, REAL_BUILD_TIMEOUT_MS);

  // One test per shape: a language of 12 shapes takes about a minute locally, several on a Windows runner.
  const shapes = ['csharp', 'go', 'java', 'python', 'rust', 'typescript'].flatMap((language) =>
    (JSON.parse(readFileSync(path.join(REPO, 'scripts', 'complexity', `${language}.json`), 'utf8')) as { shapes: { name: string }[] }).shapes.map(({ name }) => [language, name]));

  // netN = W(N) - W(N/2) since #958: half of the former W(N) - W(1), so 500_000 asks the same work of each template as 1_000_000 did.
  it.each(shapes)('%s/%s passes on V8 counts at the default n with netN of the best script >= 500_000', async (language, shape) => {
    const { report, bestNet } = await probeLanguage(language, { shape });
    expect(report.shapes).toHaveLength(1);
    expect(v8Status(report.shapes[0]), JSON.stringify(report.shapes[0])).toBe('pass');
    expect(bestNet(0), `${language}/${shape} best netN`).toBeGreaterThanOrEqual(500_000);
  }, REAL_BUILD_TIMEOUT_MS);
});
