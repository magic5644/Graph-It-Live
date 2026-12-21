import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { fixtureInTheme, THEMES } from './_webviewFixture';
import { getContextKey, openGraphFor, settleFileEvents, sleep, waitUntil } from './_helpers';

type CycleState = { show: boolean; intraEdges: string[]; defectEdges: string[] };

/** #899: a C# cycle inside one project is legal; a cycle across two projects is not. The setting applies live. */
const UNIT = 'zz-intra-e2e';
const csproj = '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n';
const source = (type: string, uses: string[]) => `namespace Zz;\n\npublic class ${type}\n{\n${uses.map((used, i) => `    private ${used} f${i} = null!;\n`).join('')}}\n`;
const FILES: Record<string, string> = {
  'P/P.csproj': csproj,
  'P/Hub.cs': source('Hub', ['A', 'X']),
  'P/A.cs': source('A', ['B']),
  'P/B.cs': source('B', ['A']),
  'P/X.cs': source('X', ['Y']),
  'Q/Q.csproj': csproj,
  'Q/Y.cs': source('Y', ['X']),
};

suite('Intra-project C# cycles (#899)', function () {
  this.timeout(240_000);
  const config = () => vscode.workspace.getConfiguration('graph-it-live');
  const uri = (relative: string) => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, UNIT, relative);
  const folder = () => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, UNIT);
  const pair = (from: string, to: string) => (edge: string) => edge.includes(`/${from}->`) && edge.endsWith(`/${to}`);
  const state = async () => (await getContextKey<CycleState>('graph-it-live.fileGraphCycles')) ?? { show: false, intraEdges: [], defectEdges: [] };
  const waitForState = async (check: (s: CycleState) => boolean, what: string) => {
    await waitUntil(async () => check(await state()), what, 30_000);
    return state();
  };
  let previous: boolean | undefined;

  suiteSetup(async () => {
    previous = config().inspect<boolean>('showIntraProjectCycles')?.globalValue;
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800);
    // Linux: a file written right after its folder is created may get no create event, and its folder no watch, so the folders come first.
    const folders = [folder(), uri('P'), uri('Q')];
    await settleFileEvents(folders, async () => { for (const created of folders) await vscode.workspace.fs.createDirectory(created); });
    await settleFileEvents(Object.keys(FILES).map(uri), async () => {
      for (const [file, content] of Object.entries(FILES)) await vscode.workspace.fs.writeFile(uri(file), Buffer.from(content));
    });
    await config().update('showIntraProjectCycles', false, vscode.ConfigurationTarget.Global);
    await openGraphFor(UNIT, 'P', 'Hub.cs');
  });

  suiteTeardown(async () => {
    await config().update('showIntraProjectCycles', previous, vscode.ConfigurationTarget.Global);
    await settleFileEvents([folder()], () => vscode.workspace.fs.delete(folder(), { recursive: true, useTrash: false }));
  });

  test('the intra cycle is flagged apart from the cross-project cycle, and the setting toggles live', async () => {
    const hidden = await waitForState((s) => s.intraEdges.some(pair('A.cs', 'B.cs')) && s.defectEdges.some(pair('X.cs', 'Y.cs')), 'the cycle edges split by scope');
    assert.strictEqual(hidden.show, false);
    assert.ok(hidden.intraEdges.some(pair('B.cs', 'A.cs')), JSON.stringify(hidden));
    assert.ok(!hidden.defectEdges.some((e) => e.includes('/A.cs') || e.includes('/B.cs')), `An intra edge is a defect: ${JSON.stringify(hidden)}`);
    assert.ok(hidden.defectEdges.some(pair('Y.cs', 'X.cs')), JSON.stringify(hidden));

    await config().update('showIntraProjectCycles', true, vscode.ConfigurationTarget.Global);
    const shown = await waitForState((s) => s.show, 'the setting to apply live');
    assert.deepStrictEqual([...shown.intraEdges].sort(), [...hidden.intraEdges].sort(), 'The setting changed which edges are intra, not how they are drawn');
    assert.deepStrictEqual([...shown.defectEdges].sort(), [...hidden.defectEdges].sort());

    await config().update('showIntraProjectCycles', false, vscode.ConfigurationTarget.Global);
    await waitForState((s) => !s.show, 'the setting to switch back');
  });

  test('a cycle that becomes cross-project turns red: moving B into the other project', async () => {
    await settleFileEvents([uri('Q/B.cs'), uri('P/B.cs')], async () => {
      await vscode.workspace.fs.rename(uri('P/B.cs'), uri('Q/B.cs'));
    });
    const moved = await waitForState((s) => s.defectEdges.some(pair('A.cs', 'B.cs')), 'A <-> B to become a defect');
    assert.ok(!moved.intraEdges.some(pair('A.cs', 'B.cs')), JSON.stringify(moved));
    await settleFileEvents([uri('Q/B.cs'), uri('P/B.cs')], async () => {
      await vscode.workspace.fs.rename(uri('Q/B.cs'), uri('P/B.cs'));
    });
    await waitForState((s) => s.intraEdges.some(pair('A.cs', 'B.cs')), 'A <-> B to be intra again');
  });

  for (const theme of THEMES) {
    test(`the webview draws both settings: dotted grey edges and legend row, red cross-project and TypeScript cycles (${theme[1]})`, fixtureInTheme(theme, {
      fixture: 'intraProjectCycles.fixture.tsx', title: 'Intra-project cycles', style: 'body { margin: 0; }', screenshot: 'intra-project-cycles',
    }));
  }
});
