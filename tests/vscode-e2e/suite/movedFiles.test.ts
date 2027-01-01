import * as assert from 'node:assert';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getContextKey, openGraphFor, settleFileEvents, waitUntil, writeFixture } from './_helpers';

const UNIT = 'src/movedFiles';
const importsX = "import { x } from './x';\nexport const used = x;\n";

/** #1037: an import leads elsewhere while the file that holds it never changes. */
suite('Imports that lead elsewhere after a file moved (#1037)', function () {
  this.timeout(240_000);
  const root = () => vscode.workspace.workspaceFolders![0].uri;
  const uri = (relative: string) => vscode.Uri.joinPath(root(), relative);
  const remove = (file: string) => settleFileEvents([uri(file)], () => vscode.workspace.fs.delete(uri(file), { recursive: true, useTrash: false }), 60_000);

  /** The names of the files of the unit that import `file`, as an assistant is told. */
  const importers = async (file: string): Promise<string[]> => {
    const input = { targetPath: uri(`${UNIT}/${file}`).fsPath, response_format: 'json' };
    const result = await vscode.lm.invokeTool('graph-it-live_find_referencing_files', { input, toolInvocationToken: undefined });
    const text = result.content.map((part) => (part instanceof vscode.LanguageModelTextPart ? part.value : '')).join('');
    return ['use.ts', 'gen.ts'].filter((name) => text.includes(`/${name}"`) || text.includes(`\\${name}"`));
  };
  /** Whether the drawn graph links `use.ts` to `file`. */
  const isDrawn = async (file: string): Promise<boolean> => {
    const graph = await getContextKey<{ edges: { target: string }[] }>('graph-it-live.fileGraphEdges');
    return (graph?.edges ?? []).some((edge) => path.relative(edge.target, uri(`${UNIT}/${file}`).fsPath) === '');
  };

  suiteSetup(async function () {
    if (typeof vscode.lm.invokeTool !== 'function') this.skip();
    await writeFixture(root(), {
      [`${UNIT}/x/index.ts`]: 'export const x = 1;\n',
      [`${UNIT}/data.json`]: '{}\n',
      [`${UNIT}/gen.ts`]: importsX,
      [`${UNIT}/use.ts`]: `import data from './data.json';\n${importsX}export { data };\n`,
    }, 60_000);
    await openGraphFor('src', 'movedFiles', 'use.ts');
    await waitUntil(async () => (await importers('x/index.ts')).length === 2, 'the importers of the folder');
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await fsp.rm(uri('.gitignore').fsPath, { force: true });
    await remove(UNIT);
  });

  test('a file takes the place of a folder, then gives it back', async () => {
    await writeFixture(root(), { [`${UNIT}/x.ts`]: 'export const x = 2;\n' }, 60_000);
    assert.deepStrictEqual([await importers('x.ts'), await importers('x/index.ts')], [['use.ts', 'gen.ts'], []]);
    await waitUntil(() => isDrawn('x.ts'), 'the graph to link the new file');

    await remove(`${UNIT}/x.ts`);
    assert.deepStrictEqual(await importers('x/index.ts'), ['use.ts', 'gen.ts']);
    await waitUntil(() => isDrawn('x/index.ts'), 'the graph to link the folder again');
  });

  test('an ignored file leaves the answers, and comes back with its rule', async () => {
    await settleFileEvents([uri('.gitignore')], () => vscode.workspace.fs.writeFile(uri('.gitignore'), Buffer.from(`${UNIT}/gen.ts\n`)), 60_000);
    assert.deepStrictEqual(await importers('x/index.ts'), ['use.ts']);

    // Written again while ignored: the event must not bring it back.
    await settleFileEvents([uri(`${UNIT}/gen.ts`)], () => vscode.workspace.fs.writeFile(uri(`${UNIT}/gen.ts`), Buffer.from(`${importsX}// again\n`)), 60_000);
    assert.deepStrictEqual(await importers('x/index.ts'), ['use.ts']);

    await remove('.gitignore');
    assert.deepStrictEqual(await importers('x/index.ts'), ['use.ts', 'gen.ts']);
  });

  test('a review that fails keeps the last answer, and the next refresh is right', async () => {
    // The extension shares this process and its `fs`: the disk check of the imported asset fails, and with it the review.
    const access = fsp.access;
    let failures = 0;
    fsp.access = (file, mode) => {
      if (path.basename(String(file)) !== 'data.json') return access(file, mode);
      failures += 1;
      throw new Error('disk gone');
    };
    try {
      await writeFixture(root(), { [`${UNIT}/x.ts`]: 'export const x = 2;\n' }, 60_000);
      assert.ok(failures > 0, 'the review did not fail');
      assert.deepStrictEqual(await importers('x/index.ts'), ['use.ts', 'gen.ts']);
    } finally {
      fsp.access = access;
    }

    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitUntil(() => isDrawn('x.ts'), 'the refreshed graph to link the new file');
    assert.deepStrictEqual([await importers('x.ts'), await importers('x/index.ts')], [['use.ts', 'gen.ts'], []]);
  });
});
