/**
 * Results of the architecture analysis (src/analyzer/architecture): what the CLI, MCP tools and
 * the extension's Architecture view report, and the webview draws. The analyzer functions are
 * annotated with these types, so the compiler keeps them in sync with what they return.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic and imports nothing
 * outside src/shared.
 */

import type { CommunityMode } from "./graph-types";

// ---------------------------------------------------------------------------
// Graph and community groups
// ---------------------------------------------------------------------------

/** What an architecture graph was built from; group ids are only valid for its `revision`. */
export interface ArchitectureGraphContext {
  communityMode: CommunityMode;
  revision: string;
  graphKind: string;
  scope: string;
  exclusions: string;
  indexedAt: string | undefined;
  maxFiles: number | undefined;
  truncated: boolean;
  failedFiles: number;
}

export interface CommunityGroup {
  id: number;
  key: string;
  /** Legend label; the communityKey today, kept separate so renderers never parse keys. */
  label: string;
  fileCount: number;
  /** Distinct directed file pairs with both ends in this group. */
  internalEdgeCount: number;
}

export interface CommunityGroupEdge {
  from: number;
  to: number;
  /** Distinct directed file pairs from a file of `from` to a file of `to`. */
  fileEdgeCount: number;
}

export interface CommunityGroupAggregation {
  groups: CommunityGroup[];
  /** Files with communityId 0 (no domain, or isolated under Louvain). */
  unassigned: { fileCount: number; internalEdgeCount: number };
  /** Inter-group edges; group 0 stands for the unassigned files. */
  groupEdges: CommunityGroupEdge[];
  /** intraGroupEdges + interGroupEdges === fileEdges; unassigned→unassigned pairs count as intra. */
  totals: { files: number; fileEdges: number; intraGroupEdges: number; interGroupEdges: number };
}

/** A group edge with both group labels, so renderers never look groups up. */
export interface LabelledGroupEdge extends CommunityGroupEdge {
  fromLabel: string;
  toLabel: string;
}

/** Every group edge between the largest groups (overviewArchitecture). */
export interface ArchitectureOverview {
  context: ArchitectureGraphContext;
  provenance: { facts: string; grouping: string; interpretation: string };
  scannedFiles: number;
  analyzedFiles: number;
  totals: CommunityGroupAggregation["totals"];
  unassigned: CommunityGroupAggregation["unassigned"];
  groups: CommunityGroup[];
  groupEdges: LabelledGroupEdge[];
  totalGroups: number;
  hiddenGroups: number;
  hiddenGroupEdges: number;
}

/** One page of a group's files with the file pairs across its boundary (groupDetail). */
export interface ArchitectureGroupDetail {
  context: ArchitectureGraphContext;
  group: CommunityGroup;
  files: { relativePath: string; dependencyCount: number; dependentCount: number }[];
  internalPairs: { source: string; target: string }[];
  outgoingPairs: { source: string; target: string; toGroup: number }[];
  outgoing: { relativePath: string; toGroup: number; fileEdgeCount: number }[];
  incoming: { relativePath: string; fromGroup: number; fileEdgeCount: number }[];
  page: { total: number; offset: number; returned: number; truncated: boolean; nextOffset: number | undefined; limit: number };
}

// ---------------------------------------------------------------------------
// Units and roles
// ---------------------------------------------------------------------------

/** In priority order: a unit matching several roles takes the first. */
export const UNIT_ROLES = ["application", "function", "micro-frontend", "frontend", "service", "library", "test", "fixture", "tooling", "unknown"] as const;
export type UnitRole = (typeof UNIT_ROLES)[number];

export interface UnitRoleEvidence {
  /** The role this piece of evidence points to; the unit's role is the first by priority. */
  role: UnitRole;
  detail: string;
}

export interface UnitRoleInfo {
  role: UnitRole;
  /** `declared` in graphit.architecture.json, else `inferred` from the evidence. */
  confidence: "inferred" | "declared";
  evidence: UnitRoleEvidence[];
}

/** One rule's result on a unit edge, or on the pairs leaving a unit. */
export interface UnitRuleCheck {
  name: string;
  kind: ArchitectureRuleKind;
  severity: "error" | "warning";
  /** File pairs of the edge (or leaving the unit) the rule checks. */
  checkedPairs: number;
  violations: number;
  newViolations: number;
  /** violated: a new violation; accepted: violations, all in the baseline; pass: none. */
  verdict: "pass" | "accepted" | "violated";
}

export interface ArchitectureUnit {
  /** manifests: folder or "(root)"; elements: element name, "element (instance)" with each, or "(unmatched)". */
  key: string;
  /** Manifest name (package.json `name`...), else the folder; for elements the element name. */
  name: string;
  /** Folder holding every file of the unit; "" for (root), (unmatched) or files across top-level folders. Paths for commands come from here, never from key. */
  folder: string;
  fileCount: number;
  /** Distinct directed file pairs with both ends in this unit. */
  internalEdgeCount: number;
  /** 0 = depends on no other unit; units in one cycle share a layer. */
  layer: number;
  role: UnitRole;
  confidence: UnitRoleInfo["confidence"];
  evidence: UnitRoleInfo["evidence"];
  /** forbid/allowOnly rules whose `from` names this unit's element, over the pairs leaving it. */
  rules?: UnitRuleCheck[];
  /** .NET unit that is a project folder: its solution folder path ("A / B"). */
  group?: string;
  /** .NET unit that is a project folder: the workspace-relative `.csproj`. */
  projectFile?: string;
  /** .NET unit that is a project folder: the solution file name that lists it. */
  solution?: string;
}

/** Where a unit edge comes from: seen in the code, declared by a ProjectReference, or both. */
export type UnitEdgeOrigin = "observed" | "declared" | "both";

/** A project file the .NET reader skipped or only partly read; `file` is workspace-relative with `/`, `reason` one line. */
export interface ProjectFileWarning {
  file: string;
  reason: string;
}

/** Where the effective version of a NuGet package comes from (#896). */
export type DotnetVersionSource = "inline" | "central" | "override" | "global" | "none";

/** One NuGet package reference of a .NET project (#896); every text is bounded and neutralized by the one analyzer mapper. */
export interface DotnetPackage {
  /** First-seen casing; identity is case-insensitive. */
  id: string;
  /** Effective version as written ("[1.0,2.0)", "1.*" kept); omitted when none. */
  version?: string;
  source: DotnetVersionSource;
  /** Workspace-relative file holding the reference. */
  declaredIn: string;
  /** File holding the effective version when it is not `declaredIn`. */
  versionIn?: string;
  /** Under a Condition (never evaluated); omitted = unconditional. */
  conditional?: true;
}

export type DotnetProjectProperty = "targetFrameworks" | "outputType" | "rootNamespace" | "assemblyName";

/** What the reader knows of one `.csproj`: packages, central package management and inherited properties (#896). */
export interface DotnetProjectInfo {
  /** Workspace-relative `.csproj`. */
  file: string;
  /** `TargetFrameworks` wins over `TargetFramework`; [] when neither is set (the SDK default applies). */
  targetFrameworks: string[];
  /** Omitted = not set in the project or its props (never inferred). */
  outputType?: string;
  rootNamespace?: string;
  assemblyName?: string;
  /** `ManagePackageVersionsCentrally` effectively true. */
  centralVersions: boolean;
  /** Sorted by lowercase id, then id; capped per project and per run. */
  packages: DotnetPackage[];
  /** Set whenever `packages` was cut by a cap: the count past the cut. */
  packagesTotal?: number;
  /** Props files read for this project, in application order. */
  props: string[];
  /** Winning file of a property, only when it is not the project itself. */
  inheritedFrom?: Partial<Record<DotnetProjectProperty, string>>;
  /** Candidates from conditional-only assignments (<= 8 values of <= 100 chars). */
  conditionalValues?: Partial<Record<DotnetProjectProperty, string[]>>;
  /** Why the list may be incomplete; deduped, <= 8 entries. */
  partial?: string[];
}

/** NuGet packages per project in MCP and CLI text and markdown; json and toon in the CLI stay complete. */
export const DOTNET_PACKAGES_CAP = 50;

/** .NET projects listed in MCP responses (the rest behind `graph-it architecture --level units --format json`). */
export const DOTNET_PROJECTS_CAP = 50;

/** Said by every surface whenever a .NET project exists: the props above the workspace root are never read. */
export const DOTNET_PROPS_ROOT_NOTE = "Build props above the workspace root are not read.";

export type DotnetFindingConfidence = "high" | "medium" | "low";

/** A C# project uses a file of a project it neither references nor reaches through its references (#898). Projects are workspace-relative folders ("." = workspace root). */
export interface UndeclaredReference {
  sourceProject: string;
  targetProject: string;
  /** The source `.csproj`, workspace-relative. */
  declaredIn: string;
  /** Distinct file pairs from a file of the source project to a file of the target project. */
  fileEdgeCount: number;
  /** First pair by path order; `line` absent when the analysis does not know it. */
  example: { source: string; target: string; line?: number };
  /** `medium` when something the reader cannot see (Directory.Build.props/targets, `<Import>`, a refused reference) may add the reference. */
  confidence: "high" | "medium";
}

/** A declared `ProjectReference` no file of the project needs; never more than low confidence (DI, reflection, XAML, analyzers). */
export interface UnusedReference {
  sourceProject: string;
  targetProject: string;
  declaredIn: string;
  confidence: "low";
}

/**
 * What every surface says next to an unused reference: the analysis reads type names, so a reference used only through
 * an extension method call (`WriteTo.Console()`), configuration, reflection or the build leaves no trace to find.
 */
/** Undeclared and unused references listed in full up to this many each (MCP, CLI text and markdown); the rest stays behind graph-it check-architecture json. */
export const DOTNET_REFERENCES_CAP = 50;

export const UNUSED_REFERENCE_NOTE =
  "Low confidence, never fails the check: the analysis reads type names, so a reference used only through extension-method calls (`WriteTo.Console()`), configuration or reflection, or kept for the build (analyzers, `ReferenceOutputAssembly=\"false\"`), looks unused.";

export interface DotnetReferenceFindings {
  undeclared: UndeclaredReference[];
  unused: UnusedReference[];
}

/** `upward`: to a unit at the same or a higher layer; `cycle`: both units in one cycle. */
export type ArchitectureUnitEdgeKind = "down" | "upward" | "cycle";

/**
 * How a unit cycle runs: `type-only` when every import between its units is type-only (#740),
 * `lazy` when the units no longer form a cycle without their dynamic import() pairs (#741).
 */
export type UnitCycleKind = "runtime" | "type-only" | "lazy";

export interface ArchitectureUnitEdge {
  from: string;
  to: string;
  /** Distinct directed file pairs from a file of `from` to a file of `to`. */
  fileEdgeCount: number;
  kind: ArchitectureUnitEdgeKind;
  /** File pairs whose every import is type-only (#745); absent when none. */
  typeOnlyEdgeCount?: number;
  /** Cycle edges only: how the cycle the edge belongs to runs (#745). */
  cycleKind?: UnitCycleKind;
  /** Rules that check at least one pair of this edge, by config order. */
  rules?: UnitRuleCheck[];
  /** Worst verdict of `rules`; absent without rules. */
  ruleVerdict?: UnitRuleCheck["verdict"];
  /** Omitted = observed. `declared`: ProjectReference only (`fileEdgeCount` 0). */
  origin?: UnitEdgeOrigin;
  /** The referencing `.csproj` (workspace-relative), when `origin` is declared or both. */
  declaredIn?: string;
  /** Of `fileEdgeCount`, the pairs between C# projects with no `ProjectReference` path between them (#898); absent = 0. */
  undeclaredFileEdgeCount?: number;
}

/** Units, layers and unit → unit edges of an architecture graph (buildArchitectureUnits). */
export interface ArchitectureUnits {
  context: ArchitectureGraphContext;
  units: ArchitectureUnit[];
  unitEdges: ArchitectureUnitEdge[];
  upwardEdges: number;
  /** Groups of two or more units that depend on each other. */
  cycles: number;
  /** Distinct layers of the units. */
  layerCount: number;
  /** Units per role, in role priority order; roles no unit has are left out. */
  roleCounts: Partial<Record<UnitRole, number>>;
  totals: { files: number; fileEdges: number; intraUnitEdges: number; interUnitEdges: number };
  /** elements: the declared elements of graphit.architecture.json; manifests: the detected projects. */
  unitsFrom: "elements" | "manifests";
  configFile?: string;
  baselineFile?: string;
  /** Present whenever a config was read; the check's warnings plus (unmatched) and overlap warnings. */
  configWarnings?: string[];
  /** Every rule of the config with its totals; absent without rules. */
  rules?: ArchitectureRuleSummary[];
  /** .NET project files skipped or partly read; omitted when none. Never capped here. */
  projectWarnings?: ProjectFileWarning[];
  /** C# undeclared and unused project references (#898); omitted when both are empty. */
  dotnetReferences?: DotnetReferenceFindings;
  /** Packages, central versions and inherited properties per .NET project (#896), sorted by file; never posted to the webview. */
  dotnetProjects?: DotnetProjectInfo[];
}

// ---------------------------------------------------------------------------
// Dependency structure matrix
// ---------------------------------------------------------------------------

/** Formulas stated with the numbers, never a verdict (#300). */
export const MATRIX_FORMULAS = {
  order: "Rows and columns share one order: layer 0 first (depends on no other row), the rows of a cycle together, then by label.",
  cell: "Cell (row, column) = distinct file pairs where a file of the row imports a file of the column; the diagonal counts the pairs inside the row.",
  upward: "In this order every dependency sits below the diagonal; a cell above it (upward) belongs to a cycle.",
  instability: "I = Ce / (Ca + Ce), Ce = outgoingPairs (efferent), Ca = incomingPairs (afferent), diagonal excluded; null when both are 0.",
};

export interface MatrixNode<Id> {
  id: Id;
  key: string;
  label: string;
  /** Distinct file pairs with both ends in this node: its diagonal cell. */
  internalEdgeCount: number;
}

export interface MatrixRow<Id> extends MatrixNode<Id> {
  layer: number;
  /** Index in `cycles` of the cycle this row belongs to. */
  cycle?: number;
  /** Ce: file pairs from this row to the other rows, and the rows they reach. */
  outgoingPairs: number;
  outgoingGroups: number;
  /** Ca: file pairs from the other rows to this row, and the rows they come from. */
  incomingPairs: number;
  incomingGroups: number;
  /** Ce / (Ca + Ce), rounded to 2 decimals; null without any pair across the row's boundary. */
  instability: number | null;
}

export interface MatrixCell {
  /** Row and column indexes in `rows`. */
  row: number;
  column: number;
  fileEdgeCount: number;
  /** Of `fileEdgeCount`, the pairs whose every import is type-only (#745); absent when none. */
  typeOnlyEdgeCount?: number;
  /** Above the diagonal: the row imports a row placed after it. */
  upward: boolean;
  /** Omitted = observed. */
  origin?: UnitEdgeOrigin;
  /** Of `fileEdgeCount`, the undeclared C# project pairs (#898); absent = 0. */
  undeclaredFileEdgeCount?: number;
}

export interface ArchitectureMatrix<Id extends number | string = number | string> {
  rows: MatrixRow<Id>[];
  /** Non-zero cells only, the diagonal included, by row then column. */
  cells: MatrixCell[];
  /** Groups of two or more rows that depend on each other; their rows are contiguous. */
  cycles: { firstRow: number; lastRow: number; members: string[] }[];
  totals: { rows: number; cells: number; fileEdges: number; intraEdges: number; interEdges: number; upwardCells: number };
  formulas: typeof MATRIX_FORMULAS;
}

// ---------------------------------------------------------------------------
// Coupling: most coupled pairs and bridging files (#342)
// ---------------------------------------------------------------------------

export const COUPLING_FORMULAS = {
  coupledPair: "Pair weight fileEdgeCount = aToB + bToA, the distinct file pairs between the two rows in both directions; mutual when both are above 0.",
  bridgingFile: "A file bridges when its import pairs (imports or importedBy) cross into 2 or more rows other than its own; groupCount = those rows, fileEdgeCount = their pairs.",
  evidence: "The first file pairs (source, target) by path, at most 3 per item; the counts cover every pair.",
};

export interface FilePair {
  source: string;
  target: string;
}

/** Two rows of the level coupled by file pairs, `a` before `b` in the matrix order. */
export interface CoupledPair<Id> {
  a: Id;
  b: Id;
  aLabel: string;
  bLabel: string;
  aToB: number;
  bToA: number;
  fileEdgeCount: number;
  mutual: boolean;
  evidence: FilePair[];
}

export interface BridgingFile<Id> {
  file: string;
  group: Id;
  groupLabel: string;
  groupCount: number;
  fileEdgeCount: number;
  /** One entry per other row the file touches, in the matrix order. */
  links: { group: Id; label: string; imports: number; importedBy: number; evidence: FilePair[] }[];
}

export interface ArchitectureCoupling<Id extends number | string = number | string> {
  /** Heaviest first; every pair of rows joined by at least one file pair. */
  coupledPairs: CoupledPair<Id>[];
  /** Most rows touched first, then most pairs, then by path. */
  bridgingFiles: BridgingFile<Id>[];
  formulas: typeof COUPLING_FORMULAS;
}

// ---------------------------------------------------------------------------
// Declared rules (graphit.architecture.json)
// ---------------------------------------------------------------------------

export const ARCHITECTURE_RULE_KINDS = ["forbid", "allowOnly", "noCycles"] as const;
export type ArchitectureRuleKind = (typeof ARCHITECTURE_RULE_KINDS)[number];

export interface ArchitectureRuleSummary {
  name: string;
  kind: ArchitectureRuleKind;
  severity: "error" | "warning" | "off";
  reason?: string;
  /** Violating file pairs, and those absent from the baseline. */
  violations: number;
  newViolations: number;
  /** Distinct element (or unit) pairs of the violations, most pairs first. */
  elementPairs: { from: string; to: string; count: number }[];
}

export interface ArchitectureCheckTotals {
  files: number;
  unmatchedFiles: number;
  rules: number;
  brokenRules: number;
  violations: number;
  newViolations: number;
  errors: number;
  newErrors: number;
  warnings: number;
  resolved: number;
}

// ---------------------------------------------------------------------------
// Dependents by group
// ---------------------------------------------------------------------------

export interface DependentGroup {
  /** Group key ("" for the unassigned files). */
  key: string;
  label: string;
  /** Files importing a seed file directly (depth 1). */
  directFiles: number;
  /** Every reached file of the group. */
  transitiveFiles: number;
  minDepth: number;
}

export interface DependentFile {
  relativePath: string;
  /** 1 = imports a seed file directly. */
  depth: number;
}

// ---------------------------------------------------------------------------
// Structure diff of a review (#345): units and folder groups, base against head
// ---------------------------------------------------------------------------

export type StructureStatus = "ADDED" | "REMOVED" | "CHANGED" | "RENAMED";
export type StructureLevel = "units" | "groups";

/** An absent side means the item is missing there. */
export interface StructureCount {
  before?: number;
  after?: number;
}

export interface StructureItemDiff {
  status: StructureStatus;
  /** Head key; base key when REMOVED. Units: unit key. Groups: folder group key. */
  key: string;
  /** Base key when RENAMED (also set on a CHANGED group that moved to another unit). */
  previousKey?: string;
  name: string;
  /** Groups only: owning unit key (head; base when REMOVED). */
  unit?: string;
  /** Groups only: the base owning unit, when it changed. */
  previousUnit?: string;
  fileCount: StructureCount;
  /** Units only. */
  role?: { before?: string; after?: string };
}

export interface StructureEdgeDiff {
  status: "ADDED" | "REMOVED" | "CHANGED";
  /** Item keys in the head key space (a matched base item shows its head key; a REMOVED item its base key). */
  from: string;
  to: string;
  /** Distinct file pairs. */
  pairs: StructureCount;
  /** REMOVED only: the ends (`from`/`to`) that are base keys with no head match, i.e. a REMOVED item, not the head item of that key. */
  gone?: ("from" | "to")[];
}

/** `file` is the head path; `from` and `to` are item keys, base then head. */
export interface StructureMovedFile {
  file: string;
  from: string;
  to: string;
}

export interface StructureCycleDiff {
  /** ADDED: appeared; REMOVED: resolved. */
  status: "ADDED" | "REMOVED";
  /** Sorted item keys. */
  members: string[];
  /** REMOVED only: base keys of members with no head match (a REMOVED item). Base keys, as in `members`. */
  gone?: string[];
}

export interface StructureLevelDiff {
  items: StructureItemDiff[];
  edges: StructureEdgeDiff[];
  cycles: StructureCycleDiff[];
  movedFiles: StructureMovedFile[];
  /** Compared sizes, so "unchanged" is never empty. */
  compared: { items: StructureCount; edges: StructureCount; unchangedItems: number; unchangedEdges: number };
}

export interface ArchitectureStructureDiff {
  /** changed: any item, edge, cycle or moved file differs. empty: neither side has an analyzable file. */
  verdict: "changed" | "unchanged" | "empty";
  units: StructureLevelDiff;
  groups: StructureLevelDiff;
  /** Analyzed files per side. */
  files: StructureCount;
  /** Files mapped by Git rename detection, and whether Git read them all. */
  renames: { mapped: number; complete: boolean };
  /** Shown to the user whatever the format. */
  warnings: string[];
}
