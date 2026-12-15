/**
 * Pre-push check of the AIDD "checks" step (scripts/aidd-prepush.mjs): the pure parts that decide
 * a failure (gate threshold, coverage floor, Windows-illegal test file names, E2E-sensitive paths).
 */

import { describe, expect, it } from 'vitest';

import { COVERAGE_MIN, addedLines, bidiLines, coverageFailures, gateThreshold, denylistTerms, e2eSuiteGlob, handPosixRootLines, layersResult, needsE2e, privateHits, newIssues, parseOptions, windowsIllegalLines } from '../../scripts/aidd-prepush.mjs';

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
    ])).toEqual([
      'src/extension/GraphProvider.ts',
      'src/analyzer/Spider.ts',
      'src/analyzer/spider/SpiderIndexingService.ts',
      'src/mcp/shared/fileWatcher.ts',
      'tests/vscode-e2e/suite/x.test.ts',
      'src/analyzer/SpiderBuilder.ts',
    ]);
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
