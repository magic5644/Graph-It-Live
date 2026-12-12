import * as assert from 'node:assert';
import * as vscode from 'vscode';
import {
  HELPER, HUB, HUB_USERS, SYMBOLS_UNIT, WIDGET, WIDGET_PART, helperSource, hubSource, hubUser, widgetPartSource, widgetSource,
} from '../fixtures/csharpSymbols.fixture';
import { getContextKey, openGraphFor, settleFileEvents, sleep, waitForViewMode, waitUntil } from './_helpers';

interface SymbolViewState {
  filePath: string;
  symbols: Array<{ id: string; name: string; kind: string; parentSymbolId?: string; partial?: true }>;
  dependencies: Array<{ sourceSymbolId: string; targetSymbolId: string }>;
  referencingFileCount: number;
  incomingScan?: { scanned: number; total: number; failed: number };
}

/** #912: the Symbol View of a C# file lists its types and members, one cross-file edge, and says when the incoming scan was capped. */
suite('C# Symbol View (#912)', function () {
  this.timeout(240_000);
  const root = () => vscode.workspace.workspaceFolders![0].uri;
  const uri = (relative: string) => vscode.Uri.joinPath(root(), relative);
  const write = (relative: string, content: string) => vscode.workspace.fs.writeFile(uri(relative), Buffer.from(content));
  const users = Array.from({ length: HUB_USERS }, (_, index) => hubUser(index));

  /** The symbol graph the extension last sent for `fileSuffix`; the view is refreshed until it shows that file. */
  const symbolViewOf = async (relative: string): Promise<SymbolViewState> => {
    await openGraphFor(SYMBOLS_UNIT, ...relative.slice(SYMBOLS_UNIT.length + 1).split('/'));
    let state: SymbolViewState | undefined;
    const shown = async () => {
      state = await getContextKey<SymbolViewState>('graph-it-live.symbolView');
      return state?.filePath.replaceAll('\\', '/').endsWith(relative) === true;
    };
    // A drill-down fired while the previous view still settles is dropped: ask again until the file is shown.
    for (let attempt = 0; attempt < 6 && !(await shown()); attempt++) {
      await vscode.commands.executeCommand('graph-it-live.setViewModeSymbol');
      await waitForViewMode('symbol', { timeoutMs: 30_000 });
      try { await waitUntil(shown, `the Symbol View of ${relative}`, 10_000); } catch { await vscode.commands.executeCommand('graph-it-live.setViewModeFile'); await waitForViewMode('file'); }
    }
    assert.ok(await shown(), `the Symbol View of ${relative}, last state ${JSON.stringify(state)}`);
    return state!;
  };

  suiteSetup(async () => {
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800);
    const all = [WIDGET, WIDGET_PART, HELPER, HUB, ...users.map(user => user.file)];
    // Linux: a file written right after its folder is created may get no create event, so the folders come first.
    const folders = [SYMBOLS_UNIT, `${SYMBOLS_UNIT}/Users`].map(uri);
    await settleFileEvents(folders, async () => { for (const folder of folders) await vscode.workspace.fs.createDirectory(folder); });
    await settleFileEvents(all.map(uri), async () => {
      await write(WIDGET, widgetSource);
      await write(WIDGET_PART, widgetPartSource);
      await write(HELPER, helperSource);
      await write(HUB, hubSource);
      for (const user of users) await write(user.file, user.source);
    }, 60_000);
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    // Files first, one event each: a recursive folder delete may report only the folder, leaving its files indexed.
    const files = [WIDGET, WIDGET_PART, HELPER, HUB, ...users.map(user => user.file)].map(uri);
    await settleFileEvents(files, async () => { for (const file of files) await vscode.workspace.fs.delete(file, { useTrash: false }); }, 60_000);
    const folder = uri(SYMBOLS_UNIT);
    await settleFileEvents([folder], () => vscode.workspace.fs.delete(folder, { recursive: true, useTrash: false }), 60_000);
  });

  test('AC1 lists the types, members, nested type and partial parts, with one edge to another file', async () => {
    const state = await symbolViewOf(WIDGET);
    const byName = new Map(state.symbols.map(symbol => [symbol.name, symbol]));
    for (const name of ['Widget', 'Size', 'Aid', 'Render', 'Inner']) assert.ok(byName.has(name), `${name} listed: ${[...byName.keys()].join(', ')}`);
    assert.strictEqual(byName.get('Widget')?.kind, 'Class');
    assert.strictEqual(byName.get('Widget')?.partial, true, 'Widget is one part of a partial type');
    assert.strictEqual(byName.get('Render')?.parentSymbolId, byName.get('Widget')?.id, 'a member hangs under its type');
    assert.strictEqual(byName.get('Inner')?.parentSymbolId, byName.get('Widget')?.id, 'a nested type hangs under its type');
    assert.ok(
      state.dependencies.some(edge => edge.sourceSymbolId.endsWith('Widget.cs:Widget.Aid') && edge.targetSymbolId.replaceAll('\\', '/').endsWith('Helper.cs:Helper')),
      `Widget.Aid -> Helper in ${JSON.stringify(state.dependencies)}`,
    );
    assert.strictEqual(state.incomingScan, undefined, 'a view with every referencing file scanned carries no notice');
  });

  test('AC1 the other part of the partial type lists its own member', async () => {
    const state = await symbolViewOf(WIDGET_PART);
    assert.ok(state.symbols.some(symbol => symbol.name === 'Extra' && symbol.parentSymbolId?.endsWith('Widget.Part.cs:Widget')), JSON.stringify(state.symbols));
  });

  test('a type referenced by more files than the incoming scan reads says how many were scanned', async () => {
    const state = await symbolViewOf(HUB);
    assert.strictEqual(state.referencingFileCount, HUB_USERS);
    assert.deepStrictEqual(state.incomingScan, { scanned: 200, total: HUB_USERS, failed: 0 });
  });
});
