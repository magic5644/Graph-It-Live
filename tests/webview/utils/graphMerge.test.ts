import { describe, it, expect } from 'vitest';
import { mergeGraphDataUnion } from '../../../src/webview/utils/graphMerge';
import type { GraphData } from '../../../src/shared/types';

describe('mergeGraphDataUnion', () => {
  it('never removes existing nodes/edges', () => {
    const base: GraphData = {
      nodes: ['a', 'b'],
      edges: [{ source: 'a', target: 'b' }],
      nodeLabels: { a: 'A' },
      parentCounts: { a: 1 },
    };

    const incoming: GraphData = {
      nodes: ['a'],
      edges: [],
      nodeLabels: { b: 'B' },
      parentCounts: { b: 2 },
    };

    const merged = mergeGraphDataUnion(base, incoming);

    expect(new Set(merged.nodes)).toEqual(new Set(['a', 'b']));
    expect(merged.edges).toEqual([{ source: 'a', target: 'b' }]);
    expect(merged.nodeLabels).toEqual({ a: 'A', b: 'B' });
    expect(merged.parentCounts).toEqual({ a: 1, b: 2 });
  });

  it('preserves nodeMetadata (communityId) when incoming data has none (GH #122)', () => {
    const base: GraphData = {
      nodes: ['a', 'b'],
      edges: [{ source: 'a', target: 'b' }],
      nodeMetadata: {
        a: { hubScore: 0.9, communityId: 1 },
        b: { hubScore: 0.4, communityId: 2 },
      },
    };
    const incoming: GraphData = {
      nodes: ['c'],
      edges: [{ source: 'c', target: 'a' }],
    };

    const merged = mergeGraphDataUnion(base, incoming);

    expect(merged.nodeMetadata).toEqual({
      a: { hubScore: 0.9, communityId: 1 },
      b: { hubScore: 0.4, communityId: 2 },
    });
  });

  it('merges nodeMetadata from both sides, incoming taking precedence on overlap', () => {
    const base: GraphData = {
      nodes: ['a'],
      edges: [],
      nodeMetadata: { a: { hubScore: 0.5, communityId: 1 } },
    };
    const incoming: GraphData = {
      nodes: ['a', 'c'],
      edges: [],
      nodeMetadata: {
        a: { hubScore: 0.5, communityId: 3 },
        c: { hubScore: 0.1, communityId: 3 },
      },
    };

    const merged = mergeGraphDataUnion(base, incoming);

    expect(merged.nodeMetadata).toEqual({
      a: { hubScore: 0.5, communityId: 3 },
      c: { hubScore: 0.1, communityId: 3 },
    });
  });

  it('a base edge from a Find References file does not drop its button; only incoming edges prove analysis (#958)', () => {
    const merged = mergeGraphDataUnion(
      { nodes: ['/p/r.ts', '/p/t.ts'], edges: [{ source: '/p/r.ts', target: '/p/t.ts' }], unexpandedNodes: ['/p/r.ts'] },
      { nodes: [], edges: [] },
    );
    expect(merged.unexpandedNodes).toEqual(['/p/r.ts']);
    expect(mergeGraphDataUnion(
      { nodes: ['/p/r.ts'], edges: [], unexpandedNodes: ['/p/r.ts'] },
      { nodes: ['/p/x.ts'], edges: [{ source: '/p/r.ts', target: '/p/x.ts' }] },
    ).unexpandedNodes).toEqual([]);
  });

  it('an incoming refresh does not re-list a node the user already expanded, but keeps new ones (#958)', () => {
    const merged = mergeGraphDataUnion(
      { nodes: ['/p/a.ts', '/p/b.ts'], edges: [], unexpandedNodes: [] },
      { nodes: ['/p/a.ts', '/p/b.ts', '/p/n.ts'], edges: [], unexpandedNodes: ['/p/b.ts', '/p/n.ts'] },
    );
    expect(merged.unexpandedNodes).toEqual(['/p/n.ts']);
    // The base still lists b: an incoming entry for it stays listed once.
    expect(mergeGraphDataUnion(
      { nodes: ['/p/b.ts'], edges: [], unexpandedNodes: ['/p/b.ts'] },
      { nodes: ['/p/b.ts'], edges: [], unexpandedNodes: ['/p/b.ts'] },
    ).unexpandedNodes).toEqual(['/p/b.ts']);
  });

  it('unions the unexpanded nodes (#958)', () => {
    const merged = mergeGraphDataUnion({ nodes: ['a', 'b'], edges: [], unexpandedNodes: ['b'] }, { nodes: ['c'], edges: [], unexpandedNodes: ['b', 'c'] });
    expect(merged.unexpandedNodes).toEqual(['b', 'c']);
    expect(mergeGraphDataUnion({ nodes: ['a'], edges: [] }, { nodes: [], edges: [] }).unexpandedNodes).toEqual([]);
  });

  it('drops a listed node that a merged edge leaves from: it has been analysed (#958)', () => {
    // An indexing refresh re-lists b, already expanded in the drawn graph (base edge b -> d), and c, analysed by the incoming crawl.
    const merged = mergeGraphDataUnion(
      { nodes: ['/p/a.ts', '/p/b.ts', '/p/d.ts'], edges: [{ source: '/p/b.ts', target: '/p/d.ts' }], unexpandedNodes: ['/p/e.ts'] },
      { nodes: ['/p/b.ts', 'C:\\p\\c.ts', '/p/e.ts'], edges: [{ source: 'c:/p/c.ts', target: '/p/e.ts' }], unexpandedNodes: ['/p/b.ts', 'C:\\p\\c.ts', '/p/e.ts'] },
    );
    expect(merged.unexpandedNodes).toEqual(['/p/e.ts']);
  });
});
