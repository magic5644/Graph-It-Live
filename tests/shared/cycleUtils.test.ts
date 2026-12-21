import { countBigWalks } from "../analyzer/callgraph/bigWalkCounter";
import { normalizePath } from '@/shared/path';
import { describe, expect, it } from 'vitest';
import { countScopes, cycleScopes, cycleScopesTruncated, cycleEdgesByScope, MAX_SCOPED_CYCLES, MAX_SCOPED_FILES, cycleKinds, detectCycleEdges, detectCycles, getCyclicEdgeIds, cycleEdgesByKind, withoutContainment } from '@/shared/cycleUtils';

describe('cycle detection', () => {
  const overlapping = [
    { source: 'a', target: 'b' }, { source: 'b', target: 'a' },
    { source: 'a', target: 'c' }, { source: 'c', target: 'b' },
  ];

  it('finds all overlapping cycles regardless of edge order', () => {
    for (const edges of [overlapping, [...overlapping].reverse()]) {
      expect(detectCycles(edges)).toEqual(new Set(['a', 'b', 'c']));
      expect(detectCycleEdges(edges)).toEqual(new Set(edges.map(e => `${e.source}->${e.target}`)));
    }
  });

  it('excludes one-way bridges between separate cycles', () => {
    const edges = [
      { source: 'a', target: 'b' }, { source: 'b', target: 'a' },
      { source: 'b', target: 'c' },
      { source: 'c', target: 'd' }, { source: 'd', target: 'c' },
    ];
    expect(detectCycleEdges(edges)).toEqual(new Set(['a->b', 'b->a', 'c->d', 'd->c']));
    expect(getCyclicEdgeIds(edges, detectCycles(edges))).toEqual(['a::b', 'b::a', 'c::d', 'd::c']);
    expect(getCyclicEdgeIds(edges, new Set(['a', 'b']))).toEqual(['a::b', 'b::a']);
  });

  it('handles empty graphs, duplicates, self loops and acyclic tails', () => {
    expect(detectCycles([]).size).toBe(0);
    const edges = [
      { source: 'a', target: 'a' }, { source: 'a', target: 'a' },
      { source: 'a', target: 'b' }, { source: 'b', target: 'c' },
    ];
    expect(detectCycleEdges(edges)).toEqual(new Set(['a->a']));
    expect(detectCycles(edges)).toEqual(new Set(['a']));
  });

  it('matches return-path reachability for every directed graph on three nodes', () => {
    const allEdges = ['a', 'b', 'c'].flatMap(source => ['a', 'b', 'c'].map(target => ({ source, target })));
    for (let mask = 0; mask < 512; mask++) {
      const edges = allEdges.filter((_, i) => mask & (1 << i));
      const expected = new Set<string>();
      for (const edge of edges) {
        const reachable = new Set([edge.target]);
        for (const node of reachable) {
          for (const next of edges) if (next.source === node) reachable.add(next.target);
        }
        if (reachable.has(edge.source)) expected.add(`${edge.source}->${edge.target}`);
      }
      expect(detectCycleEdges(edges)).toEqual(expected);
      expect(detectCycleEdges([...edges].reverse())).toEqual(expected);
    }
  });

  it('handles a 20,000-edge chain and cycle without overflowing the stack', () => {
    const edges = Array.from({ length: 20000 }, (_, i) => ({ source: `n${i}`, target: `n${i + 1}` }));
    expect(detectCycleEdges(edges).size).toBe(0);
    edges.push({ source: 'n20000', target: 'n0' });
    expect(detectCycles(edges).size).toBe(20001);
  });

  describe('containment edges (#595)', () => {
    // Linux, macOS and Windows path forms of the same crate.
    it.each([
      ['/w/src/lib.rs', '/w/src/a.rs', '/w/src/b.rs'],
      ['/Users/me/w/src/lib.rs', '/Users/me/w/src/a.rs', '/Users/me/w/src/b.rs'],
      ['c:/w/src/lib.rs', 'c:/w/src/a.rs', 'c:/w/src/b.rs'],
      [String.raw`C:\w\src\lib.rs`, String.raw`C:\w\src\a.rs`, String.raw`C:\w\src\b.rs`],
    ])('ignores a parent-child pair declared by mod, even with a use edge of the same pair (%s)', (lib, a, b) => {
      const edges = [
        { source: lib, target: a, relationType: 'containment' },
        { source: lib, target: a },
        { source: a, target: lib },
        { source: lib, target: b, relationType: 'containment' },
        { source: b, target: lib },
      ];
      expect(withoutContainment(edges)).toEqual([{ source: a, target: lib }, { source: b, target: lib }]);
      expect(detectCycleEdges(edges).size).toBe(0);
      expect(detectCycles(edges).size).toBe(0);
      expect(getCyclicEdgeIds(edges, new Set([lib, a, b]))).toEqual([]);
    });

    it('keeps a usage cycle between the children of a containment parent', () => {
      const edges = [
        { source: 'lib', target: 'a', relationType: 'containment' },
        { source: 'lib', target: 'b', relationType: 'containment' },
        { source: 'a', target: 'b' },
        { source: 'b', target: 'a' },
      ];
      expect([...detectCycleEdges(edges)].sort()).toEqual(['a->b', 'b->a']);
    });

    it('returns every edge when none is containment, and nothing for an empty list', () => {
      expect(withoutContainment(overlapping)).toEqual(overlapping);
      expect(withoutContainment([])).toEqual([]);
    });
  });
});

describe('type-only cycles (#745)', () => {
  const edge = (source: string, target: string, typeOnly?: boolean) => ({ source, target, ...(typeOnly ? { typeOnly } : {}) });

  it('marks the edges of a component whose every edge is type-only', () => {
    const edges = [edge('a', 'b', true), edge('b', 'a', true), edge('c', 'd', true), edge('d', 'c'), edge('a', 'c')];
    expect(cycleEdgesByKind(edges)).toEqual({ runtime: new Set(['c->d', 'd->c']), typeOnly: new Set(['a->b', 'b->a']) });
  });

  it('returns nothing without cycles, or when every cycle has a runtime edge', () => {
    expect(cycleEdgesByKind([]).typeOnly).toEqual(new Set());
    expect(cycleEdgesByKind([edge('a', 'b', true)])).toEqual({ runtime: new Set(), typeOnly: new Set() });
    expect(cycleEdgesByKind([edge('a', 'b'), edge('b', 'a', true)])).toEqual({ runtime: new Set(['a->b', 'b->a']), typeOnly: new Set() });
  });

  it('tags each listed cycle type-only only when every edge closing it is', () => {
    const edges = [edge('a', 'b', true), edge('b', 'a', true), edge('b', 'c'), edge('c', 'b', true)];
    expect(cycleKinds([['a', 'b', 'a'], ['b', 'c', 'b']], edges)).toEqual(['type-only', 'runtime']);
    expect(cycleKinds([], edges)).toEqual([]);
  });
});

describe('cycleScopes and cycleEdgesByScope (#899)', () => {
  it('looks owners up under the same key as normalizePath', () => {
    for (const file of ['C:\\r\\w.cs', '//srv//share/x.cs', '/r//a/', 'c:/', '/r/a.cs']) {
      const key = normalizePath(file);
      expect(cycleScopes([[file]], { [key]: ['p'] })?.[0]?.scope, file).toBe('intra-project');
    }
  });

  const e = (source: string, target: string) => ({ source, target });
  const ring = (...files: string[]) => [...files, files[0]];
  const pair = (a: string, b: string) => [e(a, b), e(b, a)];
  const owners = {
    '/r/p/a.cs': ['p'], '/r/p/b.cs': ['p'], '/r/q/c.cs': ['q'], '/r/free.cs': [],
    '/r/common/m.cs': ['p', 'q'], '/r/p/n.cs': ['p', 'z'], 'c:/r/w.cs': ['w'], 'c:/r/v.cs': ['w'],
  };

  it('scopes: intra, cross, unowned, multi-owner, no .cs, windows keys, input untouched', () => {
    const cycles = [
      ring('/r/p/a.cs', '/r/p/b.cs'), ring('/r/p/a.cs', '/r/q/c.cs'), ring('/r/p/a.cs', '/r/free.cs'),
      ring('/r/common/m.cs', '/r/p/n.cs'), ring('/r/common/m.cs', '/r/q/c.cs', '/r/p/a.cs'),
      ring('/r/x.ts', '/r/y.ts'), ring('/r/p/a.cs', '/r/x.ts'), ring('C:\\r\\w.cs', 'C:\\r\\v.cs'),
    ];
    const copy = JSON.stringify(cycles);
    const scopes = cycleScopes(cycles, owners);
    expect(JSON.stringify(cycles)).toBe(copy);
    expect(scopes).toEqual([
      { scope: 'intra-project', projects: ['p'] },
      { scope: 'cross-project', projects: ['p', 'q'] },
      { scope: 'unowned', projects: [], unownedFiles: ['/r/free.cs'], unownedReasons: ['no-csproj'] },
      { scope: 'intra-project', projects: ['p'] },
      { scope: 'cross-project', projects: ['p', 'q'] },
      null,
      { scope: 'unowned', projects: [], unownedFiles: ['/r/x.ts'], unownedReasons: ['no-csproj'] },
      { scope: 'intra-project', projects: ['w'] },
    ]);
  });

  it('scopes: undefined only without owners (F3); present with owners whatever the cycles hold; 33 owners is unowned', () => {
    expect(cycleScopes([ring('/r/p/a.cs', '/r/p/b.cs')], undefined)).toBeUndefined();
    expect(cycleScopes([ring('/r/x.ts', '/r/y.ts')], owners)).toEqual([null]);
    expect(cycleScopes([], owners)).toEqual([]);
    const many = Array.from({ length: 33 }, (_, i) => `p${i}`);
    expect(cycleScopes([ring('/r/m.cs', '/r/p/a.cs')], { '/r/m.cs': many, '/r/p/a.cs': ['p0'] })?.[0])
      .toEqual({ scope: 'unowned', projects: [], unownedFiles: ['/r/m.cs'], unownedReasons: ['too-many-owners'] });
    expect(cycleScopes([ring('/r/m.cs', '/r/p/a.cs')], { '/r/m.cs': many.slice(0, 32), '/r/p/a.cs': ['p0'] })?.[0]?.scope).toBe('intra-project');
  });

  it('unowned reasons: no .csproj, unreadable .csproj above the file (folder prefix only), too many owners', () => {
    const unowned = { '/r/a/x.cs': [], '/r/b/y.cs': [], '/r/ab/z.cs': [] };
    const info = cycleScopes([['/r/a/x.cs', '/r/b/y.cs', '/r/ab/z.cs', '/r/a/x.cs']], unowned, ['/r/a/'])?.[0];
    expect(info?.unownedReasons).toEqual(['unreadable-csproj', 'no-csproj', 'no-csproj']);
    expect(cycleScopes([['/r/a/x.cs', '/r/a/x.cs']], unowned, ['/r'])?.[0]?.unownedReasons).toEqual(['unreadable-csproj']);
  });

  it('countScopes: intra, and cross-project plus unowned as cross', () => {
    expect(countScopes(['intra-project', 'cross-project', 'unowned', null, 'intra-project'])).toEqual({ intra: 2, cross: 2 });
    expect(countScopes([])).toEqual({ intra: 0, cross: 0 });
  });

  it('single-project app: every cycle edge is intra, nothing red', () => {
    const r = cycleEdgesByScope([...pair('/r/p/a.cs', '/r/p/b.cs'), e('/r/p/b.cs', '/r/q/c.cs')], owners);
    expect([...r.intra].sort()).toEqual(['/r/p/a.cs->/r/p/b.cs', '/r/p/b.cs->/r/p/a.cs']);
    expect(r.defect.size).toBe(0);
  });

  it('cross-project cycle and unowned cycle are defect; unowned names the file', () => {
    const cross = cycleEdgesByScope(pair('/r/p/a.cs', '/r/q/c.cs'), owners);
    expect(cross.defect.size).toBe(2);
    expect(cross.unowned.size).toBe(0);
    const un = cycleEdgesByScope([...pair('/r/p/a.cs', '/r/free.cs')], owners);
    expect(un.defect.size).toBe(2);
    expect(un.unowned.get('/r/p/a.cs->/r/free.cs')).toBe('/r/free.cs');
    const foreign = cycleEdgesByScope(pair('/r/p/a.cs', '/r/x.ts'), owners);
    expect(foreign.unowned.get('/r/x.ts->/r/p/a.cs')).toBe('/r/x.ts');
  });

  it('mixed: A<->B in P plus A->B->C(Q)->A are all red (over-red limit), a .cs-free SCC gets no flag', () => {
    const edges = [...pair('/r/p/a.cs', '/r/p/b.cs'), e('/r/p/b.cs', '/r/q/c.cs'), e('/r/q/c.cs', '/r/p/a.cs'), ...pair('/r/x.ts', '/r/y.ts')];
    const r = cycleEdgesByScope(edges, owners);
    expect(r.intra.size).toBe(0);
    expect(r.defect.size).toBe(4);
    expect(r.defect.has('/r/x.ts->/r/y.ts')).toBe(false);
  });

  it('multi-owner: common owner is intra, none common is defect; containment edges are ignored', () => {
    expect(cycleEdgesByScope(pair('/r/common/m.cs', '/r/p/n.cs'), owners).intra.size).toBe(2);
    expect(cycleEdgesByScope(pair('/r/common/m.cs', '/r/p/n.cs').concat([e('/r/q/c.cs', '/r/p/n.cs'), e('/r/p/n.cs', '/r/q/c.cs')]), owners).defect.size).toBe(4);
    const contained = [e('/r/p/a.cs', '/r/q/c.cs'), { ...e('/r/q/c.cs', '/r/p/a.cs'), relationType: 'containment' }];
    expect(cycleEdgesByScope(contained, owners).defect.size).toBe(0);
  });

  it('parity D3b: edge flag is uncapped while the cycle scoring stops at its cap', () => {
    const cross = Array.from({ length: MAX_SCOPED_CYCLES + 5 }, (_, i) => ring('/r/p/a.cs', `/r/q/c${i}.cs`));
    expect(cycleScopesTruncated(cross)).toBe(true);
    expect(cycleScopes(cross, owners)?.[MAX_SCOPED_CYCLES]).toBeNull();
    expect(cycleScopesTruncated([ring('/r/p/a.cs', '/r/p/b.cs')])).toBe(false);
    expect(cycleScopesTruncated([Array.from({ length: MAX_SCOPED_FILES + 2 }, (_, i) => `/r/${i}.cs`)])).toBe(true);
    const o: Record<string, string[]> = { '/r/p/a.cs': ['p'] };
    const edges = cross.flatMap((c) => { o[c[1]] = ['q']; return pair(c[0], c[1]); });
    expect(cycleEdgesByScope(edges, o).defect.size).toBe(edges.length);
  });

  it('stress: one SCC of 50k files, 200k edges, 2000 owners x 20k files, 5k cycles', () => {
    const n = 50_000;
    const big: Record<string, string[]> = {};
    const edges: { source: string; target: string }[] = [];
    for (let i = 0; i < n; i++) {
      big[`/r/f${i}.cs`] = ['p', `o${i % 2000}`];
      for (const step of [1, 7, 31, 101]) edges.push(e(`/r/f${i}.cs`, `/r/f${(i + step) % n}.cs`));
    }
    expect(edges).toHaveLength(200_000);
    // Work counter, not time: a scan of the edges (200,000) or cycles (5,000) per edge or cycle would walk a big collection thousands of times.
    const { walks } = countBigWalks(1000, () => {
      const r = cycleEdgesByScope(edges, big);
      expect(r.intra.size).toBe(edges.length);
      const many = Array.from({ length: 5000 }, (_, i) => ring(`/r/f${i}.cs`, `/r/f${i + 1}.cs`));
      const scoped = cycleScopes(many, big);
      expect(scoped).toHaveLength(5000);
      expect(scoped?.filter((s) => s !== null)).toHaveLength(MAX_SCOPED_CYCLES);
    });
    expect(walks).toBeLessThan(100);
  });
});
