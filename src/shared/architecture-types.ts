/**
 * Extension ↔ webview message protocol for the Architecture view mode.
 *
 * Convention matches src/shared/callgraph-types.ts:
 *   - extension → webview: discriminated union on `type`
 *   - webview → extension: discriminated union on `command`
 *
 * Group ids are only valid for the `revision` they were computed with (Louvain ids
 * change between builds), so every message carrying ids carries it.
 */

import type {
  ArchitectureCheckTotals,
  ArchitectureGroupDetail,
  ArchitectureMatrix,
  ArchitectureOverview,
  ArchitectureRuleSummary,
  ArchitectureUnitEdgeKind,
  ArchitectureUnits,
  DependentFile,
  DependentGroup,
} from "./architecture-model";

/** The diagram tabs of the Architecture mode: the CLI `graph-it diagram --view` names, same order (parity test). */
export const DIAGRAM_TABS = ["units", "folder", "matrix", "flow", "sequence"] as const;
export type DiagramTab = (typeof DIAGRAM_TABS)[number];
/** The tabs drawing one entry symbol: the same entry, drawn as a flow or as a sequence (#798). */
export type SymbolDiagramView = Extract<DiagramTab, "flow" | "sequence">;

/** One level of the breadcrumb: workspace > unit/folder… > file > symbol. */
export interface DiagramCrumb {
  kind: "workspace" | "unit" | "folder" | "file" | "symbol";
  /** Shown text: workspace name, unit/folder key's last segment, file base name, symbol name. */
  label: string;
  /** unit/folder key, workspace-relative file, or symbol id; absent for workspace. */
  key?: string;
}

/** Groups drawn per level (per unit in path mode) until Show more groups; the largest first. */
export const DEFAULT_RENDERED_GROUPS = 50;
/** Groups drawn per level once Show more groups was clicked; beyond, they are counted in hiddenGroups. */
export const MAX_RENDERED_GROUPS = 150;

/** The units level of a path-mode summary: what `graph-it architecture --level units` reports, plus the unit of each group. */
export type ArchitectureUnitLevel = Omit<ArchitectureUnits, "context"> & {
  /** Unit key of every group id of the summary. */
  groupUnits: Record<number, string>;
  /** Layer of every group within its unit. */
  groupLayers: Record<number, number>;
  /** Kind of every group edge inside a unit, keyed `from>to`. */
  groupEdgeKinds: Record<string, ArchitectureUnitEdgeKind>;
  /** Groups holding sub-folders: entering one asks for its level (architectureEnterFolder). */
  nestedGroups: number[];
  /** By unit key: the unit's groups, and its groups and group edges left out by the cap. */
  groupsByUnit: Record<string, { totalGroups: number; hiddenGroups: number; hiddenGroupEdges: number }>;
  /** Unit keys of every cycle (strongly connected component of two or more units): each is drawn as one block. */
  cycleUnits?: string[][];
};

/** The declared rules (graphit.architecture.json) checked against one level, as graph-it check-architecture reports them. */
export interface ArchitectureRulesView {
  configFile: string;
  /** context.revision of the check (code, rules and baseline): a new one redraws the violations. */
  revision?: string;
  /** Why the config was refused (JSON paths of its errors); nothing else is set then. */
  error?: string;
  totals?: ArchitectureCheckTotals;
  rules: ArchitectureRuleSummary[];
  configWarnings: string[];
  /** Rule names of every violating unit edge, keyed `from>to` by unit key. */
  unitEdges: Record<string, string[]>;
  /** Rule names of every violating group edge of the level, keyed `from>to` by group id. */
  groupEdges: Record<string, string[]>;
}

// ---------------------------------------------------------------------------
// Extension → Webview messages
// ---------------------------------------------------------------------------

/** Build progress, or why there is no summary to show. */
export interface ArchitectureStateMessage {
  type: "architectureState";
  status: "building" | "empty" | "error";
  message?: string;
  /** 0-100, analysed / total files */
  percent?: number;
}

/** Collapsed groups of one build; every count comes from the full aggregation. */
export interface ArchitectureSummaryMessage extends ArchitectureOverview {
  type: "architectureSummary";
  /** context.revision of the build */
  revision: string;
  /** Source files changed since the build; only Refresh rebuilds. */
  stale: boolean;
  /** Path mode only: units drawn on top, each entered to show its groups. */
  units?: ArchitectureUnitLevel;
  /** With a graphit.architecture.json at the workspace root: its rules checked against this level. */
  rules?: ArchitectureRulesView;
  /** Groups drawn per level (per unit in path mode), largest first: DEFAULT_RENDERED_GROUPS until Show more groups. */
  maxGroups?: number;
  /** Drawn groups (the unassigned files included, id 0) with no drawn edge to a group of their level: drawn apart, below the graph. */
  isolatedGroups?: number[];
  /** Set only when the units level has more units than the diagram cap: the drawn units, the total and the cap. */
  unitCap?: { drawnUnits: string[]; totalUnits: number; cap: number };
}

/** The level below a unit or folder (answers architectureEnterFolder); its revision and folder go with every request made there. */
export interface ArchitectureFolderLevelMessage {
  type: "architectureFolderLevel";
  /** Revision of the summary the folder was entered from. */
  revision: string;
  /** Unit or folder key whose sub-folders and own files `level` draws. */
  folder: string;
  level: Omit<ArchitectureSummaryMessage, "type" | "stale">;
}

/** One page of an expanded group (answers architectureExpandGroup). */
export interface ArchitectureGroupDetailMessage {
  type: "architectureGroupDetail";
  revision: string;
  /** Entered folder of the request, if any. */
  folder?: string;
  detail: ArchitectureGroupDetail;
}

/** Workspace-relative file pairs behind one edge (answers architectureEvidence, architectureUnitEvidence and architectureRuleEvidence). */
export interface ArchitectureEvidencePageMessage {
  type: "architectureEvidencePage";
  revision: string;
  /** The violations of this rule, instead of an edge (from and to are then empty). */
  rule?: string;
  /** Group ids, or unit keys for a unit edge. */
  from: number | string;
  to: number | string;
  sourceFile?: string;
  targetFile?: string;
  pairs: { source: string; target: string }[];
  page: { total: number; offset: number; returned: number; truncated: boolean; nextOffset?: number };
}

/** The dependency structure matrix of one level (answers architectureMatrix); row ids are group ids, or unit keys at the units level. */
export interface ArchitectureMatrixMessage {
  type: "architectureMatrix";
  /** Revision and folder of the level the request named. */
  revision: string;
  folder?: string;
  /** Entered unit of the request, if any. */
  unit?: string;
  matrix: ArchitectureMatrix;
  /** matrixDigest of `matrix`, echoed by the webview's paint report (E2E). */
  digest: string;
  /** Rows holding sub-folders: a click on their header enters them (architectureEnterFolder). */
  nestedGroups: number[];
  /** Rule names of every cell breaking a declared rule, keyed `rowId>columnId`. */
  violations?: Record<string, string[]>;
}

/** The groups left out by the cap that a find matches (answers architectureFind). */
export interface ArchitectureFoundMessage {
  type: "architectureFound";
  /** Revision, folder and unit of the request. */
  revision: string;
  folder?: string;
  unit?: string;
  query: string;
  /** Labels of the first matching hidden groups, largest first. */
  matches: string[];
  /** Every matching hidden group. */
  total: number;
}

/**
 * What "Dependents by group" starts from: a file of the graph, a group of the drawn level (its id
 * is only valid with the request's revision and folder), or a unit (path mode, all its files).
 */
export type ArchitectureDependentsSeed =
  | { kind: "file"; relativePath: string }
  | { kind: "group"; groupId: number }
  | { kind: "unit"; key: string };

/**
 * The files depending on a seed through static imports, grouped as the request's level draws
 * them (answers architectureDependents): by unit at the units level, else by the level's groups,
 * the files outside an entered folder by the summary's groups. Group keys, not ids, name them.
 */
export interface ArchitectureDependentsResultMessage {
  type: "architectureDependentsResult";
  /** Revision, folder, unit and seed of the request. */
  revision: string;
  folder?: string;
  unit?: string;
  seed: ArchitectureDependentsSeed;
  seedLabel: string;
  /** Group keys of the seed's files, reported apart in insideSeedGroup. */
  seedGroups: string[];
  /** Every file reached, the seed's own groups included. */
  reachedFiles: number;
  /** Reached files and groups outside the seed's own groups: the panel's header. */
  totals: { files: number; groups: number };
  groups: DependentGroup[];
  insideSeedGroup: { directFiles: number; transitiveFiles: number };
  maxDepthReached: boolean;
  provenance: string;
}

/** One page of a dependent group's files (answers architectureDependentFiles). */
export interface ArchitectureDependentFilesPageMessage {
  type: "architectureDependentFilesPage";
  revision: string;
  folder?: string;
  unit?: string;
  seed: ArchitectureDependentsSeed;
  groupKey: string;
  files: DependentFile[];
  page: { total: number; offset: number; returned: number; truncated: boolean; nextOffset?: number };
}

/** Answers a request made with another revision: the webview drops its detail and asks for the summary again. */
export interface ArchitectureRevisionChangedMessage {
  type: "architectureRevisionChanged";
  currentRevision: string;
}

/** Drives the controls as a user would (E2E driver only); groups are named by key, `expand` enters a group as a double-click does. */
export interface ArchitectureControlsMessage {
  type: "architectureControls";
  /** Enters this unit, as a double-click on it does ("": back to the units); the other controls wait for the next message. */
  unit?: string;
  /** Enters this folder of the drawn level, as a double-click on it does ("": back up one level); the other controls wait. */
  folder?: string;
  find?: string;
  minImports?: number;
  expand?: string;
  collapse?: string;
  /** Focuses this group, as a click does (empty: back to the overview). */
  focus?: string;
  /** Selects the first edge of this expanded group (or, at the units level, of this unit), which opens its evidence. */
  evidenceOf?: string;
  /** Clicks the source of this evidence row. */
  openEvidenceRow?: number;
  /** Shows the graph or the matrix of the drawn level, as the toolbar toggle does. */
  view?: "graph" | "matrix";
  /** Clicks this diagram tab. */
  tab?: DiagramTab;
  /** Clicks the overlay button of this flow node, by index in FlowDiagramMessage.nodes. */
  flowNode?: number;
  /** Clicks the overlay button of this flow edge, by index in FlowDiagramMessage.edges. */
  flowEdge?: number;
  /** Sets the Follow cursor toggle. */
  follow?: boolean;
  /** Clicks the stale flow's Refresh button. */
  flowRefresh?: boolean;
  /** Clicks the matrix cell of these row and column keys (the evidence opens). */
  matrixCell?: { row: string; column: string };
  /** Clicks the matrix header of this row key (a unit or a folder holding sub-folders is entered). */
  matrixHeader?: string;
  /** Clicks this rule in the Rules panel (its violations open in the evidence panel). */
  rule?: string;
  /** Clicks this role in the units' role legend: only its units stay drawn, a second click shows them all. */
  role?: string;
  /** Clicks Show more groups. */
  showMoreGroups?: boolean;
  /** Selects this drawn group or unit key, or this drawn file, then runs Dependents by group on it. */
  dependentsOf?: string;
  /** Selects this drawn file, then runs Show in Dependency Graph on it. */
  revealFile?: string;
  /** Clears the dependents highlight and panel. */
  clearDependents?: boolean;
  /** Clicks this zoom control of the shown canvas or Flow and Sequence diagram (reset: 100%, Flow and Sequence only). */
  zoom?: "fit" | "in" | "out" | "reset";
  /** Focuses the canvas, then presses these keys on it, one after the other (keyboard navigation). */
  keys?: string[];
  /** Clicks this unit in the units legend (it is selected and centred). */
  legendUnit?: string;
  /** Clicks the header's cycle count: the first cycle block is selected and fitted. */
  cycleCount?: boolean;
  /**
   * Exports the drawn level to a file (`file`) or the clipboard as SVG (`clipboard`): sent by the
   * Export / Copy Architecture Diagram commands of the view's toolbar. Sent alone: it exports the
   * level as drawn before the other controls of the same message apply.
   */
  exportDiagram?: { target: ArchitectureExportTarget };
}

export type ArchitectureExportTarget = "file" | "clipboard";

/** Workspace capability, sent on architectureMounted and on workspace change: Units/Folder/Matrix are disabled without a folder. */
export interface DiagramContextMessage {
  type: "diagramContext";
  hasWorkspace: boolean;
  follow: boolean;
}

/** Re-scopes the Architecture mode (command, explorer, Follow): the levels of `folders` are posted before it (architectureFolderLevel). */
export interface ArchitectureScopeMessage {
  type: "architectureScope";
  revision: string;
  tab: Exclude<DiagramTab, SymbolDiagramView>;
  /** Unit key, or null for the units. */
  unit: string | null;
  /** Folder keys entered below the unit, outermost first (directoryFolderChain minus the unit). */
  folders: string[];
}

/** Built by the extension from `model.nodes[i]` (file, line, lane, title) + `layout.nodes[i]` (box). */
export interface FlowDiagramNode {
  id: string;
  title: string;
  /** rootDir-relative file (may start with `../` for a loose file) and 1-based line. */
  file: string;
  line: number;
  lane: "main" | "alternative" | "error";
  /** Accessible name, built by the extension: `Step i of n: <title>, <file>:<line>, <lane> lane`. The webview uses it verbatim. */
  name: string;
  /** Box in SVG user units (same as the SVG viewBox). */
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Built from `model.edges[layoutEdge.edge]` (file, line, relation, lane) + `layoutEdge.label` (anchor). */
export interface FlowDiagramEdge {
  from: string;
  to: string;
  /** Call site: rootDir-relative file and 1-based line. */
  file: string;
  line: number;
  relation: "CALLS" | "REFERENCES";
  lane: "main" | "alternative" | "error";
  /** Accessible name: `Call <from title> → <to title> at <file>:<line>, <lane> lane`. */
  name: string;
  /** Label anchor in SVG user units, and its text. */
  label: { x: number; y: number; text: string };
}

/** A drawn flow: the CLI's SVG plus the geometry of its boxes and edge labels (overlay buttons, keyboard list). */
export interface FlowDiagramMessage {
  type: "flowDiagram";
  /** The tab it is drawn on; a sequence's nodes are its lifelines (lane main) and its edges its messages. */
  view: SymbolDiagramView;
  /** Increments per render; every flow request echoes it, an older one is ignored. */
  requestId: number;
  svg: string;
  width: number;
  height: number;
  /** Header lines of the SVG: alt text = `${title}. ${caption}. ${counts}.` */
  title: string;
  caption: string;
  counts: string;
  crumbs: DiagramCrumb[];
  entry: string;
  nodes: FlowDiagramNode[];
  edges: FlowDiagramEdge[];
  /** Files of the steps changed since the render: caption badge + Refresh. */
  stale: boolean;
}

/** Flow progress or why no flow is drawn; the previous diagram stays under "loading" and "error". */
export interface FlowDiagramStateMessage {
  type: "flowDiagramState";
  /** The tab the state is about: loading takes it. */
  view: SymbolDiagramView;
  /** The request this state is about: an older one is ignored, and Show call graph / Refresh echo it (no flow is drawn when empty). */
  requestId: number;
  /** cancelled: the draw announced by loading was cancelled; the view shows the flow it had, else its previous tab. */
  status: "loading" | "empty" | "error" | "stale" | "cancelled";
  /** empty: the entry symbol name; error: the one-line message. */
  message?: string;
  /** empty: the symbols of the entry's file that make calls (file order, at most 8): each draws when clicked. */
  candidates?: { name: string; line: number; calls: number }[];
  crumbs?: DiagramCrumb[];
}

/** Rasterises a diagram's SVG at 2× in the webview, the PNG export's only renderer. */
export interface ArchitectureRasterizeMessage {
  type: "architectureRasterize";
  requestId: number;
  svg: string;
  width: number;
  height: number;
}

export type ArchitectureExtensionMessage =
  | ArchitectureStateMessage
  | ArchitectureSummaryMessage
  | ArchitectureFolderLevelMessage
  | ArchitectureGroupDetailMessage
  | ArchitectureEvidencePageMessage
  | ArchitectureMatrixMessage
  | ArchitectureFoundMessage
  | ArchitectureDependentsResultMessage
  | ArchitectureDependentFilesPageMessage
  | ArchitectureRevisionChangedMessage
  | ArchitectureControlsMessage
  | ArchitectureRasterizeMessage
  | DiagramContextMessage
  | ArchitectureScopeMessage
  | FlowDiagramMessage
  | FlowDiagramStateMessage;

// ---------------------------------------------------------------------------
// Webview → Extension messages
// ---------------------------------------------------------------------------

/** The webview listens: the extension sends the cached summary or starts a build. */
export interface ArchitectureMountedCommand {
  command: "architectureMounted";
}

/** Rebuild now (Refresh, Retry). */
export interface ArchitectureRefreshCommand {
  command: "architectureRefresh";
}

/** Opens the extension's settings (the empty state's action). */
export interface ArchitectureOpenSettingsCommand {
  command: "architectureOpenSettings";
}

/** What the webview rendered for a summary (E2E observability only). */
export interface ArchitectureRenderedCommand {
  command: "architectureRendered";
  revision: string;
  /** Group nodes drawn, the unassigned node included. */
  renderedGroups: number;
  renderedGroupEdges: number;
  communityMode: ArchitectureOverview["context"]["communityMode"];
  stale: boolean;
  /** Pairs of group nodes whose boxes intersect. */
  overlappingGroups: number;
  /** Group nodes whose label is drawn outside the node box. */
  overflowingLabels: number;
  /** Sorted `key@x,y` of every group node, to compare layouts across renders. */
  positions: string;
  /** Entered unit; undefined at the units level or without units. */
  unit?: string;
  /** Entered folder within the unit; undefined at the unit's top level. */
  folder?: string;
  /** What the units level draws, measured on the canvas once fitted. */
  unitLevel?: {
    units: number;
    /** Distinct unit colours. */
    colors: number;
    /** Drawn upward and cycle edges. */
    redEdges: number;
    /** Drawn down edges whose target is not below their source. */
    edgesNotDown: number;
    /** Drawn edges on their ELK route: the layout ran in its worker. */
    routedEdges: number;
    /** Unit edges hidden by the cap or the min-imports filter. */
    hiddenEdges: number;
    /** On-screen size of the node labels after the fit. */
    minLabelPx: number;
    /** Units drawn with a role badge, and with their role's evidence in the tooltip. */
    roleBadges: number;
    roleTooltips: number;
    /** Units left by the role filter. */
    shownUnits: number;
    /** Layer bands drawn behind the rows, and units whose centre lies outside their layer's band. */
    layerBands?: number;
    unitsOutsideBand?: number;
    /** Cycle blocks drawn, and cycle members drawn outside their block. */
    cycleBlocks?: number;
    cycleMembersOutside?: number;
    /** Lowest WCAG contrast of a unit label over its fill blended on the view background. */
    minLabelContrast?: number;
    /** Drawn upward and cycle edges showing their count without a hover. */
    labelledRedEdges?: number;
    /** Units drawn with a dashed border: their role is inferred, not declared. */
    inferredRoleBorders?: number;
    /** Drawn dotted `ref` edges: ProjectReferences no code use backs. */
    declaredEdges?: number;
    /** Drawn thick `! N · undeclared` edges: C# projects using another with no ProjectReference path (#898). */
    undeclaredEdges?: number;
    /** Drawn unit edges carrying the declared rules that check them. */
    ruledEdges?: number;
  };
  /** Drawn edges breaking a declared rule. */
  violationEdges?: number;
  /** The Rules panel as drawn: `name=count` per rule. */
  rules?: string[];
  /** The role legend as drawn: `role=count` per role, `*` after the filtered one. */
  roles?: string[];
  /** The legend's role lines as drawn (the dashed-border entry among them). */
  legendNotes?: string[];
  /** The solution-folder headings of the Units legend, as drawn. */
  legendGroups?: string[];
  /** The project-file warning banner, as drawn (undefined without one). */
  projectWarningBanner?: string;
  /** The header's C# findings counter (`K undeclared · L unused refs`) and the rows of the findings list, as drawn (#898). */
  dotnetFindings?: { counter?: string; undeclaredRows: number; unusedRows: number; note?: string };
  /** The unit cap message, as drawn. */
  unitCapNote?: string;
  /** Where the units come from, as the header says it (declared elements, detected projects, refused config). */
  unitsHeader?: string;
  /** The Rules panel's error and config warnings, as drawn. */
  rulesError?: string;
  configWarnings?: string[];
  /** Height of everything above the canvas (header, controls, breadcrumb), and of the whole view. */
  headerHeightPx?: number;
  viewHeightPx?: number;
  /** The legend overlay reaches past the canvas instead of scrolling, and its list scrolls inside it. */
  legendOverflowing?: boolean;
  legendScrolls?: boolean;
  /** `width=…`, then the height of each row above the canvas (`label=px`). */
  headerRows?: string[];
  /** Zoom of the canvas once fitted. */
  zoom?: number;
  /** A group level (not the units), as its header and canvas show it once laid out. */
  groupLevel?: {
    /** The header's `shown of total` groups, and the groups and group edges it says are hidden. */
    shownGroups: number;
    totalGroups: number;
    hiddenGroups: number;
    hiddenGroupEdges: number;
    /** Groups the header announces without cross-group imports, and how many of them are drawn below every other group. */
    isolatedGroups: number;
    isolatedBelow: number;
    /** On-screen size of the node labels. */
    minLabelPx: number;
  };
}

/** The graph was re-fitted to a resized view (E2E observability only). */
export interface ArchitectureResizedCommand {
  command: "architectureResized";
  width: number;
  height: number;
}

/** What the highlight and edge filter draw after an interaction (E2E observability only). */
export interface ArchitectureInteractedCommand {
  command: "architectureInteracted";
  /** Groups in the highlighted neighbourhood; 0 when nothing is highlighted. */
  highlightedGroups: number;
  fadedGroups: number;
  /** Group edges drawn with their count label. */
  labelledEdges: number;
  /** Group edges drawn, after the min-imports filter and the focus. */
  shownGroupEdges: number;
  /** File edges drawn: only those of the hovered or selected file. */
  shownFileEdges: number;
  /** Groups selected (click, arrow keys) and found (Find), and those of them drawn with their focus ring. */
  selectedGroups?: number;
  foundGroups?: number;
  ringedGroups?: number;
  /** Text of the canvas's live region (what a screen reader announces). */
  announcement?: string;
  /** The canvas has the keyboard focus. */
  canvasFocused?: boolean;
  /** Zoom of the canvas. */
  zoom?: number;
}

/** Draws up to MAX_RENDERED_GROUPS groups per level from now on (Show more groups); the summary and entered levels are sent again. */
export interface ArchitectureShowMoreGroupsCommand {
  command: "architectureShowMoreGroups";
  revision: string;
}

/** Asks which groups left out by the cap match a find, at the level `revision`, `folder` and `unit` name. */
export interface ArchitectureFindCommand {
  command: "architectureFind";
  revision: string;
  folder?: string;
  unit?: string;
  query: string;
}

/** Asks for the level below a unit or folder key (path mode). */
export interface ArchitectureEnterFolderCommand {
  command: "architectureEnterFolder";
  /** The summary's revision. */
  revision: string;
  folder: string;
}

/** Asks for one page of a group's files (offset 0 expands it); `folder` and `revision` name the level the group id comes from. */
export interface ArchitectureExpandGroupCommand {
  command: "architectureExpandGroup";
  revision: string;
  folder?: string;
  groupId: number;
  offset?: number;
}

/** Asks for the file pairs behind an edge; a file restricts one end. */
export interface ArchitectureEvidenceCommand {
  command: "architectureEvidence";
  revision: string;
  folder?: string;
  from: number;
  to: number;
  sourceFile?: string;
  targetFile?: string;
  offset?: number;
}

/** Asks for the file pairs behind a unit edge, by unit key (path mode, units level). */
export interface ArchitectureUnitEvidenceCommand {
  command: "architectureUnitEvidence";
  /** The summary's revision. */
  revision: string;
  from: string;
  to: string;
  offset?: number;
}

/** Asks for the violating file pairs of one declared rule (the Rules panel). */
export interface ArchitectureRuleEvidenceCommand {
  command: "architectureRuleEvidence";
  /** The summary's revision. */
  revision: string;
  rule: string;
  offset?: number;
}

/** Asks for the matrix of the drawn level: `revision` and `folder` as for evidence, `unit` the entered unit (path mode). */
export interface ArchitectureMatrixCommand {
  command: "architectureMatrix";
  revision: string;
  folder?: string;
  unit?: string;
}

/** What the matrix shows (E2E and benchmark observability only). */
export interface ArchitectureMatrixRenderedCommand {
  command: "architectureMatrixRendered";
  revision: string;
  unit?: string;
  folder?: string;
  rows: number;
  /** Non-zero cells, the diagonal included, and the sum of their file pairs. */
  cells: number;
  fileEdges: number;
  upwardCells: number;
  cycles: number;
  /** Cell buttons in the DOM: the virtualised window, not the whole matrix. */
  renderedCells: number;
  /** Sorted `rowKey>columnKey=count` of every non-zero cell, to compare with the CLI. */
  digest: string;
  /** From the matrix's arrival (or the last scroll) to the next frame after the commit. */
  paintMs: number;
  /** What triggered the paint. */
  cause: "matrix" | "scroll";
  /** Non-zero cells breaking a declared rule, in the whole matrix. */
  violationCells?: number;
}

/** Opens a workspace-relative file of the graph; never an absolute path. */
export interface ArchitectureOpenFileCommand {
  command: "architectureOpenFile";
  revision: string;
  folder?: string;
  relativePath: string;
}

/** Opens a file of the graph (as architectureOpenFile) and shows it in the file Dependency Graph. */
export interface ArchitectureRevealInFileGraphCommand {
  command: "architectureRevealInFileGraph";
  revision: string;
  folder?: string;
  relativePath: string;
}

/** Asks which groups depend on a seed; `revision`, `folder` and `unit` name the drawn level. */
export interface ArchitectureDependentsCommand {
  command: "architectureDependents";
  revision: string;
  folder?: string;
  unit?: string;
  seed: ArchitectureDependentsSeed;
}

/** Asks for one page of a dependent group's files, by group key. */
export interface ArchitectureDependentFilesCommand {
  command: "architectureDependentFiles";
  revision: string;
  folder?: string;
  unit?: string;
  seed: ArchitectureDependentsSeed;
  groupKey: string;
  offset?: number;
}

/** What the dependents panel and highlight show (E2E observability only). */
export interface ArchitectureDependentsRenderedCommand {
  command: "architectureDependentsRendered";
  /** Empty once cleared. */
  seedLabel: string;
  /** The panel's rows as drawn: `key=direct/transitive@minDepth`. */
  rows: string[];
  /** Drawn groups (or matrix rows) highlighted as dependents. */
  highlightedGroups: number;
  view: "graph" | "matrix";
}

/** What the expanded groups and the evidence panel show (E2E observability only). */
export interface ArchitectureDetailRenderedCommand {
  command: "architectureDetailRendered";
  expandedGroups: number;
  /** Files of the expanded groups, loaded or not. */
  expandedFileCount: number;
  renderedFiles: number;
  /** Edges with no file end. */
  groupLevelEdges: number;
  /** Groups drawn, collapsed or entered, after the focus. */
  visibleGroups: number;
  /** Group of the focus; undefined shows the whole architecture. */
  focusedGroup?: string;
  /** The 500-file cap message is shown. */
  capReached: boolean;
  /** The find's result line, as drawn (empty without one). */
  findStatus?: string;
  /** `zoom@x,y` of the canvas after the render and its fit. */
  viewport?: string;
  /** `pairs`: the rows of the aria-label="Evidence" region, as `source → target`. */
  /** `declaredRow`: the one row of a declared-only edge (no file pair list). */
  evidence?: { edgeCount: number; total: number; shown: number; firstSource?: string; title: string; pairs: string[]; declaredRow?: string };
}

/**
 * Exports the drawn level with the analyzer's renderer: the units or the groups of `folder` (a
 * unit or folder key), as a graph or a matrix, with the view's role and min-imports filters.
 */
export interface ArchitectureExportDiagramCommand {
  command: "architectureExportDiagram";
  revision: string;
  target: ArchitectureExportTarget;
  view: "graph" | "matrix";
  folder?: string;
  /** Units level of the graph only. */
  role?: string;
  /** Graph only; 1 or none draws every edge. */
  minImports?: number;
}

/** The PNG of an `architectureRasterize` request, base64, or why the webview could not draw it. */
export interface ArchitectureRasterizedCommand {
  command: "architectureRasterized";
  requestId: number;
  png?: string;
  error?: string;
}

export interface FlowOpenLocationCommand {
  command: "flowOpenLocation";
  requestId: number;
  /** Index in FlowDiagramMessage.nodes or .edges: never a path, the extension looks it up (CWE-22). */
  target: { kind: "node" | "edge"; index: number };
}

export interface FlowExportDiagramCommand {
  command: "flowExportDiagram";
  requestId: number;
  target: ArchitectureExportTarget;
}

export interface FlowRefreshCommand {
  command: "flowRefresh";
  requestId: number;
  /** Draws the entry as this view (a Flow or Sequence tab click); default: the view drawn. */
  view?: SymbolDiagramView;
}

/** A Flow or Sequence tab click with nothing drawn, or the empty tab's Draw symbol at cursor: the symbol at the cursor of the active editor, in this view (#825). */
export interface FlowDrawAtCursorCommand {
  command: "flowDrawAtCursor";
  view: SymbolDiagramView;
}

/** Empty-state action: draw a symbol of the entry's file that makes calls, by index in the state's candidates (never a path). */
export interface FlowDrawCandidateCommand {
  command: "flowDrawCandidate";
  requestId: number;
  index: number;
}

/** Empty-state action: Show Call Graph on the entry symbol. */
export interface FlowShowCallGraphCommand {
  command: "flowShowCallGraph";
  requestId: number;
}

/** Breadcrumb click: re-scope to this crumb (turns Follow off). */
export interface DiagramRescopeCommand {
  command: "diagramRescope";
  /** A crumb re-scopes a level or the symbol's file (the extension draws it in the view shown), never by "sequence". */
  tab: Exclude<DiagramTab, "sequence">;
  crumb: DiagramCrumb;
}

export interface DiagramFollowCommand {
  command: "diagramFollow";
  enabled: boolean;
  /** The tab whose toggle was pressed: Follow redraws the flow at the cursor, or the Folder level of its file. Default flow. */
  tab?: "flow" | "folder";
}

/** What the Architecture mode shows, read from its DOM (E2E observability only): posted when it changes. */
export interface DiagramShownCommand {
  command: "diagramShown";
  /** Each tab of the strip: selected, and the tooltip of a disabled one. */
  tabs: { tab: DiagramTab; selected: boolean; disabled?: string }[];
  /** Breadcrumb segments, outermost first. */
  crumbs: string[];
  /** Text of the units cap banner. */
  banner?: string;
  /** Accessible name (or tab name) of the focused element. */
  focused?: string;
  /** requestId of the flow drawn on the Flow tab. */
  flowRequestId?: number;
  /** Zoom of the drawn Flow or Sequence diagram (1 = 100%). */
  flowZoom?: number;
  /** Accessible names of the Flow tab's step and call buttons, and its one-line state (empty, error, stale). */
  flowButtons: string[];
  flowLine?: string;
  /** The Flow tab shows its loading state. */
  flowBusy: boolean;
}

export type ArchitectureWebviewCommand =
  | ArchitectureMountedCommand
  | ArchitectureRefreshCommand
  | ArchitectureOpenSettingsCommand
  | ArchitectureRenderedCommand
  | ArchitectureResizedCommand
  | ArchitectureInteractedCommand
  | ArchitectureEnterFolderCommand
  | ArchitectureShowMoreGroupsCommand
  | ArchitectureFindCommand
  | ArchitectureExpandGroupCommand
  | ArchitectureEvidenceCommand
  | ArchitectureUnitEvidenceCommand
  | ArchitectureRuleEvidenceCommand
  | ArchitectureMatrixCommand
  | ArchitectureMatrixRenderedCommand
  | ArchitectureOpenFileCommand
  | ArchitectureRevealInFileGraphCommand
  | ArchitectureDependentsCommand
  | ArchitectureDependentFilesCommand
  | ArchitectureDependentsRenderedCommand
  | ArchitectureDetailRenderedCommand
  | ArchitectureExportDiagramCommand
  | ArchitectureRasterizedCommand
  | FlowOpenLocationCommand
  | FlowExportDiagramCommand
  | FlowRefreshCommand
  | FlowShowCallGraphCommand
  | FlowDrawCandidateCommand
  | FlowDrawAtCursorCommand
  | DiagramRescopeCommand
  | DiagramFollowCommand
  | DiagramShownCommand;
