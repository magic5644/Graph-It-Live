#!/usr/bin/env node
// Pre-push check of the AIDD "checks" step: replays locally what fails a pull request after the push
// (layer isolation and architecture rules, private names, Review Gate, the whole unit suite, touched-file coverage, Sonar on every changed file including tests, duplicated new lines, Windows-illegal
// test file names, Linux E2E for file-event code). Writes a JSON report that "aidd-state done <id> checks"
// requires. Exit codes: 0 every check passed, 1 a check failed, 2 invalid use.
// --only <checks> runs a subset on a dirty tree, without a report. --handback runs every check on the
// working tree as a developer hands it back (E2E as local suites instead of the Linux run) and writes the
// report "aidd-state done <id> implement" requires, tied to that tree. Coverage, Sonar and Windows read the
// working tree, untracked files included; review (graph-it review-pr) sees uncommitted changes to tracked
// files only: "git add -N" a new file for it to count.
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { DEFAULT_MAX_RATIO, runProbe } from './complexity-probe.mjs';
import { withLock } from './aidd-lock.mjs';
import { CLOUD_SKIPS, PREPUSH_CHECKS, isCloud, worktreeTree } from './aidd-state.mjs';
import { duplicatedBlocks, duplicationResult } from './duplication.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { runRiskGate } = require('../.github/actions/graph-it-review-gate/riskGate.cjs');

export const COVERAGE_MIN = 80;
// Worker-thread entry files: V8 coverage of the test process never sees them, real-worker tests cover their behaviour.
export const WORKER_ENTRIES = ['src/analyzer/ast/AstWorker.ts', 'src/analyzer/IndexerWorker.ts'];
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Code run on every file event or by the E2E suites, and tests/fixtures (the E2E workspace: a file there changes
// what the suites count): testing.md requires a green e2e-os.yml run on Linux first.
export const E2E_SENSITIVE = [/^src\/extension\//, /^src\/analyzer\/Spider[^/]*\.ts$/, /^src\/analyzer\/spider\//, /[Ww]atcher[^/]*\.ts$/, /^tests\/vscode-e2e\//, /^tests\/fixtures\//];
// A C0 control character written as an escape, on a line that builds a path or writes a file: Windows refuses it in a file name.
const WINDOWS_ILLEGAL = /\\(?:x[01][0-9a-fA-F]|u00[01][0-9a-fA-F])/;
const PATH_JOIN = /(?:\bpath\.|(?<![.\w]))(?:join|resolve)\s*\(/;
const FS_WRITE = /\b(?:mkdirSync|mkdir|writeFileSync|writeFile|mkdtempSync|openSync|symlinkSync|renameSync)\s*\(/;
// Bidirectional controls reorder how a line reads (Sonar S6389, Trojan Source): write them as escapes.
const BIDI = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
// A test root turned posix by hand keeps an upper-case drive letter, unlike the normalizePath()'d paths the code stores:
// the rows never match on Windows (912, 924). A leak check (".not." assertion) is exempt; "// windows-ok" marks another deliberate use.
const HAND_POSIX_ROOT = /\b\w*(?:root|dir|tmp)\w*(?:\(\))?\.replaceAll\(\s*(["'])\\\\\1\s*,\s*(["'])\/\2\s*\)/i;
// realpathSync keeps the short temp names of Windows (RUNNER~1), which a file watcher reports in full: only .native expands them.
const SHORT_TEMP_ROOT = /\brealpathSync\(\s*(?:\w+\.)?mkdtempSync\(/;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const SONAR_CONTROL = 'src/zzAiddSonarControl.ts';
const SONAR_SCRATCH = /(?:^|\/)zzAiddSonar[^/]*$/;
// Sonar issues per file content (git blob id): a new round re-analyses only the files it changed.
// shortcut: the key ignores the Sonar rule set version, clear the folder after a sonar CLI update.
const SONAR_CACHE = path.join(os.tmpdir(), 'aidd-prepush-sonar');
// Three known issues (var, loose equality, unused variable): a Sonar run reporting none on it is not trusted.
const SONAR_CONTROL_CODE = "export function zzControl(c: string): number {\n  var r = 0;\n  if (c == 'z') r = 1;\n  const unused = 5;\n  return r;\n}\n";

// git, gh, sonar and npx are developer tools found on the developer's PATH, by design of a local check.
const tool = (command, args, options = {}) => execFileSync(command, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options }); // NOSONAR: S4036, local developer tool
const git = (...args) => tool('git', args).trim();

/** Files changed since the merge base and still present, uncommitted and untracked ones included (--only runs on a dirty tree). */
export function changedFiles(base) {
  const changed = git('diff', '--name-only', '--diff-filter=ACMR', git('merge-base', base, 'HEAD'));
  const untracked = git('ls-files', '--others', '--exclude-standard');
  // Never this script's own Sonar scratch files, should a killed run leave one behind.
  return [...new Set(`${changed}\n${untracked}`.split('\n').filter((file) => file && !SONAR_SCRATCH.test(file)))];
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

/** Lines added in test files that turn a root or temp folder posix by hand instead of normalizePath(). */
export function handPosixRootLines(diffText) {
  return addedLines(diffText).filter(({ text }) => HAND_POSIX_ROOT.test(text) && !text.includes('.not.') && !text.includes('windows-ok')).map(({ file, line }) => `${file}:${line}`);
}

/** Added lines that hold a raw bidirectional control character. */
export function bidiLines(diffText) {
  return addedLines(diffText).filter(({ text }) => BIDI.test(text)).map(({ file, line }) => `${file}:${line}`);
}

const issueLine = (issue) => issue.textRange?.startLine ?? issue.startLine;
const issueKey = (issue, lines) => `${issue.ruleKey ?? issue.rule}\u0000${(lines[issueLine(issue) - 1] ?? '').trim()}`;

/**
 * Issues of the changed file that its base version did not have, matched by rule and line text, as
 * SonarCloud tracks them. Unlike an added-lines filter, this keeps an issue raised on an unchanged line
 * by added code, such as S3776 on the name of a function whose body grew.
 */
export function newIssues(headIssues, headText, baseIssues, baseText) {
  const baseLines = baseText.split('\n');
  const left = new Map();
  for (const issue of baseIssues) {
    const key = issueKey(issue, baseLines);
    left.set(key, (left.get(key) ?? 0) + 1);
  }
  const headLines = headText.split('\n');
  return headIssues.filter((issue) => {
    const key = issueKey(issue, headLines);
    const count = left.get(key) ?? 0;
    if (count > 0) left.set(key, count - 1);
    return count === 0;
  });
}

/** Line coverage of each touched source file, from a vitest json-summary: null when no test imports it. */
export function coverageByFile(summary, files) {
  return Object.fromEntries(files.map((file) => {
    if (WORKER_ENTRIES.includes(file)) return [file, 'not measured'];
    const entry = Object.entries(summary).find(([key]) => key.replaceAll('\\', '/').endsWith(`/${file}`));
    return [file, entry ? entry[1].lines.pct : null];
  }));
}

/** Touched source files below the coverage floor. */
export function coverageFailures(summary, files) {
  return Object.entries(coverageByFile(summary, files)).flatMap(([file, pct]) => {
    if (pct === null) return [`${file}: no coverage (no test imports it)`];
    return pct < COVERAGE_MIN ? [`${file}: ${pct} % lines`] : []; // a text ("not measured", "Unknown" for a file without code) is never below
  });
}

export function needsE2e(files) {
  return files.filter((file) => E2E_SENSITIVE.some((pattern) => pattern.test(file)));
}

/** Layer isolation (no vscode import in the Node.js-only layers) and graph-it check-architecture: 0 violations, 0 unmatched files. */
export function layersResult(gate, architecture) {
  const problems = [];
  if (!gate.ok) problems.push(`${gate.output}${gate.errors ?? ''}`.trim().split('\n').slice(0, 4).join(' | '));
  const totals = architecture?.totals;
  if (!totals) problems.push('check-architecture gave no result');
  else {
    if (!architecture.passed || totals.newErrors > 0) problems.push(`check-architecture: ${totals.newErrors} new error(s), ${totals.violations} violation(s)`);
    if (totals.unmatchedFiles > 0) problems.push(`${totals.unmatchedFiles} file(s) match no element of graphit.architecture.json: ${(architecture.unmatchedFiles ?? []).slice(0, 5).join(', ')}`);
  }
  return { ok: problems.length === 0, detail: problems.length ? problems.join('; ') : `no vscode import in src/analyzer or src/mcp; architecture: 0 violations, 0 unmatched of ${totals.files} files` };
}

const runQuiet = (command, args) => {
  try {
    return { ok: true, output: execFileSync(command, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }) }; // NOSONAR: S4036, local developer tool
  } catch (error) {
    return { ok: false, output: String(error.stdout ?? ''), errors: String(error.stderr ?? error.message) };
  }
};

function checkLayers() {
  const gate = runQuiet('bash', ['scripts/aidd-gate-check.sh']);
  const architecture = runQuiet(process.execPath, ['dist/graph-it.js', 'check-architecture', '--format', 'json']);
  let parsed = null;
  try {
    parsed = JSON.parse(architecture.output);
  } catch {
    // reported below as "no result"
  }
  return layersResult(gate, parsed);
}

// Local, git-ignored list of names that must never reach this public repository (private corpora, customers).
export const DENYLIST = '.claude/private-denylist.txt';

/** Terms of the denylist: one per line, "#" comments and blank lines ignored. */
export function denylistTerms(text) {
  return text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
}

/** "file:line" of every line holding a denied term (case-insensitive); the term itself is never printed. */
export function privateHits(terms, sources) {
  const lowered = terms.map((term) => term.toLowerCase());
  return sources.flatMap(({ name, text }) => text.split('\n').flatMap((line, i) => (lowered.some((term) => line.toLowerCase().includes(term)) ? [`${name}:${i + 1}`] : [])));
}

function checkPrivate(files, base) {
  let terms;
  try {
    terms = denylistTerms(readFileSync(path.join(ROOT, DENYLIST), 'utf8'));
  } catch {
    return { ok: false, detail: `${DENYLIST} missing: list the private names that must never be committed, one per line (a file with only "#" comments states there are none)` };
  }
  if (terms.length === 0) return { ok: true, detail: `${DENYLIST} lists no name` };
  const sources = files.filter((file) => file !== DENYLIST && existsSync(path.join(ROOT, file))).map((file) => ({ name: file, text: readFileSync(path.join(ROOT, file), 'utf8') }));
  sources.push({ name: 'commit messages', text: git('log', '--format=%B', `${git('merge-base', base, 'HEAD')}..HEAD`) });
  const hits = privateHits(terms, sources);
  if (hits.length === 0) return { ok: true, detail: `${terms.length} private name(s), none in ${sources.length - 1} changed file(s) or the commit messages` };
  const more = hits.length > 10 ? ` (+${hits.length - 10})` : '';
  return { ok: false, detail: `private name in ${hits.slice(0, 10).join(', ')}${more}: rewrite it neutrally` };
}

function checkReview(base) {
  const threshold = gateThreshold(readFileSync(path.join(ROOT, '.github/workflows/graph-it-review-gate.yml'), 'utf8'));
  const out = execFileSync(process.execPath, ['dist/graph-it.js', 'review-pr', '--base', base, '--depth', '3', '--max-files', '200', '--format', 'json'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const result = JSON.parse(out);
  const newErrors = String(result.architecture?.newErrors ?? 0);
  const code = runRiskGate(result.risk, threshold, newErrors);
  return { ok: code === 0, detail: `risk ${result.risk} (score ${result.score}), threshold ${threshold}, new architecture errors ${newErrors}` };
}

const touchedSources = (files) => files.filter((file) => file.startsWith('src/') && CODE_FILE.test(file) && !file.endsWith('.d.ts'));

/** A change only in text (docs, prompts, workflows) cannot break a unit test; .claude counts, a test reads it. */
export const needsTests = (files) => files.some((file) => /^(?:src|tests|scripts|resources|\.claude|\.github\/actions)\//.test(file) || /^[^/]+\.(?:json|[cm]?[jt]s)$/.test(file));

/** Vitest with the coverage of the touched sources: { error, summary }, one of them set (summary null without sources). */
function runVitest(args, sources) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aidd-coverage-'));
  const coverage = sources.length === 0 ? [] : ['--coverage', '--coverage.reporter=json-summary', `--coverage.reportsDirectory=${dir}`, ...sources.flatMap((file) => ['--coverage.include', file])];
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'node_modules/vitest/vitest.mjs'), ...args, '--run', ...coverage], { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
    return { summary: coverage.length > 0 ? JSON.parse(readFileSync(path.join(dir, 'coverage-summary.json'), 'utf8')) : null };
  } catch (error) {
    return { error: vitestFailure(String(error.stderr ?? error.message)) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The failed tests of a Vitest error output, else its last lines. */
export function vitestFailure(stderr) {
  const lines = stripVTControlCharacters(stderr).split('\n').map((line) => line.trim()).filter(Boolean);
  const failed = [...new Set(lines.filter((line) => line.startsWith('FAIL ')))];
  return (failed.length > 0 ? failed.slice(0, 5) : lines.slice(-3)).join(' | ');
}

/** The whole unit suite, on this machine: the CI does not block on macOS, so this run is what covers it. */
export function checkTests(files, vitest = runVitest, deleted = []) {
  if (!needsTests([...files, ...deleted])) return { ok: true, detail: 'no code, test or configuration touched' };
  const { error, summary } = vitest([], touchedSources(files));
  return error ? { ok: false, detail: `unit suite failed: ${error}` } : { ok: true, detail: 'whole unit suite', summary };
}

/** True when `vitest related` reaches every change: a source or a test file. Scripts, prompts, fixtures and configuration are read or spawned, not imported. */
export const relatedTestsSuffice = (files) => files.every((file) => !needsTests([file]) || TEST_FILE.test(file) || touchedSources([file]).length > 0);

/** The skips a run honours: `tests` only when the related tests reach the whole change, deletions included, or when the pull request runs the suite. */
export function effectiveSkips(skips, files, deleted) {
  if (!skips.tests || skips.tests === CLOUD_SKIPS.tests || (relatedTestsSuffice(files) && !needsTests(deleted))) return skips;
  console.log('--skip tests ignored: the related tests cannot reach the whole change, the whole suite runs.');
  return Object.fromEntries(Object.entries(skips).filter(([name]) => name !== 'tests'));
}

/** suite: the result of checkTests when it ran, so its coverage is not measured twice; without it, the related tests and the touched test files run. */
export function checkCoverage(files, suite, vitest = runVitest) {
  const sources = touchedSources(files);
  const related = [...sources, ...files.filter((file) => TEST_FILE.test(file) && !sources.includes(file) && !file.startsWith('tests/vscode-e2e/'))];
  if (related.length === 0 || (suite && sources.length === 0)) return { ok: true, detail: 'no touched source file' };
  const { error, summary } = suite?.summary ? suite : vitest(['related', ...related], sources);
  if (error) return { ok: false, detail: `related tests failed: ${error}` };
  if (sources.length === 0) return { ok: true, detail: 'touched tests pass, no touched source file' };
  const byFile = coverageByFile(summary, sources);
  const failures = coverageFailures(summary, sources);
  const [lowest] = Object.entries(byFile).filter(([, pct]) => typeof pct === 'number').sort((a, b) => a[1] - b[1]);
  const lowestText = lowest ? `, lowest ${lowest[0]} ${lowest[1]} %` : '';
  const passed = `${sources.length} file(s) at ${COVERAGE_MIN} % lines or more${lowestText}`;
  return { ok: failures.length === 0, detail: failures.length ? failures.join('; ') : passed, files: byFile };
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

/** Issues of one file content, from the per-blob cache or the session (then cached). */
async function cachedIssues(file, blob, issuesOf) {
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

/** Issues of the base version of a file, analysed from a sibling copy (same folder, language and scope). */
async function baseIssues(file, mergeBase, issuesOf) {
  const blob = git('rev-parse', `${mergeBase}:${file}`);
  const copy = path.join(path.dirname(file), `zzAiddSonarBase-${path.basename(file)}`);
  const cached = await cachedIssues(copy, blob, async () => {
    writeFileSync(path.join(ROOT, copy), tool('git', ['cat-file', 'blob', blob]));
    try {
      return await issuesOf(copy);
    } finally {
      rmSync(path.join(ROOT, copy), { force: true });
    }
  });
  return cached === null ? null : { issues: cached, text: tool('git', ['cat-file', 'blob', blob]) };
}

/** New issues of one changed file, as described findings. */
async function fileFindings(file, { mergeBase, inBase, added }, issuesOf) {
  const issues = await cachedIssues(file, git('hash-object', file), issuesOf);
  // Analysing the base version costs 20-35 s a file: only when an issue sits outside the added lines.
  const needsBase = inBase && issues?.some((issue) => !added.has(issueLine(issue)));
  const before = needsBase ? await baseIssues(file, mergeBase, issuesOf) : { issues: [], text: '' };
  if (issues === null || before === null) return [`${file}: no analysis result`];
  return newIssues(issues, readFileSync(path.join(ROOT, file), 'utf8'), before.issues, before.text).map((issue) => describeIssue(file, issue));
}

/** Local Sonar, control file first, every changed code file (tests included) as on disk, issues its base version did not have. */
async function checkSonar(files, base) {
  const targets = files.filter((file) => CODE_FILE.test(file) && !file.endsWith('.d.ts'));
  if (targets.length === 0) return { ok: true, detail: 'no changed code file' };
  try {
    tool('sonar', ['--version'], { stdio: 'ignore' });
  } catch {
    return { ok: false, detail: 'sonar CLI not found: install sonarqube-cli, or pass --skip sonar=<reason>' };
  }
  const mergeBase = git('merge-base', base, 'HEAD');
  const inBase = new Set(git('ls-tree', '-r', '--name-only', mergeBase, '--', ...targets).split('\n').filter(Boolean));
  const addedByFile = new Map();
  for (const { file, line } of addedLines(git('diff', '-U0', mergeBase, '--', ...targets))) {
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
      findings.push(...(await fileFindings(file, { mergeBase, inBase: inBase.has(file), added: addedByFile.get(file) ?? new Set() }, session.issuesOf))); // NOSONAR: one MCP session answers one call at a time
    }
    return { ok: findings.length === 0, detail: findings.length ? findings.join('; ') : `${targets.length} file(s), 0 new issues against ${mergeBase.slice(0, 8)} (control: ${control.length} issues)` };
  } finally {
    session.close();
    rmSync(path.join(ROOT, SONAR_CONTROL), { force: true });
  }
}

/** What SonarCloud scans for copies: it reports on scripts/ too, whatever sonar-project.properties says. */
const isDuplicationScanned = (file) => /^(?:src|tests|scripts)\//.test(file) && !file.startsWith('tests/fixtures/') && CODE_FILE.test(file);

function checkDuplication(files, base) {
  const changed = files.filter((file) => isDuplicationScanned(file));
  if (changed.length === 0) return { ok: true, detail: 'no changed code file' };
  const scanned = new Set([...git('ls-files').split('\n').filter((file) => isDuplicationScanned(file)), ...changed].filter((file) => existsSync(path.join(ROOT, file))));
  const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');
  const untracked = git('ls-files', '--others', '--exclude-standard').split('\n').filter((file) => changed.includes(file));
  const added = [
    ...addedLines(git('diff', '-U0', git('merge-base', base, 'HEAD'), '--', ...changed)),
    ...untracked.flatMap((file) => read(file).trimEnd().split('\n').map((_, i) => ({ file, line: i + 1 }))),
  ];
  return duplicationResult(duplicatedBlocks(new Map([...scanned].map((file) => [file, read(file)])), changed), added);
}

/** Lines added in test files that create a temp root under its short Windows name. */
export function shortTempRootLines(diffText) {
  return addedLines(diffText).filter(({ text }) => SHORT_TEMP_ROOT.test(text) && !text.includes('windows-ok')).map(({ file, line }) => `${file}:${line}`);
}

function checkWindows(base) {
  // Against the working tree, so an --only run on a dirty tree sees uncommitted lines too.
  const diff = git('diff', '-U0', git('merge-base', base, 'HEAD'), '--', 'tests');
  const illegal = windowsIllegalLines(diff);
  const roots = handPosixRootLines(diff);
  const short = shortTempRootLines(diff);
  const problems = [
    ...(illegal.length ? [`control character in a test file name (Windows refuses it; use U+202E or [x]): ${illegal.join(', ')}`] : []),
    ...(roots.length ? [`test root made posix by hand (drive-letter case differs on Windows; use normalizePath(), or mark // windows-ok): ${roots.join(', ')}`] : []),
    ...(short.length ? [`temp root under its short Windows name (use realpathSync.native, or mark // windows-ok): ${short.join(', ')}`] : []),
  ];
  return { ok: problems.length === 0, detail: problems.length ? problems.join('; ') : 'no Windows-illegal test file name, hand-made posix root or short temp root' };
}

function checkBidi(base) {
  const lines = bidiLines(git('diff', '-U0', git('merge-base', base, 'HEAD')));
  return { ok: lines.length === 0, detail: lines.length ? `raw bidirectional character (Sonar S6389; write it as an escape): ${lines.join(', ')}` : 'no raw bidirectional character' };
}

const SUITE_FILE = /^tests\/vscode-e2e\/suite\/([\w-]+)\.test\.ts$/;

/**
 * `E2E_SUITE_GLOB` for a hand-back that only touched suites: those suites plus the layout-sensitive
 * architectureView one (testing.md). null = every suite: any other file (extension, Spider, watcher,
 * runner, helper, separate-launch suite) can break any suite.
 */
export function e2eSuiteGlob(sensitive) {
  const names = sensitive.map((file) => SUITE_FILE.exec(file)?.[1]);
  if (names.length === 0 || names.includes(undefined)) return null;
  return `suite/@(${[...new Set([...names, 'architectureView'])].join('|')}).test.js`;
}

/** The local VS Code E2E suites, for a hand-back: the Linux run needs a pushed commit. */
function localE2e(sensitive) {
  const suites = e2eSuiteGlob(sensitive);
  const scope = suites ? `scoped to ${suites}` : 'every suite';
  try {
    tool('npm', ['run', 'test:vscode'], { stdio: ['ignore', 'ignore', 'pipe'], env: suites ? { ...process.env, E2E_SUITE_GLOB: suites } : process.env });
    return { ok: true, detail: `local VS Code E2E suites green, ${scope} (${sensitive.length} file-event/E2E file(s) touched)` };
  } catch (error) {
    return { ok: false, detail: `local VS Code E2E suites failed: ${String(error.stderr ?? error.message).split('\n').filter(Boolean).slice(-3).join(' | ')}` };
  }
}

function checkE2e(files, head, handback) {
  const sensitive = needsE2e(files);
  if (sensitive.length === 0) return { ok: true, detail: 'no file-event or E2E code touched' };
  if (handback) return localE2e(sensitive);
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

// Analyzer code that never reads source text: it renders, groups or stores results.
const NO_PARSING = /^src\/analyzer\/(?:(?:community|export|llm|stats)\/|BranchWatchAnalyzer\.ts$)/;
// Used by `review-pr` only, whose shapes are all in the TypeScript template.
const REVIEW_ONLY = 'src/analyzer/ReviewGateAnalyzer.ts';

/**
 * What the complexity probe measures for a change: `null` = nothing (no analyzer file that reads source text), else the
 * `runProbe` languages, `undefined` = all of them. A deletion-only change skips (changedFiles drops deleted files).
 */
export function complexityScope(files) {
  const parsing = files.filter((file) => file.startsWith('src/analyzer/') && !NO_PARSING.test(file));
  if (parsing.length === 0) return null;
  return { languages: parsing.every((file) => file === REVIEW_ONLY) ? ['typescript'] : undefined };
}

/** Newest mtime (ms) of the regular files under `dir`, symlinks not followed; 0 when there is none. */
export function newestMtimeMs(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtimeMs(full));
    else if (entry.isFile()) newest = Math.max(newest, lstatSync(full).mtimeMs);
  }
  return newest;
}

/** The probe measures the build: stale when a dist file is missing or older than the newest file of src/ (a false stale only forces a rebuild). */
export function staleBuild(srcNewestMs, distMs) {
  const times = [distMs.graphIt, distMs.astWorker];
  if (times.includes(null) || srcNewestMs > Math.min(...times)) return { ok: false, detail: 'dist/graph-it.js or dist/astWorker.js is older than src/ (or missing): npm run build first' };
  return { ok: true, detail: '' };
}

/** Prepush entry of a probe report: ok with the shape count and the worst ratio, else the first 3 failing shapes and the rerun command. */
export function complexityResult(report) {
  if (report.ok) return { ok: true, detail: `${report.shapes.length} shape(s), max ratio ${Math.max(0, ...report.shapes.map((s) => s.ratio)).toFixed(2)}` };
  const failing = report.shapes.filter((s) => s.status !== 'pass');
  const describe = (s) => {
    const v8 = s.cause === 'cpu' ? '' : ` ratio ${s.ratio.toFixed(2)}`;
    const cpu = s.cause?.includes('cpu') ? ` cpu ${s.cpuRatio?.toFixed(2)}` : '';
    return `${s.language}/${s.shape}${s.status === 'no-work' ? ' no-work' : ''}${v8}${cpu}`;
  };
  const first = failing[0];
  return { ok: false, detail: `${failing.slice(0, 3).map(describe).join(', ')}. Rerun: node scripts/complexity-probe.mjs --language ${first.language} --shape ${first.shape}` };
}

const statMtimeMs = (file) => (existsSync(file) ? lstatSync(file).mtimeMs : null);

/** Complexity probe when code that reads source text changed, see `complexityScope` (the key is always written); a thrown error is a failed check, never a pass. */
export async function checkComplexity(files, deps = {}) {
  const { run = runProbe, newest = newestMtimeMs, mtime = statMtimeMs } = deps;
  const scope = complexityScope(files);
  if (!scope) return { ok: true, detail: 'no analyzer file that reads source text touched' };
  const stale = staleBuild(newest(path.join(ROOT, 'src')), { graphIt: mtime(path.join(ROOT, 'dist', 'graph-it.js')), astWorker: mtime(path.join(ROOT, 'dist', 'astWorker.js')) });
  if (!stale.ok) return stale;
  try {
    return complexityResult(await run({ ...scope, maxRatio: DEFAULT_MAX_RATIO, cli: path.join(ROOT, 'dist', 'graph-it.js') }));
  } catch (error) {
    return { ok: false, detail: error.message };
  }
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

/** Command-line options, validated: --base, --report, --only a,b, --handback and --skip name=reason. */
export function parseOptions(argv) {
  const report = option(argv, '--report');
  const handback = argv.includes('--handback');
  if (argv.includes('--only') && !option(argv, '--only')) throw new Error('--only needs a check list, for example --only sonar.');
  const only = option(argv, '--only')?.split(',');
  const unknown = only?.filter((name) => !PREPUSH_CHECKS.includes(name)) ?? [];
  if (unknown.length > 0) throw new Error(`--only: unknown check ${unknown.join(', ')}. Checks: ${PREPUSH_CHECKS.join(', ')}.`);
  if (only && report) throw new Error('--only runs part of the checks: its report cannot complete a step, drop --report.');
  if (only && handback) throw new Error('--handback runs every check: drop --only.');
  const skips = Object.fromEntries(argv.flatMap((arg, i) => (argv[i - 1] === '--skip' ? [arg.split('=')] : [])));
  for (const [name, reason] of Object.entries(skips)) if (!reason) throw new Error(`--skip ${name} needs a reason: --skip ${name}=<reason>`);
  return { base: option(argv, '--base') ?? 'origin/main', report, only, handback, skips };
}

/** A run killed mid-analysis leaves its Sonar scratch files: remove them before they block the clean-tree guard. */
function removeSonarScratch() {
  for (const file of git('ls-files', '--others', '--exclude-standard').split('\n').filter((name) => SONAR_SCRATCH.test(name))) rmSync(path.join(ROOT, file), { force: true });
}

const withCloudSkips = (asked) => (isCloud() ? { ...asked, ...CLOUD_SKIPS } : asked);

export async function main(argv) {
  const { base, report, only, handback, skips: asked } = parseOptions(argv);
  removeSonarScratch();
  if (!only && !handback && git('status', '--porcelain')) throw new Error('Uncommitted changes: commit first, the report is tied to HEAD (or --handback for a developer hand-back).');
  if (!existsSync(path.join(ROOT, 'dist/graph-it.js'))) throw new Error('dist/graph-it.js missing: run npm run build first.');
  const head = git('rev-parse', 'HEAD');
  const tree = worktreeTree(ROOT);
  const files = changedFiles(base);
  const deleted = git('diff', '--name-only', '--no-renames', '--diff-filter=D', git('merge-base', base, 'HEAD')).split('\n').filter(Boolean);
  const skips = effectiveSkips(withCloudSkips(asked), files, deleted);
  let suite;
  const checks = {
    layers: () => checkLayers(),
    private: () => checkPrivate(files, base),
    review: () => checkReview(base),
    tests: () => {
      suite = checkTests(files, runVitest, deleted);
      return { ok: suite.ok, detail: suite.detail };
    },
    coverage: () => checkCoverage(files, suite),
    complexity: () => checkComplexity(files),
    sonar: () => checkSonar(files, base),
    duplication: () => checkDuplication(files, base),
    windows: () => checkWindows(base),
    bidi: () => checkBidi(base),
    e2e: () => checkE2e(files, head, handback),
  };
  const results = {};
  for (const [name, run] of Object.entries(checks)) {
    if (only && !only.includes(name)) continue;
    const started = Date.now();
    results[name] = skips[name] ? { ok: true, skipped: skips[name] } : await run(); // NOSONAR: checks run one after another on purpose (CPU-heavy)
    const r = results[name];
    const detail = r.skipped ? 'skipped (' + r.skipped + ')' : r.detail;
    console.log(`${r.ok ? 'PASS' : 'FAIL'} ${name} (${Math.round((Date.now() - started) / 1000)} s): ${detail}`);
  }
  const ok = Object.values(results).every((r) => r.ok);
  console.log(ok ? 'All checks passed (exit 0).' : 'A check FAILED (exit 1): fix it before the push.');
  const out = { head, tree, base, at: new Date().toISOString(), ok, checks: results };
  if (report) {
    mkdirSync(path.dirname(report), { recursive: true });
    writeFileSync(report, `${JSON.stringify(out, null, 2)}\n`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    const run = () => main(args);
    const lock = path.resolve(ROOT, git('rev-parse', '--git-common-dir'), 'aidd-prepush.lock');
    const result = await (args.includes('--only') ? run() : withLock(lock, run));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
