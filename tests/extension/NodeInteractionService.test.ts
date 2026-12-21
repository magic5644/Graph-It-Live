import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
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
    const result = await service.expandNode('/workspace/fileA.ts', ['/workspace/fileA.ts']);

    expect(result.command).toBe('expandedGraph');
    expect(spider.crawlFrom).toHaveBeenCalledWith(
      '/workspace/fileA.ts',
      expect.any(Set),
      10,
      expect.objectContaining({
        onBatch: undefined,
        signal: undefined,
      }),
    );
  });

  it('forwards the notes of a crawl that skipped files, and none when there are none (#960)', async () => {
    const service = new NodeInteractionService(spider, logger);
    (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [], edges: [], notes: ['Skipped: Big.cs is too large'] });
    expect((await service.expandNode('/workspace/fileA.ts', ['/workspace/fileA.ts'])).notes).toEqual(['Skipped: Big.cs is too large']);
    (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [], edges: [], notes: [] });
    expect('notes' in (await service.expandNode('/workspace/fileA.ts', ['/workspace/fileA.ts']))).toBe(false);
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

    it('a relative id, which the crawl would read against the process directory', async () => {
      await refuses('src/a.ts', ['src/a.ts'], /^Cannot expand a file outside the workspace/);
      await refuses('../outside/peek.ts', ['../outside/peek.ts'], /^Cannot expand a file outside the workspace/);
    });

    // Windows needs a privilege to create a symlink.
    it.skipIf(process.platform === 'win32')('a symlink that leads out of the workspace', async () => {
      const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'gitl-expand-'));
      try {
        fs.mkdirSync(path.join(ws, 'ws', 'src'), { recursive: true });
        fs.writeFileSync(path.join(ws, 'secret.ts'), 'export const s = 1;');
        fs.symlinkSync(path.join(ws, 'secret.ts'), path.join(ws, 'ws', 'src', 'link.ts'));
        (spider as unknown as { workspaceRoot: string }).workspaceRoot = path.join(ws, 'ws');
        const link = path.join(ws, 'ws', 'src', 'link.ts');
        await refuses(link, [link], /^Cannot expand a file outside the workspace/);
      } finally {
        fs.rmSync(ws, { recursive: true, force: true });
      }
    });

    it('an id over 4,096 characters or with a NUL byte, before any path check', async () => {
      const long = `/workspace/${'a/'.repeat(2050)}x.ts`;
      await refuses(long, [long], /^Cannot expand this node: its id is not a file path of at most 4096 characters\.$/);
      await refuses('/workspace/a\0.ts', ['/workspace/a\0.ts'], /at most 4096 characters/);
    });

    it.runIf(process.platform === 'win32')('a drive-less rooted id, which the crawl would read on the process drive', async () => {
      (spider as unknown as { workspaceRoot: string }).workspaceRoot = 'Z:\\ws';
      await refuses('\\ws\\src\\a.ts', ['\\ws\\src\\a.ts'], /^Cannot expand a file outside the workspace/);
    });

    it.runIf(process.platform === 'darwin' || process.platform === 'win32')('an ignored directory written in another case', async () => {
      await refuses('/workspace/NODE_MODULES/lib/index.js', ['/workspace/NODE_MODULES/lib/index.js'], /in an ignored directory/);
    });
  });

  describe('accepts an expansion of a workspace file the graph shows', () => {
    const accepts = async (root: string, nodeId: string, knownNodes: string[]) => {
      (spider as unknown as { workspaceRoot: string }).workspaceRoot = root;
      (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [], edges: [] });
      await new NodeInteractionService(spider, logger).expandNode(nodeId, knownNodes);
      expect(spider.crawlFrom).toHaveBeenCalledOnce();
    };

    it('an id of exactly 4,096 characters', async () => {
      const id = `/workspace/${'a'.repeat(4096 - '/workspace/'.length - 3)}.ts`;
      expect(id).toHaveLength(4096);
      await accepts('/workspace', id, [id]);
    });

    it('in a workspace that itself sits under a directory named like an ignored one', async () => {
      await accepts('/home/me/build/project', '/home/me/build/project/src/a.ts', ['/home/me/build/project/src/a.ts']);
    });

    it.runIf(process.platform === 'win32')('a known node whose id differs only by separators and drive-letter case', async () => {
      await accepts('C:\\ws', 'C:\\ws\\src\\a.ts', ['c:/ws/src/a.ts']);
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
      nodes: ['/workspace/src/analyzer/newFile.ts'],
      edges: [{ source: '/workspace/src/analyzer/root.ts', target: '/workspace/src/analyzer/newFile.ts' }],
    });

    const service = new NodeInteractionService(spider, logger);
    const result = await service.expandNode('/workspace/src/analyzer/root.ts', ['/workspace/src/analyzer/root.ts']);

    expect(result.data.nodeMetadata).toBeDefined();
    // Both the already-known node and the newly-expanded node must get metadata —
    // otherwise the newly expanded node renders with no cluster color.
    expect(Object.keys(result.data.nodeMetadata ?? {})).toEqual(
      expect.arrayContaining(['/workspace/src/analyzer/root.ts', '/workspace/src/analyzer/newFile.ts']),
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
