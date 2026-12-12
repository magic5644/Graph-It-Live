import * as assert from 'node:assert';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  BYSTANDER, CONSUMER, CSHARP_UNIT, DECLARING, RENAMED, bystanderSource, consumerSource, declaringSource,
} from '../fixtures/csharpDependencies.fixture';
import { getContextKey, getIndexStatus, lmToolsSupported, openGraphFor, settleFileEvents, sleep, waitForViewMode, waitUntil } from './_helpers';

/**
 * #886: C# file edges follow the declared types. Every step below ends where a cold index of the same files ends
 * (`graph-it architecture --folder zz-csharp-e2e`): the file graph of the consumer lists its declaring file, and
 * the Architecture view draws one folder edge App → Models, or none.
 */
suite('C# dependencies by declared type (#886)', function () {
  this.timeout(240_000);
  const root = () => vscode.workspace.workspaceFolders![0].uri;
  const uri = (relative: string) => vscode.Uri.joinPath(root(), relative);
  const write = (relative: string, content: string) => vscode.workspace.fs.writeFile(uri(relative), Buffer.from(content));

  /** Relative paths of the nodes of the file graph shown for the consumer. */
  const fileGraphFiles = async (): Promise<string[]> => {
    const metadata = await getContextKey<Record<string, unknown>>('graph-it-live.fileGraphNodeMetadata');
    const base = root().fsPath.replaceAll('\\', '/').toLowerCase();
    return Object.keys(metadata ?? {}).map(key => key.replaceAll('\\', '/').toLowerCase().replace(`${base}/`, ''));
  };

  const expectFileGraph = async (what: string, declaring: string | undefined) => {
    const wanted = declaring?.toLowerCase();
    const holds = async () => {
      const files = await fileGraphFiles();
      const declared = [DECLARING, RENAMED].map(file => file.toLowerCase());
      return files.includes(CONSUMER.toLowerCase())
        && declared.every(file => files.includes(file) === (file === wanted))
        && !files.includes(BYSTANDER.toLowerCase());
    };
    try {
      await waitUntil(holds, `the file graph ${what}`, 30_000);
    } catch (error) {
      throw new Error(`${(error as Error).message}. Nodes: ${JSON.stringify(await fileGraphFiles())}`);
    }
  };

  const groupEdges = async (): Promise<number> => {
    const readCount = async () => (await getContextKey<number>('graph-it-live.architectureRenderCount')) ?? 0;
    await vscode.commands.executeCommand('graph-it-live.setViewModeArchitecture');
    await waitForViewMode('architecture');
    await sleep(500);
    const before = await readCount();
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitUntil(async () => await readCount() > before && !(await getContextKey<boolean>('graph-it-live.architectureStale')), 'a fresh architecture render', 90_000);
    const enter = async (unit: string) => {
      const count = await readCount();
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { unit });
      await waitUntil(async () => await readCount() > count && ((await getContextKey<string>('graph-it-live.architectureUnit')) ?? '') === unit, `the ${unit || 'units'} render`, 60_000);
    };
    await enter(CSHARP_UNIT);
    const edges = (await getContextKey<number>('graph-it-live.architectureGroupEdgeCount')) ?? 0;
    await enter('');
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    await waitForViewMode('file');
    return edges;
  };

  const expectState = async (what: string, declaring: string | undefined) => {
    await expectFileGraph(what, declaring);
    assert.strictEqual(await groupEdges(), declaring ? 1 : 0, `Architecture view ${what}: App → Models edge`);
    // The Architecture round trip must not change the file graph.
    await expectFileGraph(what, declaring);
  };

  suiteSetup(async () => {
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800);
    const files = [DECLARING, BYSTANDER, CONSUMER].map(uri);
    await settleFileEvents(files, async () => {
      await write(DECLARING, declaringSource());
      await write(BYSTANDER, bystanderSource);
      await write(CONSUMER, consumerSource);
    });
    await openGraphFor(CSHARP_UNIT, 'App', 'Program.cs');
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    const folder = uri(CSHARP_UNIT);
    await settleFileEvents([folder], () => vscode.workspace.fs.delete(folder, { recursive: true, useTrash: false }));
  });

  test('AC14.10 and AC14.11 the consumer depends on the file declaring its type, not on the other files of the namespace', async () => {
    await expectState('with the declaring file', DECLARING);
  });

  test('AC14.10 and AC14.11 editing the declaring file so it no longer declares the type drops the edge; restoring it brings it back', async () => {
    await settleFileEvents([uri(DECLARING)], () => write(DECLARING, declaringSource('Welcomer')));
    await expectState('after the declaration was renamed', undefined);
    await settleFileEvents([uri(DECLARING)], () => write(DECLARING, declaringSource()));
    await expectState('after the declaration came back', DECLARING);
  });

  test('AC14.10 and AC14.11 renaming the declaring file moves the edge to the new file', async () => {
    await settleFileEvents([uri(DECLARING), uri(RENAMED)], () => vscode.workspace.fs.rename(uri(DECLARING), uri(RENAMED)));
    await expectState('after the file was renamed', RENAMED);
  });

  test('AC14.10 and AC14.11 deleting the declaring file drops the edge', async () => {
    await settleFileEvents([uri(RENAMED)], () => vscode.workspace.fs.delete(uri(RENAMED), { useTrash: false }));
    await expectState('after the declaring file was deleted', undefined);
  });

  test('AC14.10 and AC14.11 creating a file that declares the type brings the edge back', async () => {
    await settleFileEvents([uri(DECLARING)], () => write(DECLARING, declaringSource()));
    await expectState('after a declaring file was created', DECLARING);
  });

  test('AC20.1 a binary .cs file is skipped and named by the index status, the other files stay graphed', async function () {
    if (!lmToolsSupported()) this.skip();
    const binary = `${CSHARP_UNIT}/Models/Binary.cs`;
    const skipped = async () => (await getIndexStatus<{ skippedFiles?: { files: Array<{ file: string }>; warning: string } }>()).skippedFiles;
    // The event hub's own failure (it names the file) is what the idle signal reports for a file the index cannot analyze.
    await assert.rejects(
      settleFileEvents([uri(binary)], () => vscode.workspace.fs.writeFile(uri(binary), Uint8Array.from([0x4d, 0x5a, 0, 0, 0xff, 0xfe, 0, 0]))),
      /could not analyze changed file: .*Binary\.cs/,
    );
    try {
      await waitUntil(async () => (await skipped())?.files.some(item => item.file.endsWith('Models/Binary.cs')) === true, 'the binary file in the skipped files', 30_000);
      assert.match((await skipped())?.warning ?? '', /Binary\.cs/);
      await expectState('with a binary file next to the declaring file', DECLARING);
    } finally {
      await settleFileEvents([uri(binary)], () => vscode.workspace.fs.delete(uri(binary), { useTrash: false }));
    }
    try {
      await waitUntil(async () => (await skipped()) === undefined, 'the skipped files list to empty', 30_000);
    } catch (error) {
      throw new Error(`${(error as Error).message}. Skipped: ${JSON.stringify(await skipped())}`);
    }
  });

  test('AC20.2 a C# file outside the workspace shows no edge to workspace files', async () => {
    const outside = vscode.Uri.file(path.join(os.tmpdir(), `graph-it-outside-${process.pid}.cs`));
    await vscode.workspace.fs.writeFile(outside, Buffer.from(consumerSource));
    try {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(outside));
      await sleep(2000);
      const files = await fileGraphFiles();
      assert.ok(!files.some(file => file.startsWith(CSHARP_UNIT.toLowerCase())), `no workspace C# file expected, got ${JSON.stringify(files)}`);
      assert.ok(files.some(file => file.endsWith('.cs')), `the outside file itself is shown, got ${JSON.stringify(files)}`);
    } finally {
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      await vscode.workspace.fs.delete(outside, { useTrash: false });
      await openGraphFor(CSHARP_UNIT, 'App', 'Program.cs');
    }
  });
});
