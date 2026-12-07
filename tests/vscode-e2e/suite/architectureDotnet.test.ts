import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getContextKey, settleFileEvents, sleep, waitForViewMode } from './_helpers';

/** What the view drew (the fields of the `architectureRendered` report this suite reads). */
interface Rendered {
  unitLevel?: { units: number; declaredEdges?: number; redEdges: number; minLabelPx: number };
  legendNotes?: string[];
  legendGroups?: string[];
  projectWarningBanner?: string;
  unitCapNote?: string;
  unitsHeader?: string;
  configWarnings?: string[];
}

const NOTE = 'Dotted edge "ref": declared ProjectReference, not seen in code';
const SDK = 'Microsoft.NET.Sdk';
const csproj = (...refs: string[]) =>
  `<Project Sdk="${SDK}">\n${refs.map(ref => `  <ItemGroup><ProjectReference Include="${ref}" /></ItemGroup>\n`).join('')}</Project>\n`;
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
  for (const [relative, content] of Object.entries(files)) await vscode.workspace.fs.writeFile(uri(relative), Buffer.from(content));
};
const renderCount = async () => (await getContextKey<number>('graph-it-live.architectureRenderCount')) ?? 0;
const rendered = async () => (await getContextKey<Rendered>('graph-it-live.architectureRendered')) ?? {};

async function waitForRendered(description: string, after: number, predicate: (report: Rendered) => boolean): Promise<Rendered> {
  const start = Date.now();
  let report: Rendered = {};
  while (Date.now() - start < 90000) {
    report = await rendered();
    if ((await renderCount()) > after && !(await getContextKey<boolean>('graph-it-live.architectureStale')) && predicate(report)) return report;
    await sleep(250);
  }
  return assert.fail(`Timed out waiting for ${description}. Last report: ${JSON.stringify(report)}`);
}

/** Opens the Architecture mode and Refreshes it: the files written above are read by the build. */
async function openFresh(description: string, predicate: (report: Rendered) => boolean): Promise<Rendered> {
  const start = Date.now();
  do {
    await vscode.commands.executeCommand('graph-it-live.setViewModeArchitecture');
    if (await getContextKey('graph-it-live.viewMode') === 'architecture') break;
    await sleep(250);
  } while (Date.now() - start < 15000);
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
async function cleanUp(folder: string): Promise<void> {
  await settleFileEvents([uri(folder)], () => vscode.workspace.fs.delete(uri(folder), { recursive: true }));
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
      const stale = await (async () => {
        const start = Date.now();
        while (Date.now() - start < 30000) {
          if (await getContextKey<boolean>('graph-it-live.architectureStale') && (await renderCount()) > staleBefore) return true;
          await sleep(250);
        }
        return false;
      })();
      assert.ok(stale, 'a .csproj edit marks the view stale');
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
      const fixed = await refresh('the view without a banner', report => report.projectWarningBanner === undefined);
      assert.strictEqual(fixed.projectWarningBanner, undefined);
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
});
