/**
 * What a diff does to the declared architecture (#443): the rules of graphit.architecture.json
 * checked on the base and on the head of a review, then compared, so review-pr can say whether
 * the change degrades or improves the architecture.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import * as path from "node:path";
import type { ArchitectureRuleSummary, ArchitectureStructureDiff } from "../../shared/architecture-model";
import type { GraphEdge } from "../../shared/graph-types";
import { normalizePath } from "../../shared/path";
import { LanguageService } from "../LanguageService";
import { isProjectLink } from "../types";
import { fileEdge } from "../spider/SpiderGraphCrawler";
import { PathResolver } from "../utils/PathResolver";
import { resolveFileImports } from "../utils/resolveFileImports";
import { describeSkippedFiles, relativeSkippedFiles } from "../utils/skippedFiles";
import { buildArchitectureGraph, type AnalyzeFile } from "./ArchitectureGraphBuilder";
import { readFromIndex, recordImports, reuseHeadImports, type HeadImports, type IndexedImports, type ReviewChange } from "./reviewBaseImports";
import {
  ARCHITECTURE_BASELINE_FILE,
  ARCHITECTURE_CONFIG_FILE,
  ArchitectureRulesFileError,
  checkGraphArchitecture,
  MAX_BASELINE_BYTES,
  MAX_CONFIG_BYTES,
  parseArchitectureConfig,
  parseBaseline,
  readWorkspaceFile,
  unitCyclePairs,
  type ArchitectureConfig,
  type ArchitectureViolation,
  type BaselineEntry,
} from "./architectureRules";
import {
  buildStructureSnapshot,
  capped,
  compareStructure,
  namedChanges,
  type CompareStructureOptions,
  type NamedChanges,
  type RenameInfo,
  type StructureSnapshot,
} from "./architectureStructure";

/** One import between two files, as a violation or a unit cycle reports it. */
export type ArchitecturePair = Pick<ArchitectureViolation, "source" | "target" | "line" | "from" | "to" | "cycle">;

export interface ArchitecturePairDiff<T extends ArchitecturePair = ArchitecturePair> {
  /** File pairs found at the head, not at the base. */
  newViolations: T[];
  /** File pairs found at the base, no longer at the head. */
  resolvedViolations: ArchitecturePair[];
  /** File pairs found at both. */
  unchanged: number;
}

/** A new violation, and whether the head baseline accepts it (graph-it check-architecture then passes). */
export type NewArchitectureViolation = ArchitecturePair & { accepted: boolean };

/** One rule the head checks: its new, resolved and unchanged violations against the base. */
export interface ArchitectureRuleReview extends Pick<ArchitectureRuleSummary, "name" | "kind" | "severity" | "reason">, ArchitecturePairDiff<NewArchitectureViolation> {}

export type { NamedChanges };

/** What the diff changes in graphit.architecture.json and its baseline. */
export interface ArchitectureConfigChange {
  rules: NamedChanges;
  elements: NamedChanges;
  /** The declared unit roles changed. */
  roles: boolean;
  /** Violations the diff adds to the baseline (accepts), and baseline entries it removes. */
  baseline: { added: BaselineEntry[]; removed: BaselineEntry[] };
}

export interface ArchitectureReview {
  /** degraded: a new violation or unit cycle; improved: resolved ones and none new; else unchanged. */
  verdict: "degraded" | "improved" | "unchanged";
  configFile: string;
  /** New error violations the head baseline does not accept: they raise the review risk and fail the Review Gate. */
  newErrors: number;
  rules: ArchitectureRuleReview[];
  /** Import cycles between detected projects (manifest units, never the declared elements), whatever the rules. JSON name kept (#776). */
  unitCycles: ArchitecturePairDiff;
  /** Present when the diff edits the config or its baseline. */
  configChange?: ArchitectureConfigChange;
}

/** The rules files of one tree, its import graph, and its check when a config applies to it. */
export interface ArchitectureSide {
  config?: ArchitectureConfig;
  baseline?: BaselineEntry[];
  /** Every file import of the tree, workspace-relative; a Rust `mod x;` is a containment edge (#595). Absent when the tree was not analyzed. */
  imports?: GraphEdge[];
  check?: {
    violations: ArchitectureViolation[];
    rules: ArchitectureRuleSummary[];
    unitCycles: ArchitecturePair[];
  };
  /** The units and folder groups of the tree (analyzer-internal: never in src/shared). */
  structure?: StructureSnapshot;
}

/** The head config or baseline of a review is invalid: the review cannot go on (message `<ref>: <reason>`). */
export class ArchitectureReviewError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ArchitectureReviewError";
  }
}

/** What reviewArchitecture reads: the workspace, its warmed imports, and copies of Git refs. */
export interface ArchitectureReviewHost {
  workspaceRoot: string;
  /** Imports of a workspace file, read from the file, e.g. `(file) => spider.analyze(file)`. */
  analyzeFile: AnalyzeFile;
  /** The saved imports of the workspace. Absent, or without `changes`: every head file is parsed. */
  index?: IndexedImports;
  /** Runs `read` on a private copy of the tracked files of a Git ref. */
  withRefTree<T>(ref: string, read: (directory: string, limitations: string[]) => Promise<T>): Promise<T>;
  /** The commit `git diff base...head` compares `head` with. */
  mergeBase(base: string, head: string): Promise<string>;
  /** Git renames from `from` to `to` (undefined: the working tree), base path -> head path. Absent: no rename information (a warning). */
  renames?(from: string, to: string | undefined): Promise<RenameInfo>;
  /** Files that differ from `from` to `to` (undefined: the working tree, untracked files included). Absent or failing: every base file is parsed. */
  changes?(from: string, to: string | undefined): Promise<readonly ReviewChange[]>;
  /** Called once the head is read: the index then holds every file of the working tree as it is on disk. */
  onHeadRead?(): void;
  /** Locates the WASM parsers of the non-TypeScript languages. */
  extensionPath?: string;
}

const pairKey = (pair: ArchitecturePair) => `${normalizePath(pair.source)}\0${normalizePath(pair.target)}`;
const entryKey = (entry: BaselineEntry) => `${entry.rule}\0${normalizePath(entry.source)}\0${normalizePath(entry.target)}`;
const toPair = ({ source, target, line, from, to, cycle }: ArchitecturePair): ArchitecturePair =>
  ({ source, target, ...(line === undefined ? {} : { line }), from, to, ...(cycle === undefined ? {} : { cycle }) });

/** `renewed`: a head pair also at the base that still counts as new (its baseline acceptance was dropped). */
function diffPairs<T extends ArchitecturePair>(base: readonly ArchitecturePair[], head: readonly T[], renewed: (pair: T) => boolean = () => false): ArchitecturePairDiff<T> {
  const before = new Set(base.map(pairKey));
  const after = new Set(head.map(pairKey));
  const newViolations = head.filter((pair) => !before.has(pairKey(pair)) || renewed(pair));
  return {
    newViolations,
    resolvedViolations: base.filter((pair) => !after.has(pairKey(pair))).map(toPair),
    unchanged: head.length - newViolations.length,
  };
}

function configChange(base: ArchitectureSide, head: ArchitectureSide): ArchitectureConfigChange {
  const rules = (side: ArchitectureSide) => new Map((side.config?.rules ?? []).map((rule) => [rule.name, rule]));
  const elements = (side: ArchitectureSide) => new Map(Object.entries(side.config?.elements ?? {}));
  const accepted = (side: ArchitectureSide) => new Set((side.baseline ?? []).map(entryKey));
  const [before, after] = [accepted(base), accepted(head)];
  return {
    rules: namedChanges(rules(base), rules(head)),
    elements: namedChanges(elements(base), elements(head)),
    roles: JSON.stringify(base.config?.roles ?? {}) !== JSON.stringify(head.config?.roles ?? {}),
    baseline: {
      added: (head.baseline ?? []).filter((entry) => !before.has(entryKey(entry))),
      removed: (base.baseline ?? []).filter((entry) => !after.has(entryKey(entry))),
    },
  };
}

/**
 * Compares the checks of the base and the head, rule by rule (by name). Only the rules the
 * head checks are compared: a rule the diff removes or switches off resolves nothing.
 */
export function compareArchitecture(base: ArchitectureSide, head: ArchitectureSide, rulesFilesChanged: boolean): ArchitectureReview {
  const violationsOf = (side: ArchitectureSide, rule: string) => (side.check?.violations ?? []).filter((violation) => violation.rule === rule);
  const rules = (head.check?.rules ?? []).filter((rule) => rule.severity !== "off").map((rule): ArchitectureRuleReview => {
    const headViolations = violationsOf(head, rule.name).map((violation) => ({ ...toPair(violation), accepted: !violation.new }));
    // Accepted by the base baseline, no longer by the head's: check-architecture fails on it again.
    const acceptedAtBase = new Set(violationsOf(base, rule.name).filter((violation) => !violation.new).map(pairKey));
    return {
      name: rule.name,
      kind: rule.kind,
      severity: rule.severity,
      ...(rule.reason === undefined ? {} : { reason: rule.reason }),
      ...diffPairs(violationsOf(base, rule.name), headViolations, (violation) => !violation.accepted && acceptedAtBase.has(pairKey(violation))),
    };
  });
  const unitCycles = diffPairs(base.check?.unitCycles ?? [], (head.check?.unitCycles ?? []).map(toPair));
  const newErrors = rules
    .filter((rule) => rule.severity === "error")
    .reduce((total, rule) => total + rule.newViolations.filter((violation) => !violation.accepted).length, 0);
  const diffs = [...rules, unitCycles];
  let verdict: ArchitectureReview["verdict"] = "unchanged";
  if (diffs.some((diff) => diff.newViolations.length > 0)) verdict = "degraded";
  else if (diffs.some((diff) => diff.resolvedViolations.length > 0)) verdict = "improved";
  return {
    verdict,
    configFile: ARCHITECTURE_CONFIG_FILE,
    newErrors,
    rules,
    unitCycles,
    ...(rulesFilesChanged ? { configChange: configChange(base, head) } : {}),
  };
}

/** Imports of a file of a tree copied from Git, read as Spider.analyze reads the workspace. */
export function treeAnalyzer(root: string, extensionPath?: string): AnalyzeFile {
  const language = new LanguageService(root, undefined, extensionPath);
  const resolver = new PathResolver(undefined, true, root);
  return async (filePath) => {
    const analyzer = language.getAnalyzer(filePath);
    // Code edges only: .NET project links never reach the review (#958 D4).
    const parsed = (await analyzer.parseImports(filePath)).filter((dep) => !isProjectLink(dep));
    return (await resolveFileImports(analyzer, filePath, parsed, (resolved) => resolver.isWithinWorkspace(resolved))).dependencies;
  };
}

/**
 * Every file import of the tree at `root`, workspace-relative (a Rust `mod x;` is a containment edge,
 * #595), with the architecture graph it was read from; a file that cannot be analyzed is a limitation.
 */
export async function readTreeImports(root: string, ref: string, analyzeFile: AnalyzeFile, limitations: string[]) {
  const relative = (file: string) => normalizePath(path.relative(root, normalizePath(file)));
  // The architecture graph leaves Rust `mod` edges out; the cycle check needs them to drop their pair.
  // Kept per file: the builder may ask twice for one, and its last answer is the right one.
  const containment = new Map<string, GraphEdge[]>();
  const graph = await buildArchitectureGraph(root, async (filePath) => {
    const dependencies = await analyzeFile(filePath);
    const source = relative(filePath);
    containment.set(source, dependencies.flatMap((dependency) => {
      const target = relative(dependency.path);
      // Same in-root guard as the graph's own edges.
      return dependency.type === "mod" && !target.startsWith("..") && !path.isAbsolute(target) ? [fileEdge(source, target, { type: "mod" })] : [];
    }));
    return dependencies;
  });
  // Name each refused file and why: a refused consumer is absent from the consumers, so the count alone hides it.
  const skipped = describeSkippedFiles(relativeSkippedFiles(graph.failedFiles.map(({ filePath, skipReason }) => ({ file: filePath, reason: skipReason })), root));
  if (skipped) limitations.push(`Import graph at ${ref}: ${skipped}`);
  const imports: GraphEdge[] = [...graph.edges.map((edge) => ({ source: edge.sourceRelative, target: edge.targetRelative })), ...graph.nodes.flatMap((node) => containment.get(relative(node.path)) ?? [])];
  return { graph, imports };
}

/** How a side takes its config for the rules and for the structure; `tolerant`: an invalid config or baseline is reported, not thrown (the base). */
interface SideOptions {
  rulesFor: (config: ArchitectureConfig | undefined) => ArchitectureConfig | undefined;
  structureFor: (config: ArchitectureConfig | undefined) => ArchitectureConfig | undefined;
  tolerant: boolean;
}

/** Longest config error text a warning or limitation quotes: Zod and JSON messages echo the refused file. */
const MAX_REASON_CHARS = 240;

/**
 * The config and baseline of the tree at `root`. At the head a refused file is an ArchitectureReviewError;
 * at the base (`tolerant`) a refused config is `invalid` (the head's replaces it) and a refused baseline
 * is a limitation, the base config kept.
 */
async function readRulesFiles(root: string, ref: string, tolerant: boolean, limitations: string[]) {
  const parse = async <T>(file: string, maxBytes: number, parseText: (text: string) => T): Promise<{ value?: T; invalid?: string }> => {
    try {
      const text = await readWorkspaceFile(root, file, maxBytes);
      return { value: text === undefined ? undefined : parseText(text) };
    } catch (error) {
      if (!(error instanceof ArchitectureRulesFileError)) throw error;
      if (!tolerant) throw new ArchitectureReviewError(`${ref}: ${error.message}`, { cause: error });
      return { invalid: error.message.slice(0, MAX_REASON_CHARS) };
    }
  };
  const config = await parse(ARCHITECTURE_CONFIG_FILE, MAX_CONFIG_BYTES, parseArchitectureConfig);
  const baseline = await parse(ARCHITECTURE_BASELINE_FILE, MAX_BASELINE_BYTES, parseBaseline);
  if (baseline.invalid !== undefined) limitations.push(`${ref}: ${baseline.invalid}; the base baseline is ignored, so its accepted violations count as found at the base.`);
  return { config: config.value, baseline: baseline.value, invalid: config.invalid };
}

/**
 * The rules files and the whole import graph of the tree at `root` (one read of every file's imports, shared by
 * the import-cycle check, the rules and the structure snapshot).
 */
async function readSide(root: string, ref: string, analyzeFile: AnalyzeFile, options: SideOptions, limitations: string[]): Promise<ArchitectureSide> {
  try {
    const { config, baseline, invalid } = await readRulesFiles(root, ref, options.tolerant, limitations);
    const { graph, imports } = await readTreeImports(root, ref, analyzeFile, limitations);
    const structureConfig = options.structureFor(config);
    let configFrom: StructureSnapshot["configFrom"] = "none";
    if (config !== undefined) configFrom = "own";
    else if (structureConfig !== undefined) configFrom = "head";
    const structure = buildStructureSnapshot(graph, root, structureConfig, { configFrom, ...(invalid === undefined ? {} : { configError: invalid }) });
    const rules = options.rulesFor(config);
    if (rules === undefined) return { config, baseline, imports, structure };
    const { assignment, check } = checkGraphArchitecture(graph, root, rules, baseline);
    return { config, baseline, imports, structure, check: { violations: check.violations, rules: check.rules, unitCycles: unitCyclePairs(graph, assignment) } };
  } catch (error) {
    if (error instanceof ArchitectureReviewError) throw error;
    throw new Error(`${ref}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** The head and base trees of one review, read once for the import-cycle check and the architecture rules. */
export interface ReviewTrees {
  head: ArchitectureSide;
  base: ArchitectureSide;
  limitations: string[];
  /** Git renames from the base to the head; absent when the host cannot tell. */
  renames?: RenameInfo;
  /** The head is the working tree. */
  workingTree?: boolean;
}

/** Reads the working tree from the index when Git tells what changed: nothing else says where the index may be behind. */
async function workingTreeReader({ index, analyzeFile, changes }: ArchitectureReviewHost, baseRef: string): Promise<AnalyzeFile> {
  const listed = index && (await changes?.(baseRef, undefined).catch(() => undefined));
  return index && listed ? readFromIndex(index, analyzeFile, listed) : analyzeFile;
}

/**
 * Reads the head (the working tree and its warmed imports at "HEAD", else a copy of the ref) and the
 * base (a copy of `baseRef`, or of its merge base with an explicit head, as `git diff` compares). The
 * rules are checked on both when the head has a config, with the head config when the base has none.
 * The base parses only the files whose imports the diff can change (#1032).
 */
export async function readReviewTrees(host: ArchitectureReviewHost, baseRef: string, headRef: string): Promise<ReviewTrees> {
  const limitations: string[] = [];
  const workingTree = headRef === "HEAD";
  // One base for both reads: the tree compared and the commit the renames start from.
  const baseTreeRef = workingTree ? baseRef : await host.mergeBase(baseRef, headRef);
  // Settles (never rejects) while the trees are read.
  const renames = host.renames?.(baseTreeRef, workingTree ? undefined : headRef).catch((): RenameInfo =>
    // A fixed reason: Git's message holds absolute paths and the command line, and the warning reaches PR comments.
    ({ moves: new Map(), complete: false, reason: "git error" }));
  const headImports: HeadImports = new Map();
  const head = workingTree
    ? await readSide(host.workspaceRoot, headRef, recordImports(host.workspaceRoot, await workingTreeReader(host, baseTreeRef), headImports), { rulesFor: (config) => config, structureFor: (config) => config, tolerant: false }, limitations)
    : await host.withRefTree(headRef, (directory, copyLimitations) => {
      limitations.push(...copyLimitations);
      return readSide(directory, headRef, recordImports(directory, treeAnalyzer(directory, host.extensionPath), headImports), { rulesFor: (config) => config, structureFor: (config) => config, tolerant: false }, limitations);
    });
  host.onHeadRead?.();
  // Listed once the head is read: a file edited meanwhile is then parsed again, never reused.
  const changes = host.changes?.(baseTreeRef, workingTree ? undefined : headRef).catch(() => undefined);
  const base = await host.withRefTree(baseTreeRef, async (directory, copyLimitations) => {
    limitations.push(...copyLimitations);
    const parse = treeAnalyzer(directory, host.extensionPath);
    const diff = await changes;
    // Without a head config there is nothing to compare: the base rules are not checked.
    const options: SideOptions = { rulesFor: (config) => head.config && (config ?? head.config), structureFor: (config) => config ?? head.config, tolerant: true };
    const headRoot = workingTree ? host.workspaceRoot : undefined;
    return readSide(directory, baseRef, diff ? reuseHeadImports(directory, parse, headImports, diff, headRoot) : parse, options, limitations);
  });
  return { head, base, limitations, ...(renames === undefined ? {} : { renames: await renames }), workingTree };
}

/** Ref names the structure warnings quote when the caller passes none. */
const DEFAULT_REFS: CompareStructureOptions["refs"] = { base: "base", head: "head" };

/**
 * Compares the rules of the head and base trees, with the limitations of reading them; no review when neither
 * has a config. The structure (units and folder groups) is compared whether or not a config exists, when both sides carry a snapshot.
 */
export function reviewArchitecture({ head, base, limitations, renames, workingTree }: ReviewTrees, changedFiles: readonly string[], refs: CompareStructureOptions["refs"] = DEFAULT_REFS):
  { review?: ArchitectureReview; structure?: ArchitectureStructureDiff; headUnitEdges?: ReadonlyMap<string, number>; limitations: string[] } {
  const structure = base.structure && head.structure ? compareStructure(base.structure, head.structure, { renames, refs, workingTree }) : undefined;
  // The delta SVG draws the unchanged unit edges from the head map (#843); the review result never carries it.
  const headUnitEdges = head.structure ? { headUnitEdges: head.structure.units.edges } : {};
  if (head.config === undefined && base.config === undefined) return { ...(structure ? { structure } : {}), ...headUnitEdges, limitations };
  const rulesFilesChanged = changedFiles.some((file) => [ARCHITECTURE_CONFIG_FILE, ARCHITECTURE_BASELINE_FILE].includes(normalizePath(file)));
  return { review: compareArchitecture(base, head, rulesFilesChanged), ...(structure ? { structure } : {}), ...headUnitEdges, limitations };
}

/** The architecture section of the review-pr markdown report; `safe` sanitizes table cells and list items. */
export function renderArchitectureMarkdown(review: ArchitectureReview, safe: (value: string) => string): string[] {
  const pair = (rule: string, { source, target, line, from, to, cycle }: ArchitecturePair) =>
    `- ${safe(rule)}: ${safe(source)}${line === undefined ? "" : ":" + line} -> ${safe(target)} (${safe(from)} -> ${safe(to)}${cycle === "type-only" ? ", type-only cycle" : ""})`;
  const projectCycle = ({ source, target, line, from, to, cycle }: ArchitecturePair) =>
    `- cycle between detected projects ${safe(from)}, ${safe(to)}: ${safe(source)}${line === undefined ? "" : ":" + line} -> ${safe(target)}${cycle === "type-only" ? " (type-only cycle)" : ""}`;
  const rows = review.rules.map((rule) =>
    `| ${safe(rule.name)} | ${rule.severity} | ${rule.newViolations.length} | ${rule.resolvedViolations.length} | ${rule.unchanged} |`);
  const added = review.rules.flatMap((rule) => rule.newViolations.map((violation) =>
    `${pair(rule.name, violation)}${violation.accepted ? " — accepted by the baseline" : ""}`));
  const resolved = review.rules.flatMap((rule) => rule.resolvedViolations.map((violation) => pair(rule.name, violation)));
  const { unitCycles, configChange } = review;
  const names = (what: string, changes: NamedChanges) => (["added", "removed", "changed"] as const)
    .filter((kind) => changes[kind].length > 0)
    .map((kind) => `- ${what} ${kind}: ${changes[kind].map(safe).join(", ")}`);
  const config = configChange === undefined ? [] : [
    "", `#### ${safe(review.configFile)} or its baseline changed`,
    ...names("Rules", configChange.rules),
    ...names("Elements", configChange.elements),
    ...(configChange.roles ? ["- Unit roles changed"] : []),
    ...(configChange.baseline.added.length + configChange.baseline.removed.length > 0
      ? [`- Baseline: ${configChange.baseline.added.length} violation(s) accepted, ${configChange.baseline.removed.length} entry(ies) removed`]
      : []),
  ];
  return [
    "", `### Architecture rules: ${review.verdict.toUpperCase()}`,
    "",
    `New error violations: ${review.newErrors}. Detected-project cycles: ${unitCycles.newViolations.length} new, ${unitCycles.resolvedViolations.length} resolved, ${unitCycles.unchanged} unchanged.`,
    ...(rows.length > 0 ? ["", "| Rule | Severity | New | Resolved | Unchanged |", "| --- | --- | ---: | ---: | ---: |", ...rows] : []),
    ...capped("#### New violations", added),
    ...capped("#### Resolved violations", resolved),
    ...capped("#### New cycles between detected projects", unitCycles.newViolations.map(projectCycle)),
    ...capped("#### Resolved cycles between detected projects", unitCycles.resolvedViolations.map(projectCycle)),
    ...config,
  ];
}
