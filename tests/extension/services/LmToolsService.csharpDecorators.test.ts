import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CallGraphIndexer } from '@/analyzer/callgraph/CallGraphIndexer';
import type { GraphProvider } from '../../../src/extension/GraphProvider';
import type { VsCodeLogger } from '../../../src/extension/extensionLogger';
import { LmToolsService } from '../../../src/extension/services/LmToolsService';
import { indexed, type Harness } from '../../analyzer/callgraph/csharpAttributeHarness';
import { createTreeSitterHarness } from '../../analyzer/callgraph/treeSitterHarness';

const { registeredTools, registerToolFn } = vi.hoisted(() => {
  const registeredTools = new Map<string, { invoke: (...args: unknown[]) => Promise<unknown> }>();
  const registerToolFn = vi.fn((name: string, handler: { invoke: (...args: unknown[]) => Promise<unknown> }) => {
    registeredTools.set(name, handler);
    return { dispose: vi.fn() };
  });
  return { registeredTools, registerToolFn };
});

const rootRef = vi.hoisted(() => ({ root: '' }));

vi.mock('vscode', () => {
  class LanguageModelTextPart { constructor(public readonly value: string) {} }
  class LanguageModelToolResult { constructor(public readonly content: LanguageModelTextPart[]) {} }
  class CancellationError extends Error {}
  return {
    lm: { registerTool: registerToolFn },
    workspace: { get workspaceFolders() { return [{ uri: { fsPath: rootRef.root } }]; }, getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }) },
    LanguageModelTextPart, LanguageModelToolResult, CancellationError,
  };
});

const token = { isCancellationRequested: false, onCancellationRequested: vi.fn(() => ({ dispose: vi.fn() })) };

// Real U+200D in an identifier, a real U+202E in a string argument; the global using sits in a second file.
const FILES = {
  'src/G.cs': 'global using Acme.Sec;\n',
  'src/Sec.cs': 'namespace Acme.Sec;\npublic class MineAttribute : System.Attribute { public MineAttribute(string s) {} }\n',
  'src/Plain.cs': 'namespace App;\npublic class P { }\n',
  'src/Use.cs': 'namespace App;\n[Mine("a\u202Eb", Roles = "x")]\n[Fo\u200Do]\npublic class C { }\n',
};

describe('LmToolsService graph-it-live_find_decorators on C# attributes (#924)', () => {
  let harness: Harness;
  let indexer: CallGraphIndexer;

  beforeAll(async () => {
    harness = await createTreeSitterHarness('gil-lm-cs-');
    rootRef.root = harness.root;
    indexer = await indexed(harness, FILES);
    const provider = {
      getSpiderForLmTools: vi.fn().mockReturnValue({ getIndexStatus: vi.fn().mockReturnValue({ state: 'complete' }) }),
      getWorkspaceRoot: vi.fn(() => harness.root),
      getCallGraphViewServiceForLmTools: vi.fn().mockReturnValue({ ensureFreshForQuery: vi.fn(async () => indexer), getCallGraphIndexerForLmTools: () => indexer }),
    } as unknown as GraphProvider;
    new LmToolsService({ provider, logger: { error: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn() } as unknown as VsCodeLogger }).registerAll();
  });
  afterAll(async () => { indexer.dispose(); await harness.dispose(); });

  const invoke = async (input: Record<string, unknown>): Promise<string> => {
    const handler = registeredTools.get('graph-it-live_find_decorators');
    if (!handler) throw new Error('not registered');
    return ((await handler.invoke({ input }, token)) as { content: { value: string }[] }).content[0].value;
  };

  it('puts resolvedType, a named argument and the escaped identifier in code spans, with no invisible character', async () => {
    const markdown = await invoke({ response_format: 'markdown' });

    expect(markdown).toContain('`Acme.Sec.MineAttribute`');
    expect(markdown).toContain('Roles = ');
    expect(markdown).toMatch(/Fo\\+u\{200D\}o/);
    expect(markdown).toContain('global using in "src/G.cs"');
    expect(markdown).not.toMatch(/[\u200D\u202E]/);
    expect(markdown).not.toContain(harness.root);
  });

  it('keeps the reason relative and escaped in JSON', async () => {
    const answer = JSON.parse(await invoke({ response_format: 'json' }));
    const mine = answer.applications.find((a: { decorator: string }) => a.decorator === 'Mine');

    expect(mine.identity.resolvedType).toBe('Acme.Sec.MineAttribute');
    expect(mine.arguments[1]).toMatchObject({ name: 'Roles', nameKind: 'property' });
    expect(JSON.stringify(answer)).not.toContain(harness.root);
    expect(JSON.stringify(answer)).not.toMatch(/[\u200D\u202E]/);
  });

  it('checks --require on a scope holding .cs files: a class carrying it passes, a class without it fails', async () => {
    const pass = JSON.parse(await invoke({ require: 'Mine', scope: 'src/Use.cs', target: 'class', response_format: 'json' }));
    expect(pass.status).toBe('pass');
    expect(JSON.stringify(pass)).not.toContain(harness.root);

    const fail = JSON.parse(await invoke({ require: 'Mine', scope: 'src/Plain.cs', target: 'class', response_format: 'json' }));
    expect(fail.status).toBe('fail');
    expect(fail.counts.missing).toBe(1);
  });

  it('answers a bad wildcard and an unknown name with an actionable error', async () => {
    expect(JSON.parse(await invoke({ require: 'Http*x', scope: 'src', target: 'class', response_format: 'json' })).error)
      .toContain('wildcard that is not the last character');
    expect(JSON.parse(await invoke({ decorator: 'Mien', response_format: 'json' })).error).toContain('Closest names found: Mine');
  });
});
