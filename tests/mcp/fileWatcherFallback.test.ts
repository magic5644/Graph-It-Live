import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  watchers: [] as Array<{
    usePolling: boolean;
    emit: (event: string, error?: unknown) => void;
    close: () => Promise<unknown>;
  }>,
  watch: vi.fn<(...args: unknown[]) => unknown>(),
  /** Off: a test emits `ready` itself. */
  isReadyAtOnce: true,
}));

vi.mock('chokidar', () => ({ watch: mocks.watch }));

import type { Spider } from '@/analyzer/Spider';
import { workerState } from '@/mcp/shared/state';
import { reviewMovedFiles, setupFileWatcher, stopFileWatcher } from '@/mcp/worker/fileWatcher';
import { normalizePath } from '@/shared/path';

describe('MCP file watcher polling fallback', () => {
  beforeEach(() => {
    vi.stubEnv('CI', 'false');
    mocks.watchers.length = 0;
    mocks.isReadyAtOnce = true;
    mocks.watch.mockReset();
    mocks.watch.mockImplementation((_root, options) => {
      const emitter = new EventEmitter();
      const close = vi.fn(async () => { emitter.removeAllListeners(); });
      const usePolling = (options as { usePolling?: boolean }).usePolling === true;
      mocks.watchers.push({
        usePolling,
        emit: (event, error) => emitter.emit(event, error),
        close,
      });
      if (mocks.isReadyAtOnce) queueMicrotask(() => emitter.emit('ready'));
      return Object.assign(emitter, { close });
    });
    workerState.reset();
    workerState.config = {
      rootDir: process.cwd(),
      excludeNodeModules: true,
      maxDepth: 50,
    };
  });

  afterEach(async () => {
    await stopFileWatcher();
    workerState.reset();
    vi.unstubAllEnvs();
  });

  it('uses polling on macOS and Windows', () => {
    setupFileWatcher(vi.fn());

    expect(mocks.watchers[0].usePolling).toBe(
      process.platform === 'win32' || process.platform === 'darwin',
    );
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('switches to polling after native watcher EMFILE', async () => {
    const postMessage = vi.fn();
    setupFileWatcher(postMessage);
    const nativeWatcher = mocks.watchers[0];
    expect(nativeWatcher.usePolling).toBe(false);

    nativeWatcher.emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));
    await vi.waitFor(() => expect(mocks.watchers).toHaveLength(2));

    expect(nativeWatcher.close).toHaveBeenCalledOnce();
    expect(mocks.watchers[1].usePolling).toBe(true);
    expect(workerState.fileWatcher).not.toBeNull();
  });

  it.skipIf(process.platform === 'win32' || process.platform === 'darwin')('does not restart for unrelated watcher errors', () => {
    setupFileWatcher(vi.fn());
    mocks.watchers[0].emit('error', Object.assign(new Error('permission denied'), { code: 'EACCES' }));

    expect(mocks.watchers).toHaveLength(1);
    expect(mocks.watchers[0].usePolling).toBe(false);
  });

  describe('with an index', () => {
    let root: string;
    let moved: Set<string>;
    const nothing = { reread: [] as string[], removed: [] as string[] };
    const spider = {
      isResolverConfig: vi.fn(() => false),
      getExternalTemplateOwners: vi.fn(() => []),
      noteMovedFile: vi.fn((file: string) => { moved.add(file); }),
      get hasMovedFiles() { return moved.size > 0; },
      reviewMovedFiles: vi.fn(async () => { moved.clear(); return nothing; }),
      reanalyzeFile: vi.fn(async () => null),
      reanalyzeDependentsOf: vi.fn(async () => undefined),
      invalidateFile: vi.fn(),
      handleFileDeleted: vi.fn(),
    };
    const at = (file: string) => path.join(root, file);
    const ignoredBy = (index: number) => (mocks.watch.mock.calls[index][1] as { ignored: (file: string, stats?: fs.Stats) => boolean }).ignored;

    beforeEach(async () => {
      // `native` as in the watcher: only it expands the short temp names of Windows (`RUNNER~1`).
      root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-burst-')));
      fs.mkdirSync(at('lib'));
      fs.writeFileSync(at('.gitignore'), 'lib/\nGen.cs\n');
      moved = new Set();
      vi.clearAllMocks();
      workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50 };
      workerState.spider = spider as unknown as Spider;
      setupFileWatcher(vi.fn());
      await Promise.resolve();
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
      workerState.spider = null;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('reviews a burst of files once, after its last event', async () => {
      for (let i = 0; i < 200; i++) mocks.watchers[0].emit('add', at(`f${i}.ts`));
      await vi.advanceTimersByTimeAsync(299);
      expect(spider.reviewMovedFiles).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(spider.noteMovedFile).toHaveBeenCalledTimes(200);
      expect(spider.reviewMovedFiles).toHaveBeenCalledOnce();
    });

    it('does not review a file whose content only changed', async () => {
      mocks.watchers[0].emit('change', at('a.ts'));
      await vi.advanceTimersByTimeAsync(300);

      expect(spider.reanalyzeFile).toHaveBeenCalledOnce();
      expect(spider.reviewMovedFiles).not.toHaveBeenCalled();
    });

    it('reads the ignore rules again once for a burst, with a new watcher', async () => {
      const folder = fs.statSync(at('lib'));
      expect(ignoredBy(0)(at('lib'), folder)).toBe(true);
      fs.writeFileSync(at('.gitignore'), 'other/\n');
      mocks.watchers[0].emit('change', at('.gitignore'));
      mocks.watchers[0].emit('add', at('.graphitignore'));
      mocks.watchers[0].emit('change', at('.gitignore'));
      await vi.advanceTimersByTimeAsync(600);

      expect(mocks.watchers).toHaveLength(2);
      expect(mocks.watchers[0].close).toHaveBeenCalledOnce();
      expect(ignoredBy(1)(at('lib'), folder)).toBe(false);
      expect([...new Set(spider.noteMovedFile.mock.calls.flat())]).toEqual([at('.gitignore')]);
      expect(spider.reviewMovedFiles).toHaveBeenCalledOnce();
      expect(spider.reanalyzeFile).not.toHaveBeenCalled();
    });

    describe('while the watcher of the new rules starts', () => {
      const editRules = async (): Promise<void> => {
        mocks.watchers[0].emit('change', at('.gitignore'));
        await vi.advanceTimersByTimeAsync(300);
      };

      beforeEach(async () => {
        mocks.isReadyAtOnce = false;
        await editRules();
        expect(mocks.watchers).toHaveLength(2);
      });

      it('follows the events of the watcher in place', async () => {
        mocks.watchers[0].emit('change', at('a.ts'));
        mocks.watchers[1].emit('add', at('first-scan.ts'));
        await vi.advanceTimersByTimeAsync(300);

        expect(spider.reanalyzeFile.mock.calls).toEqual([[normalizePath(at('a.ts'))]]);
        expect(mocks.watchers[0].close).not.toHaveBeenCalled();
      });

      it('follows a write that ends as the new watcher gets ready, once', async () => {
        mocks.watchers[1].emit('ready');
        await vi.advanceTimersByTimeAsync(150);
        mocks.watchers[0].emit('change', at('a.ts'));
        mocks.watchers[1].emit('change', at('a.ts'));
        await vi.advanceTimersByTimeAsync(300);

        expect(spider.reanalyzeFile).toHaveBeenCalledOnce();
        expect(spider.reviewMovedFiles).toHaveBeenCalledOnce();
        expect(mocks.watchers[0].close).toHaveBeenCalledOnce();
        expect(mocks.watchers[1].close).not.toHaveBeenCalled();
      });

      it('starts again when the rules change once more', async () => {
        await editRules();
        expect(mocks.watchers).toHaveLength(3);
        expect(mocks.watchers[1].close).toHaveBeenCalledOnce();
        expect(mocks.watchers[0].close).not.toHaveBeenCalled();

        mocks.watchers[2].emit('ready');
        await vi.advanceTimersByTimeAsync(300);
        expect(mocks.watchers[0].close).toHaveBeenCalledOnce();
        expect(mocks.watchers[2].close).not.toHaveBeenCalled();
      });

      it('keeps the watcher in place when the rules change as the new one takes over', async () => {
        mocks.watchers[0].emit('change', at('.gitignore'));
        await vi.advanceTimersByTimeAsync(150);
        mocks.watchers[1].emit('ready');
        await vi.advanceTimersByTimeAsync(300);
        expect(mocks.watchers).toHaveLength(3);
        expect(mocks.watchers[1].close).not.toHaveBeenCalled();

        mocks.watchers[2].emit('ready');
        await vi.advanceTimersByTimeAsync(300);
        expect(mocks.watchers[1].close).toHaveBeenCalledOnce();
        expect(mocks.watchers[2].close).not.toHaveBeenCalled();
        expect(spider.reviewMovedFiles).toHaveBeenCalledOnce();
      });

      it('starts no watcher when the server stops before the new rules are read', async () => {
        let closed = (): void => undefined;
        vi.mocked(mocks.watchers[1].close).mockReturnValue(new Promise<void>((resolve) => { closed = resolve; }));
        mocks.watchers[0].emit('change', at('.gitignore'));
        const stopped = stopFileWatcher();
        await vi.advanceTimersByTimeAsync(300);
        closed();
        await stopped;

        expect(mocks.watchers).toHaveLength(2);
      });

      it.each([
        ['the server stops', stopFileWatcher],
        ['the state is reset', async () => workerState.reset()],
      ])('closes both when %s', async (_when, stop) => {
        await stop();

        for (const watcher of mocks.watchers) expect(watcher.close).toHaveBeenCalledOnce();
        expect(workerState.outgoingFileWatcher).toBeNull();
      });
    });

    it.skipIf(process.platform === 'win32').each([0, 1])('polls once when watcher %i runs out of file handles during a change of the rules', async (failing) => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      await stopFileWatcher();
      mocks.watchers.length = 0;
      try {
        Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
        setupFileWatcher(vi.fn());
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
      await vi.advanceTimersByTimeAsync(0);
      mocks.isReadyAtOnce = false;
      mocks.watchers[0].emit('change', at('.gitignore'));
      await vi.advanceTimersByTimeAsync(300);
      spider.reviewMovedFiles.mockClear();
      mocks.watchers[failing].emit('error', Object.assign(new Error('too many open files'), { code: 'EMFILE' }));

      expect(mocks.watchers.map(({ usePolling }) => usePolling)).toEqual([false, false, true]);
      for (const index of [0, 1]) expect(mocks.watchers[index].close).toHaveBeenCalledOnce();
      mocks.watchers[2].emit('ready');
      await vi.advanceTimersByTimeAsync(300);
      expect(spider.reviewMovedFiles).toHaveBeenCalledOnce();
    });

    it('starts no new watcher when the server stops during a burst', async () => {
      mocks.watchers[0].emit('change', at('.gitignore'));
      await stopFileWatcher();
      await vi.advanceTimersByTimeAsync(1_000);

      expect(mocks.watchers).toHaveLength(1);
    });

    it.each(['go.mod', 'Cargo.toml', 'Gen.cs', '.gitignore'])('watches %s', (name) => {
      fs.writeFileSync(at(name), '');
      expect(ignoredBy(0)(at(name), fs.statSync(at(name)))).toBe(false);
    });

    it('does not read a go.mod no import uses', async () => {
      mocks.watchers[0].emit('change', at('go.mod'));
      await vi.advanceTimersByTimeAsync(300);

      expect(spider.reanalyzeFile).not.toHaveBeenCalled();
      expect(spider.reanalyzeDependentsOf).not.toHaveBeenCalled();
    });

    it.each(['change', 'add'])('never reads an ignored file into the indexes on %s', async (event) => {
      const markStale = vi.spyOn(workerState, 'markCallGraphStale');
      mocks.watchers[0].emit(event, at('Gen.cs'));
      await vi.advanceTimersByTimeAsync(300);

      expect(spider.reanalyzeFile).not.toHaveBeenCalled();
      expect(spider.invalidateFile).toHaveBeenCalledOnce();
      expect(markStale).not.toHaveBeenCalled();
      markStale.mockRestore();
    });

    it('refreshes the other indexes for the files a review read or removed', async () => {
      const markStale = vi.spyOn(workerState, 'markCallGraphStale');
      const files = ['use.ts', 'All.sln', 'gone.ts'].map((name) => normalizePath(at(name)));
      const callGraph = { invalidateFile: vi.fn() };
      const symbols = { removeDependenciesFromSource: vi.fn() };
      workerState.callGraphIndexer = callGraph as never;
      workerState.symbolReverseIndex = symbols as never;
      spider.reviewMovedFiles.mockResolvedValueOnce({ reread: files.slice(0, 2), removed: files.slice(2) });

      await reviewMovedFiles();

      expect(markStale).toHaveBeenCalledWith([files[0]]);
      expect(callGraph.invalidateFile.mock.calls).toEqual([[files[2]]]);
      expect(symbols.removeDependenciesFromSource.mock.calls.flat()).toEqual(files);
      workerState.callGraphIndexer = null;
      workerState.symbolReverseIndex = null;
      markStale.mockRestore();
    });

    it('logs a failed review and reviews again on the next call', async () => {
      const error = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      spider.reviewMovedFiles.mockRejectedValueOnce(new Error('disk gone'));

      await expect(reviewMovedFiles()).resolves.toBeUndefined();
      expect(error.mock.calls.flat().join(' ')).toContain('disk gone');
      await reviewMovedFiles();
      expect(spider.reviewMovedFiles).toHaveBeenCalledTimes(2);
      error.mockRestore();
    });
  });
});
