import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallGraphIndexer } from '@/analyzer/callgraph/CallGraphIndexer';
import { checkDecoratorsInDb } from '@/analyzer/callgraph/decoratorCheck';
import { findDecoratorsInDb } from '@/analyzer/callgraph/decoratorQuery';
import type { DecoratorApplicationRow } from '@/analyzer/callgraph/decoratorTypes';
import type { GraphProvider } from '../../../src/extension/GraphProvider';
import type { VsCodeLogger } from '../../../src/extension/extensionLogger';
import { LmToolsService } from '../../../src/extension/services/LmToolsService';
import { MCP_DECORATOR_STYLE } from '../../../src/mcp/tools/decorators';


const { registeredTools, registerToolFn } = vi.hoisted(() => {
  const registeredTools = new Map<string, { invoke: (...args: unknown[]) => Promise<unknown> }>();
  const registerToolFn = vi.fn((name: string, handler: { invoke: (...args: unknown[]) => Promise<unknown> }) => {
    registeredTools.set(name, handler);
    return { dispose: vi.fn() };
  });
  return { registeredTools, registerToolFn };
});

vi.mock('vscode', () => {
  class LanguageModelTextPart {
    constructor(public readonly value: string) {}
  }
  class LanguageModelToolResult {
    constructor(public readonly content: LanguageModelTextPart[]) {}
  }
  class CancellationError extends Error {}
  return {
    lm: { registerTool: registerToolFn },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
      getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
    },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError,
  };
});

const SQL_WASM_PATH = path.join(path.resolve(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm');
const token = { isCancellationRequested: false, onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) };

function row(spelled: string, args: string[]): DecoratorApplicationRow {
  return {
    ordinal: 0, target: 'method', declaration: 'list', className: 'Users', isStatic: false, visibility: 'public', spelled, isCall: true,
    identity: { kind: 'imported', name: spelled, module: '@nestjs/common', moduleIsPackage: true, importedFrom: '@nestjs/common', specifier: '@nestjs/common', via: [], reason: null },
    arguments: args.map((text) => ({ status: 'resolved', value: JSON.parse(text) as string, text })),
    decoratorLine: 3, decoratorCol: 3, declarationLine: 3, declarationCol: 18,
  };
}

describe('LmToolsService graph-it-live_find_decorators (#867)', () => {
  let indexer: CallGraphIndexer;
  let ensureFreshForQuery: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    registeredTools.clear();
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
    const members = [
      { ordinal: 0, kind: 'class' as const, name: 'Users', className: null, visibility: null, line: 2, col: 14, classLine: null, classCol: null },
      { ordinal: 1, kind: 'method' as const, name: 'list', className: 'Users', visibility: 'public' as const, line: 3, col: 18, classLine: 2, classCol: 14 },
      { ordinal: 2, kind: 'method' as const, name: 'create', className: 'Users', visibility: 'public' as const, line: 4, col: 3, classLine: 2, classCol: 14 },
    ];
    indexer.indexFile([], [], '/workspace/src/users.ts', 'typescript', 1, { applications: [row('Get', ['"/users"'])], members, parseError: null });
    ensureFreshForQuery = vi.fn(async () => indexer);
    const provider = {
      getSpiderForLmTools: vi.fn().mockReturnValue({ getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }) }),
      getWorkspaceRoot: vi.fn(() => '/workspace'),
      getCallGraphViewServiceForLmTools: vi.fn().mockReturnValue({ ensureFreshForQuery, getCallGraphIndexerForLmTools: () => indexer }),
    } as unknown as GraphProvider;
    new LmToolsService({ provider, logger: { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as VsCodeLogger }).registerAll();
  });

  afterEach(() => indexer.dispose());

  const invoke = async (input: Record<string, unknown>): Promise<string> => {
    const handler = registeredTools.get('graph-it-live_find_decorators');
    if (!handler) throw new Error('not registered');
    const result = await handler.invoke({ input }, token) as { content: { value: string }[] };
    return result.content[0].value;
  };

  it('answers like the MCP tool, from the freshened index (A8.5)', async () => {
    const answer = JSON.parse(await invoke({ decorator: 'Get', response_format: 'json' }));

    expect(ensureFreshForQuery).toHaveBeenCalledWith('/workspace');
    expect(answer).toEqual(findDecoratorsInDb(indexer.getDb(), '/workspace', { decorator: 'Get' }, MCP_DECORATOR_STYLE));
  });

  it("keeps '/users' as written in every format (F-12)", async () => {
    expect(JSON.parse(await invoke({ response_format: 'json' })).applications[0].arguments[0]).toEqual({ status: 'resolved', value: '/users', text: '"/users"' });
    expect(await invoke({ response_format: 'toon' })).toContain('/users');
    expect(await invoke({ response_format: 'markdown' })).toContain('`"/users"`');
    expect(await invoke({})).not.toContain('[external:');
  });

  it('returns a failed check as a result, not an error, like the MCP tool (#868, A8.5, B4.5)', async () => {
    const question = { require: 'Get', scope: 'src', target: 'method' as const };
    const answer = JSON.parse(await invoke({ ...question, response_format: 'json' }));

    expect(answer).toEqual(checkDecoratorsInDb(indexer.getDb(), '/workspace', question, MCP_DECORATOR_STYLE));
    expect(answer).toMatchObject({ status: 'fail', counts: { checked: 2, satisfied: 1, missing: 1 }, missing: [{ file: 'src/users.ts', name: 'create', className: 'Users', line: 4, column: 3 }] });
    expect(answer.error).toBeUndefined();
    expect(JSON.parse(await invoke({ require: 'Get', scope: 'src', response_format: 'json' })).error).toBe(
      'Check mode needs scope and target with require; missing: target. Example: graph-it-live_find_decorators require Injectable scope src/** target class.',
    );
  });

  it('returns the query failures and the re-indexing state as errors (A8.6)', async () => {
    expect(JSON.parse(await invoke({ decorator: 'Gte', response_format: 'json' })).error).toContain('Next: run graph-it-live_find_decorators without decorator to list all.');
    expect(JSON.parse(await invoke({ target: 'field', response_format: 'json' })).error).toBe('"target" must be one of class, method; got "field".');

    ensureFreshForQuery.mockRejectedValueOnce(new Error('call graph is re-indexing, retry'));
    expect(JSON.parse(await invoke({ response_format: 'json' }))).toEqual({ error: 'call graph is re-indexing, retry' });
  });
});
