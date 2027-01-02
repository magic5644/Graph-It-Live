/**
 * Pre-push check of the AIDD "checks" step (scripts/aidd-prepush.mjs): the pure parts that decide
 * a failure (gate threshold, coverage floor, Windows-illegal test file names, E2E-sensitive paths).
 */

import { describe, expect, it, vi } from 'vitest';

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { COVERAGE_MIN, addedLines, checkCoverage, checkTests, needsTests, vitestFailure, checkComplexity, complexityResult, complexityScope, newestMtimeMs, staleBuild, bidiLines, coverageByFile, coverageFailures, shortTempRootLines, gateThreshold, denylistTerms, e2eSuiteGlob, handPosixRootLines, layersResult, needsE2e, privateHits, newIssues, parseOptions, relatedTestsSuffice, effectiveSkips, windowsIllegalLines } from '../../scripts/aidd-prepush.mjs';

describe('denylistTerms and privateHits', () => {
  it('reads one term per line, without comments or blank lines', () => {
    expect(denylistTerms('# private corpora\n\n  acme-corp  \nSecretApp\n')).toEqual(['acme-corp', 'SecretApp']);
    expect(denylistTerms('# none\n')).toEqual([]);
  });

  it('reports file:line of each hit, case-insensitive, never the term', () => {
    const hits = privateHits(['acme-corp', 'secretapp'], [
      { name: 'a.ts', text: 'ok\n// ACME-Corp case\nok' },
      { name: 'commit messages', text: 'fix: works on SecretApp' },
      { name: 'b.ts', text: 'clean' },
    ]);
    expect(hits).toEqual(['a.ts:2', 'commit messages:1']);
    expect(hits.join(' ')).not.toMatch(/acme|secret/i);
  });

  it('finds nothing with no term or no source', () => {
    expect(privateHits([], [{ name: 'a.ts', text: 'anything' }])).toEqual([]);
    expect(privateHits(['x'], [])).toEqual([]);
  });
});

describe('layersResult', () => {
  const PASS_GATE = { ok: true, output: 'PASS: layer isolation intact' };
  const arch = (totals: Record<string, number>, extra: Record<string, unknown> = {}) => ({ passed: true, totals: { files: 10, unmatchedFiles: 0, violations: 0, newErrors: 0, ...totals }, ...extra });

  it('passes with no vscode import, no violation and no unmatched file', () => {
    expect(layersResult(PASS_GATE, arch({}))).toEqual({ ok: true, detail: 'no vscode import in src/analyzer or src/mcp; architecture: 0 violations, 0 unmatched of 10 files' });
  });

  it('fails on a vscode import, quoting the first lines of the gate output', () => {
    const result = layersResult({ ok: false, output: 'BLOCK: vscode import\nsrc/mcp/a.ts:1:import * as vscode from "vscode"\n' }, arch({}));
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('BLOCK: vscode import | src/mcp/a.ts:1');
  });

  it('fails on a new architecture error, an unmatched file, or no result', () => {
    expect(layersResult(PASS_GATE, arch({ newErrors: 2, violations: 2 }, { passed: false })).detail).toContain('2 new error(s), 2 violation(s)');
    expect(layersResult(PASS_GATE, arch({ unmatchedFiles: 1 }, { unmatchedFiles: ['.claude/hooks/x.mjs'] })).detail).toContain('1 file(s) match no element of graphit.architecture.json: .claude/hooks/x.mjs');
    expect(layersResult(PASS_GATE, null)).toEqual({ ok: false, detail: 'check-architecture gave no result' });
  });
});

describe('gateThreshold', () => {
  it('reads fail-on-risk from the workflow, quoted or not', () => {
    expect(gateThreshold('        with:\n          fail-on-risk: high\n')).toBe('high');
    expect(gateThreshold("fail-on-risk: 'critical'")).toBe('critical');
  });

  it('is empty when the workflow sets no threshold', () => {
    expect(gateThreshold('with:\n  comment: true\n')).toBe('');
  });
});

describe('coverageFailures', () => {
  const summary = {
    total: { lines: { pct: 90 } },
    '/repo/src/a/ok.ts': { lines: { pct: COVERAGE_MIN } },
    'C:\\repo\\src\\a\\low.ts': { lines: { pct: 70.82 } },
  };

  it('passes a file at the floor and names one below it, Windows keys included', () => {
    expect(coverageFailures(summary, ['src/a/ok.ts', 'src/a/low.ts'])).toEqual(['src/a/low.ts: 70.82 % lines']);
  });

  it('fails a touched file no test imports', () => {
    expect(coverageFailures(summary, ['src/a/none.ts'])).toEqual(['src/a/none.ts: no coverage (no test imports it)']);
  });

  it('does not match a file by a longer name ending the same way', () => {
    expect(coverageFailures({ '/repo/src/xok.ts': { lines: { pct: 100 } } }, ['src/ok.ts'])).toHaveLength(1);
  });

  it('gives the coverage of each file, a file without a figure included', () => {
    const noCode = { '/repo/src/a/types.ts': { lines: { pct: 'Unknown' } }, ...summary };
    const files = ['src/a/ok.ts', 'src/a/low.ts', 'src/a/none.ts', 'src/a/types.ts', 'src/analyzer/IndexerWorker.ts'];
    expect(coverageByFile(noCode, files)).toEqual({ 'src/a/ok.ts': COVERAGE_MIN, 'src/a/low.ts': 70.82, 'src/a/none.ts': null, 'src/a/types.ts': 'Unknown', 'src/analyzer/IndexerWorker.ts': 'not measured' });
    expect(coverageFailures(noCode, ['src/a/types.ts'])).toEqual([]);
  });

  it('skips a worker-thread entry file, whose coverage the test process cannot see, but still checks the others', () => {
    const worker = { '/repo/src/analyzer/ast/AstWorker.ts': { lines: { pct: 0 } }, ...summary };
    expect(coverageFailures(worker, ['src/analyzer/ast/AstWorker.ts', 'src/analyzer/IndexerWorker.ts', 'src/a/low.ts'])).toEqual(['src/a/low.ts: 70.82 % lines']);
  });
});

describe('bidiLines', () => {
  // Raw characters built at run time, so this file does not itself hold what the check looks for.
  const rlo = String.fromCodePoint(0x202e);
  const lri = String.fromCodePoint(0x2066);
  const diff = [
    '+++ b/src/a.ts',
    '@@ -1,0 +1,4 @@',
    `+const name = "${rlo}cod.exe";`,
    String.raw`+const escaped = "\u202Ecod.exe";`,
    '-const removed = "' + lri + '";',
    `+// ${lri}isolate`,
  ].join('\n');

  it('names each added line with a raw bidirectional control, not its escape or a removed line', () => {
    expect(bidiLines(diff)).toEqual(['src/a.ts:1', 'src/a.ts:3']);
  });

  it('is empty for a diff without one', () => {
    expect(bidiLines('+++ b/src/a.ts\n@@ -1,0 +1 @@\n+const plain = "abc";')).toEqual([]);
  });
});

describe('shortTempRootLines', () => {
  const call = (name: string, rest = '') => `root = fs.${name}(fs.mkdtempSync(path.join(os.tmpdir(), 'x-')));${rest}`;

  it('names an added temp root that keeps its short Windows name', () => {
    const diff = ['+++ b/tests/a.test.ts', '@@ -0,0 +1,4 @@', `+${call('realpathSync')}`, `+${call('realpathSync.native')}`, `+${call('realpathSync', ' // windows-ok')}`, `+${call('realpathSync').replaceAll('fs.', '')}`].join('\n');
    expect(shortTempRootLines(diff)).toEqual(['tests/a.test.ts:1', 'tests/a.test.ts:4']);
  });

  it('ignores a removed line and an empty diff', () => {
    expect(shortTempRootLines(`+++ b/t.ts\n@@ -1 +0,0 @@\n-${call('realpathSync')}`)).toEqual([]);
    expect(shortTempRootLines('')).toEqual([]);
  });
});

describe('windowsIllegalLines', () => {
  // Escapes built at run time, so this file does not itself write what the check looks for.
  const esc = (code: string) => '\\' + code;
  const diff = [
    'diff --git a/tests/a.test.ts b/tests/a.test.ts',
    '+++ b/tests/a.test.ts',
    '@@ -10,0 +11,4 @@',
    `+  mkdirSync(path.join(root, 'bad${esc('x1b')}name'));`,
    `+  const label = 'only a label ${esc('x1b')}';`,
    String.raw`+  writeFileSync(path.join(root, 'ok\u202ename.cs'), '');`,
    `+  writeFileSync(join(root, 'bad${esc('u0007')}.cs'), '');`,
    `+  expect(warningsOf('a${esc('u0000')}b').join('\\n')).toContain('NUL');`,
  ].join('\n');

  it('names each added line that writes a C0 control character into a path, with its line number', () => {
    expect(windowsIllegalLines(diff)).toEqual(['tests/a.test.ts:11', 'tests/a.test.ts:14']);
  });

  it('ignores removed lines and an empty diff', () => {
    expect(windowsIllegalLines(`+++ b/t.ts\n@@ -1 +0,0 @@\n-mkdirSync(join(r, 'x${esc('x1b')}'))`)).toEqual([]);
    expect(windowsIllegalLines('')).toEqual([]);
  });
});

describe('handPosixRootLines', () => {
  const bs = '\\\\';
  const diff = [
    '+++ b/tests/a.test.ts',
    '@@ -0,0 +1,6 @@',
    `+const root = () => harness.root.replaceAll("${bs}", "/");`,
    `+const rel = path.relative(tmpDir, file).replaceAll("${bs}", "/");`,
    `+expect(html).not.toContain(root.replaceAll('${bs}', '/'));`,
    `+const dir = tmpDir().replaceAll('${bs}', '/');`,
    '+const ok = normalizePath(harness.root);',
    `+const marked = tmpRoot.replaceAll("${bs}", "/"); // windows-ok`,
  ].join('\n');

  it('names added lines that make a root or temp folder posix by hand, except a leak check or a windows-ok line', () => {
    expect(handPosixRootLines(diff)).toEqual(['tests/a.test.ts:1', 'tests/a.test.ts:4']);
  });

  it('ignores removed lines and relative paths', () => {
    expect(handPosixRootLines(`+++ b/t.ts\n@@ -1 +0,0 @@\n-const r = harness.root.replaceAll("${bs}", "/");`)).toEqual([]);
    expect(handPosixRootLines('')).toEqual([]);
  });
});

describe('addedLines and newIssues', () => {
  const diff = ['+++ b/src/a.ts', '@@ -3,2 +3,0 @@', '-old', '-old', '@@ -9 +7,2 @@', '+one', '+two', '+++ b/src/b.ts', '@@ -0,0 +1 @@', '+first'].join('\n');

  it('numbers added lines in the new file across hunks and files', () => {
    expect(addedLines(diff)).toEqual([
      { file: 'src/a.ts', line: 7, text: 'one' },
      { file: 'src/a.ts', line: 8, text: 'two' },
      { file: 'src/b.ts', line: 1, text: 'first' },
    ]);
  });

  it('keeps issues the base version did not have, matched by rule and line text', () => {
    const base = 'function f() {\n  var a = 1;\n  return a;\n}';
    const head = '// moved down\nfunction f() {\n  var a = 1;\n  if (a) { a++; }\n  return a;\n}';
    const baseIssues = [{ ruleKey: 'S3504', textRange: { startLine: 2 } }];
    const moved = { ruleKey: 'S3504', textRange: { startLine: 3 } };
    const complexity = { ruleKey: 'S3776', textRange: { startLine: 2 } };
    expect(newIssues([moved, complexity], head, baseIssues, base)).toEqual([complexity]);
  });

  it('counts repeated issues and reads the line from either field', () => {
    const base = 'var a;\nvar b;';
    const head = 'var a;\nvar a;\nvar b;';
    const issues = [{ rule: 'S3504', startLine: 1 }, { rule: 'S3504', startLine: 2 }, { rule: 'S3504', startLine: 3 }];
    expect(newIssues(issues, head, [{ rule: 'S3504', startLine: 1 }, { rule: 'S3504', startLine: 2 }], base)).toEqual([issues[1]]);
    expect(newIssues(issues, head, [], '')).toEqual(issues);
    expect(newIssues([{ ruleKey: 'S1' }], 'x', [{ ruleKey: 'S1' }], '')).toEqual([]);
  });
});

describe('needsE2e', () => {
  it('flags file-event and E2E code only', () => {
    expect(needsE2e([
      'src/extension/GraphProvider.ts',
      'src/analyzer/Spider.ts',
      'src/analyzer/spider/SpiderIndexingService.ts',
      'src/mcp/shared/fileWatcher.ts',
      'tests/vscode-e2e/suite/x.test.ts',
      'src/analyzer/SpiderBuilder.ts',
      'src/analyzer/languages/CSharpParser.ts',
      'docs/CLI.md',
      'tests/fixtures/rust-project/Cargo.toml',
      'tests/metamorphic/fixtures/rust/base/Cargo.toml',
    ])).toEqual([
      'src/extension/GraphProvider.ts',
      'src/analyzer/Spider.ts',
      'src/analyzer/spider/SpiderIndexingService.ts',
      'src/mcp/shared/fileWatcher.ts',
      'tests/vscode-e2e/suite/x.test.ts',
      'src/analyzer/SpiderBuilder.ts',
      'tests/fixtures/rust-project/Cargo.toml',
    ]);
  });

  it('runs every suite when a file of the E2E workspace changes', () => {
    expect(e2eSuiteGlob(needsE2e(['tests/fixtures/sample-project/src/a.ts']))).toBeNull();
  });
});

describe('e2eSuiteGlob', () => {
  it('scopes a hand-back that touched one suite to it and architectureView', () => {
    expect(e2eSuiteGlob(['tests/vscode-e2e/suite/lmTools.test.ts'])).toBe('suite/@(lmTools|architectureView).test.js');
  });

  it('scopes several suites in one glob, without duplicates', () => {
    expect(e2eSuiteGlob([
      'tests/vscode-e2e/suite/lmTools.test.ts',
      'tests/vscode-e2e/suite/architectureView.test.ts',
      'tests/vscode-e2e/suite/call-graph.test.ts',
    ])).toBe('suite/@(lmTools|architectureView|call-graph).test.js');
  });

  it('runs every suite when any other E2E-sensitive file is touched', () => {
    for (const other of [
      'src/extension/GraphProvider.ts',
      'src/analyzer/Spider.ts',
      'src/mcp/shared/fileWatcher.ts',
      'tests/vscode-e2e/runTests.ts',
      'tests/vscode-e2e/suite/index.ts',
      'tests/vscode-e2e/suite/_helpers.ts',
      'tests/vscode-e2e/suite/multiRoot.launch.ts',
      'tests/vscode-e2e/suite/nested/x.test.ts',
      'tests/vscode-e2e/suite/a{b}.test.ts',
    ]) expect(e2eSuiteGlob(['tests/vscode-e2e/suite/lmTools.test.ts', other]), other).toBeNull();
    expect(e2eSuiteGlob([])).toBeNull();
  });
});

describe('parseOptions', () => {
  it('reads base, report, only and skips', () => {
    expect(parseOptions(['--only', 'sonar,review', '--skip', 'e2e=later'])).toEqual({ base: 'origin/main', report: undefined, only: ['sonar', 'review'], handback: false, skips: { e2e: 'later' } });
    expect(parseOptions(['--base', 'main', '--report', 'r.json'])).toMatchObject({ base: 'main', report: 'r.json', only: undefined, skips: {} });
    expect(parseOptions(['--handback', '--report', 'h.json'])).toMatchObject({ handback: true, report: 'h.json', only: undefined });
  });

  it('refuses an unknown check, a partial report and a skip without reason', () => {
    expect(() => parseOptions(['--only', 'sonr'])).toThrow('unknown check sonr');
    expect(() => parseOptions(['--only', 'sonar', '--report', 'r.json'])).toThrow('drop --report');
    expect(() => parseOptions(['--skip', 'e2e'])).toThrow('--skip e2e needs a reason');
    expect(() => parseOptions(['--handback', '--only', 'sonar'])).toThrow('drop --only');
    expect(() => parseOptions(['--only'])).toThrow('--only needs a check list');
    expect(() => parseOptions(['--only', ''])).toThrow('--only needs a check list');
  });
});

describe('complexityScope', () => {
  it.each([
    [['src/analyzer/x.ts', 'a.md']],
    [['src/analyzer/queries/a.scm']],
    [['src/analyzer/utils/pythonReview.ts', 'src/analyzer/ReviewGateAnalyzer.ts']],
    [['src/analyzer/exporter/a.ts']],
  ])('measures every language for %j', (files) => {
    expect(complexityScope(files)).toEqual({ languages: undefined });
  });

  it('measures TypeScript alone when only the review changed', () => {
    expect(complexityScope(['src/analyzer/ReviewGateAnalyzer.ts', 'src/analyzer/llm/a.ts', 'changelog.md'])).toEqual({ languages: ['typescript'] });
  });

  it('has every review-pr shape in the TypeScript template', () => {
    const dir = path.join(process.cwd(), 'scripts', 'complexity');
    const withReview = readdirSync(dir).filter((name) => readFileSync(path.join(dir, name), 'utf8').includes('"review-pr"'));
    expect(withReview).toEqual(['typescript.json']);
  });

  it.each([
    [[]],
    [['src/mcp/x.ts', 'scripts/a.mjs', 'tests/analyzer/a.ts', 'src/analyzerx/a.ts']],
    [['src/analyzer/export/HtmlExporter.ts', 'src/analyzer/BranchWatchAnalyzer.ts']],
  ])('measures nothing for %j', (files) => {
    expect(complexityScope(files)).toBeNull();
  });
});

describe('complexityResult', () => {
  const shape = (over: Record<string, unknown>) => ({ language: 'go', shape: 'nest', status: 'pass', cause: null, ratio: 2, cpuRatio: null, ...over });

  it('summarizes an ok report with the count and the max ratio', () => {
    expect(complexityResult({ ok: true, shapes: [shape({}), shape({ ratio: 2.03 })] })).toEqual({ ok: true, detail: '2 shape(s), max ratio 2.03' });
  });

  it('lists the first 3 failing shapes and the rerun command', () => {
    const shapes = ['a', 'b', 'c', 'd'].map((name) => shape({ shape: name, status: 'fail', cause: 'v8', ratio: 3.5 }));
    const result = complexityResult({ ok: false, shapes });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('go/a ratio 3.50, go/b ratio 3.50, go/c ratio 3.50.');
    expect(result.detail).not.toContain('go/d');
    expect(result.detail).toContain('Rerun: node scripts/complexity-probe.mjs --language go --shape a');
  });

  it('prints the CPU ratio of a CPU-only fail, never a V8 ratio under 2.2', () => {
    const detail = complexityResult({ ok: false, shapes: [shape({ shape: 'plain', status: 'fail', cause: 'cpu', ratio: 2, cpuRatio: 3.95 })] }).detail;
    expect(detail).toContain('go/plain cpu 3.95');
    expect(detail).not.toContain('ratio 2.00');
  });

  it('prints both on v8+cpu and names a no-work shape', () => {
    const both = complexityResult({ ok: false, shapes: [shape({ status: 'fail', cause: 'v8+cpu', ratio: 3, cpuRatio: 3 })] }).detail;
    expect(both).toContain('go/nest ratio 3.00 cpu 3.00');
    expect(complexityResult({ ok: false, shapes: [shape({ status: 'no-work', ratio: 0 })] }).detail).toContain('go/nest no-work');
  });
});

describe('staleBuild', () => {
  it('is stale when src is newer than either dist file', () => {
    expect(staleBuild(200, { graphIt: 100, astWorker: 300 }).ok).toBe(false);
    expect(staleBuild(200, { graphIt: 300, astWorker: 100 }).ok).toBe(false);
  });

  it('is stale when a dist file is missing', () => {
    expect(staleBuild(0, { graphIt: null, astWorker: 5 }).ok).toBe(false);
    expect(staleBuild(0, { graphIt: 5, astWorker: null }).detail).toContain('npm run build');
  });

  it('passes with both dist files newer than src, or an empty src', () => {
    expect(staleBuild(100, { graphIt: 200, astWorker: 300 }).ok).toBe(true);
    expect(staleBuild(0, { graphIt: 1, astWorker: 1 }).ok).toBe(true);
  });
});

describe('newestMtimeMs', () => {
  it('finds a file outside src/analyzer, ignores symlinks, and gives 0 on an empty dir', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'newest-mtime-'));
    try {
      expect(newestMtimeMs(dir)).toBe(0);
      mkdirSync(path.join(dir, 'mcp'));
      const old = path.join(dir, 'a.ts');
      const fresh = path.join(dir, 'mcp', 'b.ts');
      writeFileSync(old, '');
      writeFileSync(fresh, '');
      utimesSync(old, 1000, 1000);
      utimesSync(fresh, 2000, 2000);
      const outside = path.join(dir, '..', `newest-target-${path.basename(dir)}`);
      writeFileSync(outside, '');
      utimesSync(outside, 9000, 9000);
      try {
        symlinkSync(outside, path.join(dir, 'link.ts'));
      } catch {
        // symlinks need privileges on some Windows setups: the rest of the test still holds
      }
      expect(newestMtimeMs(dir)).toBe(2_000_000);
      rmSync(outside, { force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('checkComplexity', () => {
  const okReport = { ok: true, shapes: [{ ratio: 2, status: 'pass' }] };
  const deps = (over: Record<string, unknown> = {}) => ({ run: vi.fn().mockResolvedValue(okReport), newest: () => 100, mtime: () => 200, ...over });

  it('does not run the probe when no analyzer file changed', async () => {
    const d = deps();
    expect(await checkComplexity(['src/mcp/a.ts'], d)).toEqual({ ok: true, detail: 'no analyzer file that reads source text touched' });
    expect(d.run).not.toHaveBeenCalled();
  });

  it('fails on a stale build without running the probe', async () => {
    const d = deps({ newest: () => 500 });
    const result = await checkComplexity(['src/analyzer/a.ts'], d);
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('npm run build');
    expect(d.run).not.toHaveBeenCalled();
  });

  it('passes with the count and ratio, fails with the shapes, and reports a thrown error', async () => {
    expect((await checkComplexity(['src/analyzer/a.ts'], deps())).detail).toBe('1 shape(s), max ratio 2.00');
    const red = { ok: false, shapes: [{ language: 'go', shape: 'nest', status: 'fail', cause: 'v8', ratio: 3, cpuRatio: null }] };
    const failed = await checkComplexity(['src/analyzer/a.ts'], deps({ run: vi.fn().mockResolvedValue(red) }));
    expect(failed).toMatchObject({ ok: false });
    expect(failed.detail).toContain('go/nest ratio 3.00');
    const thrown = await checkComplexity(['src/analyzer/a.ts'], deps({ run: vi.fn().mockRejectedValue(new Error('boom')) }));
    expect(thrown).toEqual({ ok: false, detail: 'boom' });
  });

  it('hands the languages of the change to the probe', async () => {
    const review = deps();
    await checkComplexity(['src/analyzer/ReviewGateAnalyzer.ts'], review);
    expect(review.run).toHaveBeenCalledWith(expect.objectContaining({ languages: ['typescript'] }));
    const parser = deps();
    await checkComplexity(['src/analyzer/Parser.ts'], parser);
    expect(parser.run.mock.calls[0][0].languages).toBeUndefined();
  });

  it('accepts --only complexity', () => {
    expect(parseOptions(['--only', 'complexity']).only).toEqual(['complexity']);
  });
});

describe('local unit suite', () => {
  const summary = (pct: number) => ({ [path.resolve('src/a.ts')]: { lines: { pct } } });

  it('runs for code, tests, scripts, prompts and root configuration, not for docs or workflows', () => {
    for (const file of ['src/a.ts', 'tests/a.test.ts', 'scripts/x.mjs', 'resources/q.scm', '.claude/agents/a.md', 'package.json', 'esbuild.js', '.github/actions/a/riskGate.cjs']) expect(needsTests([file]), file).toBe(true);
    expect(needsTests(['README.md', 'docs/a.md', '.github/workflows/build.yml'])).toBe(false);
    const vitest = vi.fn();
    expect(checkTests(['README.md'], vitest).ok).toBe(true);
    expect(vitest).not.toHaveBeenCalled();
  });

  it('runs the whole suite, not the related tests, and names the failures', () => {
    const vitest = vi.fn(() => ({ summary: null }));
    expect(checkTests(['scripts/x.mjs'], vitest)).toMatchObject({ ok: true, detail: 'whole unit suite' });
    expect(vitest).toHaveBeenCalledWith([], []);
    expect(checkTests(['docs/a.md'], vitest, ['src/b.ts']).detail).toBe('whole unit suite');
    expect(checkTests(['src/a.ts'], () => ({ error: 'FAIL tests/a.test.ts > b' }))).toEqual({ ok: false, detail: 'unit suite failed: FAIL tests/a.test.ts > b' });
  });

  it('reads coverage from that run, else from the related tests', () => {
    const vitest = vi.fn(() => ({ summary: summary(50) }));
    expect(checkCoverage(['src/a.ts'], { summary: summary(90) }, vitest).ok).toBe(true);
    expect(vitest).not.toHaveBeenCalled();
    expect(checkCoverage(['src/a.ts'], undefined, vitest).ok).toBe(false);
    expect(vitest).toHaveBeenCalledWith(['related', 'src/a.ts'], ['src/a.ts']);
    expect(checkCoverage(['src/a.ts'], undefined, () => ({ error: 'boom' })).detail).toBe('related tests failed: boom');
    expect(checkCoverage(['scripts/x.mjs'], undefined, vitest).ok).toBe(true);
  });

  it('reports each touched file and names the lowest, when it passes and when it fails', () => {
    const two = { '/repo/src/a.ts': { lines: { pct: 95 } }, '/repo/src/b.ts': { lines: { pct: 81.5 } } };
    expect(checkCoverage(['src/a.ts', 'src/b.ts'], { summary: two })).toEqual({ ok: true, detail: `2 file(s) at ${COVERAGE_MIN} % lines or more, lowest src/b.ts 81.5 %`, files: { 'src/a.ts': 95, 'src/b.ts': 81.5 } });
    expect(checkCoverage(['src/a.ts', 'src/c.ts'], { summary: two })).toEqual({ ok: false, detail: 'src/c.ts: no coverage (no test imports it)', files: { 'src/a.ts': 95, 'src/c.ts': null } });
    expect(checkCoverage(['src/analyzer/IndexerWorker.ts'], { summary: two }).detail).toBe(`1 file(s) at ${COVERAGE_MIN} % lines or more`);
  });

  it('runs the touched test files when the suite is skipped', () => {
    const vitest = vi.fn(() => ({ summary: null }));
    expect(checkCoverage(['tests/a.test.ts', 'tests/fixtures/a.ts'], undefined, vitest).ok).toBe(true);
    expect(vitest).toHaveBeenCalledWith(['related', 'tests/a.test.ts'], []);
    expect(checkCoverage(['tests/a.test.ts'], undefined, () => ({ error: 'boom' })).ok).toBe(false);
    vitest.mockClear();
    expect(checkCoverage(['tests/a.test.ts'], { summary: null }, vitest).ok).toBe(true);
    expect(vitest).not.toHaveBeenCalled();
  });

  it('lets the suite be skipped only for sources, tests and texts', () => {
    expect(relatedTestsSuffice(['src/a.ts', 'tests/a.test.ts', 'docs/a.md'])).toBe(true);
    for (const file of ['scripts/x.mjs', '.claude/agents/a.md', 'tests/fixtures/a.ts', 'resources/q.scm', 'package.json', 'src/a.d.ts', 'src/a.css']) expect(relatedTestsSuffice(['src/a.ts', file]), file).toBe(false);
  });

  it('ignores the skip of the suite when the related tests miss a part of the change', () => {
    const skips = { tests: 'runs-before-the-push', e2e: 'runs-on-the-PR-CI' };
    expect(effectiveSkips(skips, ['src/a.ts', 'tests/a.test.ts'], ['docs/a.md'])).toBe(skips);
    expect(effectiveSkips(skips, ['src/a.ts', 'scripts/x.mjs'], [])).toEqual({ e2e: 'runs-on-the-PR-CI' });
    expect(effectiveSkips(skips, ['src/a.ts'], ['src/b.ts'])).toEqual({ e2e: 'runs-on-the-PR-CI' });
    const e2eOnly = { e2e: 'runs-on-the-PR-CI' };
    expect(effectiveSkips(e2eOnly, ['scripts/x.mjs'], [])).toBe(e2eOnly);
  });

  it('does not report a VS Code E2E suite as run by Vitest', () => {
    const vitest = vi.fn();
    expect(checkCoverage(['tests/vscode-e2e/suite/a.test.ts'], undefined, vitest).detail).toBe('no touched source file');
    expect(vitest).not.toHaveBeenCalled();
  });

  it('keeps the failed test names of a Vitest error, else its last lines', () => {
    expect(vitestFailure('noise\n\u001b[31m FAIL \u001b[39m a > b\n FAIL  a > b\n FAIL  c > d\ntail')).toBe('FAIL  a > b | FAIL  c > d');
    expect(vitestFailure('one\n\ntwo\nthree\nfour')).toBe('two | three | four');
  });
});
