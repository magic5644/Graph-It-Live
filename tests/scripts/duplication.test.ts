/** Duplicated new lines, the SonarCloud gate the local analysis does not cover (scripts/duplication.mjs). */
import { describe, expect, it } from 'vitest';

import { duplicatedBlocks, duplicationResult } from '../../scripts/duplication.mjs';

const body = (count: number, name = 'v', text = 'a') => Array.from({ length: count }, (_, i) => `const ${name}${i} = call(${i}, "${text}", { key: ${i} });`).join('\n');
const blocks = (files: Record<string, string>, changed = ['new.ts']) => duplicatedBlocks(new Map(Object.entries(files)), changed);
const lines = (file: string, count: number) => Array.from({ length: count }, (_, i) => ({ file, line: i + 1 }));

describe('duplicatedBlocks', () => {
  it('finds a block copied from an unchanged file, other strings and place included', () => {
    const files = { 'old.ts': `import x from "x";\n\n${body(12)}`, 'new.ts': `const first = 1;\n${body(12, 'v', 'other')}\nconst last = 2;` };
    expect(blocks(files)).toEqual([{ file: 'new.ts', from: 2, to: 13, other: 'old.ts', otherLine: 3 }]);
  });

  it('finds a block repeated inside one file', () => {
    expect(blocks({ 'new.ts': `${body(12)}\nconst between = 1;\n${body(12)}` }).map(({ from, to }) => [from, to])).toEqual([[1, 12], [14, 25]]);
  });

  it('collapses lines that only differ by their strings', () => {
    const table = (count: number, name: string) => `const ${name} = [\n${'  "row",\n'.repeat(count)}];\n`;
    expect(blocks({ 'old.ts': table(200, 'rows'), 'new.ts': table(200, 'rows') })).toEqual([]);
  });

  it.each([
    ['fewer than 10 lines', body(9), body(9)],
    ['fewer than 100 tokens', 'a();\nb();\n'.repeat(6), 'a();\nb();\n'.repeat(6)],
    ['other names', body(12), body(12, 'w')],
    ['imports only', 'import { a } from "a";\nimport { b } from "b";\n'.repeat(20), 'import { a } from "a";\nimport { b } from "b";\n'.repeat(20)],
    ['an empty file', body(12), ''],
  ])('ignores %s', (_, old, text) => {
    expect(blocks({ 'old.ts': old, 'new.ts': text })).toEqual([]);
  });

  it('reports only the changed files, and skips one that is not scanned', () => {
    expect(blocks({ 'old.ts': body(12), 'copy.ts': body(12), 'new.ts': 'const a = 1;' }, ['new.ts', 'gone.ts'])).toEqual([]);
  });
});

describe('duplicationResult', () => {
  const block = { file: 'new.ts', from: 1, to: 10, other: 'old.ts', otherLine: 5 };

  it('fails over 3 % of the added lines and names both places', () => {
    const result = duplicationResult([block], lines('new.ts', 100));
    expect(result.ok).toBe(false);
    expect(result.detail).toBe('10.0 % of 100 added line(s) duplicated, limit 3 %: new.ts:1-10 copies old.ts:5. Move the shared code to a helper');
  });

  it('passes at the limit and still names the copy', () => {
    const result = duplicationResult([{ ...block, to: 3 }], lines('new.ts', 100));
    expect(result).toEqual({ ok: true, detail: '3.0 % of 100 added line(s) duplicated, limit 3 %: new.ts:1-3 copies old.ts:5' });
  });

  it('ignores a copy that was there before the change, and a change without added lines', () => {
    expect(duplicationResult([block], [{ file: 'new.ts', line: 11 }]).ok).toBe(true);
    expect(duplicationResult([block], [])).toEqual({ ok: true, detail: '0.0 % of 0 added line(s) duplicated, limit 3 %' });
  });
});
