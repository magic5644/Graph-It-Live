import * as fs from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageService } from '@/analyzer/LanguageService';
import { SpiderBuilder } from '@/analyzer/SpiderBuilder';
import { workerState } from '@/mcp/shared/state';
import { executeAnalyzeDependencies } from '@/mcp/tools/analysis';
import { executeFindReferencingFiles } from '@/mcp/tools/graph';
import { setupFileWatcher, stopFileWatcher } from '@/mcp/worker/fileWatcher';
import { normalizePath } from '@/shared/path';

/** Edits seen through the MCP tools equal a fresh rebuild, without querying the edited file first (#886 S15). */
describe('MCP C# incremental edges (#886)', () => {
  const timeout = { timeout: 10_000 };
  const fixture = path.resolve(__dirname, '../analyzer/fixtures/csharp-types/same-namespace');
  let root: string;
  const abs = (name: string) => normalizePath(path.join(root, name));

  const referencers = async (name: string) =>
    (await executeFindReferencingFiles({ targetPath: abs(name) })).referencingFiles.map((f) => f.relativePath).sort((a, b) => a.localeCompare(b));
  const dependencies = async (name: string) =>
    (await executeAnalyzeDependencies({ filePath: abs(name) })).dependencies.map((d) => path.basename(d.path)).sort((a, b) => a.localeCompare(b));

  /** Edges of a cold index on the same files. */
  async function fresh(name: string): Promise<{ refs: string[]; deps: string[] }> {
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    await spider.buildFullIndex();
    const refs = (await spider.findReferencingFiles(abs(name))).map((d) => path.relative(root, d.path).replaceAll('\\', '/')).sort((a, b) => a.localeCompare(b));
    const deps = (await spider.analyze(abs(name))).map((d) => path.basename(d.path)).sort((a, b) => a.localeCompare(b));
    await spider.dispose();
    return { refs, deps };
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-mcp-cs-')));
    await fs.cp(fixture, root, { recursive: true });
    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50, extensionPath: process.cwd() };
    workerState.spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    await workerState.spider.buildFullIndex();
    // Tools only check that these exist: the C# path never reads them.
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.isReady = true;
    setupFileWatcher(() => undefined);
    await once(workerState.fileWatcher!, 'ready');
  }, 20_000);

  afterEach(async () => {
    await stopFileWatcher();
    await workerState.spider?.dispose();
    workerState.reset();
    LanguageService.releaseWorkspace(root);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }, 20_000);

  it('follows an edit, a rename, a delete and a create like a fresh rebuild', async () => {
    expect(await referencers('Y.cs')).toEqual(['X.cs']);

    // Edit: X stops using Y; Y was never queried since.
    await fs.writeFile(abs('X.cs'), 'namespace A.B { public class X { } }\n');
    await vi.waitFor(async () => expect(await referencers('Y.cs')).toEqual([]), timeout);
    expect(await referencers('Y.cs')).toEqual((await fresh('Y.cs')).refs);

    // Edit back to use Y again.
    await fs.writeFile(abs('X.cs'), 'namespace A.B { public class X { private Y _y; } }\n');
    await vi.waitFor(async () => expect(await referencers('Y.cs')).toEqual(['X.cs']), timeout);

    // Rename the type Y -> Z: X no longer reaches Y.cs.
    await fs.writeFile(abs('Y.cs'), 'namespace A.B { public class Z { } }\n');
    await vi.waitFor(async () => expect(await referencers('Y.cs')).toEqual([]), timeout);
    expect(await dependencies('X.cs')).toEqual((await fresh('X.cs')).deps);

    // Create a declaring file for the name X waits on.
    await fs.writeFile(abs('Y2.cs'), 'namespace A.B { public class Y { } }\n');
    await vi.waitFor(async () => expect(await referencers('Y2.cs')).toEqual(['X.cs']), timeout);
    expect(await referencers('Y2.cs')).toEqual((await fresh('Y2.cs')).refs);

    // Delete it: the edge goes.
    await fs.rm(abs('Y2.cs'));
    await vi.waitFor(async () => expect(await dependencies('X.cs')).toEqual([]), timeout);
    expect(await dependencies('X.cs')).toEqual((await fresh('X.cs')).deps);
  }, 60_000);
});
