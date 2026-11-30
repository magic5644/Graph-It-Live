import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewCache } from '@/analyzer/cache/ReviewCache';
import { CliProgress } from '@/cli/progress';
import { run } from '@/cli/commands/reviewPr';
import type { CliRuntime } from '@/cli/runtime';
import type { GraphProvider } from '@/extension/GraphProvider';
import type { VsCodeLogger } from '@/extension/extensionLogger';
import { LmToolsService } from '@/extension/services/LmToolsService';
import { workerState } from '@/mcp/shared/state';

const { tools, settings } = vi.hoisted(() => ({
  tools: new Map<string, { invoke: (...args: unknown[]) => Promise<unknown> }>(),
  settings: { excludeNodeModules: true },
}));

vi.mock('vscode', () => {
  class LanguageModelTextPart {
    constructor(public readonly value: string) {}
  }
  class LanguageModelToolResult {
    constructor(public readonly content: LanguageModelTextPart[]) {}
  }
  return {
    lm: { registerTool: (name: string, handler: { invoke: (...args: unknown[]) => Promise<unknown> }) => { tools.set(name, handler); return { dispose: () => undefined }; } },
    workspace: { getConfiguration: () => ({ get: (key: string, fallback: unknown) => (key === 'excludeNodeModules' ? settings.excludeNodeModules : fallback) }) },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError: class extends Error {},
  };
});

/** The VS Code LM tool reads and writes the review cache the CLI and MCP server share (#840). */
describe('review_pr LM tool review cache', () => {
  let workspace: string;
  const git = (...args: string[]): void => { execFileSync('git', args, { cwd: workspace, stdio: 'pipe' }); };
  const spider = {
    getSymbolDependents: vi.fn(async () => []),
    getSymbolGraph: vi.fn(async () => ({ symbols: [], dependencies: [] })),
    findUnusedSymbols: vi.fn(async () => []),
    getIndexStatus: () => ({ state: 'complete' }),
    validateReverseIndex: vi.fn(async () => ({ isValid: true, staleFiles: [] as string[], stalePercentage: 0, missingFiles: [] as string[] })),
  };

  const invoke = async (input: Record<string, unknown>): Promise<unknown> => {
    const provider = { getSpiderForLmTools: () => spider, getWorkspaceRoot: () => workspace } as unknown as GraphProvider;
    const logger = { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as VsCodeLogger;
    new LmToolsService({ provider, logger }).registerAll();
    const result = await tools.get('graph-it-live_review_pr')?.invoke({ input: { response_format: 'json', ...input } }, {});
    return JSON.parse((result as { content: Array<{ value: string }> }).content[0].value);
  };

  const cliReview = async (): Promise<unknown> => {
    workerState.spider = spider as never;
    workerState.parser = {} as never;
    workerState.resolver = {} as never;
    workerState.config = { rootDir: workspace, excludeNodeModules: true, maxDepth: 3 };
    workerState.isReady = true;
    const runtime = { workspaceRoot: workspace, cacheEnabled: true, init: async () => undefined, assertProjectRoot: () => undefined, ensureIndexed: async () => ({}), progress: new CliProgress(false) };
    return JSON.parse(await run(['--base', 'main'], runtime as unknown as CliRuntime, 'json'));
  };

  beforeEach(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lm-review-cache-')));
    git('init', '--initial-branch=main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.mkdirSync(path.join(workspace, 'src'));
    fs.writeFileSync(path.join(workspace, 'src', 'api.ts'), 'export function greet(name: string): string { return name; }\n');
    git('add', '.');
    git('commit', '-m', 'base');
    fs.writeFileSync(path.join(workspace, 'src', 'api.ts'), 'export function greet(name: string, formal: boolean): string { return name; }\n');
    spider.getSymbolGraph.mockClear();
    settings.excludeNodeModules = true;
  });

  afterEach(() => {
    workerState.reset();
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  it('answers from a review the CLI wrote, with the same result', async () => {
    const fromCli = await cliReview();
    spider.getSymbolGraph.mockClear();

    expect(await invoke({ baseRef: 'main' })).toEqual(fromCli);
    expect(spider.getSymbolGraph).not.toHaveBeenCalled();
  });

  it('writes a review the CLI then reads', async () => {
    const fromLm = await invoke({ baseRef: 'main' });
    expect(fs.readdirSync(ReviewCache.dirFor(workspace))).toHaveLength(1);
    spider.getSymbolGraph.mockClear();

    expect(await cliReview()).toEqual(fromLm);
    expect(spider.getSymbolGraph).not.toHaveBeenCalled();
  });

  it('reviews again when the excludeNodeModules setting differs from the one cached', async () => {
    await cliReview();
    settings.excludeNodeModules = false;
    spider.getSymbolGraph.mockClear();

    await invoke({ baseRef: 'main' });

    expect(spider.getSymbolGraph).toHaveBeenCalled();
  });
});
