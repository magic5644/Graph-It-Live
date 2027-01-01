import * as fs from 'node:fs/promises';
import os from 'node:os';
import * as fsSync from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Spider } from '../../src/analyzer/Spider';
import { SpiderBuilder } from '../../src/analyzer/SpiderBuilder';
import { normalizePath, SpiderError, SpiderErrorCode } from '../../src/analyzer/types';
import path from 'node:path';

// Use absolute path for test fixtures
const fixturesPath = path.resolve(process.cwd(), 'tests/fixtures/sample-project');
const np = (p: string) => normalizePath(p);

describe('Spider', () => {
  let spider: Spider;

  beforeEach(() => {
    spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .build();
  });

  it('should resolve relative imports', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const deps = await spider.analyze(mainFile);
    
    expect(deps.length).toBeGreaterThan(0);
    
    const utilsDep = deps.find(d => d.path.includes('utils.ts'));
    expect(utilsDep).toBeDefined();
    expect(utilsDep?.type).toBe('import');
    expect(utilsDep?.module).toBe('./utils');
  });

  it('should resolve TypeScript path aliases', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const deps = await spider.analyze(mainFile);
    
    const buttonDep = deps.find(d => d.path.includes('Button.tsx'));
    expect(buttonDep).toBeDefined();
    expect(buttonDep?.type).toBe('import');
    expect(buttonDep?.module).toBe('@components/Button');
  });

  it('should resolve imports with implicit extensions', async () => {
    const buttonFile = path.join(fixturesPath, 'src/components/Button.tsx');
    const deps = await spider.analyze(buttonFile);
    
    const utilsDep = deps.find(d => d.path.includes('utils'));
    expect(utilsDep).toBeDefined();
    expect(path.extname(utilsDep!.path)).toBe('.ts');
  });

  it('should cache results for performance', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // Work counter, not time: a cached call must not ask for an analyzer (parse) again.
    const languageService = (spider as unknown as { dependencyAnalyzer: { languageService: { getAnalyzer: (file: string) => unknown } } }).dependencyAnalyzer.languageService;
    const getAnalyzer = vi.spyOn(languageService, 'getAnalyzer');
    const deps1 = await spider.analyze(mainFile);
    expect(getAnalyzer).toHaveBeenCalledTimes(1);
    const deps2 = await spider.analyze(mainFile);

    expect(deps1).toEqual(deps2);
    expect(getAnalyzer).toHaveBeenCalledTimes(1);
  });

  it('should handle non-existent files gracefully', async () => {
    const fakeFile = path.join(fixturesPath, 'src/does-not-exist.ts');
    
    await expect(spider.analyze(fakeFile)).rejects.toThrow();
  });

  it('should detect multiple imports in single file', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const deps = await spider.analyze(mainFile);
    
    // main.ts has 2 imports: utils and Button
    expect(deps.length).toBe(2);
  });

  it('should preserve line numbers', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const deps = await spider.analyze(mainFile);
    
    deps.forEach(dep => {
      expect(dep.line).toBeGreaterThan(0);
    });
  });

  it('should update configuration', () => {
    spider.updateConfig({ excludeNodeModules: false, maxDepth: 10 });
    const stats = spider.getCacheStats();
    expect(stats.dependencyCache.size).toBe(0); // Cache should be cleared
  });

  it('should enable reverse index via updateConfig', () => {
    const spiderNoIndex = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .withReverseIndex(false)
      .build();
    
    expect(spiderNoIndex.hasReverseIndex()).toBe(false);
    
    spiderNoIndex.updateConfig({ enableReverseIndex: true });
    expect(spiderNoIndex.hasReverseIndex()).toBe(false); // Still false until indexed
  });

  it('should disable reverse index via updateConfig', async () => {
    const spiderWithIndex = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .withReverseIndex(true)
      .build();
    
    // Analyze a file to populate the reverse index
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spiderWithIndex.analyze(mainFile);
    
    // Disable reverse index
    spiderWithIndex.updateConfig({ enableReverseIndex: false });
    expect(spiderWithIndex.hasReverseIndex()).toBe(false);
  });

  it('should update indexing concurrency', () => {
    spider.updateConfig({ indexingConcurrency: 8 });
    // No direct way to check, but should not throw
    expect(spider.getCacheStats().dependencyCache.size).toBe(0);
  });

  it('should clear cache', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spider.analyze(mainFile);
    
    expect(spider.getCacheStats().dependencyCache.size).toBeGreaterThan(0);
    
    spider.clearCache();
    expect(spider.getCacheStats().dependencyCache.size).toBe(0);
  });

  it('should get cache statistics', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spider.analyze(mainFile);
    
    const stats = spider.getCacheStats();
    expect(stats.dependencyCache.size).toBeGreaterThan(0);
  });
});

describe('Spider - crawlFrom', () => {
  let spider: Spider;

  beforeEach(() => {
    spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .build();
  });

  it('should discover new dependencies from a node', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const existingNodes = new Set<string>();
    
    const result = await spider.crawlFrom(mainFile, existingNodes, 5);
    
    expect(result.nodes.length).toBeGreaterThan(0);
    expect(result.edges.length).toBeGreaterThan(0);
  });

  it('should not rediscover already known nodes', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const utilsFile = path.join(fixturesPath, 'src/utils.ts');
    
    // First crawl to discover utils
    const firstResult = await spider.crawlFrom(mainFile, new Set(), 5);
    expect(firstResult.nodes).toContain(np(utilsFile));
    
    // Second crawl with utils already known
    const existingNodes = new Set([np(mainFile), np(utilsFile)]);
    const secondResult = await spider.crawlFrom(mainFile, existingNodes, 5);
    
    // Should not include main and utils in new nodes
    expect(secondResult.nodes).not.toContain(np(mainFile));
    expect(secondResult.nodes).not.toContain(np(utilsFile));
  });

  it('should respect extra depth limit', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // Crawl with very limited depth
    const result = await spider.crawlFrom(mainFile, new Set(), 0);
    
    // With depth 0, it still analyzes the start node (depth 0) 
    // but shouldn't recurse into children (depth 1)
    // main.ts has 2 immediate dependencies (utils, Button)
    expect(result.edges.length).toBe(2);
  });

  it('fails with the file name when the start file is gone, even if its dependencies are cached (#958)', async () => {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'gil-gone-'));
    try {
      fsSync.writeFileSync(path.join(dir, 'b.ts'), 'export const b = 1;\n');
      const a = path.join(dir, 'a.ts');
      fsSync.writeFileSync(a, "import { b } from './b';\nexport const a = b;\n");
      const local = new SpiderBuilder().withRootDir(dir).build();
      expect((await local.crawlFrom(a, new Set(), 3)).nodes).toContain(np(path.join(dir, 'b.ts')));
      fsSync.renameSync(a, path.join(dir, 'a2.ts'));
      const error: Error = await local.crawlFrom(a, new Set(), 3).catch((caught: Error) => caught);
      expect(error.message).toBe('Could not analyse a.ts: file not found');
      expect(error.message).not.toContain(dir);
    } finally {
      fsSync.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a missing file the index cannot analyse keeps the generic reason, never saying whether it exists (#958)', async () => {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'gil-unsupported-'));
    try {
      const local = new SpiderBuilder().withRootDir(dir).build();
      const error: Error = await local.crawlFrom(path.join(dir, 'missing.cfg'), new Set(), 3).catch((caught: Error) => caught);
      expect(error.message).toBe('Could not analyse missing.cfg: see the Graph-It-Live output for details');
    } finally {
      fsSync.rmSync(dir, { recursive: true, force: true });
    }
  });

  // chmod does not deny reads on Windows, nor to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('fails with permission denied when the start file became unreadable, even if cached (#958)', async () => {
    const dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'gil-denied-'));
    const a = path.join(dir, 'a.ts');
    try {
      fsSync.writeFileSync(path.join(dir, 'b.ts'), 'export const b = 1;\n');
      fsSync.writeFileSync(a, "import { b } from './b';\nexport const a = b;\n");
      const local = new SpiderBuilder().withRootDir(dir).build();
      expect((await local.crawlFrom(a, new Set(), 3)).nodes).toContain(np(path.join(dir, 'b.ts')));
      fsSync.chmodSync(a, 0o000);
      const error: Error = await local.crawlFrom(a, new Set(), 3).catch((caught: Error) => caught);
      expect(error.message).toBe('Could not analyse a.ts: permission denied');
      expect(error.message).not.toContain(dir);
    } finally {
      fsSync.chmodSync(a, 0o644);
      fsSync.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Spider - File Invalidation', () => {
  let spider: Spider;

  beforeEach(() => {
    spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .withReverseIndex(true)
      .build();
  });

  it('should invalidate a single file from cache', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // First analyze to populate cache
    await spider.analyze(mainFile);
    expect(spider.getCacheStats().dependencyCache.size).toBe(1);
    
    // Invalidate the file
    const wasInCache = spider.invalidateFile(mainFile);
    
    expect(wasInCache).toBe(true);
    expect(spider.getCacheStats().dependencyCache.size).toBe(0);
  });

  it('should return false when invalidating a file not in cache', () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // Try to invalidate without analyzing first
    const wasInCache = spider.invalidateFile(mainFile);
    
    expect(wasInCache).toBe(false);
  });

  it('should invalidate multiple files', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    const utilsFile = path.join(fixturesPath, 'src/utils.ts');
    const buttonFile = path.join(fixturesPath, 'src/components/Button.tsx');
    
    // Analyze files to populate cache
    await spider.analyze(mainFile);
    await spider.analyze(utilsFile);
    expect(spider.getCacheStats().dependencyCache.size).toBe(2);
    
    // Invalidate multiple files (one not in cache)
    const invalidatedCount = spider.invalidateFiles([mainFile, utilsFile, buttonFile]);
    
    expect(invalidatedCount).toBe(2); // Only 2 were in cache
    expect(spider.getCacheStats().dependencyCache.size).toBe(0);
  });

  it('should re-analyze a file and update cache', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // First analyze
    const deps1 = await spider.analyze(mainFile);
    expect(spider.getCacheStats().dependencyCache.size).toBe(1);
    
    // Re-analyze (should invalidate and re-populate)
    const deps2 = await spider.reanalyzeFile(mainFile);
    
    expect(deps2).toBeDefined();
    expect(deps2?.length).toBe(deps1.length);
    expect(spider.getCacheStats().dependencyCache.size).toBe(1);
  });

  it('should return null when re-analyzing non-existent file', async () => {
    const fakeFile = path.join(fixturesPath, 'src/does-not-exist.ts');
    
    const result = await spider.reanalyzeFile(fakeFile);
    
    expect(result).toBeNull();
  });

  it('should handle file deletion', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // First analyze to populate cache
    await spider.analyze(mainFile);
    expect(spider.getCacheStats().dependencyCache.size).toBe(1);
    
    // Handle deletion
    spider.handleFileDeleted(mainFile);
    
    expect(spider.getCacheStats().dependencyCache.size).toBe(0);
  });

  it('should update reverse index when invalidating files', async () => {
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    
    // Analyze to populate cache and reverse index
    await spider.analyze(mainFile);
    
    const statsBefore = spider.getCacheStats();
    expect(statsBefore.reverseIndexStats?.totalReferences).toBeGreaterThan(0);
    
    // Invalidate the file
    spider.invalidateFile(mainFile);
    
    const statsAfter = spider.getCacheStats();
    // Reverse index should have fewer references after invalidation
    expect(statsAfter.reverseIndexStats?.totalReferences).toBe(0);
  });
});

// #387: an importer whose target did not exist yet gets its edge once the target is created.
describe('Spider - reanalyzeDependentsOf on create', () => {
  let tmpDir: string;
  let spider: Spider;

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-unresolved-')));
    await fs.writeFile(path.join(tmpDir, 'app.ts'), "import { later } from './later';\nimport { x } from './other';\n");
    spider = new SpiderBuilder().withRootDir(tmpDir).withReverseIndex(true).build();
    await spider.analyze(path.join(tmpDir, 'app.ts'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('re-analyses the importer so the created file gains its referencing edge', async () => {
    const app = path.join(tmpDir, 'app.ts');
    const later = path.join(tmpDir, 'later.ts');
    await fs.writeFile(later, 'export const later = 1;\n');
    // The importer is unchanged, so the architecture view reads it from the index.
    expect(await spider.analyzeFromIndex(app)).toEqual([]);

    expect(await spider.reanalyzeDependentsOf(later, 'create')).toEqual([np(app)]);
    expect((await spider.analyzeFromIndex(app)).map((d) => d.path)).toEqual([np(later)]);
    expect((await spider.findReferencingFiles(later)).map((d) => d.path)).toEqual([np(app)]);

    const restored = new SpiderBuilder().withRootDir(tmpDir).withReverseIndex(true).build();
    restored.enableReverseIndex(spider.getSerializedReverseIndex()!);
    expect(await restored.reanalyzeDependentsOf(path.join(tmpDir, 'other.ts'), 'create')).toEqual([np(path.join(tmpDir, 'app.ts'))]);
  });

  it('re-analyses nothing for a file no unresolved import names, or without a reverse index', async () => {
    expect(await spider.reanalyzeDependentsOf(path.join(tmpDir, 'unrelated.ts'), 'create')).toEqual([]);

    spider.disableReverseIndex();
    expect(await spider.reanalyzeDependentsOf(path.join(tmpDir, 'later.ts'), 'create')).toEqual([]);
  });

  it('lists the unresolved importers of a file without re-analysing them', () => {
    expect(spider.getUnresolvedImportersOf(path.join(tmpDir, 'later.ts'))).toEqual([np(path.join(tmpDir, 'app.ts'))]);
    expect(spider.getUnresolvedImportersOf(path.join(tmpDir, 'unrelated.ts'))).toEqual([]);
  });
});

// #419: a tsconfig `paths` change re-resolves importers whose own mtime never moves.
describe('Spider - handleResolverConfigChange', () => {
  let tmpDir: string;
  let spider: Spider;
  let app: string;
  let target: string;
  const writeTsConfig = (paths: Record<string, string[]>) =>
    fs.writeFile(path.join(tmpDir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths } }));

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-resolver-config-')));
    app = path.join(tmpDir, 'app.ts');
    target = path.join(tmpDir, 'lib', 'target.ts');
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(target, 'export const target = 1;\n');
    await fs.writeFile(app, "import { target } from '@lib/target';\n");
    await writeTsConfig({});
    spider = new SpiderBuilder().withRootDir(tmpDir).withReverseIndex(true).build();
    await spider.analyze(app);
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('adds the edge of an added alias and removes it once the alias is removed', async () => {
    expect(await spider.analyzeFromIndex(app)).toEqual([]);

    await writeTsConfig({ '@lib/*': ['lib/*'] });
    expect(await spider.handleResolverConfigChange(path.join(tmpDir, 'tsconfig.json'))).toBe(1);
    expect((await spider.analyzeFromIndex(app)).map((d) => d.path)).toEqual([np(target)]);
    expect((await spider.findReferencingFiles(target)).map((d) => d.path)).toEqual([np(app)]);
    // Index-only lookup, with Windows separators normalized: same importer, no fallback scan.
    expect(spider.getIndexedReferencingFiles(target.replaceAll('/', '\\')).map((d) => d.path)).toEqual([np(app)]);
    expect(spider.getIndexedReferencingFiles(app)).toEqual([]);

    await writeTsConfig({});
    await spider.handleResolverConfigChange(path.join(tmpDir, 'tsconfig.json'));
    expect(await spider.analyzeFromIndex(app)).toEqual([]);
    expect(await spider.findReferencingFiles(target)).toEqual([]);
  });

  it('only drops the caches without a reverse index', async () => {
    spider.disableReverseIndex();
    await writeTsConfig({ '@lib/*': ['lib/*'] });
    expect(await spider.handleResolverConfigChange(path.join(tmpDir, 'tsconfig.json'))).toBe(0);
    expect((await spider.analyze(app)).map((d) => d.path)).toEqual([np(target)]);
  });
});

// #1037: Go and Rust imports start with the name their manifest declares.
describe('Spider - handleResolverConfigChange for go.mod and Cargo.toml', () => {
  const CARGO = '[package]\nname = "app"\n';
  let tmpDir: string;
  let spider: Spider;
  const at = (relative: string) => path.join(tmpDir, relative);
  const change = (relative: string) => spider.handleResolverConfigChange(at(relative));
  const usesOf = async (relative: string) => (await spider.analyzeFromIndex(at(relative))).map((d) => d.path);

  const indexFiles = async (files: Record<string, string>) => {
    const past = new Date(Date.now() - 60_000);
    for (const [relative, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(at(relative)), { recursive: true });
      await fs.writeFile(at(relative), text);
      await fs.utimes(at(relative), past, past);
    }
    spider = new SpiderBuilder().withRootDir(tmpDir).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    await spider.buildFullIndex();
  };

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-manifest-')));
  });

  afterEach(async () => {
    await spider.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('re-indexes when the module name changes, not when the rest of go.mod does', async () => {
    await indexFiles({
      'go.mod': 'module example.com/app\n',
      'main.go': 'package main\nimport "example.com/app/z/util"\n',
      'a/util/m.go': 'package util\n',
      'z/util/m.go': 'package util\n',
    });
    expect(spider.isResolverConfig(at('go.mod'))).toBe(true);
    expect(spider.isResolverConfig(at('Cargo.toml'))).toBe(false);
    expect(await usesOf('main.go')).toEqual([np(at('z/util/m.go'))]);

    await fs.writeFile(at('go.mod'), 'module example.com/app\n\ngo 1.22\n');
    expect(await change('go.mod')).toBeNull();

    await fs.writeFile(at('go.mod'), 'module example.com/other\n');
    expect(await change('go.mod')).toBeGreaterThan(0);
    expect(await usesOf('main.go')).toEqual([np(at('a/util/m.go'))]);
    expect(await change('go.mod')).toBeNull();
  });

  it('removes a deleted Cargo.toml from the index and adds a new one', async () => {
    await indexFiles({ 'Cargo.toml': CARGO, 'src/lib.rs': 'pub mod b;\n', 'src/b.rs': 'pub fn f() {}\n', 'src/bin/x.rs': 'use app::b::f;\n' });
    const crateUses = [np(at('src/b.rs')), np(at('src/lib.rs'))];
    const indexed = () => Object.keys(JSON.parse(spider.getSerializedReverseIndex() ?? '').fileHashes);
    expect(await usesOf('src/bin/x.rs')).toEqual(crateUses);
    expect(indexed()).toContain(np(at('Cargo.toml')));

    await fs.rm(at('Cargo.toml'));
    expect(await change('Cargo.toml')).toBeGreaterThan(0);
    expect(await usesOf('src/bin/x.rs')).toEqual([]);
    expect(indexed()).not.toContain(np(at('Cargo.toml')));

    await fs.writeFile(at('Cargo.toml'), CARGO);
    expect(await change('Cargo.toml')).toBeGreaterThan(0);
    expect(await usesOf('src/bin/x.rs')).toEqual(crateUses);
    expect(indexed()).toContain(np(at('Cargo.toml')));
  });
});

// #430: once indexed, a config edit re-indexes only when what resolution reads from it changes.
describe('Spider - handleResolverConfigChange after a full index', () => {
  let tmpDir: string;
  let spider: Spider;
  let app: string;
  let target: string;
  const write = (relative: string, content: unknown) =>
    fs.writeFile(path.join(tmpDir, relative), JSON.stringify(content));
  const change = (relative: string) => spider.handleResolverConfigChange(path.join(tmpDir, relative));
  const setModifiedAt = async (offsetMs: number, ...relatives: string[]) => {
    const time = new Date(Date.now() + offsetMs);
    for (const relative of relatives) await fs.utimes(path.join(tmpDir, relative), time, time);
  };

  beforeEach(async () => {
    tmpDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-effective-config-')));
    app = path.join(tmpDir, 'app.ts');
    target = path.join(tmpDir, 'lib', 'target.ts');
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(target, 'export const target = 1;\n');
    await fs.writeFile(app, "import { target } from '@lib/target';\n");
    await write('tsconfig.base.json', { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib/*'] } } });
    await write('tsconfig.json', { extends: './tsconfig.base.json' });
    await write('package.json', { name: 'fx', version: '1.0.0' });
    await setModifiedAt(-60_000, 'tsconfig.base.json', 'tsconfig.json', 'package.json');
    spider = new SpiderBuilder().withRootDir(tmpDir).withReverseIndex(true).build();
    await spider.buildFullIndex();
    // Also waits for the snapshot: an edit while it is read re-indexes.
    expect(await change('tsconfig.json')).toBeNull();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('skips the re-index when the effective paths, baseUrl and imports are unchanged', async () => {
    await write('tsconfig.json', { extends: './tsconfig.base.json', compilerOptions: { strict: true } });
    await write('tsconfig.base.json', { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['lib/*'] }, target: 'ES2022' } });
    await write('package.json', { name: 'fx', version: '1.0.1', scripts: { test: 'vitest' } });

    expect(await change('tsconfig.json')).toBeNull();
    expect(await change('tsconfig.base.json')).toBeNull();
    expect(await change('package.json')).toBeNull();
    expect((await spider.analyzeFromIndex(app)).map((d) => d.path)).toEqual([np(target)]);
  });

  it('re-indexes when an inherited alias moves, then compares with the new configuration', async () => {
    await fs.mkdir(path.join(tmpDir, 'other'));
    await fs.writeFile(path.join(tmpDir, 'other', 'target.ts'), 'export const target = 2;\n');
    await write('tsconfig.base.json', { compilerOptions: { baseUrl: '.', paths: { '@lib/*': ['other/*'] } } });

    expect(await change('tsconfig.base.json')).toBeGreaterThan(0);
    expect((await spider.analyzeFromIndex(app)).map((d) => d.path)).toEqual([np(path.join(tmpDir, 'other', 'target.ts'))]);
    expect(await change('tsconfig.base.json')).toBeNull();
  });

  it('re-indexes when package.json imports change or a config is deleted', async () => {
    await write('package.json', { name: 'fx', imports: { '#lib/*': './lib/*' } });
    expect(await change('package.json')).toBeGreaterThan(0);

    await fs.rm(path.join(tmpDir, 'tsconfig.json'));
    expect(await change('tsconfig.json')).toBeGreaterThan(0);
    expect(await spider.analyzeFromIndex(app)).toEqual([]);
  });

  // #431: an `extends` target named outside tsconfig*.json is a resolver config for as long as it is extended.
  describe('extends targets named outside tsconfig*.json', () => {
    const aliasTo = (directory: string) => ({ compilerOptions: { baseUrl: '..', paths: { '@lib/*': [`${directory}/*`] } } });

    beforeEach(async () => {
      await fs.mkdir(path.join(tmpDir, 'config'));
      await write('config/base.json', aliasTo('lib'));
      await write('tsconfig.json', { extends: './config/base.json' });
      await setModifiedAt(-60_000, 'config/base.json', 'tsconfig.json');
    });

    it('recognises the fixed names anywhere, and no other JSON file', () => {
      expect(spider.isResolverConfig(path.join(tmpDir, 'pkg', 'tsconfig.app.json'))).toBe(true);
      expect(spider.isResolverConfig(path.join(tmpDir, 'pkg', 'package.json'))).toBe(true);
      expect(spider.isResolverConfig(path.join(tmpDir, 'data.json'))).toBe(false);
      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'base.json'))).toBe(false);
    });

    it('follows the extends of an edit that changes nothing resolution reads', async () => {
      expect(await change('tsconfig.json')).toBeNull();
      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'base.json'))).toBe(true);
    });

    it('re-indexes when the extends target is edited', async () => {
      await change('tsconfig.json');
      await fs.mkdir(path.join(tmpDir, 'other'));
      await fs.writeFile(path.join(tmpDir, 'other', 'target.ts'), 'export const target = 2;\n');
      await write('config/base.json', aliasTo('other'));

      expect(await change('config/base.json')).toBeGreaterThan(0);
      expect((await spider.analyzeFromIndex(app)).map((d) => d.path)).toEqual([np(path.join(tmpDir, 'other', 'target.ts'))]);
    });

    it('drops a target the tsconfig no longer extends and picks up its replacement', async () => {
      await write('config/ts-base.json', aliasTo('lib'));
      await write('tsconfig.json', { extends: './config/ts-base.json' });
      await change('tsconfig.json');

      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'ts-base.json'))).toBe(true);
      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'base.json'))).toBe(false);

      await write('tsconfig.json', {});
      await change('tsconfig.json');
      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'ts-base.json'))).toBe(false);
    });

    it('watches no extends target while a source file lies outside the workspace', async () => {
      await change('tsconfig.json');
      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'base.json'))).toBe(true);

      vi.spyOn(Reflect.get(spider, 'reverseIndexManager'), 'getIndexedFiles').mockReturnValue([path.join(tmpDir, '..', 'outside.ts')]);
      expect(await change('tsconfig.json')).toBeNull();

      expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'base.json'))).toBe(false);
      expect(spider.isResolverConfig(path.join(tmpDir, 'tsconfig.json'))).toBe(true);
    });

    it('does not watch a target outside the workspace root', async () => {
      const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-outside-config-')));
      try {
        await fs.writeFile(path.join(outside, 'base.json'), JSON.stringify(aliasTo('lib')));
        await write('tsconfig.json', { extends: [path.join(outside, 'base.json'), './config/base.json'] });
        await change('tsconfig.json');

        expect(spider.isResolverConfig(path.join(outside, 'base.json'))).toBe(false);
        expect(spider.isResolverConfig(path.join(tmpDir, 'config', 'base.json'))).toBe(true);
      } finally {
        await fs.rm(outside, { recursive: true, force: true });
      }
    });
  });

  it('re-indexes on the first edit of a config outside the snapshot, then compares it', async () => {
    await write('tsconfig.build.json', { compilerOptions: { outDir: 'dist' } });
    expect(await change('tsconfig.build.json')).toBeGreaterThan(0);

    await write('tsconfig.build.json', { compilerOptions: { outDir: 'build' } });
    expect(await change('tsconfig.build.json')).toBeNull();
  });

  // #478: concurrent full re-indexes reported an idle index when the first ended and dropped each other's snapshot entries.
  it('runs one re-index at a time and shares the next one between the configs changed meanwhile', async () => {
    await Promise.all(['a', 'b', 'c'].map(async (name) => {
      await fs.mkdir(path.join(tmpDir, name));
      await write(`${name}/package.json`, { name });
    }));
    const reindexStaleFiles = spider.reindexStaleFiles.bind(spider);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const reindex = vi.spyOn(spider, 'reindexStaleFiles').mockImplementation(async (files) => {
      await gate;
      return reindexStaleFiles(files);
    });

    const first = change('a/package.json');
    await vi.waitFor(() => expect(reindex).toHaveBeenCalledOnce());
    const second = change('b/package.json');
    expect(change('c/package.json')).toBe(second);
    release();
    expect(await first).toBeGreaterThan(0);
    expect(await second).toBeGreaterThan(0);
    expect(reindex).toHaveBeenCalledTimes(2);

    // Written within the mtime granularity, so only their own run's inputs put them in the snapshot.
    expect(await Promise.all(['a', 'b', 'c'].map((name) => change(`${name}/package.json`)))).toEqual([null, null, null]);
    expect(reindex).toHaveBeenCalledTimes(2);
  });

  it('runs the next re-index after a failed one', async () => {
    await write('package.json', { name: 'fx', imports: { '#lib/*': './lib/*' } });
    vi.spyOn(spider, 'reindexStaleFiles').mockRejectedValueOnce(new Error('boom'));
    await expect(change('package.json')).rejects.toThrow('boom');
    expect(await change('package.json')).toBeGreaterThan(0);
  });

  it('snapshots the configuration of a restored index', async () => {
    const restored = new SpiderBuilder().withRootDir(tmpDir).withReverseIndex(true).build();
    restored.enableReverseIndex(spider.getSerializedReverseIndex()!);
    const packageJson = path.join(tmpDir, 'package.json');
    expect(await restored.handleResolverConfigChange(packageJson)).toBeNull();

    await write('package.json', { name: 'fx', version: '2.0.0' });
    expect(await restored.handleResolverConfigChange(packageJson)).toBeNull();
    await write('package.json', { name: 'fx', imports: { '#lib/*': './lib/*' } });
    expect(await restored.handleResolverConfigChange(packageJson)).toBeGreaterThan(0);
  });

  it('snapshots the configuration after an index built in a worker', async () => {
    const indexing = (spider as unknown as { indexingService: { buildFullIndexInWorker: () => Promise<unknown> } }).indexingService;
    vi.spyOn(indexing, 'buildFullIndexInWorker').mockResolvedValue({ indexedFiles: 2, duration: 1, cancelled: false });
    await spider.buildFullIndexInWorker('unused-worker.js');
    await write('package.json', { name: 'fx', imports: { '#lib/*': './lib/*' } });

    expect(await change('package.json')).toBeGreaterThan(0);
    expect(await change('tsconfig.json')).toBeNull();
  });

  it('leaves out of the snapshot a config edited while indexing', async () => {
    const indexing = (spider as unknown as { indexingService: { buildFullIndex: () => Promise<unknown> } }).indexingService;
    const build = indexing.buildFullIndex.bind(indexing);
    vi.spyOn(indexing, 'buildFullIndex').mockImplementationOnce(async () => {
      await write('package.json', { name: 'fx', imports: { '#lib/*': './lib/*' } });
      return build();
    });
    await spider.buildFullIndex();

    expect(await change('package.json')).toBeGreaterThan(0);
    expect(await change('tsconfig.json')).toBeNull();
  });

  it('re-indexes every change when the snapshot cannot be taken', async () => {
    const reverseIndex = (spider as unknown as { reverseIndexManager: { getIndexedFiles: () => string[] } }).reverseIndexManager;
    vi.spyOn(reverseIndex, 'getIndexedFiles').mockReturnValueOnce([path.join(path.dirname(tmpDir), 'outside.ts')]);
    await spider.buildFullIndex();

    expect(await change('tsconfig.json')).toBeGreaterThan(0);
  });
});

describe('Spider - Reverse Index Management', () => {
  let spider: Spider;

  beforeEach(() => {
    spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .withReverseIndex(false) // Start without reverse index
      .build();
  });

  it('should enable reverse index', () => {
    expect(spider.hasReverseIndex()).toBe(false);
    
    const restored = spider.enableReverseIndex();
    
    expect(restored).toBe(false); // No serialized data provided
    expect(spider.hasReverseIndex()).toBe(false); // No entries yet
  });

  it('should enable reverse index with valid serialized data', async () => {
    // First, create a spider with reverse index and populate it
    const spiderWithIndex = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .withReverseIndex(true)
      .build();
    
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spiderWithIndex.analyze(mainFile);
    
    const serialized = spiderWithIndex.getSerializedReverseIndex();
    expect(serialized).not.toBeNull();
    
    // Now restore into a new spider
    const restored = spider.enableReverseIndex(serialized!);
    
    expect(restored).toBe(true);
    expect(spider.hasReverseIndex()).toBe(true);
  });

  it('should handle invalid serialized data gracefully', () => {
    const restored = spider.enableReverseIndex('invalid json {{{');
    
    expect(restored).toBe(false);
  });

  it('should disable reverse index', async () => {
    spider.enableReverseIndex();
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spider.analyze(mainFile);
    
    spider.disableReverseIndex();
    
    expect(spider.hasReverseIndex()).toBe(false);
  });

  it('should get serialized reverse index', async () => {
    spider.enableReverseIndex();
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spider.analyze(mainFile);
    
    const serialized = spider.getSerializedReverseIndex();
    
    expect(serialized).not.toBeNull();
    expect(typeof serialized).toBe('string');
    
    // Should be valid JSON
    const parsed = JSON.parse(serialized!);
    expect(parsed).toBeDefined();
  });

  it('should return null when getting serialized index without reverse index', () => {
    const serialized = spider.getSerializedReverseIndex();
    expect(serialized).toBeNull();
  });

  it('should validate reverse index', async () => {
    spider.enableReverseIndex();
    const mainFile = path.join(fixturesPath, 'src/main.ts');
    await spider.analyze(mainFile);
    
    const validation = await spider.validateReverseIndex();
    
    expect(validation).not.toBeNull();
    expect(validation?.isValid).toBe(true);
    expect(Array.isArray(validation?.staleFiles)).toBe(true);
    expect(Array.isArray(validation?.missingFiles)).toBe(true);
  });

  it('should return null when validating without reverse index', async () => {
    const validation = await spider.validateReverseIndex();
    expect(validation).toBeNull();
  });
});

describe('Spider - Index Status', () => {
  let spider: Spider;

  beforeEach(() => {
    spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withTsConfigPath(path.join(fixturesPath, 'tsconfig.json'))
      .build();
  });

  it('should get full index status', () => {
    const status = spider.getIndexStatus();
    
    expect(status.state).toBe('idle');
    expect(status.processed).toBe(0);
    expect(status.total).toBe(0);
    expect(status.cancelled).toBe(false);
  });

  it('should subscribe to index status changes', () => {
    const callbacks: Array<{ state: string }> = [];
    
    const unsubscribe = spider.subscribeToIndexStatus((snapshot) => {
      callbacks.push({ state: snapshot.state });
    });
    
    // Should be called immediately with current state
    expect(callbacks.length).toBe(1);
    expect(callbacks[0].state).toBe('idle');
    
    unsubscribe();
  });

  it('should cancel indexing', () => {
    // Just verify it doesn't throw
    expect(() => spider.cancelIndexing()).not.toThrow();
  });
});

describe('Spider.isReverseIndexEnabled (issue #106)', () => {
  const fixturesPath = path.join(__dirname, '../fixtures/sample-project');

  it('should return false when built without reverse index', () => {
    const spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withReverseIndex(false)
      .build();

    expect(spider.isReverseIndexEnabled()).toBe(false);
    expect(spider.hasReverseIndex()).toBe(false);
  });

  it('should return true when built with reverse index, before any indexing', () => {
    const spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withReverseIndex(true)
      .build();

    // isReverseIndexEnabled = configured (true), hasReverseIndex = has data (false until indexed)
    expect(spider.isReverseIndexEnabled()).toBe(true);
    expect(spider.hasReverseIndex()).toBe(false);
  });

  it('should return true after enableReverseIndex(), before indexing', () => {
    const spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withReverseIndex(false)
      .build();

    spider.enableReverseIndex();

    expect(spider.isReverseIndexEnabled()).toBe(true);
    expect(spider.hasReverseIndex()).toBe(false); // still no data
  });

  it('should return false after disableReverseIndex()', () => {
    const spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withReverseIndex(true)
      .build();

    spider.disableReverseIndex();

    expect(spider.isReverseIndexEnabled()).toBe(false);
    expect(spider.hasReverseIndex()).toBe(false);
  });

  it('should return true after updateConfig({ enableReverseIndex: true })', () => {
    const spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withReverseIndex(false)
      .build();

    spider.updateConfig({ enableReverseIndex: true });

    expect(spider.isReverseIndexEnabled()).toBe(true);
    expect(spider.hasReverseIndex()).toBe(false); // enabled but not yet populated
  });

  it('should remain enabled after clearCache()', async () => {
    // Verifies clearCache() clears data but does not disable the reverse index
    const spider = new SpiderBuilder()
      .withRootDir(fixturesPath)
      .withReverseIndex(true)
      .build();

    await spider.buildFullIndex();
    expect(spider.hasReverseIndex()).toBe(true); // data populated

    spider.clearCache();
    // isReverseIndexEnabled must still be true — clear != disable
    expect(spider.isReverseIndexEnabled()).toBe(true);
    // hasReverseIndex reflects data was cleared
    expect(spider.hasReverseIndex()).toBe(false);
  });
});

describe('Spider - strict skip errors (#960)', () => {
  const SIX_MB = 6 * 1024 * 1024;
  let dir: string;
  let spider: Spider;

  beforeEach(() => {
    dir = fsSync.mkdtempSync(path.join(os.tmpdir(), 'gil-960-'));
    spider = new SpiderBuilder().withRootDir(dir).build();
  });
  afterEach(() => fsSync.rmSync(dir, { recursive: true, force: true }));

  /** A sparse file: over the 5 MiB read limit without writing 6 MB. */
  const sparse = (name: string): string => {
    const file = path.join(dir, name);
    fsSync.writeFileSync(file, '');
    fsSync.truncateSync(file, SIX_MB);
    return file;
  };

  describe('analyze', () => {
    it('strict propagates on a too-large source file, default returns []', async () => {
      const big = sparse('big.ts');
      await expect(spider.analyze(big, { strict: true })).rejects.toBeInstanceOf(SpiderError);
      await expect(spider.analyze(big)).resolves.toEqual([]);
    });
  });

  describe('crawlFrom', () => {
    it('a too-large start file is skipped with its numbers; deeper it lands in notes', async () => {
      const big = sparse('big.ts');
      const error: Error = await spider.crawlFrom(big, new Set(), 3).catch((caught: Error) => caught);
      expect(error.message).toBe('Skipped: big.ts is too large to analyse (6.0MB, limit 5.0MB). Its dependencies are not shown.');
      expect(error.message).not.toContain(dir);
      const a = path.join(dir, 'a.ts');
      fsSync.writeFileSync(a, "import { b } from './big';\nexport const a = b;\n");
      const result = await spider.crawlFrom(a, new Set(), 3);
      expect(result.nodes).toContain(np(big));
      expect(result.notes).toEqual(['1 file skipped: big.ts (too large). The other files are still indexed.']);
    });
  });
});
