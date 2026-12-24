import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SpiderDependencyAnalyzer } from '../../src/analyzer/spider/SpiderDependencyAnalyzer';
import { SpiderError, SpiderErrorCode } from '../../src/analyzer/types';
import { Cache } from '../../src/analyzer/Cache';
import { normalizePath } from '../../src/shared/path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

function makeAnalyzer(
  parseImports: () => Promise<unknown>,
  isWithinWorkspace: (candidate: string) => boolean = () => true,
  rememberSkipped: (filePath: string) => void = vi.fn(),
) {
  const languageService = {
    getAnalyzer: vi.fn(() => ({
      parseImports,
      resolvePath: vi.fn().mockResolvedValue(null),
    })),
  } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[0];

  const resolver = {
    isWithinWorkspace,
  } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[1];

  const cache = new Cache<Parameters<typeof SpiderDependencyAnalyzer.prototype.analyze>[0][]>({ maxSize: 100 });

  const reverseIndexManager = {
    isEnabled: vi.fn().mockReturnValue(false),
    addDependencies: vi.fn(),
    rememberSkipped,
  } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[3];

  return new SpiderDependencyAnalyzer(languageService, resolver, cache as never, reverseIndexManager);
}

describe('SpiderDependencyAnalyzer', () => {
  describe('analyze - skippable errors', () => {
    it('returns empty array when file is too large (no crash)', async () => {
      const analyzer = makeAnalyzer(() =>
        Promise.reject(new SpiderError('File too large', SpiderErrorCode.FILE_TOO_LARGE))
      );
      const result = await analyzer.analyze('/large.graphql');
      expect(result).toEqual([]);
    });

    it('returns empty array on read timeout (no crash)', async () => {
      const analyzer = makeAnalyzer(() =>
        Promise.reject(new SpiderError('Timed out', SpiderErrorCode.TIMEOUT))
      );
      const result = await analyzer.analyze('/slow.graphql');
      expect(result).toEqual([]);
    });

    it('tells the reverse index about a skipped file, not about a parse error', async () => {
      const rememberSkipped = vi.fn();
      const failing = (code: SpiderErrorCode) => makeAnalyzer(() => Promise.reject(new SpiderError('failed', code)), undefined, rememberSkipped);
      await failing(SpiderErrorCode.FILE_TOO_LARGE).analyze('/large.ts');
      await failing(SpiderErrorCode.TIMEOUT).analyze('/slow.ts');
      await failing(SpiderErrorCode.PARSE_ERROR).analyze('/bad.ts').catch(() => undefined);
      expect(rememberSkipped.mock.calls).toEqual([['/large.ts'], ['/slow.ts']]);
    });

    describe('strict (#960)', () => {
      it('FILE_TOO_LARGE and TIMEOUT rethrow with their fields', async () => {
        const large = new SpiderError('File too large', SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: 10, limitBytes: 5 });
        const caughtLarge = await makeAnalyzer(() => Promise.reject(large)).analyze('/large.cs', { strict: true }).catch((caught: unknown) => caught);
        expect(caughtLarge).toBe(large);
        const slow = new SpiderError('Timed out', SpiderErrorCode.TIMEOUT, { timeoutMs: 30_000 });
        await expect(makeAnalyzer(() => Promise.reject(slow)).analyze('/slow.cs', { strict: true, projectLinks: true })).rejects.toMatchObject({ code: SpiderErrorCode.TIMEOUT, timeoutMs: 30_000 });
      });

      it('errno EFBIG and ETIMEDOUT still count as skips (A15f)', async () => {
        const efbig = Object.assign(new Error('EFBIG: file too big'), { code: 'EFBIG' });
        const caught = await makeAnalyzer(() => Promise.reject(efbig)).analyze('/big.cs', { strict: true }).catch((error: unknown) => error);
        expect(caught).toBeInstanceOf(SpiderError);
        expect(caught).toMatchObject({ code: SpiderErrorCode.FILE_TOO_LARGE, cause: efbig });
        const etimedout = Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
        await expect(makeAnalyzer(() => Promise.reject(etimedout)).analyze('/t.cs', { strict: true })).rejects.toMatchObject({ code: SpiderErrorCode.TIMEOUT });
      });

      it('a code read from a plain message is no skip: lenient [] as before (A13)', async () => {
        const sniffed = makeAnalyzer(() => Promise.reject(new Error('read timeout in /ws/a.cs')));
        await expect(sniffed.analyze('/ws/a.cs', { strict: true })).resolves.toEqual([]);
        const tooLarge = makeAnalyzer(() => Promise.reject(new Error('buffer too large')));
        await expect(tooLarge.analyze('/ws/b.cs', { strict: true })).resolves.toEqual([]);
      });

      it('default still returns []; a later strict call is not served a cached empty success', async () => {
        const analyzer = makeAnalyzer(() => Promise.reject(new SpiderError('File too large', SpiderErrorCode.FILE_TOO_LARGE)));
        await expect(analyzer.analyze('/large.cs')).resolves.toEqual([]);
        await expect(analyzer.analyze('/large.cs', { strict: false })).resolves.toEqual([]);
        await expect(analyzer.analyze('/large.cs', { strict: true })).rejects.toMatchObject({ code: SpiderErrorCode.FILE_TOO_LARGE });
      });

      it('other errors rethrow the same with or without strict', async () => {
        const analyzer = makeAnalyzer(() => Promise.reject(new SpiderError('Parse failed', SpiderErrorCode.PARSE_ERROR)));
        await expect(analyzer.analyze('/bad.ts', { strict: true })).rejects.toMatchObject({ code: SpiderErrorCode.PARSE_ERROR });
      });
    });

    it('rethrows other errors (e.g. PARSE_ERROR)', async () => {
      const analyzer = makeAnalyzer(() =>
        Promise.reject(new SpiderError('Parse failed', SpiderErrorCode.PARSE_ERROR))
      );
      await expect(analyzer.analyze('/bad.ts')).rejects.toMatchObject({
        code: SpiderErrorCode.PARSE_ERROR,
      });
    });

    it('skips a resolved dependency outside the workspace', async () => {
      const resolvedPath = '/outside/secret.ts';
      const languageService = {
        getAnalyzer: vi.fn(() => ({
          parseImports: vi.fn().mockResolvedValue([
            { path: '/workspace/app.ts', type: 'import', line: 1, module: '../secret' },
          ]),
          resolvePath: vi.fn().mockResolvedValue(resolvedPath),
        })),
      } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[0];
      const resolver = {
        isWithinWorkspace: vi.fn().mockReturnValue(false),
      } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[1];
      const dependencyAnalyzer = new SpiderDependencyAnalyzer(
        languageService,
        resolver,
        new Cache({ maxSize: 100 }),
        { isEnabled: () => false } as never,
      );

      await expect(dependencyAnalyzer.analyze('/workspace/app.ts')).resolves.toEqual([]);
      expect(resolver.isWithinWorkspace).toHaveBeenCalledWith(resolvedPath);
    });
  });
});

describe('SpiderDependencyAnalyzer - reverse index file hashes', () => {
  /**
   * Regression: the analyzer used to bail out before recording a file hash when a
   * file had no dependencies. fileHashes is the "already analyzed" set, so those
   * files stayed indistinguishable from never-indexed ones — a restored index
   * looked massively incomplete and was rebuilt from scratch every time.
   */
  it('records a file hash for a file with no dependencies', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-nodeps-'));
    try {
      const filePath = path.join(tmpDir, 'leaf.ts');
      fs.writeFileSync(filePath, 'export const leaf = 1;\n');

      const addDependencies = vi.fn();
      const analyzer = makeAnalyzer(() => Promise.resolve([]));
      Object.assign(
        (analyzer as unknown as { reverseIndexManager: Record<string, unknown> }).reverseIndexManager,
        { isEnabled: () => true, addDependencies },
      );

      await analyzer.analyze(filePath);

      expect(addDependencies).toHaveBeenCalledWith(
        normalizePath(filePath),
        [],
        expect.objectContaining({ mtime: expect.any(Number), size: expect.any(Number) }),
        [],
        [],
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('SpiderDependencyAnalyzer - module resolution and cache invalidation', () => {
  function makeAnalyzerWithResolver(resolve: (from: string, spec: string) => Promise<string | null>) {
    const languageService = {
      getAnalyzer: vi.fn(() => ({ parseImports: () => Promise.resolve([]), resolvePath: vi.fn() })),
    } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[0];
    const resolver = { isWithinWorkspace: () => true, resolve } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[1];
    const cache = new Cache<never[]>({ maxSize: 10 });
    const reverseIndexManager = {
      isEnabled: () => false,
      addDependencies: vi.fn(),
    } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[3];
    return {
      analyzer: new SpiderDependencyAnalyzer(languageService, resolver, cache as never, reverseIndexManager),
      cache,
    };
  }

  it('resolveModuleSpecifier returns the resolved path', async () => {
    const { analyzer } = makeAnalyzerWithResolver(() => Promise.resolve('/abs/target.ts'));

    await expect(analyzer.resolveModuleSpecifier('/abs/src.ts', './target')).resolves.toBe('/abs/target.ts');
  });

  it('resolveModuleSpecifier returns null when the resolver throws', async () => {
    const { analyzer } = makeAnalyzerWithResolver(() => Promise.reject(new Error('nope')));

    await expect(analyzer.resolveModuleSpecifier('/abs/src.ts', 'missing-pkg')).resolves.toBeNull();
  });

  it('invalidateDependencyCache drops the entry under its normalized key', () => {
    const { analyzer, cache } = makeAnalyzerWithResolver(() => Promise.resolve(null));
    const filePath = '/abs/src/a.ts';
    cache.set(normalizePath(filePath), [] as never[]);

    analyzer.invalidateDependencyCache(filePath);

    expect(cache.get(normalizePath(filePath))).toBeUndefined();
  });

  // Regression test for #264: a boundary drop reaches the reverse index, and a cached re-add keeps it.
  it('passes out-of-root imports to the reverse index, and none on a cached re-add', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-outofroot-'));
    try {
      const filePath = path.join(tmpDir, 'a.ts');
      fs.writeFileSync(filePath, 'import { x } from "@core/x";\n');

      const addDependencies = vi.fn();
      const languageService = {
        getAnalyzer: vi.fn(() => ({
          parseImports: vi.fn().mockResolvedValue([{ path: '', type: 'import', line: 1, module: '@core/x' }]),
          resolvePath: vi.fn().mockResolvedValue(null),
          resolveImport: vi.fn().mockResolvedValue({ path: null, outsideRoot: true }),
        })),
      } as unknown as ConstructorParameters<typeof SpiderDependencyAnalyzer>[0];
      const analyzer = new SpiderDependencyAnalyzer(
        languageService,
        { isWithinWorkspace: () => true } as never,
        new Cache({ maxSize: 100 }),
        { isEnabled: () => true, addDependencies } as never,
      );

      await expect(analyzer.analyze(filePath)).resolves.toEqual([]);
      await analyzer.analyze(filePath);

      expect(addDependencies).toHaveBeenNthCalledWith(1, normalizePath(filePath), [], expect.anything(), ['@core/x'], []);
      expect(addDependencies).toHaveBeenNthCalledWith(2, normalizePath(filePath), [], expect.anything(), undefined, undefined);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
