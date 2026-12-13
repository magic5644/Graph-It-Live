/**
 * The symbol language model tools on `.cs` files (#913): real extractor and call graph index on a throwaway
 * workspace, a mocked Spider for the symbol graph. The answers are the MCP tools' (same mappers).
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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

const HUB_CALLERS = 1100;
const FILES: Record<string, string> = {
  'Svc.cs': [
    'class Svc {',
    '  void Run() { Step(); }',
    '  void Step() { Leaf(); }',
    '  void Leaf() { }',
    '  void Write(string a) { Leaf(); }',
    '  void Write(string a, int b) { Leaf(); }',
    '  void Ping() { Pong(); }',
    '  void Pong() { Ping(); }',
    '}',
    '',
  ].join('\n'),
  'Use.cs': 'class Use { void Go(Svc s) { s.Run(); s.Leaf(); } }\n',
  'Hub.cs': `class Hub { public void Target() { }\n${Array.from({ length: HUB_CALLERS }, (_, i) => `  void C${i}() { Target(); }`).join('\n')}\n}\n`,
  'note.ts': 'export const a = 1;\n',
};

describe('C# on the symbol language model tools (#913)', () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  let callGraph: unknown;
  const spider = {
    getSymbolGraph: vi.fn(),
    getSymbolDependents: vi.fn(),
    getSymbolUsesBetween: vi.fn(),
    traceFunctionExecution: vi.fn(),
    verifyDependencyUsage: vi.fn(),
    analyze: vi.fn(),
    findReferencingFiles: vi.fn(),
    getIndexStatus: vi.fn(() => ({ state: 'complete' })),
  };
  const file = (name: string) => path.join(harness.root, name);

  async function invoke(tool: string, input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = await state.tools.get(`graph-it-live_${tool}`)!.invoke({ input: { response_format: 'json', ...input } }, { isCancellationRequested: false });
    return JSON.parse(result.content[0].value) as Record<string, unknown>;
  }

  beforeAll(async () => {
    harness = await createTreeSitterHarness('gil-lm-cs-');
    state.root = harness.root;
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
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

  beforeEach(() => {
    for (const fn of Object.values(spider)) fn.mockReset();
    spider.getIndexStatus.mockReturnValue({ state: 'complete' });
    spider.getSymbolGraph.mockResolvedValue({ symbols: [], dependencies: [] });
    spider.analyze.mockResolvedValue([]);
    spider.findReferencingFiles.mockResolvedValue([]);
    callGraph = { getCallGraphIndexerForLmTools: () => indexer, ensureFreshForQuery: vi.fn(async () => indexer) };
  });

  describe('trace_function_execution', () => {
    it('follows the callees of a member through the call graph, never the symbol graph', async () => {
      const result = await invoke('trace_function_execution', { filePath: file('Svc.cs'), symbolName: 'Run', maxDepth: 5 });
      expect(result).toMatchObject({ dataSource: 'call-graph', callCount: 2, maxDepthReached: false });
      expect((result.callChain as Array<{ depth: number; line: number }>).map((e) => [e.depth, e.line])).toEqual([[1, 2], [2, 3]]);
      expect(spider.traceFunctionExecution).not.toHaveBeenCalled();
    });

    it('names the closest symbol for an unknown one', async () => {
      const result = await invoke('trace_function_execution', { filePath: file('Svc.cs'), symbolName: 'Rnu' });
      expect(result.error).toContain("Symbol 'Rnu' not found in Svc.cs");
      expect(result.error).toContain('Run');
    });

    it('lists the declarations of an ambiguous name, startLine and symbolId choose one', async () => {
      const ambiguous = await invoke('trace_function_execution', { filePath: file('Svc.cs'), symbolName: 'Write' });
      expect(ambiguous.error).toMatch(/Write.*2 declarations/);
      const byLine = await invoke('trace_function_execution', { filePath: file('Svc.cs'), symbolName: 'Write', startLine: 5 });
      expect(byLine).toMatchObject({ callCount: 1, rootSymbol: { symbolName: 'Write' } });
      const byId = await invoke('trace_function_execution', { filePath: file('Svc.cs'), symbolName: 'Write', symbolId: (byLine.rootSymbol as { id: string }).id });
      expect(byId.callChain).toEqual(byLine.callChain);
    });

    it('refuses a selector on a file that is not C#', async () => {
      const result = await invoke('trace_function_execution', { filePath: file('note.ts'), symbolName: 'a', startLine: 1 });
      expect(result.error).toBe('symbolId and startLine are supported for C# files only; got note.ts');
    });

    it('reports a missing file as an error naming it', async () => {
      const result = await invoke('trace_function_execution', { filePath: file('Missing.cs'), symbolName: 'Run' });
      expect(result.error).toContain('Missing.cs');
    });

    it('asks to build the call graph when the service is absent', async () => {
      callGraph = null;
      expect(await invoke('trace_function_execution', { filePath: file('Svc.cs'), symbolName: 'Run' })).toEqual({ error: CALL_GRAPH_NOT_BUILT });
    });
  });

  describe('get_impact_analysis and get_symbol_dependents', () => {
    it('lists the callers of a member from the call graph, every relation a runtime use', async () => {
      const result = await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Leaf' });
      expect(result).toMatchObject({ dataSource: 'call-graph', totalImpactCount: 4, typeOnlyCount: 0 });
      expect(result.impactedItems).toSatisfy((items: Array<{ usageType: string }>) => items.every((item) => item.usageType === 'runtime'));
      expect(spider.getSymbolDependents).not.toHaveBeenCalled();
    });

    it('walks to maxDepth only with includeTransitive', async () => {
      const direct = await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Leaf' });
      const deep = await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Leaf', includeTransitive: true, maxDepth: 3 });
      expect(deep.totalImpactCount as number).toBeGreaterThan(direct.totalImpactCount as number);
    });

    it('answers a type from the symbol graph, direct users only', async () => {
      spider.getSymbolGraph.mockResolvedValue({ symbols: [{ id: `${file('Svc.cs')}:Svc`, name: 'Svc', category: 'class', line: 1 }] });
      spider.getSymbolDependents.mockResolvedValue([{ sourceSymbolId: `${file('Use.cs')}:Use`, targetFilePath: file('Svc.cs') }]);
      const result = await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Svc' });
      expect(result).toMatchObject({ dataSource: 'symbol-graph', totalImpactCount: 1 });
      expect(spider.getSymbolDependents).toHaveBeenCalledWith(file('Svc.cs'), 'Svc');
      const transitive = await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Svc', includeTransitive: true });
      expect(transitive.error).toContain("Transitive impact of the C# type 'Svc' is not available");
    });

    it('cuts a hub at 1000 relations and says how to read the rest', async () => {
      const result = await invoke('get_impact_analysis', { filePath: file('Hub.cs'), symbolName: 'Target' });
      expect(result).toMatchObject({ truncated: true, nextOffset: 1000, totalImpactCount: 1000 });
      expect(result.nextPageCommand).toMatch(/^graph-it tool query_call_graph --filePath 'Hub\.cs' --symbolName 'Target' --direction callers --depth 1 --offset 1000$/);
    });

    it('reports an ambiguous name and an unknown one', async () => {
      expect((await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Write' })).error).toMatch(/2 declarations/);
      expect((await invoke('get_impact_analysis', { filePath: file('Svc.cs'), symbolName: 'Lef' })).error).toContain("Symbol 'Lef' not found");
    });

    it('refuses a selector on a file that is not C#, and a missing file', async () => {
      expect((await invoke('get_impact_analysis', { filePath: file('note.ts'), symbolName: 'a', symbolId: 'x' })).error).toContain('C# files only');
      expect((await invoke('get_impact_analysis', { filePath: file('Missing.cs'), symbolName: 'Run' })).error).toContain('Missing.cs');
    });

    it('lists the dependents of a member (callers) and of a type (users)', async () => {
      const member = await invoke('get_symbol_dependents', { filePath: file('Svc.cs'), symbolName: 'Leaf' });
      expect(member).toMatchObject({ dependentCount: 4, dataSource: 'call-graph' });
      spider.getSymbolGraph.mockResolvedValue({ symbols: [{ id: `${file('Svc.cs')}:Svc`, name: 'Svc', category: 'class', line: 1 }] });
      spider.getSymbolDependents.mockResolvedValue([{ sourceSymbolId: `${file('Use.cs')}:Use`, targetFilePath: file('Svc.cs') }]);
      const type = await invoke('get_symbol_dependents', { filePath: file('Svc.cs'), symbolName: 'Svc' });
      expect(type).toMatchObject({ dependentCount: 1, dataSource: 'symbol-graph', dependents: [{ relativePath: 'Use.cs' }] });
    });

    it('get_symbol_dependents chooses one overload by startLine and refuses a selector on a file that is not C#', async () => {
      expect((await invoke('get_symbol_dependents', { filePath: file('Svc.cs'), symbolName: 'Write' })).error).toMatch(/2 declarations/);
      const byLine = await invoke('get_symbol_dependents', { filePath: file('Svc.cs'), symbolName: 'Write', startLine: 5 });
      expect(byLine).toMatchObject({ dataSource: 'call-graph' });
      expect(byLine.error).toBeUndefined();
      expect((await invoke('get_symbol_dependents', { filePath: file('note.ts'), symbolName: 'a', startLine: 1 })).error)
        .toBe('symbolId and startLine are supported for C# files only; got note.ts');
    });
  });

  describe('get_symbol_callers', () => {
    it('builds the index on demand and lists the callers', async () => {
      const result = await invoke('get_symbol_callers', { filePath: file('Svc.cs'), symbolName: 'Leaf' });
      expect(result).toMatchObject({ source: 'call-graph', callerCount: 3 });
      expect((callGraph as { ensureFreshForQuery: ReturnType<typeof vi.fn> }).ensureFreshForQuery).toHaveBeenCalledWith(harness.root);
    });

    it('errors on an unknown symbol instead of answering an empty list', async () => {
      const result = await invoke('get_symbol_callers', { filePath: file('Svc.cs'), symbolName: 'Lef' });
      expect(result.error).toContain("Symbol 'Lef' not found");
    });

    it('errors only when the call graph service is absent', async () => {
      callGraph = null;
      expect(await invoke('get_symbol_callers', { filePath: file('Svc.cs'), symbolName: 'Leaf' })).toEqual({ error: CALL_GRAPH_NOT_BUILT });
    });
  });

  describe('verify_dependency_usage', () => {
    it('lists the symbols the source uses and the count', async () => {
      spider.getSymbolUsesBetween.mockResolvedValue({ usedSymbols: ['Svc.cs:Svc', 'Svc.cs:Svc.Run'], usedSymbolCount: 2 });
      const result = await invoke('verify_dependency_usage', { sourceFile: file('Use.cs'), targetFile: file('Svc.cs') });
      expect(result).toMatchObject({ isUsed: true, usedSymbolCount: 2, usedSymbols: ['Svc.cs:Svc', 'Svc.cs:Svc.Run'] });
      expect(spider.verifyDependencyUsage).not.toHaveBeenCalled();
    });

    it('answers false and 0 for a using alone, and notes the symbols past 20', async () => {
      spider.getSymbolUsesBetween.mockResolvedValueOnce({ usedSymbols: [], usedSymbolCount: 0 });
      expect(await invoke('verify_dependency_usage', { sourceFile: file('Use.cs'), targetFile: file('Svc.cs') })).toMatchObject({ isUsed: false, usedSymbolCount: 0 });
      const many = Array.from({ length: 25 }, (_, i) => `Svc.cs:S${i}`);
      spider.getSymbolUsesBetween.mockResolvedValueOnce({ usedSymbols: many, usedSymbolCount: 25 });
      const result = await invoke('verify_dependency_usage', { sourceFile: file('Use.cs'), targetFile: file('Svc.cs') });
      expect(result).toMatchObject({ usedSymbolsOmitted: 5 });
      expect(result.usedSymbols).toHaveLength(20);
    });

    it('refuses a target that is not C#', async () => {
      const result = await invoke('verify_dependency_usage', { sourceFile: file('Use.cs'), targetFile: file('note.ts') });
      expect(result.error).toBe('verify_dependency_usage on a C# file needs a C# target; got note.ts.');
    });

    it('keeps a TypeScript pair on the file-level check', async () => {
      spider.verifyDependencyUsage.mockResolvedValue(true);
      expect(await invoke('verify_dependency_usage', { sourceFile: file('note.ts'), targetFile: file('note.ts') })).toEqual({ sourceFile: 'note.ts', targetFile: 'note.ts', isUsed: true });
    });
  });

  describe('generate_codemap and analyze_file_logic', () => {
    it('draws the calls between the members of the file without writing the persistent index', async () => {
      const indexFile = vi.spyOn(indexer, 'indexFile');
      const codemap = await invoke('generate_codemap', { filePath: file('Svc.cs') });
      expect(codemap.lineCount).toBe(10);
      expect((codemap.callFlow as Array<{ caller: string; callee: string }>).map((e) => `${e.caller}>${e.callee}`).sort()).toEqual([
        'Ping>Pong', 'Pong>Ping', 'Run>Step', 'Step>Leaf', 'Write:5>Leaf', 'Write:6>Leaf',
      ].sort());
      expect(codemap).toMatchObject({ hasCycle: true });
      expect(codemap.cycleSymbols).toEqual(expect.arrayContaining(['Ping', 'Pong']));
      spider.getSymbolGraph.mockResolvedValue({
        symbols: ['Run', 'Step', 'Leaf', 'Ping', 'Pong'].map((name, i) => ({ id: `${file('Svc.cs')}:${name}`, name, category: 'function', kind: 'method', line: i + 2, isExported: false, dependencies: [] })),
        dependencies: [],
      });
      const logic = await invoke('analyze_file_logic', { filePath: file('Svc.cs') });
      // The symbol graph here lacks Write: its two calls are counted, never silently lost.
      expect((logic.graph as { edges: unknown[] }).edges).toHaveLength(4);
      expect(logic).toMatchObject({ isPartial: true, warnings: ['2 call(s) not drawn: their name matches no single symbol of the file.'] });
      expect(indexFile).not.toHaveBeenCalled();
      indexFile.mockRestore();
    });

    it('fails when the file cannot be read, never an empty call flow', async () => {
      const big = file('Big.cs');
      writeFileSync(big, `class Big {}\n${'//'.padEnd(1024, 'x')}\n`.repeat(5 * 1024 + 8));
      const codemap = await invoke('generate_codemap', { filePath: big });
      expect(codemap.error).toBe('Call flow of Big.cs could not be read: too large');
      expect((await invoke('analyze_file_logic', { filePath: big })).error).toBe('Call flow of Big.cs could not be read: too large');
      expect((await invoke('generate_codemap', { filePath: file('Missing.cs') })).error).toBeDefined();
      mkdirSync(file('dir.cs'));
      expect((await invoke('generate_codemap', { filePath: file('dir.cs') })).error).toContain('could not be read');
      rmSync(file('dir.cs'), { recursive: true });
    });
  });
});
