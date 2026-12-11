/**
 * The units of a workspace, as every surface draws them (#776): the declared elements of
 * graphit.architecture.json when it declares any, else the detected projects, with the rules
 * attached to the unit edges they check. The only code that builds units.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import { createHash } from "node:crypto";
import type { ArchitectureUnit, ArchitectureUnitEdge, ArchitectureUnits, DotnetReferenceFindings, UnitRuleCheck } from "../../shared/architecture-model";
import { normalizePath } from "../../shared/path";
import type { ArchitectureGraph } from "./ArchitectureGraphBuilder";
import {
  ARCHITECTURE_CONFIG_FILE,
  checkArchitecture,
  declaredUnitPatterns,
  jsonPath,
  label,
  loadArchitectureRules,
  MAX_CONFIG_BYTES,
  readWorkspaceFile,
  resolveElements,
  type ArchitectureConfig,
  type BaselineEntry,
  type Membership,
  type ResolvedElements,
  type WorkspaceArchitectureCheck,
} from "./architectureRules";
import { assignUnits, buildArchitectureUnits, byCodeUnit, type UnitAssignment, type UnitSource } from "./architectureUnits";
import { createFileOwners, filesOutsideProjects } from "./dotnetFileOwners";
import { DotnetSolutionError, getDotnetGraph, shown, type DotnetGraph } from "./dotnetProjects";
import { dotnetReferenceFindings, MAX_UNUSED_REFS } from "./dotnetReferences";
import { matchesWildcard } from "./unitRoles";

/** Element unit of the files no element selects: never dropped, always warned about. */
export const UNMATCHED_UNIT = "(unmatched)";

export type { UnitSource } from "./architectureUnits";

export interface WorkspaceUnitsOptions {
  /** Workspace-relative config; false reads none (detected projects only). Default graphit.architecture.json; a missing default file means no config. */
  config?: string | false;
  /** As ArchitectureRulesFileNames.baseline. */
  baseline?: string | false;
}

export interface WorkspaceUnits extends UnitSource {
  /** The detected (manifest) assignment: `unit`/`role` selectors and noCycles "units" read it. */
  detected: UnitAssignment;
  /** The rule check when a config was read (also with no elements: its configWarnings still apply). */
  check?: WorkspaceArchitectureCheck;
}

type Rule = ArchitectureConfig["rules"][number];
type Edge = ArchitectureGraph["edges"][number];

const asList = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : [value].flat() as T[]);

/** Reads the config and baseline, then calls workspaceUnits. Throws ArchitectureRulesFileError on a refused config. */
export async function loadWorkspaceUnits(graph: ArchitectureGraph, workspaceRoot: string, options: WorkspaceUnitsOptions = {}): Promise<WorkspaceUnits> {
  if (options.config === false) return workspaceUnits(graph, workspaceRoot);
  const configFile = normalizePath(options.config ?? ARCHITECTURE_CONFIG_FILE);
  // Only the default file may be missing: a named one must exist (loadArchitectureRules says so).
  if (options.config === undefined && await readWorkspaceFile(workspaceRoot, configFile, MAX_CONFIG_BYTES) === undefined) {
    return workspaceUnits(graph, workspaceRoot);
  }
  const { config, baseline, baselineFile } = await loadArchitectureRules(workspaceRoot, { config: configFile, baseline: options.baseline });
  return workspaceUnits(graph, workspaceRoot, config, baseline, { configFile, baselineFile });
}

/** The deepest folder holding every file, "" when they share none. */
function commonFolder(files: readonly string[]): string {
  let shared = files[0]?.split("/").slice(0, -1) ?? [];
  for (const file of files) {
    const folders = file.split("/");
    const same = shared.findIndex((folder, index) => folders[index] !== folder || index >= folders.length - 1);
    if (same >= 0) shared = shared.slice(0, same);
  }
  return shared.join("/");
}

/** The detected projects an element made of one `unit` selector selects: its unit then keeps that project's name (#774). */
function singleUnitName(element: ArchitectureConfig["elements"][string], detected: UnitAssignment): string | undefined {
  const patterns = asList(element.unit);
  if (patterns.length !== 1 || element.path !== undefined || element.role !== undefined) return undefined;
  const selected = [...detected.names].filter(([key, name]) => matchesWildcard(patterns[0], key) || matchesWildcard(patterns[0], name));
  return selected.length === 1 ? selected[0][1] : undefined;
}

/**
 * Each file goes to the first declared element selecting it (one unit per instance with each),
 * else to `(unmatched)`. An element first for no file is no unit (init's acyclic-units). Warns
 * about unmatched files and about an element unit that loses files to an earlier element.
 */
function elementAssignment(config: ArchitectureConfig, files: readonly string[], detected: UnitAssignment, elements: ResolvedElements) {
  const unitOf = new Map<string, string>();
  const elementOf = new Map<string, string>();
  const filesOf = new Map<string, string[]>();
  const lost = new Map<string, number>();
  for (const file of files) {
    const [first, ...others] = elements.membership.get(file)!;
    const key = first === undefined ? UNMATCHED_UNIT : label(first[0], first[1]);
    unitOf.set(file, key);
    if (first !== undefined) elementOf.set(key, first[0]);
    filesOf.set(key, [...filesOf.get(key) ?? [], file]);
    for (const [element] of others) lost.set(`${element}\0${first[0]}`, (lost.get(`${element}\0${first[0]}`) ?? 0) + 1);
  }
  const names = new Map<string, string>();
  const folders = new Map<string, string>();
  for (const [key, unitFiles] of filesOf) {
    const element = elementOf.get(key);
    names.set(key, (element === undefined ? undefined : singleUnitName(config.elements[element], detected)) ?? key);
    folders.set(key, key === UNMATCHED_UNIT ? "" : commonFolder(unitFiles));
  }
  const unitElements = new Set(elementOf.values());
  const warnings = [
    ...[...lost].filter(([pair]) => unitElements.has(pair.split("\0")[0])).map(([pair, count]) => {
      const [element, first] = pair.split("\0");
      return `$.elements${jsonPath([element]).slice(1)}: ${count} of its ${count === 1 ? "files is" : "files are"} also in "${first}", declared first: drawn in unit "${first}"`;
    }),
    ...(filesOf.has(UNMATCHED_UNIT)
      ? [`$.elements: ${filesOf.get(UNMATCHED_UNIT)!.length} ${filesOf.get(UNMATCHED_UNIT)!.length === 1 ? "file matches" : "files match"} no element; drawn in unit "${UNMATCHED_UNIT}"`]
      : []),
  ];
  const assignment: UnitAssignment = { unitOf, names, folders, kinds: detected.kinds, ...elementDotnet(detected, unitOf) };
  return { assignment, elementOf, warnings };
}

/** The project graph of the detected assignment with its projects mapped to element units; nothing outside a .NET workspace. */
function elementDotnet(detected: UnitAssignment, unitOf: ReadonlyMap<string, string>): Pick<UnitAssignment, "projectUnits" | "dotnet"> {
  return detected.dotnet === undefined ? {} : { projectUnits: elementProjectUnits(detected, unitOf), dotnet: detected.dotnet };
}

/** Project folder -> the element unit holding most of the files detected in it (ties by code unit); none for a project with no file in an element. */
function elementProjectUnits(detected: UnitAssignment, unitOf: ReadonlyMap<string, string>): Map<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const [file, element] of unitOf) {
    const unit = detected.unitOf.get(file)!;
    if (element === UNMATCHED_UNIT) continue;
    const forUnit = counts.get(unit) ?? new Map<string, number>();
    forUnit.set(element, (forUnit.get(element) ?? 0) + 1);
    counts.set(unit, forUnit);
  }
  const projectUnits = new Map<string, string>();
  for (const [folder, unit] of detected.projectUnits ?? []) {
    const best = [...counts.get(unit) ?? []].sort(([leftKey, left], [rightKey, right]) => right - left || byCodeUnit(leftKey, rightKey))[0];
    if (best !== undefined) projectUnits.set(folder, best[0]);
  }
  return projectUnits;
}

/** Throws when .NET project files exist and no unit can be drawn from them: the message names the first failing file. */
function assertDrawable(dotnet: DotnetGraph, files: number): void {
  if (files > 0 || dotnet.projects.length > 0) return;
  const first = dotnet.warnings.find((warning) => /\.(?:csproj|slnx?)$/i.test(warning.file)) ?? dotnet.warnings[0];
  throw new DotnetSolutionError(first === undefined
    ? "No readable .NET project found. Fix the project files or remove them."
    : `No readable .NET project in ${first.file}: ${withAdvice(first.reason)}`);
}

/** A reason with no second sentence gets the generic advice; one that already advises keeps its own. */
function withAdvice(reason: string): string {
  return /\.\s+[A-Z]/.test(reason) ? reason : `${reason.replace(/\.$/, "")}. Fix the file or remove it.`;
}

/** Whether a rule checks a file pair: forbid/allowOnly by source membership, noCycles across detected projects or instances. */
function pairChecker(rule: Rule, membership: ReadonlyMap<string, Membership>, detected: UnitAssignment): (edge: Edge) => boolean {
  const between = typeof rule.noCycles === "string" ? rule.noCycles : rule.noCycles?.between;
  if (between === "units") return (edge) => detected.unitOf.get(edge.sourceRelative) !== detected.unitOf.get(edge.targetRelative);
  if (between !== undefined) {
    return (edge) => {
      const from = membership.get(edge.sourceRelative)?.get(between);
      const to = membership.get(edge.targetRelative)?.get(between);
      return from !== undefined && to !== undefined && from !== to;
    };
  }
  const from = asList(rule.from);
  return (edge) => from.some((element) => membership.get(edge.sourceRelative)?.has(element) === true);
}

interface Tally { checkedPairs: number; violations: number; newViolations: number }

const emptyTally = (): Tally => ({ checkedPairs: 0, violations: 0, newViolations: 0 });

/** One file pair: checked by the rule, and a violation (new or in the baseline) when `isNew` is set. */
function count(tally: Tally, checked: boolean, isNew: boolean | undefined): void {
  if (checked) tally.checkedPairs += 1;
  if (isNew !== undefined) tally.violations += 1;
  if (isNew === true) tally.newViolations += 1;
}

const verdictOf = ({ violations, newViolations }: Tally): UnitRuleCheck["verdict"] => {
  if (newViolations > 0) return "violated";
  return violations > 0 ? "accepted" : "pass";
};

const VERDICT_ORDER: UnitRuleCheck["verdict"][] = ["pass", "accepted", "violated"];

interface AttachContext {
  membership: ReadonlyMap<string, Membership>;
  detected: UnitAssignment;
  assignment: UnitAssignment;
  elementOf: ReadonlyMap<string, string>;
}

/** The units a forbid/allowOnly rule also sits on: every unit of an element in its `from`. */
function ruleUnits(rule: Rule, elementOf: ReadonlyMap<string, string>): Map<string, Tally> {
  const from = asList(rule.from);
  return new Map([...elementOf].filter(([, element]) => rule.noCycles === undefined && from.includes(element)).map(([key]) => [key, emptyTally()]));
}

/** One rule's tallies: per unit edge (`from\0to`) it checks or a violation falls on, and per unit of an element in its `from`. */
function tallyRule(rule: Rule, graph: ArchitectureGraph, check: WorkspaceArchitectureCheck, context: AttachContext) {
  const checks = pairChecker(rule, context.membership, context.detected);
  const found = new Map(check.violations.filter((violation) => violation.rule === rule.name).map((violation) => [`${violation.source}\0${violation.target}`, violation.new]));
  const byEdge = new Map<string, Tally>();
  const fromUnits = ruleUnits(rule, context.elementOf);
  const unitOf = (file: string) => context.assignment.unitOf.get(file)!;
  for (const edge of graph.edges.filter((pair) => unitOf(pair.sourceRelative) !== unitOf(pair.targetRelative))) {
    const checked = checks(edge);
    const isNew = found.get(`${edge.sourceRelative}\0${edge.targetRelative}`);
    if (!checked && isNew === undefined) continue;
    const key = `${unitOf(edge.sourceRelative)}\0${unitOf(edge.targetRelative)}`;
    if (!byEdge.has(key)) byEdge.set(key, emptyTally());
    for (const tally of [byEdge.get(key), fromUnits.get(unitOf(edge.sourceRelative))]) if (tally) count(tally, checked, isNew);
  }
  return { byEdge, fromUnits };
}

const worstVerdict = (rules: readonly UnitRuleCheck[]) => VERDICT_ORDER[Math.max(...rules.map((rule) => VERDICT_ORDER.indexOf(rule.verdict)))];

/**
 * Every rule (severity off aside) on the unit edges it checks or a violation of it falls on, and
 * forbid/allowOnly rules on every unit of an element in their `from`, over the pairs leaving it.
 * The verdict comes from the check's violations: violated when one is new, accepted when the
 * baseline holds all of them, else pass.
 */
function attachRules(
  built: ArchitectureUnits,
  graph: ArchitectureGraph,
  config: ArchitectureConfig,
  check: WorkspaceArchitectureCheck,
  context: AttachContext,
): Pick<ArchitectureUnits, "units" | "unitEdges"> {
  const edgeRules = new Map<string, UnitRuleCheck[]>();
  const unitRules = new Map<string, UnitRuleCheck[]>();
  const add = (rules: Map<string, UnitRuleCheck[]>, key: string, result: UnitRuleCheck) => rules.set(key, [...rules.get(key) ?? [], result]);
  for (const [index, rule] of config.rules.entries()) {
    const { kind, severity } = check.rules[index];
    if (severity === "off") continue;
    const result = (tally: Tally): UnitRuleCheck => ({ name: rule.name, kind, severity, ...tally, verdict: verdictOf(tally) });
    const { byEdge, fromUnits } = tallyRule(rule, graph, check, context);
    for (const [key, tally] of byEdge) add(edgeRules, key, result(tally));
    for (const [key, tally] of fromUnits) add(unitRules, key, result(tally));
  }
  const units: ArchitectureUnit[] = built.units.map((unit) => (unitRules.has(unit.key) ? { ...unit, rules: unitRules.get(unit.key) } : unit));
  const unitEdges: ArchitectureUnitEdge[] = built.unitEdges.map((edge) => {
    const rules = edgeRules.get(`${edge.from}\0${edge.to}`);
    return rules === undefined ? edge : { ...edge, rules, ruleVerdict: worstVerdict(rules) };
  });
  return { units, unitEdges };
}

/** With a config, the revision also covers where the units come from, the config and the baseline. */
function revised(units: ArchitectureUnits, check: WorkspaceArchitectureCheck): ArchitectureUnits {
  const revision = createHash("sha256").update(JSON.stringify([units.context.revision, units.unitsFrom, check.context.revision])).digest("hex");
  return { ...units, context: { ...units.context, revision } };
}

/** The files of a `.cs` kind: project files read as C# sources by the graph builder are not. */
const isCsFile = (file: string) => file.toLowerCase().endsWith(".cs");

/** Unit of each end of the finding, read from its example files (a project's files normally share one unit). */
function undeclaredByUnitPair(findings: DotnetReferenceFindings, unitOf: ReadonlyMap<string, string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { example, fileEdgeCount } of findings.undeclared) {
    const from = unitOf.get(example.source);
    const to = unitOf.get(example.target);
    if (from === undefined || to === undefined || from === to) continue;
    counts.set(`${from}\0${to}`, (counts.get(`${from}\0${to}`) ?? 0) + fileEdgeCount);
  }
  return counts;
}

/**
 * The C# findings and the unowned-file warning, attached to built units. Findings come from the file edges and the shared
 * project model (the one the parser reads); the revision covers them only when there are some, so other revisions stay.
 */
function withDotnetFindings(units: ArchitectureUnits, graph: ArchitectureGraph, dotnet: DotnetGraph, unitOf: ReadonlyMap<string, string>): ArchitectureUnits {
  const csFiles = graph.nodes.map((node) => node.relativePath).filter(isCsFile);
  const owners = createFileOwners(dotnet, csFiles);
  // A graph cut by --maxFiles lacks files and edges: "matches no analysed file", the unowned count and unused references would be false.
  const cut = graph.context.truncated;
  const tooManyRefs = dotnet.refs.length > MAX_UNUSED_REFS;
  const findings = dotnetReferenceFindings(graph.edges.map((edge) => ({ source: edge.sourceRelative, target: edge.targetRelative, line: edge.line })), owners, dotnet, { ownedFiles: csFiles, unused: !cut && !tooManyRefs });
  const outside = cut ? 0 : filesOutsideProjects(owners, csFiles).count;
  const extra = cut
    ? [{ file: ".", reason: "Unused project references, files that belong to no project and compile items matching no file were not computed: --maxFiles left files out of the analysis." }]
    : [
      ...owners.warnings.map(({ file, reason }) => ({ file: shown(file), reason: shown(reason, 400) })),
      ...(tooManyRefs ? [{ file: ".", reason: `${dotnet.refs.length} project references: unused references were not computed (limit ${MAX_UNUSED_REFS}).` }] : []),
      ...(outside > 0 ? [{ file: ".", reason: `${outside} C# file(s) belong to no project, resolved against the whole workspace` }] : []),
    ];
  const hasFindings = findings.undeclared.length > 0 || findings.unused.length > 0;
  if (!hasFindings && extra.length === 0) return units;
  const counts = undeclaredByUnitPair(findings, unitOf);
  const unitEdges = units.unitEdges.map((edge) => {
    const count = counts.get(`${edge.from}\0${edge.to}`);
    return count === undefined ? edge : { ...edge, undeclaredFileEdgeCount: Math.min(count, edge.fileEdgeCount) };
  });
  const projectWarnings = [...units.projectWarnings ?? [], ...extra];
  const revision = createHash("sha256").update(JSON.stringify([units.context.revision, hasFindings ? findings : null, extra])).digest("hex");
  return {
    ...units,
    unitEdges,
    context: { ...units.context, revision },
    ...(projectWarnings.length === 0 ? {} : { projectWarnings }),
    ...(hasFindings ? { dotnetReferences: findings } : {}),
  };
}

/** Packages and properties per project (#896), sorted by file; omitted without a readable project. Not part of the revision: no surface caches on it. */
function withDotnetProjects(units: ArchitectureUnits, dotnet: DotnetGraph): ArchitectureUnits {
  if (dotnet.facts.size === 0) return units;
  return { ...units, dotnetProjects: [...dotnet.facts.values()].toSorted((left, right) => byCodeUnit(left.file, right.file)) };
}

/**
 * The units and their file assignment, with no rule check: what workspaceUnits draws, and the part
 * the review's structure diff needs (checkArchitecture is not run again there). `findings: false`
 * skips the C# undeclared/unused pass (the structure diff ignores it).
 */
export function declaredStructure(graph: ArchitectureGraph, workspaceRoot: string, config?: ArchitectureConfig, options: { findings?: boolean } = {}) {
  const paths = graph.nodes.map((node) => node.relativePath);
  const project = getDotnetGraph(workspaceRoot);
  const dotnet = project.found ? project : undefined;
  if (dotnet !== undefined) assertDrawable(dotnet, paths.length);
  const withFindings = (built: ArchitectureUnits, unitOf: ReadonlyMap<string, string>) => {
    const units = dotnet === undefined ? built : withDotnetProjects(built, dotnet);
    return dotnet === undefined || options.findings === false ? units : withDotnetFindings(units, graph, dotnet, unitOf);
  };
  const detected = assignUnits(workspaceRoot, paths, config === undefined ? [] : declaredUnitPatterns(config), dotnet);
  const detectedUnits = buildArchitectureUnits(graph, workspaceRoot, detected, config?.roles);
  if (config === undefined) return { units: withFindings(detectedUnits, detected.unitOf), assignment: detected, detected };

  const roleOf = new Map(detectedUnits.units.map((unit) => [unit.key, unit.role]));
  const elements = resolveElements(config, paths, detected, roleOf);
  const fromElements = Object.keys(config.elements).length > 0;
  const declared = fromElements ? elementAssignment(config, paths, detected, elements) : { assignment: detected, elementOf: new Map<string, string>(), warnings: [] };
  const built = fromElements ? buildArchitectureUnits(graph, workspaceRoot, declared.assignment, config.roles, "elements") : detectedUnits;
  return { units: withFindings(built, declared.assignment.unitOf), assignment: declared.assignment, detected, roleOf, elements, declared };
}

/** The same from a config held in memory (init's merged config, review's config). */
export function workspaceUnits(
  graph: ArchitectureGraph,
  workspaceRoot: string,
  config?: ArchitectureConfig,
  baseline?: readonly BaselineEntry[],
  files?: { configFile: string; baselineFile?: string },
): WorkspaceUnits {
  const structure = declaredStructure(graph, workspaceRoot, config);
  const { detected, roleOf, elements, declared, units: built } = structure;
  if (config === undefined || !roleOf || !elements || !declared) return { graph, units: built, assignment: structure.assignment, detected };
  const check: WorkspaceArchitectureCheck = {
    configFile: files?.configFile ?? ARCHITECTURE_CONFIG_FILE,
    baselineFile: files?.baselineFile,
    ...checkArchitecture(graph, detected, config, baseline, roleOf, elements),
  };
  const attached = attachRules(built, graph, config, check, { membership: elements.membership, detected, assignment: declared.assignment, elementOf: declared.elementOf });
  const units: ArchitectureUnits = {
    ...built,
    ...attached,
    configFile: check.configFile,
    ...(check.baselineFile === undefined ? {} : { baselineFile: check.baselineFile }),
    configWarnings: [...check.configWarnings, ...declared.warnings],
    ...(check.rules.length > 0 ? { rules: check.rules } : {}),
  };
  return { graph, units: revised(units, check), assignment: declared.assignment, detected, check };
}
