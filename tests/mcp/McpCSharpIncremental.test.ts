import * as fs from 'node:fs/promises';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LanguageService } from '@/analyzer/LanguageService';
import { SpiderBuilder } from '@/analyzer/SpiderBuilder';
import { workerState } from '@/mcp/shared/state';
import { invokeTool } from '@/mcp/worker/invokeTool';
import { executeAnalyzeDependencies } from '@/mcp/tools/analysis';
import { executeCrawlDependencyGraph, executeFindReferencingFiles } from '@/mcp/tools/graph';
import { executeGetIndexStatus } from '@/mcp/tools/workspace';
import { setupFileWatcher, stopFileWatcher } from '@/mcp/worker/fileWatcher';
import { normalizePath } from '@/shared/path';
import { fixturePath, writeFiles } from '../analyzer/csharpHarness';

/** Edits seen through the MCP tools equal a fresh rebuild, without querying the edited file first (#886 S15). */
describe('MCP C# incremental edges (#886)', () => {
  const timeout = { timeout: 10_000 };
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

  /** Copies `csharp-types/<name>` to a temp workspace, indexes it and starts the watcher. */
  async function start(name: string, extra: Record<string, string> = {}): Promise<void> {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'graph-it-mcp-cs-')));
    await fs.cp(fixturePath(name), root, { recursive: true });
    writeFiles(root, extra);
    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50, extensionPath: process.cwd() };
    workerState.spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    await workerState.spider.buildFullIndex();
    // Tools only check that these exist: the C# path never reads them.
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.isReady = true;
    setupFileWatcher(() => undefined);
    await once(workerState.fileWatcher!, 'ready');
  }

  beforeEach(() => start('same-namespace'), 20_000);

  async function afterEachCleanup(): Promise<void> {
    await stopFileWatcher();
    await workerState.spider?.dispose();
    workerState.reset();
    LanguageService.releaseWorkspace(root);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  afterEach(afterEachCleanup, 20_000);

  it('AC15.1 follows an edit, a rename, a delete and a create like a fresh rebuild', async () => {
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

  it('AC15.1 follows a file rename, a created declaration and a delete on the incremental fixture, like a fresh rebuild', async () => {
    await afterEachCleanup();
    await start('incremental');
    expect(await referencers('Models/User.cs')).toEqual(['Services/Svc.cs']);

    // Rename the file only: the type keeps its name, the edge follows the new path.
    await fs.rename(abs('Models/User.cs'), abs('Models/Person.cs'));
    await vi.waitFor(async () => expect(await referencers('Models/Person.cs')).toEqual(['Services/Svc.cs']), timeout);
    expect(await referencers('Models/Person.cs')).toEqual((await fresh('Models/Person.cs')).refs);

    // A new file declares the name Svc used as external.
    await fs.mkdir(abs('Widgets'), { recursive: true });
    await fs.writeFile(abs('Widgets/Widget.cs'), 'namespace App.Services;\npublic class Widget { }\n');
    await vi.waitFor(async () => expect(await referencers('Widgets/Widget.cs')).toEqual(['Services/Svc.cs']), timeout);

    // Delete the declaring file: the edge goes.
    await fs.rm(abs('Widgets/Widget.cs'));
    await vi.waitFor(async () => expect(await dependencies('Services/Svc.cs')).toEqual(['Person.cs']), timeout);
    expect(await dependencies('Services/Svc.cs')).toEqual((await fresh('Services/Svc.cs')).deps);
  }, 60_000);

  it('AC15.2 get_index_status shows an ambiguous name when a namesake appears and drops it when it goes', async () => {
    await afterEachCleanup();
    await start('incremental');
    const unresolved = async () => (await executeGetIndexStatus()).unresolvedImports as { ambiguousCount?: number; ambiguousExamples?: Array<{ file: string; name: string }> } | undefined;
    const ambiguousCount = async () => (await unresolved())?.ambiguousCount ?? 0;
    expect(await ambiguousCount()).toBe(0);

    await fs.mkdir(abs('Models2'), { recursive: true });
    await fs.writeFile(abs('Models2/User.cs'), 'namespace App.Models;\npublic class User { }\n');
    await vi.waitFor(async () => expect(await ambiguousCount()).toBeGreaterThan(0), timeout);
    const examples = (await unresolved())?.ambiguousExamples ?? [];
    expect(examples[0]).toMatchObject({ file: 'Services/Svc.cs', name: 'User' });
    await vi.waitFor(async () => expect(await referencers('Models/User.cs')).toEqual([]), timeout);

    await fs.rm(abs('Models2/User.cs'));
    await vi.waitFor(async () => expect(await ambiguousCount()).toBe(0), timeout);
    // The report follows the declarations at once; the edge follows the re-analysis of the user.
    await vi.waitFor(async () => expect(await referencers('Models/User.cs')).toEqual(['Services/Svc.cs']), timeout);
  }, 60_000);

  it('AC12.2 returns the module and the line of the first use on both tools', async () => {
    const refs = (await executeFindReferencingFiles({ targetPath: abs('Y.cs') })).referencingFiles;
    expect(refs).toMatchObject([{ relativePath: 'X.cs', module: 'A.B.Y', line: 1 }]);
    const deps = (await executeAnalyzeDependencies({ filePath: abs('X.cs') })).dependencies;
    expect(deps).toMatchObject([{ relativePath: 'Y.cs', module: 'A.B.Y', line: 1 }]);
  });

  it('AC19.1 answers an unknown file and a file outside the workspace with the tool errors', async () => {
    const messages: unknown[] = [];
    const call = (filePath: string) => invokeTool('req', 'analyze_dependencies', { filePath }, (message) => messages.push(message));

    await call(abs('Missing.cs'));
    await call(__filename);

    expect(messages).toMatchObject([
      { type: 'error', error: expect.stringMatching(/File not found: .*Missing\.cs/) },
      { type: 'error', code: 'SECURITY_ERROR', error: expect.stringMatching(/outside workspace/) },
    ]);
  });

  it('AC19.2 and AC18.5 parse a syntax error tolerantly, refuse a binary file, and name it in the index status', async () => {
    await afterEachCleanup();
    await start('broken', { 'Bin.cs': 'MZ\0\0garbage' });

    expect(await dependencies('Syn.cs')).toEqual(['B.cs', 'C.cs']);
    await expect(executeAnalyzeDependencies({ filePath: abs('Bin.cs') })).rejects.toThrow(/Bin\.cs is binary/);
    await expect(executeCrawlDependencyGraph({ entryFile: abs('Bin.cs') })).rejects.toThrow(/Bin\.cs was skipped/);
    const status = await executeGetIndexStatus();
    expect(status.skippedFiles).toMatchObject({ count: 1, files: [{ file: 'Bin.cs' }] });
    expect(status.skippedFiles?.warning).toContain('Bin.cs');
    expect(await dependencies('A.cs')).toEqual(['B.cs']);
  }, 60_000);

  it('AC18.6 reports no edge and no skipped file for .cs files declaring no type', async () => {
    await afterEachCleanup();
    await start('no-declarations');
    expect(await dependencies('Program.cs')).toEqual([]);
    expect((await executeGetIndexStatus()).skippedFiles).toBeUndefined();
  }, 60_000);
});
