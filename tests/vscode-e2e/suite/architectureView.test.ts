import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { getContextKey, getProjectFile, openGraphFor, settleFileEvents, sleep, waitForViewMode } from './_helpers';

interface ArchitectureRender {
  renderCount: number;
  groupCount: number;
  groupEdgeCount: number;
  revision?: string;
  buildCount: number;
  communityMode?: string;
  stale: boolean;
  overlappingGroups: number;
  overflowingLabels: number;
  positions?: string;
  /** Entered unit; undefined at the units level. */
  unit?: string;
  /** Entered folder within the unit; undefined at its top level. */
  folder?: string;
  unitLevel?: {
    units: number; colors: number; redEdges: number; edgesNotDown: number; routedEdges: number; hiddenEdges: number; minLabelPx: number;
    roleBadges: number; roleTooltips: number; shownUnits: number;
    layerBands: number; unitsOutsideBand: number; cycleBlocks: number; cycleMembersOutside: number;
    minLabelContrast?: number; labelledRedEdges: number; inferredRoleBorders: number; ruledEdges: number; declaredEdges: number; undeclaredEdges: number;
  };
  /** Drawn edges breaking a declared rule, and the Rules panel as `name=count`. */
  violationEdges: number;
  rulesPanel: string[];
  /** The role legend: `role=count`, `*` after the filtered role. */
  roles: string[];
  /** A group level: its header counts, isolated groups and label size. */
  groupLevel?: {
    shownGroups: number; totalGroups: number; hiddenGroups: number; hiddenGroupEdges: number;
    isolatedGroups: number; isolatedBelow: number; minLabelPx: number;
  };
}

// Expected numbers from the E2E workspace (tests/fixtures), recorded with (Rust `mod x;` declarations are not
// architecture edges, #595):
//   node dist/graph-it.js architecture --level units --format json -w tests/fixtures
//   node dist/graph-it.js architecture --groups --communities louvain --format json -w tests/fixtures
// Path mode draws the units (28 detected projects: the 14 projects, and one unit per top-level folder
// outside them instead of a catch-all (root), #776; 9 unit edges, the 2 edges of the workspaces-project
// core ↔ types cycle in red); bench-permanent holds 3 folder groups and 3 group edges (its src ↔ components cycle).
// go-project (go.mod) and sample-project (tsconfig.json) are units of their own (#758).
//   node dist/graph-it.js architecture --folder bench-permanent --format json -w tests/fixtures
//   node dist/graph-it.js architecture --level units --from workspaces-project/apps/web --to workspaces-project/packages/ui --format json -w tests/fixtures
// Louvain: rendered groups = groups.length + 1 for the unassigned files.
const EXPECTED = {
  // 3 layers (@ws/web… on 2, core, types, bench-permanent… on 0); 1 cycle block (core ↔ types).
  units: { groups: 28, groupEdges: 9, redEdges: 2, layers: 3, cycles: 1 },
  bench: { groups: 3, groupEdges: 3 },
  // WALK_FILES, written for the folder walk: zz-walk (top.ts) → zz-walk/inner (holding a and b), a → b.
  walk: { groups: 2, groupEdges: 1, inner: { groups: 2, groupEdges: 1 }, evidenceOf: 'zz-walk/inner/a' },
  louvain: { groups: 25 + 1, groupEdges: 1 },
  // The first edge of @ws/web, its heaviest: apps/web → packages/ui.
  unitEvidence: {
    of: 'workspaces-project/apps/web',
    title: '@ws/web → @ws/ui: 2 file pairs (static imports)',
    pairs: [
      'workspaces-project/apps/web/src/main.ts → workspaces-project/packages/ui/src/index.ts',
      'workspaces-project/apps/web/src/pages/home.ts → workspaces-project/packages/ui/src/index.ts',
    ],
  },
  // node dist/graph-it.js architecture --level units --matrix --format json -w tests/fixtures (and --folder bench-permanent, --communities louvain).
  matrix: {
    units: { rows: 28, cells: 29, fileEdges: 214, upwardCells: 1, cycles: 1 },
    bench: { rows: 3, cells: 5, fileEdges: 118, upwardCells: 1, cycles: 1 },
    louvain: { rows: 26, cells: 26, fileEdges: 214, upwardCells: 0, cycles: 0 },
  },
  // RULES_CONFIG written at the workspace root, then:
  //   node dist/graph-it.js check-architecture --format json -w tests/fixtures
  // web-not-ui: the 2 pairs of the @ws/web → @ws/ui edge; no-unit-cycles: both core ↔ types imports.
  // The elements are the units (#776): web, ui and (unmatched) (179 files); core ↔ types sit inside
  // (unmatched), so only the web → ui edge is drawn violating. Units of
  //   node dist/graph-it.js architecture --level units --format json -w tests/fixtures (with RULES_CONFIG).
  rules: {
    panel: ['web-not-ui=2', 'no-unit-cycles=2'],
    units: 3,
    violationEdges: 1,
    unmatchedWarning: '$.elements: 179 files match no element; drawn in unit "(unmatched)"',
    title: 'Rule "web-not-ui" (error): 2 violating file pairs: The web app reaches the UI kit through core.',
  },
  // roleCounts of: node dist/graph-it.js architecture --level units --format json -w tests/fixtures
  // (with ROLES_CONFIG written at the workspace root for `declared`).
  roles: {
    legend: ['application=1', 'function=1', 'library=5', 'tooling=1', 'unknown=20'],
    libraries: 5,
    declared: ['application=1', 'function=1', 'frontend=1', 'library=5', 'tooling=1', 'unknown=19'],
  },
  // ELEMENTS_CONFIG (#776), units of the same command: web (@ws/web, frontend declared, 2 files), ui (@ws/ui,
  // library declared, 1 file), rest (library inferred from its importers, 179 files); 4 unit edges, rest ↔ ui a
  // cycle; web → ui violates web-not-ui (2 new); web-not-ui sits on web → ui and web → rest, rest-not-web
  // passes on rest → ui (ui → rest is checked by no rule); 0 config warnings.
  elements: {
    units: 3, groupEdges: 4, inferred: 1, ruledEdges: 3, violationEdges: 1,
    roles: ['frontend=1', 'library=2'],
    header: '3 declared elements',
    rules: ['web-not-ui=2', 'rest-not-web=0'],
  },
} as const;

/** 3 elements (the third every file the first two leave), 2 rules (one violated), 2 declared roles: rest's role is inferred. */
const ELEMENTS_CONFIG = {
  elements: {
    web: { unit: '@ws/web' },
    ui: { unit: '@ws/ui' },
    rest: { path: ['*.*', '!workspaces-project/apps/web/**', '!workspaces-project/packages/ui/**'] },
  },
  rules: [
    { name: 'web-not-ui', from: 'web', forbid: 'ui', reason: 'The web app reaches the UI kit through core.' },
    { name: 'rest-not-web', from: 'rest', forbid: 'web' },
  ],
  roles: { web: 'frontend', ui: 'library' },
};

/** The folder walk's files: a unit (top-level folder) holding a folder with sub-folders. */
const WALK_FILES: Record<string, string> = {
  'zz-walk/top.ts': "import { x } from './inner/a/x';\nimport { y } from './inner/b/y';\nexport const top = x + y;\n",
  'zz-walk/inner/a/x.ts': "import { y } from '../b/y';\nexport const x = y;\n",
  'zz-walk/inner/b/y.ts': 'export const y = 1;\n',
};

/** Declares a role only: no element, no rule. */
const ROLES_CONFIG = { roles: { '@ws/web': 'frontend' } };

const RULES_CONFIG = {
  elements: { web: { unit: '@ws/web' }, ui: { unit: '@ws/ui' } },
  rules: [
    { name: 'web-not-ui', from: 'web', forbid: 'ui', reason: 'The web app reaches the UI kit through core.' },
    { name: 'no-unit-cycles', noCycles: 'units', severity: 'warning' },
  ],
};

interface MatrixRender {
  revision: string;
  unit?: string;
  rows: number;
  cells: number;
  fileEdges: number;
  upwardCells: number;
  cycles: number;
  renderedCells: number;
  digest: string;
  violationCells?: number;
}

/** Sends the controls, then waits for a matrix paint that satisfies `predicate`. */
async function expectMatrix(
  description: string,
  controls: Record<string, unknown>,
  predicate: (matrix: MatrixRender) => boolean,
): Promise<MatrixRender> {
  const before = (await getContextKey<number>('graph-it-live.architectureMatrixCount')) ?? 0;
  await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', controls);
  const start = Date.now();
  let last: MatrixRender | undefined;
  while (Date.now() - start < 30000) {
    last = await getContextKey<MatrixRender>('graph-it-live.architectureMatrix');
    if (((await getContextKey<number>('graph-it-live.architectureMatrixCount')) ?? 0) > before && last && predicate(last)) return last;
    await sleep(250);
  }
  assert.fail(`${description}: last matrix ${JSON.stringify(last)}`);
}

const totalsOf = ({ rows, cells, fileEdges, upwardCells, cycles }: MatrixRender) => ({ rows, cells, fileEdges, upwardCells, cycles });

/** Enters a folder of the drawn level (empty: up one level), then waits for the render of `expected`. */
async function enterFolder(folder: string, expected: string | undefined): Promise<ArchitectureRender> {
  const before = (await readRender()).renderCount;
  await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { folder });
  return waitForRender(`the ${expected ?? 'unit'} render`, before, render => render.folder === expected);
}

/** Enters a unit (empty: back to the units), then waits for its render. */
async function enterUnit(unit: string): Promise<ArchitectureRender> {
  const before = (await readRender()).renderCount;
  await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { unit });
  return waitForRender(`the ${unit || 'units'} render`, before, render => (render.unit ?? '') === unit);
}

async function readRender(): Promise<ArchitectureRender> {
  const read = (key: string) => getContextKey(`graph-it-live.architecture${key}`);
  return {
    renderCount: (await read('RenderCount')) as number,
    groupCount: (await read('GroupCount')) as number,
    groupEdgeCount: (await read('GroupEdgeCount')) as number,
    revision: (await read('Revision')) as string | undefined,
    buildCount: (await read('BuildCount')) as number,
    communityMode: (await read('CommunityMode')) as string | undefined,
    stale: (await read('Stale')) as boolean,
    overlappingGroups: (await read('OverlappingGroups')) as number,
    overflowingLabels: (await read('OverflowingLabels')) as number,
    positions: (await read('Positions')) as string | undefined,
    unit: (await read('Unit')) as string | undefined,
    folder: (await read('Folder')) as string | undefined,
    unitLevel: (await read('UnitLevel')) as ArchitectureRender['unitLevel'],
    violationEdges: (await read('ViolationEdges')) as number,
    rulesPanel: (await read('RulesPanel')) as string[],
    roles: (await read('Roles')) as string[],
    groupLevel: (await read('GroupLevel')) as ArchitectureRender['groupLevel'],
  };
}

/** Waits for a render after `afterCount` that satisfies `predicate`. */
async function waitForRender(
  description: string,
  afterCount: number,
  predicate: (render: ArchitectureRender) => boolean = () => true,
): Promise<ArchitectureRender> {
  const start = Date.now();
  let render = await readRender();
  while (Date.now() - start < 90000) {
    render = await readRender();
    if (render.renderCount > afterCount && predicate(render)) return render;
    await sleep(250);
  }
  assert.fail(`Timed out waiting for ${description}. Last render: ${JSON.stringify(render)}`);
}

interface ArchitectureInteraction {
  selectedGroups?: number;
  foundGroups?: number;
  ringedGroups?: number;
  announcement?: string;
  canvasFocused?: boolean;
  zoom?: number;
  highlightedGroups: number;
  fadedGroups: number;
  labelledEdges: number;
  shownGroupEdges: number;
  shownFileEdges: number;
}

const readInteractionCount = async () => (await getContextKey<number>('graph-it-live.architectureInteractionCount')) ?? 0;

/**
 * Sets the find and min-imports controls (none: the picture the render drew), then waits
 * for the drawn picture to match `expected`.
 */
async function expectInteraction(
  description: string,
  controls: { find?: string; minImports?: number } | undefined,
  expected: ArchitectureInteraction,
): Promise<void> {
  const before = controls ? await readInteractionCount() : -1;
  if (controls) await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', controls);
  const start = Date.now();
  let last: ArchitectureInteraction | undefined;
  while (Date.now() - start < 15000) {
    last = await getContextKey<ArchitectureInteraction>('graph-it-live.architectureInteraction');
    const shown = last && Object.fromEntries(Object.keys(expected).map(key => [key, last![key as keyof ArchitectureInteraction]]));
    if ((await readInteractionCount()) > before && JSON.stringify(shown) === JSON.stringify(expected)) return;
    await sleep(250);
  }
  assert.fail(`${description}: expected ${JSON.stringify(expected)}, last interaction ${JSON.stringify(last)}`);
}

interface ArchitectureDetail {
  expandedGroups: number;
  expandedFileCount: number;
  renderedFiles: number;
  groupLevelEdges: number;
  visibleGroups: number;
  focusedGroup?: string;
  capReached: boolean;
  findStatus?: string;
  viewport?: string;
  evidence?: { edgeCount: number; total: number; shown: number; firstSource?: string; title: string; pairs: string[] };
}

/** Sends the controls, then waits for the next interaction report satisfying `predicate`. */
async function waitForInteraction(
  description: string,
  controls: Record<string, unknown>,
  predicate: (interaction: ArchitectureInteraction) => boolean,
): Promise<ArchitectureInteraction> {
  const before = await readInteractionCount();
  await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', controls);
  const start = Date.now();
  let last: ArchitectureInteraction | undefined;
  while (Date.now() - start < 15000) {
    last = await getContextKey<ArchitectureInteraction>('graph-it-live.architectureInteraction');
    if ((await readInteractionCount()) > before && last && predicate(last)) return last;
    await sleep(250);
  }
  assert.fail(`${description}: last interaction ${JSON.stringify(last)}`);
}

/** The whole last render report: header height, legend and zoom have no key of their own. */
interface RenderedReport {
  headerHeightPx?: number;
  viewHeightPx?: number;
  legendOverflowing?: boolean;
  legendScrolls?: boolean;
  headerRows?: string[];
  zoom?: number;
  legendNotes?: string[];
  unitsHeader?: string;
  rulesError?: string;
  configWarnings?: string[];
}
const readRendered = async () => (await getContextKey<RenderedReport>('graph-it-live.architectureRendered')) ?? {};

const readDetailCount = async () => (await getContextKey<number>('graph-it-live.architectureDetailCount')) ?? 0;

/** Sends the controls (none: only waits), then waits for what the expanded groups and evidence show to satisfy `predicate`. */
async function expectDetail(
  description: string,
  controls: Record<string, unknown> | undefined,
  predicate: (detail: ArchitectureDetail) => boolean,
): Promise<ArchitectureDetail> {
  const before = controls ? await readDetailCount() : -1;
  if (controls) await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', controls);
  const start = Date.now();
  let last: ArchitectureDetail | undefined;
  while (Date.now() - start < 30000) {
    last = await getContextKey<ArchitectureDetail>('graph-it-live.architectureDetail');
    if ((await readDetailCount()) > before && last && predicate(last)) return last;
    await sleep(250);
  }
  assert.fail(`${description}: last detail ${JSON.stringify(last)}`);
}

/**
 * Focuses `key` (it and its one neighbour stay drawn), enters it, opens the evidence of one of
 * its edges and its first file, then goes back to the overview.
 */
async function exploreGroup(key: string, groups: number, groupEdges: number): Promise<void> {
  const focused = await expectDetail(`focusing ${key}`, { focus: key }, detail => detail.focusedGroup === key);
  assert.strictEqual(focused.visibleGroups, 2, 'the focus keeps the group and the group it imports');
  assert.strictEqual(focused.expandedGroups, 0, 'a focus does not expand');

  const expanded = await expectDetail(`entering ${key}`, { expand: key }, detail => detail.expandedGroups === 1);
  assert.ok(expanded.expandedFileCount > 0, 'the entered group has files');
  assert.strictEqual(expanded.renderedFiles, Math.min(expanded.expandedFileCount, 200), 'rendered file nodes');
  assert.strictEqual(expanded.groupLevelEdges, groupEdges, 'the group edges stay on the entered group');
  const interaction = await getContextKey<ArchitectureInteraction>('graph-it-live.architectureInteraction');
  assert.strictEqual(interaction?.shownFileEdges, 0, 'file edges wait for a hovered or selected file');

  const { evidence } = await expectDetail(`the evidence of ${key}`, { evidenceOf: key }, detail => detail.evidence !== undefined);
  assert.ok(evidence && evidence.total > 0, 'the evidence lists file pairs');
  assert.strictEqual(evidence.total, evidence.edgeCount, 'the evidence total equals the edge label');

  await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { openEvidenceRow: 0 });
  const start = Date.now();
  const active = () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    return uri ? vscode.workspace.asRelativePath(uri, false) : undefined;
  };
  while (Date.now() - start < 15000 && active() !== evidence.firstSource) await sleep(250);
  assert.strictEqual(active(), evidence.firstSource, 'the clicked row opens its file');

  await vscode.commands.executeCommand('graph-it-live.graphView.focus');
  const collapsed = await expectDetail(`leaving ${key}`, { collapse: key }, detail => detail.expandedGroups === 0);
  assert.strictEqual(collapsed.renderedFiles, 0);
  const overview = await expectDetail('the overview', { focus: '' }, detail => detail.focusedGroup === undefined);
  assert.strictEqual(overview.visibleGroups, groups, 'the overview draws every group again');
}

/** Measured on the real canvas: no two group boxes intersect and every label fits its box. */
function assertReadableLayout(render: ArchitectureRender): void {
  assert.strictEqual(render.overlappingGroups, 0, 'overlapping group nodes');
  assert.strictEqual(render.overflowingLabels, 0, 'labels drawn outside their node');
  assert.strictEqual(render.positions?.split(';').length, render.groupCount, 'one position per group');
}

/** Opens the view and refreshes it: earlier suites edit fixtures, which leaves the cached summary stale. */
async function openFreshArchitecture(): Promise<ArchitectureRender> {
  // A cold extension host resolves the sidebar after suiteSetup's wait: until then the switch is a no-op ("View not initialized").
  const start = Date.now();
  do {
    await vscode.commands.executeCommand('graph-it-live.setViewModeArchitecture');
    if (await getContextKey('graph-it-live.viewMode') === 'architecture') break;
    await sleep(250);
  } while (Date.now() - start < 15000);
  await waitForViewMode('architecture');
  await sleep(500); // let the mount post architectureMounted first
  const before = (await readRender()).renderCount;
  await vscode.commands.executeCommand('graph-it-live.refreshGraph');
  return waitForRender('a fresh render', before, render => !render.stale && render.communityMode === 'path');
}

interface DependentsReport {
  seedLabel: string;
  rows: string[];
  highlightedGroups: number;
  view: 'graph' | 'matrix';
}

/** Sends controls, then waits for the dependents panel and highlight to satisfy `predicate`. */
async function expectDependents(
  description: string,
  controls: Record<string, unknown>,
  predicate: (report: DependentsReport, groupCount: number) => boolean,
): Promise<DependentsReport> {
  await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', controls);
  const start = Date.now();
  let last: DependentsReport | undefined;
  let count = 0;
  while (Date.now() - start < 30000) {
    last = await getContextKey<DependentsReport>('graph-it-live.architectureDependents');
    count = (await getContextKey<number>('graph-it-live.architectureDependentsGroupCount')) ?? 0;
    if (last && predicate(last, count)) return last;
    await sleep(250);
  }
  assert.fail(`${description}: last dependents ${JSON.stringify(last)}, ${count} highlighted`);
}

/** Workspace-relative path of the active editor's file. */
const activeFile = () => {
  const uri = vscode.window.activeTextEditor?.document.uri;
  return uri ? vscode.workspace.asRelativePath(uri, false) : undefined;
};

/** Waits for the file Dependency Graph to be rooted on `relativePath`, in view mode file. */
async function expectFileGraphOn(relativePath: string): Promise<void> {
  await waitForViewMode('file', { timeoutMs: 15000 });
  const start = Date.now();
  const root = async () => {
    const filePath = await getContextKey<string>('graph-it-live.fileGraphRoot');
    return filePath ? vscode.workspace.asRelativePath(vscode.Uri.file(filePath), false) : undefined;
  };
  while (Date.now() - start < 15000 && (await root()) !== relativePath) await sleep(250);
  assert.strictEqual(await root(), relativePath, 'the file graph is rooted on the revealed file');
  assert.strictEqual(activeFile(), relativePath, 'the revealed file is the active editor');
  assert.strictEqual(await getContextKey('graph-it-live.viewMode'), 'file');
}

suite('Architecture view mode', () => {
  const config = () => vscode.workspace.getConfiguration('graph-it-live');

  suiteSetup(async function () {
    this.timeout(30000);
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await sleep(800); // let resolveWebviewView and the React mount complete
  });

  teardown(async () => {
    await config().update('communityMode', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('graph-it-live.setViewModeFile');
    await waitForViewMode('file');
  });

  test('renders the units of graph-it architecture --level units in layers, then rebuilds for louvain', async function () {
    this.timeout(240000);
    const byFolder = await openFreshArchitecture();
    assert.strictEqual(byFolder.unit, undefined, 'path mode opens on the units');
    assert.strictEqual(byFolder.groupCount, EXPECTED.units.groups, 'rendered units');
    assert.strictEqual(byFolder.groupEdgeCount, EXPECTED.units.groupEdges, 'rendered unit edges');
    assert.deepStrictEqual(byFolder.unitLevel, {
      units: EXPECTED.units.groups,
      colors: EXPECTED.units.groups,
      redEdges: EXPECTED.units.redEdges,
      edgesNotDown: 0,
      // ELK ran in its blob worker under the webview CSP, and routed every drawn edge.
      routedEdges: EXPECTED.units.groupEdges,
      hiddenEdges: 0,
      minLabelPx: byFolder.unitLevel?.minLabelPx,
      roleBadges: EXPECTED.units.groups,
      roleTooltips: EXPECTED.units.groups,
      shownUnits: EXPECTED.units.groups,
      // One band per layer, every unit inside its own; the cycle as one block around its units.
      layerBands: EXPECTED.units.layers,
      unitsOutsideBand: 0,
      cycleBlocks: EXPECTED.units.cycles,
      cycleMembersOutside: 0,
      minLabelContrast: byFolder.unitLevel?.minLabelContrast,
      // Upward and cycle edges show their count without a hover.
      labelledRedEdges: EXPECTED.units.redEdges,
      // No config: every role is inferred, so every unit has a dashed border; no rule sits on an edge.
      inferredRoleBorders: EXPECTED.units.groups,
      ruledEdges: 0,
      // No .NET project in the fixtures: no ProjectReference, no dotted `ref` edge.
      declaredEdges: 0,
      undeclaredEdges: 0,
    }, 'one colour and role badge per unit, red cycle edges, every other edge drawn downwards, none hidden');
    assert.ok((byFolder.unitLevel?.minLabelContrast ?? 0) >= 4.5, `unit labels readable on their fill: ${byFolder.unitLevel?.minLabelContrast}:1`);
    assert.ok((byFolder.unitLevel?.minLabelPx ?? 0) >= 8, `labels readable after the fit: ${byFolder.unitLevel?.minLabelPx}px`);
    assert.strictEqual(byFolder.stale, false);
    assert.match(byFolder.revision ?? '', /^[0-9a-f]{64}$/);
    assertReadableLayout(byFolder);

    await config().update('communityMode', 'louvain', vscode.ConfigurationTarget.Global);
    const structural = await waitForRender('the louvain render', byFolder.renderCount, render => render.communityMode === 'louvain');
    assert.strictEqual(structural.buildCount, byFolder.buildCount + 1, 'one rebuild for the new communityMode');
    assert.notStrictEqual(structural.revision, byFolder.revision, 'louvain ids get a new revision');
    assert.strictEqual(structural.groupCount, EXPECTED.louvain.groups, 'rendered louvain groups');
    assert.strictEqual(structural.groupEdgeCount, EXPECTED.louvain.groupEdges, 'rendered louvain group edges');
    assertReadableLayout(structural);
    // 1 group edge among 25 groups: every other group is announced and packed below the linked ones.
    assert.strictEqual(structural.groupLevel?.isolatedGroups, EXPECTED.louvain.groups - 2, 'isolated louvain groups');
    assert.strictEqual(structural.groupLevel?.isolatedBelow, structural.groupLevel?.isolatedGroups, 'isolated groups drawn below the others');
    assert.ok((structural.groupLevel?.minLabelPx ?? 0) >= 8, `labels readable after the fit: ${structural.groupLevel?.minLabelPx}px`);

    await config().update('communityMode', undefined, vscode.ConfigurationTarget.Global);
    const back = await waitForRender('the path render again', structural.renderCount, render => render.communityMode === 'path');
    assert.strictEqual(back.positions, byFolder.positions, 'a communityMode round trip redraws the same picture');
  });

  test('marks the view stale on a file change without rebuilding, and Refresh rebuilds', async function () {
    this.timeout(240000);
    const built = await openFreshArchitecture();

    const file = getProjectFile('sample-project', 'src', 'utils.ts');
    const original = await vscode.workspace.fs.readFile(file);
    try {
      await vscode.workspace.fs.writeFile(file, Buffer.concat([Buffer.from(original), Buffer.from('\n// architecture view E2E\n')]));
      const stale = await waitForRender('the stale banner', built.renderCount, render => render.stale);
      assert.strictEqual(stale.buildCount, built.buildCount, 'a file change does not rebuild');
      assert.strictEqual(stale.revision, built.revision, 'the stale summary keeps its revision');
    } finally {
      // Let the restore's change event mark the view stale before Refresh.
      await settleFileEvents([file], () => vscode.workspace.fs.writeFile(file, original));
    }

    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    const refreshed = await waitForRender('the refreshed render', staleCount, render => !render.stale);
    assert.strictEqual(refreshed.buildCount, built.buildCount + 1, 'Refresh rebuilds once');
    assert.strictEqual(refreshed.groupCount, EXPECTED.units.groups);
    assert.strictEqual(refreshed.positions, built.positions, 'Refresh of an unchanged graph keeps every position');
  });

  // #387: the importer is unchanged, so the view reads it from the index; only the target's creation can add the edge.
  test('draws the edge of an unchanged importer once its missing import target is created', async function () {
    this.timeout(240000);
    const importer = getProjectFile('sample-project', 'src', 'e2eLateImporter.ts');
    const target = getProjectFile('workspaces-project', 'packages', 'ui', 'src', 'e2eLateTarget.ts');
    try {
      // Let the importer's create event index it, its import still unresolved.
      await settleFileEvents([importer], () => vscode.workspace.fs.writeFile(importer, Buffer.from(
        "import { late } from '../../workspaces-project/packages/ui/src/e2eLateTarget';\nexport const viaLate = late;\n",
      )));
      await openFreshArchitecture();
      const before = await expectMatrix('the units matrix', { view: 'matrix' }, matrix => matrix.unit === undefined);

      const staleCount = (await readRender()).renderCount;
      // Let the create event re-analyse the importer before Refresh.
      await settleFileEvents([target], () => vscode.workspace.fs.writeFile(target, Buffer.from('export const late = 1;\n')));
      await waitForRender('the stale banner', staleCount, render => render.stale);
      await vscode.commands.executeCommand('graph-it-live.refreshGraph');
      const after = await expectMatrix('the matrix with the new edge', { view: 'matrix' },
        matrix => matrix.unit === undefined && matrix.revision !== before.revision);
      assert.strictEqual(after.fileEdges, before.fileEdges + 1, 'the importer → created target edge');
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { view: 'graph' });
      // Let the delete events reach the index before the next test refreshes.
      await settleFileEvents([importer, target], () => Promise.all([importer, target]
        .map(file => vscode.workspace.fs.delete(file).then(undefined, () => undefined))));
    }
  });

  const refreshMatrix = async (label: string, revision: string, config: vscode.Uri, content: Uint8Array) => {
    const staleCount = (await readRender()).renderCount;
    // Let the config event re-index the importer before Refresh.
    await settleFileEvents([config], () => vscode.workspace.fs.writeFile(config, content));
    await waitForRender('the stale banner', staleCount, render => render.stale);
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    return expectMatrix(label, { view: 'matrix' }, matrix => matrix.unit === undefined && matrix.revision !== revision);
  };

  // #419: a tsconfig `paths` change moves no importer's mtime; only the config's own event can re-resolve them.
  test('draws then drops the edge of an unchanged importer when a tsconfig alias is added then removed', async function () {
    this.timeout(240000);
    const importer = getProjectFile('sample-project', 'src', 'e2eAliasImporter.ts');
    const tsConfig = getProjectFile('sample-project', 'tsconfig.json');
    const original = await vscode.workspace.fs.readFile(tsConfig);
    const withAlias = Buffer.from(Buffer.from(original).toString('utf8').replace('"paths": {', '"paths": {\n      "@e2e419/*": ["../workspaces-project/packages/ui/src/*"],'));
    try {
      // Let the importer's create event index it, its import still unresolved.
      await settleFileEvents([importer], () => vscode.workspace.fs.writeFile(importer, Buffer.from("export * from '@e2e419/index';\n")));
      await openFreshArchitecture();
      const before = await expectMatrix('the units matrix', { view: 'matrix' }, matrix => matrix.unit === undefined);

      const added = await refreshMatrix('the matrix with the alias edge', before.revision, tsConfig, withAlias);
      assert.strictEqual(added.fileEdges, before.fileEdges + 1, 'the importer → aliased target edge');

      const removed = await refreshMatrix('the matrix without the alias edge', added.revision, tsConfig, original);
      assert.strictEqual(removed.fileEdges, before.fileEdges, 'removing the alias removes the edge');
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { view: 'graph' });
      // Let the config and delete events reach the index before the next test refreshes.
      await settleFileEvents([tsConfig, importer], async () => {
        await vscode.workspace.fs.writeFile(tsConfig, original);
        await vscode.workspace.fs.delete(importer).then(undefined, () => undefined);
      });
    }
  });

  // #431: the alias lives in an `extends` target named outside tsconfig*.json; only that file's own event can re-resolve the importer.
  test('draws then drops the edge of an unchanged importer when an extends target named otherwise gains then loses an alias', async function () {
    this.timeout(240000);
    const importer = getProjectFile('sample-project', 'src', 'e2eExtendsImporter.ts');
    const base = getProjectFile('sample-project', 'e2eExtendsBase.json');
    const tsConfig = getProjectFile('sample-project', 'tsconfig.json');
    const original = await vscode.workspace.fs.readFile(tsConfig);
    const config = JSON.parse(Buffer.from(original).toString('utf8'));
    const { paths, ...compilerOptions } = config.compilerOptions;
    const baseWith = (extra: Record<string, string[]>) => Buffer.from(JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { ...paths, ...extra } } }));
    try {
      // Let the create and tsconfig events index the importer and record the extends target.
      await settleFileEvents([importer, base, tsConfig], async () => {
        await vscode.workspace.fs.writeFile(importer, Buffer.from("export * from '@e2e431/index';\n"));
        await vscode.workspace.fs.writeFile(base, baseWith({}));
        // The aliases move to the extends target; nothing the importer resolves changes.
        await vscode.workspace.fs.writeFile(tsConfig, Buffer.from(JSON.stringify({ ...config, extends: './e2eExtendsBase.json', compilerOptions })));
      });
      await openFreshArchitecture();
      const before = await expectMatrix('the units matrix', { view: 'matrix' }, matrix => matrix.unit === undefined);

      const added = await refreshMatrix('the matrix with the alias edge', before.revision, base, baseWith({ '@e2e431/*': ['../workspaces-project/packages/ui/src/*'] }));
      assert.strictEqual(added.fileEdges, before.fileEdges + 1, 'the importer → aliased target edge');

      const removed = await refreshMatrix('the matrix without the alias edge', added.revision, base, baseWith({}));
      assert.strictEqual(removed.fileEdges, before.fileEdges, 'removing the alias removes the edge');
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { view: 'graph' });
      // Let the config and delete events reach the index before the next test refreshes.
      await settleFileEvents([tsConfig, importer, base], async () => {
        await vscode.workspace.fs.writeFile(tsConfig, original);
        await vscode.workspace.fs.delete(importer).then(undefined, () => undefined);
        await vscode.workspace.fs.delete(base).then(undefined, () => undefined);
      });
    }
  });

  test('re-fits the graph when the view is resized, without re-rendering or rebuilding', async function () {
    this.timeout(240000);
    const built = await openFreshArchitecture();
    const readResize = async () => ({
      count: (await getContextKey<number>('graph-it-live.architectureResizeCount')) ?? 0,
      size: JSON.stringify(await getContextKey('graph-it-live.architectureViewSize')),
    });
    // Mount and header re-fits arrive asynchronously: wait until the count stops moving.
    let before = await readResize();
    for (let settled = 0; settled < 4; ) {
      await sleep(250);
      const next = await readResize();
      settled = next.count === before.count ? settled + 1 : 0;
      before = next;
    }

    // The view lives in the panel: maximizing it changes the container size. Toggling is
    // symmetric, so the finally block restores the layout whatever it was.
    await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
    try {
      const start = Date.now();
      let after = await readResize();
      while (Date.now() - start < 15000 && !(after.count > before.count && after.size !== before.size)) {
        await sleep(250);
        after = await readResize();
      }
      assert.ok(after.count > before.count, `no re-fit after the resize: ${JSON.stringify({ before, after })}`);
      assert.notStrictEqual(after.size, before.size, 'the canvas follows the view size');
      const render = await readRender();
      assert.strictEqual(render.renderCount, built.renderCount, 'a resize does not re-run the layout');
      assert.strictEqual(render.buildCount, built.buildCount, 'a resize does not rebuild');
    } finally {
      await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
    }
  });

  test('enters a unit: its folder groups only, in the unit colour, and goes back to the units', async function () {
    this.timeout(240000);
    const units = await openFreshArchitecture();
    const web = await enterUnit('workspaces-project/apps/web');
    assert.strictEqual(web.groupCount, 2, 'the groups of @ws/web only');
    assert.strictEqual(web.groupEdgeCount, 1, 'the group edges inside @ws/web');
    assert.strictEqual(web.unitLevel, undefined);
    assertReadableLayout(web);
    const back = await enterUnit('');
    assert.strictEqual(back.groupCount, EXPECTED.units.groups);
    assert.strictEqual(back.positions, units.positions, 'the units come back where they were');
  });

  test('lists the file pairs behind a clicked unit edge, opens one, and entering a unit closes them', async function () {
    this.timeout(240000);
    await openFreshArchitecture();
    const { of, title, pairs } = EXPECTED.unitEvidence;
    const { evidence } = await expectDetail('the evidence of a unit edge', { evidenceOf: of }, detail => detail.evidence?.shown === pairs.length);
    assert.ok(evidence);
    assert.strictEqual(evidence.title, title);
    assert.deepStrictEqual(evidence.pairs, pairs, 'the Evidence region lists the unit edge\'s file pairs');
    assert.strictEqual(evidence.total, evidence.edgeCount, 'the evidence total equals the edge label');

    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { openEvidenceRow: 0 });
    const active = () => {
      const uri = vscode.window.activeTextEditor?.document.uri;
      return uri ? vscode.workspace.asRelativePath(uri, false) : undefined;
    };
    const start = Date.now();
    while (Date.now() - start < 15000 && active() !== evidence.firstSource) await sleep(250);
    assert.strictEqual(active(), evidence.firstSource, 'the clicked row opens its file');

    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    await enterUnit(of);
    await expectDetail('the evidence closed by entering the unit', undefined, detail => detail.evidence === undefined);
    await enterUnit('');
  });

  test('walks down a unit folder by folder: its sub-folders and their edges, evidence there, and back up', async function () {
    this.timeout(240000);
    // No fixture unit holds a folder with sub-folders since (root) split into top-level folders (#776): write one.
    const root = vscode.workspace.workspaceFolders![0].uri;
    const files = Object.keys(WALK_FILES).map(relative => vscode.Uri.joinPath(root, relative));
    const unitFolder = vscode.Uri.joinPath(root, 'zz-walk');
    try {
      await settleFileEvents(files, async () => {
        for (const [relative, content] of Object.entries(WALK_FILES)) await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, relative), Buffer.from(content));
      });
      await openFreshArchitecture();
      const unit = await enterUnit('zz-walk');
      assert.strictEqual(unit.groupCount, EXPECTED.walk.groups);
      assert.strictEqual(unit.groupEdgeCount, EXPECTED.walk.groupEdges);
      // zz-walk/inner holds 2 sub-folders, 1 folder edge between them (graph-it architecture --folder zz-walk/inner).
      const inner = await enterFolder('zz-walk/inner', 'zz-walk/inner');
      assert.strictEqual(inner.unit, 'zz-walk');
      assert.strictEqual(inner.groupCount, EXPECTED.walk.inner.groups, 'the sub-folders of zz-walk/inner');
      assert.strictEqual(inner.groupEdgeCount, EXPECTED.walk.inner.groupEdges, 'the edge between them');
      assert.notStrictEqual(inner.revision, undefined);
      assertReadableLayout(inner);
      const { evidence } = await expectDetail('the evidence one level down', { evidenceOf: EXPECTED.walk.evidenceOf }, detail => detail.evidence !== undefined);
      assert.ok(evidence && evidence.total > 0 && evidence.total === evidence.edgeCount, 'the evidence lists the edge\'s file pairs');
      const up = await enterFolder('', undefined);
      assert.strictEqual(up.groupCount, EXPECTED.walk.groups, 'back to the unit\'s top folders');
      assert.strictEqual(up.positions, unit.positions, 'the top folders come back where they were');
      await enterUnit('');
    } finally {
      // Let the delete mark the view stale before Refresh.
      await settleFileEvents([unitFolder], () => vscode.workspace.fs.delete(unitFolder, { recursive: true }));
    }
    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { unit: '' });
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitForRender('the fixtures again', staleCount, render => !render.stale && render.groupCount === EXPECTED.units.groups);
  });

  test('labels only highlighted edges, highlights a found group neighbourhood, filters weak edges, and clears', async function () {
    this.timeout(240000);
    await openFreshArchitecture();
    await enterUnit('bench-permanent');
    const { groups, groupEdges } = EXPECTED.bench;
    // The bench-permanent ↔ components cycle edges always show their count; any other edge only once highlighted.
    const red = 2;
    const nothing = { highlightedGroups: 0, fadedGroups: 0, labelledEdges: red };
    const noFileEdge = { shownFileEdges: 0 };
    try {
      // Count labels are hidden until an edge is highlighted.
      await expectInteraction('the default picture', undefined, { ...nothing, shownGroupEdges: groupEdges, ...noFileEdge });
      // layers imports one file of the bench-permanent group: both stay, the other group fades.
      await expectInteraction('the layers neighbourhood', { find: 'LAYERS' }, {
        highlightedGroups: 2, fadedGroups: groups - 2, labelledEdges: 1 + red, shownGroupEdges: groupEdges, ...noFileEdge,
      });
      // 1 of the 3 group edges carries a single import: the layers edge.
      await expectInteraction('the min-imports filter', { minImports: 2 }, {
        highlightedGroups: 1, fadedGroups: groups - 1, labelledEdges: red, shownGroupEdges: groupEdges - 1, ...noFileEdge,
      });
      await expectInteraction('the cleared find', { find: '' }, { ...nothing, shownGroupEdges: groupEdges - 1, ...noFileEdge });
      await expectInteraction('the reset filter', { minImports: 1 }, { ...nothing, shownGroupEdges: groupEdges, ...noFileEdge });
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { find: '', minImports: 1 });
      await enterUnit('');
    }
  });

  test('focuses and enters a group, lists the evidence of its edge, opens a file and goes back, in path and louvain modes', async function () {
    this.timeout(300000);
    await openFreshArchitecture();
    const byFolder = await enterUnit('bench-permanent');
    // layers (4 files) imports one file of the bench-permanent group.
    await exploreGroup('bench-permanent/layers', EXPECTED.bench.groups, EXPECTED.bench.groupEdges);

    // A stale mark keeps the entered unit and the expanded group.
    await expectDetail('expanding layers again', { expand: 'bench-permanent/layers' }, detail => detail.expandedGroups === 1);
    const file = getProjectFile('sample-project', 'src', 'utils.ts');
    const original = await vscode.workspace.fs.readFile(file);
    try {
      await vscode.workspace.fs.writeFile(file, Buffer.concat([Buffer.from(original), Buffer.from('\n// architecture detail E2E\n')]));
      await waitForRender('the stale banner', byFolder.renderCount, render => render.stale);
      const kept = await expectDetail('the stale detail', undefined, detail => detail.expandedGroups === 1);
      assert.strictEqual((await readRender()).unit, 'bench-permanent', 'a stale mark keeps the entered unit');
      assert.strictEqual(kept.renderedFiles, Math.min(kept.expandedFileCount, 200), 'a stale mark keeps the rendered files');
    } finally {
      await vscode.workspace.fs.writeFile(file, original);
    }
    await expectDetail('collapsing layers', { collapse: 'bench-permanent/layers' }, detail => detail.expandedGroups === 0);
    await expectDetail('the overview', { focus: '' }, detail => detail.focusedGroup === undefined);

    await config().update('communityMode', 'louvain', vscode.ConfigurationTarget.Global);
    await waitForRender('the louvain render', byFolder.renderCount, render => render.communityMode === 'louvain');
    // src/layers (4 files) imports one file of src/components.
    await exploreGroup('src/layers', EXPECTED.louvain.groups, EXPECTED.louvain.groupEdges);
  });

  test('shows the matrix of graph-it architecture --matrix, opens a cell\'s evidence, enters a unit from its header and goes back, in path and louvain modes', async function () {
    this.timeout(300000);
    await openFreshArchitecture();
    try {
      const units = await expectMatrix('the units matrix', { view: 'matrix' }, matrix => matrix.unit === undefined && matrix.rows === EXPECTED.matrix.units.rows);
      assert.deepStrictEqual(totalsOf(units), EXPECTED.matrix.units, 'the same cells and totals as the CLI');
      assert.ok(units.renderedCells > 0 && units.renderedCells <= units.cells + 1, `virtualised cells in the DOM: ${units.renderedCells}`);
      assert.match(units.digest, /workspaces-project\/apps\/web>workspaces-project\/packages\/ui=2/);

      const { of, title, pairs } = EXPECTED.unitEvidence;
      const { evidence } = await expectDetail('the evidence of a matrix cell',
        { matrixCell: { row: of, column: 'workspaces-project/packages/ui' } }, detail => detail.evidence?.shown === pairs.length);
      assert.ok(evidence);
      assert.strictEqual(evidence.title, title);
      assert.deepStrictEqual(evidence.pairs, pairs, 'the cell lists the unit edge\'s file pairs');
      assert.strictEqual(evidence.total, evidence.edgeCount, 'the evidence total equals the cell');

      const root = await expectMatrix('the bench-permanent matrix', { matrixHeader: 'bench-permanent' }, matrix => matrix.unit === 'bench-permanent');
      assert.deepStrictEqual(totalsOf(root), EXPECTED.matrix.bench, 'an entered unit\'s groups, as graph-it architecture --folder bench-permanent --matrix');
      const back = await expectMatrix('the units matrix again', { unit: '' }, matrix => matrix.unit === undefined);
      assert.strictEqual(back.digest, units.digest, 'back to the units');

      await config().update('communityMode', 'louvain', vscode.ConfigurationTarget.Global);
      const louvain = await expectMatrix('the louvain matrix', {}, matrix => matrix.rows === EXPECTED.matrix.louvain.rows);
      assert.deepStrictEqual(totalsOf(louvain), EXPECTED.matrix.louvain);
      const cell = louvain.digest.split(';').map(entry => entry.split(/>|=/)).find(([row, column]) => row !== column);
      assert.ok(cell, 'one cell between two groups');
      const louvainEvidence = await expectDetail('the evidence of a louvain cell',
        { matrixCell: { row: cell[0], column: cell[1] } }, detail => detail.evidence?.total !== undefined);
      assert.strictEqual(louvainEvidence.evidence?.total, Number(cell[2]), 'the evidence total equals the cell');
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { view: 'graph' });
    }
  });

  test('checks graphit.architecture.json: stale on edit, red edges and cells, Rules panel counts of the CLI, a rule\'s pairs', async function () {
    this.timeout(240000);
    const plain = await openFreshArchitecture();
    assert.strictEqual(plain.violationEdges, 0, 'no config, no violation');
    assert.deepStrictEqual(plain.rulesPanel, [], 'no config, no Rules panel');

    const root = vscode.workspace.workspaceFolders![0].uri;
    const configFile = vscode.Uri.joinPath(root, 'graphit.architecture.json');
    try {
      await vscode.workspace.fs.writeFile(configFile, Buffer.from(JSON.stringify(RULES_CONFIG, null, 2)));
      const stale = await waitForRender('the stale banner after writing the config', plain.renderCount, render => render.stale);
      assert.strictEqual(stale.buildCount, plain.buildCount, 'a config edit marks the view stale without rebuilding');

      await vscode.commands.executeCommand('graph-it-live.refreshGraph');
      const ruled = await waitForRender('the render with rules', stale.renderCount, render => !render.stale && render.rulesPanel.length > 0);
      assert.deepStrictEqual(ruled.rulesPanel, EXPECTED.rules.panel, 'Rules panel counts equal graph-it check-architecture');
      assert.strictEqual(ruled.violationEdges, EXPECTED.rules.violationEdges, 'violating unit edges drawn red');
      // The declared elements are the units (#776); the files no element selects form (unmatched), with its warning.
      assert.strictEqual(ruled.groupCount, EXPECTED.rules.units, 'web, ui and (unmatched)');
      assert.deepStrictEqual((await readRendered()).configWarnings, [EXPECTED.rules.unmatchedWarning], 'the (unmatched) warning in the Rules panel');

      const { evidence } = await expectDetail('the pairs of web-not-ui', { rule: 'web-not-ui' }, detail => detail.evidence?.title === EXPECTED.rules.title);
      assert.deepStrictEqual(evidence?.pairs, EXPECTED.unitEvidence.pairs, 'clicking a rule lists its violating pairs');

      const matrix = await expectMatrix('the units matrix with rules', { view: 'matrix' }, painted => painted.unit === undefined);
      assert.strictEqual(matrix.violationCells, EXPECTED.rules.violationEdges, 'violating matrix cells framed red');
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { view: 'graph' });

      await vscode.workspace.fs.writeFile(configFile, Buffer.from('{ "elements": {}, "rules": [{ "name": "r", "noCycles": "ghost" }] }'));
      await waitForRender('the stale banner after breaking the config', ruled.renderCount, render => render.stale);
    } finally {
      // Let the delete mark the view stale before Refresh.
      await settleFileEvents([configFile], () => vscode.workspace.fs.delete(configFile));
    }
    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    const restored = await waitForRender('the render without rules', staleCount, render => !render.stale && render.rulesPanel.length === 0);
    assert.strictEqual(restored.violationEdges, 0, 'deleting the config removes the red edges');
  });

  test('shows the unit roles of graph-it architecture --level units: legend counts, badges, evidence tooltips, role filter, declared role', async function () {
    this.timeout(240000);
    const built = await openFreshArchitecture();
    assert.deepStrictEqual(built.roles, EXPECTED.roles.legend, 'legend counts equal the CLI roleCounts');
    assert.strictEqual(built.unitLevel?.roleBadges, EXPECTED.units.groups, 'every unit drawn with its role badge');
    assert.strictEqual(built.unitLevel?.roleTooltips, EXPECTED.units.groups, 'every unit tooltip lists its role and evidence');

    // A real click on the legend's button: only the libraries stay drawn; a second click shows every unit.
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { role: 'library' });
    const filtered = await waitForRender('the library filter', built.renderCount, render => render.roles.includes(`library=${EXPECTED.roles.libraries}*`));
    assert.strictEqual(filtered.unitLevel?.shownUnits, EXPECTED.roles.libraries, 'the filter keeps the libraries only');
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { role: 'library' });
    const all = await waitForRender('every unit again', filtered.renderCount, render => !render.roles.some(role => role.endsWith('*')));
    assert.strictEqual(all.unitLevel?.shownUnits, EXPECTED.units.groups, 'a second click shows every unit');

    const root = vscode.workspace.workspaceFolders![0].uri;
    const configFile = vscode.Uri.joinPath(root, 'graphit.architecture.json');
    try {
      await vscode.workspace.fs.writeFile(configFile, Buffer.from(JSON.stringify(ROLES_CONFIG, null, 2)));
      const stale = await waitForRender('the stale banner after declaring a role', all.renderCount, render => render.stale);
      await vscode.commands.executeCommand('graph-it-live.refreshGraph');
      const declared = await waitForRender('the render with the declared role', stale.renderCount,
        render => !render.stale && render.roles.includes('frontend=1'));
      assert.deepStrictEqual(declared.roles, EXPECTED.roles.declared, 'a declared role overrides the inferred one, as the CLI reports');
      assert.notStrictEqual(declared.revision, built.revision, 'roles are part of the revision');
    } finally {
      // Let the delete mark the view stale before Refresh.
      await settleFileEvents([configFile], () => vscode.workspace.fs.delete(configFile));
    }
    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitForRender('the inferred roles again', staleCount, render => !render.stale && render.roles.join() === EXPECTED.roles.legend.join());
  });

  /** Writes a config, refreshes, and waits for the render `predicate` accepts; the caller deletes the config. */
  async function renderWithConfig(description: string, configFile: vscode.Uri, content: string, predicate: (render: ArchitectureRender) => boolean) {
    const before = (await openFreshArchitecture()).renderCount;
    await settleFileEvents([configFile], () => vscode.workspace.fs.writeFile(configFile, Buffer.from(content)));
    const stale = await waitForRender(`the stale banner before ${description}`, before, render => render.stale);
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    return waitForRender(description, stale.renderCount, render => !render.stale && predicate(render));
  }

  /** Deletes the config, then waits for the detected projects again. */
  async function restoreWithoutConfig(configFile: vscode.Uri) {
    await settleFileEvents([configFile], () => vscode.workspace.fs.delete(configFile).then(undefined, () => undefined));
    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitForRender('the detected projects again', staleCount, render => !render.stale && render.groupCount === EXPECTED.units.groups && render.rulesPanel.length === 0);
  }

  test('draws the declared elements as the units: dashed inferred role, rules on the edges they check, legend and header (#776)', async function () {
    this.timeout(240000);
    const configFile = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'graphit.architecture.json');
    try {
      const render = await renderWithConfig('the declared elements', configFile, JSON.stringify(ELEMENTS_CONFIG, null, 2),
        current => current.groupCount === EXPECTED.elements.units);
      const { elements } = EXPECTED;
      assert.strictEqual(render.unitLevel?.units, elements.units, '3 declared elements, 3 units');
      assert.strictEqual(render.groupEdgeCount, elements.groupEdges);
      // roleBadges counts labels starting with exactly `[role]` and a line break: a `[role?]` badge fails it.
      assert.strictEqual(render.unitLevel?.roleBadges, elements.units, 'every unit badged with its role, none with ?');
      assert.strictEqual(render.unitLevel?.roleTooltips, elements.units, 'declared by, or inferred from its evidence, in every tooltip');
      assert.strictEqual(render.unitLevel?.inferredRoleBorders, elements.inferred, 'only rest\'s inferred role is drawn dashed');
      assert.strictEqual(render.unitLevel?.ruledEdges, elements.ruledEdges, 'rules drawn on the edges they check');
      assert.strictEqual(render.violationEdges, elements.violationEdges, 'web → ui drawn violating');
      assert.deepStrictEqual(render.roles, elements.roles);
      assert.deepStrictEqual(render.rulesPanel, elements.rules);
      const rendered = await readRendered();
      assert.strictEqual(rendered.unitsHeader, elements.header, 'the header names the declared elements');
      assert.ok(rendered.legendNotes?.includes('Dashed border: role inferred (hover for the evidence)'), `legend: ${rendered.legendNotes?.join(' | ')}`);
      assert.deepStrictEqual(rendered.configWarnings, [], 'no config warning');
    } finally {
      await restoreWithoutConfig(configFile);
    }
  });

  test('a refused config: the Rules panel says why and the header says detected projects (#776)', async function () {
    this.timeout(240000);
    const configFile = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'graphit.architecture.json');
    try {
      await renderWithConfig('the refused config', configFile, '{ "roles": { "x": "nope" } }', current => current.groupCount === EXPECTED.units.groups);
      const rendered = await readRendered();
      assert.match(rendered.rulesError ?? '', /^Architecture rules not checked: graphit\.architecture\.json: \$\.roles\.x: /);
      assert.strictEqual(rendered.unitsHeader, `${EXPECTED.units.groups} detected projects (graphit.architecture.json refused)`);
    } finally {
      await restoreWithoutConfig(configFile);
    }
  });

  test('a roles key naming (root): its warning in the Rules panel, the detected projects drawn (#776)', async function () {
    this.timeout(240000);
    const configFile = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'graphit.architecture.json');
    try {
      await renderWithConfig('the (root) warning', configFile, '{ "roles": { "(root)": "tooling" } }', current => current.rulesPanel.length === 0 && current.groupCount === EXPECTED.units.groups);
      const rendered = await readRendered();
      // node dist/graph-it.js architecture --level units --format json -w tests/fixtures: no file sits at the fixtures' root.
      assert.deepStrictEqual(rendered.configWarnings?.map(warning => warning.split(';')[0]), ['$.roles["(root)"]: "(root)" matches no unit']);
      assert.match(rendered.configWarnings?.[0] ?? '', /now in the units bench-permanent, symbols, .* and 5 more$/);
      assert.strictEqual(rendered.unitsHeader, `${EXPECTED.units.groups} detected projects`);
      assert.strictEqual(rendered.rulesError, undefined);
    } finally {
      await restoreWithoutConfig(configFile);
    }
  });

  test('exports the drawn level with its role filter as the analyzer\'s SVG and PNG, and copies it as SVG (#448)', async function () {
    this.timeout(240000);
    const built = await openFreshArchitecture();
    const root = vscode.workspace.workspaceFolders![0].uri;
    const svgFile = vscode.Uri.joinPath(root, 'architecture-e2e.svg');
    const pngFile = vscode.Uri.joinPath(root, 'architecture-e2e.png');
    const matrixFile = vscode.Uri.joinPath(root, 'architecture-e2e-matrix.svg');
    /** The bytes the extension writes once the export settles. */
    const written = async (file: vscode.Uri): Promise<Uint8Array> => {
      const start = Date.now();
      while (Date.now() - start < 30000) {
        try {
          return await vscode.workspace.fs.readFile(file);
        } catch {
          await sleep(250);
        }
      }
      assert.fail(`${file.path} was not written`);
    };
    const exportTo = (exportDiagram: Record<string, string>) => vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { exportDiagram });
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { role: 'library' });
    const filtered = await waitForRender('the library filter', built.renderCount, render => render.roles.includes(`library=${EXPECTED.roles.libraries}*`));
    const clipboard = await vscode.env.clipboard.readText();
    try {
      await exportTo({ target: 'file', output: 'architecture-e2e.svg' });
      const svg = Buffer.from(await written(svgFile)).toString('utf8');
      assert.match(svg, /^<svg /, 'an SVG of the analyzer renderer, not a canvas screenshot');
      assert.strictEqual(svg.match(/<rect class="node[ "]/g)?.length, EXPECTED.roles.libraries, 'the drawn units: the libraries only');
      assert.ok(svg.includes('role library'), 'the caption names the role filter');

      await exportTo({ target: 'file', output: 'architecture-e2e.png' });
      const png = await written(pngFile);
      assert.deepStrictEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'a PNG file');
      const width = Number(/width="([\d.]+)"/.exec(svg)?.[1]);
      assert.strictEqual(Buffer.from(png).readUInt32BE(16), Math.ceil(width * 2), 'rasterised at 2x');

      await vscode.env.clipboard.writeText('');
      await exportTo({ target: 'clipboard' });
      const start = Date.now();
      while (Date.now() - start < 30000 && (await vscode.env.clipboard.readText()) === '') await sleep(250);
      assert.strictEqual(await vscode.env.clipboard.readText(), svg, 'Copy as SVG copies the same SVG');

      await expectMatrix('the libraries matrix', { view: 'matrix' }, matrix => matrix.unit === undefined);
      await exportTo({ target: 'file', output: 'architecture-e2e-matrix.svg' });
      const matrixSvg = Buffer.from(await written(matrixFile)).toString('utf8');
      assert.ok(matrixSvg.includes('row imports column: N file pairs'), 'the matrix says what a cell counts');
      assert.match(matrixSvg, /\.diagonal\{fill:var\(--line\)/, 'the diagonal is greyed');
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { view: 'graph' });
      await vscode.env.clipboard.writeText(clipboard);
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { role: 'library' });
      await waitForRender('every unit again', filtered.renderCount, render => !render.roles.some(role => role.endsWith('*')));
      const files = [svgFile, pngFile, matrixFile];
      const existing = (await Promise.all(files.map(file => Promise.resolve(vscode.workspace.fs.stat(file)).then(() => file, () => undefined))))
        .filter((file): file is vscode.Uri => file !== undefined);
      if (existing.length > 0) await settleFileEvents(existing, () => Promise.all(existing.map(file => vscode.workspace.fs.delete(file))));
    }
  });

  test('keeps the focused group, the find and the viewport across a stale mark and the min-imports filter', async function () {
    this.timeout(240000);
    await openFreshArchitecture();
    await enterUnit('bench-permanent');
    const file = getProjectFile('sample-project', 'src', 'utils.ts');
    const original = await vscode.workspace.fs.readFile(file);
    try {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { find: 'LAYERS' });
      const focused = await expectDetail('focusing layers', { focus: 'bench-permanent/layers' }, detail => detail.focusedGroup === 'bench-permanent/layers');
      const highlight = await getContextKey<ArchitectureInteraction>('graph-it-live.architectureInteraction');
      const before = (await readRender()).renderCount;
      await vscode.workspace.fs.writeFile(file, Buffer.concat([Buffer.from(original), Buffer.from('\n// architecture context E2E\n')]));
      const stale = await waitForRender('the stale banner', before, render => render.stale);
      assert.strictEqual(stale.unit, 'bench-permanent', 'a stale mark keeps the entered unit');
      const kept = await expectDetail('the stale detail', undefined, detail => detail.focusedGroup === 'bench-permanent/layers');
      assert.strictEqual(kept.viewport, focused.viewport, 'a stale mark does not move the viewport');
      assert.deepStrictEqual(await getContextKey('graph-it-live.architectureInteraction'), highlight, 'a stale mark keeps the found highlight');
      assert.strictEqual(stale.groupLevel?.totalGroups, EXPECTED.bench.groups, 'hidden and isolated groups stay counted');

      const filtered = await expectDetail('the min-imports filter', { minImports: 2 }, detail => detail.focusedGroup === 'bench-permanent/layers');
      assert.strictEqual(filtered.viewport, focused.viewport, 'the min-imports filter does not move the viewport');
    } finally {
      await vscode.workspace.fs.writeFile(file, original);
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { find: '', minImports: 1, focus: '' });
      await enterUnit('');
    }
  });

  test('draws the 50 largest groups of a folder, finds a hidden one, and Show more groups draws up to 150', async function () {
    this.timeout(300000);
    // A top-level folder (a unit of its own, #776) of 60 sub-folders: d0..d49 hold 2 files, d50..d59 one; d0 → d1 → … → d45 import each other.
    const root = vscode.workspace.workspaceFolders![0].uri;
    const unit = vscode.Uri.joinPath(root, 'zz-many-groups');
    try {
      for (let index = 0; index < 60; index++) {
        const next = index < 45 ? `import { b } from '../d${index + 1}/b';\nexport const a = b;\n` : 'export const a = 1;\n';
        await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(unit, `d${index}`, 'a.ts'), Buffer.from(next));
        if (index < 50) await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(unit, `d${index}`, 'b.ts'), Buffer.from('export const b = 1;\n'));
      }
      await openFreshArchitecture();
      const capped = await enterUnit('zz-many-groups');
      assert.strictEqual(capped.groupCount, 50, 'the 50 largest groups are drawn');
      assert.deepStrictEqual(capped.groupLevel, {
        shownGroups: 50, totalGroups: 60, hiddenGroups: 10, hiddenGroupEdges: 0,
        // d46..d49 import nothing and nobody imports them.
        isolatedGroups: 4, isolatedBelow: 4, minLabelPx: capped.groupLevel?.minLabelPx,
      });
      assert.ok((capped.groupLevel?.minLabelPx ?? 0) >= 8, `labels readable after the fit: ${capped.groupLevel?.minLabelPx}px`);
      assertReadableLayout(capped);
      // Fit shows the whole level: never closer than the readable first fit, below it when that one was clamped.
      const firstFit = (await readRendered()).zoom;
      const wholeFit = await waitForInteraction('Fit on the capped level', { zoom: 'fit' }, interaction => interaction.zoom !== undefined);
      assert.ok((wholeFit.zoom ?? Infinity) <= (firstFit ?? 0) * 1.01, `Fit zoom ${wholeFit.zoom} vs first fit ${firstFit}`);

      const hidden = await expectDetail('finding a hidden group', { find: 'd55' }, detail => (detail.findStatus ?? '').includes('hidden'));
      assert.match(hidden.findStatus ?? '', /"d55" is also in 1 hidden group \(d55\)\. Show more groups/);

      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { showMoreGroups: true });
      const more = await waitForRender('Show more groups', capped.renderCount, render => render.groupCount === 60);
      assert.strictEqual(more.unit, 'zz-many-groups', 'Show more groups keeps the entered unit');
      assert.strictEqual(more.revision, capped.revision, 'Show more groups keeps the revision');
      assert.deepStrictEqual({ ...more.groupLevel, minLabelPx: 0 }, {
        shownGroups: 60, totalGroups: 60, hiddenGroups: 0, hiddenGroupEdges: 0, isolatedGroups: 14, isolatedBelow: 14, minLabelPx: 0,
      });
      assertReadableLayout(more);
      const drawn = await expectDetail('the find once drawn', undefined, detail => detail.findStatus === '');
      assert.strictEqual(drawn.findStatus, '', 'the found group is drawn: nothing left to report');
    } finally {
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { find: '' });
      // Let the delete mark the view stale before Refresh.
      await settleFileEvents([unit], () => vscode.workspace.fs.delete(unit, { recursive: true }));
    }
    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { unit: '' });
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitForRender('the fixtures again', staleCount, render => !render.stale && render.groupCount === EXPECTED.units.groups);
  });

  test('rings found and selected units, fits back, moves with the keyboard, and shows the cycle block', async function () {
    this.timeout(180000);
    const units = await openFreshArchitecture();
    const rendered = await readRendered();
    assert.strictEqual(rendered.legendOverflowing, false, 'the legend overlay stays inside the canvas');

    // Find: each match ringed in the accent colour, never in its unit colour.
    const found = await waitForInteraction('finding @ws/core', { find: '@ws/core' }, interaction => (interaction.foundGroups ?? 0) >= 1);
    assert.strictEqual(found.ringedGroups, found.foundGroups, 'every found unit has a 3px+ ring of another colour');
    await waitForInteraction('clearing the find', { find: '' }, interaction => interaction.foundGroups === 0);

    // A click in the legend selects the unit, ringed the same way.
    const selected = await waitForInteraction('selecting @ws/web', { legendUnit: 'workspaces-project/apps/web' }, interaction => interaction.selectedGroups === 1);
    assert.strictEqual(selected.ringedGroups, 1, 'the selected unit is ringed');

    // Zoom in moves away from the fit; Fit shows all 73 units, below the first fit's readable zoom.
    const initialZoom = rendered.zoom ?? 0;
    const zoomed = await waitForInteraction('zooming in', { zoom: 'in' }, interaction => (interaction.zoom ?? 0) > initialZoom * 1.1);
    assert.ok((zoomed.zoom ?? 0) > initialZoom, 'zoomed in');
    const fitted = await waitForInteraction('Fit', { zoom: 'fit' }, interaction => (interaction.zoom ?? Infinity) < initialZoom);
    assert.ok((fitted.zoom ?? Infinity) < initialZoom, `Fit zoom ${fitted.zoom} vs the readable first fit ${initialZoom}`);

    // Keyboard only: an arrow selects a unit on the focused canvas and the live region names it.
    const moved = await waitForInteraction('an arrow key', { keys: ['ArrowDown'] }, interaction => interaction.canvasFocused === true && interaction.selectedGroups === 1);
    assert.ok((moved.announcement ?? '').length > 0, 'the live region announces the selection');
    const name = (moved.announcement ?? '').split(', ')[0];
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { keys: ['Enter'] });
    const entered = await waitForRender('Enter on the selection', units.renderCount, render => render.unit !== undefined);
    assert.ok(name.length > 0 && entered.unit !== undefined, `entered ${entered.unit} from "${name}"`);
    await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { keys: ['Escape'] });
    const back = await waitForRender('Escape', entered.renderCount, render => render.unit === undefined);
    assert.strictEqual(back.unitLevel?.cycleBlocks, EXPECTED.units.cycles, 'back on the units with their cycle block');

    // The header's cycle count highlights the block's units.
    const cycle = await waitForInteraction('the cycle count', { cycleCount: true }, interaction => interaction.highlightedGroups >= 2);
    assert.ok(cycle.highlightedGroups >= 2, 'the cycle block\'s units are highlighted');
  });

  test('keeps unit labels readable on a light theme', async function () {
    this.timeout(120000);
    const workbench = vscode.workspace.getConfiguration('workbench');
    await workbench.update('colorTheme', 'Default Light Modern', vscode.ConfigurationTarget.Global);
    try {
      const light = await openFreshArchitecture();
      assert.ok((light.unitLevel?.minLabelContrast ?? 0) >= 4.5, `light theme contrast ${light.unitLevel?.minLabelContrast}:1`);
    } finally {
      await workbench.update('colorTheme', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('keeps the header compact and scrolls the legend overlay with 60 more units', async function () {
    this.timeout(300000);
    const root = vscode.workspace.workspaceFolders![0].uri;
    const many = vscode.Uri.joinPath(root, 'zz-many-units');
    // The view's panel at its working size: 25% of a 230px strip cannot hold a toolbar.
    await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
    try {
      const units = Array.from({ length: 60 }, (_, index) => vscode.Uri.joinPath(many, `pkg-${index}`));
      // Let the new files mark the view stale before Refresh: a late mark adds the stale banner.
      await settleFileEvents(units.map(unit => vscode.Uri.joinPath(unit, 'index.ts')), async () => {
        for (const [index, unit] of units.entries()) {
          await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(unit, 'package.json'), Buffer.from(JSON.stringify({ name: `@many/pkg-${index}` })));
          await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(unit, 'index.ts'), Buffer.from('export const a = 1;\n'));
        }
      });
      const before = (await readRender()).renderCount;
      await openFreshArchitecture();
      // #795: past 60 units the Units diagram draws the 60 the export keeps and says so.
      const render = await waitForRender('the 60 of 73 units', before, current => !current.stale && current.groupCount === 60);
      const rendered = await readRendered() as RenderedReport & { stale?: boolean };
      assert.ok((rendered.headerHeightPx ?? Infinity) <= (rendered.viewHeightPx ?? 0) * 0.25,
        `header and controls within 25% of the view: ${rendered.headerHeightPx} of ${rendered.viewHeightPx}px (stale ${rendered.stale}, ${rendered.headerRows?.join(' ')})`);
      assert.strictEqual(rendered.legendOverflowing, false, 'the legend stays inside the canvas');
      assert.strictEqual(rendered.legendScrolls, true, '60 units scroll inside the legend, capped at 40% of the canvas');
      assert.strictEqual(render.unitLevel?.layerBands, EXPECTED.units.layers, 'the new units sit on layer 0');
    } finally {
      await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
      // Let the delete mark the view stale before Refresh.
      await settleFileEvents([many], () => vscode.workspace.fs.delete(many, { recursive: true }));
    }
    const staleCount = (await readRender()).renderCount;
    await vscode.commands.executeCommand('graph-it-live.refreshGraph');
    await waitForRender('the fixtures again', staleCount, render => !render.stale && render.groupCount === EXPECTED.units.groups);
  });

  test('keeps the header compact and the legend inside the canvas on a narrow view', async function () {
    this.timeout(180000);
    // #426: a 229 × 548px view (the macOS runner's) kept its header within 25% of the view height. Every runner gets
    // there by narrowing the view down to 240px at most, then the check uses at most 548px of the view height.
    // The view narrows by widening the side bar: decreaseViewWidth shrinks the editor part, and since VS Code 1.148
    // that width can go to the chat part instead of the centered panel (Linux stayed at 398px).
    const maxWidth = 240;
    const maxSteps = 12;
    const widthOf = (rendered: RenderedReport) => {
      const width = rendered.headerRows?.[0]?.split('=')[1];
      assert.ok(width, `the render reports its width: ${JSON.stringify(rendered.headerRows)}`);
      return Number(width);
    };
    await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
    // Focusing Branch status expands it beside the Dependency Graph view, which takes part of the panel width.
    await vscode.commands.executeCommand('graph-it-live.branchWatchView.focus');
    let narrowed = 0;
    const widths: number[] = [];
    try {
      let rendered: RenderedReport;
      for (;;) {
        await sleep(300); // NOSONAR S9382: each resize must settle before the fresh render measures it
        await openFreshArchitecture(); // NOSONAR S9382: each measure needs the previous resize applied
        rendered = await readRendered(); // NOSONAR S9382: reads the render of this width
        widths.push(widthOf(rendered));
        if (widthOf(rendered) <= maxWidth || narrowed === maxSteps) break;
        await vscode.commands.executeCommand('workbench.action.focusSideBar'); // NOSONAR S9382: one resize at a time
        await vscode.commands.executeCommand('workbench.action.increaseViewSize'); // NOSONAR S9382: one resize at a time
        narrowed++;
      }
      const rows = rendered.headerRows?.join(' ');
      assert.ok(widthOf(rendered) <= maxWidth, `a view of ${maxWidth}px at most after ${narrowed} narrowing steps (widths ${widths.join(' → ')}): ${rows}`);
      const viewHeight = Math.min(rendered.viewHeightPx ?? 0, 548);
      assert.ok((rendered.headerHeightPx ?? Infinity) <= viewHeight * 0.25,
        `header and controls within 25% of ${viewHeight}px (view ${rendered.viewHeightPx}px): ${rendered.headerHeightPx}px (${rows})`);
      assert.strictEqual(rendered.legendOverflowing, false, 'the legend overlay stays inside the canvas');
    } finally {
      // Shrink the side bar back from the same focus, then hide Branch status: no command collapses a view, and hidden
      // it leaves the whole panel width to the Dependency Graph view, as the collapsed view of a fresh profile does.
      await vscode.commands.executeCommand('workbench.action.focusSideBar');
      for (let index = 0; index < narrowed; index++) {
        await vscode.commands.executeCommand('workbench.action.decreaseViewSize'); // NOSONAR S9382: one resize at a time
      }
      await vscode.commands.executeCommand('graph-it-live.branchWatchView.toggleVisibility');
      await vscode.commands.executeCommand('workbench.action.toggleMaximizedPanel');
    }
  });

  // Expected rows from the view's answers on tests/fixtures (path mode), checked against
  // node dist/graph-it.js architecture --level units --format json -w tests/fixtures: @ws/web imports @ws/ui
  // twice and workspaces-root once; in the graphql-project unit, its own files and queries import fragments.
  test('shows dependents by group from a unit, a group and a file, highlights them in the graph and the matrix, and clears', async function () {
    this.timeout(240000);
    await openFreshArchitecture();
    const ui = await expectDependents('the dependents of @ws/ui', { dependentsOf: 'workspaces-project/packages/ui' },
      (report) => report.seedLabel === '@ws/ui');
    assert.deepStrictEqual(ui.rows, ['workspaces-project/apps/web=2/2@1', 'workspaces-project=1/1@1']);
    assert.strictEqual(ui.highlightedGroups, 2, 'both units are highlighted');
    assert.strictEqual(await getContextKey('graph-it-live.architectureDependentsGroupCount'), 2);
    await expectDependents('the matrix rows', { view: 'matrix' }, (report, count) => report.view === 'matrix' && count === 2);
    await expectDependents('the graph again', { view: 'graph' }, (report, count) => report.view === 'graph' && count === 2);
    await expectDependents('the cleared dependents', { clearDependents: true }, (report, count) => report.seedLabel === '' && count === 0);

    await enterUnit('graphql-project');
    const group = await expectDependents('the dependents of fragments', { dependentsOf: 'graphql-project/fragments' },
      (report) => report.seedLabel === 'graphql-project/fragments');
    assert.deepStrictEqual(group.rows, ['graphql-project=1/2@1', 'graphql-project/queries=1/1@1']);
    assert.strictEqual(group.highlightedGroups, 2);
    await expectDetail('fragments expanded', { expand: 'graphql-project/fragments' }, (detail) => detail.expandedGroups === 1);
    const file = await expectDependents('the dependents of a file', { dependentsOf: 'graphql-project/fragments/user.gql' },
      (report) => report.seedLabel === 'graphql-project/fragments/user.gql');
    // user.gql is imported directly by both groups that import fragments.
    assert.deepStrictEqual(file.rows, ['graphql-project=1/2@1', 'graphql-project/queries=1/1@1']);
    assert.strictEqual(file.highlightedGroups, 2);
    // Another level groups dependents differently: leaving the unit clears them.
    await enterUnit('');
    await expectDependents('the dependents cleared by the level change', {}, (report, count) => report.seedLabel === '' && count === 0);
  });

  test('Show in Dependency Graph roots the file graph on the file, whether or not it was the active editor', async function () {
    this.timeout(240000);
    const target = 'workspaces-project/packages/ui/src/index.ts';
    const reveal = async () => {
      await openFreshArchitecture();
      await enterUnit('workspaces-project/packages/ui');
      await expectDetail('the ui group expanded', { expand: 'workspaces-project/packages/ui' }, (detail) => detail.renderedFiles > 0);
      await vscode.commands.executeCommand('graph-it-live.e2eArchitectureControls', { revealFile: target });
      await expectFileGraphOn(target);
    };
    // Not the active editor: utils.ts is.
    await openGraphFor('sample-project', 'src', 'utils.ts');
    await reveal();

    // Already the active editor, opened while the architecture view showed (so the file graph is still on utils.ts).
    await openGraphFor('sample-project', 'src', 'utils.ts');
    await openFreshArchitecture();
    await vscode.window.showTextDocument(getProjectFile('workspaces-project', 'packages', 'ui', 'src', 'index.ts'));
    await vscode.commands.executeCommand('graph-it-live.graphView.focus');
    assert.strictEqual(activeFile(), target);
    const before = await getContextKey<string>('graph-it-live.fileGraphRoot');
    assert.ok(before?.endsWith('utils.ts'), `the file graph stays on utils.ts in architecture mode (${before})`);
    await reveal();
  });

  test('the Graph, List and Symbol buttons leave the architecture view', async function () {
    this.timeout(60000);
    await openGraphFor('sample-project', 'src', 'utils.ts');
    for (const [command, mode] of [
      ['graph-it-live.setViewModeFile', 'file'],
      ['graph-it-live.setViewModeList', 'list'],
      ['graph-it-live.setViewModeSymbol', 'symbol'],
    ] as const) {
      await vscode.commands.executeCommand('graph-it-live.setViewModeArchitecture');
      await waitForViewMode('architecture');
      await vscode.commands.executeCommand(command);
      await waitForViewMode(mode, { timeoutMs: 15000 });
    }
  });
});
