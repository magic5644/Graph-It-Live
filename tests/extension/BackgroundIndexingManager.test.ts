import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { cancellationToken } = vi.hoisted(() => ({
    cancellationToken: { onCancellationRequested: vi.fn((_listener: () => void) => ({ dispose: vi.fn() })) },
}));

vi.mock('vscode', () => {
    const statusBarItem = {
        name: '',
        text: '',
        tooltip: '',
        show: vi.fn(),
        hide: vi.fn(),
        dispose: vi.fn(),
    };

    return {
        window: {
            createStatusBarItem: vi.fn(() => statusBarItem),
            showErrorMessage: vi.fn(),
            withProgress: vi.fn((_options, task) => task({ report: vi.fn() }, cancellationToken)),
        },
        workspace: {
            workspaceFolders: [],
        },
        ProgressLocation: { Window: 1, Notification: 15 },
        StatusBarAlignment: { Left: 1, Right: 2 },
        Uri: {
            file: (fsPath: string) => ({ fsPath }),
        },
    };
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type * as vscode from 'vscode';
import { DECLARATIONS_FILE, IndexCache, MAX_DECLARATIONS_BYTES } from '../../src/analyzer/cache/IndexCache';
import { BackgroundIndexingManager, type BackgroundIndexingConfig } from '../../src/extension/services/BackgroundIndexingManager';
import type { Spider } from '../../src/analyzer/Spider';
import type { UnresolvedImport } from '../../src/analyzer/utils/unresolvedImports';
import * as vscodeApi from 'vscode';

type MockContext = {
    workspaceState: { update: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> };
    subscriptions: vscode.Disposable[];
};

const createContext = (): MockContext => ({
    workspaceState: {
        update: vi.fn(),
        get: vi.fn(),
    },
    subscriptions: [],
});

let workspaceRoot: string;

const createSpider = () => ({
    workspaceRoot,
    getSerializedReverseIndex: vi.fn(() => 'SERIALIZED'),
    getSerializedDeclarations: vi.fn((): string | null => 'DECLS'),
    restoreDeclarations: vi.fn(() => true),
    cancelIndexing: vi.fn(),
    disableReverseIndex: vi.fn(),
    enableReverseIndex: vi.fn(() => true),
    validateReverseIndex: vi.fn(async () => ({ isValid: true, staleFiles: [], missingFiles: [], stalePercentage: 0 })),
    reindexStaleFiles: vi.fn(async () => 0),
    handleFileDeleted: vi.fn(),
    setIgnoredFiles: vi.fn(() => false),
    isIndexSettled: vi.fn(async () => true),
    buildFullIndexInWorker: vi.fn(async () => ({ indexedFiles: 1, duration: 0, cancelled: false })),
    subscribeToIndexStatus: vi.fn(() => () => {}),
    getOutOfRootImports: vi.fn(() => ({ count: 0, examples: [] as string[] })),
    getUnresolvedImports: vi.fn(async (): Promise<UnresolvedImport[] | null> => []),
    getSkippedFiles: vi.fn(() => [] as Array<{ file: string; reason: string }>),
});

const baseConfig: BackgroundIndexingConfig = {
    enableBackgroundIndexing: true,
    indexingStartDelay: 1,
    excludeNodeModules: true,
    ignoreTypeImports: false,
};

const createManager = (config: Partial<BackgroundIndexingConfig> = {}) => {
    const context = createContext();
    const spider = createSpider();
    const logger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
        debug: vi.fn(),
    };
    const onIndexingComplete = vi.fn();
    const onIndexReady = vi.fn(async () => {});

    const manager = new BackgroundIndexingManager({
        context: context as unknown as vscode.ExtensionContext,
        extensionUri: { fsPath: '/extension' } as vscode.Uri,
        spider: spider as unknown as Spider,
        logger,
        onIndexingComplete,
        onIndexReady,
        initialConfig: { ...baseConfig, ...config },
    });
    managers.push(manager);
    /** Runs what scheduleDeferredIndexing() starts once its delay elapses. */
    const restore = () => (manager as unknown as { tryRestoreIndex(): Promise<void> }).tryRestoreIndex();

    return { manager, context, spider, restore, onIndexingComplete, onIndexReady, logger };
};

const managers: BackgroundIndexingManager[] = [];
const cacheDir = () => path.join(workspaceRoot, '.graph-it', 'cache');
const cachedDeclarations = () => fs.readFileSync(path.join(cacheDir(), 'declarations.json'), 'utf-8');
const cachedIndex = () => fs.readFileSync(path.join(cacheDir(), 'reverse-index.json'), 'utf-8');
const openCache = () => IndexCache.open(workspaceRoot);
const options = { excludeNodeModules: true, ignoreTypeImports: false };

describe('BackgroundIndexingManager', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-bim-')));
        fs.writeFileSync(path.join(workspaceRoot, 'package.json'), '{}');
        fs.writeFileSync(path.join(workspaceRoot, 'a.ts'), 'export const a = 1;\n');
    });

    afterEach(async () => {
        await Promise.all(managers.splice(0).map((manager) => manager.dispose()));
        vi.clearAllTimers();
        vi.useRealTimers();
        fs.rmSync(workspaceRoot, { recursive: true, force: true });
    });

    it('builds the index and writes it to the cache shared with the CLI and MCP server', async () => {
        const { restore, spider, context, onIndexingComplete } = createManager();

        await restore();

        expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
        expect(onIndexingComplete).toHaveBeenCalled();
        expect(cachedIndex()).toBe('SERIALIZED');
        expect(fs.readFileSync(path.join(workspaceRoot, '.graph-it', '.gitignore'), 'utf-8')).toBe('*\n');
        // The copy older versions kept in workspaceState is dropped.
        expect(context.workspaceState.update).toHaveBeenCalledWith('graph-it-live.reverseIndex', undefined);
    });

    // Regression test for #264: a sub-package folder must say it misses sibling packages.
    it('warns once in the output channel when imports resolve outside the folder', async () => {
        const { restore, spider, manager, logger } = createManager();
        spider.getOutOfRootImports.mockReturnValue({ count: 2, examples: ['@core/x', '../../core/y'] });

        await restore();
        await manager.forceReindex();

        expect(logger.warn).toHaveBeenCalledOnce();
        expect(logger.warn.mock.calls[0][0]).toContain('2 imports resolve outside the workspace root');
        expect(logger.warn.mock.calls[0][0]).toContain('VS Code: open it as the workspace folder');
    });

    // #774: a generated file not built yet makes dead-file results look complete while they are wrong.
    it('logs, and shows in the status bar tooltip, the imports resolving to no file', async () => {
        const { restore, spider, logger } = createManager();
        spider.getUnresolvedImports.mockResolvedValue([
            { importer: path.join(workspaceRoot, 'src/loader.ts'), specifier: './gen', reach: path.join(workspaceRoot, 'src') },
        ]);

        await restore();
        await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledOnce());

        const warning = logger.warn.mock.calls[0][0] as string;
        expect(warning).toContain('1 import of workspace files resolves to no file (e.g. src/loader.ts imports ./gen)');
        expect(warning).toContain('.graphitignore');
        expect(vi.mocked(vscodeApi.window.createStatusBarItem).mock.results[0].value.tooltip).toBe(warning);
    });

    // #886 AC20.1: a binary or unreadable file is named in the log and the status bar tooltip.
    it('logs, and shows in the status bar tooltip, the files the analysis skipped', async () => {
        const { restore, spider, logger } = createManager();
        spider.getSkippedFiles.mockReturnValue([{ file: 'Models/Bin.cs', reason: 'Bin.cs is binary (NUL bytes), not C# source' }]);

        await restore();

        const warning = logger.warn.mock.calls.map((call) => String(call[0])).find((text) => text.includes('skipped'));
        expect(warning).toContain('1 file skipped: Models/Bin.cs');
        expect(vi.mocked(vscodeApi.window.createStatusBarItem).mock.results[0].value.tooltip).toBe(warning);
    });

    it('says when the unresolved imports cannot be counted, once', async () => {
        const { restore, spider, logger } = createManager();
        spider.getUnresolvedImports.mockRejectedValue(new Error('boom'));

        await restore();
        await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledOnce());

        expect(logger.warn.mock.calls[0][0]).toBe('Could not count unresolved imports:');
    });

    it('stays silent when no import was skipped', async () => {
        const { restore, logger } = createManager();

        await restore();

        expect(logger.warn).not.toHaveBeenCalled();
    });

    it('restores an index another process wrote instead of indexing again', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();

        await restore();

        expect(spider.enableReverseIndex).toHaveBeenCalledWith('FROM_CLI');
        expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
    });

    it('restores the declarations before the reverse index', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options }, declarations: 'DECLS_FROM_CLI' });
        const { restore, spider } = createManager();

        await restore();

        expect(spider.restoreDeclarations).toHaveBeenCalledWith('DECLS_FROM_CLI');
        expect(spider.restoreDeclarations.mock.invocationCallOrder[0]).toBeLessThan(spider.enableReverseIndex.mock.invocationCallOrder[0]);
    });

    it('ignores a declarations file the spider cannot use, with a log line', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options }, declarations: '{corrupt' });
        const { restore, spider, logger } = createManager();
        spider.restoreDeclarations.mockReturnValue(false);

        await restore();

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('declarations.json'));
        expect(spider.enableReverseIndex).toHaveBeenCalledWith('FROM_CLI');
    });

    it('AC16.4 says why it rebuilds when declarations.json is too large to read', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options }, declarations: 'DECLS' });
        fs.truncateSync(path.join(cacheDir(), DECLARATIONS_FILE), MAX_DECLARATIONS_BYTES + 1);
        const { restore, spider, logger } = createManager();

        await restore();

        expect(spider.restoreDeclarations).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('declarations.json above 64 MB'));
        expect(spider.enableReverseIndex).toHaveBeenCalledWith('FROM_CLI');
    });

    it.skipIf(process.platform === 'win32')('says why it rebuilds when reverse-index.json is refused, not that none was found', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const index = path.join(cacheDir(), 'reverse-index.json');
        fs.rmSync(index);
        fs.mkdirSync(index);
        const { restore, spider, logger } = createManager();

        await restore();

        expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('reverse-index.json not a regular file'));
        expect(spider.enableReverseIndex).not.toHaveBeenCalled();
    });

    it('does not restore declarations when none were cached', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();

        await restore();

        expect(spider.restoreDeclarations).not.toHaveBeenCalled();
    });

    it('writes the declarations with the reverse index, including on dispose', async () => {
        const { manager, restore, spider } = createManager();
        await restore();
        expect(cachedDeclarations()).toBe('DECLS');
        spider.getSerializedDeclarations.mockReturnValue('DECLS_AFTER_EDITS');

        await manager.dispose();

        expect(cachedDeclarations()).toBe('DECLS_AFTER_EDITS');
    });

    it('rebuilds when the cached index was built with other options', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager({ excludeNodeModules: false });

        await restore();

        expect(spider.enableReverseIndex).not.toHaveBeenCalled();
        expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
    });

    it('re-indexes only the changed files of a restored index, then writes it back', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();
        spider.validateReverseIndex.mockResolvedValue({ isValid: false, staleFiles: ['/w/a.ts'], missingFiles: [], stalePercentage: 0.1 });

        await restore();

        expect(spider.reindexStaleFiles).toHaveBeenCalledWith(['/w/a.ts'], undefined, []);
        expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
        expect(cachedIndex()).toBe('SERIALIZED');
    });

    it('waits for a process indexing right now, then restores its result', async () => {
        fs.mkdirSync(cacheDir(), { recursive: true });
        const lockPath = path.join(cacheDir(), 'index.lock');
        fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, acquiredAt: Date.now() }));
        const { restore, spider } = createManager();

        const restoring = restore();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(spider.enableReverseIndex).not.toHaveBeenCalled();
        (await openCache()).save({ reverseIndex: { data: 'FROM_MCP', options } });
        fs.rmSync(lockPath);
        await restoring;

        expect(spider.enableReverseIndex).toHaveBeenCalledWith('FROM_MCP');
        expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
    });

    it('writes the index once more on dispose', async () => {
        const { manager, restore, spider } = createManager();
        await restore();
        spider.getSerializedReverseIndex.mockReturnValue('AFTER_EDITS');

        await manager.dispose();

        expect(cachedIndex()).toBe('AFTER_EDITS');
    });

    it('skips persistence while another process holds the lock', async () => {
        const { manager, restore, spider } = createManager();
        await restore();
        fs.writeFileSync(path.join(cacheDir(), 'index.lock'), JSON.stringify({ pid: process.ppid, acquiredAt: Date.now() }));
        spider.getSerializedReverseIndex.mockReturnValue('AFTER_EDITS');

        await manager.persistIndex();

        expect(cachedIndex()).toBe('SERIALIZED');
    });

    it('skips persistence before any indexing opened the cache', async () => {
        const { manager } = createManager();

        await manager.persistIndex();

        expect(fs.existsSync(cacheDir())).toBe(false);
    });

    it('starts the restore once the configured delay has elapsed', async () => {
        const { manager, spider } = createManager({ indexingStartDelay: 5 });

        manager.scheduleDeferredIndexing();
        await vi.waitFor(() => expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce());
    });

    it('schedules nothing when background indexing is off', async () => {
        const { manager, spider } = createManager({ enableBackgroundIndexing: false, indexingStartDelay: 1 });

        manager.scheduleDeferredIndexing();
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
    });

    describe('whenStartupIndexSettled (#433)', () => {
        /** True once `promise` resolved; the index status reads `idle` meanwhile, so callers cannot tell. */
        const settled = async (promise: Promise<void>) => {
            let done = false;
            void promise.then(() => { done = true; });
            await new Promise((resolve) => setTimeout(resolve, 10));
            return done;
        };

        it('waits for the deferred index to start and finish', async () => {
            let finishBuild!: () => void;
            const { manager, spider } = createManager({ indexingStartDelay: 20 });
            spider.buildFullIndexInWorker.mockImplementation(() => new Promise((resolve) => {
                finishBuild = () => resolve({ indexedFiles: 1, duration: 0, cancelled: false });
            }));

            manager.scheduleDeferredIndexing();
            const startup = manager.whenStartupIndexSettled();
            expect(await settled(startup)).toBe(false);
            await vi.waitFor(() => expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce());
            expect(await settled(startup)).toBe(false);

            finishBuild();
            await startup;
            expect(await settled(manager.whenStartupIndexSettled())).toBe(true);
        });

        it('resolves at once when nothing is scheduled or background indexing is off', async () => {
            const { manager } = createManager({ enableBackgroundIndexing: false });
            await manager.whenStartupIndexSettled();

            manager.scheduleDeferredIndexing();
            expect(await settled(manager.whenStartupIndexSettled())).toBe(true);
        });

        it('resolves when the scheduled index is cancelled, turned off or disposed', async () => {
            const { manager, spider } = createManager({ indexingStartDelay: 60_000 });

            manager.scheduleDeferredIndexing();
            const cancelled = manager.whenStartupIndexSettled();
            manager.cancelScheduledIndexing();
            await cancelled;

            manager.scheduleDeferredIndexing();
            const disabled = manager.whenStartupIndexSettled();
            await manager.disableBackgroundIndexing();
            await disabled;

            manager.scheduleDeferredIndexing();
            const disposed = manager.whenStartupIndexSettled();
            await manager.dispose();
            await disposed;
            expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
        });

        it('waits for a rescheduled index, not only the first schedule', async () => {
            const { manager, spider } = createManager({ indexingStartDelay: 60_000 });

            manager.scheduleDeferredIndexing();
            const startup = manager.whenStartupIndexSettled();
            manager.updateConfiguration({ ...baseConfig, indexingStartDelay: 20 });
            manager.scheduleDeferredIndexing();
            expect(await settled(startup)).toBe(false);

            await startup;
            expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
        });

        it('resolves when the startup restore fails', async () => {
            const { manager, context, spider } = createManager();
            context.workspaceState.update.mockRejectedValue(new Error('storage unavailable'));

            manager.scheduleDeferredIndexing();
            await manager.whenStartupIndexSettled();
            expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
        });

        it('resolves when the startup index build is cancelled', async () => {
            const { manager, spider } = createManager();
            spider.buildFullIndexInWorker.mockResolvedValue({ indexedFiles: 0, duration: 0, cancelled: true });

            manager.scheduleDeferredIndexing();
            await manager.whenStartupIndexSettled();
            expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
        });
    });

    it('builds on a config update without an index, and disables when turned off', async () => {
        const { manager, spider } = createManager();
        await manager.handleConfigUpdate(false);
        expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();

        manager.updateConfiguration({ ...baseConfig, enableBackgroundIndexing: false });
        await manager.handleConfigUpdate(true);
        expect(spider.disableReverseIndex).toHaveBeenCalled();
    });

    it('does not write a cancelled build', async () => {
        const { manager, spider, onIndexingComplete } = createManager();
        spider.buildFullIndexInWorker.mockResolvedValue({ indexedFiles: 0, duration: 0, cancelled: true });

        await manager.forceReindex();

        expect(onIndexingComplete).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(cacheDir(), 'reverse-index.json'))).toBe(false);
    });

    // #770: the user-requested re-index shows a notification whose Cancel button stops the worker.
    it('cancels a forced re-index from its progress notification', async () => {
        const { manager, spider } = createManager();
        let cancel: () => void = () => {};
        const subscription = { dispose: vi.fn() };
        cancellationToken.onCancellationRequested.mockImplementationOnce((listener: () => void) => {
            cancel = listener;
            return subscription;
        });
        let finishBuild: (result: { indexedFiles: number; duration: number; cancelled: boolean }) => void = () => {};
        spider.buildFullIndexInWorker.mockReturnValue(new Promise((resolve) => { finishBuild = resolve; }));
        spider.cancelIndexing.mockImplementation(() => finishBuild({ indexedFiles: 1, duration: 0, cancelled: true }));

        const reindexing = manager.forceReindex();
        await vi.waitFor(() => expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce());
        cancel();
        await reindexing;

        expect(spider.cancelIndexing).toHaveBeenCalledOnce();
        expect(subscription.dispose).toHaveBeenCalledOnce();
    });

    // Regression: dispose() cancelled the build, then persisted the partial index it left.
    it('does not write a build cancelled by closing the window', async () => {
        const { manager, restore, spider } = createManager();
        let finishBuild: (result: { indexedFiles: number; duration: number; cancelled: boolean }) => void = () => {};
        spider.buildFullIndexInWorker.mockReturnValue(new Promise((resolve) => { finishBuild = resolve; }));
        spider.cancelIndexing.mockImplementation(() => finishBuild({ indexedFiles: 3, duration: 0, cancelled: true }));
        spider.getSerializedReverseIndex.mockReturnValue('PARTIAL');

        const restoring = restore();
        await vi.waitFor(() => expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce());
        await manager.dispose();
        await restoring;

        expect(fs.existsSync(path.join(cacheDir(), 'reverse-index.json'))).toBe(false);
    });

    it('keeps the last complete index when a later rebuild is cancelled', async () => {
        const { manager, restore, spider } = createManager();
        await restore();
        spider.buildFullIndexInWorker.mockResolvedValue({ indexedFiles: 1, duration: 0, cancelled: true });
        spider.getSerializedReverseIndex.mockReturnValue('PARTIAL');

        await manager.forceReindex();
        await manager.dispose();

        expect(cachedIndex()).toBe('SERIALIZED');
    });

    it('writes a restored index back on dispose', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { manager, restore, spider } = createManager();
        await restore();
        spider.getSerializedReverseIndex.mockReturnValue('AFTER_EDITS');

        await manager.dispose();

        expect(cachedIndex()).toBe('AFTER_EDITS');
    });

    it('does not write a restored index closed before it was validated', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { manager, restore, spider } = createManager();
        let finishValidation: () => void = () => {};
        spider.validateReverseIndex.mockReturnValue(new Promise((resolve) => {
            finishValidation = () => resolve({ isValid: true, staleFiles: [], missingFiles: [], stalePercentage: 0 });
        }));
        spider.getSerializedReverseIndex.mockReturnValue('UNVALIDATED');

        const restoring = restore();
        await vi.waitFor(() => expect(spider.validateReverseIndex).toHaveBeenCalledOnce());
        const disposing = manager.dispose();
        finishValidation();
        await Promise.all([disposing, restoring]);

        expect(cachedIndex()).toBe('FROM_CLI');
    });

    it('reports a failed build and releases the lock', async () => {
        const { manager, spider } = createManager();
        spider.buildFullIndexInWorker.mockRejectedValue(new Error('worker crashed'));

        await manager.forceReindex();

        const vscodeMock = await import('vscode');
        expect(vscodeMock.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('worker crashed'));
        expect(fs.existsSync(path.join(cacheDir(), 'index.lock'))).toBe(false);
    });

    it('rebuilds a restored index whose files were deleted', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();
        spider.validateReverseIndex.mockResolvedValue({ isValid: false, staleFiles: [], missingFiles: ['/w/gone.ts'], stalePercentage: 0.1 });

        await restore();

        expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
    });

    // Regression: an index persisted mid-build validated against its own entries only,
    // so the workspace files it never saw were never indexed.
    it('validates a restored index against the source files on disk', async () => {
        (await openCache()).save({ reverseIndex: { data: 'PARTIAL', options } });
        const { restore, spider } = createManager();

        await restore();

        expect(spider.validateReverseIndex).toHaveBeenCalledWith(undefined, [path.join(workspaceRoot, 'a.ts')], undefined, []);
    });

    // #1037: the ignored files are compared and recorded as the CLI does, and the events received meanwhile are followed.
    it.each([
        ['saves', true, 'SERIALIZED'],
        ['leaves', false, 'FROM_CLI'],
    ])('%s the restored index when the ignored files changed: %s', async (_verb, changed, saved) => {
        fs.writeFileSync(path.join(workspaceRoot, '.gitignore'), 'gen.ts\n');
        fs.writeFileSync(path.join(workspaceRoot, 'gen.ts'), 'export const g = 1;\n');
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider, onIndexReady } = createManager();
        spider.setIgnoredFiles.mockReturnValue(changed);

        await restore();

        const ignored = [path.join(workspaceRoot, 'gen.ts')];
        expect(spider.validateReverseIndex).toHaveBeenCalledWith(undefined, [path.join(workspaceRoot, 'a.ts')], undefined, ignored);
        expect(spider.setIgnoredFiles).toHaveBeenCalledWith(ignored);
        expect(onIndexReady).toHaveBeenCalledOnce();
        expect(cachedIndex()).toBe(saved);
    });

    it('records the files ignored at the time of a build, not when the window opened', async () => {
        const { manager, spider, onIndexReady } = createManager();
        await manager.forceReindex();
        fs.writeFileSync(path.join(workspaceRoot, '.gitignore'), 'a.ts\n');

        await manager.forceReindex();

        expect(spider.setIgnoredFiles).toHaveBeenLastCalledWith([path.join(workspaceRoot, 'a.ts')]);
        expect(onIndexReady).toHaveBeenCalledTimes(2);
    });

    it('does not save on close an index that follows the events by half, asked before the spider stops', async () => {
        const { manager, restore, spider } = createManager();
        await restore();
        spider.getSerializedReverseIndex.mockReturnValue('HALF');
        spider.isIndexSettled.mockResolvedValue(false);
        spider.isIndexSettled.mockClear();
        spider.cancelIndexing.mockClear();

        await manager.dispose();

        expect(spider.isIndexSettled.mock.invocationCallOrder[0]).toBeLessThan(spider.cancelIndexing.mock.invocationCallOrder[0]);
        expect(cachedIndex()).toBe('SERIALIZED');
    });

    it('indexes new and changed files even when the restored index is within the stale threshold', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();
        spider.validateReverseIndex.mockResolvedValue({ isValid: true, staleFiles: ['/w/new.ts'], missingFiles: [], stalePercentage: 0.05 });

        await restore();

        expect(spider.reindexStaleFiles).toHaveBeenCalledWith(['/w/new.ts'], undefined, []);
        expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
        expect(cachedIndex()).toBe('SERIALIZED');
    });

    it('drops deleted files from a restored index within the stale threshold without a full rebuild', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();
        spider.validateReverseIndex.mockResolvedValue({ isValid: true, staleFiles: [], missingFiles: ['/w/gone.ts'], stalePercentage: 0.05 });

        await restore();

        expect(spider.handleFileDeleted).toHaveBeenCalledWith('/w/gone.ts');
        expect(spider.buildFullIndexInWorker).not.toHaveBeenCalled();
        expect(cachedIndex()).toBe('SERIALIZED');
    });

    it('rebuilds when the restored index cannot be validated', async () => {
        (await openCache()).save({ reverseIndex: { data: 'FROM_CLI', options } });
        const { restore, spider } = createManager();
        spider.validateReverseIndex.mockResolvedValue(null as never);

        await restore();

        expect(spider.reindexStaleFiles).not.toHaveBeenCalled();
        expect(spider.buildFullIndexInWorker).toHaveBeenCalledOnce();
    });

    it('disables indexing by cancelling timers and resetting spider', async () => {
        vi.useFakeTimers();
        const { manager, spider } = createManager();

        (manager as any).indexingStartTimer = setTimeout(() => {}, 1000);

        await manager.disableBackgroundIndexing();

        expect(spider.cancelIndexing).toHaveBeenCalled();
        expect(spider.disableReverseIndex).toHaveBeenCalled();
    });
});
