import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SpiderGraphCrawler } from '@/analyzer/spider/SpiderGraphCrawler';
import type { SpiderDependencyAnalyzer } from '@/analyzer/spider/SpiderDependencyAnalyzer';
import { normalizePath, SpiderError, SpiderErrorCode, type Dependency, type SpiderConfig } from '@/analyzer/types';

// Fixed root (never a temp dir): the notes are compared as text.
const root = normalizePath(path.resolve('/ws-960'));
const file = (relative: string) => normalizePath(path.join(root, relative));
const MB = 1024 * 1024;
const tooLarge = () => new SpiderError(`File too large: ${file('src/Big.cs')}`, SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: Math.round(6.3 * MB), limitBytes: 5 * MB });
const timedOut = () => new SpiderError(`File read timed out after 30000ms: ${file('src/Slow.cs')}`, SpiderErrorCode.TIMEOUT, { timeoutMs: 30_000 });
const dep = (target: string): Dependency => ({ path: target, type: 'import', line: 1, module: `./${path.basename(target)}` });

/** A crawler over a fake graph: `graph[file]` is its dependencies, or the error `analyze` throws for it. */
function crawler(graph: Record<string, Dependency[] | Error>) {
  const analyze = vi.fn(async (filePath: string, _options?: { projectLinks?: boolean; strict?: boolean }) => {
    const entry = graph[normalizePath(filePath)];
    if (entry instanceof Error) throw entry;
    return entry ?? [];
  });
  const config: SpiderConfig = { rootDir: root, maxDepth: 5 };
  return { analyze, crawler: new SpiderGraphCrawler({ analyze } as unknown as SpiderDependencyAnalyzer, () => config) };
}

describe('SpiderGraphCrawler', () => {
  describe('crawlFrom', () => {
    it('start file too large throws "Skipped: ... too large" with size and limit, no absolute path', async () => {
      const { crawler: c, analyze } = crawler({ [file('src/Big.cs')]: tooLarge() });
      const error: Error = await c.crawlFrom(file('src/Big.cs'), new Set()).catch((caught: Error) => caught);
      expect(error.message).toBe('Skipped: Big.cs is too large to analyse (6.3MB, limit 5.0MB). Its dependencies are not shown.');
      expect(error.message).not.toContain(root);
      expect(error.cause).toBeInstanceOf(SpiderError);
      expect(analyze).toHaveBeenCalledWith(file('src/Big.cs'), expect.objectContaining({ strict: true }));
    });

    it('start file timeout throws "Skipped: ... longer than"', async () => {
      const { crawler: c } = crawler({ [file('src/Slow.cs')]: timedOut() });
      const error: Error = await c.crawlFrom(file('src/Slow.cs'), new Set()).catch((caught: Error) => caught);
      expect(error.message).toBe('Skipped: Slow.cs took longer than 30 s to read. Its dependencies are not shown.');
      expect(error.message).not.toContain(root);
    });

    it('a start file failing for another reason keeps "Could not analyse"', async () => {
      const { crawler: c } = crawler({ [file('a.cs')]: new SpiderError('gone', SpiderErrorCode.FILE_NOT_FOUND) });
      const error: Error = await c.crawlFrom(file('a.cs'), new Set()).catch((caught: Error) => caught);
      expect(error.message).toBe('Could not analyse a.cs: file not found');
    });

    it('escapes control and bidi characters of the failing file name', async () => {
      const hostile = 'a\u202Eb\u001B[31m.cs';
      const { crawler: c } = crawler({ [file(hostile)]: new SpiderError('gone', SpiderErrorCode.FILE_NOT_FOUND) });
      const error: Error = await c.crawlFrom(file(hostile), new Set()).catch((caught: Error) => caught);
      expect(error.message).toBe(String.raw`Could not analyse a\u{202E}b\u{1B}[31m.cs: file not found`);
    });

    it('a depth-1 large file is reported in notes, its node still drawn', async () => {
      const { crawler: c } = crawler({
        [file('a.cs')]: [dep(file('src/Big.cs')), dep(file('b.cs'))],
        [file('src/Big.cs')]: tooLarge(),
      });
      const result = await c.crawlFrom(file('a.cs'), new Set());
      expect(result.nodes).toEqual(expect.arrayContaining([file('src/Big.cs'), file('b.cs')]));
      expect(result.notes).toEqual(['1 file skipped: src/Big.cs (too large). The other files are still indexed.']);
      expect(result.notes?.join(' ')).not.toContain(root);
    });

    it('no skip, no note', async () => {
      const { crawler: c } = crawler({ [file('a.cs')]: [dep(file('b.cs'))] });
      expect((await c.crawlFrom(file('a.cs'), new Set())).notes).toBeUndefined();
    });

    it('a non-skip failure deeper in the crawl stays silent, as before', async () => {
      const { crawler: c } = crawler({ [file('a.cs')]: [dep(file('b.cs'))], [file('b.cs')]: new SpiderError('bad', SpiderErrorCode.PARSE_ERROR) });
      expect((await c.crawlFrom(file('a.cs'), new Set())).notes).toBeUndefined();
    });
  });

  describe('crawl', () => {
    it('root file too large: graph of the root alone, skip in notes', async () => {
      const { crawler: c, analyze } = crawler({ [file('src/Big.cs')]: tooLarge() });
      const result = await c.crawl(file('src/Big.cs'));
      expect(result.nodes).toEqual([file('src/Big.cs')]);
      expect(result.notes).toEqual(['1 file skipped: src/Big.cs (too large). The other files are still indexed.']);
      expect(analyze).toHaveBeenCalledWith(file('src/Big.cs'), expect.objectContaining({ strict: true }));
    });

    it('depth-1 timeout in notes with the timed out reason', async () => {
      const { crawler: c } = crawler({ [file('a.cs')]: [dep(file('src/Slow.cs'))], [file('src/Slow.cs')]: timedOut() });
      expect((await c.crawl(file('a.cs'))).notes).toEqual(['1 file skipped: src/Slow.cs (timed out). The other files are still indexed.']);
    });

    it('skip list capped at 50 entries, the note counts all of them (A15e)', async () => {
      const big = Array.from({ length: 60 }, (_, index) => file(`big/F${String(index).padStart(2, '0')}.cs`));
      const graph: Record<string, Dependency[] | Error> = { [file('a.cs')]: big.map(dep) };
      for (const target of big) graph[target] = tooLarge();
      const { crawler: c } = crawler(graph);
      const [note] = (await c.crawl(file('a.cs'))).notes ?? [];
      expect(note).toMatch(/^60 files skipped: big\/F00\.cs \(too large\), .*, and 55 more\. /u);
    });
  });
});
