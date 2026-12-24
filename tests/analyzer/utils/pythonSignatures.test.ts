import { describe, expect, it } from 'vitest';
import { pythonDeclarations } from '@/analyzer/utils/pythonSignatures';

describe('pythonDeclarations (#524)', () => {
  it('reads top-level functions, classes and assignments with their lines', () => {
    const { names } = pythonDeclarations([
      'import os',
      'LIMIT = 3',
      'TIMEOUT: float = 1.5',
      '',
      '@decorator',
      'def run(a, b=1) -> int:',
      '    inner = 2',
      '    def nested(): pass',
      '    return a',
      '',
      'async def fetch(url: str):',
      '    pass',
      'class Box(Base):',
      '    def area(self): return 1',
    ].join('\n'));

    expect([...names]).toEqual([
      ['LIMIT', { kind: 'variable', line: 2 }],
      ['TIMEOUT', { kind: 'variable', line: 3 }],
      ['run', { kind: 'function', line: 6 }],
      ['fetch', { kind: 'function', line: 11 }],
      ['Box', { kind: 'class', line: 13 }],
    ]);
  });

  it.each([
    ['indented definitions', 'if True:\n    def f(): pass\n    X = 1\n'],
    ['definitions inside strings and comments', '"""\ndef f(): pass\n"""\n# def g(): pass\nDOC = """\nclass C: pass\n"""\n'],
    ['comparisons and augmented assignments', 'x == 1\ncount += 1\n'],
    ['an annotation without a value', 'name: str\n'],
  ])('ignores %s', (_label, source) => {
    const { names } = pythonDeclarations(source);
    expect([...names.keys()].filter((name) => name !== 'DOC')).toEqual([]);
  });

  it.each([
    ['no parenthesis', 'def f:\n    pass\n'],
    ['an unclosed parameter list', 'def f(a, b\n'],
    ['text between the name and the parenthesis', 'def f x(a): pass\n'],
  ])('keeps the name of a malformed header: %s', (_label, source) => {
    const { names } = pythonDeclarations(source);
    expect(names.get('f')?.kind).toBe('function');
  });

  it('keeps the first binding of a name assigned twice, and lets a later def take it over', () => {
    const { names } = pythonDeclarations('X = 1\nX = 2\ndef X(): pass\n');
    expect(names.get('X')).toEqual({ kind: 'function', line: 3 });
  });

  it('keeps line numbers after a backslash continuation', () => {
    const { names } = pythonDeclarations('TOTAL = 1 + \\\n    2\ndef f(a) \\\r\n    -> int:\n    pass\nclass C: pass\n');
    expect(names.get('TOTAL')?.line).toBe(1);
    expect(names.get('f')?.line).toBe(3);
    expect(names.get('C')?.line).toBe(6);
  });

  it('does not read a one-line block header as a variable', () => {
    const { names } = pythonDeclarations('try: X = load()\nexcept ImportError: X = None\nelse: Y = 1\nfinally: Z = 2\n');
    expect([...names.keys()]).toEqual([]);
  });

  it('returns nothing for an empty module', () => {
    expect(pythonDeclarations('')).toEqual({ names: new Map() });
  });
  it.each([
    ["an unclosed parameter list", "def f(a\n", 1000],
    ["no parameter list", "def f\n", 4000],
    ["no colon", "def f(a)\n", 1000],
  ])("reads a file of headers with %s in linear time", (_label, header, few) => {
    const cost = (lines: number) => {
      const source = header.repeat(lines);
      // The fastest of five: a pause of a busy machine lengthens some runs, never all of them.
      return Math.min(...Array.from({ length: 5 }, () => {
        const start = performance.now();
        pythonDeclarations(source);
        return performance.now() - start;
      }));
    };
    cost(few);
    // Eight times the lines: about 8 when linear, about 64 when each header is scanned to the end of the file.
    expect(cost(8 * few) / Math.max(cost(few), 1)).toBeLessThan(28);
  });
});
