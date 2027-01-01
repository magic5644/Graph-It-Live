import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { FileChangeScheduler } from '../../../src/extension/services/FileChangeScheduler';
import * as path from 'node:path';
import { normalizePath } from '../../../src/shared/path';

const testRootDir = path.resolve(process.cwd(), 'temp-test-root');
const np = (p: string) => normalizePath(p);

// Mock the extension logger
vi.mock('../../../src/extension/extensionLogger', () => ({
  getExtensionLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('FileChangeScheduler', () => {
  describe('end of a burst (#1037)', () => {
    beforeEach(() => { vi.useRealTimers(); });

    const setup = (onBurstEnd: () => Promise<void>) => {
      const processHandler = vi.fn(async () => {});
      return { processHandler, scheduler: new FileChangeScheduler({ processHandler, debounceDelay: 20, onBurstEnd }) };
    };

    it('runs once after the last event, before idle', async () => {
      const onBurstEnd = vi.fn(async () => { await sleep(30); });
      const { processHandler, scheduler } = setup(onBurstEnd);
      for (const name of ['a', 'b', 'c']) scheduler.enqueue(`/project/${name}.ts`, 'create');
      await scheduler.enqueueListed('/project/dir', async () => ['/project/dir/d.ts']);
      await scheduler.whenIdle();
      expect(processHandler).toHaveBeenCalledTimes(4);
      expect(onBurstEnd).toHaveBeenCalledOnce();
      expect(scheduler.getPendingCount()).toBe(0);
      await scheduler.dispose();
    });

    it('runs again for an event handled while it ran', async () => {
      let first = true;
      const onBurstEnd = vi.fn(async () => {
        if (!first) return;
        first = false;
        scheduler.enqueue('/project/late.ts', 'create');
        await sleep(60);
      });
      const { processHandler, scheduler } = setup(onBurstEnd);
      scheduler.enqueue('/project/a.ts', 'create');
      await scheduler.whenIdle();
      expect(processHandler).toHaveBeenCalledTimes(2);
      expect(onBurstEnd).toHaveBeenCalledTimes(2);
      await scheduler.dispose();
    });

    it('reports a failed hook to the idle waiter and stays usable', async () => {
      const onBurstEnd = vi.fn(async () => {}).mockRejectedValueOnce(new Error('refresh failed'));
      const { scheduler } = setup(onBurstEnd);
      scheduler.enqueue('/project/a.ts', 'create');
      await expect(scheduler.whenIdle()).rejects.toThrow('refresh failed');
      scheduler.enqueue('/project/a.ts', 'change');
      await scheduler.whenIdle();
      expect(onBurstEnd).toHaveBeenCalledTimes(2);
      await scheduler.dispose();
    });

    it('is waited for on dispose and does not start after it', async () => {
      let ended = false;
      const onBurstEnd = vi.fn(async () => { await sleep(40); ended = true; });
      const { scheduler } = setup(onBurstEnd);
      scheduler.enqueue('/project/a.ts', 'create');
      await vi.waitFor(() => expect(onBurstEnd).toHaveBeenCalledOnce());
      await scheduler.dispose();
      expect(ended).toBe(true);
      await scheduler.enqueueListed('/project/dir', async () => []);
      expect(onBurstEnd).toHaveBeenCalledOnce();
    });
  });

  it('waits through queued and in-flight updates and rejects failed updates', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const scheduler = new FileChangeScheduler({ processHandler: () => new Promise<void>(resolve => { finish = resolve; }) });
    scheduler.enqueue('/project/a.ts', 'change');
    let done = false;
    const idle = scheduler.whenIdle().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(300);
    expect(done).toBe(false);
    finish(); await idle;
    expect(done).toBe(true);
    scheduler.dispose();
    const failed = new FileChangeScheduler({ processHandler: async () => { throw new Error('Index failed'); } });
    failed.enqueue('/project/a.ts', 'change');
    const failure = expect(failed.whenIdle()).rejects.toThrow('Index failed');
    await vi.advanceTimersByTimeAsync(300);
    await failure;
    await expect(failed.whenIdle()).resolves.toBeUndefined();
    failed.dispose();
  });

  it('enqueueListed: idle waits for the listing, then for the listed files, each processed as a create (#960)', async () => {
    vi.useFakeTimers();
    const processed: string[] = [];
    const scheduler = new FileChangeScheduler({ processHandler: async (file, type) => { processed.push(`${type} ${file}`); } });
    let release!: (files: string[]) => void;
    const listing = scheduler.enqueueListed('/project/App', () => new Promise<string[]>((resolve) => { release = resolve; }));
    let done = false;
    const idle = scheduler.whenIdle().then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);
    // A file that got its own event coalesces with the listed one: processed once.
    scheduler.enqueue('/project/App/Program.cs', 'create');
    release(['/project/App/App.csproj', '/project/App/Program.cs']);
    await listing;
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(300);
    await idle;
    expect(processed.sort()).toEqual(['create /project/App/App.csproj', 'create /project/App/Program.cs']);
    expect(processed).toHaveLength(2);
    scheduler.dispose();
  });

  it('enqueueListed: a failed listing rejects idle once; an empty one or a disposed scheduler settles at once', async () => {
    vi.useFakeTimers();
    const scheduler = new FileChangeScheduler({ processHandler: async () => {} });
    let fail!: (error: Error) => void;
    const listing = scheduler.enqueueListed('/p/A', () => new Promise<string[]>((_resolve, reject) => { fail = reject; }));
    const failure = expect(scheduler.whenIdle()).rejects.toThrow('list failed');
    fail(new Error('list failed'));
    await listing;
    await failure;
    await expect(scheduler.whenIdle()).resolves.toBeUndefined();
    await scheduler.enqueueListed('/p/B', async () => []);
    expect(scheduler.getPendingCount()).toBe(0);
    await scheduler.dispose();
    const list = vi.fn(async () => ['/p/C/a.ts']);
    await scheduler.enqueueListed('/p/C', list);
    expect(list).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('Basic event coalescence', () => {
    it('coalesces multiple change events into single processing', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      const filePath = path.join(testRootDir, 'src', 'file.ts');

      // Enqueue multiple change events rapidly
      scheduler.enqueue(filePath, 'change');
      scheduler.enqueue(filePath, 'change');
      scheduler.enqueue(filePath, 'change');

      expect(scheduler.getPendingCount()).toBe(1);
      expect(processHandler).not.toHaveBeenCalled();

      // Fast-forward timers
      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledTimes(1);
      expect(processHandler).toHaveBeenCalledWith(np(filePath), 'change');
      expect(scheduler.getPendingCount()).toBe(0);

      scheduler.dispose();
    });

    it('resets debounce window on same-priority events', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      const filePath = path.join(testRootDir, 'src', 'file.ts');

      scheduler.enqueue(filePath, 'change');

      await vi.advanceTimersByTimeAsync(200);
      scheduler.enqueue(filePath, 'change');

      await vi.advanceTimersByTimeAsync(200);
      expect(processHandler).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(100);

      expect(processHandler).toHaveBeenCalledTimes(1);
      expect(processHandler).toHaveBeenCalledWith(np(filePath), 'change');

      scheduler.dispose();
    });

    it('processes different files independently', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      const file1 = path.join(testRootDir, 'src', 'file1.ts');
      const file2 = path.join(testRootDir, 'src', 'file2.ts');

      scheduler.enqueue(file1, 'change');
      scheduler.enqueue(file2, 'change');

      expect(scheduler.getPendingCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledTimes(2);
      expect(processHandler).toHaveBeenCalledWith(np(file1), 'change');
      expect(processHandler).toHaveBeenCalledWith(np(file2), 'change');

      scheduler.dispose();
    });
  });

  describe('Event coalescing', () => {
    // #600: between delete and create the later event wins (git checkout, atomic save, fixture rewrite).
    // #433: macOS reports one write of a new file as create then change; a create also re-resolves its importers.
    it.each([
      [['change', 'delete'], 'delete'],
      [['create', 'change'], 'create'],
      [['change', 'create'], 'create'],
      [['delete', 'create'], 'create'],
      [['create', 'delete'], 'delete'],
      [['delete', 'change'], 'delete'],
      [['delete', 'change', 'create'], 'create'],
      [['delete', 'create', 'change'], 'create'],
      [['create', 'delete', 'create'], 'create'],
      [['delete', 'create', 'delete'], 'delete'],
    ] as const)('processes %j during debounce window as %s', async (events, processed) => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({ processHandler, debounceDelay: 300 });
      const filePath = path.join(testRootDir, 'src', 'file.ts');

      for (const event of events) {
        scheduler.enqueue(filePath, event);
        await vi.advanceTimersByTimeAsync(100); // Still within debounce window
      }

      expect(scheduler.getPendingCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledTimes(1);
      expect(processHandler).toHaveBeenCalledWith(np(filePath), processed);

      scheduler.dispose();
    });
  });

  describe('In-flight processing', () => {
    it('reschedules once if event arrives during processing', async () => {
      let resolveProcessing: (() => void) | null = null;
      const processingPromise = new Promise<void>((resolve) => {
        resolveProcessing = resolve;
      });

      const processHandler = vi.fn().mockImplementation(async () => {
        // Simulate async processing
        await processingPromise;
      });

      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      const filePath = path.join(testRootDir, 'src', 'file.ts');

      // First event
      scheduler.enqueue(filePath, 'change');
      await vi.advanceTimersByTimeAsync(300);

      // Processing started but not finished
      expect(processHandler).toHaveBeenCalledTimes(1);
      expect(scheduler.getPendingCount()).toBe(1); // Job still tracked

      // New event arrives during processing
      scheduler.enqueue(filePath, 'change');

      // Complete first processing
      resolveProcessing!();
      await vi.runAllTimersAsync();

      // Should re-schedule and process again
      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledTimes(2);

      scheduler.dispose();
    });

    it.each([
      ['change', ['delete'], 'delete'],
      ['delete', ['create'], 'create'],
      ['create', ['delete'], 'delete'],
      ['create', ['change'], 'create'],
      ['delete', ['change'], 'delete'],
      ['delete', ['create', 'change'], 'create'],
      ['create', ['delete', 'create'], 'create'],
    ] as const)('processes %s, then %j arriving during processing, as %s', async (first, arriving, rescheduled) => {
      let resolveProcessing!: () => void;
      const processingPromise = new Promise<void>((resolve) => {
        resolveProcessing = resolve;
      });
      const processHandler = vi.fn().mockImplementationOnce(() => processingPromise).mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({ processHandler, debounceDelay: 300 });
      // Windows separators: the in-flight job is found through the normalized path.
      const filePath = path.win32.join('C:\\project', 'src', 'file.ts');

      scheduler.enqueue(filePath, first);
      await vi.advanceTimersByTimeAsync(300);
      expect(processHandler).toHaveBeenCalledWith(np(filePath), first);

      for (const event of arriving) scheduler.enqueue(filePath.replaceAll('\\', '/'), event);
      resolveProcessing();
      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledTimes(2);
      expect(processHandler).toHaveBeenLastCalledWith(np(filePath), rescheduled);
      expect(scheduler.getPendingCount()).toBe(0);

      scheduler.dispose();
    });
  });

  describe('Cross-platform path normalization', () => {
    it('normalizes Windows paths', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      // Windows path with backslashes
      const windowsPath = String.raw`C:\Users\project\src\file.ts`;
      scheduler.enqueue(windowsPath, 'change');

      await vi.advanceTimersByTimeAsync(300);

      // Should be normalized to forward slashes
      expect(processHandler).toHaveBeenCalledWith('c:/Users/project/src/file.ts', 'change');

      scheduler.dispose();
    });

    it('coalesces different representations of same path', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      // Same file with different separators
      scheduler.enqueue(String.raw`C:\project\file.ts`, 'change');
      scheduler.enqueue('C:/project/file.ts', 'change');
      scheduler.enqueue('c:/project/file.ts', 'change');

      expect(scheduler.getPendingCount()).toBe(1); // All should map to same normalized path

      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledTimes(1);

      scheduler.dispose();
    });

    it('handles POSIX paths correctly', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      const posixPath = '/Users/project/src/file.ts';
      scheduler.enqueue(posixPath, 'change');

      await vi.advanceTimersByTimeAsync(300);

      expect(processHandler).toHaveBeenCalledWith(posixPath, 'change');

      scheduler.dispose();
    });
  });

  describe('Disposal and cleanup', () => {
    it('clears all pending timers on dispose', () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      scheduler.enqueue('/file1.ts', 'change');
      scheduler.enqueue('/file2.ts', 'change');
      scheduler.enqueue('/file3.ts', 'change');

      expect(scheduler.getPendingCount()).toBe(3);

      scheduler.dispose();

      expect(scheduler.getPendingCount()).toBe(0);
      expect(processHandler).not.toHaveBeenCalled();
    });

    it('does not process events after disposal', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      scheduler.enqueue('/file.ts', 'change');
      scheduler.dispose();

      await vi.advanceTimersByTimeAsync(500);

      expect(processHandler).not.toHaveBeenCalled();
    });
  });

  describe('Error handling', () => {
    it('continues processing other files if one fails', async () => {
      const processHandler = vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error('Processing failed'))
        .mockResolvedValueOnce(undefined);

      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 300,
      });

      scheduler.enqueue('/file1.ts', 'change');
      scheduler.enqueue('/file2.ts', 'change'); // This will fail
      scheduler.enqueue('/file3.ts', 'change');

      await vi.advanceTimersByTimeAsync(300);

      // All files should be attempted
      expect(processHandler).toHaveBeenCalledTimes(3);
      // Error is caught and logged internally, no need to verify logger

      scheduler.dispose();
    });
  });

  describe('Custom debounce delay', () => {
    it('respects custom debounce delay', async () => {
      const processHandler = vi.fn().mockResolvedValue(undefined);
      const scheduler = new FileChangeScheduler({
        processHandler,
        debounceDelay: 500, // Custom delay
      });

      scheduler.enqueue('/file.ts', 'change');

      await vi.advanceTimersByTimeAsync(300);
      expect(processHandler).not.toHaveBeenCalled(); // Not yet

      await vi.advanceTimersByTimeAsync(200);
      expect(processHandler).toHaveBeenCalledTimes(1);

      scheduler.dispose();
    });
  });
});
