/**
 * `get_symbol_callers` on files that are not C# (#985): the symbol asked or why not. Real extractor, call graph index
 * and symbol graph on a throwaway workspace.
 */
import { execFileSync } from 'node:child_process';
import { chmod, copyFile, mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mocked = vi.hoisted(() => ({ workspace: undefined as unknown }));

vi.mock('vscode', async () => {
  const mock = (await import('./lmToolHarness')).vscodeLmMock();
  Object.assign(mock.workspace, {
    getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }),
    onDidSaveTextDocument: () => ({ dispose() {} }),
  });
  mocked.workspace = mock.workspace;
  return { ...mock, window: { createOutputChannel: () => ({ appendLine() {}, dispose() {} }) } };
});

import type { CallGraphIndexer } from '@/analyzer/callgraph/CallGraphIndexer';
import { SourceFileCollector } from '@/analyzer/SourceFileCollector';
import { SpiderBuilder } from '@/analyzer/SpiderBuilder';
import { CallGraphViewService } from '@/extension/services/CallGraphViewService';
import { CALL_GRAPH_NOT_BUILT } from '@/extension/services/LmCsharpTools';
import { normalizePath } from '@/shared/path';
import { createTreeSitterHarness, writeFiles } from '../../analyzer/callgraph/treeSitterHarness';
import { lmState, registerLmTools } from './lmToolHarness';

const owners = Array.from({ length: 25 }, (_, i) => `export class C${i} { many(): void {} }`).join('\n');

const LONG = `long${'g'.repeat(400)}`;

const FILES: Record<string, string> = {
  'a.ts': 'export class A { run(): void {} idle(): void {} }\nexport class B { run(): void {} }\n',
  'use.ts': "import { A, B } from './a';\nexport function useA(a: A): void { a.run(); }\nexport function useB(b: B): void { b.run(); }\n",
  'quiet.ts': 'export class A {\n  run(): void {}\n}\nexport class B {\n  run(): void {}\n}\nexport function onlyA(a: A): void { a.run(); }\n',
  'one.ts': 'export function solo(): void {}\nexport function lonely(): void {}\nexport function useSolo(): void { solo(); }\nexport class Only { only(): void {} }\nexport function useOnly(o: Only): void { o.only(); }\n',
  'loc.ts': 'export function outer(): void {\n  function helper(): void {}\n  helper();\n}\n',
  'locs.ts': 'export function first(): void {\n  function twin(): void {}\n  twin();\n}\nexport function second(): void {\n  function twin(): void {}\n  twin();\n}\n',
  'bound.ts': 'const make = () => () => {};\nexport const run = make();\nexport function outer(): void {\n  function run(): void {}\n  run();\n}\n',
  'mixed.ts': 'export function run(): void {}\nexport class Z { run(): void {} }\nexport function callRun(): void { run(); }\n',
  'constmix.ts': 'export const run = 1;\nexport class Z { run(): void {} }\n',
  'usemix.ts': "import { run } from './constmix';\nexport function readRun(): number { return run; }\n",
  'shape.ts': 'export class Shape {}\nexport interface Shape { area(): number }\n',
  'useshape.ts': "import { Shape } from './shape';\nexport function draw(s: Shape): void { new Shape(); }\n",
  'ghost.ts': 'export class Ghost {}\nexport interface Ghost { x: number }\n',
  'dup.js': 'function f() {}\nfunction f() {}\nfunction g() { f(); }\nmodule.exports = { g };\n',
  'many.ts': `${owners}\n`,
  'barrel.ts': "export { solo } from './one';\n",
  'usebarrel.ts': "import { solo } from './barrel';\nexport function viaBarrel(): void { solo(); }\n",
  'arrows.ts': 'export class P { go = () => 1; }\nexport class Q { go = () => 2; }\n',
  'proto.ts': 'export class A { constructor() {} }\nexport class B { constructor() {} }\n',
  'manyfn.ts': `export function many(): void {}\n${owners}\n`,
  'dflt.ts': 'const value = 1;\nexport default value;\n',
  'usedflt.ts': "import value from './dflt';\nexport function readDefault(): number { return value; }\n",
  'm.py': 'TIMEOUT = 3\n\nclass A:\n    def run(self):\n        pass\n\nclass B:\n    def run(self):\n        pass\n\ndef use_a(a: A):\n    a.run()\n\ndef use_b(b: B):\n    b.run()\n',
  'usem.py': 'from m import TIMEOUT\n\ndef wait():\n    return TIMEOUT\n',
  'r.rs': 'pub struct A;\nimpl A {\n    pub fn run(&self) {}\n}\npub struct B;\nimpl B {\n    pub fn run(&self) {}\n}\nfn use_a(a: A) {\n    a.run();\n}\nfn use_b(b: B) {\n    b.run();\n}\n',
  'g.go': 'package main\n\nconst Unused = 1\n\ntype A struct{}\n\nfunc (a A) Run() {}\n\ntype B struct{}\n\nfunc (b B) Run() {}\n\nfunc useA(a A) {\n\ta.Run()\n}\n\nfunc useB(b B) {\n\tb.Run()\n}\n',
  'A.java': 'public class A {\n    public void run() {}\n}\n',
  'B.java': 'public class B {\n    public void run() {}\n}\n',
  'Outer.java': 'public class Outer {\n    static class Inner {\n        void Outer() {}\n    }\n}\n',
  'X.java': 'public class X {\n    public X() {}\n    public X(int a) {}\n}\n',
  'ring.ts': "import type { Ring as Next } from './ringBarrel';\nexport interface Ring { next?: Next }\n",
  'ringBarrel.ts': "export type { Ring } from './ring';\n",
  'self.ts': 'export type Lone = { next?: Lone };\nexport interface Chain { next?: Chain }\nexport function again(n: number): void { if (n > 0) again(n - 1); }\nexport class Rec { loop(): void { this.loop(); } }\n',
  'self.py': 'def again(n):\n    if n:\n        again(n - 1)\n',
  'long.ts': `export function ${LONG}(): void {}\nexport class L { ${LONG}(): void {} }\nexport function useLong(): void { ${LONG}(); }\n`,
  'over.ts': `${"export function over(a: string): void;\n".repeat(300)}export function over(a: unknown): void {}\nexport function useOver(): void { over('x'); }\n`,
  'slow.ts': 'export class Slow { slow(): void {} }\nexport function useSlow(s: Slow): void { s.slow(); }\n',
  'Main.java': 'public class Main {\n    void useA(A a) {\n        a.run();\n    }\n    void useB(B b) {\n        b.run();\n    }\n    void make() {\n        new X();\n    }\n}\n',
};
const EXTRA_FILES = { 'unindexed.ts': 'export function late(): void {}\n', 'd.ts/keep.txt': '', 'Cs.cs': 'class Cs { void Run() {} }\n' };

type Answer = {
  error?: string;
  note?: string;
  source?: string;
  callerCount?: number;
  callers?: Array<{ callerSymbolId: string; line: number | null; relation: string; isTypeOnly: boolean }>;
};

describe('get_symbol_callers answers for the symbol asked (#985)', () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  let spider: ReturnType<SpiderBuilder['build']>;
  let callGraph: unknown;

  async function invokeRaw(input: Record<string, unknown>): Promise<string> {
    const tool = lmState.tools.get('graph-it-live_get_symbol_callers')!;
    return (await tool.invoke({ input: { response_format: 'json', ...input } }, { isCancellationRequested: false })).content[0].value;
  }
  async function ask(file: string, symbolName: string, extra: Record<string, unknown> = {}): Promise<Answer> {
    const text = await invokeRaw({ filePath: file, symbolName, ...extra });
    return JSON.parse(text) as Answer;
  }
  async function refused(file: string, symbolName: string, extra: Record<string, unknown> = {}): Promise<string> {
    const text = await invokeRaw({ filePath: file, symbolName, ...extra }).catch((error: Error) => JSON.stringify({ error: error.message }));
    const { error } = JSON.parse(text) as Answer;
    expect(error, `${file} ${symbolName}: ${text}`).toBeTypeOf('string');
    expect(error).not.toContain(harness.root);
    expect(error).not.toContain('\n');
    return error!;
  }
  /** The caller names, sorted, without their file. */
  const names = (answer: Answer): string[] => {
    expect(answer.error).toBeUndefined();
    return answer.callers!.map((caller) => caller.callerSymbolId.slice(caller.callerSymbolId.lastIndexOf(':') + 1).replace(/^.*\./, '')).sort();
  };

  beforeAll(async () => {
    harness = await createTreeSitterHarness('gil-lm-callers-');
    await copyFile('node_modules/sql.js/dist/sql-wasm.wasm', path.join(harness.root, 'dist/wasm/sqljs.wasm'));
    await writeFiles(harness.root, { ...FILES, ...EXTRA_FILES, 'package.json': '{}' });
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
    spider = new SpiderBuilder().withRootDir(harness.root).withReverseIndex(true).withExtensionPath(harness.root).build();
    await spider.buildFullIndex();
    callGraph = { getCallGraphIndexerForLmTools: () => indexer, ensureFreshForQuery: async () => indexer, withFreshIndex: async (_root: string, read: (held: typeof indexer) => unknown) => read(indexer) };
    await registerLmTools(harness.root, spider, () => callGraph);
  }, 120_000);

  afterAll(async () => {
    indexer.dispose();
    await spider.dispose();
    await harness.dispose();
  });

  describe.each([
    { language: 'TypeScript', file: 'a.ts', run: 'run', a: 'A.run', b: 'B.run', useA: 'useA', useB: 'useB' },
    { language: 'Python', file: 'm.py', run: 'run', a: 'A.run', b: 'B.run', useA: 'use_a', useB: 'use_b' },
    { language: 'Rust', file: 'r.rs', run: 'run', a: 'A.run', b: 'B.run', useA: 'use_a', useB: 'use_b' },
    { language: 'Go', file: 'g.go', run: 'Run', a: 'A.Run', b: 'B.Run', useA: 'useA', useB: 'useB' },
  ])('$language', ({ file, run, a, b, useA, useB }) => {
    it('refuses a name two types declare and lists both', async () => {
      const error = await refused(file, run);
      expect(error).toContain(`${a} (line `);
      expect(error).toContain(`${b} (line `);
    });

    it('gives each owner its own callers', async () => {
      expect(names(await ask(file, a))).toEqual([useA]);
      expect(names(await ask(file, b))).toEqual([useB]);
    });

    it('refuses an unknown name with the closest ones', async () => {
      expect(await refused(file, `${a}x`)).toMatch(/not found in the call graph index of .*Did you mean: /);
    });
  });

  it('Java: each class file gives the callers of its own method', async () => {
    expect(names(await ask('A.java', 'A.run'))).toEqual(['useA']);
    expect(names(await ask('B.java', 'run'))).toEqual(['useB']);
  });

  it('gives [] with a note, never another owner callers, to a method nothing calls', async () => {
    expect(names(await ask('quiet.ts', 'A.run'))).toEqual(['onlyA']);
    const quiet = await ask('quiet.ts', 'B.run');
    expect(quiet).toMatchObject({ callerCount: 0 });
    expect(quiet.note).toContain('does not prove the change is safe');
  });

  it('answers a name with no homonym, and says callers may be missing', async () => {
    const solo = await ask('one.ts', 'solo');
    expect(names(solo)).toContain('useSolo');
    expect(solo).toMatchObject({ source: 'call-graph' });
    expect(solo.note).toContain('some callers may be missing');
    expect(solo.note).toContain('A use as a value');
    expect(names(await ask('one.ts', 'only'))).toEqual(['useOnly']);
    expect((await ask('one.ts', 'lonely')).note).toContain('No caller of');
  });

  // Ring names itself through a barrel: only the symbol graph reports that use.
  it.each([['self.ts', 'Lone'], ['self.ts', 'Chain'], ['ring.ts', 'Ring']])('in %s, does not list the type %s as a caller of itself', async (file, name) => {
    for (const includeTypeOnly of [true, false]) {
      const answer = await ask(file, name, { includeTypeOnly });
      expect(answer).toMatchObject({ callerCount: 0 });
      expect(answer.note).not.toContain('includeTypeOnly');
    }
  });

  it.each([
    { file: 'self.ts', symbol: 'again', caller: 'again' },
    { file: 'self.ts', symbol: 'Rec.loop', caller: 'loop' },
    { file: 'self.py', symbol: 'again', caller: 'again' },
  ])('lists the recursion of $symbol in $file', async ({ file, symbol, caller }) => {
    for (const includeTypeOnly of [true, false]) expect(names(await ask(file, symbol, { includeTypeOnly }))).toEqual([caller]);
  });

  it('shortens a long name in the note and in the errors', async () => {
    const answer = await ask('long.ts', LONG);
    expect(names(answer)).toEqual(['useLong']);
    for (const text of [answer.note!, await refused('long.ts', `${LONG}x`)]) {
      expect(text).toContain('…');
      expect(text).not.toContain(LONG);
    }
  });

  it('answers a function with 300 overloads in a short note', async () => {
    const answer = await ask('over.ts', 'over');
    expect(names(answer)).toEqual(['useOver']);
    expect(answer.note!.length).toBeLessThan(700);
  });

  it('gives the line of a local function, even the only one', async () => {
    const one = await ask('loc.ts', 'helper');
    expect(names(one)).toEqual(['outer']);
    expect(one.note).toContain("'helper' is a local function (line 2)");
    const bound = await ask('bound.ts', 'run');
    expect(names(bound)).toEqual(['outer']);
    expect(bound.note).toContain("'run' is a local function (line 4)");
  });

  it('cannot determine the callers of two locals of one name, whose calls the index does not record', async () => {
    expect(await refused('locs.ts', 'twin')).toBe(
      "Callers of 'twin' in locs.ts could not be determined. Search the workspace text for the name. 'twin' is declared several times (lines 2, 6).",
    );
  });

  it('lists the caller found for one of two locals of one name', async () => {
    const db = indexer.getDb();
    const ids = (name: string) => db.exec('SELECT id FROM nodes WHERE name = ? AND path = ?', [name, normalizePath(path.join(harness.root, 'locs.ts'))])[0].values;
    db.run("INSERT INTO edges (source_id, target_id, type_relation, source_line, indexed_at) VALUES (?, ?, 'CALLS', 2, 0)", [ids('first')[0][0], ids('twin')[0][0]]);
    try {
      const answer = await ask('locs.ts', 'twin');
      expect(names(answer)).toEqual(['first']);
      expect(answer.note).toContain('declared several times (lines 2, 6)');
    } finally {
      db.run('DELETE FROM edges WHERE target_id = ?', [ids('twin')[0][0]]);
    }
  });

  it('answers the function beside a method of the same name, and names the method', async () => {
    const answer = await ask('mixed.ts', 'run');
    expect(names(answer)).toEqual(['callRun']);
    expect(answer.note).toContain('Members of the same name are not included: Z.run (line 2)');
  });

  it('warns that the callers of a constant may include those of a method', async () => {
    const answer = await ask('constmix.ts', 'run');
    expect(names(answer)).toEqual(['readRun']);
    expect(answer).toMatchObject({ source: 'symbol-dependents' });
    expect(answer.note).toContain('may include those of Z.run (line 2)');
  });

  it('merges a class and an interface of one name, without duplicates', async () => {
    const answer = await ask('shape.ts', 'Shape', { includeTypeOnly: true });
    expect(names(answer)).toEqual(['draw']);
    expect(answer.note).toContain('declared several times (lines 1, 2)');
  });

  it('cannot determine the callers of a name declared twice that nothing points at', async () => {
    expect(await refused('ghost.ts', 'Ghost')).toContain('could not be determined');
  });

  it('answers a function declared twice from both sources', async () => {
    const answer = await ask('dup.js', 'f');
    expect(names(answer)).toEqual(['g']);
    expect(answer.note).toContain('declared several times (lines 1, 2)');
  });

  it('names at most 20 owners of an ambiguous name', async () => {
    const error = await refused('many.ts', 'many');
    expect(error).toContain('matches members of 25 owners');
    expect(error).toContain('and 5 more');
  });

  it('answers a function beside 25 methods of its name, listing 20', async () => {
    const answer = await ask('manyfn.ts', 'many');
    expect(answer).toMatchObject({ callerCount: 0 });
    expect(answer.note).toContain('and 5 more');
  });

  it('reads the symbol graph for a TypeScript default export', async () => {
    expect(await ask('dflt.ts', 'default')).toMatchObject({ source: 'symbol-dependents', callerCount: 1 });
  });

  it('says the callers could not be determined when the symbol graph fails, without its message', async () => {
    const dependents = vi.spyOn(spider, 'getSymbolDependents').mockRejectedValue(new Error(`boom ${harness.root}`));
    const graph = vi.spyOn(spider, 'getSymbolGraph').mockRejectedValue(new Error('boom'));
    try {
      expect(await refused('a.ts', 'rum')).toBe("Callers of 'rum' in a.ts could not be determined. Search the workspace text for the name.");
    } finally {
      dependents.mockRestore();
      graph.mockRestore();
    }
  });

  it('reads the symbol graph for a name without an index row', async () => {
    expect(await ask('barrel.ts', 'solo')).toMatchObject({ source: 'symbol-dependents', callerCount: 1 });
    expect(await ask('m.py', 'TIMEOUT')).toMatchObject({ source: 'symbol-dependents' });
    expect(await refused('arrows.ts', 'go')).toContain('P.go (line 1), Q.go (line 2)');
    expect(await refused('g.go', 'Unused')).toContain('not found in the call graph index of g.go');
  });

  it('is not ambiguous on a Java type with two constructors', async () => {
    const plain = await ask('X.java', 'X');
    expect(plain).toMatchObject({ callerCount: 0 });
    expect(plain.note).toContain('includeTypeOnly');
    expect(plain.note).not.toContain('qualified name');
    // A method named like the outer class is no constructor.
    expect((await ask('Outer.java', 'Outer')).note).toContain('Outer.Inner.Outer (line 3)');
    expect(names(await ask('X.java', 'X', { includeTypeOnly: true }))).toEqual(['make']);
  });

  it('refuses constructor when two classes declare it', async () => {
    expect(await refused('proto.ts', 'constructor')).toContain('A.constructor (line 1), B.constructor (line 2)');
  });

  it.each([
    '', '   ', '.', '..', '.run', 'A.', 'A..run', 'run.', "run' OR '1'='1", 'run"; DROP TABLE nodes;--', '%', 'r_n',
    'A.run:1', '__proto__', 'toString', 'hasOwnProperty',
  ])('does not find %j, and the next call still answers', async (symbolName) => {
    expect(await refused('a.ts', symbolName)).toContain('not found in the call graph index of a.ts');
    expect(names(await ask('a.ts', 'A.run'))).toEqual(['useA']);
  });

  it('suggests the qualified names for a mistyped member', async () => {
    expect(await refused('a.ts', '.run')).toMatch(/Did you mean: .*A\.run.*B\.run/);
  });

  it('shows control characters of a name escaped', async () => {
    const error = await refused('a.ts', 'ru\nIG\u001B\u202E\u200B');
    expect(error).toContain(String.raw`ru\u{A}IG\u{1B}\u{202E}\u{200B}`);
  });

  it.each([
    { input: { symbolName: undefined }, parameter: 'symbolName' },
    { input: { symbolName: 42 }, parameter: 'symbolName' },
    { input: { symbolName: ['run'] }, parameter: 'symbolName' },
    { input: { filePath: 42 }, parameter: 'filePath' },
    { input: { includeTypeOnly: 'yes' }, parameter: 'includeTypeOnly' },
    { input: { startLine: 3 }, parameter: 'startLine' },
    { input: { symbolName: 'z'.repeat(501) }, parameter: 'symbolName' },
    { input: { symbolName: 'z\0z' }, parameter: 'symbolName' },
  ])('refuses the parameters $input', async ({ input, parameter }) => {
    const error = await refused('a.ts', 'run', input);
    expect(error).toContain(parameter);
    // Only the shared preview of a refused value is echoed.
    expect(error.length).toBeLessThan(300);
  });

  it.each(['', '.', 'd.ts'])('refuses %j as it names no file', async (file) => {
    expect(await refused(file, 'run')).toContain('must name a file');
  });

  it.each([String.raw`C:\ws\a.ts`, String.raw`..\a.ts`, String.raw`\\server\share\a.ts`])('refuses the Windows path %s', async (file) => {
    expect(await refused(file, 'run')).toMatch(/File not found|must remain inside an open workspace folder/);
  });

  it.skipIf(os.platform() === 'win32')('refuses a named pipe without waiting on it', async () => {
    execFileSync('mkfifo', [path.join(harness.root, 'pipe.ts')]);
    expect(await refused('pipe.ts', 'run')).toContain('must name a file');
  });

  it('reports an absent file with the closest one', async () => {
    expect(await refused('ab.ts', 'run')).toContain('File not found: ab.ts. Did you mean: ');
    expect(await refused(path.join(harness.root, 'ab.ts'), 'run')).toContain('File not found: ab.ts.');
  });

  it('keeps the root out of the toon and markdown errors', async () => {
    for (const format of ['toon', 'markdown']) {
      const text = await invokeRaw({ filePath: path.join(harness.root, 'a.ts'), symbolName: 'rum', response_format: format });
      expect(text).toContain('not found');
      expect(text).not.toContain(harness.root);
    }
  });

  it('refuses a file the index does not hold, without asking the symbol graph who uses the name', async () => {
    const dependents = vi.spyOn(spider, 'getSymbolDependents');
    try {
      expect(await refused('unindexed.ts', 'late')).toBe('unindexed.ts is not in the call graph index, so its callers could not be determined. Ask graph-it-live_get_symbol_dependents, which does not read that index.');
      expect(dependents).not.toHaveBeenCalled();
    } finally {
      dependents.mockRestore();
    }
  });

  /** What Show Call Graph leaves for a file the workspace walk does not visit: its own row, none of its callers. */
  const shown = (file: string) =>
    indexer.getDb().run("INSERT INTO file_index (path, lang, last_modified, indexed_at) VALUES (?, 'typescript', 0, 0)", [normalizePath(path.join(harness.root, file))]);

  it.skipIf(os.platform() === 'win32')('names the target of a link, also once Show Call Graph has indexed the link', async () => {
    await writeFiles(harness.root, { 'real/r.ts': 'export function r() {}\n' });
    await symlink(path.join(harness.root, 'a.ts'), path.join(harness.root, 'link.ts'));
    await symlink(path.join(harness.root, 'real'), path.join(harness.root, 'linked'));
    const why = 'is reached through a symbolic link, which the call graph index does not follow, so its callers could not be determined.';
    for (const [link, name, target] of [['link.ts', 'A.run', 'a.ts'], ['linked/r.ts', 'r', 'real/r.ts']]) {
      expect(await refused(link, name)).toBe(`${link} ${why} Ask for ${target}.`);
      shown(link);
      expect(await refused(link, name)).toBe(`${link} ${why} Ask for ${target}.`);
    }
  });

  it.each([
    ['node_modules/p/i.ts', 'ignored folder, .gitignore or .graphitignore'],
    ['.hidden/h.ts', 'ignored folder, .gitignore or .graphitignore'],
    ['generated/g.ts', 'ignored folder, .gitignore or .graphitignore'],
    ['UPPER.TS', 'its extension is not in lower case'],
  ])('refuses %s, which the index leaves out, also once shown', async (file, reason) => {
    await writeFiles(harness.root, { [file]: 'export function late() {}\n', '.gitignore': '/generated/\n' });
    const why = `${file} is left out of the call graph index (${reason}), so its callers could not be determined.`;
    expect(await refused(file, 'late')).toBe(why);
    shown(file);
    expect(await refused(file, 'late')).toBe(why);
  });

  it('refuses exactly the files the workspace walk leaves out', async () => {
    const files = [
      'walk/plain.ts', 'walk/.dot.ts', 'walk/mod.py', 'walk/LOUD.TS', 'walk/Mixed.Py', 'walk/node_modules/p/i.ts', 'walk/.hidden/h.ts',
      'walk/drop.gen.ts', 'walk/keep.gen.ts', 'walk/cut/c.ts', 'walk/cut/kept/k.ts', 'walk/closed/kept.ts', 'walk/private/p.ts', 'walk/nested/n.ts',
    ];
    await writeFiles(harness.root, {
      ...Object.fromEntries(files.map((file) => [file, ''])),
      'walk/nested/.gitignore': '*.ts\n',
      '.gitignore': '*.gen.ts\n!keep.gen.ts\n/walk/cut/*\n!/walk/cut/kept/\n/walk/closed/\n!/walk/closed/kept.ts\n',
      '.graphitignore': '/walk/private/\n',
    });
    if (os.platform() !== 'win32') {
      await symlink(path.join(harness.root, 'walk/plain.ts'), path.join(harness.root, 'walk/link.ts'));
      await symlink(path.join(harness.root, 'walk/cut/kept'), path.join(harness.root, 'walk/linked'));
      files.push('walk/link.ts', 'walk/linked/k.ts');
    }
    const walked = new Set((await new SourceFileCollector({ excludeNodeModules: true }).collectAllSourceFiles(harness.root)).map(normalizePath));
    const accepted: string[] = [];
    for (const file of files) {
      shown(file);
      // With a row, a file the check accepts goes on to the symbol lookup.
      if ((await refused(file, 'late')).includes('not found in the call graph index of')) accepted.push(file);
    }
    expect(accepted).toEqual(files.filter((file) => walked.has(normalizePath(path.join(harness.root, file)))));
    expect(accepted).toEqual(expect.arrayContaining(['walk/plain.ts', 'walk/.dot.ts', 'walk/keep.gen.ts', 'walk/cut/kept/k.ts']));
    expect(accepted).not.toContain('walk/LOUD.TS');
  });

  it('says a file is in no supported language', async () => {
    await writeFiles(harness.root, { 'notes.txt': 'run\n' });
    expect(await refused('notes.txt', 'run')).toBe('notes.txt is not in a language the call graph index supports, so its callers could not be determined.');
  });

  it('gives the reason a file is not indexed', async () => {
    await writeFiles(harness.root, { 'bad.rs': 'fn run() {}\nfn run() {}\n' });
    indexer.getDb().run("INSERT INTO file_index (path, lang, last_modified, indexed_at, index_error) VALUES (?, 'rust', 0, 0, 'limit exceeded')", [
      normalizePath(path.join(harness.root, 'bad.rs')),
    ]);
    expect(await refused('bad.rs', 'run')).toBe('bad.rs is not indexed in the call graph (limit exceeded). Its symbols and calls are not available.');
  });

  it.each([
    { row: 'method', name: 'idle', symbol: 'A.idle' },
    { row: 'top-level function', name: 'lonely', symbol: 'lonely' },
  ])('reports an invalid index row of a $row', async ({ name, symbol }) => {
    const db = indexer.getDb();
    const [[id, line]] = db.exec('SELECT id, start_line FROM nodes WHERE name = ?', [name])[0].values;
    db.run('UPDATE nodes SET start_line = 1.5 WHERE id = ?', [id]);
    try {
      expect(await refused(symbol === 'lonely' ? 'one.ts' : 'a.ts', symbol)).toContain('run rebuild_index');
    } finally {
      db.run('UPDATE nodes SET start_line = ? WHERE id = ?', [line, id]);
    }
  });

  it.each([
    { state: 'not built', service: null, message: CALL_GRAPH_NOT_BUILT },
    { state: 'being rebuilt', service: { withFreshIndex: async () => { throw new Error('call graph is re-indexing, retry'); } }, message: 'call graph is re-indexing, retry' },
  ])('says the index is $state instead of answering', async ({ service, message }) => {
    const built = callGraph;
    callGraph = service;
    try {
      expect(await refused('a.ts', 'run')).toBe(message);
    } finally {
      callGraph = built;
    }
  });

  it('escapes the control characters of an absent file and of its closest one', async () => {
    await writeFiles(harness.root, { 'n\u202Eme.ts': '' });
    const absent = await refused('n\u202Eme\n.ts', 'run');
    expect(absent).toContain(String.raw`File not found: n\u{202E}me\u{A}.ts. Did you mean: `);
    expect(absent).toContain(String.raw`n\u{202E}me.ts`);
    expect(await refused('n\u202Eme.ts', 'run')).toContain(String.raw`n\u{202E}me.ts is not in the call graph index`);
  });

  it.skipIf(os.platform() === 'win32')('refuses a path outside the workspace, direct or through a link', async () => {
    await symlink(os.tmpdir(), path.join(harness.root, 'out'));
    for (const file of ['../elsewhere.ts', 'out/elsewhere.ts']) {
      expect(await refused(file, 'run')).toBe('File path must remain inside an open workspace folder.');
    }
  });

  it('suggests nothing for a 500 character name', async () => {
    expect(await refused('a.ts', 'z'.repeat(500))).not.toContain('Did you mean');
  });

  it('tells a nested owner from a top-level one of the same name', async () => {
    await harness.indexInto(indexer, { 'nest.py': 'class B:\n    def run(self):\n        pass\n\nclass A:\n    class B:\n        def run(self):\n            pass\n\ndef use_b(b: B):\n    b.run()\n' });
    // The index records no call here: an empty list would read as "nothing calls it".
    expect(await refused('nest.py', 'B.run')).toBe(
      "Callers of 'B.run' in nest.py could not be determined. Search the workspace text for the name. 'B' is declared several times (lines 1, 6).",
    );
  });

  it('lists the caller found for a method whose class name is declared twice', async () => {
    await harness.indexInto(indexer, { 'twice.ts': 'export class M { run(): void {} }\nexport interface M { x: number }\nexport function useM(m: M): void { m.run(); }\n' });
    expect(names(await ask('twice.ts', 'M.run'))).toEqual(['useM']);
  });

  it.skipIf(os.platform() === 'win32')('keeps the root out of the error on an unreadable file', async () => {
    const file = path.join(harness.root, 'one.ts');
    await chmod(file, 0o000);
    try {
      for (const format of ['json', 'toon']) {
        const text = await invokeRaw({ filePath: file, symbolName: 'sole', response_format: format });
        expect(text).toContain('one.ts');
        expect(text).not.toContain(harness.root);
      }
    } finally {
      await chmod(file, 0o644);
    }
  });

  it.skipIf(os.platform() === 'win32')('keeps the root out of the error on an absent file in a folder that cannot be listed', async () => {
    const folder = path.join(harness.root, 'closed');
    await writeFiles(harness.root, { 'closed/in.ts': '' });
    await chmod(folder, 0o300);
    try {
      expect(await refused('closed/im.ts', 'run')).toBe('File not found: closed/im.ts.');
      const toon = await invokeRaw({ filePath: 'closed/im.ts', symbolName: 'run', response_format: 'toon' });
      expect(toon).toContain('File not found: closed/im.ts.');
      expect(toon).not.toContain(harness.root);
    } finally {
      await chmod(folder, 0o755);
    }
  });

  it.each(['a.ts', 'Cs.cs'])('keeps the extension path out of the error on %s when the index engine is missing', async (file) => {
    const built = callGraph;
    const service = new CallGraphViewService({ subscriptions: [], extensionPath: path.join(harness.root, 'absent') } as never, async () => [], () => harness.root);
    callGraph = service;
    try {
      expect(await refused(file, 'run')).toBe('The call graph index could not be read (ENOENT). Reload the VS Code window; if it fails again, reinstall Graph-It-Live.');
      const toon = await invokeRaw({ filePath: file, symbolName: 'run', response_format: 'toon' });
      expect(toon).toContain('could not be read (ENOENT)');
      expect(toon).not.toContain(harness.root);
    } finally {
      callGraph = built;
      await service.disposeAsync();
    }
  });

  it('cannot determine the callers in a file of a second workspace folder', async () => {
    const other = await mkdtemp(path.join(os.tmpdir(), 'gil-lm-second-'));
    const folders = vi.spyOn(mocked.workspace as { workspaceFolders: unknown }, 'workspaceFolders', 'get')
      .mockReturnValue([{ uri: { fsPath: harness.root } }, { uri: { fsPath: other } }] as never);
    try {
      await writeFiles(other, { 'second.ts': 'export class S { run(): void {} }\n' });
      const file = path.join(other, 'second.ts');
      const error = await refused(file, 'S.run');
      expect(error).toBe('second.ts is outside the indexed workspace folder, so its callers could not be determined. Open its folder alone in VS Code, then ask again.');
      // Show Call Graph adds the file itself, without the files that call it.
      indexer.getDb().run("INSERT INTO file_index (path, lang, last_modified, indexed_at) VALUES (?, 'typescript', 0, 0)", [normalizePath(file)]);
      expect(await refused(file, 'S.run')).toBe(error);
      expect(error).not.toContain(other);
      expect(error).not.toContain('../');
    } finally {
      folders.mockRestore();
      await rm(other, { recursive: true, force: true });
    }
  });

  describe('one entry per caller symbol', () => {
    const at = (file: string) => normalizePath(path.join(harness.root, file));
    /** Adds caller edges on `lonely`, which nothing calls, and removes them afterwards. */
    async function withEdges(rows: Array<[relation: string, line: number, name: string, file: string]>): Promise<Answer> {
      const db = indexer.getDb();
      const target = db.exec("SELECT id FROM nodes WHERE name = 'lonely'")[0].values[0][0] as string;
      for (const [relation, line, name, file] of rows) {
        db.run("INSERT OR IGNORE INTO file_index (path, lang, last_modified, indexed_at) VALUES (?, 'typescript', -1, 0)", [at(file)]);
        db.run(
          "INSERT OR IGNORE INTO nodes (id, name, type, lang, path, folder, start_line, end_line, start_col, indexed_at) VALUES (?, ?, 'function', 'typescript', ?, '', 0, 0, 0, 0)",
          [`fake:${name}`, name, at(file)],
        );
        db.run('INSERT INTO edges (source_id, target_id, type_relation, source_line, indexed_at) VALUES (?, ?, ?, ?, 0)', [`fake:${name}`, target, relation, line]);
      }
      try {
        return await ask('one.ts', 'lonely', { includeTypeOnly: true });
      } finally {
        db.run("DELETE FROM edges WHERE source_id LIKE 'fake:%'");
        db.run("DELETE FROM nodes WHERE id LIKE 'fake:%'");
        db.run('DELETE FROM file_index WHERE last_modified = -1');
      }
    }

    it('keeps the first call of a caller, 1-based', async () => {
      const answer = await withEdges([['CALLS', 12, 'runB', 'b.ts'], ['CALLS', 4, 'runC', 'c.ts']]);
      expect(answer).toMatchObject({ source: 'call-graph', callerCount: 2, runtimeCallerCount: 2, typeOnlyCallerCount: 0, callerFiles: ['b.ts', 'c.ts'] });
      expect(answer.callers!.map((c) => [c.callerSymbolId, c.line])).toEqual([['b.ts:runB', 13], ['c.ts:runC', 5]]);
    });

    it('reads a caller row that points outside the workspace as a name, never as a file', async () => {
      const answer = await withEdges([['CALLS', 1, 'forged', '../../outside.ts']]);
      expect(answer).toMatchObject({ callerCount: 1, callerFiles: ['[external:outside.ts]'] });
      expect(JSON.stringify(answer)).not.toContain(harness.root);
      expect(answer.callers![0].callerSymbolId).toBe('[external:outside.ts:forged]');
    });

    it.each([
      { title: 'a call over a reference', rows: [['REFERENCES', 3], ['CALLS', 8]], expected: ['CALLS', 9, false] },
      { title: 'a reference over a type use', rows: [['USES', 1], ['REFERENCES', 5]], expected: ['REFERENCES', 6, false] },
      { title: 'a type use alone, as type-only', rows: [['USES', 3]], expected: ['USES', 4, true] },
    ] as const)('keeps $title', async ({ rows, expected }) => {
      const answer = await withEdges(rows.map(([relation, line]) => [relation, line, 'Page', 'Page.tsx']));
      expect(answer.callers!.map((c) => [c.relation, c.line, c.isTypeOnly])).toEqual([expected]);
    });

    const dependent = (sourceSymbolId: string, isTypeOnly?: boolean, relation?: 'REFERENCES') => ({
      sourceSymbolId, targetSymbolId: 'one.ts:lonely', targetFilePath: 'one.ts', isTypeOnly, relation,
    });
    async function fromDependents(dependents: ReturnType<typeof dependent>[], includeTypeOnly = false) {
      const spy = vi.spyOn(spider, 'getSymbolDependents').mockResolvedValue(dependents as never);
      try {
        const answer = await ask('one.ts', 'lonely', { includeTypeOnly });
        // Ids outside the workspace are raw on POSIX and `[external:<basename>]` on Windows: compare `basename:symbol`.
        return answer.callers!.map((c) => [
          c.callerSymbolId.replaceAll(/(?:^\[external:)|(?:\]$)/g, '').split(/[\\/]/).pop(),
          c.relation,
        ]);
      } finally {
        spy.mockRestore();
      }
    }

    it.each([
      {
        title: 'keeps one entry per caller and labels references and type uses',
        dependents: [dependent('/ws/Page.tsx:Page', false, 'REFERENCES'), dependent('/ws/b.ts:runB'), dependent('/ws/b.ts:runB'), dependent('/ws/types.ts:Shape', true)],
        includeTypeOnly: true,
        expected: [['Page.tsx:Page', 'REFERENCES'], ['b.ts:runB', 'CALLS'], ['types.ts:Shape', 'USES']],
      },
      {
        title: 'drops the (file) caller of a file that also has a symbol caller, whatever the order',
        dependents: [dependent('/ws/b.ts:(file)'), dependent('/ws/b.ts:runB'), dependent('/ws/c.ts:(file)')],
        includeTypeOnly: false,
        expected: [['b.ts:runB', 'CALLS'], ['c.ts:(file)', 'CALLS']],
      },
      {
        title: 'keeps one (file) entry per Windows file and drops it beside a symbol, with mixed separators',
        dependents: [
          dependent(String.raw`C:\ws\a.ts:(file)`), dependent(String.raw`C:\ws\a.ts:(file)`), dependent(String.raw`C:\ws\b.ts:runB`),
          dependent(String.raw`C:\ws\b.ts:(file)`), dependent('C:/ws/c.ts:(file)'), dependent(String.raw`C:\ws\c.ts:runC`),
        ],
        includeTypeOnly: false,
        expected: [['a.ts:(file)', 'CALLS'], ['b.ts:runB', 'CALLS'], ['c.ts:runC', 'CALLS']],
      },
      {
        title: 'skips a type-only caller unless includeTypeOnly is set',
        dependents: [dependent('/ws/types.ts:(file)', true)],
        includeTypeOnly: false,
        expected: [],
      },
      {
        title: 'keeps a type-only (file) caller with includeTypeOnly',
        dependents: [dependent('/ws/types.ts:(file)', true)],
        includeTypeOnly: true,
        expected: [['types.ts:(file)', 'USES']],
      },
    ])('from the symbol graph: $title', async ({ dependents, includeTypeOnly, expected }) => {
      expect(await fromDependents(dependents, includeTypeOnly)).toEqual(expected);
    });
  });

  it('joins the index load in flight instead of answering that there is none', async () => {
    const built = callGraph;
    const service = new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => [], () => harness.root);
    callGraph = service;
    try {
      const loading = service.indexWorkspaceIfNeeded(harness.root);
      expect(service.getCallGraphIndexerForLmTools()).toBeNull();
      const tool = lmState.tools.get('graph-it-live_query_call_graph')!;
      const input = { filePath: 'a.ts', symbolName: 'run', response_format: 'json' };
      const text = (await tool.invoke({ input }, { isCancellationRequested: false })).content[0].value;
      expect(JSON.parse(text)).not.toHaveProperty('error');
      await loading;
    } finally {
      callGraph = built;
      await service.disposeAsync();
    }
  }, 60_000);

  it('answers a call made as the index is invalidated, and one the invalidation overtakes', async () => {
    const built = callGraph;
    const service = new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => [], () => harness.root);
    callGraph = service;
    try {
      await service.indexWorkspaceIfNeeded(harness.root);
      const dropped = service.invalidateIndex();
      expect(names(await ask('a.ts', 'A.run'))).toEqual(['useA']);
      await dropped;

      const overtaken = ask('a.ts', 'A.run');
      const invalidated = service.invalidateIndex();
      const later = ask('a.ts', 'B.run');
      const [first, , second] = await Promise.all([overtaken, invalidated, later]);
      expect(names(first)).toEqual(['useA']);
      expect(names(second)).toEqual(['useB']);
    } finally {
      callGraph = built;
      await service.disposeAsync();
    }
  }, 60_000);

  it('answers from the file as saved when another query refreshes the index while the symbol graph is read', async () => {
    const built = callGraph;
    const service = new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => [], () => harness.root);
    callGraph = service;
    const read = spider.getSymbolGraph.bind(spider);
    let started = () => {};
    let release = () => {};
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    const graph = vi.spyOn(spider, 'getSymbolGraph').mockImplementationOnce(async (file) => {
      started();
      await released;
      return read(file);
    });
    try {
      await service.indexWorkspaceIfNeeded(harness.root);
      const delayed = ask('slow.ts', 'slow');
      await reading;
      await writeFiles(harness.root, { 'slow.ts': `// moved\n// down\n${FILES['slow.ts']}` });
      service.markFileChanged(path.join(harness.root, 'slow.ts'), 'change');
      const saved = await ask('slow.ts', 'Slow.slow');
      expect(saved.callers).toMatchObject([{ callerSymbolId: 'slow.ts:useSlow', line: 4 }]);
      release();
      expect((await delayed).callers).toEqual(saved.callers);
    } finally {
      release();
      graph.mockRestore();
      callGraph = built;
      await service.disposeAsync();
    }
  }, 60_000);

  it('builds the index on demand on a cold start', async () => {
    const built = callGraph;
    const service = new CallGraphViewService({ subscriptions: [], extensionPath: harness.root } as never, async () => [], () => harness.root);
    callGraph = service;
    try {
      expect(names(await ask('a.ts', 'A.run'))).toEqual(['useA']);
    } finally {
      callGraph = built;
      service.dispose();
    }
  }, 60_000);
});
