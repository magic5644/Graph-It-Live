import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getContextKey, openGraphFor, settleFileEvents, waitUntil } from './_helpers';

interface Readout { clicked: boolean; groups: { label: string; files: number; expanded: boolean }[]; visibleFileNodes: number }

/** #960: a project with 265 compiled files in 15 folders draws 15 folder groups, not 265 nodes. */
const UNIT = 'zz-large-e2e';
const FOLDERS = 15;
const TOTAL = 265;
const folderName = (index: number) => `d${String(index).padStart(2, '0')}`;
/** The first 10 folders hold 18 files, the other 5 hold 17: 265 in all. */
const filesIn = (index: number) => (index < 10 ? 18 : 17);

suite('Large .NET project, folder groups (#960)', function () {
  this.timeout(300_000);
  const folder = () => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, UNIT);
  const uri = (relative: string) => vscode.Uri.joinPath(folder(), ...relative.split('/'));
  const toggle = (id: string) => vscode.commands.executeCommand<Readout | undefined>('graph-it-live.e2eFileGraphToggleGroup', id);
  /** A toggle of an id that is no group is acked `clicked: false` with the read-out: a read that changes nothing. */
  const readout = async () => (await toggle('group:none'))!;
  const files = Array.from({ length: FOLDERS }, (_, d) => Array.from({ length: filesIn(d) }, (_, f) => `${folderName(d)}/C${f}.cs`)).flat();

  suiteSetup(async () => {
    assert.strictEqual(files.length, TOTAL);
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    const folders = [UNIT, ...Array.from({ length: FOLDERS }, (_, d) => `${UNIT}/${folderName(d)}`)].map((relative) => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, relative));
    // Linux: a file written right after its folder is created may get no create event, so the folders come first.
    await settleFileEvents(folders, async () => { for (const dir of folders) await vscode.workspace.fs.createDirectory(dir); });
    const all = ['App.csproj', ...files];
    await settleFileEvents(all.map(uri), async () => {
      await vscode.workspace.fs.writeFile(uri('App.csproj'), Buffer.from('<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>\n</Project>\n'));
      for (const file of files) await vscode.workspace.fs.writeFile(uri(file), Buffer.from(`namespace Zz;\n\npublic class ${file.replace(/\W/g, '_')} { }\n`));
    }, 120_000);
  });

  suiteTeardown(async () => {
    await settleFileEvents([folder()], () => vscode.workspace.fs.delete(folder(), { recursive: true, useTrash: false }), 120_000);
  });

  test('15 folder groups instead of 265 nodes; toggling a group shows its files, a second toggle hides them', async () => {
    await openGraphFor(UNIT, 'App.csproj');
    let drawn: Readout | undefined;
    await waitUntil(async () => {
      drawn = await readout();
      return drawn.groups.length === FOLDERS;
    }, 'the 15 folder groups', 90_000);
    assert.strictEqual(drawn!.groups.reduce((sum, group) => sum + group.files, 0), TOTAL);
    assert.ok(drawn!.visibleFileNodes < 30, `visible file nodes ${drawn!.visibleFileNodes}`);
    const before = drawn!.visibleFileNodes;

    const edges = await getContextKey<{ edges: { source: string; relationType?: string }[] }>('graph-it-live.fileGraphEdges');
    const project = edges!.edges.find((edge) => edge.relationType === 'containment' && edge.source.replaceAll('\\', '/').endsWith(`/${UNIT}/App.csproj`))!.source;
    const first = `group:${project}/${folderName(0)}`;

    const opened = await toggle(first);
    assert.strictEqual(opened?.clicked, true, 'the first folder group exists and was clicked');
    await waitUntil(async () => (await readout()).visibleFileNodes === before + filesIn(0), 'the files of d00 to show', 30_000);
    assert.strictEqual((await readout()).groups.find((group) => group.label === `${folderName(0)}/`)?.expanded, true);

    assert.strictEqual((await toggle(first))?.clicked, true);
    await waitUntil(async () => (await readout()).visibleFileNodes === before, 'the files of d00 to hide', 30_000);
  });

  test('failure: an id that is no group is not clicked', async () => {
    assert.strictEqual((await toggle('group:/nowhere/at/all'))?.clicked, false);
  });
});
