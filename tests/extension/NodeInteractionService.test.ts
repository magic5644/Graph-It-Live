import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NodeInteractionService } from '../../src/extension/services/NodeInteractionService';
import type { Spider } from '../../src/analyzer/Spider';

const createSpider = () => ({
  crawlFrom: vi.fn(),
  findReferencingFiles: vi.fn(),
  hasReverseIndex: vi.fn(),
  getCallerCount: vi.fn(),
  analyze: vi.fn().mockResolvedValue([]),
  verifyDependencyUsage: vi.fn().mockResolvedValue(true),
  workspaceRoot: '/workspace',
}) as unknown as Spider;

const createLogger = () => ({
  debug: vi.fn(),
  error: vi.fn(),
});

describe('NodeInteractionService', () => {
  let spider: Spider;
  let logger: ReturnType<typeof createLogger>;

  beforeEach(() => {
    spider = createSpider();
    logger = createLogger();
  });

  it('expands nodes with crawlFrom result', async () => {
    (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [], edges: [] });

    const service = new NodeInteractionService(spider, logger);
    const result = await service.expandNode('fileA.ts', ['fileA.ts']);

    expect(result.command).toBe('expandedGraph');
    expect(spider.crawlFrom).toHaveBeenCalledWith(
      'fileA.ts',
      expect.any(Set),
      10,
      expect.objectContaining({
        onBatch: undefined,
        signal: undefined,
      }),
    );
  });

  describe('refuses an expansion the webview must not ask for', () => {
    const refuses = async (nodeId: string, knownNodes: string[], message: RegExp) => {
      await expect(new NodeInteractionService(spider, logger).expandNode(nodeId, knownNodes)).rejects.toThrow(message);
      expect(spider.crawlFrom).not.toHaveBeenCalled();
    };

    it('a file outside the workspace, without naming it', async () => {
      await refuses('/etc/passwd', ['/etc/passwd'], /^Cannot expand a file outside the workspace: only workspace files are analyzed\.$/);
    });

    it('a path that climbs out of the workspace', async () => {
      await refuses('/workspace/../secret/a.ts', ['/workspace/../secret/a.ts'], /outside the workspace/);
    });

    it('a file in an ignored directory', async () => {
      await refuses('/workspace/node_modules/lib/index.js', ['/workspace/node_modules/lib/index.js'], /^Cannot expand node_modules\/lib\/index\.js: it is in an ignored directory/);
    });

    it('a workspace file the current graph does not show', async () => {
      await refuses('/workspace/src/other.ts', ['/workspace/src/a.ts'], /^Cannot expand src\/other\.ts: it is not in the current graph\./);
    });

    it('no known node at all', async () => {
      await refuses('/workspace/src/a.ts', [], /not in the current graph/);
    });

    it('accepts a known node whose id differs only by separators and drive-letter case (Windows)', async () => {
      (spider as unknown as { workspaceRoot: string }).workspaceRoot = 'C:\\ws';
      (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [], edges: [] });
      await new NodeInteractionService(spider, logger).expandNode('C:\\ws\\src\\a.ts', ['c:/ws/src/a.ts']);
      expect(spider.crawlFrom).toHaveBeenCalledOnce();
    });
  });

  it('computes referencing files and parent counts', async () => {
    (spider.findReferencingFiles as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([{ path: 'fileB.ts' }])
      .mockResolvedValueOnce([{ path: 'fileC.ts' }]);
    (spider.hasReverseIndex as ReturnType<typeof vi.fn>).mockReturnValue(true);
    (spider.getCallerCount as ReturnType<typeof vi.fn>).mockReturnValue(1);

    const service = new NodeInteractionService(spider, logger);
    const result = await service.getReferencingFiles('fileA.ts');

    expect(result.command).toBe('referencingFiles');
    expect(result.data.nodes).toEqual(['fileB.ts']);
    expect(result.data.parentCounts).toEqual({ 'fileB.ts': 1 });
    expect(spider.getCallerCount).toHaveBeenCalledWith('fileB.ts');
  });

  it('expandNode computes nodeMetadata (communityId) over the full known+new node union (GH #122)', async () => {
    (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({
      nodes: ['src/analyzer/newFile.ts'],
      edges: [{ source: 'src/analyzer/root.ts', target: 'src/analyzer/newFile.ts' }],
    });

    const service = new NodeInteractionService(spider, logger);
    const result = await service.expandNode('src/analyzer/root.ts', ['src/analyzer/root.ts']);

    expect(result.data.nodeMetadata).toBeDefined();
    // Both the already-known node and the newly-expanded node must get metadata —
    // otherwise the newly expanded node renders with no cluster color.
    expect(Object.keys(result.data.nodeMetadata ?? {})).toEqual(
      expect.arrayContaining(['src/analyzer/root.ts', 'src/analyzer/newFile.ts']),
    );
  });

  it('getReferencingFiles marks a Rust mod referencer as containment (#595)', async () => {
    (spider.findReferencingFiles as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: 'src/lib.rs', type: 'mod', line: 1, module: 'a' },
      { path: 'src/b.rs', type: 'import', line: 1, module: 'crate::a' },
    ]);
    (spider.hasReverseIndex as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const result = await new NodeInteractionService(spider, logger).getReferencingFiles('src/a.rs');

    expect(result.data.edges).toEqual([
      { source: 'src/lib.rs', target: 'src/a.rs', relationType: 'containment' },
      { source: 'src/b.rs', target: 'src/a.rs' },
    ]);
  });

  it('getReferencingFiles computes nodeMetadata over the full known+new node union (GH #122)', async () => {
    (spider.findReferencingFiles as ReturnType<typeof vi.fn>).mockResolvedValue([
      { path: 'src/analyzer/caller.ts' },
    ]);
    (spider.hasReverseIndex as ReturnType<typeof vi.fn>).mockReturnValue(false);

    const service = new NodeInteractionService(spider, logger);
    const result = await service.getReferencingFiles('src/analyzer/root.ts', [
      'src/analyzer/root.ts',
      'src/analyzer/sibling.ts',
    ]);

    expect(result.data.nodeMetadata).toBeDefined();
    expect(Object.keys(result.data.nodeMetadata ?? {})).toEqual(
      expect.arrayContaining([
        'src/analyzer/root.ts',
        'src/analyzer/sibling.ts',
        'src/analyzer/caller.ts',
      ]),
    );
  });

  it('reads import edges between known nodes for louvain communities', async () => {
    const root = '/workspace/src/api/root.ts';
    const known = '/workspace/src/db/known.ts';
    const caller = '/workspace/src/web/caller.ts';
    (spider.findReferencingFiles as ReturnType<typeof vi.fn>).mockResolvedValue([{ path: caller }]);
    (spider.hasReverseIndex as ReturnType<typeof vi.fn>).mockReturnValue(false);
    (spider.analyze as ReturnType<typeof vi.fn>).mockImplementation(async (filePath: string) => {
      if (filePath === root) return [{ path: known }, { path: '/workspace/src/outside.ts' }];
      if (filePath === caller) throw new Error('parse failed');
      return [];
    });

    const service = new NodeInteractionService(spider, logger, () => 'louvain');
    const result = await service.getReferencingFiles(root, [root, known]);

    expect(result.data.nodeMetadata?.[root]).toMatchObject({ communityId: 1 });
    expect(result.data.nodeMetadata?.[known]).toEqual(result.data.nodeMetadata?.[root]);
    // analyze failed for caller.ts, so it has no edge and stays isolated.
    expect(result.data.nodeMetadata?.[caller]).toMatchObject({ communityId: 0, communityKey: '' });
    expect(logger.debug).toHaveBeenCalledWith('Failed to read dependencies for', caller, 'parse failed');
  });

  it('does not read edges in path mode', async () => {
    (spider.findReferencingFiles as ReturnType<typeof vi.fn>).mockResolvedValue([]);
    (spider.hasReverseIndex as ReturnType<typeof vi.fn>).mockReturnValue(false);

    await new NodeInteractionService(spider, logger).getReferencingFiles('/workspace/src/a.ts', []);

    expect(spider.analyze).not.toHaveBeenCalled();
  });
});
