import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BranchWatchAnalyzer } from '@/analyzer/BranchWatchAnalyzer';
import { Spider } from '@/analyzer/Spider';
import { branchWatchLanguages, createBranchWatchFixture } from '../vscode-e2e/fixtures/branchWatch.fixture';

describe('Branch watch real language parsers', () => {
  let root: string;
  let spider: Spider;
  let analyzer: BranchWatchAnalyzer;
  beforeAll(async () => {
    root = await createBranchWatchFixture();
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    analyzer = new BranchWatchAnalyzer(root, spider, process.cwd());
    await spider.buildFullIndex();
  }, 60_000);
  afterAll(async () => { await spider?.dispose(); if (root) await fs.rm(root, { recursive: true, force: true }); });
  it.each(branchWatchLanguages)('$name retains impact for a real saved source file', async language => {
    await fs.writeFile(path.join(root, language.source), language.changed);
    await spider.reanalyzeFile(path.join(root, language.source));
    const result = await analyzer.analyze(await analyzer.capture('main'));
    const impact = result.fileImpacts.find(item => item.path === language.source);
    if (['Java', 'GraphQL'].includes(language.name) && !impact?.dependents.length) {
      expect(impact?.limitations.join(' ')).toContain('no known importers');
    } else {
      expect(impact?.dependents).toContainEqual({ path: language.consumer, depth: 1, changed: false });
    }
    if (['TypeScript', 'JavaScript'].includes(language.name)) expect(result.review.symbols.some(s => s.filePath === language.source)).toBe(true);
    // Python, Vue (#546) and C# (#920) signatures are compared: a body-only change leaves no symbol, only the generic note.
    else if (['Vue', 'Python', 'C#'].includes(language.name)) expect(result.limitations.join(' ')).toContain(`${language.source}: behavior unverified.`);
    else expect(result.limitations.join(' ')).toContain(`${language.source}: behavior unverified; signature comparison unavailable`);
    await fs.writeFile(path.join(root, language.source), language.content);
  });
  describe('C# signatures (#920)', () => {
    const csharp = branchWatchLanguages.find(language => language.name === 'C#')!;
    const edited = csharp.content.replace('Value(int n)', 'Value(int n, bool required)');
    afterAll(async () => { await fs.writeFile(path.join(root, csharp.source), csharp.content); });

    it('compares a changed C# signature and lists its consumer, with no "signature comparison unavailable" note', async () => {
      await fs.writeFile(path.join(root, csharp.source), edited);
      await spider.reanalyzeFile(path.join(root, csharp.source));
      const result = await analyzer.analyze(await analyzer.capture('main'));
      const symbol = result.review.symbols.find(item => item.filePath === csharp.source && item.name === 'Demo.Services.Api.Value');
      expect(symbol?.breakingChanges[0]).toMatchObject({ type: 'parameter-added-required', severity: 'error' });
      expect(symbol?.consumers.unverified).toContain(csharp.consumer);
      expect(result.limitations.join(' ')).not.toContain(`${csharp.source}: behavior unverified; signature comparison unavailable`);
      expect(result.limitations.some(line => line.includes('C# signature comparison unavailable'))).toBe(false);
    }, 60_000);

    it('says the C# comparison is unavailable, and shows no symbol, when the host passes no extension path', async () => {
      await fs.writeFile(path.join(root, csharp.source), edited);
      const bare = new BranchWatchAnalyzer(root, spider);
      const result = await bare.analyze(await bare.capture('main'));
      expect(result.review.symbols.some(item => item.filePath === csharp.source)).toBe(false);
      expect(result.limitations.some(line => line.startsWith('C# signature comparison unavailable:'))).toBe(true);
    }, 60_000);
  });
});
