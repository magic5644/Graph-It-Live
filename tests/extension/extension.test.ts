import { beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (...args: never[]) => unknown;
interface Folder { name: string; uri: { fsPath: string; toString(): string } }

const h = vi.hoisted(() => {
  const disposable = () => ({ dispose: vi.fn() });
  const commands = new Map<string, Handler>();
  const events: Record<string, Handler> = {};
  const listen = (name: string) => (handler: Handler) => { events[name] = handler; return disposable(); };
  const vscode = {
    window: {
      activeTextEditor: undefined,
      activeColorTheme: { kind: 2 },
      createOutputChannel: vi.fn(disposable),
      showErrorMessage: vi.fn(),
      showWarningMessage: vi.fn(),
      showInformationMessage: vi.fn(async (): Promise<string | undefined> => undefined),
      showQuickPick: vi.fn(),
      showSaveDialog: vi.fn(),
      showTextDocument: vi.fn(),
      onDidChangeActiveColorTheme: listen('theme'),
      registerUriHandler: ({ handleUri }: { handleUri: Handler }) => listen('uri')(handleUri),
      registerWebviewViewProvider: vi.fn(disposable),
    },
    workspace: {
      workspaceFolders: undefined as Folder[] | undefined,
      setting: '',
      update: vi.fn(),
      getConfiguration: () => ({ get: () => vscode.workspace.setting, update: vscode.workspace.update }),
      onDidSaveTextDocument: listen('save'),
      onDidChangeConfiguration: listen('configuration'),
      onDidChangeWorkspaceFolders: listen('folders'),
    },
    commands: {
      registerCommand: (id: string, handler: Handler) => { commands.set(id, handler); return disposable(); },
      executeCommand: vi.fn(),
    },
    env: { clipboard: { writeText: vi.fn() } },
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    Position: class { constructor(readonly line: number, readonly character: number) {} },
    Range: class { constructor(readonly start: unknown, readonly end: unknown) {} },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3 },
    ConfigurationTarget: { Workspace: 2 },
  };
  const provider = {
    fileChangeScheduler: {} as object | undefined,
    getSpiderForLmTools: vi.fn(),
    getWorkspaceRoot: vi.fn((): string | undefined => '/ws/a'),
    setCallGraphViewService: vi.fn(),
    setFlowDiagramService: vi.fn(),
    setBranchWatchRegistration: vi.fn(),
    setViewModeCallgraph: vi.fn(),
    postToView: vi.fn(),
    getArchitectureViewService: vi.fn(),
    notifyMcpServerOfConfigChange: undefined as (() => void) | undefined,
    dispose: vi.fn(),
  };
  const callGraph = { canShow: vi.fn(() => true), show: vi.fn(), dispose: vi.fn() };
  const flow = { onThemeChanged: vi.fn(), onFileSaved: vi.fn(), dispose: vi.fn() };
  const mcp = {
    workspaceRoot: '/ws/a', register: vi.fn(disposable), updateWorkspaceFolder: vi.fn(), notifyChange: vi.fn(), dispose: vi.fn(),
  };
  const log = { info: vi.fn(), warn: vi.fn(), setLevel: vi.fn() };
  const stats = { dispose: vi.fn() };
  const built = vi.fn();
  /** A constructor that records its arguments and returns `instance`. */
  const classOf = (name: string, instance: object) => vi.fn().mockImplementation(function (...args: unknown[]) {
    built(name, ...args);
    return instance;
  });
  return {
    classOf, built,
    commands, events, vscode, provider, callGraph, flow, mcp, log, stats, disposable,
    startFlush: vi.fn((..._args: unknown[]) => stats),
    createMcp: vi.fn((..._args: unknown[]) => mcp),
  };
});

vi.mock('vscode', () => h.vscode);
vi.mock('@/extension/GraphProvider', () => ({ GraphProvider: Object.assign(h.classOf('provider', h.provider), { viewType: 'graph' }) }));
vi.mock('@/extension/services/CallGraphViewService', () => ({ CallGraphViewService: h.classOf('callGraph', h.callGraph) }));
vi.mock('@/extension/services/FlowDiagramService', () => ({
  FlowDiagramService: h.classOf('flow', h.flow),
  diagramThemeFor: (kind: number) => (kind === 2 ? 'dark' : 'light'),
}));
vi.mock('@/extension/services/showDiagramCommands', () => ({ showArchitectureDiagram: vi.fn(), showDiagram: vi.fn(), showFlowDiagram: vi.fn() }));
vi.mock('@/extension/services/CommandCoordinator', () => ({ CommandCoordinator: h.classOf('coordinator', {}) }));
vi.mock('@/extension/services/CommandRegistrationService', () => ({ CommandRegistrationService: h.classOf('commands', { registerAll: () => [] }) }));
vi.mock('@/extension/services/EditorEventsService', () => ({ EditorEventsService: h.classOf('editorEvents', { register: () => [] }) }));
vi.mock('@/extension/services/LmToolsService', () => ({ LmToolsService: h.classOf('lmTools', { registerAll: () => [] }) }));
vi.mock('@/extension/services/BranchWatchService', () => ({ registerBranchWatch: () => h.disposable() }));
vi.mock('@/extension/McpServerProvider', () => ({ createMcpServerProvider: h.createMcp }));
vi.mock('@/analyzer/stats/statsPersistence', () => ({ startPeriodicFlush: h.startFlush }));
vi.mock('@/extension/extensionLogger', () => ({
  extensionLoggerManager: { initialize: vi.fn(), getLogger: () => h.log, setLevel: vi.fn() },
  getExtensionLogger: () => h.log,
  getLogLevelFromConfig: () => 'info',
  watchLogLevelConfig: vi.fn(),
}));

import { activate, deactivate } from '@/extension/extension';

const folder = (name: string): Folder => ({ name, uri: { fsPath: `/ws/${name}`, toString: () => `file:///ws/${name}` } });
const builtArgs = (name: string): unknown[] => (h.built.mock.calls.find(([built]) => built === name) ?? []).slice(1);
const run = async (id: string, ...args: unknown[]) => await (h.commands.get(`graph-it-live.${id}`) as (...a: unknown[]) => unknown)(...args);
const emit = async (name: string, payload?: unknown) => await (h.events[name] as (p: unknown) => unknown)(payload);

function start(folders: Folder[] | undefined, setting = ''): { subscriptions: unknown[] } {
  h.vscode.workspace.workspaceFolders = folders;
  h.vscode.workspace.setting = setting;
  const context = { subscriptions: [], extensionUri: {}, extensionPath: '/ext' };
  activate(context as never);
  return context;
}

describe('extension activation', () => {
  beforeEach(async () => {
    await deactivate();
    vi.clearAllMocks();
    h.commands.clear();
    h.provider.fileChangeScheduler = {};
  });

  describe('importers given to the call graph', () => {
    type Importers = (files: string[]) => Promise<string[]>;

    it('asks the Spider for all changed files in one search', async () => {
      const findImportersOfFiles = vi.fn(async () => ['/ws/a/caller.ts']);
      h.provider.getSpiderForLmTools.mockReturnValue({ findImportersOfFiles });
      start([folder('a')]);
      const importersOf = builtArgs('callGraph')[1] as Importers;

      await expect(importersOf(['/ws/a/x.ts', '/ws/a/y.ts'])).resolves.toEqual(['/ws/a/caller.ts']);
      expect(findImportersOfFiles.mock.calls).toEqual([[['/ws/a/x.ts', '/ws/a/y.ts']]]);
    });

    it('finds none without a Spider', async () => {
      h.provider.getSpiderForLmTools.mockReturnValue(undefined);
      start(undefined);
      await expect((builtArgs('callGraph')[1] as Importers)(['/ws/a/x.ts'])).resolves.toEqual([]);
    });
  });

  it('activates without a folder: no MCP server, no editor events', () => {
    h.provider.fileChangeScheduler = undefined;
    const context = start(undefined);
    expect(h.createMcp).not.toHaveBeenCalled();
    expect(builtArgs('editorEvents')).toEqual([]);
    expect(h.log.warn).toHaveBeenCalledWith(expect.stringContaining('activating without an open workspace'));
    expect(context.subscriptions.length).toBeGreaterThan(0);
  });

  it('switches to the call graph only for a file it can render', async () => {
    start([folder('a')]);
    h.callGraph.canShow.mockReturnValueOnce(false);
    await run('showCallGraph');
    expect(h.provider.setViewModeCallgraph).not.toHaveBeenCalled();
    await run('showCallGraph');
    expect(h.provider.setViewModeCallgraph).toHaveBeenCalledOnce();
    expect(h.callGraph.show).toHaveBeenCalledOnce();
  });

  it.each([
    ['another path', '/other', 'file=a.ts', undefined, false],
    ['no file', '/graph-it-live.reviewCallGraph', 'symbol=run', undefined, true],
    ['an invalid depth', '/graph-it-live.reviewCallGraph', 'file=a.ts&depth=99', undefined, true],
    ['a valid link', '/graph-it-live.reviewCallGraph', 'file=a.ts&symbol=run&depth=2', { file: 'a.ts', symbol: 'run', depth: 2 }, false],
  ])('handles a review link with %s', async (_name, path, query, opened, refused) => {
    start([folder('a')]);
    await emit('uri', { path, query });
    expect(h.vscode.commands.executeCommand.mock.calls).toEqual(opened ? [['graph-it-live.reviewCallGraph', opened]] : []);
    expect(h.vscode.window.showErrorMessage.mock.calls).toEqual(refused ? [['Graph-It-Live: Invalid review link']] : []);
  });

  it('gives the Flow service the editor, the clipboard and the notifications', async () => {
    start([folder('a')]);
    const options = builtArgs('flow')[0] as Record<string, (...args: unknown[]) => unknown>;
    expect(options.workspaceRoot()).toBe('/ws/a');
    expect(options.diagramTheme()).toBe('dark');
    options.post('message');
    expect(h.provider.postToView).toHaveBeenCalledWith('message');
    options.notify('bad', 'error');
    options.notify('good', 'info');
    expect(h.vscode.window.showErrorMessage).toHaveBeenCalledWith('bad');
    expect(h.vscode.window.showInformationMessage).toHaveBeenCalledWith('good');
    h.vscode.window.showSaveDialog.mockResolvedValueOnce({ fsPath: '/ws/a/flow.svg' });
    await expect(options.pickDiagramFile('/ws/a/flow')).resolves.toBe('/ws/a/flow.svg');
    await options.writeClipboard('text');
    expect(h.vscode.env.clipboard.writeText).toHaveBeenCalledWith('text');
    await options.openLocation('/ws/a/x.ts', 0);
    await options.showCallGraphAt('/ws/a/x.ts', 5);
    const lines = h.vscode.window.showTextDocument.mock.calls.map(([, shown]) => shown.selection.start.line);
    expect(lines).toEqual([0, 4]);
    expect(h.vscode.commands.executeCommand).toHaveBeenCalledWith('graph-it-live.showCallGraph');
    h.provider.getArchitectureViewService.mockReturnValue(undefined);
    await expect(options.followFolder('src')).resolves.toBe(false);
    await emit('theme');
    await emit('save', { uri: { fsPath: '/ws/a/x.ts' } });
    expect(h.flow.onThemeChanged).toHaveBeenCalledOnce();
    expect(h.flow.onFileSaved).toHaveBeenCalledWith('/ws/a/x.ts');
  });

  describe('workspace folder', () => {
    const a = folder('a');
    const b = folder('b');
    const settingChanged = () => emit('configuration', { affectsConfiguration: () => true });

    it('warns at startup when the setting matches no open folder', () => {
      start([a], '/ws/gone');
      expect(h.vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('"/ws/gone" matches no open folder (open: "a")'));
    });

    it('moves the MCP server and offers the reload when the setting changes', async () => {
      start([a, b]);
      h.vscode.workspace.setting = b.uri.fsPath;
      h.vscode.window.showInformationMessage.mockResolvedValueOnce('Reload Window');
      await settingChanged();
      expect(h.mcp.updateWorkspaceFolder).toHaveBeenCalledWith(b);
      await vi.waitFor(() => expect(h.vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.action.reloadWindow'));
    });

    it('keeps the MCP server when the new setting matches no open folder', async () => {
      start([a, b]);
      h.vscode.workspace.setting = '/ws/gone';
      await settingChanged();
      expect(h.mcp.updateWorkspaceFolder).not.toHaveBeenCalled();
      expect(h.vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    });

    it('says why there is nothing to choose with no folder or one', async () => {
      start(undefined);
      await run('setWorkspace');
      expect(h.vscode.window.showWarningMessage).toHaveBeenCalledWith('Graph-It-Live: No workspace folders are open.');
      h.vscode.workspace.workspaceFolders = [a];
      await run('setWorkspace');
      expect(h.vscode.window.showInformationMessage).toHaveBeenCalledWith('Graph-It-Live: Already analyzing "a".');
      expect(h.vscode.window.showQuickPick).not.toHaveBeenCalled();
    });

    it('writes the setting only when another folder is picked', async () => {
      start([a, b], a.uri.fsPath);
      await run('setWorkspace');
      h.vscode.window.showQuickPick.mockResolvedValueOnce({ folder: a });
      await run('setWorkspace');
      expect(h.vscode.workspace.update).not.toHaveBeenCalled();
      h.vscode.window.showQuickPick.mockResolvedValueOnce({ folder: b });
      await run('setWorkspace');
      expect(h.vscode.workspace.update).toHaveBeenCalledWith('workspaceFolder', '/ws/b', 2);
    });

    it('starts the MCP server with the first folder added, and moves it when its folder is removed', async () => {
      start(undefined);
      h.vscode.workspace.workspaceFolders = [a];
      await emit('folders', { removed: [] });
      expect(h.createMcp).toHaveBeenCalledWith(expect.anything(), a);
      h.provider.notifyMcpServerOfConfigChange?.();
      expect(h.mcp.notifyChange).toHaveBeenCalledOnce();
      h.vscode.workspace.workspaceFolders = [b];
      await emit('folders', { removed: [a] });
      expect(h.mcp.updateWorkspaceFolder).toHaveBeenCalledWith(b);
    });
  });

  it('releases the provider, the MCP server and the stats once', async () => {
    start([folder('a')]);
    await deactivate();
    await deactivate();
    for (const dispose of [h.provider.dispose, h.mcp.dispose, h.stats.dispose]) expect(dispose).toHaveBeenCalledOnce();
  });
});
