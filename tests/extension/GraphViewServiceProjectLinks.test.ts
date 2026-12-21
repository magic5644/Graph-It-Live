import { describe, it, expect, vi } from 'vitest';
import { GraphViewService, type ProjectProblemsReport } from '../../src/extension/services/GraphViewService';
import type { Spider } from '../../src/analyzer/Spider';

const ROOT = '/ws';
const SLN = '/ws/src/App.sln';
const PROBLEM = '1 listed project unreadable: Bad.csproj';

const createSpider = (problems: string[], crawlNotes?: string[]) => ({
  crawl: vi.fn().mockResolvedValue({ nodes: [SLN, '/ws/src/a.cs'], edges: [], notes: crawlNotes }),
  getProjectLinks: vi.fn().mockResolvedValue({ links: [], notes: { problems, info: [] }, complete: true }),
  hasReverseIndex: vi.fn().mockReturnValue(true),
  getCallerCount: vi.fn().mockReturnValue(2),
  getProjectLinkCount: vi.fn().mockReturnValue(5),
  getFileOwners: vi.fn(),
  workspaceRoot: ROOT,
}) as unknown as Spider;

const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
const config = { unusedAnalysisConcurrency: 4, unusedAnalysisMaxEdges: 2000 };
const make = (spider: Spider, warn: (message: string, report: ProjectProblemsReport) => void) => new GraphViewService(spider, logger, config, undefined, () => 'path', warn);

describe('GraphViewService project links (#958)', () => {
  it('crawls with project links and counts a project file as callers plus its links, a .cs as callers only', async () => {
    const spider = createSpider([]);
    const data = await make(spider, vi.fn()).buildGraphData(SLN);
    expect(spider.crawl).toHaveBeenCalledWith(SLN, { projectLinks: true });
    expect(data.parentCounts).toEqual({ [SLN]: 7, '/ws/src/a.cs': 2 });
    expect(spider.getProjectLinkCount).toHaveBeenCalledTimes(1);
  });

  it('passes the unexpanded nodes of the crawl through, and leaves the field out without them', async () => {
    const spider = createSpider([]);
    expect(await make(spider, vi.fn()).buildGraphData(SLN)).not.toHaveProperty('unexpandedNodes');
    (spider.crawl as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [SLN, '/ws/src/a.cs'], edges: [], unexpandedNodes: ['/ws/src/a.cs'] });
    expect((await make(spider, vi.fn()).buildGraphData(SLN)).unexpandedNodes).toEqual(['/ws/src/a.cs']);
  });

  it('shows one warning per root and problem set, with the quoted command', async () => {
    const warn = vi.fn();
    const service = make(createSpider([PROBLEM]), warn);
    await service.buildGraphData(SLN);
    await service.buildGraphData(SLN);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(`Graph-It-Live: 1 problem in the project links of src/App.sln. First: ${PROBLEM}`);
    expect(warn.mock.calls[0][1]).toEqual({ file: 'src/App.sln', problems: [PROBLEM], cli: 'graph-it tool analyze_dependencies --filePath "src/App.sln"' });
    expect(service.lastProjectProblems).toEqual([PROBLEM]);
  });

  it('warns again when the problem set changes, and counts a crawl cut as a problem', async () => {
    const warn = vi.fn();
    const spider = createSpider([PROBLEM]);
    const service = make(spider, warn);
    await service.buildGraphData(SLN);
    (spider.crawl as ReturnType<typeof vi.fn>).mockResolvedValue({ nodes: [SLN], edges: [], notes: ['crawl stopped at 5000 files reached through project links (limit); open one project for the rest'] });
    await service.buildGraphData(SLN);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[1][0]).toContain('2 problems');
  });

  it('ends a problem that already ends with a period with one period only', async () => {
    const warn = vi.fn();
    await make(createSpider(['referenced project Missing.csproj not found: fix the path or remove the reference.']), warn).buildGraphData(SLN);
    expect(warn.mock.calls[0][0]).toMatch(/remove the reference$/);
  });

  it('inlines a path of shell-neutral characters in double quotes, spaces included', async () => {
    const warn = vi.fn();
    await make(createSpider([PROBLEM]), warn).buildGraphData('/ws/My App/My-App.sln');
    expect(warn.mock.calls[0][1].cli).toContain('--filePath "My App/My-App.sln"');
  });

  it.each(["it's.sln", 'a&calc.sln', 'a|b.sln', '%PATH%.sln', '$(x).sln', 'a`b.sln', 'a"b.sln', 'a^b.sln', 'a!b.sln', '-x.sln'])(
    'leaves out a path that any shell (POSIX, cmd.exe, PowerShell) would read: %s',
    async (name) => {
      const warn = vi.fn();
      await make(createSpider([PROBLEM]), warn).buildGraphData(`/ws/${name}`);
      const cli: string = warn.mock.calls[0][1].cli;
      expect(cli).toContain('--filePath <path>\n');
      expect(cli).not.toMatch(/--filePath ["']/);
    },
  );

  it('leaves the path out of the command when showing it would change it', async () => {
    const warn = vi.fn();
    await make(createSpider([PROBLEM]), warn).buildGraphData('/ws/a\u202Eb.sln');
    const [message, report] = warn.mock.calls[0] as [string, ProjectProblemsReport];
    expect(message + report.cli + report.file).not.toContain('\u202E');
    expect(report.cli).toContain('--filePath <path>\n');
  });

  it('caps the first problem at 400 characters, escapes it, and clears the dedup set above 256 keys', async () => {
    const warn = vi.fn();
    await make(createSpider([`${'x'.repeat(5000)}\u202E`]), warn).buildGraphData(SLN);
    const message: string = warn.mock.calls[0][0];
    expect(message.length).toBeLessThan(560);
    expect(message).not.toContain('\u202E');
    const service = make(createSpider([PROBLEM]), warn);
    for (let i = 0; i < 258; i++) await service.buildGraphData(`/ws/p${i}.sln`);
    await service.buildGraphData('/ws/p0.sln');
    expect(warn).toHaveBeenCalledTimes(1 + 259);
  });

  it('says nothing for a root without problems, a non-project root, or no warning callback', async () => {
    const warn = vi.fn();
    await make(createSpider([]), warn).buildGraphData(SLN);
    const cs = createSpider([PROBLEM]);
    const service = make(cs, warn);
    await service.buildGraphData('/ws/src/a.cs');
    expect(cs.getProjectLinks).not.toHaveBeenCalled();
    expect(service.lastProjectProblems).toEqual([]);
    await new GraphViewService(createSpider([PROBLEM]), logger, config).buildGraphData(SLN);
    expect(warn).not.toHaveBeenCalled();
  });
});
