/** Triggers of the on-demand AIDD tiers (scripts/aidd-signals.mjs), read from a diff. */

import { describe, expect, it } from 'vitest';

import { ANALYZER_LINES, addedLines, main, signals } from '../../scripts/aidd-signals.mjs';

const diff = (file: string, ...lines: string[]) => [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, '@@ -0,0 +1 @@', ...lines.map((line) => `+${line}`)].join('\n');
const tiers = (text: string) => signals(text).map((signal) => signal.tier);

describe('aidd signals', () => {
  it('reads added lines only, per file, and skips a deleted file', () => {
    const text = `${diff('src/a.ts', 'one', 'two')}\n-gone\n--- a/src/b.ts\n+++ /dev/null\n-old`;
    expect(addedLines(text)).toEqual({ 'src/a.ts': ['one', 'two'] });
  });

  it('calls for optimize from the threshold on, in the analyzer only', () => {
    const lines = (count: number) => Array.from({ length: count }, () => 'x();');
    expect(tiers(diff('src/analyzer/a.ts', ...lines(ANALYZER_LINES)))).toEqual(['optimize']);
    expect(tiers(diff('src/analyzer/a.ts', ...lines(ANALYZER_LINES - 1)))).toEqual([]);
    expect(tiers(diff('src/webview/a.ts', ...lines(ANALYZER_LINES)))).toEqual([]);
  });

  it('calls for leak-check on a new long-lived handle in the source, not in a test or an array method', () => {
    for (const line of ["watcher.on('change', refresh);", 'new Worker(file)', 'setInterval(tick, 5)', 'vscode.workspace.onDidChangeTextDocument(f)']) expect(tiers(diff('src/extension/a.ts', line))).toEqual(['leak-check']);
    expect(tiers(diff('tests/a.test.ts', 'new Worker(file)'))).toEqual([]);
    expect(tiers(diff('src/a.ts', 'items.only(x)'))).toEqual([]);
  });

  it('calls for adr on a persisted format version or the architecture rules', () => {
    expect(signals(diff('src/analyzer/Index.ts', 'const CACHE_VERSION = 4;'))[0]).toEqual({ tier: 'adr', why: expect.stringContaining('src/analyzer/Index.ts') });
    expect(tiers(diff('graphit.architecture.json', '"x"'))).toEqual(['adr']);
  });

  it('prints one line per tier, says when there is none, and refuses unknown arguments', () => {
    expect(main([], () => diff('src/a.ts', 'new Worker(f)')).out).toMatch(/^\/aidd-leak-check: /);
    expect(main(['--base', 'v1.0.0'], () => '')).toEqual({ code: 0, out: 'No on-demand tier called for since v1.0.0.' });
    for (const argv of [['--base'], ['--base', '--x'], ['v1.0.0']]) expect(main(argv, () => '').code).toBe(2);
  });
});
