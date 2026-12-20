import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

type FakeWorker = EventEmitter & { posted: Array<{ type: string }>; terminate: () => Promise<number> };
const created = vi.hoisted(() => [] as Array<{ path: string; options: { execArgv?: string[]; workerData?: unknown }; worker: unknown }>);
/** What a started fake worker does on `start`: by default it completes at once. */
const behaviour = vi.hoisted(() => ({ onStart: undefined as undefined | ((worker: FakeWorker) => void) }));

vi.mock('node:worker_threads', () => ({
  Worker: vi.fn().mockImplementation(function (workerPath: string, options: { execArgv?: string[] }) {
    const worker = Object.assign(new EventEmitter(), {
      posted: [] as Array<{ type: string }>,
      postMessage(msg: { type: string }) {
        worker.posted.push(msg);
        if (msg.type !== 'start') return;
        const onStart = behaviour.onStart ?? ((w: FakeWorker) => w.emit('message', { type: 'complete', data: { processed: 0, duration: 0, indexData: [] } }));
        queueMicrotask(() => onStart(worker));
      },
      terminate: () => Promise.resolve(1),
    }) as FakeWorker;
    created.push({ path: workerPath, options, worker });
    return worker;
  }),
}));

import { IndexerWorkerHost } from '@/analyzer/IndexerWorkerHost';

const WORKER = '/ext/dist/indexerWorker.js';
const setExecArgv = (value: string[]): void => {
  Object.defineProperty(process, 'execArgv', { value, configurable: true, writable: true });
};

describe('IndexerWorkerHost', () => {
  const execArgv = process.execArgv;
  afterEach(() => {
    setExecArgv(execArgv);
    created.length = 0;
    behaviour.onStart = undefined;
    vi.useRealTimers();
  });

  it('starts the worker without the parent flags, so a debugged host does not hold it before its first line', async () => {
    setExecArgv(['--inspect-brk=127.0.0.1:9229', '--nolazy']);

    const result = await new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w' });

    expect(created).toHaveLength(1);
    expect(created[0].options.execArgv).toEqual([]);
    expect(created[0].options.workerData).toEqual({ rootDir: '/w' });
    expect(result.cancelled).toBe(false);
  });

  it('starts it without flags when the parent has none', async () => {
    setExecArgv([]);

    await new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w' });

    expect(created[0].options.execArgv).toEqual([]);
  });

  it('reports counting, then progress, then the indexed files', async () => {
    behaviour.onStart = (worker) => {
      worker.emit('message', { type: 'counting' });
      worker.emit('message', { type: 'progress', data: { processed: 1, total: 2, currentFile: '/w/a.ts' } });
      worker.emit('message', { type: 'complete', data: { processed: 2, duration: 5, indexData: [], skipped: [{ filePath: '/w/b.ts', reason: 'too large' }] } });
    };
    const host = new IndexerWorkerHost(WORKER);
    const states: string[] = [];
    host.subscribeToStatus((snapshot) => states.push(`${snapshot.state}:${snapshot.processed}/${snapshot.total}`));

    const result = await host.startIndexing({ rootDir: '/w' });

    expect(result).toMatchObject({ indexedFiles: 2, duration: 5, cancelled: false, skipped: [{ filePath: '/w/b.ts', reason: 'too large' }] });
    expect(states).toContain('indexing:1/2');
    expect(states.at(-1)).toMatch(/^complete/);
    expect(host.isIndexing()).toBe(false);
  });

  it('rejects with the message of a worker error, and with an unknown error when it has none', async () => {
    behaviour.onStart = (worker) => worker.emit('message', { type: 'error', error: 'disk gone' });
    await expect(new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w' })).rejects.toThrow('disk gone');

    behaviour.onStart = (worker) => worker.emit('message', { type: 'error' });
    await expect(new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w' })).rejects.toThrow('Unknown worker error');
  });

  it('rejects when the worker throws or exits before completing', async () => {
    behaviour.onStart = (worker) => worker.emit('error', new Error('worker crashed'));
    await expect(new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w' })).rejects.toThrow('worker crashed');

    behaviour.onStart = (worker) => worker.emit('exit', 3);
    await expect(new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w' })).rejects.toThrow('Worker stopped with exit code 3');
  });

  it('refuses a second run while one is in progress, and cancel tells the worker', async () => {
    behaviour.onStart = () => {};
    const host = new IndexerWorkerHost(WORKER);
    const first = host.startIndexing({ rootDir: '/w' });

    await expect(host.startIndexing({ rootDir: '/w' })).rejects.toThrow('Indexing already in progress');
    expect(host.isIndexing()).toBe(true);
    expect(host.getPendingCount()).toBe(1);
    host.cancel();
    expect((created[0].worker as FakeWorker).posted.map((msg) => msg.type)).toEqual(['start', 'cancel']);

    (created[0].worker as FakeWorker).emit('message', { type: 'complete', data: { processed: 0, duration: 1, indexData: [] } });
    await expect(first).resolves.toMatchObject({ cancelled: true });
  });

  it('times out a worker that never answers', async () => {
    vi.useFakeTimers();
    behaviour.onStart = () => {};
    const run = new IndexerWorkerHost(WORKER).startIndexing({ rootDir: '/w', timeoutMs: 120_000 });
    const failed = expect(run).rejects.toThrow('Indexing timed out after 2 minute(s)');

    await vi.advanceTimersByTimeAsync(120_000);
    await failed;
  });
});

describe('AstWorkerHost', () => {
  it('starts the AST worker without the parent flags too', async () => {
    setExecArgv(['--inspect-brk=127.0.0.1:9229']);
    const { AstWorkerHost } = await import('@/analyzer/ast/AstWorkerHost');
    const host = new AstWorkerHost('/ext/dist/astWorker.js');
    await host.start();

    expect(created.map((entry) => entry.options.execArgv)).toEqual([[]]);
    await host.stop();
  });
});
