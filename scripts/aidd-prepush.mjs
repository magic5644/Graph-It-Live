#!/usr/bin/env node
// Pre-push check of the AIDD "checks" step: replays locally what fails a pull request after the push
// (Review Gate, touched-file coverage, Sonar on every changed file including tests, Windows-illegal
// test file names, Linux E2E for file-event code). Writes a JSON report that "aidd-state done <id> checks"
// requires. Exit codes: 0 every check passed, 1 a check failed, 2 invalid use.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { runRiskGate } = require('../.github/actions/graph-it-review-gate/riskGate.cjs');

export const COVERAGE_MIN = 80;
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Code run on every file event or by the E2E suites: testing.md requires a green e2e-os.yml run on Linux first.
export const E2E_SENSITIVE = [/^src\/extension\//, /^src\/analyzer\/Spider[^/]*\.ts$/, /^src\/analyzer\/spider\//, /[Ww]atcher[^/]*\.ts$/, /^tests\/vscode-e2e\//];
// A C0 control character written as an escape, on a line that builds a path or writes a file: Windows refuses it in a file name.
const WINDOWS_ILLEGAL = /\\(?:x[01][0-9a-fA-F]|u00[01][0-9a-fA-F])/;
const PATH_JOIN = /(?:\bpath\.|(?<![.\w]))(?:join|resolve)\s*\(/;
const FS_WRITE = /\b(?:mkdirSync|mkdir|writeFileSync|writeFile|mkdtempSync|openSync|symlinkSync|renameSync)\s*\(/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SONAR_CONTROL = 'src/zzAiddSonarControl.ts';
// Sonar issues per file content (git blob id): a new round re-analyses only the files it changed.
// shortcut: the key ignores the Sonar rule set version, clear the folder after a sonar CLI update.
const SONAR_CACHE = path.join(os.tmpdir(), 'aidd-prepush-sonar');
// Three known issues (var, loose equality, unused variable): a Sonar run reporting none on it is not trusted.
const SONAR_CONTROL_CODE = "export function zzControl(c: string): number {\n  var r = 0;\n  if (c == 'z') r = 1;\n  const unused = 5;\n  return r;\n}\n";

// git, gh, sonar and npx are developer tools found on the developer's PATH, by design of a local check.
const tool = (command, args, options = {}) => execFileSync(command, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options }); // NOSONAR: S4036, local developer tool
const git = (...args) => tool('git', args).trim();

/** Files changed between the merge base and HEAD, still present. */
export function changedFiles(base) {
  return git('diff', '--name-only', '--diff-filter=ACMR', `${base}...HEAD`).split('\n').filter(Boolean);
}

/** Review Gate threshold of this repository's workflow (`fail-on-risk`). */
export function gateThreshold(workflowText) {
  return /fail-on-risk:\s*['"]?(\w+)/.exec(workflowText)?.[1] ?? '';
}

/** Added lines of a unified diff (`git diff -U0`): file, line number in the new file, text. */
export function addedLines(diffText) {
  const added = [];
  let file = '';
  let line = 0;
  for (const text of diffText.split('\n')) {
    if (text.startsWith('+++ ')) file = text.slice(6);
    else if (text.startsWith('@@')) line = Number(/\+(\d+)/.exec(text)?.[1] ?? 0) - 1;
    else if (text.startsWith('+')) {
      line += 1;
      added.push({ file, line, text: text.slice(1) });
    } else if (!text.startsWith('-')) line += 1;
  }
  return added;
}

/** Lines added in test files that write a Windows-illegal file name. */
export function windowsIllegalLines(diffText) {
  return addedLines(diffText).filter(({ text }) => WINDOWS_ILLEGAL.test(text) && (PATH_JOIN.test(text) || FS_WRITE.test(text))).map(({ file, line }) => `${file}:${line}`);
}

/** Sonar issues on added lines only: the new code SonarCloud judges a pull request on. */
export function newCodeIssues(issues, added) {
  return issues.filter((issue) => added.has(issue.textRange?.startLine ?? issue.startLine));
}

/** Touched source files below the coverage floor, from a vitest json-summary. */
export function coverageFailures(summary, files) {
  return files.flatMap((file) => {
    const entry = Object.entries(summary).find(([key]) => key.replaceAll('\\', '/').endsWith(`/${file}`));
    if (!entry) return [`${file}: no coverage (no test imports it)`];
    const pct = entry[1].lines.pct;
    return pct < COVERAGE_MIN ? [`${file}: ${pct} % lines`] : [];
  });
}

export function needsE2e(files) {
  return files.filter((file) => E2E_SENSITIVE.some((pattern) => pattern.test(file)));
}

function checkReview(base) {
  const threshold = gateThreshold(readFileSync(path.join(ROOT, '.github/workflows/graph-it-review-gate.yml'), 'utf8'));
  const out = execFileSync(process.execPath, ['dist/graph-it.js', 'review-pr', '--base', base, '--depth', '3', '--max-files', '200', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const result = JSON.parse(out);
  const newErrors = String(result.architecture?.newErrors ?? 0);
  const code = runRiskGate(result.risk, threshold, newErrors);
  return { ok: code === 0, detail: `risk ${result.risk} (score ${result.score}), threshold ${threshold}, new architecture errors ${newErrors}` };
}

function checkCoverage(files) {
  const sources = files.filter((file) => file.startsWith('src/') && CODE_FILE.test(file) && !file.endsWith('.d.ts'));
  if (sources.length === 0) return { ok: true, detail: 'no touched source file' };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aidd-coverage-'));
  try {
    const include = sources.flatMap((file) => ['--coverage.include', file]);
    try {
      execFileSync(process.execPath, [path.join(ROOT, 'node_modules/vitest/vitest.mjs'), 'related', ...sources, '--run', '--coverage', '--coverage.reporter=json-summary', `--coverage.reportsDirectory=${dir}`, ...include], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    } catch (error) {
      return { ok: false, detail: `related tests failed: ${String(error.stderr ?? error.message).split('\n').filter(Boolean).slice(-3).join(' | ')}` };
    }
    const failures = coverageFailures(JSON.parse(readFileSync(path.join(dir, 'coverage-summary.json'), 'utf8')), sources);
    return { ok: failures.length === 0, detail: failures.length ? failures.join('; ') : `${sources.length} file(s) at ${COVERAGE_MIN} % lines or more` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sonarLanguage(file) {
  if (file.endsWith('.tsx')) return 'tsx';
  if (file.endsWith('.jsx')) return 'jsx';
  return /\.[cm]?ts$/.test(file) ? 'ts' : 'js';
}

/** A JSON-RPC session with the sonar CLI's MCP server (analysis toolset): `issuesOf(file)` returns its issues, or null. */
function openSonarSession() {
  const child = spawn('sonar', ['run', 'mcp', '--transport', 'stdio', '--toolsets', 'analysis'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'ignore'] }); // NOSONAR: S4036, local developer tool
  const pending = new Map();
  let buffer = '';
  let id = 0;
  const deliver = (line) => {
    try {
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    } catch {
      // not a JSON-RPC line
    }
  };
  child.stdout.on('data', (data) => {
    buffer += data;
    for (let i = buffer.indexOf('\n'); i >= 0; i = buffer.indexOf('\n')) {
      deliver(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const rpc = (method, params) => new Promise((resolve) => {
    id += 1;
    pending.set(id, resolve);
    send({ id, method, params });
  });
  const issuesOf = async (file) => {
    const reply = await rpc('tools/call', { name: 'analyze_code_snippet', arguments: { language: sonarLanguage(file), filePath: file, scope: TEST_FILE.test(file) ? 'TEST' : 'MAIN' } });
    try {
      const parsed = JSON.parse(reply.result?.content?.map((part) => part.text).join('') ?? '');
      return Array.isArray(parsed) ? parsed : (parsed.issues ?? null);
    } catch {
      return null;
    }
  };
  const ready = rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'aidd-prepush', version: '1' } })
    .then(() => send({ method: 'notifications/initialized' }));
  return { ready, issuesOf, close: () => child.kill() };
}

/** Issues of one file, from the per-blob cache or the session (then cached). */
async function cachedIssues(file, issuesOf) {
  const blob = git('rev-parse', 'HEAD:' + file);
  const cached = path.join(SONAR_CACHE, `${blob}-${TEST_FILE.test(file) ? 'test' : 'main'}.json`);
  if (existsSync(cached)) return JSON.parse(readFileSync(cached, 'utf8'));
  const issues = await issuesOf(file);
  if (issues !== null) {
    mkdirSync(SONAR_CACHE, { recursive: true });
    writeFileSync(cached, JSON.stringify(issues));
  }
  return issues;
}

const describeIssue = (file, issue) => `${file}:${issue.textRange?.startLine ?? issue.startLine ?? '?'} ${issue.ruleKey ?? issue.rule} ${issue.primaryMessage ?? issue.message}`;

/** Local Sonar, control file first, every changed code file (tests included), issues on added lines only. */
async function checkSonar(files, base) {
  const targets = files.filter((file) => CODE_FILE.test(file) && !file.endsWith('.d.ts'));
  if (targets.length === 0) return { ok: true, detail: 'no changed code file' };
  try {
    tool('sonar', ['--version'], { stdio: 'ignore' });
  } catch {
    return { ok: false, detail: 'sonar CLI not found: install sonarqube-cli, or pass --skip sonar=<reason>' };
  }
  const addedByFile = new Map();
  for (const { file, line } of addedLines(git('diff', '-U0', `${base}...HEAD`, '--', ...targets))) {
    if (!addedByFile.has(file)) addedByFile.set(file, new Set());
    addedByFile.get(file).add(line);
  }
  writeFileSync(path.join(ROOT, SONAR_CONTROL), SONAR_CONTROL_CODE);
  const session = openSonarSession();
  try {
    await session.ready;
    // Analyzers download on the first run: retry the control until it reports its issues (at most ~3 min).
    let control = null;
    for (let attempt = 0; attempt < 18 && (control?.length ?? 0) === 0; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 10_000)); // NOSONAR: sequential wait for analyzers is intended
      control = await session.issuesOf(SONAR_CONTROL); // NOSONAR: sequential retry is intended
    }
    if ((control?.length ?? 0) === 0) return { ok: false, detail: 'Sonar control file reported no issue: analysis not trusted' };
    const findings = [];
    for (const file of targets) {
      const issues = await cachedIssues(file, session.issuesOf); // NOSONAR: one MCP session answers one call at a time
      if (issues === null) findings.push(`${file}: no analysis result`);
      else findings.push(...newCodeIssues(issues, addedByFile.get(file) ?? new Set()).map((issue) => describeIssue(file, issue)));
    }
    return { ok: findings.length === 0, detail: findings.length ? findings.join('; ') : `${targets.length} file(s), 0 issues on added lines (control: ${control.length} issues)` };
  } finally {
    session.close();
    rmSync(path.join(ROOT, SONAR_CONTROL), { force: true });
  }
}

function checkWindows(base) {
  const lines = windowsIllegalLines(git('diff', '-U0', `${base}...HEAD`, '--', 'tests'));
  return { ok: lines.length === 0, detail: lines.length ? `control character in a test file name (Windows refuses it; use U+202E or [x]): ${lines.join(', ')}` : 'no Windows-illegal test file name' };
}

function checkE2e(files, head) {
  const sensitive = needsE2e(files);
  if (sensitive.length === 0) return { ok: true, detail: 'no file-event or E2E code touched' };
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  const command = `git push -u origin ${branch} && gh workflow run e2e-os.yml --ref ${branch} -f os=ubuntu-latest -f suite='**/**.test.js'`;
  let runs = [];
  try {
    runs = JSON.parse(tool('gh', ['run', 'list', '--workflow', 'e2e-os.yml', '--commit', head, '--json', 'conclusion,status']));
  } catch (error) {
    return { ok: false, detail: `cannot read e2e-os.yml runs (${String(error.message).split('\n')[0]}); touched: ${sensitive.join(', ')}` };
  }
  if (runs.some((run) => run.conclusion === 'success')) return { ok: true, detail: `e2e-os.yml green on ${head.slice(0, 8)}` };
  const state = runs.length ? runs.map((run) => run.conclusion || run.status).join(', ') : 'no run';
  return { ok: false, detail: `${sensitive.length} file-event/E2E file(s) touched (${sensitive.slice(0, 3).join(', ')}); e2e-os.yml on ${head.slice(0, 8)}: ${state}. Run: ${command}` };
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

export async function main(argv) {
  const base = option(argv, '--base') ?? 'origin/main';
  const report = option(argv, '--report');
  const skips = Object.fromEntries(argv.flatMap((arg, i) => (argv[i - 1] === '--skip' ? [arg.split('=')] : [])));
  for (const [name, reason] of Object.entries(skips)) if (!reason) throw new Error(`--skip ${name} needs a reason: --skip ${name}=<reason>`);
  if (git('status', '--porcelain')) throw new Error('Uncommitted changes: commit first, the report is tied to HEAD.');
  if (!existsSync(path.join(ROOT, 'dist/graph-it.js'))) throw new Error('dist/graph-it.js missing: run npm run build first.');
  const head = git('rev-parse', 'HEAD');
  const files = changedFiles(base);
  const checks = {
    review: () => checkReview(base),
    coverage: () => checkCoverage(files),
    sonar: () => checkSonar(files, base),
    windows: () => checkWindows(base),
    e2e: () => checkE2e(files, head),
  };
  const results = {};
  for (const [name, run] of Object.entries(checks)) {
    results[name] = skips[name] ? { ok: true, skipped: skips[name] } : await run(); // NOSONAR: checks run one after another on purpose (CPU-heavy)
    const r = results[name];
    const detail = r.skipped ? 'skipped (' + r.skipped + ')' : r.detail;
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`);
  }
  const ok = Object.values(results).every((r) => r.ok);
  const out = { head, base, at: new Date().toISOString(), ok, checks: results };
  if (report) writeFileSync(report, `${JSON.stringify(out, null, 2)}\n`);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    process.exitCode = (await main(process.argv.slice(2))).ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
