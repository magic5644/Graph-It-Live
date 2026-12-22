import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getContextKey, openGraphFor, settleFileEvents, waitUntil, writeFixture } from './_helpers';

type Edge = { source: string; target: string; relationType?: string };
type FileGraphEdges = {
  edges: Edge[];
  problems: string[];
  referencing?: { target: string; files: string[]; notes: string[] };
  unexpanded?: string[];
  expansion?: Expansion;
  /** Every expansion of the current graph, by node id: concurrent expansions do not overwrite each other. */
  expansions?: Record<string, Expansion>;
};
type Expansion = { nodeId: string; status?: string; nodes: string[]; edges: Edge[]; message?: string };

/** #958: a solution or a project file is a node of the file graph; its links are edges, a `.cs` finds its owning project. */
const UNIT = 'zz-pl-e2e';
const GUID = (n: number) => `{0000000${n}-0000-0000-0000-000000000000}`;
const sln = [
  'Microsoft Visual Studio Solution File, Format Version 12.00',
  `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "${GUID(1)}"`,
  'EndProject',
  `Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Lib", "src\\Lib\\Lib.csproj", "${GUID(2)}"`,
  'EndProject',
  '',
].join('\n');
const project = (body: string) => `<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>\n${body}</Project>\n`;
const FILES: Record<string, string> = {
  'App.sln': sln,
  'Directory.Build.props': '<Project />\n',
  'common.props': '<Project />\n',
  'src/App/App.csproj': project('  <ItemGroup><ProjectReference Include="..\\Lib\\Lib.csproj" /></ItemGroup>\n  <Import Project="..\\..\\common.props" />\n'),
  'src/App/Program.cs': 'namespace Zz.App;\n\npublic class Program\n{\n    private Zz.Lib.Util util = new();\n}\n',
  'src/Lib/Lib.csproj': project(''),
  'src/Lib/Util.cs': 'namespace Zz.Lib;\n\npublic class Util\n{\n}\n',
  'src/Broken/Broken.csproj': project('  <ItemGroup><ProjectReference Include="..\\Gone\\Gone.csproj" /></ItemGroup>\n'),
};

suite('Project files in the file graph (#958)', function () {
  this.timeout(240_000);
  const folder = () => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, UNIT);
  const uri = (relative: string) => vscode.Uri.joinPath(folder(), ...relative.split('/'));
  const slash = (file: string) => file.replaceAll('\\', '/');
  const state = async (): Promise<FileGraphEdges> => (await getContextKey<FileGraphEdges>('graph-it-live.fileGraphEdges')) ?? { edges: [], problems: [] };
  /** The edges of `source` as `relative path -> relationType`, relative to the fixture folder. */
  const edgesFrom = (graph: FileGraphEdges, source: string) => graph.edges
    .filter((edge) => slash(edge.source).endsWith(`/${UNIT}/${source}`))
    .map((edge) => `${slash(edge.target).split(`/${UNIT}/`)[1]}:${edge.relationType ?? 'dependency'}`)
    .sort();
  const relative = (file: string) => slash(file).split(`/${UNIT}/`)[1];
  const openedGraph = async (file: string, ready: (graph: FileGraphEdges) => boolean, what: string): Promise<FileGraphEdges> => {
    await openGraphFor(UNIT, ...file.split('/'));
    await waitUntil(async () => ready(await state()), what, 60_000);
    return state();
  };
  const findReferences = async (file: string): Promise<{ files: string[]; notes: string[] }> => {
    await openGraphFor(UNIT, ...file.split('/'));
    await vscode.commands.executeCommand('graph-it-live.showReverseDependencies');
    await waitUntil(async () => slash((await state()).referencing?.target ?? '').endsWith(`/${UNIT}/${file}`), `Find References of ${file}`, 60_000);
    const { files, notes } = (await state()).referencing!;
    return { files: files.map(relative).sort(), notes };
  };

  suiteSetup(async () => {
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await writeFixture(folder(), FILES);
  });

  suiteTeardown(async () => {
    await settleFileEvents([folder()], () => vscode.workspace.fs.delete(folder(), { recursive: true, useTrash: false }));
  });

  test('opening the .sln draws the projects it lists as containment edges', async () => {
    const graph = await openedGraph('App.sln', (g) => edgesFrom(g, 'App.sln').length > 0, 'the solution edges');
    assert.deepStrictEqual(edgesFrom(graph, 'App.sln'), ['src/App/App.csproj:containment', 'src/Lib/Lib.csproj:containment']);
    assert.deepStrictEqual(graph.problems, []);
  });

  test('opening a .csproj draws its reference, its import, the implicit props and its compiled files', async () => {
    const graph = await openedGraph('src/App/App.csproj', (g) => edgesFrom(g, 'src/App/App.csproj').length > 0, 'the project edges');
    assert.deepStrictEqual(edgesFrom(graph, 'src/App/App.csproj'), [
      'Directory.Build.props:dependency',
      'common.props:dependency',
      'src/App/Program.cs:containment',
      'src/Lib/Lib.csproj:dependency',
    ]);
  });

  test('a compiled .cs of the opened .csproj has an expand button that draws its own dependencies; one without says so and loses it', async () => {
    const graph = await openedGraph('src/App/App.csproj', (g) => edgesFrom(g, 'src/App/App.csproj').length > 0, 'the project edges');
    // Compiled files are leaves of the crawl; a followed project (Lib.csproj) is analysed, so it is not listed.
    assert.deepStrictEqual((graph.unexpanded ?? []).map(relative).sort(), ['src/App/Program.cs', 'src/Lib/Util.cs']);
    const program = graph.unexpanded!.find((node) => relative(node) === 'src/App/Program.cs')!;
    // A real click on the node's expand button; the webview acks whether it had one. The extension state is ready before the
    // webview renders it (a slow Linux runner acked false once), so wait for the button; a missing one still fails here.
    await waitUntil(async () => (await vscode.commands.executeCommand<boolean>('graph-it-live.e2eFileGraphExpand', program)) === true, 'the expand button of Program.cs', 15_000);
    await waitUntil(async () => relative((await state()).expansion?.nodeId ?? '/') === 'src/App/Program.cs', 'the expansion of Program.cs', 60_000);
    const { expansion } = await state();
    assert.deepStrictEqual(expansion!.edges.map((edge) => `${relative(edge.source)} -> ${relative(edge.target)}`), ['src/App/Program.cs -> src/Lib/Util.cs']);
    assert.strictEqual(expansion!.message, undefined);

    // Failure case: Util.cs, now drawn under Program.cs, has no dependency. Its expansion says so and its button goes.
    const util = graph.unexpanded!.find((node) => relative(node) === 'src/Lib/Util.cs')!;
    const expandUtil = async () => (await vscode.commands.executeCommand<boolean>('graph-it-live.e2eFileGraphExpand', util)) === true;
    await waitUntil(expandUtil, 'the expand button of Util.cs under Program.cs', 15_000);
    await waitUntil(async () => relative((await state()).expansion?.nodeId ?? '/') === 'src/Lib/Util.cs', 'the expansion of Util.cs', 60_000)
      .catch(async (error: Error) => {
        const { expansions, unexpanded, edges } = await state() as FileGraphEdges & { expansions?: unknown };
        throw new Error(`${error.message}; expansions ${JSON.stringify(expansions)}; unexpanded ${JSON.stringify((unexpanded ?? []).map(relative))}; edges ${JSON.stringify(edges.map((e) => `${relative(e.source)}>${relative(e.target)}`))}`);
      });
    // NO_DEPENDENCIES_FOUND in src/shared/constants.ts (the E2E build cannot import src/).
    assert.deepStrictEqual((await state()).expansion, { nodeId: util, status: 'completed', nodes: [], edges: [], message: 'No dependencies found' });
    // The webview re-renders after the expansion: the button goes, and the ack then says there is none.
    await waitUntil(async () => !(await expandUtil()), 'the expand button of Util.cs to disappear', 15_000);
  });

  test('Find References: a .cs keeps its importers and adds its owning project; a project lists its solution and projects', async () => {
    const cs = await findReferences('src/Lib/Util.cs');
    assert.ok(cs.files.includes('src/Lib/Lib.csproj'), JSON.stringify(cs));
    assert.ok(cs.files.includes('src/App/Program.cs'), `The code importer is unchanged: ${JSON.stringify(cs)}`);
    assert.deepStrictEqual(cs.notes, []);
    const csproj = await findReferences('src/Lib/Lib.csproj');
    assert.deepStrictEqual(csproj.files, ['App.sln', 'src/App/App.csproj']);
  });

  test('a missing reference is a problem of the project, never an empty success', async () => {
    const graph = await openedGraph('src/Broken/Broken.csproj', (g) => g.problems.length > 0, 'the project problems');
    assert.ok(graph.problems.some((problem) => problem.includes('Gone')), JSON.stringify(graph.problems));
  });

  test('a .cs added to a project joins its compiled files, and leaves them when deleted', async () => {
    const extra = uri('src/Lib/Extra.cs');
    await settleFileEvents([extra], () => vscode.workspace.fs.writeFile(extra, Buffer.from('namespace Zz.Lib;\n\npublic class Extra\n{\n}\n')));
    const added = await openedGraph('src/Lib/Lib.csproj', (g) => edgesFrom(g, 'src/Lib/Lib.csproj').includes('src/Lib/Extra.cs:containment'), 'Extra.cs among the compiled files');
    assert.ok(edgesFrom(added, 'src/Lib/Lib.csproj').includes('src/Lib/Util.cs:containment'));
    await settleFileEvents([extra], () => vscode.workspace.fs.delete(extra, { useTrash: false }));
    await openedGraph('src/Lib/Lib.csproj', (g) => !edgesFrom(g, 'src/Lib/Lib.csproj').includes('src/Lib/Extra.cs:containment'), 'Extra.cs to leave the compiled files');
  });

  test('a file over the size limit says so when expanded: status skipped, never "No dependencies found" (#960)', async () => {
    // A TypeScript chain at depth 1: the C# project listing leaves a file over the limit out (see the hand-back note), while an import chain
    // past the depth limit leaves it drawn and expandable.
    const files = { entry: uri('src/Big/entry.ts'), mid: uri('src/Big/mid.ts'), big: uri('src/Big/big.ts') };
    const config = vscode.workspace.getConfiguration('graph-it-live');
    const previous = config.inspect<number>('maxDepth')?.globalValue;
    await settleFileEvents([uri('src/Big')], () => vscode.workspace.fs.createDirectory(uri('src/Big')));
    await settleFileEvents(Object.values(files), async () => {
      await vscode.workspace.fs.writeFile(files.entry, Buffer.from("import './mid';\n"));
      await vscode.workspace.fs.writeFile(files.mid, Buffer.from("import './big';\nexport const mid = 1;\n"));
      // Just over the 5 MiB read limit: a comment line repeated, so the file stays valid TypeScript.
      await vscode.workspace.fs.writeFile(files.big, Buffer.from(`export const big = 1;\n${'// padding padding padding padding padding\n'.repeat(130_000)}`));
    }, 60_000);
    const expands = async (node: string) => (await vscode.commands.executeCommand<boolean>('graph-it-live.e2eFileGraphExpand', node)) === true;
    try {
      // The setting is applied when update() resolves; the graph opened next is built with it, and a build started earlier is superseded.
      await config.update('maxDepth', 1, vscode.ConfigurationTarget.Global);
      await openGraphFor(UNIT, 'src', 'Big', 'entry.ts');
      const graph = await state();
      // At depth 1 big.ts is drawn under mid.ts but not read: it has an expand button, no skip note.
      const big = graph.unexpanded?.find((node) => relative(node) === 'src/Big/big.ts');
      assert.ok(big, `big.ts drawn unread: ${JSON.stringify(graph.unexpanded)}`);
      // big.ts hangs under mid.ts, which the webview shows collapsed: expand mid.ts first, then click big.ts once it landed.
      const mid = graph.edges.find((edge) => relative(edge.target) === 'src/Big/mid.ts')!.target;
      const expansionOf = async (file: string) => Object.values((await state()).expansions ?? {}).find((expansion) => relative(expansion.nodeId) === file);
      // A false ack means no button yet (the webview renders after the extension state) and no click happened, so asking again cannot double-click.
      await waitUntil(() => expands(mid), 'the expand button of mid.ts', 15_000);
      await waitUntil(async () => (await expansionOf('src/Big/mid.ts'))?.status === 'completed', 'the expansion of mid.ts', 60_000);
      await waitUntil(() => expands(big), 'the expand button of big.ts', 15_000);
      await waitUntil(async () => (await expansionOf('src/Big/big.ts'))?.status === 'skipped', 'the skipped expansion of big.ts', 60_000);
      const expansion = (await expansionOf('src/Big/big.ts'))!;
      assert.match(expansion!.message ?? '', /big\.ts is too large to analyse \(.*limit 5\.0MB\)/);
      assert.deepStrictEqual(expansion!.nodes, []);
      assert.ok(!(expansion!.message ?? '').includes('No dependencies found'));
    } finally {
      await config.update('maxDepth', previous, vscode.ConfigurationTarget.Global);
      await settleFileEvents([uri('src/Big')], () => vscode.workspace.fs.delete(uri('src/Big'), { recursive: true, useTrash: false }), 60_000);
    }
  });

  test('a folder moved in with its files is indexed, though only the folder gets an event (#960)', async () => {
    // A moved-in tree (git checkout, unzip, mv) gives one event, for its folder; the extension lists the folder.
    const dir = uri('src/NewDir');
    // Next to the workspace folder: not watched, and on the same file system, so the move is a rename.
    const staging = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, '..', '.e2e-staging-NewDir');
    try {
      await vscode.workspace.fs.delete(staging, { recursive: true, useTrash: false }).then(undefined, () => undefined);
      await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(staging, 'b.ts'), Buffer.from('export const b = 1;\n'));
      await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(staging, 'sub', 'a.ts'), Buffer.from("import { b } from '../b';\nexport const a = b;\n"));
      await settleFileEvents([dir], () => vscode.workspace.fs.rename(staging, dir, { overwrite: false }));
      assert.deepStrictEqual((await findReferences('src/NewDir/b.ts')).files, ['src/NewDir/sub/a.ts']);
    } finally {
      await settleFileEvents([dir], () => vscode.workspace.fs.delete(dir, { recursive: true, useTrash: false }));
    }
  });

  test('with background indexing off, Find References of a project says the links are not listed', async () => {
    const config = vscode.workspace.getConfiguration('graph-it-live');
    const previous = config.inspect<boolean>('enableBackgroundIndexing')?.globalValue;
    try {
      await config.update('enableBackgroundIndexing', false, vscode.ConfigurationTarget.Global);
      let notes: string[] = [];
      await waitUntil(async () => {
        notes = (await findReferences('src/Lib/Lib.csproj')).notes;
        return notes.length > 0;
      }, 'the index-off note', 90_000);
      assert.ok(notes.some((note) => note.includes('project links not listed')), JSON.stringify(notes));
    } finally {
      await config.update('enableBackgroundIndexing', previous, vscode.ConfigurationTarget.Global);
    }
  });
});
