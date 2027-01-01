import { EventEmitter, once } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceFileCollector } from '@/analyzer/SourceFileCollector';
import { normalizePath } from '@/shared/path';

interface Answer {
  type: string;
  data?: { processed?: number; total?: number; indexData?: Array<{ filePath: string }> };
}

/** The worker's side of the thread: `postMessage` is what the extension host receives. */
const thread = vi.hoisted(() => ({ port: undefined as unknown as EventEmitter & { postMessage: (message: unknown) => void }, data: {} as Record<string, unknown> }));
vi.mock('node:worker_threads', () => ({
  get parentPort() { return thread.port; },
  get workerData() { return thread.data; },
}));

const IMPORTS_A = 'import { a } from "./a";\nexport const b = a;\n';

describe('IndexerWorker', () => {
  let root: string;
  const host = new EventEmitter();
  const write = (file: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  const relative = (files: readonly string[]): string[] =>
    files.map((file) => path.relative(root, file).replaceAll('\\', '/')).sort((a, b) => a.localeCompare(b));
  /** Runs one indexing; `onCounting` is called when the worker starts to list the files. */
  const run = async (onCounting = (): void => {}): Promise<Answer> => {
    host.once('counting', onCounting);
    const done = once(host, 'complete');
    thread.port.emit('message', { type: 'start' });
    return (await done)[0] as Answer;
  };

  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-worker-')));
    host.removeAllListeners();
    thread.port = Object.assign(new EventEmitter(), { postMessage: (message: unknown) => void host.emit((message as Answer).type, message) });
    thread.data = { rootDir: root, extensionPath: process.cwd() };
    vi.resetModules();
    await import('@/analyzer/IndexerWorker');
    write('a.ts', 'export const a = 1;\n');
    write('use.ts', IMPORTS_A);
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('indexes the files every other indexer lists: an ignored importer stays out (#1037)', async () => {
    write('.gitignore', 'gen.ts\nbuilt/\n');
    write('.graphitignore', 'old.ts\n');
    for (const file of ['gen.ts', 'old.ts', 'built/deep.ts', 'out-demo/copy.ts', 'node_modules/p/index.ts']) write(file, IMPORTS_A);
    write('App/App.csproj', '<Project Sdk="Microsoft.NET.Sdk" />\n');
    write('App/obj/App.props', '<Project />\n');

    const { data } = await run();

    const indexed = relative(data?.indexData?.map((entry) => entry.filePath) ?? []);
    expect(indexed).toEqual(['a.ts', 'App/App.csproj', 'use.ts']);
    expect(indexed).toEqual(relative(await new SourceFileCollector({ excludeNodeModules: true }).collectIndexedFiles(root)));
    expect(data?.total).toBe(3);
  });

  it('follows the import of a file it indexes', async () => {
    const { data } = await run();
    const use = data?.indexData?.find((entry) => entry.filePath.endsWith('use.ts')) as unknown as { dependencies: Array<{ path: string }> };
    expect(use.dependencies.map((dependency) => normalizePath(dependency.path))).toEqual([normalizePath(path.join(root, 'a.ts'))]);
  });

  it('answers with no file when cancelled during the listing', async () => {
    const { data } = await run(() => thread.port.emit('message', { type: 'cancel' }));
    expect(data?.indexData).toEqual([]);
    expect(data?.processed).toBeUndefined();
  });

  it('answers with no file for a folder that is gone', async () => {
    fs.rmSync(root, { recursive: true });
    const { data } = await run();
    expect(data).toMatchObject({ processed: 0, total: 0, indexData: [] });
  });
});
