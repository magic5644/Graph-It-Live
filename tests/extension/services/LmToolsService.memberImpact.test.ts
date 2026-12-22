/**
 * The symbol language model tools on a method of a non-C# file (#975): real extractor and call graph index on a
 * throwaway workspace, a mocked Spider for the symbol graph.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  root: '',
  tools: new Map<string, { invoke: (options: unknown, token: unknown) => Promise<{ content: Array<{ value: string }> }> }>(),
}));

vi.mock('vscode', () => {
  class LanguageModelTextPart { constructor(public readonly value: string) {} }
  class LanguageModelToolResult { constructor(public readonly content: LanguageModelTextPart[]) {} }
  return {
    lm: { registerTool: (name: string, handler: never) => { state.tools.set(name, handler); return { dispose() {} }; } },
    workspace: { get workspaceFolders() { return [{ uri: { fsPath: state.root } }]; } },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError: class extends Error {},
  };
});

import type { CallGraphIndexer } from '@/analyzer/callgraph/CallGraphIndexer';
import type { GraphProvider } from '@/extension/GraphProvider';
import { CALL_GRAPH_NOT_BUILT } from '@/extension/services/LmCsharpTools';
import { LmToolsService } from '@/extension/services/LmToolsService';
import { createTreeSitterHarness } from '../../analyzer/callgraph/treeSitterHarness';

const FILES: Record<string, string> = {
  'two.ts': 'export class A {\n  run(): void {}\n  idle(): void {}\n}\nexport class B {\n  run(): void {}\n}\n',
  'use.ts': "import { A } from './two';\nexport function useA(a: A): void { a.run(); }\n",
};

describe('methods on the symbol language model tools (#975)', () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  let callGraph: unknown;
  const spider = {
    getSymbolGraph: vi.fn(async () => ({ symbols: [], dependencies: [] })),
    getSymbolDependents: vi.fn(async () => []),
  };

  async function invoke(tool: string, symbolName: string): Promise<Record<string, unknown>> {
    const input = { filePath: path.join(harness.root, 'two.ts'), symbolName, response_format: 'json' };
    const result = await state.tools.get(`graph-it-live_${tool}`)!.invoke({ input }, { isCancellationRequested: false });
    return JSON.parse(result.content[0].value) as Record<string, unknown>;
  }

  beforeAll(async () => {
    harness = await createTreeSitterHarness('gil-lm-member-');
    state.root = harness.root;
    for (const [name, source] of Object.entries(FILES)) writeFileSync(path.join(harness.root, name), source);
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
    callGraph = { ensureFreshForQuery: async () => indexer };
    const provider = {
      getSpiderForLmTools: () => spider,
      getWorkspaceRoot: () => harness.root,
      getCallGraphViewServiceForLmTools: () => callGraph,
    } as unknown as GraphProvider;
    new LmToolsService({ provider, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, extensionPath: harness.root }).registerAll();
  }, 60_000);

  afterAll(async () => {
    indexer.dispose();
    await harness.dispose();
  });

  it('lists the callers of a method with what the answer does not prove', async () => {
    const impact = await invoke('get_impact_analysis', 'A.run');
    expect(impact).toMatchObject({ totalImpactCount: 1, symbolName: 'A.run', dataSource: 'call-graph' });
    expect(impact.note).toContain('some callers may be missing');
    const dependents = await invoke('get_symbol_dependents', 'A.run');
    expect(dependents).toMatchObject({ dependentCount: 1, dataSource: 'call-graph' });
    expect(dependents.note).toBe(impact.note);
  });

  it.each(['get_impact_analysis', 'get_symbol_dependents'])('%s notes that no caller found is not proof', async (tool) => {
    expect((await invoke(tool, 'idle')).note).toContain('does not prove the change is safe');
  });

  it.each(['get_impact_analysis', 'get_symbol_dependents'])('%s reports an ambiguous method name', async (tool) => {
    expect(JSON.stringify(await invoke(tool, 'run'))).toContain('A.run (line 2), B.run (line 6)');
  });

  it('says the call graph is not built instead of answering', async () => {
    const built = callGraph;
    callGraph = null;
    try {
      expect(JSON.stringify(await invoke('get_impact_analysis', 'A.run'))).toContain(CALL_GRAPH_NOT_BUILT);
    } finally {
      callGraph = built;
    }
  });
});
