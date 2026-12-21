import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { openGraphFor, settleFileEvents, waitUntil } from './_helpers';

interface Toast { message: string; buttons: string[]; channelLines: string[]; picked: boolean }

/** #960: a project whose links are incomplete raises one toast (count and first problem) and the full list goes to the output channel. */
const UNIT = 'zz-pp-e2e';
const FILES: Record<string, string> = {
  'src/Broken/Broken.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup><ProjectReference Include="..\\Gone\\Gone.csproj" /></ItemGroup>\n</Project>\n',
};

suite('Project problems toast (#960)', function () {
  this.timeout(240_000);
  const folder = () => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, UNIT);
  const uri = (relative: string) => vscode.Uri.joinPath(folder(), ...relative.split('/'));
  const problems = (action?: string) => vscode.commands.executeCommand<Toast | undefined>('graph-it-live.e2eProjectProblems', action);

  suiteSetup(async () => {
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await settleFileEvents(Object.keys(FILES).map(uri), async () => {
      for (const [file, content] of Object.entries(FILES)) await vscode.workspace.fs.writeFile(uri(file), Buffer.from(content));
    });
  });

  suiteTeardown(async () => {
    await settleFileEvents([folder()], () => vscode.workspace.fs.delete(folder(), { recursive: true, useTrash: false }));
  });

  test('a missing ProjectReference raises the toast; picking its button shows the channel with the problem and the CLI hint', async () => {
    await openGraphFor(UNIT, 'src', 'Broken', 'Broken.csproj');
    let toast: Toast | undefined;
    await waitUntil(async () => {
      toast = await problems();
      return toast?.message.includes('Broken.csproj') === true;
    }, 'the project problems toast', 60_000);
    assert.match(toast!.message, /^Graph-It-Live: 1 problem in the project links of .*Broken\.csproj\. First: .*Gone/);
    assert.deepStrictEqual(toast!.buttons, ['Show all problems']);
    assert.ok(toast!.channelLines.some((line) => line.includes('Gone')), toast!.channelLines.join('\n'));
    assert.ok(toast!.channelLines.some((line) => line.includes('graph-it tool analyze_dependencies --filePath')), toast!.channelLines.join('\n'));
    assert.strictEqual(toast!.picked, false);
    assert.strictEqual((await problems('pick'))?.picked, true);
  });

  test('failure: an argument other than pick is refused, never ignored', async () => {
    await assert.rejects(async () => problems('click'), /only 'pick'/);
    await assert.rejects(async () => vscode.commands.executeCommand('graph-it-live.e2eFileGraphToggleGroup', 42), /needs a group id/);
  });
});
