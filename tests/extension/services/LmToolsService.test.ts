import { reportUnresolvedImports } from '@/analyzer/utils/unresolvedImports';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { GraphProvider } from '../../../src/extension/GraphProvider';
import type { VsCodeLogger } from '../../../src/extension/extensionLogger';
import { LmToolsService } from '../../../src/extension/services/LmToolsService';
import { SpiderError, SpiderErrorCode } from '@/analyzer/types';

// ─── Shared mock state (vi.hoisted ensures it's accessible inside vi.mock factories) ──

const { registeredTools, registerToolFn } = vi.hoisted(() => {
  const registeredTools = new Map<string, { invoke: (...args: unknown[]) => Promise<unknown> }>();
  const registerToolFn = vi.fn(
    (name: string, handler: { invoke: (...args: unknown[]) => Promise<unknown> }) => {
      registeredTools.set(name, handler);
      return { dispose: vi.fn() };
    },
  );
  return { registeredTools, registerToolFn };
});

const executeGraphContextWithIndexes = vi.hoisted(() => vi.fn());
const exportArchitectureDiagram = vi.hoisted(() => vi.fn());
const queryCallGraphInDb = vi.hoisted(() => vi.fn());
const crawlDependencyGraph = vi.hoisted(() => vi.fn());
const { signatureCtor, reviewAnalyze, reviewGateCtor, queryEngineQuery, queryEngineCtor } = vi.hoisted(() => ({
  reviewAnalyze: vi.fn(),
  reviewGateCtor: vi.fn(),
  signatureCtor: vi.fn(),
  queryEngineQuery: vi.fn(),
  queryEngineCtor: vi.fn(),
}));

// ─── vscode mock ──────────────────────────────────────────────────────────────

const projectFileExists = vi.hoisted(() => ({ value: true }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  // Only the project-file existence check is faked: /workspace/*.sln does not exist on disk.
  return { ...actual, existsSync: (file: string) => (/\.(sln|csproj)$/i.test(String(file)) && /^(?:[a-z]:)?[/\\]workspace[/\\]/i.test(file) ? projectFileExists.value : actual.existsSync(file)) };
});
vi.mock('vscode', () => {
  class LanguageModelTextPart {
    constructor(public readonly value: string) {}
  }

  class LanguageModelToolResult {
    constructor(public readonly content: LanguageModelTextPart[]) {}
    get parts(): LanguageModelTextPart[] {
      return this.content;
    }
  }

  class CancellationError extends Error {}

  return {
    lm: {
      registerTool: registerToolFn,
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
      getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
    },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError,
  };
});

// ─── Dynamic-import mocks ─────────────────────────────────────────────────────

vi.mock('@/analyzer/SignatureAnalyzer', () => ({
  SignatureAnalyzer: class {
    constructor(rootDir?: string) {
      signatureCtor(rootDir);
    }
    analyzeBreakingChanges(_file: string, _old: string, _new: string, symbolName?: string) {
      if (symbolName && symbolName !== 'myFn') {
        throw new Error(`Symbol '${symbolName}' not found in oldContent or newContent.`);
      }
      return [
        {
          symbolName: 'myFn',
          breakingChanges: [{ type: 'parameter_added', description: 'param x added' }],
          nonBreakingChanges: [{ type: 'doc_comment', description: 'updated JSDoc' }],
        },
      ];
    }
  },
}));

const { readCurrentFile, initCSharpSignatures } = vi.hoisted(() => ({
  readCurrentFile: vi.fn(),
  initCSharpSignatures: vi.fn(),
}));
vi.mock('@/analyzer/utils/currentFile', () => ({ readCurrentFile }));
vi.mock('@/analyzer/languages/csharpSignatureParser', () => ({
  initCSharpSignatures,
  INIT_FAILED: 'Failed to initialize C# WASM parser: language files could not be loaded',
}));

vi.mock('@/analyzer/ReviewGateAnalyzer', () => ({
  ReviewGateAnalyzer: class {
    constructor(...args: unknown[]) {
      reviewGateCtor(...args);
    }
    async analyzeWithDelta(params: unknown) {
      return { result: await reviewAnalyze(params) };
    }
  },
}));

vi.mock('@/analyzer/QueryEngine', () => ({
  QueryEngine: class {
    constructor(...args: unknown[]) {
      queryEngineCtor(...args);
    }
    query(request: unknown) {
      return queryEngineQuery(request);
    }
  },
}));

vi.mock('@/shared/path', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/shared/path')>(),
  normalizePath: (p: string) => p.replaceAll('\\', '/'),
  normalizePathForComparison: (p: string) => p.replaceAll('\\', '/').replace(/\/$/u, ''),
}));

vi.mock('../../../src/mcp/tools/graphContext.js', () => ({ executeGraphContextWithIndexes }));
vi.mock('../../../src/mcp/tools/architecture.js', () => ({ exportArchitectureDiagram }));
vi.mock('../../../src/mcp/tools/callgraph.js', () => ({ queryCallGraphInDb }));
vi.mock('../../../src/mcp/tools/graph.js', () => ({ crawlDependencyGraph }));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn().mockRejectedValue(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })),
  stat: vi.fn().mockResolvedValue({ isFile: () => true, size: 64 }),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

import * as fsPromises from 'node:fs/promises';
import * as vscode from 'vscode';

/** A call graph service whose freshened index is the one it holds (ensureFreshForQuery, #867). */
function liveIndex(indexer: unknown) {
  const getCallGraphIndexerForLmTools = vi.fn().mockReturnValue(indexer);
  return { getCallGraphIndexerForLmTools, ensureFreshForQuery: vi.fn(async () => getCallGraphIndexerForLmTools()) };
}

function createLogger(): VsCodeLogger {
  return {
    error: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    setLevel: vi.fn(),
    level: 'info',
    show: vi.fn(),
  } as unknown as VsCodeLogger;
}

function createProvider(overrides: Partial<{
  spider: unknown;
  callGraphService: unknown;
}> = {}): GraphProvider {
  const spider = overrides.spider ?? {
    resolveModuleSpecifier: vi.fn().mockResolvedValue(null),
    findReferencingFiles: vi.fn().mockResolvedValue([]),
    findReferencingFilesThroughBarrels: vi.fn().mockResolvedValue([]),
    analyzeFileDependencies: vi.fn().mockResolvedValue({ imports: [], exports: [], language: 'typescript' }),
    crawlDependencyGraph: vi.fn().mockResolvedValue({ nodes: [], edges: [] }),
    getSymbolGraph: vi.fn().mockResolvedValue({ symbols: [], dependencies: [] }),
    findUnusedSymbols: vi.fn().mockResolvedValue([]),
    getSymbolCallers: vi.fn().mockResolvedValue([]),
    getImpactAnalysis: vi.fn().mockResolvedValue([]),
    getIndexStatus: vi.fn().mockResolvedValue({ totalFiles: 0, indexedFiles: 0 }),
    parseImports: vi.fn().mockResolvedValue({ imports: [] }),
    generateCodemap: vi.fn().mockResolvedValue(''),
    verifyDependencyUsage: vi.fn().mockResolvedValue(false),
    invalidateFile: vi.fn().mockReturnValue(false),
    clearCache: vi.fn(),
    buildFullIndex: vi.fn().mockResolvedValue(undefined),
    getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 0 } }),
    getSymbolDependents: vi.fn().mockResolvedValue([]),
    analyze: vi.fn().mockResolvedValue([]),
    analyzeFromIndex: vi.fn().mockResolvedValue([]),
    traceFunctionExecution: vi.fn().mockResolvedValue({ rootSymbol: { id: '', filePath: '', symbolName: '' }, callChain: [], visitedSymbols: [], maxDepthReached: false }),
  };

  // Every encoded result reads the index freshness.
  if (typeof spider === 'object' && spider !== null && !('getIndexStatus' in spider)) {
    Object.assign(spider, { getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }) });
  }

  return {
    getSpiderForLmTools: vi.fn().mockReturnValue(spider),
    getWorkspaceRoot: vi.fn(() => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath),
    getCallGraphViewServiceForLmTools: vi.fn().mockReturnValue(overrides.callGraphService ?? null),
  } as unknown as GraphProvider;
}

function makeOptions<T>(input: T): vscode.LanguageModelToolInvocationOptions<T> {
  return { input } as vscode.LanguageModelToolInvocationOptions<T>;
}

const fakeToken = {
  isCancellationRequested: false,
  onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })),
} as unknown as vscode.CancellationToken;

function parseResult(result: unknown): unknown {
  const parts = (result as { parts: { value: string }[] }).parts;
  return JSON.parse(parts[0].value);
}

/** Invokes a tool with `response_format: 'json'` so assertions read the raw payload. */
async function invokeTool<T>(name: string, input: T): Promise<unknown> {
  const handler = registeredTools.get(name);
  if (!handler) throw new Error(`Tool "${name}" not registered`);
  return parseResult(await handler.invoke(makeOptions({ response_format: 'json', ...input }), fakeToken));
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('LmToolsService', () => {
  let logger: VsCodeLogger;

  beforeEach(() => {
    logger = createLogger();
    registeredTools.clear();
    registerToolFn.mockClear();
    executeGraphContextWithIndexes.mockReset();
    queryCallGraphInDb.mockReset();
    crawlDependencyGraph.mockReset();
    readCurrentFile.mockReset();
    initCSharpSignatures.mockReset();
    vi.mocked(fsPromises.readFile).mockRejectedValue(
      Object.assign(new Error('ENOENT'), { code: 'ENOENT' }),
    );
  });

  // ─── registerAll ──────────────────────────────────────────────────────────

  describe('registerAll', () => {
    it('registers 26 tools and returns 26 disposables', () => {
      const provider = createProvider();
      const service = new LmToolsService({ provider, logger });
      const disposables = service.registerAll();

      expect(disposables).toHaveLength(26);
      expect(registerToolFn).toHaveBeenCalledTimes(26);
    });

    it('returns empty array when vscode.lm.registerTool is unavailable', () => {
      // Remove registerTool from the lm namespace
      const origRegisterTool = (vscode.lm as Record<string, unknown>).registerTool;
      delete (vscode.lm as Record<string, unknown>).registerTool;

      const provider = createProvider();
      const service = new LmToolsService({ provider, logger });
      const disposables = service.registerAll();

      expect(disposables).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not available'));

      // Restore
      (vscode.lm as Record<string, unknown>).registerTool = origRegisterTool;
    });

    it.each([
      'graph-it-live_resolve_module_path',
      'graph-it-live_analyze_breaking_changes',
      'graph-it-live_query_call_graph',
      'graph-it-live_scan_dead_code',
      'graph-it-live_graph_context',
      'graph-it-live_review_pr',
      'graph-it-live_query_natural_language',
      'graph-it-live_export_architecture_diagram',
    ])('registers %s', (toolName) => {
      const provider = createProvider();
      const service = new LmToolsService({ provider, logger });
      service.registerAll();
      expect(registeredTools.has(toolName)).toBe(true);
    });

    it('rejects a pre-cancelled invocation before running the tool', async () => {
      const provider = createProvider();
      new LmToolsService({ provider, logger }).registerAll();
      const handler = registeredTools.get('graph-it-live_get_index_status');
      const cancelledToken = {
        isCancellationRequested: true,
        onCancellationRequested: vi.fn(),
      } as unknown as vscode.CancellationToken;

      await expect(handler?.invoke(makeOptions({}), cancelledToken)).rejects.toBeInstanceOf(
        vscode.CancellationError,
      );
    });
  });

  // Regression test for #264: the VS Code index status reports what a narrow folder leaves out.
  it('reports out-of-root imports in get_index_status', async () => {
    const spider = {
      getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }),
      getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 0 } }),
      hasReverseIndex: vi.fn().mockReturnValue(true),
      getOutOfRootImports: vi.fn().mockReturnValue({ count: 2, examples: ['@core/x', '../../core/y'] }),
      getUnresolvedImports: vi.fn().mockResolvedValue(null),
      getSkippedFiles: vi.fn().mockReturnValue([]),
      getFilesOutsideProjects: vi.fn().mockReturnValue(undefined),
      workspaceRoot: '/no-such-dir/graph-it-264/apps/worker',
    };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    const result = await invokeTool('graph-it-live_get_index_status', {});

    expect(result).toMatchObject({
      state: 'complete',
      outOfRootImports: 2,
      outOfRootImportExamples: ['@core/x', '../../core/y'],
    });
    expect((result as { warning: string }).warning).toContain('2 imports resolve outside the workspace root');
  });

  // #774: the same report as the MCP tool and the CLI, from the same function.
  it('reports the imports resolving to no file in get_index_status', async () => {
    const workspaceRoot = '/no-such-dir/graph-it-774';
    const imports = [{ importer: `${workspaceRoot}/src/loader.ts`, specifier: './gen', reach: `${workspaceRoot}/src` }];
    const spider = {
      getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }),
      getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 0 } }),
      hasReverseIndex: vi.fn().mockReturnValue(true),
      getOutOfRootImports: vi.fn().mockReturnValue({ count: 0, examples: [] }),
      getUnresolvedImports: vi.fn().mockResolvedValue(imports),
      getSkippedFiles: vi.fn().mockReturnValue([]),
      getFilesOutsideProjects: vi.fn().mockReturnValue(undefined),
      workspaceRoot,
    };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    const result = await invokeTool('graph-it-live_get_index_status', {});

    expect((result as { unresolvedImports: unknown }).unresolvedImports).toEqual(reportUnresolvedImports(imports, workspaceRoot));
    expect(result).toMatchObject({ unresolvedImports: { count: 1, examples: [{ file: 'src/loader.ts', specifier: './gen' }] } });
  });

  it('reports the C# files outside any project in get_index_status, and no key without a .NET project (#898)', async () => {
    const report = { count: 1, examples: [{ file: 'Orphan.cs', reason: 'below no .csproj' }] };
    const spider = (outside: unknown) => ({
      getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }),
      getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 0 } }),
      hasReverseIndex: vi.fn().mockReturnValue(true),
      getOutOfRootImports: vi.fn().mockReturnValue({ count: 0, examples: [] }),
      getUnresolvedImports: vi.fn().mockResolvedValue(null),
      getSkippedFiles: vi.fn().mockReturnValue([]),
      getFilesOutsideProjects: vi.fn().mockReturnValue(outside),
      workspaceRoot: '/no-such-dir/graph-it-898',
    });
    new LmToolsService({ provider: createProvider({ spider: spider(report) }), logger }).registerAll();
    expect(await invokeTool('graph-it-live_get_index_status', {})).toMatchObject({ filesOutsideProjects: report });
  });

  it('reports the on-disk size of the shared cache files in get_index_status', async () => {
    const workspaceRoot = mkdtempSync(path.join(tmpdir(), 'graph-it-lm-cache-'));
    try {
      const cacheDir = path.join(workspaceRoot, '.graph-it', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(path.join(cacheDir, 'callgraph.db'), new Uint8Array(3));
      const spider = {
        getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }),
        getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 0 } }),
        hasReverseIndex: vi.fn().mockReturnValue(true),
        getOutOfRootImports: vi.fn().mockReturnValue({ count: 0, examples: [] }),
        getUnresolvedImports: vi.fn().mockResolvedValue(null),
        getSkippedFiles: vi.fn().mockReturnValue([]),
        getFilesOutsideProjects: vi.fn().mockReturnValue(undefined),
        workspaceRoot,
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_get_index_status', {});

      expect(result).toMatchObject({ cacheFiles: { reverseIndexBytes: 0, callGraphBytes: 3, symbolsBytes: 0 } });
    } finally {
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it('reports out-of-root imports as unknown when the reverse index is off', async () => {
    const spider = {
      getIndexStatus: vi.fn().mockReturnValue({ state: 'idle' }),
      getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 0 } }),
      hasReverseIndex: vi.fn().mockReturnValue(false),
      getOutOfRootImports: vi.fn().mockReturnValue(null),
      getUnresolvedImports: vi.fn().mockResolvedValue(null),
      getSkippedFiles: vi.fn().mockReturnValue([]),
      getFilesOutsideProjects: vi.fn().mockReturnValue(undefined),
      workspaceRoot: '/no-such-dir/graph-it-264',
    };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    const result = await invokeTool('graph-it-live_get_index_status', {});

    expect(result).not.toHaveProperty('outOfRootImports');
    expect(result).toMatchObject({ unresolvedImports: { tracked: false } });
    expect((result as { warning: string }).warning).toContain('enableBackgroundIndexing');
  });

  it('registers graph context against the live graph index', async () => {
    executeGraphContextWithIndexes.mockResolvedValueOnce({ mode: 'search', nodes: [], edges: [] });
    const spider = createProvider().getSpiderForLmTools();
    const callGraphService = { ...liveIndex({ getDb: vi.fn() }) };
    const provider = createProvider({ spider, callGraphService });
    new LmToolsService({ provider, logger }).registerAll();
    const result = await invokeTool('graph-it-live_graph_context', { question: 'where is auth?' });
    expect(result).toEqual({ mode: 'search', nodes: [], edges: [] });
    expect(executeGraphContextWithIndexes).toHaveBeenCalledWith(
      { question: 'where is auth?', response_format: 'json' },
      expect.objectContaining({ rootDir: '/workspace', spider }),
      expect.any(AbortSignal),
    );
  });

  it('cancels graph context while retrieval is running', async () => {
    let cancel: (() => void) | undefined;
    const dispose = vi.fn();
    const token = {
      isCancellationRequested: false,
      onCancellationRequested: vi.fn((listener: () => void) => {
        cancel = listener;
        return { dispose };
      }),
    } as unknown as vscode.CancellationToken;
    executeGraphContextWithIndexes.mockImplementationOnce(
      (_input, _indexes, signal?: AbortSignal) => new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          reject(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
        }, { once: true });
      }),
    );
    const callGraphService = {
      ...liveIndex({ getDb: vi.fn() }),
    };
    new LmToolsService({
      provider: createProvider({ callGraphService }),
      logger,
    }).registerAll();
    const handler = registeredTools.get('graph-it-live_graph_context');

    const invocation = handler?.invoke(makeOptions({ question: 'where is auth?' }), token);
    await vi.waitFor(() => expect(executeGraphContextWithIndexes).toHaveBeenCalled());
    cancel?.();

    await expect(invocation).rejects.toBeInstanceOf(vscode.CancellationError);
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('advertises the full graph context request schema', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    ) as {
      contributes: {
        languageModelTools: Array<{
          name: string;
          inputSchema: {
            properties: Record<string, {
              type: string;
              items?: { properties?: Record<string, unknown> };
              properties?: Record<string, unknown>;
            }>;
          };
        }>;
      };
    };
    const tool = manifest.contributes.languageModelTools.find(
      ({ name }) => name === 'graph-it-live_graph_context',
    );

    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining([
      'question',
      'seeds',
      'mode',
      'from',
      'to',
      'relations',
      'scope',
      'depth',
      'maxNodes',
      'tokenBudget',
      'directed',
      'cursor',
      'response_format',
    ]));
    expect(tool?.inputSchema.properties.seeds.items?.properties).toMatchObject({
      id: { type: 'string' },
      filePath: { type: 'string' },
      symbolName: { type: 'string' },
      label: { type: 'string' },
    });
    expect(tool?.inputSchema.properties.from.properties).toEqual(
      tool?.inputSchema.properties.seeds.items?.properties,
    );
    expect(tool?.inputSchema.properties.to.properties).toEqual(
      tool?.inputSchema.properties.seeds.items?.properties,
    );
  });

  // ─── review_pr ────────────────────────────────────────────────────────────

  describe('review_pr', () => {
    const TOOL = 'graph-it-live_review_pr';

    beforeEach(() => {
      reviewAnalyze.mockReset();
      reviewGateCtor.mockReset();
    });

    it('reviews the diff against the workspace root and the live spider', async () => {
      reviewAnalyze.mockResolvedValueOnce({ baseRef: 'main', risk: 'low', score: 0, changedFiles: ['/workspace/src/a.ts'] });
      const provider = createProvider();
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, { baseRef: 'main', maxFiles: 10 });

      expect(reviewGateCtor).toHaveBeenCalledWith('/workspace', expect.objectContaining({
        getSymbolDependents: expect.any(Function),
        findFileCycles: expect.any(Function),
      }), undefined, undefined);
      expect(reviewAnalyze).toHaveBeenCalledWith({ baseRef: 'main', maxFiles: 10 });
      expect(result).toEqual({ baseRef: 'main', risk: 'low', score: 0, changedFiles: ['src/a.ts'] });
    });

    it('rejects input that fails the MCP schema without running git', async () => {
      new LmToolsService({ provider: createProvider(), logger }).registerAll();

      const result = await invokeTool(TOOL, { baseRef: 'main', maxDepth: 99 }) as { error: string };

      expect(result.error).toContain('maxDepth');
      expect(reviewAnalyze).not.toHaveBeenCalled();
    });

    it('returns an error when the dependency index is not ready', async () => {
      const provider = createProvider();
      vi.mocked(provider.getSpiderForLmTools).mockReturnValue(undefined);
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, { baseRef: 'main' }) as { error: string };

      expect(result.error).toContain('not initialized');
    });

    it('returns the analyzer error as a tool error', async () => {
      reviewAnalyze.mockRejectedValueOnce(new Error('baseRef must be a Git ref that does not start with "-"'));
      new LmToolsService({ provider: createProvider(), logger }).registerAll();

      const result = await invokeTool(TOOL, { baseRef: '--output=x' }) as { error: string };

      expect(result.error).toContain('baseRef');
    });
  });

  // ─── export_architecture_diagram ─────────────────────────────────────────

  describe('export_architecture_diagram', () => {
    const TOOL = 'graph-it-live_export_architecture_diagram';

    beforeEach(() => {
      exportArchitectureDiagram.mockReset();
    });

    it('draws the diagram of the first workspace folder through the live spider', async () => {
      exportArchitectureDiagram.mockResolvedValueOnce({ format: 'svg', counts: '2 units', markup: '<svg />' });
      const provider = createProvider();
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, { folder: 'src', rules: true });

      expect(exportArchitectureDiagram).toHaveBeenCalledWith('/workspace', expect.any(Function), { folder: 'src', rules: true }, expect.any(AbortSignal), expect.any(Function));
      // The chat's cancellation aborts the analysis.
      const onCancel = vi.mocked(fakeToken.onCancellationRequested).mock.calls.at(-1)?.[0] as () => void;
      const signal = exportArchitectureDiagram.mock.calls[0][3] as AbortSignal;
      expect(signal.aborted).toBe(false);
      onCancel();
      expect(signal.aborted).toBe(true);
      const analyze = exportArchitectureDiagram.mock.calls[0][1] as (file: string) => Promise<unknown>;
      await analyze('/workspace/src/a.ts');
      // Unchanged files come from the index: a warm diagram re-parses nothing (#774).
      expect(vi.mocked(provider.getSpiderForLmTools)()?.analyzeFromIndex).toHaveBeenCalledWith('/workspace/src/a.ts');
      expect(result).toEqual({ format: 'svg', counts: '2 units', markup: '<svg />' });
    });

    it('reads a flow from the Call Graph panel index and parser, and fails as query_call_graph without an index', async () => {
      const db = { exec: vi.fn() };
      const extractor = { parseTree: vi.fn() };
      const callGraphService = {
        ...liveIndex({ getDb: () => db }),
        getGraphExtractorForLmTools: vi.fn().mockReturnValue(extractor),
      };
      const provider = createProvider({ callGraphService });
      new LmToolsService({ provider, logger }).registerAll();
      exportArchitectureDiagram.mockResolvedValueOnce({ format: 'svg', counts: '2 steps', markup: '<svg />' });
      const input = { view: 'flow', filePath: 'src/a.ts', symbolName: 'run', startLine: 3, maxSteps: 4 };
      expect(await invokeTool(TOOL, input)).toEqual({ format: 'svg', counts: '2 steps', markup: '<svg />' });
      expect(exportArchitectureDiagram).toHaveBeenCalledWith('/workspace', expect.any(Function), input, expect.any(AbortSignal), expect.any(Function));
      const flow = exportArchitectureDiagram.mock.calls[0][4] as () => Promise<unknown>;
      await expect(flow()).resolves.toEqual({ db, extractor });
      expect(callGraphService.getGraphExtractorForLmTools).toHaveBeenCalledWith('/workspace');

      callGraphService.getCallGraphIndexerForLmTools.mockReturnValue(null);
      await expect(flow()).rejects.toThrow('Call graph index not available. Open the Call Graph panel (graph-it-live.showCallGraph) first to build the index.');
      vi.mocked(provider.getCallGraphViewServiceForLmTools).mockReturnValue(null);
      await expect(flow()).rejects.toThrow('Call graph index not available');
    });

    it('rejects a flow without its symbol, or with a level parameter, before drawing', async () => {
      new LmToolsService({ provider: createProvider(), logger }).registerAll();
      expect(await invokeTool(TOOL, { view: 'flow', filePath: 'src/a.ts' })).toEqual({ error: expect.stringContaining('pass symbolName') });
      expect(await invokeTool(TOOL, { view: 'flow', filePath: 'src/a.ts', symbolName: 'run', folder: 'src' }))
        .toEqual({ error: expect.stringContaining('folder applies to view units, folder or matrix, not flow') });
      expect(exportArchitectureDiagram).not.toHaveBeenCalled();
    });

    it('rejects input that fails the MCP schema, an absolute output among them, without drawing', async () => {
      new LmToolsService({ provider: createProvider(), logger }).registerAll();

      expect(await invokeTool(TOOL, { view: 'folder' })).toEqual({ error: expect.stringContaining('pass folder') });
      expect(await invokeTool(TOOL, { output: '/etc/diagram.svg' })).toEqual({ error: expect.stringContaining('relative to the workspace') });
      expect(exportArchitectureDiagram).not.toHaveBeenCalled();
    });

    it('returns an error when the dependency index is not ready, or the export fails', async () => {
      const provider = createProvider();
      new LmToolsService({ provider, logger }).registerAll();
      exportArchitectureDiagram.mockRejectedValueOnce(new Error('File path is outside workspace: ../x.svg'));
      expect(await invokeTool(TOOL, { output: '../x.svg' })).toEqual({ error: 'File path is outside workspace: ../x.svg' });

      vi.mocked(provider.getSpiderForLmTools).mockReturnValue(undefined);
      expect(await invokeTool(TOOL, {})).toEqual({ error: expect.stringContaining('not initialized') });
    });
  });

  // ─── query_natural_language ───────────────────────────────────────────────

  describe('query_natural_language', () => {
    const TOOL = 'graph-it-live_query_natural_language';
    const db = { exec: vi.fn() };
    const callGraphService = { ...liveIndex({ getDb: () => db }) };

    beforeEach(() => {
      queryEngineQuery.mockReset();
      queryEngineCtor.mockReset();
    });

    it('queries the live call graph without an LLM client and returns JSON', async () => {
      queryEngineQuery.mockResolvedValueOnce({
        question: 'where is auth?', extractedKeywords: ['auth'], nodeCount: 1, edgeCount: 0,
        nodes: [{ id: 'n1', name: 'login', type: 'function', path: '/workspace/src/auth.ts' }],
        edges: [], meta: { truncated: false }, json: 'unused',
      });
      // The fileFilter must match an indexed file (#769).
      db.exec.mockReturnValueOnce([{ columns: ['path'], values: [['/workspace/src/auth.ts']] }]);
      new LmToolsService({ provider: createProvider({ callGraphService }), logger }).registerAll();

      const result = await invokeTool(TOOL, { question: 'where is auth?', fileFilter: 'src/**' });

      expect(queryEngineCtor).toHaveBeenCalledWith(db, null);
      expect(queryEngineQuery).toHaveBeenCalledWith({
        question: 'where is auth?', workspaceRoot: '/workspace', depth: 2, tokenBudget: 4000,
        fileFilter: 'src/**', outputFormat: 'json',
      });
      expect(result).toEqual({
        question: 'where is auth?', extractedKeywords: ['auth'], nodeCount: 1, edgeCount: 0,
        nodes: [{ id: 'n1', name: 'login', type: 'function', path: 'src/auth.ts' }],
        edges: [], meta: { truncated: false },
      });
    });

    it('rejects an out-of-range depth', async () => {
      new LmToolsService({ provider: createProvider({ callGraphService }), logger }).registerAll();

      const result = await invokeTool(TOOL, { question: 'auth', depth: 50 }) as { error: string };

      expect(result.error).toContain('depth');
      expect(queryEngineQuery).not.toHaveBeenCalled();
    });

    it('returns an error until the call graph index exists', async () => {
      new LmToolsService({ provider: createProvider(), logger }).registerAll();

      const result = await invokeTool(TOOL, { question: 'auth' }) as { error: string };

      expect(result.error).toContain('Call graph index not available');
    });

    it('returns the query error as a tool error', async () => {
      queryEngineQuery.mockRejectedValueOnce(new Error('no such table: nodes_fts'));
      new LmToolsService({ provider: createProvider({ callGraphService }), logger }).registerAll();

      const result = await invokeTool(TOOL, { question: 'auth' }) as { error: string };

      expect(result.error).toBe('no such table: nodes_fts');
    });
  });

  // ─── resolve_module_path ──────────────────────────────────────────────────

  describe('resolve_module_path', () => {
    const TOOL = 'graph-it-live_resolve_module_path';

    beforeEach(() => {
      const provider = createProvider();
      const service = new LmToolsService({ provider, logger });
      service.registerAll();
    });

    it('returns error when spider is unavailable', async () => {
      // Re-register with no-spider provider
      registeredTools.clear();
      const provider = createProvider();
      (provider.getSpiderForLmTools as ReturnType<typeof vi.fn>).mockReturnValue(undefined);
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, { fromFile: '/workspace/src/a.ts', moduleSpecifier: './b' });
      expect(result).toMatchObject({ error: expect.stringContaining('No workspace') });
    });

    it('returns resolved: false when specifier does not resolve', async () => {
      registeredTools.clear();
      const spider = { resolveModuleSpecifier: vi.fn().mockResolvedValue(null) };
      const provider = createProvider({ spider });
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, {
        fromFile: '/workspace/src/a.ts',
        moduleSpecifier: './nonexistent',
      }) as Record<string, unknown>;

      expect(result.resolved).toBe(false);
      expect(result.resolvedPath).toBeNull();
      expect(result.resolvedRelativePath).toBeNull();
    });

    it('rejects a source path outside every open workspace', async () => {
      const handler = registeredTools.get(TOOL);
      expect(handler).toBeDefined();

      await expect(handler?.invoke(
        makeOptions({ fromFile: '/private/secret.ts', moduleSpecifier: './b' }),
        fakeToken,
      )).rejects.toThrow('inside an open workspace');
    });

    it('returns resolved: true with relative path when specifier resolves', async () => {
      registeredTools.clear();
      const spider = {
        resolveModuleSpecifier: vi.fn().mockResolvedValue('/workspace/src/b.ts'),
      };
      const provider = createProvider({ spider });
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, {
        fromFile: '/workspace/src/a.ts',
        moduleSpecifier: './b',
      }) as Record<string, unknown>;

      expect(result.resolved).toBe(true);
      expect(result.resolvedPath).toBe('src/b.ts');
      expect(result.resolvedRelativePath).toBe('src/b.ts');
    });

    it('returns error when spider throws', async () => {
      registeredTools.clear();
      const spider = {
        resolveModuleSpecifier: vi.fn().mockRejectedValue(new Error('parse error')),
      };
      const provider = createProvider({ spider });
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, {
        fromFile: '/workspace/src/a.ts',
        moduleSpecifier: './b',
      }) as Record<string, unknown>;

      expect(result).toMatchObject({ error: 'parse error' });
    });
  });

  // ─── analyze_breaking_changes ─────────────────────────────────────────────

  describe('analyze_breaking_changes', () => {
    const TOOL = 'graph-it-live_analyze_breaking_changes';

    beforeEach(() => {
      const provider = createProvider();
      new LmToolsService({ provider, logger, extensionPath: '/ext' }).registerAll();
    });

    it('returns breaking changes when both oldContent and newContent provided', async () => {
      const result = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts',
        oldContent: 'export function myFn() {}',
        newContent: 'export function myFn(x: string) {}',
      }) as Record<string, unknown>;

      expect(result.hasBreakingChanges).toBe(true);
      expect(result.breakingChangesCount).toBe(1);
      expect(result.breakingChanges).toHaveLength(1);
      expect(result.nonBreakingChanges).toHaveLength(1);
    });

    it('passes symbolName to the analyzer and surfaces an unknown symbol as an error', async () => {
      // The mock returns results for 'myFn' only
      const resultMatching = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts',
        oldContent: 'export function myFn() {}',
        newContent: 'export function myFn(x: string) {}',
        symbolName: 'myFn',
      }) as Record<string, unknown>;

      expect(resultMatching.symbolName).toBe('myFn');
      expect(resultMatching.breakingChangesCount).toBe(1);

      const resultNonMatching = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts',
        oldContent: 'export function other() {}',
        newContent: 'export function other(x: string) {}',
        symbolName: 'other',
      }) as Record<string, unknown>;

      // An unknown symbol is an error, never an empty "safe" result (#260)
      expect(resultNonMatching).toMatchObject({ error: expect.stringContaining("Symbol 'other' not found") });
    });

    it('returns the fixed read errors as they are, without rewrapping or an absolute path', async () => {
      for (const message of [
        'Cannot read current file: src/missing.ts',
        'File too large to compare: src/big.ts is above 1 MiB.',
        'Cannot compare src/link.ts: not a regular file.',
      ]) {
        readCurrentFile.mockImplementationOnce(() => { throw new Error(message); });
        const result = await invokeTool(TOOL, {
          filePath: '/workspace/src/x.ts',
          oldContent: 'export function myFn() {}',
        }) as Record<string, unknown>;
        expect(result).toEqual({ error: message });
      }
    });

    it('analyzes an empty newContent instead of reading the file on disk (#223)', async () => {
      readCurrentFile.mockClear();

      const result = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts',
        oldContent: 'export function myFn() {}',
        newContent: '',
      }) as Record<string, unknown>;

      expect(result).not.toHaveProperty('error');
      expect(readCurrentFile).not.toHaveBeenCalled();
    });

    it('reads current file content, bounded and from the workspace root, when newContent is not provided', async () => {
      readCurrentFile.mockReturnValueOnce('export function myFn(x: string) {}');

      const result = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts',
        oldContent: 'export function myFn() {}',
      }) as Record<string, unknown>;

      expect(result.hasBreakingChanges).toBe(true);
      expect(readCurrentFile).toHaveBeenCalledWith(path.resolve('/workspace/src/a.ts'), expect.any(String));
      expect(initCSharpSignatures).not.toHaveBeenCalled();
    });

    it('initializes the C# grammar before a .cs comparison', async () => {
      initCSharpSignatures.mockResolvedValueOnce(undefined);
      const result = await invokeTool(TOOL, {
        filePath: '/workspace/Models/User.cs',
        oldContent: 'class A {}',
        newContent: 'class A {}',
      }) as Record<string, unknown>;

      expect(initCSharpSignatures).toHaveBeenCalledTimes(1);
      expect(result.hasBreakingChanges).toBe(true);
    });

    it('builds the analyzer with the workspace root, so a C# limit message names a workspace-relative path (5.5)', async () => {
      signatureCtor.mockClear();
      initCSharpSignatures.mockResolvedValueOnce(undefined);
      await invokeTool(TOOL, { filePath: '/workspace/Models/User.cs', oldContent: 'class A {}', newContent: 'class A {}' });
      expect(signatureCtor).toHaveBeenCalledWith('/workspace');
    });

    it('fails closed with the fixed init error for a .cs file when the extension path is unknown', async () => {
      registeredTools.clear();
      new LmToolsService({ provider: createProvider(), logger }).registerAll();
      const result = await invokeTool(TOOL, {
        filePath: '/workspace/Models/User.cs',
        oldContent: 'class A {}',
        newContent: 'class A {}',
      }) as { error: string };

      expect(result.error).toBe('Failed to initialize C# WASM parser: language files could not be loaded');
      expect(initCSharpSignatures).not.toHaveBeenCalled();
    });

    it('returns the fixed init failure message for a .cs file, without a path separator', async () => {
      const message = 'Failed to initialize C# WASM parser: language files could not be loaded';
      initCSharpSignatures.mockRejectedValueOnce(new Error(message));
      const result = await invokeTool(TOOL, {
        filePath: '/workspace/Models/User.cs',
        oldContent: 'class A {}',
        newContent: 'class A {}',
      }) as { error: string };

      expect(result.error).toBe(message);
      expect(result.error).not.toMatch(/[\\/]/);
    });
  });

  // ─── query_call_graph ─────────────────────────────────────────────────────

  // LM tool results are redacted to workspace-relative paths before reaching the model.
  describe('get_symbol_callers', () => {
    const TOOL = 'graph-it-live_get_symbol_callers';
    // `line` is the stored 0-based row; results show it 1-based.
    const edgeRow = (relation: string, line: number, name: string, file: string) =>
      ['src', 'sym1', relation, 0, line, name, file, 'helper', '/workspace/src/a.ts'];

    function callGraphService(callerRows: unknown[][]) {
      const exec = vi.fn()
        .mockReturnValueOnce([{ values: [['sym1']] }])
        .mockReturnValueOnce([{ values: callerRows }]);
      return {
        exec,
        service: { ...liveIndex({ getDb: () => ({ exec }) }) },
      };
    }

    it('returns one runtime entry per caller symbol from CALLS edges when the call graph is indexed', async () => {
      const { exec, service } = callGraphService([
        edgeRow('CALLS', 12, 'runB', '/workspace/src/b.ts'),
        edgeRow('CALLS', 30, 'runB', '/workspace/src/b.ts'),
        edgeRow('CALLS', 4, 'runC', '/workspace/src/c.ts'),
      ]);
      const spider = { getSymbolDependents: vi.fn() };
      new LmToolsService({ provider: createProvider({ spider, callGraphService: service }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper' }) as Record<string, unknown>;

      expect(exec.mock.calls[1][1]).toEqual(['sym1', 'CALLS', 'REFERENCES']);
      expect(spider.getSymbolDependents).not.toHaveBeenCalled();
      expect(result).toMatchObject({ source: 'call-graph', callerCount: 2, runtimeCallerCount: 2, typeOnlyCallerCount: 0, referenceCallerCount: 0 });
      expect(result.callers).toEqual([
        { callerSymbolId: 'src/b.ts:runB', callerFilePath: 'src/b.ts', callerRelativePath: 'src/b.ts', line: 13, isTypeOnly: false, relation: 'CALLS' },
        { callerSymbolId: 'src/c.ts:runC', callerFilePath: 'src/c.ts', callerRelativePath: 'src/c.ts', line: 5, isTypeOnly: false, relation: 'CALLS' },
      ]);
      expect(result.callerFiles).toEqual(['src/b.ts', 'src/c.ts']);
    });

    it('adds USES edges as type-only only when includeTypeOnly is set', async () => {
      const { exec, service } = callGraphService([
        edgeRow('USES', 2, 'runB', '/workspace/src/b.ts'),
        edgeRow('CALLS', 9, 'runB', '/workspace/src/b.ts'),
        edgeRow('USES', 3, 'Shape', '/workspace/src/types.ts'),
      ]);
      new LmToolsService({ provider: createProvider({ callGraphService: service }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper', includeTypeOnly: true }) as Record<string, unknown>;

      expect(exec.mock.calls[1][1]).toEqual(['sym1', 'CALLS', 'REFERENCES', 'USES']);
      expect((result.callers as Array<Record<string, unknown>>).map((c) => [c.callerSymbolId, c.line, c.isTypeOnly])).toEqual([
        ['src/b.ts:runB', 10, false],
        ['src/types.ts:Shape', 4, true],
      ]);
      expect(result).toMatchObject({ runtimeCallerCount: 1, typeOnlyCallerCount: 1 });
    });

    it.each([
      {
        title: 'labels a JSX or handler reference as REFERENCES, not as a call',
        rows: [['REFERENCES', 7]],
        expected: [['src/Page.tsx:Page', 8, 'REFERENCES']],
        counts: { runtimeCallerCount: 1, referenceCallerCount: 1, typeOnlyCallerCount: 0 },
      },
      {
        title: 'keeps the call when a caller both renders and calls the symbol',
        rows: [['REFERENCES', 3], ['CALLS', 8]],
        expected: [['src/Page.tsx:Page', 9, 'CALLS']],
        counts: { runtimeCallerCount: 1, referenceCallerCount: 0, typeOnlyCallerCount: 0 },
      },
      {
        title: 'keeps the reference over a type-only use of the same caller',
        rows: [['USES', 1], ['REFERENCES', 5]],
        expected: [['src/Page.tsx:Page', 6, 'REFERENCES']],
        counts: { runtimeCallerCount: 1, referenceCallerCount: 1, typeOnlyCallerCount: 0 },
      },
    ] as const)('$title', async ({ rows, expected, counts }) => {
      const { service } = callGraphService(rows.map(([relation, line]) => edgeRow(relation, line, 'Page', '/workspace/src/Page.tsx')));
      new LmToolsService({ provider: createProvider({ callGraphService: service }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper', includeTypeOnly: true }) as Record<string, unknown>;

      expect((result.callers as Array<Record<string, unknown>>).map((c) => [c.callerSymbolId, c.line, c.relation])).toEqual(expected);
      expect(result).toMatchObject(counts);
    });

    it('labels a JSX reference from the symbol dependents fallback as REFERENCES', async () => {
      const spider = { getSymbolDependents: vi.fn().mockResolvedValue([
        { ...dependent('/workspace/src/Page.tsx:Page'), relation: 'REFERENCES' },
        dependent('/workspace/src/b.ts:runB'),
        dependent('/workspace/src/types.ts:Shape', true),
      ]) };
      new LmToolsService({ provider: createProvider({ spider, callGraphService: null }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper', includeTypeOnly: true }) as Record<string, unknown>;

      expect((result.callers as Array<Record<string, unknown>>).map((c) => c.relation)).toEqual(['REFERENCES', 'CALLS', 'USES']);
    });

    it('returns no callers when the symbol is not in the call graph', async () => {
      const exec = vi.fn().mockReturnValue([]);
      const service = { ...liveIndex({ getDb: () => ({ exec }) }) };
      new LmToolsService({ provider: createProvider({ callGraphService: service }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper' }) as Record<string, unknown>;

      expect(result).toMatchObject({ source: 'call-graph', callerCount: 0, callers: [], callerFiles: [] });
    });

    const dependent = (sourceSymbolId: string, isTypeOnly?: boolean) => ({
      sourceSymbolId, targetSymbolId: '/workspace/src/a.ts:helper', targetFilePath: '/workspace/src/a.ts', ...(isTypeOnly ? { isTypeOnly } : {}),
    });
    const fallbackCallers = async (dependents: unknown[], input: Record<string, unknown> = {}) => {
      const spider = { getSymbolDependents: vi.fn().mockResolvedValue(dependents) };
      new LmToolsService({ provider: createProvider({ spider, callGraphService: null }), logger }).registerAll();
      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper', ...input }) as Record<string, unknown>;
      // Ids are raw on POSIX and redacted to [external:<basename>] on Windows: compare `basename:symbol` either way.
      return (result.callers as Array<Record<string, unknown>>).map((c) => [
        String(c.callerSymbolId).replaceAll(/(?:^\[external:)|(?:\]$)/g, '').split(/[\\/]/).pop(),
        c.isTypeOnly,
      ]);
    };

    it('falls back to symbol dependents without type-only entries, keeping module-level callers as (file)', async () => {
      expect(await fallbackCallers([
        dependent('/workspace/src/b.ts:runB'),
        dependent('/workspace/src/b.ts:runB'),
        dependent('/workspace/tests/a.test.ts:(file)'),
        dependent('/workspace/src/types.ts:Shape', true),
      ])).toEqual([['b.ts:runB', false], ['a.test.ts:(file)', false]]);
    });

    it('drops the (file) caller of a file that also has a symbol caller, whatever the order', async () => {
      expect(await fallbackCallers([
        dependent('/workspace/src/b.ts:(file)'),
        dependent('/workspace/src/b.ts:runB'),
        dependent('/workspace/src/c.ts:(file)'),
      ])).toEqual([['b.ts:runB', false], ['c.ts:(file)', false]]);
    });

    it('handles a Windows-style (file) caller and keeps one entry per file', async () => {
      expect(await fallbackCallers([
        dependent(String.raw`C:\ws\src\b.ts:(file)`),
        dependent(String.raw`C:\ws\src\b.ts:(file)`),
      ])).toEqual([['b.ts:(file)', false]]);
    });

    it('drops a Windows (file) caller when a symbol of the same file calls, even with mixed separators', async () => {
      expect(await fallbackCallers([
        dependent(String.raw`C:\ws\src\b.ts:runB`),
        dependent(String.raw`C:\ws\src\b.ts:(file)`),
        dependent('C:/ws/src/c.ts:(file)'),
        dependent(String.raw`C:\ws\src\c.ts:runC`),
      ])).toEqual([['b.ts:runB', false], ['c.ts:runC', false]]);
    });

    it('skips a type-only (file) caller unless includeTypeOnly is set', async () => {
      const deps = [dependent('/workspace/src/types.ts:(file)', true)];
      expect(await fallbackCallers(deps)).toEqual([]);
      expect(await fallbackCallers(deps, { includeTypeOnly: true })).toEqual([['types.ts:(file)', true]]);
    });

    it('keeps type-only dependents in the fallback when includeTypeOnly is set', async () => {
      const spider = {
        getSymbolDependents: vi.fn().mockResolvedValue([
          { sourceSymbolId: '/workspace/src/types.ts:Shape', targetSymbolId: '/workspace/src/a.ts:helper', targetFilePath: '/workspace/src/a.ts', isTypeOnly: true },
          { sourceSymbolId: '/workspace/src/b.ts:runB', targetSymbolId: '/workspace/src/a.ts:helper', targetFilePath: '/workspace/src/a.ts', isTypeOnly: true },
          { sourceSymbolId: '/workspace/src/b.ts:runB', targetSymbolId: '/workspace/src/a.ts:helper', targetFilePath: '/workspace/src/a.ts' },
        ]),
      };
      new LmToolsService({ provider: createProvider({ spider, callGraphService: null }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper', includeTypeOnly: true }) as Record<string, unknown>;

      expect((result.callers as Array<Record<string, unknown>>).map((c) => [c.callerSymbolId, c.isTypeOnly])).toEqual([
        ['src/types.ts:Shape', true],
        ['src/b.ts:runB', false],
      ]);
      expect(result).toMatchObject({ runtimeCallerCount: 1, typeOnlyCallerCount: 1 });
    });
  });

  describe('get_symbol_dependents', () => {
    const TOOL = 'graph-it-live_get_symbol_dependents';
    const target = { targetSymbolId: '/workspace/src/a.ts:helper', targetFilePath: '/workspace/src/a.ts' };

    it('lists each dependent symbol and its own file, not the queried symbol', async () => {
      const spider = {
        getSymbolDependents: vi.fn().mockResolvedValue([
          { sourceSymbolId: '/workspace/src/b.ts:runB', ...target },
          { sourceSymbolId: '/workspace/lib/c.ts:(file)', ...target },
        ]),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper' }) as Record<string, unknown>;

      expect(result).toMatchObject({ symbolId: 'src/a.ts:helper', dependentCount: 2 });
      expect(result.dependents).toEqual([
        { symbolId: 'src/b.ts:runB', filePath: 'src/b.ts', relativePath: 'src/b.ts' },
        { symbolId: 'lib/c.ts:(file)', filePath: 'lib/c.ts', relativePath: 'lib/c.ts' },
      ]);
    });

    it('splits a Windows-style dependent symbol id at the symbol separator, not the drive colon', async () => {
      const spider = {
        getSymbolDependents: vi.fn().mockResolvedValue([
          { sourceSymbolId: String.raw`C:\ws\src\b.ts:runB`, ...target },
        ]),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper' }) as Record<string, unknown>;

      // Raw on POSIX, redacted to [external:<basename>] on Windows: either way the file path drops the symbol name.
      const [dependent] = result.dependents as Array<{ symbolId: string; filePath: string }>;
      expect(dependent.symbolId).toContain('runB');
      expect(dependent.filePath).not.toContain('runB');
      expect(dependent.filePath).toMatch(/b\.ts\]?$/);
    });

    it('returns an empty list when nothing depends on the symbol', async () => {
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents: vi.fn().mockResolvedValue([]) } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper' }) as Record<string, unknown>;

      expect(result).toMatchObject({ dependentCount: 0, dependents: [] });
    });
  });

  describe('get_impact_analysis', () => {
    const TOOL = 'graph-it-live_get_impact_analysis';

    it('reports caller files, not the changed file, for direct and transitive dependents', async () => {
      const dep = (source: string, targetFilePath: string, isTypeOnly = false) => ({
        sourceSymbolId: source, targetSymbolId: `${targetFilePath}:x`, targetFilePath, isTypeOnly,
      });
      // Keyed on the symbol only: the root path goes through path.resolve, which is OS-specific.
      const getSymbolDependents = vi.fn(async (_file: string, symbol: string) => {
        if (symbol === 'helper') {
          return [dep('/workspace/src/b.ts:runB', '/workspace/src/a.ts'), dep('/workspace/src/t.ts:TypeT', '/workspace/src/a.ts', true)];
        }
        if (symbol === 'runB') {
          return [dep('/workspace/src/c.ts:runC', '/workspace/src/b.ts')];
        }
        return [];
      });
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents } }), logger }).registerAll();

      const result = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts', symbolName: 'helper', includeTransitive: true, maxDepth: 3,
      }) as Record<string, unknown>;

      expect((result.impactedItems as Array<Record<string, unknown>>).map((i) => [i.symbolId, i.filePath, i.relativePath, i.depth, i.usageType])).toEqual([
        ['src/b.ts:runB', 'src/b.ts', 'src/b.ts', 1, 'runtime'],
        ['src/t.ts:TypeT', 'src/t.ts', 'src/t.ts', 1, 'type-only'],
        ['src/c.ts:runC', 'src/c.ts', 'src/c.ts', 2, 'runtime'],
      ]);
      expect(result.affectedFileCount).toBe(3);
      expect(result.affectedFiles).toEqual(['src/b.ts', 'src/t.ts', 'src/c.ts']);
      expect(getSymbolDependents).toHaveBeenCalledWith('/workspace/src/b.ts', 'runB');
    });

    it('does not list the target as its own transitive impact in a mutual recursion (#259)', async () => {
      // The target path goes through path.resolve, so the recursive edge reuses the path the tool passed.
      let targetFile = '';
      const getSymbolDependents = vi.fn(async (file: string, symbol: string) => {
        if (symbol === 'isEven') {
          targetFile = file;
          return [{ sourceSymbolId: `${file}:isOdd`, targetSymbolId: `${file}:isEven`, targetFilePath: file }];
        }
        return [{ sourceSymbolId: `${targetFile}:isEven`, targetSymbolId: `${file}:isOdd`, targetFilePath: file }];
      });
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents } }), logger }).registerAll();

      const result = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts', symbolName: 'isEven', includeTransitive: true, maxDepth: 3,
      }) as Record<string, unknown>;

      expect((result.impactedItems as Array<Record<string, unknown>>).map((i) => [i.symbolId, i.depth])).toEqual([
        ['src/a.ts:isOdd', 1],
      ]);
    });

    it('returns an error with close matches for an unknown symbol (#229)', async () => {
      const getSymbolDependents = vi.fn().mockResolvedValue([]);
      const getSymbolGraph = vi.fn().mockResolvedValue({
        symbols: [{ name: 'helper', kind: 'Function', line: 1, isExported: true, id: 'helper', category: 'function' }],
        dependencies: [],
      });
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents, getSymbolGraph } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helpr' }) as Record<string, unknown>;

      expect(result).toMatchObject({ error: expect.stringContaining("Symbol 'helpr' not found in src/a.ts. Did you mean: helper?") });
      expect(getSymbolDependents).not.toHaveBeenCalled();
    });

    it('reports a refused TypeScript file as the limit error, never an empty impact (sec127)', async () => {
      const getSymbolDependents = vi.fn().mockResolvedValue([]);
      const getSymbolGraph = vi.fn().mockRejectedValue(new SpiderError('TypeScript source nested too deep (more than 256 levels of brackets)', SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED));
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents, getSymbolGraph } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'run' }) as Record<string, unknown>;

      expect(result).toMatchObject({ error: expect.stringContaining('nested too deep') });
      expect(result.impactedItems).toBeUndefined();
      expect(getSymbolDependents).not.toHaveBeenCalled();
    });

    it('writes control characters of a suggested name visibly (sec127 N1)', async () => {
      const getSymbolGraph = vi.fn().mockResolvedValue({
        symbols: [{ name: 'helper\u001B', kind: 'Function', line: 1, isExported: true, id: 'helper', category: 'function' }],
        dependencies: [],
      });
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents: vi.fn(), getSymbolGraph } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helpr' }) as { error: string };

      expect(result.error).toContain(String.raw`Did you mean: helper\u{1B}?`);
      expect(result.error).not.toContain('\u001B');
    });

    it('keeps drive-letter paths intact when deriving the caller file', async () => {
      const getSymbolDependents = vi.fn().mockResolvedValue([
        { sourceSymbolId: 'C:/repo/src/caller.ts:run', targetSymbolId: '/workspace/src/a.ts:helper', targetFilePath: '/workspace/src/a.ts' },
      ]);
      new LmToolsService({ provider: createProvider({ spider: { getSymbolDependents } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'helper' }) as Record<string, unknown>;

      // Outside the workspace the redaction is OS-specific (absolute on Windows only), so assert
      // the invariant instead: the drive-letter colon must not be taken as the symbol separator.
      const callerFile = (result.impactedItems as Array<Record<string, unknown>>)[0].filePath;
      expect(callerFile).toMatch(/caller\.ts/);
      expect(result.affectedFiles).toEqual([callerFile]);
    });
  });

  describe('query_call_graph', () => {
    const TOOL = 'graph-it-live_query_call_graph';
    const db = { exec: vi.fn() };
    const withIndex = () => createProvider({ callGraphService: { ...liveIndex({ getDb: () => db }) } });

    it('returns error when call graph index is not available', async () => {
      const provider = createProvider({ callGraphService: null });
      new LmToolsService({ provider, logger }).registerAll();

      const result = await invokeTool(TOOL, {
        filePath: '/workspace/src/a.ts',
        symbolName: 'myFn',
      }) as Record<string, unknown>;

      expect(result).toMatchObject({ error: expect.stringContaining('Call graph index not available') });
    });

    it('answers with the MCP query on the live call graph: same lookup, defaults and paging (#769)', async () => {
      const answer = { symbol: { id: 'src/a.ts:myFn:1', name: 'myFn' }, callers: [], callees: [], totalCallers: 0, totalCallees: 0, depth: 2, direction: 'both' };
      queryCallGraphInDb.mockReturnValueOnce(answer);
      new LmToolsService({ provider: withIndex(), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePath: 'src/a.ts', symbolName: 'myFn', offset: 2, tokenBudget: 500 });

      expect(queryCallGraphInDb).toHaveBeenCalledWith(db, '/workspace', {
        filePath: expect.stringMatching(/[\\/]workspace[\\/]src[\\/]a\.ts$/), symbolName: 'myFn', offset: 2, tokenBudget: 500,
      });
      expect(result).toEqual(answer);
    });

    it('returns the query error, a missing symbol among them, as a tool error', async () => {
      queryCallGraphInDb.mockImplementationOnce(() => { throw new Error("Symbol 'gone' not found in src/a.ts."); });
      new LmToolsService({ provider: withIndex(), logger }).registerAll();

      expect(await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'gone' })).toEqual({ error: "Symbol 'gone' not found in src/a.ts." });
    });

    it('rejects startLine 0 before querying: lines are 1-based', async () => {
      new LmToolsService({ provider: withIndex(), logger }).registerAll();

      expect(await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'f', startLine: 0 }))
        .toEqual({ error: expect.stringContaining('startLine is 1-based') });
      expect(queryCallGraphInDb).not.toHaveBeenCalled();
    });

    it('refuses a parameter the MCP tool does not take before querying', async () => {
      new LmToolsService({ provider: withIndex(), logger }).registerAll();

      expect(await invokeTool(TOOL, { filePath: '/workspace/src/a.ts', symbolName: 'f', bogus: 1 }))
        .toEqual({ error: expect.stringContaining('Unknown parameter "bogus".') });
      expect(queryCallGraphInDb).not.toHaveBeenCalled();
    });
  });

  // ─── Shared guards and error paths ────────────────────────────────────────

  const A = '/workspace/src/a.ts';
  const B = '/workspace/src/b.ts';
  const C = '/workspace/src/c.ts';

  // Every spider-backed tool with an input that passes path validation.
  const spiderTools: Array<[string, Record<string, unknown>]> = [
    ['graph-it-live_find_referencing_files', { targetPath: A }],
    ['graph-it-live_analyze_dependencies', { filePath: A }],
    ['graph-it-live_crawl_dependency_graph', { entryFile: A }],
    ['graph-it-live_get_symbol_graph', { filePath: A }],
    ['graph-it-live_find_unused_symbols', { filePath: A }],
    ['graph-it-live_get_symbol_callers', { filePath: A, symbolName: 'helper' }],
    ['graph-it-live_get_impact_analysis', { filePath: A, symbolName: 'helper' }],
    ['graph-it-live_parse_imports', { filePath: A }],
    ['graph-it-live_generate_codemap', { filePath: A }],
    ['graph-it-live_expand_node', { filePath: A }],
    ['graph-it-live_verify_dependency_usage', { sourceFile: A, targetFile: B }],
    ['graph-it-live_invalidate_files', { filePaths: [A] }],
    ['graph-it-live_rebuild_index', {}],
    ['graph-it-live_get_symbol_dependents', { filePath: A, symbolName: 'helper' }],
    ['graph-it-live_trace_function_execution', { filePath: A, symbolName: 'helper' }],
    ['graph-it-live_analyze_file_logic', { filePath: A }],
    ['graph-it-live_scan_dead_code', {}],
  ];

  it.each(spiderTools)('%s returns an error when the dependency index is not initialized', async (tool, input) => {
    const provider = createProvider();
    vi.mocked(provider.getSpiderForLmTools).mockReturnValue(undefined);
    new LmToolsService({ provider, logger }).registerAll();

    const result = await invokeTool(tool, input);

    expect(result).toEqual({ error: 'No workspace open or dependency index not initialized.' });
  });

  // crawl runs the MCP crawl, mocked in its own describe.
  it.each(spiderTools.filter(([tool]) => tool !== 'graph-it-live_crawl_dependency_graph'))('%s returns the analyzer failure as a tool error', async (tool, input) => {
    const fail = () => Promise.reject(new Error('analyzer failed'));
    const spider = {
      findReferencingFilesThroughBarrels: fail, analyze: fail, crawl: fail, getSymbolGraph: fail,
      findUnusedSymbols: fail, getExportedSymbols: fail, getSymbolDependents: fail, verifyDependencyUsage: fail,
      traceFunctionExecution: fail, buildFullIndex: fail, scanDeadCode: fail,
      clearCache: vi.fn(),
      invalidateFile: () => { throw new Error('analyzer failed'); },
    };
    vi.mocked(fsPromises.readFile).mockResolvedValue(
      'x' as unknown as Awaited<ReturnType<typeof fsPromises.readFile>>,
    );
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    const result = await invokeTool(tool, input);

    expect(result).toEqual({ error: 'analyzer failed' });
  });

  it('stringifies a non-Error rejection', async () => {
    const spider = { findReferencingFilesThroughBarrels: vi.fn().mockRejectedValue('plain failure') };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    expect(await invokeTool('graph-it-live_find_referencing_files', { targetPath: A })).toEqual({ error: 'plain failure' });
  });

  it('resolves a workspace-relative input path against the workspace, like the MCP tools (#769)', async () => {
    const spider = { analyze: vi.fn().mockResolvedValue([]) };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    await invokeTool('graph-it-live_analyze_dependencies', { filePath: 'src/a.ts' });

    expect(spider.analyze).toHaveBeenCalledWith(path.resolve('/workspace', 'src/a.ts'), { strict: true });
  });

  it('refuses a relative input path that leaves the workspace', async () => {
    const spider = { analyze: vi.fn() };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();
    const handler = registeredTools.get('graph-it-live_analyze_dependencies');

    await expect(handler?.invoke(makeOptions({ filePath: '../outside.ts' }), fakeToken)).rejects.toThrow('inside an open workspace folder');
    expect(spider.analyze).not.toHaveBeenCalled();
  });

  it('reports an uninitialized index status without a spider', async () => {
    const provider = createProvider();
    vi.mocked(provider.getSpiderForLmTools).mockReturnValue(undefined);
    new LmToolsService({ provider, logger }).registerAll();

    expect(await invokeTool('graph-it-live_get_index_status', {})).toMatchObject({ state: 'uninitialized', isReady: false });
  });

  it('returns the index status failure as a tool error', async () => {
    const spider = { getIndexStatus: () => { throw new Error('status failed'); } };
    new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

    expect(await invokeTool('graph-it-live_get_index_status', {})).toEqual({ error: 'status failed' });
  });

  it('returns an error from graph_context when no call graph index exists', async () => {
    new LmToolsService({ provider: createProvider(), logger }).registerAll();

    expect(await invokeTool('graph-it-live_graph_context', { question: 'auth' })).toEqual({
      error: 'No workspace or graph index is available.',
    });
  });

  it('returns a non-abort graph_context failure as a tool error', async () => {
    executeGraphContextWithIndexes.mockRejectedValueOnce(new Error('bad seed'));
    const callGraphService = { ...liveIndex({ getDb: vi.fn() }) };
    new LmToolsService({ provider: createProvider({ callGraphService }), logger }).registerAll();

    expect(await invokeTool('graph-it-live_graph_context', { question: 'auth' })).toEqual({ error: 'bad seed' });
  });

  // ─── Spider-backed handlers ───────────────────────────────────────────────

  describe('find_referencing_files', () => {
    it('lists referencing files and redacts paths outside the workspace', async () => {
      const spider = {
        findReferencingFilesThroughBarrels: vi.fn().mockResolvedValue([
          { path: B, type: 'import', line: 3, module: './a' },
          { path: '/elsewhere/lib/d.ts', type: 'import', line: 1, module: '../a' },
          { path: C, type: 'import', line: 2, module: './b', via: B },
        ]),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_find_referencing_files', { targetPath: A });

      expect(result).toEqual({
        targetPath: 'src/a.ts',
        referencingFileCount: 3,
        referencingFiles: [
          { path: 'src/b.ts', relativePath: 'src/b.ts', type: 'import', line: 3, module: './a' },
          { path: '[external:d.ts]', relativePath: '[external:d.ts]', type: 'import', line: 1, module: '../a' },
          { path: 'src/c.ts', relativePath: 'src/c.ts', type: 'import', line: 2, module: './b', via: 'src/b.ts' },
        ],
      });
    });
  });

  describe('project links (#958)', () => {
    const NOT_LISTED = 'project links not listed: the reverse index is off (setting graph-it-live.enableBackgroundIndexing) or not built; run graph-it scan';
    const SLN = '/workspace/App.sln';
    const CSPROJ = '/workspace/src/Lib/Lib.csproj';
    const CS = '/workspace/src/Lib/Util.cs';
    const link = (path: string, type: string) => ({ module: path, path, type, line: 1 });
    const found = (links: ReturnType<typeof link>[], problems: string[] = []) => ({ links, notes: { problems, info: [] }, complete: problems.length === 0 });

    it('analyze_dependencies of a solution lists its project links and notes, as the MCP tool does', async () => {
      const getProjectLinks = vi.fn().mockResolvedValue({ links: [link(CSPROJ, 'contains')], notes: { problems: ['1 listed project unreadable: Bad.csproj'], info: ['1 .fsproj entry not listed'] }, complete: true });
      const analyze = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { getProjectLinks, analyze } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_analyze_dependencies', { filePath: SLN });

      expect(getProjectLinks).toHaveBeenCalledWith(path.resolve(SLN));
      expect(analyze).not.toHaveBeenCalled();
      expect(result).toMatchObject({ dependencyCount: 1, notes: ['1 listed project unreadable: Bad.csproj', '1 .fsproj entry not listed'] });
      expect((result as { dependencies: { type: string }[] }).dependencies[0].type).toBe('contains');
    });

    it('analyze_dependencies of a solution that does not exist is an error, not an empty success', async () => {
      const getProjectLinks = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { getProjectLinks } }), logger }).registerAll();
      projectFileExists.value = false;
      try {
        const result = await invokeTool('graph-it-live_analyze_dependencies', { filePath: SLN });
        expect(result).toMatchObject({ error: expect.stringContaining('File not found') });
        expect(getProjectLinks).not.toHaveBeenCalled();
      } finally {
        projectFileExists.value = true;
      }
    });

    it('find_referencing_files of a solution that does not exist is an error, not a note', async () => {
      const findProjectLinksTo = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { findProjectLinksTo } }), logger }).registerAll();
      projectFileExists.value = false;
      try {
        const result = await invokeTool('graph-it-live_find_referencing_files', { targetPath: SLN });
        expect(result).toMatchObject({ error: expect.stringContaining('File not found') });
        expect(findProjectLinksTo).not.toHaveBeenCalled();
      } finally {
        projectFileExists.value = true;
      }
    });

    it('find_referencing_files of a project lists its project links, never an empty success', async () => {
      const findProjectLinksTo = vi.fn().mockReturnValueOnce(found([link(SLN, 'contains')])).mockReturnValueOnce(found([])).mockReturnValueOnce(found([], [NOT_LISTED]));
      const barrels = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { findProjectLinksTo, findReferencingFilesThroughBarrels: barrels } }), logger }).registerAll();

      expect(await invokeTool('graph-it-live_find_referencing_files', { targetPath: CSPROJ })).toMatchObject({ referencingFileCount: 1, referencingFiles: [{ type: 'contains' }] });
      expect(await invokeTool('graph-it-live_find_referencing_files', { targetPath: CSPROJ })).toMatchObject({ referencingFileCount: 0, notes: ['no solution, project or import names src/Lib/Lib.csproj'] });
      expect(await invokeTool('graph-it-live_find_referencing_files', { targetPath: CSPROJ })).toMatchObject({ notes: [NOT_LISTED] });
      expect(barrels).not.toHaveBeenCalled();
    });

    it('find_referencing_files of a .cs keeps code-only counts and adds owningProjects', async () => {
      const findReferencingFilesThroughBarrels = vi.fn().mockResolvedValue([]);
      const findProjectLinksTo = vi.fn().mockReturnValue(found([link(CSPROJ, 'contains')]));
      new LmToolsService({ provider: createProvider({ spider: { findProjectLinksTo, findReferencingFilesThroughBarrels } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_find_referencing_files', { targetPath: CS });

      expect(result).toMatchObject({ referencingFileCount: 0, referencingFiles: [], owningProjects: ['src/Lib/Lib.csproj'] });
      expect(result).not.toHaveProperty('notes');
    });

    it('find_referencing_files of a TypeScript file reads no project link', async () => {
      const findProjectLinksTo = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { findProjectLinksTo, findReferencingFilesThroughBarrels: vi.fn().mockResolvedValue([]) } }), logger }).registerAll();
      await invokeTool('graph-it-live_find_referencing_files', { targetPath: A });
      expect(findProjectLinksTo).not.toHaveBeenCalled();
    });
  });

  describe('analyze_dependencies and parse_imports', () => {
    const deps = [
      { module: './b', path: B, type: 'import', line: 1, typeOnly: true },
      { module: 'lodash', path: undefined, type: 'import', line: 2 },
    ];

    it('analyze_dependencies maps resolved and unresolved imports', async () => {
      new LmToolsService({ provider: createProvider({ spider: { analyze: vi.fn().mockResolvedValue(deps) } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_analyze_dependencies', { filePath: A });

      expect(result).toEqual({
        filePath: 'src/a.ts',
        dependencyCount: 2,
        dependencies: [
          { module: './b', path: 'src/b.ts', relativePath: 'src/b.ts', type: 'import', line: 1, typeOnly: true },
          { module: 'lodash', relativePath: null, type: 'import', line: 2 },
        ],
      });
    });

    it.each(['graph-it-live_analyze_dependencies', 'graph-it-live_parse_imports'])('%s reads strictly: a too large file or a timeout is an error naming the reason, never an empty list (#960)', async (tool) => {
      const big = new SpiderError('raw', SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: 6 * 1024 * 1024, limitBytes: 5 * 1024 * 1024 });
      const analyze = vi.fn().mockRejectedValueOnce(big).mockRejectedValueOnce(new SpiderError('raw', SpiderErrorCode.TIMEOUT, { timeoutMs: 30_000 })).mockRejectedValueOnce(new Error('boom'));
      new LmToolsService({ provider: createProvider({ spider: { analyze } }), logger }).registerAll();

      const first = (await invokeTool(tool, { filePath: A })) as { error: string };
      expect(first.error).toMatch(/^Cannot analyse dependencies: src\/a\.ts is too large to analyse \(6\.0MB, limit 5\.0MB\)\.$/);
      expect(first.error).not.toContain('/workspace');
      expect(((await invokeTool(tool, { filePath: A })) as { error: string }).error).toBe('Cannot analyse dependencies: src/a.ts took longer than 30 s to read.');
      expect(await invokeTool(tool, { filePath: A })).toMatchObject({ error: 'boom' });
      expect(analyze).toHaveBeenCalledWith(path.resolve(A), { strict: true });
    });

    it('parse_imports returns raw module specifiers only', async () => {
      new LmToolsService({ provider: createProvider({ spider: { analyze: vi.fn().mockResolvedValue(deps) } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_parse_imports', { filePath: A });

      expect(result).toEqual({
        filePath: 'src/a.ts',
        importCount: 2,
        imports: [
          { module: './b', type: 'import', line: 1 },
          { module: 'lodash', type: 'import', line: 2 },
        ],
      });
    });
  });

  describe('crawl_dependency_graph', () => {
    const TOOL = 'graph-it-live_crawl_dependency_graph';

    it('answers with the MCP crawl on the live spider: same paging, budget and usage filter (#769)', async () => {
      const spider = { crawl: vi.fn() };
      const answer = { entryFile: A, nodeCount: 2, edgeCount: 1, nodes: [], edges: [], truncated: true, nextOffset: 1 };
      crawlDependencyGraph.mockResolvedValueOnce(answer);
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool(TOOL, { entryFile: A, maxDepth: 2, limit: 1, communityMode: 'louvain' });

      expect(crawlDependencyGraph).toHaveBeenCalledWith(
        { spider, rootDir: '/workspace', maxDepth: 50 },
        { entryFile: path.resolve(A), maxDepth: 2, limit: 1, communityMode: 'louvain', tokenBudget: 4000 },
        expect.any(AbortSignal),
      );
      expect(result).toMatchObject({ entryFile: 'src/a.ts', truncated: true, nextOffset: 1 });
    });

    it('passes the cycle scope fields of the MCP crawl through (#899)', async () => {
      const answer = { entryFile: A, nodes: [], edges: [], cycleCount: 1, cycleScopes: ['intra-project'], cycleProjects: [['src/App']], intraProjectCycleCount: 1 };
      crawlDependencyGraph.mockResolvedValueOnce(answer);
      new LmToolsService({ provider: createProvider({ spider: { crawl: vi.fn() } }), logger }).registerAll();

      expect(await invokeTool(TOOL, { entryFile: A })).toMatchObject({ cycleScopes: ['intra-project'], cycleProjects: [['src/App']], intraProjectCycleCount: 1 });
    });

    it('returns the crawl failure as a tool error', async () => {
      crawlDependencyGraph.mockRejectedValueOnce(new Error('File not found: src/a.ts'));
      new LmToolsService({ provider: createProvider({ spider: { crawl: vi.fn() } }), logger }).registerAll();

      expect(await invokeTool(TOOL, { entryFile: A })).toEqual({ error: 'File not found: src/a.ts' });
    });

    it('turns an aborted crawl into a cancellation', async () => {
      crawlDependencyGraph.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      new LmToolsService({ provider: createProvider({ spider: { crawl: vi.fn() } }), logger }).registerAll();

      await expect(registeredTools.get(TOOL)?.invoke(makeOptions({ entryFile: A }), fakeToken))
        .rejects.toBeInstanceOf(vscode.CancellationError);
    });
  });

  describe('expand_node', () => {
    it('returns only nodes and edges the caller does not know yet', async () => {
      // knownPaths go through path.resolve (a drive letter on Windows): the crawl returns resolved paths too.
      const [a, b, c] = [A, B, C].map((p) => path.resolve(p));
      const crawl = vi.fn().mockResolvedValue({
        nodes: [a, b, c],
        edges: [{ source: a, target: b }, { source: b, target: c }, { source: a, target: a }],
      });
      new LmToolsService({ provider: createProvider({ spider: { crawl } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_expand_node', { filePath: A, knownPaths: [A] });

      expect(result).toMatchObject({
        filePath: 'src/a.ts',
        newNodeCount: 2,
        newEdgeCount: 2,
        newNodes: [{ path: 'src/b.ts', relativePath: 'src/b.ts' }, { path: 'src/c.ts', relativePath: 'src/c.ts' }],
      });
      expect((result as { newEdges: Array<{ targetRelative: string }> }).newEdges.map((e) => e.targetRelative))
        .toEqual(['src/b.ts', 'src/c.ts']);
    });
  });

  describe('get_symbol_graph and find_unused_symbols', () => {
    const symbols = [
      { name: 'used', kind: 'function', line: 1, isExported: true, category: 'function' },
      { name: 'unused', kind: 'function', line: 5, isExported: true, category: 'function' },
      { name: 'local', kind: 'variable', line: 9, isExported: false, category: 'variable' },
    ];

    it('get_symbol_graph adds the relative target path to each dependency', async () => {
      const getSymbolGraph = vi.fn().mockResolvedValue({
        symbols,
        dependencies: [{ sourceSymbolId: `${A}:used`, targetSymbolId: `${B}:run`, targetFilePath: B }],
      });
      new LmToolsService({ provider: createProvider({ spider: { getSymbolGraph } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_get_symbol_graph', { filePath: A }) as Record<string, unknown>;

      expect(result).toMatchObject({ relativePath: 'src/a.ts', symbolCount: 3, dependencyCount: 1, symbols });
      expect(result.dependencies).toEqual([
        { sourceSymbolId: 'src/a.ts:used', targetSymbolId: 'src/b.ts:run', targetFilePath: 'src/b.ts', targetRelativePath: 'src/b.ts' },
      ]);
    });

    it.each([
      [symbols, 100, 2],
      [[], 0, 0],
    ])('find_unused_symbols reports the unused share of exports', async (fileSymbols, percentage, exported) => {
      const spider = {
        findUnusedSymbols: vi.fn().mockResolvedValue([
          { name: 'unused', kind: 'function', line: 5, confidence: 'high' },
          { name: 'entry', kind: 'function', line: 9, confidence: 'low' },
        ]),
        getExportedSymbols: vi.fn().mockResolvedValue(fileSymbols.filter((s: { isExported?: boolean }) => s.isExported)),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_find_unused_symbols', { filePath: A });

      expect(result).toEqual({
        filePath: 'src/a.ts',
        relativePath: 'src/a.ts',
        unusedCount: 1,
        totalExportedSymbols: exported,
        unusedPercentage: percentage,
        unusedSymbols: [{ name: 'unused', kind: 'function', line: 5, confidence: 'high' }],
        minConfidence: 'high',
        byConfidence: { high: 1, medium: 0, low: 1 },
        hint: '1 low-confidence item(s) not listed: pass minConfidence low to list them.',
      });
    });

    it('find_unused_symbols lists lower levels on request and rejects an unknown level', async () => {
      const spider = {
        findUnusedSymbols: vi.fn().mockResolvedValue([{ name: 'entry', kind: 'function', line: 9, confidence: 'low' }]),
        getExportedSymbols: vi.fn().mockResolvedValue(symbols),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      expect(await invokeTool('graph-it-live_find_unused_symbols', { filePath: A, minConfidence: 'low' })).toMatchObject({ unusedCount: 1 });
      expect(JSON.stringify(await invokeTool('graph-it-live_find_unused_symbols', { filePath: A, minConfidence: 'sure' }))).toContain('minConfidence');
    });

    it('find_unused_symbols refuses a language the check does not read, naming the supported extensions (#699)', async () => {
      const spider = { findUnusedSymbols: vi.fn(), getExportedSymbols: vi.fn() };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_find_unused_symbols', { filePath: 'src/Main.kt' });

      expect(JSON.stringify(result)).toMatch(/Unsupported file type '\.kt' for the unused-export check: src\/Main\.kt\. Supported extensions: .*\.go/);
      expect(spider.findUnusedSymbols).not.toHaveBeenCalled();
    });
  });

  describe('intra-file call flow', () => {
    // ping and pong call each other: a cycle the call-hierarchy analyzer must report.
    const graphData = {
      symbols: [
        { name: 'ping', kind: 'function', line: 1, endLine: 3, isExported: true, category: 'function' },
        { name: 'pong', kind: 'function', line: 5, endLine: 7, isExported: false, category: 'function' },
      ],
      dependencies: [
        { sourceSymbolId: `${A}:ping`, targetSymbolId: `${A}:pong`, targetFilePath: A, line: 2 },
        { sourceSymbolId: `${A}:pong`, targetSymbolId: `${A}:ping`, targetFilePath: A, line: 6 },
      ],
    };

    it('generate_codemap summarizes exports, dependencies, dependents and call flow', async () => {
      vi.mocked(fsPromises.readFile).mockResolvedValue(
        'line1\nline2\nline3' as unknown as Awaited<ReturnType<typeof fsPromises.readFile>>,
      );
      const spider = {
        getSymbolGraph: vi.fn().mockResolvedValue(graphData),
        analyze: vi.fn().mockResolvedValue([{ module: './b', path: B, type: 'import', line: 1 }]),
        findReferencingFiles: vi.fn().mockResolvedValue([{ path: C, type: 'import', line: 4 }]),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_generate_codemap', { filePath: A }) as Record<string, unknown>;

      expect(result).toMatchObject({
        relativePath: 'src/a.ts',
        language: 'typescript',
        lineCount: 3,
        exports: [{ name: 'ping', kind: 'function', line: 1, category: 'function' }],
        internals: [{ name: 'pong', kind: 'function', line: 5, category: 'function' }],
        dependencies: [{ module: './b', relativePath: 'src/b.ts', type: 'import', line: 1 }],
        dependents: [{ path: 'src/c.ts', relativePath: 'src/c.ts', type: 'import', line: 4 }],
        hasCycle: true,
      });
      expect(result.callFlow).toEqual(expect.arrayContaining([
        expect.objectContaining({ caller: 'ping', callee: 'pong' }),
        expect.objectContaining({ caller: 'pong', callee: 'ping' }),
      ]));
      expect(result.cycleSymbols).toEqual(expect.arrayContaining(['ping', 'pong']));
    });

    it('generate_codemap keeps a partial result when the reverse index is not ready', async () => {
      vi.mocked(fsPromises.readFile).mockResolvedValue(
        '' as unknown as Awaited<ReturnType<typeof fsPromises.readFile>>,
      );
      const spider = {
        getSymbolGraph: vi.fn().mockResolvedValue({ symbols: [], dependencies: [] }),
        analyze: vi.fn().mockResolvedValue([]),
        findReferencingFiles: vi.fn().mockRejectedValue(new Error('index not ready')),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_generate_codemap', { filePath: A });

      expect(result).toMatchObject({ lineCount: 1, exports: [], dependents: [], callFlow: [], hasCycle: false });
    });

    it('analyze_file_logic returns the intra-file call graph with its cycle', async () => {
      new LmToolsService({
        provider: createProvider({ spider: { getSymbolGraph: vi.fn().mockResolvedValue(graphData) } }),
        logger,
      }).registerAll();

      const result = await invokeTool('graph-it-live_analyze_file_logic', { filePath: A }) as {
        filePath: string; graph: { nodes: unknown[]; edges: unknown[]; hasCycle: boolean; cycleNodes: string[] };
      };

      expect(result.filePath).toBe('src/a.ts');
      expect(result.graph.nodes).toHaveLength(2);
      expect(result.graph.edges).toHaveLength(2);
      expect(result.graph.hasCycle).toBe(true);
      expect(result.graph.cycleNodes).toHaveLength(2);
    });
  });

  describe('verify_dependency_usage', () => {
    it.each([true, false])('reports isUsed = %s', async (isUsed) => {
      const verifyDependencyUsage = vi.fn().mockResolvedValue(isUsed);
      new LmToolsService({ provider: createProvider({ spider: { verifyDependencyUsage } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_verify_dependency_usage', { sourceFile: A, targetFile: B });

      expect(result).toEqual({ sourceFile: 'src/a.ts', targetFile: 'src/b.ts', isUsed });
    });
  });

  describe('invalidate_files', () => {
    const TOOL = 'graph-it-live_invalidate_files';

    it('splits invalidated files from files that were not cached', async () => {
      const invalidateFile = vi.fn((file: string) => file.endsWith('a.ts'));
      new LmToolsService({ provider: createProvider({ spider: { invalidateFile } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePaths: [A, B] });

      expect(result).toEqual({ invalidatedCount: 1, invalidatedFiles: ['src/a.ts'], notFoundFiles: ['src/b.ts'] });
    });

    it('rejects more than 10000 files per invocation', async () => {
      const invalidateFile = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { invalidateFile } }), logger }).registerAll();

      const result = await invokeTool(TOOL, { filePaths: Array.from({ length: 10_001 }, () => A) });

      expect(result).toEqual({ error: '"filePaths" must be at most 10000 items; got 10001 items.' });
      expect(invalidateFile).not.toHaveBeenCalled();
    });
  });

  describe('rebuild_index', () => {
    it('clears the cache before rebuilding and reports the new cache size', async () => {
      const calls: string[] = [];
      const spider = {
        clearCache: vi.fn(() => calls.push('clear')),
        buildFullIndex: vi.fn(async () => { calls.push('build'); }),
        getCacheStatsAsync: vi.fn().mockResolvedValue({ dependencyCache: { size: 7 } }),
      };
      new LmToolsService({ provider: createProvider({ spider }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_rebuild_index', {}) as Record<string, unknown>;

      expect(calls).toEqual(['clear', 'build']);
      expect(result.newCacheSize).toBe(7);
      expect(result.rebuildTimeMs).toEqual(expect.any(Number));
    });
  });

  describe('trace_function_execution', () => {
    it('returns the call chain with resolved relative paths and the default depth', async () => {
      const traceFunctionExecution = vi.fn().mockResolvedValue({
        rootSymbol: { id: `${A}:main`, filePath: A, symbolName: 'main' },
        callChain: [
          { depth: 1, callerSymbolId: `${A}:main`, calledSymbolId: `${B}:run`, calledFilePath: B, resolvedFilePath: B },
          { depth: 1, callerSymbolId: `${A}:main`, calledSymbolId: 'fs:readFile', calledFilePath: 'fs', resolvedFilePath: null },
        ],
        visitedSymbols: [`${A}:main`, `${B}:run`],
        maxDepthReached: false,
      });
      new LmToolsService({ provider: createProvider({ spider: { traceFunctionExecution } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_trace_function_execution', { filePath: A, symbolName: 'main' }) as Record<string, unknown>;

      expect(traceFunctionExecution).toHaveBeenCalledWith(path.resolve(A), 'main', 10);
      expect(result).toMatchObject({
        rootSymbol: { id: 'src/a.ts:main', filePath: 'src/a.ts', relativePath: 'src/a.ts', symbolName: 'main' },
        maxDepth: 10,
        callCount: 2,
        uniqueSymbolCount: 2,
        maxDepthReached: false,
      });
      expect((result.callChain as Array<{ resolvedRelativePath: string | null }>).map((e) => e.resolvedRelativePath))
        .toEqual(['src/b.ts', null]);
    });
  });

  describe('scan_dead_code', () => {
    it('scans the requested scope and reports unused symbols per file', async () => {
      const scanDeadCode = vi.fn().mockResolvedValue({
        entries: [{ filePath: A, unusedSymbols: [{ name: 'old', kind: 'function', line: 3, confidence: 'high' }, { name: 'tool', kind: 'function', line: 8, confidence: 'medium' }] }],
        excluded: [],
        scannedFiles: 4,
        skippedFiles: [],
        filesBeyondLimit: 0,
      });
      new LmToolsService({ provider: createProvider({ spider: { scanDeadCode, getUnresolvedImports: async () => null, isOutsideAnyProject: () => false } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_scan_dead_code', { scopePath: '/workspace/src', maxFiles: 50, minConfidence: 'medium' });

      expect(scanDeadCode).toHaveBeenCalledWith(path.resolve('/workspace/src'), expect.objectContaining({ maxFiles: 50 }));
      expect(result).toMatchObject({
        scannedFiles: 4,
        filesWithDeadCode: 1,
        totalUnusedSymbols: 2,
        truncated: false,
        minConfidence: 'medium',
        byConfidence: { high: 1, medium: 1, low: 0 },
        entries: [{ relativePath: 'src/a.ts', unusedCount: 2 }],
      });
    });

    it('lists unreferenced files with unreferencedFiles (#711)', async () => {
      const scanDeadCode = vi.fn();
      const scanUnreferencedFiles = vi.fn().mockResolvedValue({
        files: [{ filePath: A, exports: 0, confidence: 'low', reasons: ['no-importer'], evidence: { importers: 0, firstImporters: [] } }],
        excluded: [],
        scannedFiles: 3,
        skippedFiles: 0,
        filesBeyondLimit: 0,
      });
      new LmToolsService({ provider: createProvider({ spider: { scanDeadCode, scanUnreferencedFiles, getUnresolvedImports: async () => null, isOutsideAnyProject: () => false } }), logger }).registerAll();

      const result = await invokeTool('graph-it-live_scan_dead_code', { unreferencedFiles: true, maxFiles: 10 });

      expect(scanDeadCode).not.toHaveBeenCalled();
      expect(scanUnreferencedFiles).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ maxFiles: 10 }));
      expect(result).toMatchObject({ scannedFiles: 3, totalUnreferencedFiles: 1, unreferencedFiles: [{ relativePath: 'src/a.ts', exports: 0 }] });
    });

    it('rejects an unknown minConfidence before scanning', async () => {
      const scanDeadCode = vi.fn();
      new LmToolsService({ provider: createProvider({ spider: { scanDeadCode, getUnresolvedImports: async () => null, isOutsideAnyProject: () => false } }), logger }).registerAll();

      expect(JSON.stringify(await invokeTool('graph-it-live_scan_dead_code', { minConfidence: 'sure' }))).toContain('minConfidence');
      expect(scanDeadCode).not.toHaveBeenCalled();
    });

    const emptyScan = { entries: [], excluded: [], scannedFiles: 0, skippedFiles: 0, filesBeyondLimit: 0 };
    /** Registers the tools over a spider whose scan is `scanDeadCode`, and returns that mock. */
    const withScan = <T extends (...args: never[]) => unknown>(scanDeadCode: T): T => {
      new LmToolsService({ provider: createProvider({ spider: { scanDeadCode, getUnresolvedImports: async () => null, isOutsideAnyProject: () => false } }), logger }).registerAll();
      return scanDeadCode;
    };

    it.each([
      ['omitted (whole scope, same default as MCP and CLI)', undefined],
      ['above the former 10,000 cap', 15_000],
    ])('accepts maxFiles %s', async (_label, maxFiles) => {
      const scanDeadCode = withScan(vi.fn().mockResolvedValue(emptyScan));

      await invokeTool('graph-it-live_scan_dead_code', { maxFiles });

      expect(scanDeadCode).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ maxFiles }));
    });

    it.each([0, -1, 1.5, '10', Number.NaN, Number.POSITIVE_INFINITY])('rejects maxFiles %s before scanning', async (maxFiles) => {
      const scanDeadCode = withScan(vi.fn().mockResolvedValue(emptyScan));

      const result = await invokeTool('graph-it-live_scan_dead_code', { maxFiles });

      expect(result).toEqual({ error: expect.stringMatching(/^"maxFiles" must be /) });
      expect(scanDeadCode).not.toHaveBeenCalled();
    });

    it('reports a partial scan with truncated and filesBeyondLimit', async () => {
      withScan(vi.fn().mockResolvedValue({ ...emptyScan, scannedFiles: 2, filesBeyondLimit: 3 }));

      const result = await invokeTool('graph-it-live_scan_dead_code', { maxFiles: 2 });

      expect(result).toMatchObject({ scannedFiles: 2, truncated: true, filesBeyondLimit: 3 });
    });

    it('aborts the scan when chat cancels it, and disposes the listener', async () => {
      let cancel: (() => void) | undefined;
      const dispose = vi.fn();
      const token = {
        isCancellationRequested: false,
        onCancellationRequested: vi.fn((listener: () => void) => {
          cancel = listener;
          return { dispose };
        }),
      } as unknown as vscode.CancellationToken;
      const scanDeadCode = withScan(vi.fn((_scope: string, options: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('scan cancelled')), { once: true });
      })));

      const invocation = registeredTools.get('graph-it-live_scan_dead_code')?.invoke(makeOptions({ response_format: 'json' }), token);
      await vi.waitFor(() => expect(scanDeadCode).toHaveBeenCalled());
      cancel?.();

      expect(parseResult(await invocation)).toEqual({ error: 'scan cancelled' });
      expect(dispose).toHaveBeenCalledTimes(1);
    });
  });

  // ─── response_format ──────────────────────────────────────────────────────

  describe('response_format', () => {
    const TOOL = 'graph-it-live_find_referencing_files';
    const references = [
      { path: '/workspace/src/b.ts', type: 'import', line: 3, module: './a' },
      { path: '/elsewhere/lib/d.ts', type: 'import', line: 1, module: '../a' },
    ];

    async function invokeText(name: string, input: Record<string, unknown>, provider: GraphProvider): Promise<string> {
      new LmToolsService({ provider, logger }).registerAll();
      const handler = registeredTools.get(name);
      if (!handler) throw new Error(`Tool "${name}" not registered`);
      const result = await handler.invoke(makeOptions(input), fakeToken) as { parts: { value: string }[] };
      return result.parts[0].value;
    }

    function referencingProvider(found: unknown[], status: Record<string, unknown> = { state: 'complete', completedAt: Date.UTC(2026, 10, 8) }): GraphProvider {
      return createProvider({
        spider: {
          findReferencingFilesThroughBarrels: vi.fn().mockResolvedValue(found),
          getIndexStatus: vi.fn().mockReturnValue(status),
        },
      });
    }

    it('returns TOON by default, with workspace-relative paths and the index freshness', async () => {
      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts' }, referencingProvider(references));

      expect(() => JSON.parse(text)).toThrow();
      expect(text).toContain('meta(indexedAt,stale)\n[2026-11-08T00:00:00.000Z,false]');
      expect(text).toContain('referencingFiles(path,type,line,module)\n[src/b.ts,import,3,./a]');
      expect(text).toContain('src/b.ts');
      expect(text).toContain(String.raw`[\[external:d.ts\],import,1,../a]`);
      expect(text).not.toContain('/workspace');
      expect(text).not.toContain('/elsewhere');
    });

    it('returns readable markdown on request', async () => {
      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts', response_format: 'markdown' }, referencingProvider(references));

      expect(text).toMatch(/^# Files importing `src\/a.ts`/);
      expect(text).toContain('| src/b.ts |');
      expect(text).not.toContain('/workspace');
    });

    it('returns the redacted JSON payload on request', async () => {
      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts', response_format: 'json' }, referencingProvider(references));

      expect(JSON.parse(text)).toEqual({
        targetPath: 'src/a.ts',
        referencingFileCount: 2,
        referencingFiles: [
          { path: 'src/b.ts', relativePath: 'src/b.ts', type: 'import', line: 3, module: './a' },
          { path: '[external:d.ts]', relativePath: '[external:d.ts]', type: 'import', line: 1, module: '../a' },
        ],
      });
    });

    it('refuses an unknown format, naming the accepted ones (#769)', async () => {
      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts', response_format: 'yaml' }, referencingProvider(references));

      expect(JSON.parse(text)).toEqual({ error: '"response_format" must be one of toon, json, markdown; got "yaml".' });
    });

    it('keeps an empty result readable in every format', async () => {
      const input = { targetPath: '/workspace/src/a.ts' };
      const toon = await invokeText(TOOL, input, referencingProvider([]));
      const markdown = await invokeText(TOOL, { ...input, response_format: 'markdown' }, referencingProvider([]));
      const json = await invokeText(TOOL, { ...input, response_format: 'json' }, referencingProvider([]));

      expect(toon).toContain('data(targetPath,referencingFileCount,referencingFiles)\n[src/a.ts,0,]');
      expect(markdown).toContain('- Importers: 0');
      expect(JSON.parse(json)).toEqual({ targetPath: 'src/a.ts', referencingFileCount: 0, referencingFiles: [] });
    });

    it('keeps an error readable in every format', async () => {
      const failing = () => createProvider({
        spider: {
          findReferencingFilesThroughBarrels: vi.fn().mockRejectedValue(new Error('cannot read src/a.ts')),
          getIndexStatus: vi.fn().mockReturnValue({ state: 'indexing' }),
        },
      });
      const input = { targetPath: '/workspace/src/a.ts' };

      const toon = await invokeText(TOOL, input, failing());
      const markdown = await invokeText(TOOL, { ...input, response_format: 'markdown' }, failing());
      const json = await invokeText(TOOL, { ...input, response_format: 'json' }, failing());

      expect(toon).toBe('errors(message)\n[cannot read src/a.ts]');
      expect(markdown).toContain('**Error:** cannot read');
      expect(JSON.parse(json)).toEqual({ error: 'cannot read src/a.ts' });
    });

    it('reports no freshness without a dependency index', async () => {
      const provider = createProvider();
      vi.mocked(provider.getSpiderForLmTools).mockReturnValue(undefined);

      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts' }, provider);

      expect(text).toBe('errors(message)\n[No workspace open or dependency index not initialized.]');
    });

    it('reports a stale index only while an index pass or a file change job runs', async () => {
      const input = { targetPath: '/workspace/src/a.ts' };
      const withPending = (pending: number, state = 'complete') => Object.assign(
        referencingProvider(references, { state, completedAt: Date.UTC(2026, 10, 8) }),
        { fileChangeScheduler: { getPendingCount: () => pending } },
      );

      expect(await invokeText(TOOL, input, withPending(1))).toContain('meta(indexedAt,stale)\n[2026-11-08T00:00:00.000Z,true]');
      expect(await invokeText(TOOL, input, withPending(0))).toContain('meta(indexedAt,stale)\n[2026-11-08T00:00:00.000Z,false]');
      expect(await invokeText(TOOL, input, withPending(0, 'validating'))).toContain('[2026-11-08T00:00:00.000Z,true]');
    });

    it('reports an index pass that never completed as not indexed yet and stale', async () => {
      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts' }, referencingProvider(references, { state: 'indexing' }));

      expect(text).toContain('meta(indexedAt,stale)\n[,true]');
    });

    it('reports a restored index with no pass in this session as fresh, with no indexedAt', async () => {
      const text = await invokeText(TOOL, { targetPath: '/workspace/src/a.ts' }, referencingProvider(references, { state: 'idle' }));

      expect(text).toContain('meta(indexedAt,stale)\n[,false]');
    });

    it('encodes graph context with its own TOON sections', async () => {
      executeGraphContextWithIndexes.mockResolvedValueOnce({
        indexRevision: 'r1', fresh: true, mode: 'search', tokenEstimate: 10, truncated: false,
        seeds: [], nodes: [{ id: 'n1', kind: 'file', name: 'a.ts', path: '/workspace/src/a.ts' }],
        edges: [], paths: [], ambiguous: [], omitted: { nodes: 0, edges: 0 }, nextQueries: [],
      });
      const callGraphService = { ...liveIndex({ getDb: vi.fn() }) };

      const text = await invokeText('graph-it-live_graph_context', { question: 'auth' }, createProvider({ callGraphService }));

      expect(text).toContain('graph_context(indexRevision,fresh,mode,tokenEstimate,truncated,nextCursor)\n[r1,true,search,10,false,]');
      expect(text).toContain('src/a.ts');
      expect(text).not.toContain('/workspace');
    });

    it('asks the query engine for a TOON subgraph only when TOON is requested', async () => {
      queryEngineQuery.mockReset();
      queryEngineQuery.mockResolvedValue({
        question: 'auth', extractedKeywords: ['auth'], nodeCount: 1, edgeCount: 0,
        nodes: [{ id: 'n1', name: 'login', type: 'function', path: '/workspace/src/auth.ts' }], edges: [],
        json: JSON.stringify({ nodes: [{ id: 'login', n: 'login', t: 'Function', p: '/workspace/src/auth.ts', l: 1, r: 0.9 }], edges: [], nodeCount: 1, edgeCount: 0, truncated: false }),
        meta: { llmProvider: 'none', keywordExtractionMs: 0, bfsMs: 0, totalMs: 1, tokenEstimate: 5, truncated: false },
      });
      const callGraphService = { ...liveIndex({ getDb: () => ({}) }) };

      const toon = await invokeText('graph-it-live_query_natural_language', { question: 'auth' }, createProvider({ callGraphService }));
      expect(queryEngineQuery).toHaveBeenLastCalledWith(expect.objectContaining({ outputFormat: 'toon' }));
      expect(toon).toContain('query(question,keywords,llmProvider,totalMs,tokenEstimate)');
      expect(toon).toContain('login');
      expect(toon).not.toContain('/workspace');

      await invokeText('graph-it-live_query_natural_language', { question: 'auth', response_format: 'markdown' }, createProvider({ callGraphService }));
      expect(queryEngineQuery).toHaveBeenLastCalledWith(expect.objectContaining({ outputFormat: 'json' }));
    });
  });
});

describe('LmToolsService call graph freshness (#867)', () => {
  const logger = createLogger();

  function serviceWith(ensureFreshForQuery: ReturnType<typeof vi.fn>) {
    registeredTools.clear();
    const callGraphService = { getCallGraphIndexerForLmTools: vi.fn().mockReturnValue({ getDb: () => ({ exec: () => [] }) }), ensureFreshForQuery, getGraphExtractorForLmTools: vi.fn() };
    new LmToolsService({ provider: createProvider({ callGraphService }), logger }).registerAll();
  }

  it.each([
    ['graph-it-live_query_call_graph', { filePath: '/workspace/a.ts', symbolName: 'f' }],
    ['graph-it-live_graph_context', { question: 'what calls f' }],
    ['graph-it-live_query_natural_language', { question: 'what calls f' }],
  ])('%s applies pending edits first and reports a re-index as an error', async (tool, input) => {
    const ensureFreshForQuery = vi.fn().mockRejectedValue(new Error('call graph is re-indexing, retry'));
    serviceWith(ensureFreshForQuery);

    expect(await invokeTool(tool, input)).toEqual({ error: 'call graph is re-indexing, retry' });
    expect(ensureFreshForQuery).toHaveBeenCalledWith('/workspace');
  });

  it('export_architecture_diagram freshens the index a flow reads', async () => {
    const ensureFreshForQuery = vi.fn().mockRejectedValue(new Error('call graph is re-indexing, retry'));
    serviceWith(ensureFreshForQuery);
    exportArchitectureDiagram.mockImplementationOnce(async (...args: unknown[]) => (args[4] as () => Promise<unknown>)());

    expect(await invokeTool('graph-it-live_export_architecture_diagram', { view: 'flow', filePath: 'src/a.ts', symbolName: 'f' }))
      .toEqual({ error: 'call graph is re-indexing, retry' });
    expect(ensureFreshForQuery).toHaveBeenCalledTimes(1);
  });

  it('get_symbol_callers freshens the call graph and falls back while it re-indexes', async () => {
    const ensureFreshForQuery = vi.fn().mockRejectedValue(new Error('call graph is re-indexing, retry'));
    serviceWith(ensureFreshForQuery);

    const result = await invokeTool('graph-it-live_get_symbol_callers', { filePath: '/workspace/a.ts', symbolName: 'f' });

    expect(ensureFreshForQuery).toHaveBeenCalledTimes(1);
    expect(result).not.toEqual({ error: 'call graph is re-indexing, retry' });
  });
});

describe('a .ts file on the symbol tools', () => {
  it('keeps the file-level answer of verify_dependency_usage', async () => {
    const spider = { verifyDependencyUsage: vi.fn().mockResolvedValue(true) };
    new LmToolsService({ provider: createProvider({ spider }), logger: createLogger() }).registerAll();

    const result = await invokeTool('graph-it-live_verify_dependency_usage', { sourceFile: '/workspace/src/a.ts', targetFile: '/workspace/src/b.ts' });

    expect(result).toMatchObject({ isUsed: true });
  });
});
