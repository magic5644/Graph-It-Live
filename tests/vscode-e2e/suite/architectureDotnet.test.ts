import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getContextKey, settleFileEvents, sleep, waitForViewMode, waitUntil } from './_helpers';

/** What the view drew (the fields of the `architectureRendered` report this suite reads). */
interface Rendered {
  unitLevel?: { units: number; declaredEdges?: number; undeclaredEdges?: number; redEdges: number; minLabelPx: number };
  legendNotes?: string[];
  legendGroups?: string[];
  projectWarningBanner?: string;
  unitCapNote?: string;
  unitsHeader?: string;
  configWarnings?: string[];
  dotnetFindings?: { counter?: string; undeclaredRows: number; unusedRows: number; note?: string };
}

const NOTE = 'Dotted edge "ref": declared ProjectReference, not seen in code';
const SDK = 'Microsoft.NET.Sdk';
const group = (ref: string) => `  <ItemGroup><ProjectReference Include="${ref}" /></ItemGroup>\n`;
const csproj = (...refs: string[]) => `<Project Sdk="${SDK}">\n${refs.map(group).join('')}</Project>\n`;
const project = (name: string, ...refs: string[]): Record<string, string> => ({
  [`zz-net/${name}/${name}.csproj`]: csproj(...refs),
  [`zz-net/${name}/${name}.cs`]: `namespace ${name};\npublic class C {}\n`,
});
const solution = (folderOf: Record<string, string>) => {
  const kind = '{FAE04EC0-301F-4A1B-B1F4-6D1E5E1A4E7F}';
  const folderKind = '{2150E333-8FDC-42A3-9474-1A3956D46DE8}';
  const names = Object.keys(folderOf);
  const folders = [...new Set(Object.values(folderOf))];
  const guid = (index: number) => `{00000000-0000-0000-0000-${String(index).padStart(12, '0')}}`;
  const lines = names.map((name, index) => `Project("${kind}") = "${name}", "${name}\\${name}.csproj", "${guid(index + 1)}"\nEndProject`);
  folders.forEach((folder, index) => lines.push(`Project("${folderKind}") = "${folder}", "${folder}", "${guid(100 + index)}"\nEndProject`));
  lines.push('Global', '\tGlobalSection(NestedProjects) = preSolution');
  names.forEach((name, index) => lines.push(`\t\t${guid(index + 1)} = ${guid(100 + folders.indexOf(folderOf[name]))}`));
  lines.push('\tEndGlobalSection', 'EndGlobal', '');
  return lines.join('\n');
};

const root = () => vscode.workspace.workspaceFolders![0].uri;
const uri = (relative: string) => vscode.Uri.joinPath(root(), relative);
const write = (files: Record<string, string>) => async () => {
  await Promise.all(Object.entries(files).map(([relative, content]) => vscode.workspace.fs.writeFile(uri(relative), Buffer.from(content))));
};
const renderCount = async () => (await getContextKey<number>('graph-it-live.architectureRenderCount')) ?? 0;
const rendered = async () => (await getContextKey<Rendered>('graph-it-live.architectureRendered')) ?? {};

async function waitForRendered(description: string, after: number, predicate: (report: Rendered) => boolean): Promise<Rendered> {
  let report: Rendered = {};
  try {
    await waitUntil(async () => {
      report = await rendered();
      return (await renderCount()) > after && !(await getContextKey<boolean>('graph-it-live.architectureStale')) && predicate(report);
    }, description, 90_000);
  } catch (error) {
    throw new Error(`${(error as Error).message}. Last report: ${JSON.stringify(report)}`, { cause: error });
  }
  return report;
}

/** Opens the Architecture mode and Refreshes it: the files written above are read by the build. */
async function openFresh(description: string, predicate: (report: Rendered) => boolean): Promise<Rendered> {
  // The command is retried until the mode switches; waitForViewMode below reports a timeout.
  await waitUntil(async () => {
    await vscode.commands.executeCommand('graph-it-live.setViewModeArchitecture');
    return await getContextKey('graph-it-live.viewMode') === 'architecture';
  }, 'the Architecture mode', 15_000).catch(() => undefined);
  await waitForViewMode('architecture');
  await sleep(500);
  return refresh(description, predicate);
}

async function refresh(description: string, predicate: (report: Rendered) => boolean): Promise<Rendered> {
  const before = await renderCount();
  await vscode.commands.executeCommand('graph-it-live.refreshGraph');
  return waitForRendered(description, before, predicate);
}

/** Deletes the written folder (its events settle first), then Refreshes so later suites see the fixtures only. */
async function cleanUp(...folders: string[]): Promise<void> {
  await settleFileEvents(folders.map(uri), () => Promise.all(folders.map(folder => vscode.workspace.fs.delete(uri(folder), { recursive: true }))));
  await refresh('the fixtures again', report => report.projectWarningBanner === undefined && (report.legendGroups ?? []).length === 0);
}

suite('Architecture view: .NET project graph (#894)', () => {
  suiteSetup(async function () {
    this.timeout(30000);
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800);
  });

  teardown(async () => {
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    await waitForViewMode('file');
  });

  // Core <- Domain <- App, App also references Core; Bad is a malformed .csproj. No `using`: every edge is declared only.
  // node dist/graph-it.js architecture --level units --format json -w tests/fixtures (with these files): 3 declared-only edges.
  const FILES: Record<string, string> = {
    ...project('Core'),
    ...project('Domain', '../Core/Core.csproj'),
    ...project('App', '../Domain/Domain.csproj', '../Core/Core.csproj'),
    'zz-net/Bad/Bad.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup></Project>\n',
    'zz-net/Net.sln': solution({ Core: 'Src', Domain: 'Src', App: 'Hosts' }),
  };

  test('draws declared references as dotted ref edges, groups the legend by solution folder, warns on a malformed .csproj, and follows .csproj and .sln edits', async function () {
    this.timeout(300000);
    try {
      await settleFileEvents(Object.keys(FILES).map(uri), write(FILES));
      const first = await openFresh('the .NET units', report => (report.unitLevel?.declaredEdges ?? 0) > 0);
      assert.strictEqual(first.unitLevel?.declaredEdges, 3, 'one dotted ref edge per declared ProjectReference, none observed');
      assert.ok(first.legendNotes?.includes(NOTE), `the legend explains the dotted edge: ${JSON.stringify(first.legendNotes)}`);
      assert.deepStrictEqual(first.legendGroups, ['Hosts', 'Src'], 'one heading per solution folder');
      assert.match(first.projectWarningBanner ?? '', /^1 project file skipped: zz-net\/Bad\/Bad\.csproj \(malformed \.csproj/, 'the malformed project is named, never silent');
      // Only the 2 edges of the workspaces-project core ↔ types cycle are red: a declared edge down the layers is not.
      assert.strictEqual(first.unitLevel?.redEdges, 2, 'declared edges add no red edge');
      assert.ok((first.unitLevel?.minLabelPx ?? 0) >= 8, `labels readable after the fit: ${first.unitLevel?.minLabelPx}px`);

      // Edit a .csproj: App no longer references Core; the watcher marks the view stale, Refresh draws 2 edges.
      const app = uri('zz-net/App/App.csproj');
      const staleBefore = await renderCount();
      await settleFileEvents([app], () => vscode.workspace.fs.writeFile(app, Buffer.from(csproj('../Domain/Domain.csproj'))));
      await waitUntil(async () => Boolean(await getContextKey<boolean>('graph-it-live.architectureStale')) && (await renderCount()) > staleBefore,
        'a .csproj edit marking the view stale');
      const edited = await refresh('the view without the App → Core reference', report => report.unitLevel?.declaredEdges === 2);
      assert.strictEqual(edited.unitLevel?.declaredEdges, 2);

      // Edit the .sln: App joins the Src folder; the legend has one heading left.
      const sln = uri('zz-net/Net.sln');
      await settleFileEvents([sln], () => vscode.workspace.fs.writeFile(sln, Buffer.from(solution({ Core: 'Src', Domain: 'Src', App: 'Src' }))));
      const regrouped = await refresh('the legend with one solution folder', report => report.legendGroups?.length === 1);
      assert.deepStrictEqual(regrouped.legendGroups, ['Src']);

      // Fix the malformed project: the banner goes away.
      const bad = uri('zz-net/Bad/Bad.csproj');
      await settleFileEvents([bad], () => vscode.workspace.fs.writeFile(bad, Buffer.from(csproj())));
      // The fixtures' own .cs files sit in no project while zz-net holds one: that note (#898) stays, the skipped-file line goes.
      const fixed = await refresh('the view without a skipped project file', report => !(report.projectWarningBanner ?? '').includes('skipped'));
      assert.match(fixed.projectWarningBanner ?? '', /C# file\(s\) belong to no project/);
    } finally {
      await cleanUp('zz-net');
    }
  });

  // #957: Lib, a test project below tests/ (listed in the solution), a shared project (.shproj + .projitems) imported by
  // the test project, and tests/Sample in no solution (a fixture). No `using`: the 2 edges are declared only.
  test('draws a solution-listed test project and a shared project as units of their own, an unlisted one below tests/ as a fixture', async function () {
    this.timeout(300000);
    const shared = (name: string) => `<Project>\n  <Import Project="${name}.projitems" Label="Shared" />\n</Project>\n`;
    const testsProject = `<Project Sdk="${SDK}">\n${group('../../Lib/Lib.csproj')}  <Import Project="..\\..\\Shared\\Shared.projitems" Label="Shared" />\n</Project>\n`;
    const sharedKind = '{D954291E-2A0B-460D-934E-DC6B0785DB48}';
    const entry = (kind: string, file: string, index: number) => `Project("${kind}") = "P${index}", "${file}", "{00000000-0000-0000-0000-00000000000${index}}"\nEndProject`;
    const files: Record<string, string> = {
      ...project('Lib'),
      'zz-net/tests/Lib.Tests/Lib.Tests.csproj': testsProject,
      'zz-net/tests/Lib.Tests/LibTests.cs': 'namespace LibTests;\npublic class T {}\n',
      'zz-net/Shared/Shared.shproj': shared('Shared'),
      'zz-net/Shared/Shared.projitems': '<Project>\n  <ItemGroup>\n    <Compile Include="$(MSBuildThisFileDirectory)Util.cs" />\n  </ItemGroup>\n</Project>\n',
      'zz-net/Shared/Util.cs': 'namespace Shared;\npublic class U {}\n',
      'zz-net/tests/Sample/Sample.csproj': csproj(),
      'zz-net/tests/Sample/Sample.cs': 'namespace Sample;\npublic class S {}\n',
      'zz-net/Net.sln': [
        entry('{FAE04EC0-301F-4A1B-B1F4-6D1E5E1A4E7F}', 'Lib\\Lib.csproj', 1),
        entry('{FAE04EC0-301F-4A1B-B1F4-6D1E5E1A4E7F}', 'tests\\Lib.Tests\\Lib.Tests.csproj', 2),
        entry(sharedKind, 'Shared\\Shared.shproj', 3),
        'Global', 'EndGlobal', '',
      ].join('\n'),
    };
    try {
      await settleFileEvents(Object.keys(files).map(uri), write(files));
      const report = await openFresh('the test and shared project units', current => current.unitLevel?.declaredEdges === 2);
      const keys = ((await getContextKey<string>('graph-it-live.architecturePositions')) ?? '').split(';').map(position => position.slice(0, position.lastIndexOf('@')).replace(/^units:/, ''));
      for (const key of ['zz-net/Lib', 'zz-net/tests/Lib.Tests', 'zz-net/Shared']) assert.ok(keys.includes(key), `${key} is a unit: ${keys.join(', ')}`);
      // tests/Sample is in no solution: it folds into the folder unit around it, never a unit of its own.
      assert.ok(!keys.includes('zz-net/tests/Sample') && keys.includes('zz-net'), `the unlisted project is a fixture: ${keys.join(', ')}`);
      assert.strictEqual(report.unitLevel?.declaredEdges, 2, 'Lib.Tests -> Lib (ProjectReference) and Lib.Tests -> Shared (shared project import)');
      assert.ok(!/projitems/.test(report.projectWarningBanner ?? ''), `no warning on the shared project import: ${report.projectWarningBanner}`);

      // The test project compiles Shared/Util.cs through the .projitems: the file has an owner. Without the .projitems it
      // has none, and the unowned count (the fixtures' own .cs files sit in no project) grows by exactly that file.
      const unowned = (current: Rendered) => Number(/(\d+) C# file\(s\) belong to no project/.exec(current.projectWarningBanner ?? '')?.[1] ?? 0);
      const projitems = uri('zz-net/Shared/Shared.projitems');
      await settleFileEvents([projitems], () => vscode.workspace.fs.delete(projitems));
      const without = await refresh('the view without the .projitems', current => current.unitLevel?.declaredEdges === 1);
      assert.strictEqual(unowned(without), unowned(report) + 1, `Util.cs is owned through the .projitems only: ${report.projectWarningBanner} / ${without.projectWarningBanner}`);
    } finally {
      await cleanUp('zz-net');
    }
  });

  // 55 projects, project i references i-1 and i-2: with the 28 fixture units the level holds 83 units, past the 60-unit cap.
  test('stays readable at 83 units: the cap message counts the declared edges, every drawn unit is labelled', async function () {
    this.timeout(300000);
    const count = 55;
    const files: Record<string, string> = {};
    let refs = 0;
    for (let index = 0; index < count; index++) {
      const name = `P${String(index).padStart(2, '0')}`;
      const targets = [index - 1, index - 2].filter(target => target >= 0).map(target => `P${String(target).padStart(2, '0')}`);
      refs += targets.length;
      Object.assign(files, project(name, ...targets.map(target => `../${target}/${target}.csproj`)));
    }
    try {
      await settleFileEvents(Object.keys(files).map(uri), write(files));
      const report = await openFresh('the capped .NET level', current => current.unitCapNote !== undefined);
      const units = 28 + count;
      assert.match(report.unitCapNote ?? '', new RegExp(String.raw`^Showing \d+ of ${units} units\. \d+ of ${refs} declared edges drawn\.`), report.unitCapNote);
      assert.ok((report.unitLevel?.declaredEdges ?? 0) > 0 && (report.unitLevel?.declaredEdges ?? 0) <= refs, 'dotted edges are drawn between the drawn units');
      assert.ok(report.unitLevel!.units <= 60, 'the diagram cap holds');
      assert.ok((report.unitLevel?.minLabelPx ?? 0) >= 8, `labels readable: ${report.unitLevel?.minLabelPx}px`);
    } finally {
      await cleanUp('zz-net');
    }
  });

  // #898: App uses Lib with no reference (undeclared) and declares Util, which no file uses (unused, low confidence).
  const UNDECLARED: Record<string, string> = {
    'zz-net2/Lib/Lib.csproj': csproj(),
    'zz-net2/Lib/Lib.cs': 'namespace Lib { public class L {} }\n',
    'zz-net2/Util/Util.csproj': csproj(),
    'zz-net2/Util/Util.cs': 'namespace Util { public class U {} }\n',
    'zz-net2/App/App.csproj': csproj('../Util/Util.csproj'),
    'zz-net2/App/App.cs': 'using Lib;\nnamespace App { public class C : L {} }\n',
  };

  test('draws an undeclared C# dependency as a thick labelled edge, lists the fix and the unused reference, and follows the .csproj fix', async function () {
    this.timeout(300000);
    try {
      await settleFileEvents(Object.keys(UNDECLARED).map(uri), write(UNDECLARED));
      const first = await openFresh('the undeclared edge', report => (report.unitLevel?.undeclaredEdges ?? 0) > 0);
      assert.strictEqual(first.unitLevel?.undeclaredEdges, 1, 'one thick `! N · undeclared` edge, labelled and solid');
      assert.strictEqual(first.dotnetFindings?.counter, '1 undeclared · 1 unused refs · ', 'the header counts both kinds');
      assert.deepStrictEqual([first.dotnetFindings?.undeclaredRows, first.dotnetFindings?.unusedRows], [1, 1], 'one row per finding');
      assert.match(first.dotnetFindings?.note ?? '', /^Low confidence, never fails the check/, 'the unused reference is never a verdict');
      assert.ok(first.legendNotes?.some(note => note.startsWith('Thick edge "! N · undeclared"')), `the legend explains the edge: ${JSON.stringify(first.legendNotes)}`);

      // The fix the row names: App declares Lib. The edge and its finding go; the unused Util row stays.
      const app = uri('zz-net2/App/App.csproj');
      await settleFileEvents([app], () => vscode.workspace.fs.writeFile(app, Buffer.from(csproj('../Util/Util.csproj', '../Lib/Lib.csproj'))));
      const fixed = await refresh('the view without the undeclared edge', report => report.unitLevel?.undeclaredEdges === 0);
      assert.strictEqual(fixed.dotnetFindings?.undeclaredRows, 0);
      assert.strictEqual(fixed.dotnetFindings?.unusedRows, 1);
      assert.strictEqual(fixed.dotnetFindings?.counter, '0 undeclared · 1 unused refs · ');
    } finally {
      await cleanUp('zz-net2');
    }
  });

  test('failure case: a malformed .csproj and a .cs outside every project show the warning banner and invent no undeclared edge', async function () {
    this.timeout(300000);
    const files: Record<string, string> = {
      ...project('Core'),
      'zz-net3/Bad/Bad.csproj': '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup></Project>\n',
      'zz-net3/Loose/Loose.cs': 'using Core;\nnamespace Loose { public class X : C {} }\n',
    };
    try {
      await settleFileEvents(Object.keys(files).map(uri), write(files));
      const report = await openFresh('the banner', current => current.projectWarningBanner !== undefined);
      assert.match(report.projectWarningBanner ?? '', /zz-net3\/Bad\/Bad\.csproj \(malformed \.csproj/, 'the malformed project is named');
      assert.strictEqual(report.unitLevel?.undeclaredEdges ?? 0, 0, 'a file in no project never makes an undeclared edge');
      assert.strictEqual(report.dotnetFindings?.undeclaredRows, 0);
    } finally {
      // Together: while one .NET project is left, the fixtures' own .cs files stay "outside every project" and the banner stays.
      await cleanUp('zz-net3', 'zz-net');
    }
  });

  // #896: NuGet packages through central package management and build props, read from the extension side.
  const central = (...pairs: [string, string][]) =>
    `<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup>${pairs.map(([id, version]) => `<PackageVersion Include="${id}" Version="${version}" />`).join('')}</ItemGroup></Project>\n`;
  const withPackages = (...ids: string[]) => `<Project Sdk="${SDK}"><ItemGroup>${ids.map(id => `<PackageReference Include="${id}" />`).join('')}</ItemGroup></Project>\n`;
  const packagesOf = async () => (await getContextKey<Record<string, string[]>>('graph-it-live.architectureDotnetPackages')) ?? {};
  const APP = 'zz-pkg/App/App.csproj';

  async function waitStale(what: string): Promise<void> {
    await waitUntil(async () => Boolean(await getContextKey<boolean>('graph-it-live.architectureStale')), what);
  }

  test('lists packages with their central versions, follows props edits and creations, ignores obj/*.nuget.g.props, and shows a malformed props as a banner with a partial view', async function () {
    this.timeout(300000);
    const files: Record<string, string> = {
      'zz-pkg/Directory.Packages.props': central(['Alpha.Pkg', '1.0.0'], ['Beta.Pkg', '2.0.0']),
      [APP]: withPackages('Alpha.Pkg'),
      'zz-pkg/App/App.cs': 'namespace App { public class C {} }\n',
    };
    try {
      await settleFileEvents(Object.keys(files).map(uri), write(files));
      await openFresh('the packages', () => true);
      await waitUntil(async () => (await packagesOf())[APP] !== undefined, 'the packages of the project');
      assert.deepStrictEqual((await packagesOf())[APP], ['Alpha.Pkg@1.0.0'], 'the central version, never inferred');

      // Edit Directory.Packages.props: the watcher marks the view stale, Refresh shows the new version.
      const packages = uri('zz-pkg/Directory.Packages.props');
      await settleFileEvents([packages], () => vscode.workspace.fs.writeFile(packages, Buffer.from(central(['Alpha.Pkg', '1.1.0'], ['Beta.Pkg', '2.0.0']))));
      await waitStale('a Directory.Packages.props edit marking the view stale');
      await refresh('the new version', () => true);
      assert.deepStrictEqual((await packagesOf())[APP], ['Alpha.Pkg@1.1.0']);

      // Create a Directory.Build.props above the project: its package shows up.
      const build = uri('zz-pkg/Directory.Build.props');
      await settleFileEvents([build], () => vscode.workspace.fs.writeFile(build, Buffer.from(`<Project><ItemGroup><PackageReference Include="Beta.Pkg" /></ItemGroup></Project>\n`)));
      await waitStale('a new Directory.Build.props marking the view stale');
      await refresh('the inherited package', () => true);
      assert.deepStrictEqual((await packagesOf())[APP], ['Alpha.Pkg@1.1.0', 'Beta.Pkg@2.0.0']);

      // A `dotnet restore`-style write below obj/ never marks the view stale.
      const generated = uri('zz-pkg/App/obj/App.csproj.nuget.g.props');
      await settleFileEvents([generated], () => vscode.workspace.fs.writeFile(generated, Buffer.from('<Project />\n')));
      await sleep(1500);
      assert.strictEqual(await getContextKey<boolean>('graph-it-live.architectureStale'), false, 'obj/*.nuget.g.props is ignored');

      // Failure case: a malformed Directory.Packages.props shows the banner, the view stays partial, not blank.
      await settleFileEvents([packages], () => vscode.workspace.fs.writeFile(packages, Buffer.from('<Project><ItemGroup>')));
      await waitStale('a malformed props marking the view stale');
      const report = await refresh('the banner', current => /Directory\.Packages\.props/.test(current.projectWarningBanner ?? ''));
      assert.match(report.projectWarningBanner ?? '', /zz-pkg\/Directory\.Packages\.props/, 'the malformed props is named, never silent');
      assert.ok((report.unitLevel?.units ?? 0) > 0, 'the view is drawn');
      const partial = (await packagesOf())[APP] ?? [];
      assert.ok(partial.length > 0 && partial.every(entry => entry.endsWith('@')), `references stay listed without a version: ${JSON.stringify(partial)}`);
      const warnings = (await getContextKey<{ file: string; reason: string }[]>('graph-it-live.architectureProjectWarnings')) ?? [];
      assert.ok(warnings.some(warning => warning.file === 'zz-pkg/Directory.Packages.props' && /malformed props file/.test(warning.reason)), JSON.stringify(warnings));
    } finally {
      await cleanUp('zz-pkg');
    }
  });
});
