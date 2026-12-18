import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type ArchitectureJson, INVARIANT_NAMES, INVARIANTS, type Files, type RawGraph, type Reader, VacuousError, NEUTRAL_TEXT,
  addIsolated, canonicalGraph, cliReader, disposeWorkspaces, doubled, injectComments, makeWorkspace, mostImportedBasename,
  neutralityControl, permuteStems, prefixCopy, readTree, rewrite,
} from './harness';
import { COMMENT_PREFIX } from './languages';
import { MUTANTS, withEdges } from './mutants';

const spawn = vi.hoisted(() => ({ override: undefined as undefined | (() => unknown) }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: (...args: unknown[]) => (spawn.override ? spawn.override() : (actual.spawnSync as (...a: unknown[]) => unknown)(...args)) };
});

afterEach(() => {
  spawn.override = undefined;
  disposeWorkspaces();
});

const json = (edges: [string, string, number?][], extraNodes: string[] = []): ArchitectureJson => {
  const nodes = [...new Set([...edges.flatMap(([a, b]) => [a, b]), ...extraNodes])];
  return { scannedFiles: nodes.length, edgeCount: edges.length, edges: edges.map(([sourceRelative, targetRelative, line = 1]) => ({ sourceRelative, targetRelative, line })), nodes: nodes.map((relativePath) => ({ relativePath })) };
};
const raw = (j: ArchitectureJson, stderr = ''): RawGraph => ({ json: j, stderr });
const stems = (n: number, ext = 'x'): string[] => Array.from({ length: n }, (_, i) => `src/m${String(i + 1).padStart(2, '0')}.${ext}`);

describe('harness canonicalGraph', () => {
  it('keys edges and nodes, lines ignored', () => {
    const g = canonicalGraph(json([['a.ts', 'b.ts', 1]]));
    expect([...g.get('import') ?? []]).toEqual(['a.ts -> b.ts']);
    expect([...g.get('node') ?? []]).toEqual(['a.ts', 'b.ts']);
    const dup = json([['a.ts', 'b.ts', 1]]);
    expect(canonicalGraph({ ...dup, edgeCount: 2, edges: [...dup.edges, { ...dup.edges[0], line: 9 }] }).get('import')?.size).toBe(1);
  });

  it('normalizes backslashes and drive letters', () => {
    const g = canonicalGraph(json([['C:\\w\\a.ts', 'src\\b.ts']]));
    expect([...g.get('import') ?? []]).toEqual(['c:/w/a.ts -> src/b.ts']);
  });

  it('refuses truncated edges', () => {
    expect(() => canonicalGraph({ ...json([['a', 'b']]), edgeCount: 3 })).toThrow('truncated');
  });
});

describe('harness text transformations', () => {
  const files: Files = new Map([['src/m01.x', 'use crate::m02;\nlet a;\n'], ['src/m02.x', 'let f_m02 = 1;\n'], ['src/lib.x', 'mod m01;\n'], ['pkg/__init__.py', ''], ['package.json', '{}']]);

  it('injectComments puts one blank line and the NEUTRAL_TEXT comment before each stem line; other files untouched', () => {
    const out = injectComments(files, '--');
    expect(out.get('src/m02.x')).toBe(['', `-- ${NEUTRAL_TEXT}`, 'let f_m02 = 1;', '', `-- ${NEUTRAL_TEXT}`, '', `-- end`].join('\n'));
    for (const untouched of ['src/lib.x', 'pkg/__init__.py', 'package.json']) expect(out.get(untouched)).toBe(files.get(untouched));
  });

  it('NEUTRAL_TEXT holds a require, an import, a from-import and a use of sibling m01', () => {
    for (const part of ["require('./m01')", 'import "./m01"', 'from .m01 import', 'use crate::m01;']) expect(NEUTRAL_TEXT).toContain(part);
  });

  it('injectComments works on CRLF-normalized input', () => {
    const dir = fs.mkdtempSync(path.resolve(os.tmpdir(), 'graph-it-crlf-'));
    try {
      fs.writeFileSync(path.resolve(dir, 'm01.x'), 'a\r\nb\r\n');
      const out = injectComments(readTree(dir), '#').get('m01.x') as string;
      expect(out).not.toContain('\r');
      expect(out.startsWith(`\n# ${NEUTRAL_TEXT}\na\n`)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('permuteStems reverses stems in paths and text, leaves f_m02 alone, and gives the inverse map', () => {
    const { files: out, map } = permuteStems(files);
    expect(map.get('m01')).toBe('m02');
    expect(out.get('src/m02.x')).toBe('use crate::m01;\nlet a;\n');
    expect(out.get('src/m01.x')).toBe('let f_m02 = 1;\n');
    expect([...out.keys()].slice(0, 2)).toEqual(['package.json', 'pkg/__init__.py']);
  });

  it('permuteStems refuses fewer than 2 stems', () => {
    expect(() => permuteStems(new Map([['src/m01.x', '']]))).toThrow('at least 2');
  });

  it('addIsolated adds a zz_iso comment file with the given basename only', () => {
    const out = addIsolated(files, '--', 'm02.x');
    expect(out.size).toBe(files.size + 1);
    expect(out.get('zz_iso/m02.x')).toBe('-- isolated\n');
  });

  it('prefixCopy duplicates every file and doubled duplicates the graph without a cross edge', () => {
    expect(prefixCopy(files, 'zzdup').size).toBe(files.size * 2);
    const g = doubled(canonicalGraph(json([['a', 'b']])), 'zzdup');
    expect([...g.get('import') ?? []]).toEqual(['a -> b', 'zzdup/a -> zzdup/b']);
    expect([...g.get('node') ?? []]).toEqual(['a', 'b', 'zzdup/a', 'zzdup/b']);
  });

  it('mostImportedBasename takes the highest in-degree, ties by code unit, and refuses no edge', () => {
    expect(mostImportedBasename(canonicalGraph(json([['a', 'src/z.x'], ['b', 'src/z.x'], ['c', 'src/y.x']])))).toBe('z.x');
    expect(mostImportedBasename(canonicalGraph(json([['a', 'src/z.x'], ['b', 'src/y.x']])))).toBe('y.x');
    expect(() => mostImportedBasename(new Map())).toThrow('at least one import edge');
  });
});

describe('harness workspaces', () => {
  it('readTree gives posix keys and LF text from real CRLF bytes and skips .graph-it', () => {
    const dir = fs.mkdtempSync(path.resolve(os.tmpdir(), 'graph-it-tree-'));
    try {
      fs.mkdirSync(path.resolve(dir, 'a', '.graph-it'), { recursive: true });
      fs.writeFileSync(path.resolve(dir, 'a', '.graph-it', 'c.db'), 'x');
      fs.writeFileSync(path.resolve(dir, 'a', 'm01.x'), 'l1\r\nl2\r\n');
      expect([...readTree(dir)]).toEqual([['a/m01.x', 'l1\nl2\n']]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('makeWorkspace and rewrite give strictly increasing mtimes in a realpath dir', () => {
    const ws = makeWorkspace(new Map([['a/m01.x', '1'], ['m02.x', '2']]));
    expect(ws).toBe(fs.realpathSync.native(ws));
    const mtime = (rel: string): number => fs.statSync(path.resolve(ws, rel)).mtimeMs;
    const [a, b] = [mtime('a/m01.x'), mtime('m02.x')];
    expect(b).toBeGreaterThan(a);
    rewrite(ws, 'a/m01.x', 'new');
    expect(mtime('a/m01.x')).toBeGreaterThan(b);
    expect(fs.readFileSync(path.resolve(ws, 'a/m01.x'), 'utf8')).toBe('new');
  });

  it('disposeWorkspaces removes dirs and tolerates a missing one', () => {
    const [a, b] = [makeWorkspace(new Map([['m01.x', '']])), makeWorkspace(new Map([['m01.x', '']]))];
    fs.rmSync(b, { recursive: true });
    disposeWorkspaces();
    expect(fs.existsSync(a)).toBe(false);
    expect(() => disposeWorkspaces()).not.toThrow();
  });
});

describe('harness cliReader', () => {
  const dir = fs.mkdtempSync(path.resolve(os.tmpdir(), 'graph-it-cli-'));
  const script = path.resolve(dir, 'fake.mjs');
  fs.writeFileSync(script, `const a = process.argv.slice(2);
if (a.includes('--fail')) { console.error('boom\\nsecond'); process.exit(1); }
console.error(a.join(' ') + '\\r');
console.log(JSON.stringify({ scannedFiles: 1, edgeCount: 0, edges: [], nodes: [] }));`);

  it('passes --reindex only when cold and turns CR into LF on stderr', () => {
    const read = cliReader(script);
    expect(read(dir, 'cold').stderr).toContain('--reindex');
    expect(read(dir, 'cold').stderr).not.toContain('\r');
    expect(read(dir, 'warm').stderr).not.toContain('--reindex');
  });

  it('throws the first stderr line on a non-zero exit and a message on timeout', () => {
    expect(() => cliReader(script)('--fail', 'warm')).toThrow(/exit 1: boom$/);
    spawn.override = () => ({ error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null });
    expect(() => cliReader(script)(dir, 'warm')).toThrow('graph-it timed out after 90 s');
    spawn.override = () => ({ error: new Error('spawn ENOENT'), status: null });
    expect(() => cliReader(script)(dir, 'warm')).toThrow('graph-it spawn ENOENT');
  });
});

// A fourth language: comment `--`, extension `.x`, 15 stems. The fake indexer reads `use crate::mNN;` lines that are not comments;
// nothing in harness.ts knows this language.
describe('harness synthetic fourth language', () => {
  const chain = (): Map<string, string> => new Map(stems(15).map((rel, i) => [rel, i < 14 ? `use crate::m${String(i + 2).padStart(2, '0')};\n` : 'use crate::m14;\n']));
  const edit: Files = new Map([['src/m03.x', 'use crate::m10;\n']]);
  const caches = new Map<string, Map<string, string>>();
  const fake: Reader = (ws, mode) => {
    const now = readTree(ws);
    const before = caches.get(ws);
    const changed = mode === 'warm' && before ? [...now].filter(([rel, text]) => before.get(rel) !== text).length : 0;
    caches.set(ws, now);
    const edges = [...now].flatMap(([rel, text]) => text.split('\n').flatMap((l, i) => {
      const hit = !l.startsWith('--') && /use crate::(m\d\d);/.exec(l);
      return hit ? [{ sourceRelative: rel, targetRelative: `${path.posix.dirname(rel)}/${hit[1]}.x`, line: i + 1 }] : [];
    }));
    const stderr = mode === 'cold' ? `Indexed ${now.size}/${now.size} files` : changed === 0 ? `Loaded ${now.size} files from cache (nothing changed)` : `Loaded ${now.size} files from cache, re-indexed ${changed} changed`;
    return raw({ scannedFiles: now.size, edgeCount: edges.length, edges, nodes: [...now.keys()].map((relativePath) => ({ relativePath })) }, stderr);
  };
  const scenario = (read: Reader) => ({ read, files: chain(), edit, comment: '--' });

  it.each(INVARIANT_NAMES)('%s holds with the fake indexer and no language branch', (name) => {
    expect(INVARIANTS[name](scenario(fake))).toEqual([]);
  });

  it('every mutant is caught on the fake indexer', () => {
    for (const name of INVARIANT_NAMES) {
      for (const [mutant, decorate] of Object.entries(MUTANTS[name])) {
        expect(INVARIANTS[name](scenario(decorate(fake))).length, `${name}/${mutant}`).toBeGreaterThan(0);
      }
    }
  });

  it('neutralityControl returns the m16 edge and throws VacuousError when the text makes none', () => {
    expect(neutralityControl(fake, chain())).toEqual(['src/m16.x -> src/m01.x']);
    expect(() => neutralityControl((ws, mode) => ({ ...fake(ws, mode), json: json([], ['a']) }), chain())).toThrow(VacuousError);
    expect(() => neutralityControl(fake, new Map([['README', '']]))).toThrow(VacuousError);
  });

  it('INVARIANTS throw VacuousError on an empty graph, a no-op edit, a missed cache and a full rebuild', () => {
    const empty: Reader = (ws, mode) => ({ ...fake(ws, mode), json: { scannedFiles: 1, edgeCount: 0, edges: [], nodes: [] } });
    expect(() => INVARIANTS.duplication(scenario(empty))).toThrow(VacuousError);
    expect(() => INVARIANTS.incremental({ ...scenario(fake), edit: new Map([['src/m03.x', chain().get('src/m03.x') as string]]) })).toThrow(VacuousError);
    const noCache: Reader = (ws, mode) => ({ ...fake(ws, mode), stderr: 'Indexed 15/15 files' });
    expect(() => INVARIANTS.coldwarm(scenario(noCache))).toThrow('did not reuse the cache');
    const fullRebuild: Reader = (ws, mode) => { const o = fake(ws, mode); return mode === 'warm' ? { ...o, stderr: 'Loaded 15 files from cache, re-indexed 5 changed' } : o; };
    expect(() => INVARIANTS.incremental(scenario(fullRebuild))).toThrow('a full rebuild is not incremental');
    expect(() => INVARIANTS.roundtrip(scenario(noCache))).toThrow('not incremental');
  });

  it('neutrality refuses a graph with fewer than 12 edges', () => {
    const few: Reader = (ws, mode) => { const o = fake(ws, mode); return o.json.edges.some((e) => e.sourceRelative.includes('m16')) ? o : withEdges(o, o.json.edges.slice(0, 5)); };
    expect(() => INVARIANTS.neutrality(scenario(few))).toThrow('graph has');
  });
});

describe('mutants', () => {
  const base = json([['src/m01.x', 'src/m02.x', 1], ['src/m02.x', 'src/m03.x', 2], ['src/m03.x', 'src/m04.x', 1], ['zzdup/src/m01.x', 'zzdup/src/m02.x', 1]], ['zz_iso/m02.x']);

  it('withEdges keeps edgeCount equal to edges.length', () => {
    const out = withEdges(raw(base, 'e'), base.edges.slice(0, 2));
    expect(out.json.edgeCount).toBe(2);
    expect(out.stderr).toBe('e');
  });

  it('each decorator changes a canned graph and keeps edgeCount equal to edges.length', () => {
    const ws = makeWorkspace(new Map([['src/m01.x', "-- require('./m02')\n"], ['src/m02.x', '']]));
    const canned: Reader = () => raw(base, 'real');
    const results = {
      commentAsCode: MUTANTS.neutrality.commentAsCode(canned)(ws, 'cold'),
      readsFirstLinesOnly: (() => { const r = MUTANTS.neutrality.readsFirstLinesOnly(canned); r(ws, 'cold'); return r(ws, 'cold'); })(),
      dropsLateNames: MUTANTS.order.dropsLateNames(canned)(ws, 'cold'),
      basenameKeyed: MUTANTS.isolation.basenameKeyed(canned)(ws, 'cold'),
      warmLosesLastEdge: MUTANTS.coldwarm.warmLosesLastEdge(canned)(ws, 'warm'),
      leaksAcrossPrefix: MUTANTS.duplication.leaksAcrossPrefix(canned)(ws, 'cold'),
    };
    for (const [name, out] of Object.entries(results)) expect(out.json.edgeCount, name).toBe(out.json.edges.length);
    expect(results.commentAsCode.json.edges).toHaveLength(5);
    expect(results.dropsLateNames.json.edges.length).toBeLessThan(4);
    expect(results.warmLosesLastEdge.json.edges).toHaveLength(3);
    expect(results.leaksAcrossPrefix.json.edges.at(-1)).toMatchObject({ sourceRelative: 'zzdup/src/m01.x', targetRelative: 'src/m02.x' });
    expect(MUTANTS.coldwarm.warmLosesLastEdge(canned)(ws, 'cold').json.edges).toHaveLength(4);
  });

  it('readsFirstLinesOnly keeps K = max line of the first read and drops edges above it', () => {
    const first = raw(json([['a', 'b', 1], ['a', 'c', 3]]));
    const shifted = raw(json([['a', 'b', 3], ['a', 'c', 5], ['a', 'd', 1]]));
    const seq = [first, shifted];
    const read = MUTANTS.neutrality.readsFirstLinesOnly(() => seq.shift() as RawGraph);
    expect(read('w', 'cold').json.edges).toHaveLength(2);
    expect(read('w', 'cold').json.edges.map((e) => e.targetRelative)).toEqual(['b', 'd']);
  });

  it('commentAsCode adds one edge per commented require in a stem file, none from other files', () => {
    const ws = makeWorkspace(new Map([['src/m01.x', "-- require('./m02')\n"], ['src/lib.x', "require('./m03')\n"]]));
    const out = MUTANTS.neutrality.commentAsCode(() => raw(json([], [])))(ws, 'cold');
    expect(out.json.edges).toEqual([{ sourceRelative: 'src/m01.x', targetRelative: 'src/m02.x', line: 1 }]);
  });

  it('stateful mutants replay the first read (neverReindexes) and the union of earlier reads (keepsGhostEdges)', () => {
    const a = raw(json([['a', 'b']]), 'cold');
    const b = raw(json([['a', 'c']]), 'warm');
    let seq = [a, b];
    const next: Reader = () => seq.shift() as RawGraph;
    const stale = MUTANTS.incremental.neverReindexes(next);
    stale('w', 'cold');
    expect(stale('w', 'warm')).toEqual({ json: a.json, stderr: 'warm' });
    seq = [a, b];
    const ghost = MUTANTS.roundtrip.keepsGhostEdges(next);
    ghost('w', 'cold');
    expect(ghost('w', 'warm').json.edges.map((e) => e.targetRelative)).toEqual(['c', 'b']);
  });

  it('basenameKeyed retargets to the last node with the same basename', () => {
    const out = MUTANTS.isolation.basenameKeyed(() => raw(base))('w', 'cold');
    expect(out.json.edges[0].targetRelative).toBe('zzdup/src/m02.x');
  });
});

describe('harness fixtures', () => {
  const root = path.resolve(__dirname, '../fixtures/metamorphic');
  const languages = Object.keys(COMMENT_PREFIX);

  it('has a directory per COMMENT_PREFIX key and the other way round', () => {
    expect(fs.readdirSync(root).sort()).toEqual([...languages].sort());
  });

  it.each(languages)('%s: base has >= 15 stem files of one extension, edit is 1 file of the base', (language) => {
    const base = readTree(path.resolve(root, language, 'base'));
    const edit = readTree(path.resolve(root, language, 'edit'));
    const stemFiles = [...base.keys()].filter((rel) => /(^|\/)m\d\d\.[^/]+$/.test(rel));
    expect(stemFiles.length).toBeGreaterThanOrEqual(15);
    expect(new Set(stemFiles.map((rel) => path.posix.extname(rel))).size).toBe(1);
    expect(new Set(stemFiles.map((rel) => path.posix.dirname(rel))).size).toBe(1);
    expect(edit.size).toBe(1);
    expect(base.has([...edit.keys()][0])).toBe(true);
  });

  it('holds no .graph-it directory or file', () => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.graph-it') found.push(path.resolve(dir, entry.name));
        else if (entry.isDirectory()) walk(path.resolve(dir, entry.name));
      }
    };
    walk(root);
    expect(found).toEqual([]);
  });
});

describe('harness source', () => {
  it('has no path.join call in the metamorphic tests', () => {
    // Built from parts so this test never matches its own source.
    const pattern = new RegExp('path' + '\\.join\\(');
    const dir = __dirname;
    const hits = fs.readdirSync(dir).filter((f) => f.endsWith('.test.ts')).filter((f) => {
      const text = fs.readFileSync(path.resolve(dir, f), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l));
      return text.some((l) => pattern.test(l));
    });
    expect(hits).toEqual([]);
  });
});
