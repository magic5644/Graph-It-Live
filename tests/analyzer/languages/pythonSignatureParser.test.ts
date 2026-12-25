import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  initPythonSignatures, isPublicPythonName, MAX_PYTHON_SOURCE_CHARS, PYTHON_INIT_FAILED, PYTHON_PARSE_TIME_LIMIT, PYTHON_SOURCE_LIMIT,
  pythonModuleView, readPythonModule, resetPythonSignatures,
} from '@/analyzer/languages/pythonSignatureParser';
import { countArrayScans } from '../csharpSignatureHarness';

beforeAll(() => initPythonSignatures(process.cwd()), 60_000);

const lines = (...text: string[]) => `${text.join('\n')}\n`;
const functions = (source: string) => [...readPythonModule(source).declarations.values()].flatMap(({ signature }) => signature ?? []);
const names = (source: string) => [...readPythonModule(source).declarations.keys()];
const params = (source: string, name = 'f') => readPythonModule(source).declarations.get(name)?.signature?.parameters.map((p) => p.name);

/** Characters copied out of strings by `run`: grows with the square of the input when a nested text is copied at each level. */
function countCopiedChars(run: () => unknown): number {
  const original = String.prototype.slice;
  let copied = 0;
  const spy = vi.spyOn(String.prototype, 'slice').mockImplementation(function (this: string, ...args) {
    const text = original.apply(this, args);
    // web-tree-sitter hands the parser the rest of the source with one argument, which copies nothing.
    if (args.length === 2) copied += text.length;
    return text;
  });
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return copied;
}

describe('readPythonModule: functions and parameters', () => {
  it('reads functions, classes, methods and assignments with their lines', () => {
    const { declarations } = readPythonModule(lines(
      'LIMIT = 3', 'TIMEOUT: float = 1.5', 'a, (b, c) = d = 1, 2', 'name: str', '@decorator', 'def run(a, b=1) -> int:', '    inner = 2',
      '    def nested(): pass', '    class Local: pass', 'async def fetch(url: str): pass', 'class Box(Base):', '    size = 1', '    def area(self): return 1',
      '    class Inner:', '        async def deep(self, x): pass',
    ));

    expect([...declarations].map(([name, { kind, line }]) => [name, kind, line])).toEqual([
      ['LIMIT', 'variable', 1], ['TIMEOUT', 'variable', 2], ['a', 'variable', 3], ['d', 'variable', 3], ['run', 'function', 6], ['fetch', 'function', 10],
      ['Box', 'class', 11], ['Box.size', 'variable', 12], ['Box.area', 'method', 13], ['Box.Inner', 'class', 14], ['Box.Inner.deep', 'method', 15],
    ]);
    expect(declarations.get('run')?.signature).toMatchObject({ name: 'run', isAsync: false, returnType: 'int' });
    expect(declarations.get('Box.Inner.deep')?.signature).toMatchObject({ name: 'Box.Inner.deep', kind: 'method', isAsync: true, isStatic: false });
  });

  it.each([
    ['plain and defaulted', 'def f(a, b=1): pass', [['a', '', false, false], ['b', '', true, false]]],
    ['annotated with a default', 'def f(a: int = 2): pass', [['a', 'int', true, false]]],
    ['rest parameters', 'def f(*args, **kwargs): pass', [['args', '', false, true], ['kwargs', '', false, true]]],
    ['annotated rest parameters', 'def f(*args: int, **kwargs: str): pass', [['args', 'int', false, true], ['kwargs', 'str', false, true]]],
    ['keyword-only and positional-only markers', 'def f(a, /, b, *, c=1): pass', [['a', '', false, false], ['b', '', false, false], ['c', '', true, false]]],
    ['brackets and commas inside annotations and defaults', 'def f(a: dict[str, int] = {"x": (1, 2)}, b=g(1, 2)): pass', [['a', 'dict[str, int]', true, false], ['b', '', true, false]]],
    ['a header split over lines, with comments and a trailing comma', 'def f( # note\n    a, # (\n    b: int,\n):\n    pass', [['a', '', false, false], ['b', 'int', false, false]]],
    ['a lambda default (row 24)', 'def f(a=lambda x, y: x, b=1): pass', [['a', '', true, false], ['b', '', true, false]]],
    ['a quoted annotation like the bare one', 'def f(a: "Box"): pass', [['a', 'Box', false, false]]],
    ['no parameter', 'def f(): pass', []],
  ])('parses %s', (_label, source, expected) => {
    expect(functions(source)[0]?.parameters.map((p) => [p.name, p.type, p.hasDefault, p.isRest])).toEqual(expected);
  });

  it('numbers positions after the receiver and marks rest parameters optional', () => {
    expect(functions('class S:\n  def f(self, a, *rest): pass')[0].parameters).toEqual([
      { name: 'a', type: '', isOptional: false, hasDefault: false, isRest: false, position: 0 },
      { name: 'rest', type: '', isOptional: true, hasDefault: false, isRest: true, position: 1 },
    ]);
  });

  it.each([
    ['brackets', 'def f(a) -> dict[str, list[int]]:\n    pass', 'dict[str, list[int]]'],
    ['a continuation before it', 'def f(a) \\\r\n    -> int:\n    pass\n', 'int'],
  ])('reads a return annotation with %s', (_label, source, expected) => {
    expect(functions(source)[0].returnType).toBe(expected);
  });

  // Row 25.
  it.each([
    ['self, /, a, *, force', ['a', 'force'], 'dropped'],
    ['*args, a', ['args', 'a'], 'none'],
    ['**kw', ['kw'], 'none'],
    ['*, force', ['force'], 'none'],
    ['', [], 'none'],
    ['this, a', ['a'], 'dropped'],
    ['self: "S", a', ['a'], 'dropped'],
    ['self=None, a=1', ['self', 'a'], 'none'],
  ])('drops the first parameter of a method only when it is a plain name: (%s)', (list, expected, receiver) => {
    const { declarations } = readPythonModule(`class S:\n    def f(${list}): pass\n`);
    expect(declarations.get('S.f')).toMatchObject({ receiver });
    expect(declarations.get('S.f')?.signature?.parameters.map((p) => p.name)).toEqual(expected);
  });

  // Row 27.
  it.each([
    ['a qualified decorator', ['@builtins.staticmethod']],
    ['a comment after it', ['@staticmethod # x']],
    ['blank and comment lines after it', ['@staticmethod', '', '  # note']],
    ['a second decorator over several lines', ['@staticmethod', '@other(', '    1,', '  )']],
  ])('keeps the first parameter of a static method: %s', (_label, decorators) => {
    expect(params(lines('class S:', ...decorators.map((text) => `  ${text}`), '  def f(a, b): pass'), 'S.f')).toEqual(['a', 'b']);
  });
});

describe('readPythonModule: layouts and strings', () => {
  // Rows 9 to 17 and 23: `S.init` is read, on its own line.
  it.each<[string, string, number]>([
    ['tabs', 'class S:\n\tdef init(self, force): pass\n', 2],
    ['8 spaces', 'class S:\n        def init(self, force): pass\n', 2],
    ['CRLF', 'class S:\r\n  x = 1\r\n  def init(self, force): pass\r\n', 3],
    ['blank and comment lines at column 0', 'class S:\n\n# note\n  def init(self, force): pass\n', 4],
    ['a BOM', '\uFEFFclass S:\n  def init(self, force): pass\n', 2],
    ['a form feed', '\fclass S:\n\f  def init(self, force): pass\n', 2],
    ['a string that ends at column 0', 'class S:\n  X = """\n""".strip()\n  def init(self, force): pass\n', 4],
    ['a continued line at column 0', 'class S:\n  Y = 1 + \\\n2\n  def init(self, force): pass\n', 4],
    ['a continuation after def', 'class S:\n  def \\\n init(self, force): pass\n', 2],
    ['a continuation after async', 'class S:\n  async \\\n def init(self, force): pass\n', 2],
    ['a call over several lines', 'class S:\n  x = dict(\nfoo = 2)\n  def init(self, force): pass\n', 4],
    ['type parameters', 'class S[T]:\n  def init[U: (int, str)](self, force: U): pass\n', 2],
  ])('reads a method with %s', (_label, source, line) => {
    const module = readPythonModule(source);
    expect(module.unread).toBe('');
    expect(module.declarations.get('S.init')?.signature).toMatchObject({ line, parameters: [{ name: 'force' }] });
    expect(module.declarations.has('foo')).toBe(false);
  });

  it('ends a comment at a lone CR (row 13)', () => {
    expect(params('# note\rdef f(a, b): pass\r')).toEqual(['a', 'b']);
  });

  it('reads tabs and 8 spaces mixed in one class (row 10)', () => {
    expect(names('class S:\n\tdef a(self): pass\n        def b(self): pass\n')).toEqual(['S', 'S.a', 'S.b']);
  });

  it.each([
    ['comments and docstrings', '"""\ndef f(): pass\n"""\n# def g(): pass\nclass S:\n  \'\'\'\n  def h(self): pass\n  \'\'\'\n'],
    ['raw, byte and format strings', 'class S:\n  a = r"""\ndef f(): pass\n"""\n  b = b\'\'\'\nclass C: pass\n\'\'\'\n  c = f"""{1}\ndef g(): pass\n"""\n'],
    ['a string continued with CRLF (row 20)', 'class S: pass\nx = "a\\\r\ndef f(x):"\r\n'],
  ])('reads no definition in %s (row 19)', (_label, source) => {
    expect(functions(source)).toEqual([]);
  });

  it('reads the definition after a format string that holds quotes (row 21)', () => {
    const module = readPythonModule('A = f"{\'\'\'\n\'\'\'}"\ndef f(a): pass\n');
    expect(module.declarations.has('f') || module.unread !== '').toBe(true);
  });

  it('separates a one-line class from the function after it (row 28)', () => {
    expect(names('class S: pass\ndef init(a): pass\nclass T: x = 1; y = 2\n')).toEqual(['S', 'init', 'T', 'T.x', 'T.y']);
  });

  it('keeps names that objects inherit, and compares names as Python does (rows 38 to 40)', () => {
    const odd = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', '__class__', 'café', 'cafà'];
    expect(names(odd.map((name) => `def ${name}(a): pass\n`).join(''))).toEqual(odd);
    expect(names('def \uFB01x(a): pass\n')).toEqual(['fix']);
    expect(names('def cafe\u0301(a): pass\n')).toEqual(['caf\u00E9']);
  });
});

describe('readPythonModule: what is not certain', () => {
  // Rows 30 to 32.
  it.each([
    ['if', 'if X:\n  def f(a): pass\n'], ['elif and else', 'if X: pass\nelif Y:\n  def f(a): pass\nelse:\n  def f(b): pass\n'],
    ['try', 'try:\n  def f(a): pass\nfinally: pass\n'], ['except', 'try: pass\nexcept E:\n  def f(a): pass\n'],
    ['with', 'with X:\n  def f(a): pass\n'], ['for', 'for x in y:\n  def f(a): pass\n'], ['while', 'while X:\n  def f(a): pass\n'],
    ['match', 'match X:\n  case 1:\n    def f(a): pass\n'], ['a nested block', 'if X:\n  try:\n    def f(a): pass\n  except E: pass\n'],
  ])('keeps the header of a definition under %s aside', (_label, source) => {
    const module = readPythonModule(source);
    expect([...module.declarations.keys()]).toEqual([]);
    expect(module.skipped.get('f')).toContain('def f(a)');
  });

  it('keeps the methods of a conditional class aside', () => {
    const { declarations, skipped } = readPythonModule('if X:\n  class S:\n    def init(self): pass\n');
    expect(declarations.size).toBe(0);
    expect([...skipped.keys()]).toEqual(['S', 'S.init']);
  });

  it('leaves out what runs only as a script, not its else branch', () => {
    const { skipped } = readPythonModule('if __name__ == "__main__":\n  def main(): pass\nelse:\n  def f(): pass\n');
    expect([...skipped.keys()]).toEqual(['f']);
  });

  it('binds the last definition, and keeps the replaced headers', () => {
    const { declarations, skipped } = readPythonModule('X = 1\ndef X(a): pass\ndef X(a, b): pass\nX = wraps(X)\n');
    expect(declarations.get('X')?.signature).toMatchObject({ line: 3, parameters: [{ name: 'a' }, { name: 'b' }] });
    expect(skipped.get('X')?.split('\0')).toEqual(['\ndef X(a):', '=']);
  });

  it('starts a class again at its second definition (row 33)', () => {
    expect(names('class S:\n  def init(self): pass\nclass S:\n  def other(self): pass\n')).toEqual(['S', 'S.other']);
  });

  it('keeps the getter of a property and its accessors apart', () => {
    const { declarations, accessors } = readPythonModule('class S:\n  @property\n  def v(self): pass\n  @v.setter\n  def v(self, x): pass\n  @v.deleter\n  def v(self): pass\n');
    expect(declarations.get('S.v')).toMatchObject({ line: 3, decorators: 'property' });
    expect(accessors.get('S.v')?.size).toBe(2);
  });

  // Rows 6, 22 and 29.
  it.each([
    ['no parenthesis', 'def f:\n    pass\n'],
    ['an unclosed parameter list', 'def f(a, b\n'],
    ['text between the name and the parenthesis', 'def f x(a): pass\n'],
    ['an unclosed string', 'x = """\ndef f(a): pass\n'],
    ['an error in its decorator', '@(\ndef f(a): pass\n'],
    ['a class header that does not end', 'class S(\n'],
    ['a class body that holds an unclosed bracket', 'class S:\n  X = [1\n  def init(self, a): pass\n'],
  ])('gives no signature, and says so, for %s', (_label, source) => {
    const module = readPythonModule(source);
    expect(functions(source)).toEqual([]);
    expect(module.unread !== '' || module.skipped.has('f')).toBe(true);
  });

  it('keeps the functions around a malformed header', () => {
    const read = functions('def a(x):\n    pass\ndef f x(y): pass\ndef b(\n    p: int,\n    q=1,\n) -> int:\n    pass\n');
    expect(read.map((fn) => [fn.name, fn.parameters.length, fn.returnType])).toEqual([['a', 1, ''], ['b', 2, 'int']]);
  });

  it('marks a function whose body cannot be read: a later definition may be in it', () => {
    const module = readPythonModule('def f(a):\n    x = (1\ndef g(b): pass\n');
    expect(module.unread).not.toBe('');
  });

  // Row 61: every file here is refused by Python with an IndentationError or a TabError.
  it.each([
    ['a function', 'x = 1\n    def f(a): pass\n'],
    ['a class', 'import os\n  class f: pass\n'],
    ['a function in an if block', 'if x:\n    y = 1\n      def f(a): pass\n'],
    ['a decorated function', 'x = 1\n    @d\n    def f(a): pass\n'],
    ['a function under its decorator', '@d\n    def f(a): pass\n'],
    ['an assignment', 'x = 1\n\tf = 2\n'],
    ['a function after a comment that ends with a backslash', 'x = 1 # c \\\n    def f(a): pass\n'],
    ['a function after a byte order mark', '\uFEFF    def f(a): pass\n'],
    ['a first line, with CRLF', '    def f(a): pass\r\nx = 1\r\n'],
  ])('does not take %s at a wrong indentation for a definition', (_label, source) => {
    const module = readPythonModule(source);
    expect(module.declarations.has('f') || module.skipped.has('f')).toBe(false);
    expect(module.unread).toContain('f');
  });

  it.each([
    ['deeper than the class', 'class C:\n    x = 1\n      def m(self): pass\n'],
    ['at a level nothing opened', 'class C:\n        x = 1\n    def m(self): pass\n'],
  ])('does not take a method %s for a member', (_label, source) => {
    const module = readPythonModule(source);
    expect(module.declarations.has('C.m')).toBe(false);
    expect(module.unread).toContain('def m');
  });

  it('says that a class was read in part when a line that holds only a backslash makes the grammar lose its method', () => {
    const module = readPythonModule('class C:\n    \\\n  x = 1\n    def m(self): pass\n');
    expect(module.unread).toContain('def m');
    expect([...module.declarations.keys()]).toEqual(['C', 'C.x']);
  });

  // Python compiles every file here.
  it.each([
    ['an indented comment', 'x = 1\n    # c\ndef f(a): pass\n', ['x', 'f']],
    ['a comment first in a class', 'class C:\n  # c\n    x = 1\n    def m(self): pass\n', ['C', 'C.x', 'C.m']],
    ['a statement after a semicolon', 'x = 1;     f = 2\n', ['x', 'f']],
    ['a statement after a continuation', 'x = 1; \\\n    f = 2\n', ['x', 'f']],
    ['a statement after a continuation, with CRLF', 'x = 1; \\\r\n    f = 2\r\n', ['x', 'f']],
    ['a statement after the end of a long string', 'x = """\n  a\n   """; f = 2\n', ['x', 'f']],
    ['a form feed', '\fdef f(a): pass\n  \fx = 1\n', ['f', 'x']],
    ['a byte order mark', '\uFEFFdef f(a): pass\n', ['f']],
    ['CRLF', 'import os\r\ndef f(a): pass\r\n', ['f']],
    ['tabs', 'class C:\n\tx = 1\n\tdef m(self): pass\n', ['C', 'C.x', 'C.m']],
    ['a comment at the margin before the first case', 'def f(a): pass\nmatch f:\n# c\n    case 1:\n        pass\n    case _:\n        pass\n', ['f']],
    ['a deeper comment before the first case', 'def f(a): pass\nmatch f:\n        # c\n    case 1:\n        pass\n', ['f']],
    ['a class on one line', 'class C: a = 1; b = 2\nx = 1\n', ['C', 'C.a', 'C.b', 'x']],
    ['blocks of different depths', 'if x:\n  import a\nelse:\n        import b\ndef f(a): pass\n', ['f']],
  ])('reads all of a file with %s', (_label, source, expected) => {
    expect(readPythonModule(source).unread).toBe('');
    expect(names(source).sort((a, b) => a.localeCompare(b))).toEqual([...expected].sort((a, b) => a.localeCompare(b)));
  });

  it('refuses a file above the size limit, without parsing it (row 5)', () => {
    expect(readPythonModule(' '.repeat(MAX_PYTHON_SOURCE_CHARS + 1)).limit).toBe(PYTHON_SOURCE_LIMIT);
  });

  it('gives a limit, not an error, when the parse is cancelled, and reads the next file', () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 10_000));
    try {
      expect(readPythonModule('def f(a, (:\n'.repeat(5_000)).limit).toBe(PYTHON_PARSE_TIME_LIMIT);
    } finally {
      clock.mockRestore();
    }
    expect(params('def f(a): pass\n')).toEqual(['a']);
  });
});

describe('readPythonModule: large and hostile files', () => {
  const methods = (count: number) => `class S:\n${Array.from({ length: count }, (_, i) => `  def m${i}(self, a): pass\n`).join('')}`;
  const nested = (count: number, name = (i: number) => `C${i}`) =>
    `${Array.from({ length: count }, (_, i) => `${' '.repeat(i)}class ${name(i)}:\n`).join('')}${' '.repeat(count)}def init(self, a): pass\n`;

  // Rows 1, 2, 5, 6 and 41; a deep `if` checks that a text is not copied once per level.
  it.each<[string, (size: number) => string]>([
    ['methods in one class', methods],
    ['definitions of one name', (n) => `class S:\n${'  def init(self): pass\n'.repeat(n)}`],
    ['blocks of one class', (n) => 'class S:\n  def init(self): pass\n'.repeat(n)],
    ['parameters', (n) => `def f(${Array.from({ length: n }, (_, i) => `p${i}`).join(', ')}): pass\n`],
    ['headers that do not end', (n) => 'def f(a, (\n'.repeat(n)],
    ['chained assignments', (n) => `${'a = '.repeat(Math.ceil(n / 10))}1\n`],
    ['targets in one assignment', (n) => `${Array.from({ length: n }, (_, i) => `t${i}`).join(', ')} = x\n`],
    ['accessors of one property', (n) => `class S:\n  @property\n  def v(self): pass\n${Array.from({ length: n }, (_, i) => `  @v.setter\n  def v(self, x${i}): pass\n`).join('')}`],
    ['nested blocks around an error', (n) => {
      const depth = Math.ceil(n / 50);
      return `${Array.from({ length: depth }, (_, i) => `${' '.repeat(i)}if a:\n`).join('')}${' '.repeat(depth)}x = = 1 ${'y'.repeat(20 * n)}\n`;
    }],
  ])('does work in proportion to the number of %s', (_label, source) => {
    const [small, large] = [source(1_500), source(6_000)];
    readPythonModule(small);
    const scans = (text: string) => countArrayScans(() => readPythonModule(text));
    const copies = (text: string) => countCopiedChars(() => readPythonModule(text));
    // Four times the input: about 4 when linear (5 with longer numbers), 16 when quadratic.
    expect(scans(large) / Math.max(scans(small), 100)).toBeLessThan(8);
    expect(copies(large) / Math.max(copies(small), 1_000)).toBeLessThan(8);
  }, 60_000);

  it('reads 20,000 methods and 50,000 parameters', () => {
    expect(functions(methods(20_000))).toHaveLength(20_000);
    expect(params(`def f(${Array.from({ length: 50_000 }, (_, i) => `p${i}`).join(', ')}): pass\n`)).toHaveLength(50_000);
  }, 60_000);

  it('keeps one entry for a name defined 10,000 times: the last one (row 2)', () => {
    const { declarations } = readPythonModule(`class S:\n${'  def init(self): pass\n'.repeat(10_000)}`);
    expect([...declarations].map(([name, { line }]) => [name, line])).toEqual([['S', 1], ['S.init', 10_001]]);
  }, 60_000);

  it('reads 99 nested classes, and says so for deeper ones (row 3)', () => {
    expect(functions(nested(99))).toHaveLength(1);
    const deeper = readPythonModule(nested(120));
    expect(deeper.declarations.size).toBe(99);
    expect(deeper.unread).toContain('def init');
    expect(readPythonModule(nested(1_000)).unread).not.toBe('');
  }, 60_000);

  it('builds no name longer than 512 characters (row 4)', () => {
    const long = readPythonModule(`class ${'S'.repeat(500_000)}:\n${'  def init(self): pass\n'.repeat(10_000)}`);
    expect([long.declarations.size, long.unread !== '']).toEqual([0, true]);
    const { declarations, unread } = readPythonModule(nested(20, (i) => `${'n'.repeat(100)}${i}`));
    expect(Math.max(...[...declarations.keys()].map((name) => name.length))).toBeLessThanOrEqual(512);
    expect(unread).not.toBe('');
    // One character that becomes 18 when names are normalised.
    expect(readPythonModule(`def ${'\uFDFA'.repeat(100)}(a): pass\n`).declarations.size).toBe(0);
  }, 60_000);

  it.each([
    ['spaces after def', `def${' '.repeat(1_000_000)}f(a): pass\n`],
    ['tabs after async', `async${'\t'.repeat(1_000_000)}def f(a): pass\n`],
    ['an indent', `class S:\n${' '.repeat(1_000_000)}def f(self): pass\n`],
    ['an annotation', `a:${'b'.repeat(1_000_000)}\n`],
    ['open parentheses', '('.repeat(1_000_000)],
  ])('ends on 1 MB of %s (row 7)', (_label, source) => {
    expect(() => readPythonModule(source)).not.toThrow();
  }, 60_000);
});

describe('pythonModuleView', () => {
  const module = readLazily('class _Root:\n  def r(self): pass\nclass _Base(_Root):\n  def b(self): pass\nclass _Alone: pass\nclass S(_Base):\n  def init(self): pass\ndef other(): pass\nif X:\n  def other(): pass\n');

  it('keeps a class, its members and the private classes it inherits from, under the new name', () => {
    const view = pythonModuleView(module(), 'S', 'T');
    expect([...view.declarations.keys()].toSorted()).toEqual(['T', 'T.init', '_Base', '_Base.b', '_Root', '_Root.r']);
    expect(view.declarations.get('T.init')?.signature?.name).toBe('T.init');
  });

  it('keeps one function alone', () => {
    const view = pythonModuleView(module(), 'other', 'moved');
    expect([[...view.declarations.keys()], [...view.skipped.keys()]]).toEqual([['moved'], ['moved']]);
  });

  function readLazily(source: string) {
    return () => readPythonModule(source);
  }
});

describe('isPublicPythonName', () => {
  it.each([['run', true], ['_private', false], ['__mangled', false], ['__version__', true], ['__init__', true]])('%s: %s', (name, expected) => {
    expect(isPublicPythonName(name)).toBe(expected);
  });
});

describe('initPythonSignatures', () => {
  it('names the missing step before the grammar is loaded, and hides the path of a failed load', async () => {
    resetPythonSignatures();
    try {
      expect(() => readPythonModule('def f(): pass\n')).toThrow(/await initPythonSignatures/);
    } finally {
      await initPythonSignatures(process.cwd());
    }
    expect(PYTHON_INIT_FAILED).not.toMatch(/[\\/]/);
    expect(params('def f(a): pass\n')).toEqual(['a']);
  });
});
