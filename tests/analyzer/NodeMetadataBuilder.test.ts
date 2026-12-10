/**
 * Unit tests for NodeMetadataBuilder.computeNodeMetadata (F2 + F4 feature).
 * AC3: hubScore is correctly computed from parentCounts.
 * AC4: loc is absent (NodeMetadataBuilder never reads the FS).
 * AC6: fileExtension absent when file has no extension.
 * F4: communityId assigned via detectCommunities, graceful degrade on failure.
 */
import { describe, it, expect, vi } from 'vitest';
import { computeNodeMetadata } from '../../src/analyzer/NodeMetadataBuilder.js';
import { normalizePath } from '../../src/shared/path.js';
import type { GraphData } from '../../src/shared/graph-types.js';

describe('computeNodeMetadata', () => {
  it('groups by import structure in louvain mode, by folder by default', () => {
    const a = '/project/src/service/a.ts';
    const b = '/project/src/utils/b.ts';
    const c = '/project/src/other/c.ts';
    const graph = (): GraphData => ({ nodes: [a, b, c], edges: [{ source: a, target: b }] });

    const byFolder = graph();
    computeNodeMetadata(byFolder, '/project');
    expect(byFolder.nodeMetadata?.[a].communityKey).toBe('service');
    expect(byFolder.nodeMetadata?.[b].communityKey).toBe('utils');

    const structural = graph();
    computeNodeMetadata(structural, '/project', 'louvain');
    expect(structural.nodeMetadata?.[a]).toMatchObject({ communityId: 1, communityKey: 'src/service' });
    expect(structural.nodeMetadata?.[b]).toMatchObject({ communityId: 1, communityKey: 'src/service' });
    expect(structural.nodeMetadata?.[c]).toMatchObject({ communityId: 0, communityKey: '' });
  });

  it('keeps domain keys when numeric community ids change', () => {
    const a = '/project/src/service/a.ts';
    const b = '/project/src/utils/b.ts';
    const first: GraphData = { nodes: [a, b, '/project/index.ts'], edges: [] };
    const reordered: GraphData = { nodes: [b, a, '/project/index.ts'], edges: [] };
    computeNodeMetadata(first, '/project');
    computeNodeMetadata(reordered, '/project');
    expect(first.nodeMetadata?.[a].communityId).not.toBe(reordered.nodeMetadata?.[a].communityId);
    expect(first.nodeMetadata?.[a]).toHaveProperty('communityKey', 'service');
    expect(reordered.nodeMetadata?.[a]).toHaveProperty('communityKey', 'service');
    expect(first.nodeMetadata?.['/project/index.ts']).toHaveProperty('communityKey', '');
  });
  it('AC3 — computes hubScore from parentCounts', () => {
    const nodeA = normalizePath('/project/src/a.ts');
    const nodeB = normalizePath('/project/src/b.ts');
    const nodeC = normalizePath('/project/src/c.ts');

    const data: GraphData = {
      nodes: [nodeA, nodeB, nodeC],
      edges: [],
      parentCounts: {
        [nodeA]: 10,
        [nodeB]: 5,
        // nodeC has 0 callers (absent from parentCounts)
      },
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata).toBeDefined();
    expect(data.nodeMetadata![nodeA].hubScore).toBe(1);       // 10/10
    expect(data.nodeMetadata![nodeB].hubScore).toBe(0.5);     // 5/10
    expect(data.nodeMetadata![nodeC].hubScore).toBe(0);       // 0/10
  });

  it('AC3 — hubScore is rounded to 3 decimal places', () => {
    const nodeA = normalizePath('/project/src/a.ts');
    const nodeB = normalizePath('/project/src/b.ts');

    const data: GraphData = {
      nodes: [nodeA, nodeB],
      edges: [],
      parentCounts: { [nodeA]: 1, [nodeB]: 3 },
    };

    computeNodeMetadata(data);

    // 1/3 = 0.333...
    expect(data.nodeMetadata![nodeA].hubScore).toBe(0.333);
    expect(data.nodeMetadata![nodeB].hubScore).toBe(1);
  });

  it('AC3 — guard: when max === 0, all hubScores are 0', () => {
    const nodeA = normalizePath('/project/src/a.ts');
    const nodeB = normalizePath('/project/src/b.ts');

    const data: GraphData = {
      nodes: [nodeA, nodeB],
      edges: [],
      // no parentCounts → all counts are 0 → max guard kicks in
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeA].hubScore).toBe(0);
    expect(data.nodeMetadata![nodeB].hubScore).toBe(0);
  });

  it('AC3 — handles empty parentCounts object', () => {
    const nodeA = normalizePath('/project/src/a.ts');
    const data: GraphData = {
      nodes: [nodeA],
      edges: [],
      parentCounts: {},
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeA].hubScore).toBe(0);
  });

  it('AC4 — loc is never set (no FS reads in NodeMetadataBuilder)', () => {
    const nodeA = normalizePath('/project/src/a.ts');
    const data: GraphData = {
      nodes: [nodeA],
      edges: [],
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeA].loc).toBeUndefined();
  });

  it('AC6 — fileExtension is absent when file has no extension', () => {
    const nodeNoExt = normalizePath('/project/Makefile');
    const data: GraphData = {
      nodes: [nodeNoExt],
      edges: [],
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeNoExt].fileExtension).toBeUndefined();
  });

  it('fileExtension is lowercase without leading dot', () => {
    const nodeTs = normalizePath('/project/src/App.TSX');
    const data: GraphData = {
      nodes: [nodeTs],
      edges: [],
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeTs].fileExtension).toBe('tsx');
  });

  it('fileExtension is set for .ts files', () => {
    const node = normalizePath('/project/src/utils.ts');
    const data: GraphData = {
      nodes: [node],
      edges: [],
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![node].fileExtension).toBe('ts');
  });

  it('does nothing when nodes array is empty', () => {
    const data: GraphData = {
      nodes: [],
      edges: [],
    };

    computeNodeMetadata(data);

    // nodeMetadata should not be set when there are no nodes
    expect(data.nodeMetadata).toBeUndefined();
  });

  it('keys in nodeMetadata are normalizePath results', () => {
    const rawPath = '/project/src/index.ts';
    const data: GraphData = {
      nodes: [rawPath],
      edges: [],
    };

    computeNodeMetadata(data);

    const expectedKey = normalizePath(rawPath);
    expect(data.nodeMetadata![expectedKey]).toBeDefined();
  });

  // F4 — communityId tests

  it('F4 — files in same directory get same communityId (path-based)', () => {
    const nodeA = normalizePath('/project/src/analyzer/a.ts');
    const nodeB = normalizePath('/project/src/analyzer/b.ts');

    const data: GraphData = {
      nodes: [nodeA, nodeB],
      edges: [],
      parentCounts: { [nodeA]: 1, [nodeB]: 1 },
    };

    computeNodeMetadata(data, '/project');

    expect(data.nodeMetadata![nodeA].communityId).toBeDefined();
    expect(data.nodeMetadata![nodeB].communityId).toBeDefined();
    // Same directory → same community
    expect(data.nodeMetadata![nodeA].communityId).toBe(
      data.nodeMetadata![nodeB].communityId,
    );
    expect(data.nodeMetadata![nodeA].communityId).toBeGreaterThanOrEqual(1);
  });

  it('F4 — files in different directories get different communityIds', () => {
    const nodeA = normalizePath('/project/src/analyzer/a.ts');
    const nodeB = normalizePath('/project/src/webview/b.tsx');

    const data: GraphData = {
      nodes: [nodeA, nodeB],
      edges: [],
      parentCounts: {},
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeA].communityId).not.toBe(
      data.nodeMetadata![nodeB].communityId,
    );
  });

  it('F4 — every file gets a communityId (path-based, never undefined)', () => {
    // With path-based detection, communityId 0 only occurs when dirParts is
    // empty after stripping the workspace prefix — which requires the file to
    // sit at the exact workspace root with no subdirectory. In practice, files
    // always have at least one directory component, so communityId ≥ 0 always.
    const nodeA = normalizePath('/project/README.md');

    const data: GraphData = {
      nodes: [nodeA],
      edges: [],
      parentCounts: {},
    };

    computeNodeMetadata(data);

    expect(data.nodeMetadata![nodeA].communityId).toBeDefined();
  });

  it('F4 — graceful degrade: nodeMetadata still set when detectPathCommunities throws', async () => {
    // Mock PathCommunityDetector to throw
    vi.doMock('../../src/analyzer/community/PathCommunityDetector.js', () => ({
      detectPathCommunityAssignments: () => { throw new Error('unexpected error'); },
    }));

    // Re-import after mock
    const { computeNodeMetadata: computeFresh } = await import(
      '../../src/analyzer/NodeMetadataBuilder.js?v=fail'
    ).catch(() => import('../../src/analyzer/NodeMetadataBuilder.js'));

    const nodeA = normalizePath('/project/src/analyzer/a.ts');
    const data: GraphData = {
      nodes: [nodeA],
      edges: [],
      parentCounts: { [nodeA]: 3 },
    };

    // Should not throw
    expect(() => computeFresh(data)).not.toThrow();

    // hubScore should still be computed
    expect(data.nodeMetadata).toBeDefined();
    expect(data.nodeMetadata![nodeA].hubScore).toBeDefined();

    vi.doUnmock('../../src/analyzer/community/PathCommunityDetector.js');
  });

  it('F4 — communityId absent when nodes array is empty', () => {
    const data: GraphData = { nodes: [], edges: [] };
    computeNodeMetadata(data);
    expect(data.nodeMetadata).toBeUndefined();
  });

  it('projectOwners (#899, N5): only nodes in a cycle; [] kept for unowned; capped at 32 with projectOwnersCapped', () => {
    const cs = '/p/a.cs';
    const free = '/p/free.cs';
    const ts = '/p/x.ts';
    const many = '/p/many.cs';
    const alone = '/p/alone.cs';
    const manyOwners = Array.from({ length: 33 }, (_, i) => `proj${i}`);
    const owners = { [cs]: ['app'], [free]: [], [many]: manyOwners, [alone]: ['app'] };
    const ring = [[cs, free], [free, many], [many, ts], [ts, cs]].map(([source, target]) => ({ source, target }));
    const data: GraphData = { nodes: [cs, free, ts, many, alone], edges: [...ring, { source: alone, target: cs }] };
    computeNodeMetadata(data, '/p', 'path', owners);
    expect(data.nodeMetadata?.[cs].projectOwners).toEqual(['app']);
    expect(data.nodeMetadata?.[free].projectOwners).toEqual([]);
    expect(data.nodeMetadata?.[free].projectOwnersCapped).toBeUndefined();
    expect(data.nodeMetadata?.[many]).toMatchObject({ projectOwners: [], projectOwnersCapped: true });
    expect('projectOwners' in (data.nodeMetadata?.[ts] ?? {})).toBe(false);
    expect('projectOwners' in (data.nodeMetadata?.[alone] ?? {})).toBe(false);
    expect(owners[cs]).toEqual(['app']);
    const plain: GraphData = { nodes: [cs], edges: [] };
    computeNodeMetadata(plain, '/p');
    expect('projectOwners' in (plain.nodeMetadata?.[cs] ?? {})).toBe(false);
    const exactly: GraphData = { nodes: [many, cs], edges: [{ source: many, target: cs }, { source: cs, target: many }] };
    computeNodeMetadata(exactly, '/p', 'path', { [many]: manyOwners.slice(0, 32), [cs]: ['app'] });
    expect(exactly.nodeMetadata?.[many].projectOwners).toHaveLength(32);
    expect(exactly.nodeMetadata?.[many].projectOwnersCapped).toBeUndefined();
  });
});
