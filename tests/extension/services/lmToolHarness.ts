/**
 * The language model tools under test without VS Code: `vi.mock('vscode', async () => (await import(…)).vscodeLmMock())`.
 * Never import `vscode`, or a module that does, statically here: the mock factory loads this file.
 */
import type { GraphProvider } from '@/extension/GraphProvider';

type LmTool = { invoke: (options: unknown, token: unknown) => Promise<{ content: Array<{ value: string }> }> };

export const lmState = { root: '', tools: new Map<string, LmTool>() };

export function vscodeLmMock() {
  class LanguageModelTextPart { constructor(public readonly value: string) {} }
  class LanguageModelToolResult { constructor(public readonly content: LanguageModelTextPart[]) {} }
  return {
    lm: { registerTool: (name: string, handler: LmTool) => { lmState.tools.set(name, handler); return { dispose() {} }; } },
    workspace: { get workspaceFolders() { return [{ uri: { fsPath: lmState.root } }]; } },
    LanguageModelTextPart,
    LanguageModelToolResult,
    CancellationError: class extends Error {},
  };
}

/** Registers the tools on `root`, answered by `spider` and the call graph service `callGraph()` returns at each call. */
export async function registerLmTools(root: string, spider: unknown, callGraph: () => unknown): Promise<void> {
  const { LmToolsService } = await import('@/extension/services/LmToolsService');
  lmState.root = root;
  const provider = {
    getSpiderForLmTools: () => spider,
    getWorkspaceRoot: () => root,
    getCallGraphViewServiceForLmTools: callGraph,
  } as unknown as GraphProvider;
  new LmToolsService({ provider, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, extensionPath: root }).registerAll();
}
