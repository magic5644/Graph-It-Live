#!/usr/bin/env node
// Complexity probe (#938): generates a file per language template at sizes 1, N and 2N (or, for a `files` shape,
// N unit files and N peer files), runs the built CLI on each, and fails when the work of 2N is more than 2.2 times the work of N (V8 block coverage counts), or
// when the CPU time grows more than 2.5 times above a 500 ms floor. Tooling only: nothing under src/.
// Exit codes: 0 every shape passed, 1 a shape failed or did no work, 2 invalid use or a run that could not be measured.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateCsharpCorpus, pad, solutionText } from './bench-e2e.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CPU_PRELOAD = path.join(ROOT, 'scripts', 'complexity-cpu.cjs');
const DEFAULT_TEMPLATES = path.join(ROOT, 'scripts', 'complexity');

const KIB = 1024;
const MIB = KIB * KIB;
export const MAX_TEMPLATE_BYTES = 64 * KIB;
export const MAX_FIELD_CHARS = 4096;
export const MAX_INPUT_BYTES = 900 * KIB; // the analyzer refuses a source over 1 MiB
export const MIN_SCRIPT_WORK = 200_000;
export const CPU_FLOOR_MS = 500;
export const CPU_MAX_RATIO = 2.5;
/** Runs per size: the CPU time of a size is the fastest of them (machine load only ever adds time). */
export const CPU_SAMPLES = 3;
export const DEFAULT_MAX_RATIO = 2.2;
const MIN_WORK_RATIO = 1.5; // below this the analyzer refused the input or did nothing
const MAX_COVERAGE_FILES = 64;
const MAX_COVERAGE_FILE = 128 * MIB;
const MAX_COVERAGE_TOTAL = 256 * MIB;
const MAX_STDERR = MIB;
const RUN_TIMEOUT_MS = 120_000;
// About 520 s for the 40 shapes at CPU_SAMPLES runs per size on a recent laptop: the budget only stops a runaway.
const DEADLINE_MS = 1_800_000;

export class ProbeError extends Error {
  exitCode = 2;
  constructor(message) {
    super(message);
    this.name = 'ProbeError';
  }
}

/**
 * @typedef {{ name: string, kind: 'repeat' | 'nest' | 'files', peer?: string, command?: 'scan' | 'call-graph', entry?: string, n: number,
 *   head: string, tail: string, unit: string, separator?: string, core?: string, coreScale?: number,
 *   coreHead?: string, coreTail?: string, close?: string }} ComplexityShape
 * @typedef {{ language: string, file: string, shapes: ComplexityShape[] }} ComplexityTemplate
 * @typedef {Record<string, number>} ScriptCounts
 * @typedef {{ counts: ScriptCounts, cpuMs: number }} MeasureResult
 * @typedef {{ script: string, netN: number, net2N: number }} ScriptNet
 * @typedef {{ status: 'pass' | 'fail' | 'no-work', cause: 'v8' | 'cpu' | 'v8+cpu' | null, ratio: number, script: string,
 *   netN: number, net2N: number, cpuRatio: number | null, cpuNetN: number, cpuNet2N: number }} Verdict
 * @typedef {Verdict & { language: string, shape: string, n: number }} ShapeResult
 * @typedef {{ ok: boolean, maxRatio: number, cli: string, elapsedMs: number, shapes: ShapeResult[] }} ComplexityReport
 * @typedef {{ cli: string, command: 'scan' | 'call-graph' | 'review-pr', entry?: string, file: string, text: string, files?: Array<[string, string]>, libAfter?: string,
 *   root: string, k: number, timeoutMs: number, signal?: AbortSignal, layout?: string, size?: number }} MeasureRequest
 */

const SHAPE_STRINGS = ['head', 'tail', 'unit', 'peer', 'separator', 'core', 'coreHead', 'coreTail', 'close', 'libBefore', 'libAfter', 'importLine'];

function fail(template, shape, message) {
  const where = shape ? `, shape ${shape}` : '';
  throw new ProbeError(`template ${template}${where}: ${message}`);
}

function checkInt(value, min, max, label, template, shape) {
  if (!Number.isInteger(value) || value < min || value > max) fail(template, shape, `${label} must be an integer in ${min}..${max}, got ${JSON.stringify(value)}`);
}

function checkStrings(raw, template, name) {
  for (const key of SHAPE_STRINGS) {
    const value = raw[key];
    if (value !== undefined && (typeof value !== 'string' || value.length > MAX_FIELD_CHARS)) fail(template, name, `${key} must be a string of at most ${MAX_FIELD_CHARS} chars`);
  }
  for (const key of raw.kind === 'files' ? ['unit', 'peer'] : ['head', 'tail', 'unit']) if (typeof raw[key] !== 'string') fail(template, name, `${key} is required`);
  if (raw.kind === 'nest' && (typeof raw.close !== 'string' || raw.close === '')) fail(template, name, 'nest needs a close');
}

function parseShape(raw, template, seen) {
  const name = raw?.name;
  if (typeof name !== 'string' || !/^[a-z0-9-]{1,40}$/.test(name)) fail(template, String(name), 'name must match [a-z0-9-]{1,40}');
  if (seen.has(name)) fail(template, name, 'duplicate shape name');
  seen.add(name);
  if (!['repeat', 'nest', 'files', 'dotnet'].includes(raw.kind)) fail(template, name, 'kind must be "repeat", "nest", "files" or "dotnet"');
  const command = raw.command ?? 'scan';
  if (!['scan', 'call-graph', 'review-pr', 'project-links'].includes(command)) fail(template, name, 'command must be "scan", "call-graph", "review-pr" or "project-links"');
  if (raw.kind === 'dotnet') return parseDotnetShape(raw, template, name, command);
  if (command === 'project-links') fail(template, name, 'project-links needs a dotnet shape');
  if (command === 'call-graph' && (typeof raw.entry !== 'string' || raw.entry === '')) fail(template, name, 'call-graph needs an entry symbol');
  if (command === 'review-pr' && (raw.kind === 'files' || typeof raw.libBefore !== 'string' || typeof raw.libAfter !== 'string')) fail(template, name, 'review-pr needs libBefore and libAfter and a repeat or nest kind');
  if (raw.entry !== undefined && (typeof raw.entry !== 'string' || raw.entry.length > MAX_FIELD_CHARS)) fail(template, name, `entry must be a string of at most ${MAX_FIELD_CHARS} chars`);
  checkInt(raw.n, 50, 8000, 'n', template, name);
  const coreScale = raw.coreScale ?? 0;
  checkInt(coreScale, 0, 16, 'coreScale', template, name);
  checkStrings(raw, template, name);
  return { ...raw, command, head: raw.head ?? '', tail: raw.tail ?? '', peer: raw.peer ?? '', separator: raw.separator ?? '', coreScale, core: raw.core ?? '', coreHead: raw.coreHead ?? '', coreTail: raw.coreTail ?? '', close: raw.close ?? '' };
}

/** .NET workspace layouts of the project-links probe (#958); each is written by `writeDotnetLayout`. */
export const DOTNET_LAYOUTS = ['files', 'projects', 'one-folder', 'warm-burst'];

/** A `dotnet` shape: a generated workspace (no source text), the `project-links` command on its `entry`. */
function parseDotnetShape(raw, template, name, command) {
  if (command !== 'project-links') fail(template, name, 'a dotnet shape runs the project-links command');
  if (!DOTNET_LAYOUTS.includes(raw.layout)) fail(template, name, `layout must be one of ${DOTNET_LAYOUTS.join(', ')}`);
  if (typeof raw.entry !== 'string' || !/^[\w./-]{1,200}$/.test(raw.entry) || raw.entry.includes('..')) fail(template, name, 'entry must be a workspace-relative path');
  checkInt(raw.n, 50, 8000, 'n', template, name);
  return { name, kind: 'dotnet', command, layout: raw.layout, entry: raw.entry, n: raw.n };
}

const CSPROJ = '<Project Sdk="Microsoft.NET.Sdk"></Project>\n';
/** Files of the one-folder layout: every project of the folder compiles all of them (default glob). */
const ONE_FOLDER_FILES = 20;

/**
 * Writes the workspace of a dotnet layout at size n: `files` = n `.cs` in one project (generateCsharpCorpus), `projects`
 * = n projects of two files referencing the first one, listed in a solution (a chain would measure the #898 closure, not the links), `one-folder` = n projects in one folder sharing 20 files,
 * `warm-burst` = n `.cs` in five projects (edited after a first run, see `editDotnetLayout`).
 */
export function writeDotnetLayout(ws, layout, n) {
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
    writeFileSync(path.join(ws, file), text);
  };
  if (layout === 'files') return generateCsharpCorpus(ws, n, { solution: true });
  if (layout === 'warm-burst') return generateCsharpCorpus(ws, n, { projects: 5, solution: true });
  if (layout === 'projects') {
    const files = Array.from({ length: n }, (_, k) => `src/p${pad(k)}/P${pad(k)}.csproj`);
    files.forEach((file, k) => {
      write(file, k === 0 ? CSPROJ : `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../p${pad(0)}/P${pad(0)}.csproj" /></ItemGroup></Project>\n`);
      for (const part of ['A', 'B']) write(`src/p${pad(k)}/${part}${pad(k)}.cs`, `namespace P${pad(k)} { public class ${part}${pad(k)} { } }\n`);
    });
    return write('Corpus.sln', solutionText(files));
  }
  for (let k = 0; k < n; k++) write(`src/P${pad(k)}.csproj`, CSPROJ);
  for (let i = 0; i < ONE_FOLDER_FILES; i++) write(`src/F${i}.cs`, `namespace Shared { public class F${i} { } }\n`);
  return write('Corpus.sln', solutionText(Array.from({ length: n }, (_, k) => `src/P${pad(k)}.csproj`)));
}

/** Rewrites every `.cs` of the workspace with new content (a branch switch): the warm run re-reads them and their projects. */
export function editDotnetLayout(ws) {
  for (const name of readdirSync(ws, { recursive: true }).map(String).filter((file) => file.endsWith('.cs'))) {
    const file = path.join(ws, name);
    writeFileSync(file, `${readFileSync(file, 'utf8')}// edited\n`);
  }
}

/** Parses and validates a template (R1, R5); `stem` is the file name without `.json`. */
export function parseTemplate(text, stem) {
  if (text.length > MAX_TEMPLATE_BYTES) throw new ProbeError(`template ${stem}: over ${MAX_TEMPLATE_BYTES} bytes`);
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new ProbeError(`template ${stem}: invalid JSON (${error.message})`);
  }
  if (raw?.language !== stem || !/^[a-z]{2,20}$/.test(stem)) fail(stem, '', `language must equal the file stem "${stem}"`);
  if (typeof raw.file !== 'string' || !/^\w[\w.-]{0,63}$/.test(raw.file) || raw.file.includes('..') || path.basename(raw.file) !== raw.file) {
    fail(stem, '', 'file must be a basename of [A-Za-z0-9_.-]{1,64}, not starting with a dot');
  }
  if (!Array.isArray(raw.shapes) || raw.shapes.length < 1 || raw.shapes.length > 16) fail(stem, '', 'shapes must hold 1..16 entries');
  const seen = new Set();
  return { language: stem, file: raw.file, shapes: raw.shapes.map((shape) => parseShape(shape, stem, seen)) };
}

/** Reads a template file; the size is checked with stat before the read. */
export function loadTemplate(file) {
  if (statSync(file).size > MAX_TEMPLATE_BYTES) throw new ProbeError(`template ${path.basename(file)}: over ${MAX_TEMPLATE_BYTES} bytes`);
  return parseTemplate(readFileSync(file, 'utf8'), path.basename(file, '.json'));
}

const withIndex = (unit, i) => unit.replaceAll('{i}', String(i));

/** Files of a `files` shape at size n: `unit` in `u{i}<ext>` and `peer` in `p{i}<ext>`, one folder, `ext` taken from `file`. */
export function renderFiles(shape, n, file) {
  const ext = path.extname(file);
  return Array.from({ length: n }, (_, i) => [[`u${i}${ext}`, withIndex(shape.unit, i)], [`p${i}${ext}`, withIndex(shape.peer, i)]]).flat();
}

/** `lib.ts` of a review-pr shape before and after the change; fixed size, so only the consumer grows. */
export const renderLib = (shape) => ({ before: shape.libBefore + '\n', after: shape.libAfter + '\n' });

/** Source text of a shape at size n (the only substitution is `{i}` in `unit` and `peer`); a `files` shape gives its files joined. */
export function renderShape(shape, n) {
  if (shape.kind === 'files') return renderFiles(shape, n, '').map(([, text]) => text).join('');
  const units = Array.from({ length: n }, (_, i) => withIndex(shape.unit, i));
  const separator = shape.separator ?? '';
  if (shape.kind === 'repeat') return shape.head + units.join(separator) + shape.tail;
  const coreCount = shape.coreScale ? shape.coreScale * n : 1;
  const core = Array.from({ length: coreCount }, () => shape.core ?? '').join(separator);
  return shape.head + units.join('') + (shape.coreHead ?? '') + core + (shape.coreTail ?? '') + (shape.close ?? '').repeat(n) + shape.tail;
}

/** Upper bound of the rendered size, computed without building the string (a `{i}` grows to at most 4 digits). */
function estimateBytes(shape, n) {
  // A `files` shape keeps each file constant: its largest file is what the analyzer cap sees.
  if (shape.kind === 'files') return Math.max(...[shape.unit, shape.peer].map((text) => text.length + 4 * (text.split('{i}').length - 1)));
  const fixed = shape.head.length + shape.tail.length + (shape.coreHead ?? '').length + (shape.coreTail ?? '').length;
  const indexed = shape.unit.split('{i}').length - 1;
  const separator = (shape.separator ?? '').length;
  if (shape.kind === 'repeat') return fixed + n * (shape.unit.length + 4 * indexed + separator);
  const coreCount = shape.coreScale ? shape.coreScale * n : 1;
  return fixed + n * (shape.unit.length + 4 * indexed + (shape.close ?? '').length) + coreCount * ((shape.core ?? '').length + separator);
}

/** R3 (2N below the analyzer cap, before any string is built) then R2 (input grows linearly: bytes 2N / bytes N in 1.8..2.2). */
export function checkInputSize(shape, n = shape.n) {
  // A generated .NET workspace has no single input file.
  if (shape.kind === 'dotnet') return;
  if (estimateBytes(shape, 2 * n) > MAX_INPUT_BYTES) fail(shape.language ?? '?', shape.name, `R3: input at 2N=${2 * n} would exceed ${MAX_INPUT_BYTES} bytes`);
  const ratio = renderShape(shape, 2 * n).length / renderShape(shape, n).length;
  if (ratio < 1.8 || ratio > 2.2) fail(shape.language ?? '?', shape.name, `R2: input bytes grow ${ratio.toFixed(2)}x from N to 2N, expected 1.8..2.2 (nest by expression, not by indentation)`);
}

/** The coverage JSON files of one run, within the count and size caps (checked with stat before any read). */
function coverageFiles(dir) {
  const names = readdirSync(dir).filter((name) => name.endsWith('.json'));
  if (names.length > MAX_COVERAGE_FILES) throw new ProbeError(`coverage folder holds ${names.length} files (max ${MAX_COVERAGE_FILES})`);
  const sizes = names.map((name) => statSync(path.join(dir, name)).size);
  const tooBig = sizes.findIndex((size) => size > MAX_COVERAGE_FILE);
  if (tooBig !== -1) throw new ProbeError(`coverage file ${names[tooBig]} is ${sizes[tooBig]} bytes (max ${MAX_COVERAGE_FILE})`);
  const total = sizes.reduce((sum, size) => sum + size, 0);
  if (total > MAX_COVERAGE_TOTAL) throw new ProbeError(`coverage of one run is ${total} bytes (max ${MAX_COVERAGE_TOTAL})`);
  return names.map((name) => path.join(dir, name));
}

const rangeSum = (script) => (script.functions ?? []).reduce((sum, fn) => sum + (fn.ranges ?? []).reduce((acc, range) => acc + range.count, 0), 0);

/** Sums `count` of every range of every function per script basename (calls alone are blind to a loop inside one function). */
export function sumCoverage(dir) {
  const counts = {};
  for (const file of coverageFiles(dir)) {
    let data;
    try {
      data = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new ProbeError(`coverage file ${path.basename(file)} unreadable (${error.message})`);
    }
    for (const script of (data.result ?? []).filter((item) => item.url && !item.url.startsWith('node:'))) {
      const sum = rangeSum(script);
      // shortcut: keyed by basename, so two same-named scripts would merge; the CLI bundle names are distinct, key by path if that changes.
      const base = path.posix.basename(script.url.split('?')[0]);
      if (sum > 0) counts[base] = (counts[base] ?? 0) + sum;
    }
  }
  return counts;
}

/** Work above the base run, per script, never below 0. */
export function netWork(counts, base) {
  return Object.fromEntries(Object.entries(counts).map(([script, count]) => [script, Math.max(0, count - (base[script] ?? 0))]));
}

export function pairNets(netN, net2N) {
  return [...new Set([...Object.keys(netN), ...Object.keys(net2N)])].map((script) => ({ script, netN: netN[script] ?? 0, net2N: net2N[script] ?? 0 }));
}

const round2 = (value) => Math.round(value * 100) / 100;

/** One size's measure from its runs: V8 counts are deterministic (the first run's), the CPU time is the minimum. */
export function fastest(runs) {
  return { counts: runs[0].counts, cpuMs: Math.min(...runs.map((r) => r.cpuMs)) };
}

/** Verdict of one shape: V8 work ratio per considered script, then the CPU criterion; a refused or flat run is `no-work`. */
export function verdict(scripts, { maxRatio, cpu }) {
  const considered = scripts.filter((s) => Math.max(s.netN, s.net2N) >= MIN_SCRIPT_WORK).map((s) => ({ ...s, ratio: s.net2N / Math.max(s.netN, 1) }));
  const worst = considered.reduce((best, s) => (best === null || s.ratio > best.ratio ? s : best), null);
  const cpuJudged = cpu.net2N >= CPU_FLOOR_MS;
  const cpuRatio = cpuJudged ? (cpu.net2N / Math.max(cpu.netN, 1)) : null;
  // Decided on the reported 2-decimal value: real V8 counts are never exactly affine (map growth), and a shown 2.00 must not fail at 2.0.
  const v8Fail = worst !== null && round2(worst.ratio) > maxRatio;
  const cpuFail = cpuRatio !== null && round2(cpuRatio) > CPU_MAX_RATIO;
  const base = {
    ratio: worst ? round2(worst.ratio) : 0, script: worst?.script ?? '', netN: worst?.netN ?? 0, net2N: worst?.net2N ?? 0,
    cpuRatio: cpuRatio === null ? null : round2(cpuRatio), cpuNetN: Math.round(cpu.netN), cpuNet2N: Math.round(cpu.net2N),
  };
  if (v8Fail || cpuFail) return { status: 'fail', cause: [v8Fail && 'v8', cpuFail && 'cpu'].filter(Boolean).join('+'), ...base };
  if (worst === null || worst.ratio < MIN_WORK_RATIO) return { status: 'no-work', cause: null, ...base };
  return { status: 'pass', cause: null, ...base };
}

const tail = (text, max) => (text.length > max ? text.slice(text.length - max) : text);

/** Commits the workspace as the base, then commits `lib.ts` = `libAfter` as the head, so `--base HEAD~1` reviews that change. */
function commitLibChange(ws, libAfter) {
  const git = (...args) => execFileSync(
    'git', ['-c', 'user.name=probe', '-c', 'user.email=probe@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: ws, stdio: 'ignore' }); // NOSONAR: test tooling runs the developer's own git from PATH
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  writeFileSync(path.join(ws, 'lib.ts'), libAfter);
  git('commit', '-q', '-am', 'head');
}

/** Runs the CLI once on a generated file with V8 coverage and the CPU preload; resolves with the work counts and the CPU ms. */
export function measureRun(req) {
  const ws = path.join(req.root, `ws-${req.k}`);
  const cov = path.join(req.root, `cov-${req.k}`);
  const cpuFile = path.join(req.root, `cpu-${req.k}`);
  mkdirSync(ws, { recursive: true });
  writeFileSync(path.join(ws, 'package.json'), '{}');
  if (req.layout) writeDotnetLayout(ws, req.layout, req.size);
  else for (const [name, text] of req.files ?? [[req.file, req.text]]) writeFileSync(path.join(ws, name), text);
  if (req.command === 'review-pr') commitLibChange(ws, req.libAfter);
  if (req.layout === 'warm-burst') {
    // The cold run is not measured: only the warm one after the edits is.
    execFileSync(process.execPath, [req.cli, 'scan', '-w', ws], { cwd: ws, stdio: 'ignore', timeout: req.timeoutMs }); // NOSONAR: the repository's own CLI build
    editDotnetLayout(ws);
  }
  rmSync(cpuFile, { force: true });
  let command = ['scan', '-w', ws];
  if (req.command === 'project-links') command = ['tool', 'analyze_dependencies', '--filePath', req.entry, '-w', ws];
  if (req.command === 'call-graph') command = ['tool', 'query_call_graph', '--filePath', req.file, '--symbolName', req.entry, '--direction', 'callees', '--depth', '1', '-w', ws];
  if (req.command === 'review-pr') command = ['review-pr', '--base', 'HEAD~1', '--head', 'HEAD', '--no-cache', '-w', ws];
  return new Promise((resolve, reject) => {
    let stderr = '';
    let timedOut = false;
    const child = spawn(process.execPath, ['-r', CPU_PRELOAD, req.cli, ...command], {
      cwd: ws,
      env: { ...process.env, NODE_V8_COVERAGE: cov, GRAPH_IT_PROBE_CPU_OUT: cpuFile },
      stdio: ['ignore', 'ignore', 'pipe'],
      signal: req.signal,
      killSignal: 'SIGKILL',
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, req.timeoutMs);
    child.stderr.on('data', (chunk) => {
      stderr = tail(stderr + chunk, MAX_STDERR);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(new ProbeError(error.name === 'AbortError' ? 'interrupted' : `cannot start the CLI: ${error.message}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      try {
        if (timedOut) throw new ProbeError(`run timed out after ${req.timeoutMs} ms`);
        if (code !== 0) throw new ProbeError(`CLI exited with ${code ?? signal}: ${tail(stderr.trim(), 400)}`);
        const cpuMs = existsSync(cpuFile) ? Number(readFileSync(cpuFile, 'utf8')) : Number.NaN;
        if (!Number.isFinite(cpuMs) || cpuMs < 0) throw new ProbeError('the CPU preload wrote no valid CPU time');
        resolve({ counts: existsSync(cov) ? sumCoverage(cov) : {}, cpuMs });
      } catch (error) {
        reject(error);
      } finally {
        rmSync(cov, { recursive: true, force: true });
      }
    });
  });
}

function loadTemplates(dir, languages) {
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')).sort() : [];
  if (files.length === 0) throw new ProbeError(`no template in ${dir}`);
  const templates = files.map((name) => loadTemplate(path.join(dir, name)));
  const unknown = (languages ?? []).filter((language) => !templates.some((t) => t.language === language));
  if (unknown.length > 0) throw new ProbeError(`unknown language ${unknown.join(', ')}. Languages: ${templates.map((t) => t.language).join(', ')}`);
  return languages ? templates.filter((t) => languages.includes(t.language)) : templates;
}

function selectShapes(templates, languages, shape, n) {
  if (n !== undefined) checkInt(n, 50, 8000, '--n', 'options', '');
  const all = templates.flatMap((t) => t.shapes.map((s) => ({ template: t, shape: s })));
  const selected = all.filter(({ shape: s }) => !shape || s.name === shape);
  if (selected.length === 0) throw new ProbeError(`unknown shape ${shape} for language ${languages?.join(',') ?? '*'}`);
  return selected;
}

/** Runs every selected shape at sizes N/2, N and 2N, CPU_SAMPLES times each, sequentially, and returns the report. */
export async function runProbe(options) {
  const { cli, maxRatio, languages, shape, n, keep, templatesDir = DEFAULT_TEMPLATES, deadlineMs = DEADLINE_MS, signal, measure = measureRun, log = () => {} } = options;
  const start = Date.now();
  const selected = selectShapes(loadTemplates(templatesDir, languages), languages, shape, n);
  for (const { template, shape: s } of selected) checkInputSize({ ...s, language: template.language }, n ?? s.n);
  const root = mkdtempSync(path.join(os.tmpdir(), 'graph-it-complexity-'));
  let k = 0;
  const results = [];
  const run = async (template, s, size) => {
    if (signal?.aborted) throw new ProbeError('interrupted');
    const remaining = start + deadlineMs - Date.now();
    if (remaining <= 0) throw new ProbeError(`total time budget exceeded: ${results.length} of ${selected.length} shapes done`);
    k += 1;
    if (s.kind === 'dotnet') return measure({ cli, command: s.command, entry: s.entry, layout: s.layout, size, file: s.entry, text: '', root, k, timeoutMs: Math.min(RUN_TIMEOUT_MS, remaining), signal });
    let files = s.kind === 'files' ? renderFiles(s, size, template.file) : undefined;
    let text = renderShape(s, size);
    let libAfter;
    if (s.command === 'review-pr') {
      const lib = renderLib(s);
      libAfter = lib.after;
      text = (s.importLine || '') + text;
      files = [['lib.ts', lib.before], [template.file, text]];
    }
    // A `files` shape queries its entry in the first unit file.
    const file = files ? files[0][0] : template.file;
    return measure({ cli, command: s.command, entry: s.entry, file, text, files, libAfter, root, k, timeoutMs: Math.min(RUN_TIMEOUT_MS, remaining), signal });
  };
  try {
    for (const { template, shape: s } of selected) {
      const size = n ?? s.n;
      // Successive differences: netN = W(N) - W(N/2), net2N = W(2N) - W(N), so any a + b*n gives exactly 2 whatever the
      // startup cost; a size-1 base sits off that line and made linear work read above 2.
      const sample = async (at) => {
        const runs = [];
        for (let i = 0; i < CPU_SAMPLES; i++) runs.push(await run(template, s, at)); // NOSONAR: sequential on purpose, one child at a time
        return fastest(runs);
      };
      const sampleAll = async () => [
        await sample(Math.max(1, Math.floor(size / 2))), // NOSONAR: sequential on purpose
        await sample(size),
        await sample(2 * size),
      ];
      const judge = ([base, atN, at2N]) => verdict(
        pairNets(netWork(atN.counts, base.counts), netWork(at2N.counts, atN.counts)),
        { maxRatio, cpu: { netN: Math.max(0, atN.cpuMs - base.cpuMs), net2N: Math.max(0, at2N.cpuMs - atN.cpuMs) } });
      const first = await sampleAll(); // NOSONAR: sequential on purpose
      let result = judge(first);
      // CPU time alone also grows when the machine is busy: measure once more, keep the fastest run of each size. Real extra work stays.
      if (result.cause === 'cpu') {
        const again = await sampleAll(); // NOSONAR: sequential on purpose
        result = judge(first.map((runs, i) => fastest([runs, again[i]])));
      }
      results.push({ language: template.language, shape: s.name, n: size, ...result });
      log(formatLine(results.at(-1)));
    }
  } finally {
    if (keep) log(`kept ${root}`);
    else rmSync(root, { recursive: true, force: true, maxRetries: 3 }); // an aborted child may still be exiting
  }
  return { ok: results.every((r) => r.status === 'pass'), maxRatio, cli, elapsedMs: Date.now() - start, shapes: results };
}

const fmt = (value) => Math.round(value).toLocaleString('en-US').replaceAll(',', '_');

export function formatLine(r) {
  const cpu = r.cpuRatio === null ? 'n/j' : r.cpuRatio.toFixed(2);
  return `${r.status.toUpperCase()} ${r.language}/${r.shape} ratio ${r.ratio.toFixed(2)} (${r.script || '-'} ${fmt(r.netN)} -> ${fmt(r.net2N)}) cpu ${cpu} (${r.cpuNetN} -> ${r.cpuNet2N} ms)`;
}

const USAGE = 'Usage: node scripts/complexity-probe.mjs [--language <a,b>] [--shape <name>] [--n <int>] [--max-ratio <num>] [--cli <path>] [--json] [--keep]';

const intIn = (min, max) => (text, name) => {
  const n = Number(text);
  if (!Number.isInteger(n) || n < min || n > max) throw new ProbeError(`${name} must be an integer in ${min}..${max}`);
  return n;
};
const ratioIn = (text, name) => {
  const ratio = Number(text);
  if (!(ratio > 1 && ratio <= 10)) throw new ProbeError(`${name} must be a number in (1, 10]`);
  return ratio;
};
// option -> [parsed key, converter]; an option with a converter takes a value
const OPTIONS = {
  '--language': ['languages', (text) => text.split(',')],
  '--shape': ['shape', (text) => text],
  '--cli': ['cli', (text) => path.resolve(text)],
  '--n': ['n', intIn(50, 8000)],
  '--max-ratio': ['maxRatio', ratioIn],
};

/** Command-line options, validated (a ProbeError, exit 2, on any unknown option or invalid value). */
export function parseArgs(argv) {
  const parsed = { cli: path.resolve('dist', 'graph-it.js'), maxRatio: DEFAULT_MAX_RATIO, json: false, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json' || arg === '--keep') {
      parsed[arg.slice(2)] = true;
    } else if (OPTIONS[arg]) {
      const [key, convert] = OPTIONS[arg];
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new ProbeError(`${arg} needs a value. ${USAGE}`);
      i += 1;
      parsed[key] = convert(argv[i], arg);
    } else throw new ProbeError(`unknown option ${arg}. ${USAGE}`);
  }
  return parsed;
}

/** Runs the probe for `argv`; returns the exit code. The only place that registers signal handlers. */
export async function main(argv, deps = {}) {
  const { run = runProbe, log = console.log } = deps;
  const controller = new AbortController();
  const abort = () => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    const args = parseArgs(argv);
    if (!existsSync(args.cli)) throw new ProbeError(`CLI build missing: ${args.cli} (npm run build first)`);
    const worker = path.join(path.dirname(args.cli), 'astWorker.js');
    if (!existsSync(worker)) throw new ProbeError(`astWorker.js missing next to the CLI: ${worker} (npm run build first)`);
    const report = await run({ cli: args.cli, maxRatio: args.maxRatio, languages: args.languages, shape: args.shape, n: args.n, keep: args.keep, signal: controller.signal, log: args.json ? () => {} : log });
    if (args.json) log(JSON.stringify(report));
    else {
      const count = (status) => report.shapes.filter((r) => r.status === status).length;
      log(`${report.shapes.length} shape(s): ${count('pass')} pass, ${count('fail')} fail, ${count('no-work')} no-work; ${Math.round(report.elapsedMs / 1000)} s`);
    }
    return report.ok ? 0 : 1;
  } catch (error) {
    console.error(error instanceof ProbeError ? error.message : `complexity probe failed: ${error.message}`);
    return 2;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await main(process.argv.slice(2));
}
