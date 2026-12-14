import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphProvider } from '@/extension/GraphProvider';
import type { VsCodeLogger } from '@/extension/extensionLogger';
import { LmToolsService } from '@/extension/services/LmToolsService';

const { tools, analyzerCtor } = vi.hoisted(() => ({
  tools: new Map<string, { invoke: (...args: unknown[]) => Promise<unknown> }>(),
  analyzerCtor: vi.fn(),
}));

vi.mock('vscode', () => ({
  lm: { registerTool: (name: string, handler: { invoke: (...args: unknown[]) => Promise<unknown> }) => { tools.set(name, handler); return { dispose: () => undefined }; } },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
  LanguageModelTextPart: class { constructor(public readonly value: string) {} },
  LanguageModelToolResult: class { constructor(public readonly content: unknown[]) {} },
  CancellationError: class extends Error {},
}));
vi.mock('@/analyzer/ReviewGateAnalyzer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/analyzer/ReviewGateAnalyzer')>()),
  ReviewGateAnalyzer: vi.fn().mockImplementation(function (...args: unknown[]) {
    analyzerCtor(...args);
    return { analyzeWithDelta: async () => ({ changedFiles: [] }) };
  }),
}));
vi.mock('@/analyzer/cache/ReviewCache', () => ({
  ReviewCache: vi.fn().mockImplementation(function () {
    return { getOrCompute: async (_p: unknown, compute: () => Promise<unknown>) => ({ result: await compute() }) };
  }),
}));

describe('review_pr LM tool analyzer construction', () => {
  beforeEach(() => { tools.clear(); analyzerCtor.mockClear(); });

  const invoke = async (extensionPath: string | undefined): Promise<void> => {
    const provider = { getSpiderForLmTools: () => ({}), getWorkspaceRoot: () => '/ws' } as unknown as GraphProvider;
    const logger = { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as VsCodeLogger;
    new LmToolsService({ provider, logger, extensionPath }).registerAll();
    await tools.get('graph-it-live_review_pr')?.invoke({ input: { baseRef: 'main', response_format: 'json' } }, {});
  };

  it('passes the extension path as the 4th constructor argument', async () => {
    await invoke('/ext');
    expect(analyzerCtor.mock.calls[0][0]).toBe('/ws');
    expect(analyzerCtor.mock.calls[0][2]).toBeUndefined();
    expect(analyzerCtor.mock.calls[0][3]).toBe('/ext');
  });

  it('passes undefined when the service has no extension path', async () => {
    await invoke(undefined);
    expect(analyzerCtor.mock.calls[0][3]).toBeUndefined();
  });
});
