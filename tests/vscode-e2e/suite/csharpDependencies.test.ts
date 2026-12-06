import * as assert from 'node:assert';
import * as vscode from 'vscode';
import {
  BYSTANDER, CONSUMER, CSHARP_UNIT, DECLARING, RENAMED, bystanderSource, consumerSource, declaringSource,
} from '../fixtures/csharpDependencies.fixture';
import { getContextKey, openGraphFor, settleFileEvents, sleep, waitForViewMode, waitUntil } from './_helpers';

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

  test('the consumer depends on the file declaring its type, not on the other files of the namespace', async () => {
    await expectState('with the declaring file', DECLARING);
  });

  test('editing the declaring file so it no longer declares the type drops the edge; restoring it brings it back', async () => {
    await settleFileEvents([uri(DECLARING)], () => write(DECLARING, declaringSource('Welcomer')));
    await expectState('after the declaration was renamed', undefined);
    await settleFileEvents([uri(DECLARING)], () => write(DECLARING, declaringSource()));
    await expectState('after the declaration came back', DECLARING);
  });

  test('renaming the declaring file moves the edge to the new file', async () => {
    await settleFileEvents([uri(DECLARING), uri(RENAMED)], () => vscode.workspace.fs.rename(uri(DECLARING), uri(RENAMED)));
    await expectState('after the file was renamed', RENAMED);
  });

  test('deleting the declaring file drops the edge', async () => {
    await settleFileEvents([uri(RENAMED)], () => vscode.workspace.fs.delete(uri(RENAMED), { useTrash: false }));
    await expectState('after the declaring file was deleted', undefined);
  });

  test('creating a file that declares the type brings the edge back', async () => {
    await settleFileEvents([uri(DECLARING)], () => write(DECLARING, declaringSource()));
    await expectState('after a declaring file was created', DECLARING);
  });
});
