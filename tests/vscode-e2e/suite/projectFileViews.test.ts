import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getContextKey, openGraphFor, settleFileEvents, waitForViewMode, waitUntil } from './_helpers';

interface ViewUnsupported { filePath: string; requestedMode: 'list' | 'symbol'; message: string }

/** #960: List and Symbol View refuse a .NET project file with a message, never a blank view or "0 symbols"; the File View still draws it. */
const UNIT = 'zz-pfv-e2e';
const FILES: Record<string, string> = {
  'App.sln': [
    'Microsoft Visual Studio Solution File, Format Version 12.00',
    'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{00000001-0000-0000-0000-000000000000}"',
    'EndProject',
    '',
  ].join('\n'),
  'src/App/App.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>\n</Project>\n',
  'src/App/Program.cs': 'namespace Zz.App;\n\npublic class Program\n{\n    public void Run() { }\n}\n',
};

suite('Project files in List and Symbol View (#960)', function () {
  this.timeout(240_000);
  const folder = () => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, UNIT);
  const uri = (relative: string) => vscode.Uri.joinPath(folder(), ...relative.split('/'));
  const slash = (file: string) => file.replaceAll('\\', '/');
  const refusal = () => getContextKey<ViewUnsupported>('graph-it-live.viewUnsupported');

  const refused = async (file: string, command: string, mode: 'list' | 'symbol'): Promise<ViewUnsupported> => {
    await openGraphFor(UNIT, ...file.split('/'));
    await vscode.commands.executeCommand(command);
    let shown: ViewUnsupported | undefined;
    await waitUntil(async () => {
      shown = await refusal();
      return shown !== undefined && slash(shown.filePath).endsWith(`/${UNIT}/${file}`) && shown.requestedMode === mode;
    }, `the refusal of ${file} in ${mode} mode`, 60_000);
    return shown!;
  };

  suiteSetup(async () => {
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await settleFileEvents(Object.keys(FILES).map(uri), async () => {
      for (const [file, content] of Object.entries(FILES)) await vscode.workspace.fs.writeFile(uri(file), Buffer.from(content));
    });
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    await settleFileEvents([folder()], () => vscode.workspace.fs.delete(folder(), { recursive: true, useTrash: false }));
  });

  for (const file of ['src/App/App.csproj', 'App.sln']) {
    for (const [mode, command] of [['list', 'graph-it-live.setViewModeList'], ['symbol', 'graph-it-live.setViewModeSymbol']] as const) {
      test(`${file} in ${mode} mode says it is a project file and keeps the requested mode`, async () => {
        const shown = await refused(file, command, mode);
        assert.match(shown.message, /is a project file: the File View shows its project links/);
        assert.ok(shown.message.includes(file), shown.message);
        assert.strictEqual(await getContextKey<string>('graph-it-live.viewMode'), mode);
        // The toast action is this command: the File View then draws the project.
        await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
        await waitForViewMode('file');
      });
    }
  }

  test('a .cs file still lists its symbols in list mode, and the refusal is gone', async () => {
    await openGraphFor(UNIT, 'src', 'App', 'Program.cs');
    await vscode.commands.executeCommand('graph-it-live.setViewModeList');
    await waitUntil(async () => {
      const symbols = await getContextKey<{ filePath: string; symbols: { name: string }[] }>('graph-it-live.symbolView');
      return slash(symbols?.filePath ?? '').endsWith('/Program.cs') && symbols!.symbols.some((symbol) => symbol.name === 'Run');
    }, 'the symbols of Program.cs', 90_000);
    assert.strictEqual(await refusal(), undefined);
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    await waitForViewMode('file');
  });
});
