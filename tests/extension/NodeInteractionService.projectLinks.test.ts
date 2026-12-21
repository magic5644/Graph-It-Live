import { describe, it, expect, vi } from 'vitest';
import { NodeInteractionService } from '../../src/extension/services/NodeInteractionService';
import type { Spider } from '../../src/analyzer/Spider';

const NOT_LISTED = 'project links not listed: the reverse index is off (setting graph-it-live.enableBackgroundIndexing) or not built; run graph-it scan';
const link = (path: string, type: 'project' | 'contains' = 'project') => ({ module: path, path, type, line: 1 });

const createSpider = (links: ReturnType<typeof link>[], problems: string[] = []) => ({
  crawlFrom: vi.fn().mockResolvedValue({ nodes: [], edges: [] }),
  findReferencingFiles: vi.fn().mockResolvedValue([]),
  findProjectLinksTo: vi.fn().mockReturnValue({ links, notes: { problems, info: [] }, complete: problems.length === 0 }),
  hasReverseIndex: vi.fn().mockReturnValue(true),
  getCallerCount: vi.fn().mockReturnValue(1),
  getProjectLinkCount: vi.fn().mockReturnValue(4),
  analyze: vi.fn().mockResolvedValue([]),
  verifyDependencyUsage: vi.fn().mockResolvedValue(true),
  workspaceRoot: '/ws',
}) as unknown as Spider;

const logger = { debug: vi.fn(), error: vi.fn() };

describe('NodeInteractionService project links (#958)', () => {
  it('expands with project links', async () => {
    const spider = createSpider([]);
    await new NodeInteractionService(spider, logger).expandNode('/ws/a.csproj', ['/ws/a.csproj']);
    expect(spider.crawlFrom).toHaveBeenCalledWith('/ws/a.csproj', expect.any(Set), 10, expect.objectContaining({ projectLinks: true }));
  });

  it('passes the unexpanded nodes of the expansion to the webview, and leaves the field out without them', async () => {
    const spider = createSpider([]);
    const service = new NodeInteractionService(spider, logger);
    expect((await service.expandNode('/ws/a.cs', ['/ws/a.cs'])).data).not.toHaveProperty('unexpandedNodes');
    (spider.crawlFrom as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: ['/ws/b.cs'], edges: [{ source: '/ws/a.cs', target: '/ws/b.cs' }], unexpandedNodes: ['/ws/b.cs'] });
    expect((await service.expandNode('/ws/a.cs', ['/ws/a.cs'])).data.unexpandedNodes).toEqual(['/ws/b.cs']);
  });

  it('lists the solution and projects naming a project file, as containment and dependency edges, and skips the usage check', async () => {
    const spider = createSpider([link('/ws/App.sln', 'contains'), link('/ws/b/B.csproj')]);
    const result = await new NodeInteractionService(spider, logger).getReferencingFiles('/ws/a/A.csproj');
    expect(result.data.nodes).toEqual(['/ws/App.sln', '/ws/b/B.csproj']);
    expect(result.data.edges.map((edge) => edge.relationType)).toEqual(['containment', undefined]);
    expect(result.projectLinkCount).toBe(2);
    expect(result.notes).toEqual([]);
    expect(spider.verifyDependencyUsage).not.toHaveBeenCalled();
    expect(result.data.parentCounts?.['/ws/App.sln']).toBe(5);
  });

  it('keeps the code importers of a .cs and adds its owning project', async () => {
    const spider = createSpider([link('/ws/a/A.csproj', 'contains')]);
    (spider.findReferencingFiles as ReturnType<typeof vi.fn>).mockResolvedValue([{ path: '/ws/b.cs', module: 'X', type: 'import', line: 1 }]);
    const result = await new NodeInteractionService(spider, logger).getReferencingFiles('/ws/a/Util.cs');
    expect(result.data.nodes).toEqual(['/ws/b.cs', '/ws/a/A.csproj']);
    expect(result.projectLinkCount).toBe(1);
    expect(spider.verifyDependencyUsage).toHaveBeenCalledTimes(1);
  });

  it('does not read project links for a TypeScript file', async () => {
    const spider = createSpider([]);
    const result = await new NodeInteractionService(spider, logger).getReferencingFiles('/ws/a.ts');
    expect(spider.findProjectLinksTo).not.toHaveBeenCalled();
    expect(result.projectLinkCount).toBe(0);
  });

  it('returns the index-off note', async () => {
    const spider = createSpider([], [NOT_LISTED]);
    const result = await new NodeInteractionService(spider, logger).getReferencingFiles('/ws/a/A.csproj');
    expect(result.notes).toEqual([NOT_LISTED]);
    expect(result.data.nodes).toEqual([]);
  });

  it('counts a .cs badge as callers only', async () => {
    const spider = createSpider([link('/ws/a/A.csproj', 'contains')]);
    const result = await new NodeInteractionService(spider, logger).getReferencingFiles('/ws/a/Util.cs');
    expect(result.data.parentCounts).toEqual({ '/ws/a/A.csproj': 5 });
    expect(spider.getProjectLinkCount).not.toHaveBeenCalledWith('/ws/a/Util.cs');
  });
});
