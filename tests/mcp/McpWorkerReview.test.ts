import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  port: { on: vi.fn(), postMessage: vi.fn() },
  invokeTool: vi.fn(async () => undefined),
  review: vi.fn(async (): Promise<void> => undefined),
  stopFileWatcher: vi.fn(async () => undefined),
}));

vi.mock('node:worker_threads', async (original) => ({ ...(await original<typeof import('node:worker_threads')>()), parentPort: mocks.port }));
vi.mock('@/mcp/worker/invokeTool', () => ({ invokeTool: mocks.invokeTool }));
vi.mock('@/mcp/worker/fileWatcher', () => ({ reviewMovedFiles: mocks.review, setupFileWatcher: vi.fn(), stopFileWatcher: mocks.stopFileWatcher }));

import { IndexCache } from '@/analyzer/cache/IndexCache';
import type { Spider } from '@/analyzer/Spider';
import '@/mcp/McpWorker';
import { AstWorkerHost } from '@/analyzer/ast/AstWorkerHost';
import { workerState } from '@/mcp/shared/state';

const worker = new EventEmitter();
for (const [event, listener] of mocks.port.on.mock.calls) worker.on(event as string, listener as () => void);
const invoke = (requestId: string) => worker.emit('message', { type: 'invoke', requestId, tool: 'get_index_status', params: {} });

describe('MCP worker and the files that move', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    workerState.config = { rootDir: '/w', excludeNodeModules: true, maxDepth: 50 };
    workerState.warmupInfo = { completed: true };
  });

  afterEach(() => workerState.reset());

  it('answers a query once the moved files are reviewed', async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    mocks.review.mockReturnValueOnce(promise);
    invoke('1');
    await new Promise(setImmediate);
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(mocks.invokeTool).not.toHaveBeenCalled();

    resolve();
    await vi.waitFor(() => expect(mocks.invokeTool).toHaveBeenCalledOnce());
  });

  it('stops waiting for the review when the query is cancelled', async () => {
    mocks.review.mockReturnValueOnce(new Promise<void>(() => undefined));
    invoke('2');
    worker.emit('message', { type: 'cancel', requestId: '2' });

    await vi.waitFor(() => expect(mocks.invokeTool).toHaveBeenCalledOnce());
    expect((mocks.invokeTool.mock.calls[0] as unknown[])[4]).toMatchObject({ aborted: true });
  });

  it('does not review before the index is ready', async () => {
    workerState.warmupInfo = { completed: false };
    invoke('3');

    await vi.waitFor(() => expect(mocks.invokeTool).toHaveBeenCalledOnce());
    expect(mocks.review).not.toHaveBeenCalled();
  });

  it.each([[true, 1], [false, 0]])('saves the index at shutdown when it follows every event: %s', async (settled, saves) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const save = vi.fn();
    workerState.indexCache = { tryLock: () => () => undefined, save } as unknown as IndexCache;
    workerState.spider = {
      isIndexSettled: async () => settled,
      cancelIndexing: vi.fn(),
      getSerializedReverseIndex: () => '{}',
      getSerializedDeclarations: () => null,
      dispose: async () => undefined,
    } as unknown as Spider;
    worker.emit('message', { type: 'shutdown' });

    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(save).toHaveBeenCalledTimes(saves);
    exit.mockRestore();
  });

  describe('at start', () => {
    let root: string;
    const start = (startHost: () => Promise<void> = async () => undefined) => {
      vi.spyOn(AstWorkerHost.prototype, 'start').mockImplementationOnce(startHost);
      worker.emit('message', { type: 'init', config: { rootDir: root, excludeNodeModules: true, maxDepth: 50, extensionPath: process.cwd(), shareIndexCache: true } });
    };

    beforeEach(() => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-worker-')));
      fs.writeFileSync(path.join(root, 'a.ts'), 'export const a = 1;\n');
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await workerState.spider?.dispose();
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('is ready to review once the index is built', async () => {
      workerState.warmupInfo = { completed: false };
      start();

      await vi.waitFor(() => expect(mocks.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready', indexedFiles: 1 })), { timeout: 30_000 });
      expect(workerState.warmupInfo.completed).toBe(true);
      expect(await workerState.spider?.isIndexSettled()).toBe(true);
    }, 60_000);

    it('reviews nothing when the index could not be built', async () => {
      vi.spyOn(IndexCache, 'open').mockRejectedValue(new Error('disk gone'));
      start();
      await vi.waitFor(() => expect(mocks.port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ready', indexedFiles: 0 })), { timeout: 30_000 });
      invoke('4');

      await vi.waitFor(() => expect(mocks.invokeTool).toHaveBeenCalledOnce());
      expect(mocks.review).not.toHaveBeenCalled();
    }, 60_000);

    it('tells the host when it cannot start', async () => {
      start(() => Promise.reject(new Error('no worker')));

      await vi.waitFor(() => expect(mocks.port.postMessage).toHaveBeenCalledWith({ type: 'init-error', error: 'no worker' }));
    });
  });
});
