/**
 * Declared architecture rules: `graphit.architecture.json` names elements (files selected by
 * path patterns or units) and rules on the imports between them. Shared by
 * `graph-it check-architecture`, the check_architecture MCP tool and the extension's view.
 * Rules are human annotation: the check only compares static import pairs with them (#300).
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import ignore from "ignore";
import { z } from "zod/v4";
import {
  ARCHITECTURE_RULE_KINDS,
  UNIT_ROLES,
  type ArchitectureCheckTotals,
  type ArchitectureRuleSummary,
} from "../../shared/architecture-model";
import type { CycleKind } from "../../shared/cycleUtils";
import { normalizePath } from "../../shared/path";
import { validateWorkspacePath } from "../../shared/pathSecurity";
import type { ArchitectureGraph } from "./ArchitectureGraphBuilder";
import { getDotnetGraph } from "./dotnetProjects";
import { assignUnits, buildArchitectureUnits, byCodeUnit, ROOT_UNIT, type UnitAssignment } from "./architectureUnits";
import { layerGraph } from "./stronglyConnectedComponents";
import { matchesWildcard, type DeclaredRoles } from "./unitRoles";

export { matchesWildcard } from "./unitRoles";

export const ARCHITECTURE_CONFIG_FILE = "graphit.architecture.json";
export const ARCHITECTURE_BASELINE_FILE = "graphit.architecture.baseline.json";
/** Files larger than these are refused before they are read. */
export const MAX_CONFIG_BYTES = 256 * 1024;
export const MAX_BASELINE_BYTES = 32 * 1024 * 1024;
const MAX_ELEMENTS = 256;
const MAX_PATTERNS = 128;
const MAX_RULES = 256;
/** `noCycles: "units"` checks the units; no element may take that name. */
const UNITS = "units";

const NameSchema = z.string().regex(/^[\w.-]{1,64}$/, "use 1-64 letters, digits, _, . or -");
const PatternSchema = z
  .string()
  .max(512)
  .refine((pattern) => pattern.trim() !== "", "empty pattern")
  .refine((pattern) => !/\\|^[A-Za-z]:|(^|\/)\.\.(\/|$)/.test(pattern), "patterns stay inside the workspace: no backslash, drive letter or ..");
const UnitPatternSchema = z.string().max(214).refine((pattern) => pattern.trim() !== "", "empty pattern");
const oneOrMany = <T extends z.ZodType>(item: T) => z.union([item, z.array(item).min(1).max(MAX_PATTERNS)]);

const ElementSchema = z
  .strictObject({
    path: oneOrMany(PatternSchema).optional()
      .describe("Workspace-relative gitignore-style patterns, as in .graphitignore (e.g. 'frontend/', 'mfe/*')"),
    unit: oneOrMany(UnitPatternSchema).optional()
      .describe("Unit keys or package names (graph-it architecture --level units); * matches any characters"),
    role: oneOrMany(z.enum(UNIT_ROLES)).optional()
      .describe("Unit roles (graph-it architecture --level units): every unit with one of them"),
    each: z.boolean().optional()
      .describe("Every matched folder or unit is an instance of its own: a rule from this element to itself means another instance"),
  })
  .refine((element) => element.path !== undefined || element.unit !== undefined || element.role !== undefined, "an element needs path, unit or role");

const RuleSchema = z.strictObject({
  name: z.string().min(1).max(128).describe("Shown with every violation; unique"),
  from: oneOrMany(NameSchema).optional().describe("Elements whose imports the rule checks (forbid, allowOnly)"),
  forbid: oneOrMany(NameSchema).optional().describe("Elements the files of from must not import"),
  allowOnly: z.array(NameSchema).max(MAX_ELEMENTS).optional()
    .describe("The only elements the files of from may import, besides their own element instance"),
  noCycles: z.union([
    NameSchema,
    z.strictObject({
      between: NameSchema.describe("'units', or an element with each"),
      typeOnly: z.enum(["ignore", "warning"]).describe("A cycle whose every import is type-only: ignore it, or report it as a warning"),
    }),
  ]).optional().describe("'units', or an element with each: no import cycle between them; the object form treats type-only cycles apart"),
  severity: z.enum(["error", "warning", "off"]).optional().describe("error (default) fails graph-it check-architecture; off skips the rule"),
  reason: z.string().max(1000).optional().describe("Why the rule exists, shown with every violation"),
});

type RawRule = z.infer<typeof RuleSchema>;

/** What a noCycles rule checks: `units` or an element, and how it treats type-only cycles (#745). */
function cycleTarget(rule: RawRule): { between: string; typeOnly?: "ignore" | "warning" } | undefined {
  return typeof rule.noCycles === "string" ? { between: rule.noCycles } : rule.noCycles;
}
type ArchitectureConfigElements = Record<string, z.infer<typeof ElementSchema>>;

const asList = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : [value].flat() as T[]);

/** Every element name a rule refers to, with its path in the rule. */
function elementRefs(rule: RawRule): { name: string; at: (string | number)[] }[] {
  const refs = (["from", "forbid", "allowOnly"] as const).flatMap((key) => {
    const value = rule[key];
    return asList(value).map((name, index) => ({ name, at: Array.isArray(value) ? [key, index] : [key] }));
  });
  const between = cycleTarget(rule)?.between;
  const at = typeof rule.noCycles === "string" ? ["noCycles"] : ["noCycles", "between"];
  return between === undefined || between === UNITS ? refs : [...refs, { name: between, at }];
}

/**
 * An element without `each` is one instance, which never breaks a rule against itself: such a
 * rule could never report, so it is refused rather than silently passing.
 */
function selfRuleIssue(rule: RawRule, each: (name: string) => boolean): { message: string; at: string } | undefined {
  const between = cycleTarget(rule)?.between;
  if (between !== undefined && between !== UNITS && !each(between)) {
    return { message: `noCycles on "${between}" needs each: true (one instance has no cycle with itself)`, at: "noCycles" };
  }
  const self = asList(rule.forbid).find((name) => asList(rule.from).includes(name) && !each(name));
  return self === undefined ? undefined : { message: `forbidding "${self}" from itself needs each: true (a file never breaks a rule against its own instance)`, at: "forbid" };
}

/** Every rule names one kind and only elements of the config; rule names are unique. */
function checkRule(rule: RawRule, index: number, elements: ArchitectureConfigElements, names: Set<string>, context: z.RefinementCtx) {
  const issue = (message: string, ...at: (string | number)[]) => context.addIssue({ code: "custom", message, path: ["rules", index, ...at] });
  const kinds = ARCHITECTURE_RULE_KINDS.filter((kind) => rule[kind] !== undefined);
  if (kinds.length !== 1) issue("a rule needs exactly one of forbid, allowOnly or noCycles");
  if (kinds.includes("noCycles") === (rule.from !== undefined)) issue(rule.from === undefined ? "forbid and allowOnly need from" : "noCycles takes no from", "from");
  if (names.has(rule.name)) issue(`duplicate rule name "${rule.name}"`, "name");
  names.add(rule.name);
  const refs = elementRefs(rule);
  for (const { name, at } of refs) {
    if (!(name in elements)) issue(`unknown element "${name}"`, ...at);
  }
  if (refs.some(({ name }) => !(name in elements))) return;
  const self = selfRuleIssue(rule, (name) => elements[name].each === true);
  if (self) issue(self.message, self.at);
}

export const ArchitectureConfigSchema = z
  .strictObject({
    $schema: z.string().optional(),
    elements: z.record(NameSchema, ElementSchema).default({}).describe("Named sets of files the rules refer to"),
    rules: z.array(RuleSchema).max(MAX_RULES).default([]),
    roles: z.record(UnitPatternSchema, z.enum(UNIT_ROLES)).optional()
      .describe("Unit key or package name (* matches any characters) → role; the first matching entry overrides the inferred role"),
  })
  .superRefine((config, context) => {
    const elements = new Set(Object.keys(config.elements));
    if (elements.size > MAX_ELEMENTS) context.addIssue({ code: "custom", message: `at most ${MAX_ELEMENTS} elements`, path: ["elements"] });
    if (elements.has(UNITS)) context.addIssue({ code: "custom", message: `"${UNITS}" is reserved for noCycles: rename the element`, path: ["elements", UNITS] });
    const names = new Set<string>();
    config.rules.forEach((rule, index) => checkRule(rule, index, config.elements, names, context));
  });

export type ArchitectureConfig = z.infer<typeof ArchitectureConfigSchema>;

function pathSegment(segment: PropertyKey): string {
  if (typeof segment === "number") return `[${segment}]`;
  const key = String(segment);
  return /^[A-Za-z_$][\w$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
}

/** `$.rules[0].from`, the JSON path of a config or baseline issue. */
export function jsonPath(segments: readonly PropertyKey[]): string {
  return `$${segments.map(pathSegment).join("")}`;
}

const describeIssues = (file: string, issues: readonly { path: string; message: string }[]) =>
  `${file}: ${issues.map((issue) => issue.path + ": " + issue.message).join("; ")}`;

/** An invalid config or baseline file, with the JSON path of every issue. */
export class ArchitectureRulesFileError extends Error {
  constructor(
    readonly file: string,
    readonly issues: { path: string; message: string }[],
  ) {
    super(describeIssues(file, issues));
    this.name = "ArchitectureRulesFileError";
  }
}

function parseJsonFile<T>(text: string, file: string, maxBytes: number, schema: z.ZodType<T>): T {
  if (Buffer.byteLength(text) > maxBytes) throw new ArchitectureRulesFileError(file, [{ path: "$", message: `larger than ${maxBytes} bytes` }]);
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ArchitectureRulesFileError(file, [{ path: "$", message: `not valid JSON (${error instanceof Error ? error.message : String(error)})` }]);
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    throw new ArchitectureRulesFileError(file, result.error.issues.map((issue) => ({ path: jsonPath(issue.path), message: issue.message })));
  }
  return result.data;
}

export function parseArchitectureConfig(text: string, file = ARCHITECTURE_CONFIG_FILE): ArchitectureConfig {
  return parseJsonFile(text, file, MAX_CONFIG_BYTES, ArchitectureConfigSchema);
}

/** One violation a baseline accepts: rule name and workspace-relative file pair. */
export interface BaselineEntry {
  rule: string;
  source: string;
  target: string;
}

const BaselineSchema = z.strictObject({
  version: z.literal(1),
  violations: z.array(z.strictObject({ rule: z.string().max(128), source: z.string().max(4096), target: z.string().max(4096) })),
});

const byEntry = (left: BaselineEntry, right: BaselineEntry) =>
  byCodeUnit(left.rule, right.rule) || byCodeUnit(left.source, right.source) || byCodeUnit(left.target, right.target);

export function parseBaseline(text: string, file = ARCHITECTURE_BASELINE_FILE): BaselineEntry[] {
  // Written on any OS: a baseline edited on Windows may hold backslashes.
  return parseJsonFile(text, file, MAX_BASELINE_BYTES, BaselineSchema).violations.map(({ rule, source, target }) =>
    ({ rule, source: normalizePath(source), target: normalizePath(target) }));
}

/** Baseline file text: every violation, sorted, so it is identical on every OS. */
export function formatBaseline(violations: readonly BaselineEntry[]): string {
  const entries = violations.map(({ rule, source, target }) => ({ rule, source: normalizePath(source), target: normalizePath(target) })).sort(byEntry);
  return `${JSON.stringify({ version: 1, violations: entries }, null, 2)}\n`;
}

/**
 * A config or baseline file in the workspace (relative to its root, or absolute inside it), or
 * undefined when it does not exist. Refused when it leaves the workspace or is too large.
 */
export async function readWorkspaceFile(workspaceRoot: string, file: string, maxBytes: number): Promise<string | undefined> {
  const absolute = validateWorkspacePath(path.resolve(workspaceRoot, file), workspaceRoot);
  let size: number;
  try {
    size = (await fs.promises.stat(absolute)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (size > maxBytes) throw new ArchitectureRulesFileError(file, [{ path: "$", message: `larger than ${maxBytes} bytes` }]);
  return fs.promises.readFile(absolute, "utf8");
}

export interface ArchitectureRulesFiles {
  configFile: string;
  config: ArchitectureConfig;
  baselineFile?: string;
  baseline?: BaselineEntry[];
}

/** Config and baseline files, workspace-relative; `baseline: false` reads no baseline. */
export interface ArchitectureRulesFileNames {
  config?: string;
  baseline?: string | false;
}

/**
 * The config (required) and the baseline (optional: the default file is read when it exists;
 * a named one must exist), each a workspace-relative path.
 */
export async function loadArchitectureRules(workspaceRoot: string, files: ArchitectureRulesFileNames = {}): Promise<ArchitectureRulesFiles> {
  const configFile = normalizePath(files.config ?? ARCHITECTURE_CONFIG_FILE);
  const configText = await readWorkspaceFile(workspaceRoot, configFile, MAX_CONFIG_BYTES);
  if (configText === undefined) throw new Error(`No ${configFile} in the workspace: declare elements and rules there (see "Architecture rules" in the docs).`);
  const config = parseArchitectureConfig(configText, configFile);
  if (files.baseline === false) return { configFile, config };
  const baselineFile = normalizePath(files.baseline ?? ARCHITECTURE_BASELINE_FILE);
  const baselineText = await readWorkspaceFile(workspaceRoot, baselineFile, MAX_BASELINE_BYTES);
  if (baselineText === undefined) {
    if (files.baseline !== undefined) throw new Error(`Baseline ${baselineFile} not found.`);
    return { configFile, config };
  }
  return { configFile, config, baselineFile, baseline: parseBaseline(baselineText, baselineFile) };
}

/** Element name → instance, for one file, in config order. An element without `each` has one instance: its name. */
export type Membership = Map<string, string>;

export interface ResolvedElements {
  membership: Map<string, Membership>;
  warnings: string[];
}

/** The shallowest folder (or the file itself) a path matcher selects: the instance of an `each` element. */
function matchedPrefix(matcher: ReturnType<typeof ignore>, file: string): string | undefined {
  if (!matcher.ignores(file)) return undefined;
  const segments = file.split("/");
  for (let depth = 1; depth < segments.length; depth += 1) {
    const folder = segments.slice(0, depth).join("/");
    if (matcher.ignores(`${folder}/`)) return folder;
  }
  return file;
}

function patternWarnings(at: string, value: string | string[] | undefined, matches: (pattern: string) => boolean, special?: (pattern: string, where: string) => string | undefined): string[] {
  const what = at.endsWith(".path") ? "file" : "unit";
  return asList(value).flatMap((pattern, index) => {
    const where = Array.isArray(value) ? `${at}[${index}]` : at;
    const warning = special?.(pattern, where);
    if (warning !== undefined) return [warning];
    if (pattern.startsWith("!") || matches(pattern)) return [];
    return [`${where}: "${pattern}" matches no ${what}`];
  });
}

const MAX_LISTED_UNITS = 10;

/** At most 10 names, then `and N more`. */
function listUnits(names: readonly string[]): string {
  const shown = names.slice(0, MAX_LISTED_UNITS).join(", ");
  return names.length > MAX_LISTED_UNITS ? `${shown} and ${names.length - MAX_LISTED_UNITS} more` : shown;
}

/** A unit key or name matches one of these patterns, `(root)` left out. */
function namedBy(patterns: readonly string[], assignment: UnitAssignment): (unit: string) => boolean {
  const others = patterns.filter((pattern) => pattern !== ROOT_UNIT);
  return (unit) => others.some((pattern) => matchesWildcard(pattern, unit) || matchesWildcard(pattern, assignment.names.get(unit) ?? unit));
}

/**
 * A config naming `(root)` (a roles key or an element unit selector) meant every file outside every
 * project; since #776 those files form one unit per top-level folder. Undefined when nothing moved,
 * or when the same selector already names every moved unit (`covered`, #790).
 */
function rootWarning(where: string, assignment: UnitAssignment, covered: (unit: string) => boolean): string | undefined {
  const moved = [...(assignment.outsideProjects ?? [])].filter((unit) => !covered(unit));
  if (moved.length === 0) return undefined;
  const size = (unit: string) => [...assignment.unitOf.values()].filter((key) => key === unit).length;
  const units = listUnits(moved.map((unit) => ({ unit, files: size(unit) }))
    .sort((left, right) => right.files - left.files || byCodeUnit(left.unit, right.unit)).map(({ unit }) => unit));
  const rootFiles = size(ROOT_UNIT);
  if (rootFiles === 0) return `${where}: "${ROOT_UNIT}" matches no unit; files outside every project are now in the units ${units}`;
  const files = rootFiles === 1 ? "file" : "files";
  return `${where}: "${ROOT_UNIT}" now holds only the ${rootFiles} ${files} at the workspace root; files outside every project moved to the units ${units}: name those instead`;
}

/** Roles a `tooling` selector selected before #776 split them out of tooling. */
const SPLIT_FROM_TOOLING = ["test", "fixture"] as const;

function toolingRoleWarning(at: string, roles: readonly string[], assignment: UnitAssignment, roleOf: RoleOf): string[] {
  const missing = SPLIT_FROM_TOOLING.filter((role) => !roles.includes(role));
  if (!roles.includes("tooling") || missing.length === 0) return [];
  const units = [...roleOf].filter(([, role]) => (missing as readonly string[]).includes(role)).map(([key]) => assignment.names.get(key) ?? key).sort(byCodeUnit);
  if (units.length === 0) return [];
  const quoted = missing.map((role) => JSON.stringify(role)).join(", ");
  return [`${at}: "tooling" no longer selects ${missing.join(" and ")} units (${listUnits(units)}); add ${quoted} to keep them`];
}

/** Instance of `file` in one element (path first, then unit), or undefined outside it. */
type InstanceOf = (file: string) => string | undefined;

/** Unit key → role, for the `role` selectors. */
type RoleOf = ReadonlyMap<string, string>;

function elementInstance(name: string, element: ArchitectureConfig["elements"][string], assignment: UnitAssignment, roleOf: RoleOf): InstanceOf {
  const matcher = element.path === undefined ? undefined : ignore().add(asList(element.path));
  const roles = asList<string>(element.role);
  const units = new Set(
    [...assignment.names].filter(([key, unitName]) =>
      asList(element.unit).some((pattern) => matchesWildcard(pattern, key) || matchesWildcard(pattern, unitName))
      || roles.includes(roleOf.get(key) ?? "")).map(([key]) => key),
  );
  return (file) => {
    const byPath = matcher === undefined ? undefined : matchedPrefix(matcher, file);
    const unit = assignment.unitOf.get(file);
    const byUnit = unit !== undefined && units.has(unit) ? unit : undefined;
    const instance = byPath ?? byUnit;
    if (instance === undefined) return undefined;
    return element.each ? instance : name;
  };
}

/** The units an element selects besides `(root)`: by another unit pattern or by role. */
function elementCovers(element: ArchitectureConfig["elements"][string], assignment: UnitAssignment, roleOf: RoleOf): (unit: string) => boolean {
  const named = namedBy(asList(element.unit), assignment);
  const roles = asList<string>(element.role);
  return (unit) => named(unit) || roles.includes(roleOf.get(unit) ?? "");
}

/**
 * ponytail: elements × files × folder depth `ignore` calls, then rules × edges; fine for tens of
 * thousands of files and tens of rules, index the files by folder if a large config gets slow.
 */
export function resolveElements(config: ArchitectureConfig, files: readonly string[], assignment: UnitAssignment, roleOf: RoleOf): ResolvedElements {
  const membership = new Map<string, Membership>(files.map((file) => [file, new Map()]));
  const warnings: string[] = [];
  for (const [name, element] of Object.entries(config.elements)) {
    const instanceOf = elementInstance(name, element, assignment, roleOf);
    for (const file of files) {
      const instance = instanceOf(file);
      if (instance !== undefined) membership.get(file)!.set(name, instance);
    }
    const at = `$.elements${jsonPath([name]).slice(1)}`;
    warnings.push(
      ...patternWarnings(`${at}.path`, element.path, (pattern) => {
        const matcher = ignore().add(pattern);
        return files.some((file) => matcher.ignores(file));
      }),
      ...patternWarnings(`${at}.unit`, element.unit, (pattern) =>
        [...assignment.names].some(([key, unitName]) => matchesWildcard(pattern, key) || matchesWildcard(pattern, unitName)),
      (pattern, where) => (pattern === ROOT_UNIT ? rootWarning(where, assignment, elementCovers(element, assignment, roleOf)) : undefined)),
      ...patternWarnings(`${at}.role`, element.role, (role) => [...roleOf.values()].includes(role)),
      ...toolingRoleWarning(`${at}.role`, asList<string>(element.role), assignment, roleOf),
    );
  }
  return { membership, warnings };
}

/**
 * `roles` keys that match no unit: neither a detected project (key or name) nor an element unit
 * (`element` or `element (instance)`). A `(root)` key gets the #776 warning instead.
 */
function rolesWarnings(config: ArchitectureConfig, assignment: UnitAssignment, elements: ResolvedElements): string[] {
  const elementUnits = new Set([...Object.keys(config.elements), ...[...elements.membership.values()].flatMap((member) => [...member].map(([element, instance]) => label(element, instance)))]);
  const names = [...assignment.names].flat();
  return Object.keys(config.roles ?? {}).flatMap((pattern) => {
    const where = `$.roles[${JSON.stringify(pattern)}]`;
    const root = pattern === ROOT_UNIT ? rootWarning(where, assignment, namedBy(Object.keys(config.roles ?? {}), assignment)) : undefined;
    if (root !== undefined) return [root];
    const matches = names.some((name) => matchesWildcard(pattern, name)) || [...elementUnits].some((unit) => matchesWildcard(pattern, unit));
    return matches ? [] : [`${where}: matches no unit`];
  });
}

/** The patterns that keep a project below a test folder a unit of its own: roles keys and element `unit` selectors. */
export function declaredUnitPatterns(config: ArchitectureConfig): string[] {
  return [...Object.keys(config.roles ?? {}), ...Object.values(config.elements).flatMap((element) => asList(element.unit))];
}

export interface ArchitectureViolation {
  rule: string;
  severity: "error" | "warning";
  /** Workspace-relative importing and imported files. */
  source: string;
  target: string;
  /** Line of the import in `source`, when the analysis knows it. */
  line?: number;
  /** Element instances (`element` or `element (instance)` with each), or unit keys for noCycles units. */
  from: string;
  to: string;
  /** noCycles only: `type-only` when every import between the cycle's keys is type-only (#745). */
  cycle?: CycleKind;
  /** Not in the baseline (every violation without one). */
  new: boolean;
}

type Edge = ArchitectureGraph["edges"][number];
type Found = Pick<ArchitectureViolation, "from" | "to" | "cycle">;

/** `element`, or `element (instance)` for an element with each: the name of a violation end and of an element unit. */
export const label = (element: string, instance: string) => (instance === element ? element : `${element} (${instance})`);

function elementLabels(member: Membership | undefined): string {
  return member === undefined || member.size === 0 ? "(no element)" : [...member].map(([element, instance]) => label(element, instance)).join(", ");
}

/** A file of `from` importing a file of a forbidden element, its own instance excepted. */
function forbidViolation(rule: RawRule, source: Membership, target: Membership): Found | undefined {
  for (const from of asList(rule.from)) {
    const fromInstance = source.get(from);
    if (fromInstance === undefined) continue;
    const to = asList(rule.forbid).find((element) => target.has(element) && !(element === from && target.get(element) === fromInstance));
    if (to !== undefined) return { from: label(from, fromInstance), to: label(to, target.get(to)!) };
  }
  return undefined;
}

/** A file of `from` importing a file outside its own instance and the allowed elements. */
function allowOnlyViolation(rule: RawRule, source: Membership, target: Membership): Found | undefined {
  for (const from of asList(rule.from)) {
    const fromInstance = source.get(from);
    if (fromInstance === undefined) continue;
    const allowed = target.get(from) === fromInstance || asList(rule.allowOnly).some((element) => target.has(element));
    if (!allowed) return { from: label(from, fromInstance), to: elementLabels(target) };
  }
  return undefined;
}

/** File pairs between two keys of one import cycle (keys: units, or an element's instances). */
function cycleViolations(edges: readonly Edge[], keyOf: (file: string) => string | undefined): Map<Edge, Found> {
  const across = edges.flatMap((edge) => {
    const from = keyOf(edge.sourceRelative);
    const to = keyOf(edge.targetRelative);
    return from === undefined || to === undefined || from === to ? [] : [{ edge, from, to }];
  });
  const successors = new Map<string, string[]>();
  for (const { from, to } of across) successors.set(from, [...(successors.get(from) ?? []), to]);
  const keys = [...new Set(across.flatMap(({ from, to }) => [from, to]))].sort(byCodeUnit);
  for (const targets of successors.values()) targets.sort(byCodeUnit);
  const { componentOf } = layerGraph(keys, successors);
  const inCycle = across.filter(({ from, to }) => componentOf.get(from) === componentOf.get(to));
  // A cycle is runtime as soon as one of its imports is (#740).
  const runtime = new Set(inCycle.filter(({ edge }) => edge.typeOnly !== true).map(({ from }) => componentOf.get(from)));
  return new Map(inCycle.map(({ edge, from, to }) => [edge, { from, to, cycle: runtime.has(componentOf.get(from)) ? "runtime" : "type-only" }]));
}

function ruleViolations(rule: RawRule, graph: ArchitectureGraph, assignment: UnitAssignment, elements: ResolvedElements): Map<Edge, Found> {
  const target = cycleTarget(rule);
  if (target !== undefined) {
    const element = target.between;
    const found = element === UNITS
      ? cycleViolations(graph.edges, (file) => assignment.unitOf.get(file))
      : new Map([...cycleViolations(graph.edges, (file) => elements.membership.get(file)?.get(element))]
        .map(([edge, pair]) => [edge, { ...pair, from: label(element, pair.from), to: label(element, pair.to) }]));
    return target.typeOnly === "ignore" ? new Map([...found].filter(([, pair]) => pair.cycle !== "type-only")) : found;
  }
  const check = rule.forbid === undefined ? allowOnlyViolation : forbidViolation;
  const found = new Map<Edge, Found>();
  for (const edge of graph.edges) {
    const source = elements.membership.get(edge.sourceRelative);
    if (source === undefined || source.size === 0) continue;
    const violation = check(rule, source, elements.membership.get(edge.targetRelative) ?? new Map());
    if (violation) found.set(edge, violation);
  }
  return found;
}

/** Distinct element (or unit) pairs of a rule's violations, most pairs first. */
function elementPairs(violations: readonly Found[]): ArchitectureRuleSummary["elementPairs"] {
  const pairs = new Map<string, { from: string; to: string; count: number }>();
  for (const { from, to } of violations) {
    const pair = pairs.get(`${from}\0${to}`) ?? { from, to, count: 0 };
    pair.count += 1;
    pairs.set(`${from}\0${to}`, pair);
  }
  return [...pairs.values()].sort((left, right) => right.count - left.count || byCodeUnit(left.from, right.from) || byCodeUnit(left.to, right.to));
}

/**
 * Checks every rule against the file pairs of the graph. Element `unit` selectors and noCycles
 * "units" read the unit assignment of `graph-it architecture --level units`, `role` selectors
 * its unit roles (`roleOf`). With a baseline, only violations absent from it are new;
 * `resolved` lists its entries no longer found.
 */
export function checkArchitecture(
  graph: ArchitectureGraph,
  assignment: UnitAssignment,
  config: ArchitectureConfig,
  baseline?: readonly BaselineEntry[],
  roleOf: RoleOf = new Map(),
  /** The membership resolveElements gave for these arguments, when the caller already holds it. */
  precomputed?: ResolvedElements,
) {
  const files = graph.nodes.map((node) => node.relativePath);
  const elements = precomputed ?? resolveElements(config, files, assignment, roleOf);
  const accepted = new Set((baseline ?? []).map((entry) => `${entry.rule}\0${entry.source}\0${entry.target}`));
  const found = new Set<string>();
  const violations: ArchitectureViolation[] = [];
  const rules: ArchitectureRuleSummary[] = config.rules.map((rule) => {
    const severity = rule.severity ?? "error";
    const kind = ARCHITECTURE_RULE_KINDS.find((candidate) => rule[candidate] !== undefined)!;
    const typeOnlyWarning = cycleTarget(rule)?.typeOnly === "warning";
    const own = severity === "off" ? [] : [...ruleViolations(rule, graph, assignment, elements)].map(([edge, pair]): ArchitectureViolation => {
      const key = `${rule.name}\0${edge.sourceRelative}\0${edge.targetRelative}`;
      found.add(key);
      const pairSeverity = typeOnlyWarning && pair.cycle === "type-only" ? "warning" : severity;
      return { rule: rule.name, severity: pairSeverity, source: edge.sourceRelative, target: edge.targetRelative, line: edge.line, ...pair, new: !accepted.has(key) };
    });
    violations.push(...own);
    return {
      name: rule.name,
      kind,
      severity,
      reason: rule.reason,
      violations: own.length,
      newViolations: own.filter((violation) => violation.new).length,
      elementPairs: elementPairs(own),
    };
  });
  violations.sort(byEntry);
  const unmatchedFiles = files.filter((file) => elements.membership.get(file)!.size === 0).sort(byCodeUnit);
  // A rule switched off is not checked: its accepted entries are neither found nor resolved.
  const off = new Set(rules.filter((rule) => rule.severity === "off").map((rule) => rule.name));
  const resolved = (baseline ?? [])
    .filter((entry) => !off.has(entry.rule) && !found.has(`${entry.rule}\0${entry.source}\0${entry.target}`))
    .sort(byEntry);
  const count = (severity: "error" | "warning", onlyNew: boolean) =>
    violations.filter((violation) => violation.severity === severity && (!onlyNew || violation.new)).length;
  const revision = createHash("sha256")
    .update(JSON.stringify([
      graph.context.revision,
      [...assignment.names].map(([key, unitName]) => `${key}\t${unitName}\t${roleOf.get(key) ?? ""}`).sort(byCodeUnit),
      config,
      [...accepted].sort(byCodeUnit),
    ]))
    .digest("hex");
  return {
    context: { ...graph.context, revision, baseline: baseline !== undefined },
    /** False when an error-severity violation is new: graph-it check-architecture exits with 1. */
    passed: count("error", true) === 0,
    totals: {
      files: files.length,
      unmatchedFiles: unmatchedFiles.length,
      rules: rules.length,
      brokenRules: rules.filter((rule) => rule.violations > 0).length,
      violations: violations.length,
      newViolations: violations.filter((violation) => violation.new).length,
      errors: count("error", false),
      newErrors: count("error", true),
      warnings: count("warning", false),
      resolved: resolved.length,
    } satisfies ArchitectureCheckTotals,
    rules,
    violations,
    resolved,
    unmatchedFiles,
    configWarnings: [...elements.warnings, ...rolesWarnings(config, assignment, elements)],
  };
}

export type ArchitectureCheck = ReturnType<typeof checkArchitecture>;

/**
 * A baseline accepting every current violation of a check run without baseline (resolved
 * entries drop out), plus the `previous` entries of rules switched off: not checked, they stay accepted.
 */
export function acceptAllViolations(check: Pick<ArchitectureCheck, "rules" | "violations">, previous: readonly BaselineEntry[] = []): BaselineEntry[] {
  const off = new Set(check.rules.filter((rule) => rule.severity === "off").map((rule) => rule.name));
  return [
    ...check.violations.map(({ rule, source, target }) => ({ rule, source, target })),
    ...previous.filter((entry) => off.has(entry.rule)),
  ];
}

/** Loads the rule files and checks the graph against them: what the CLI, MCP and view report. */
export async function checkWorkspaceArchitecture(
  graph: ArchitectureGraph,
  workspaceRoot: string,
  files: ArchitectureRulesFileNames = {},
) {
  const { configFile, config, baselineFile, baseline } = await loadArchitectureRules(workspaceRoot, files);
  return { configFile, baselineFile, ...checkGraphArchitecture(graph, workspaceRoot, config, baseline).check };
}

/** The rules checked against the graph of the tree at `workspaceRoot`, with the detected-project assignment they read. */
export function checkGraphArchitecture(graph: ArchitectureGraph, workspaceRoot: string, config: ArchitectureConfig, baseline?: readonly BaselineEntry[]) {
  // Always the detected projects, never the element units: `unit`/`role` selectors and noCycles "units" read them (#776).
  // The .NET project graph too: a solution-listed test or shared project is the same unit here as in the view (#957).
  const dotnet = getDotnetGraph(workspaceRoot);
  const assignment = assignUnits(workspaceRoot, graph.nodes.map((node) => node.relativePath), declaredUnitPatterns(config), dotnet.found ? dotnet : undefined);
  const { units } = buildArchitectureUnits(graph, workspaceRoot, assignment, config.roles);
  const roleOf = new Map(units.map((unit) => [unit.key, unit.role]));
  return { assignment, check: checkArchitecture(graph, assignment, config, baseline, roleOf) };
}

/** File pairs between two units of one import cycle, as `graph-it architecture --level units` shows them. */
export function unitCyclePairs(graph: ArchitectureGraph, assignment: UnitAssignment): Pick<ArchitectureViolation, "source" | "target" | "line" | "from" | "to" | "cycle">[] {
  return [...cycleViolations(graph.edges, (file) => assignment.unitOf.get(file))]
    .map(([edge, pair]) => ({ source: edge.sourceRelative, target: edge.targetRelative, line: edge.line, ...pair }));
}

/**
 * The unit roles graphit.architecture.json declares, none without the file: what
 * `graph-it architecture --level units`, explore_architecture and the view apply.
 */
export async function loadDeclaredRoles(workspaceRoot: string): Promise<DeclaredRoles | undefined> {
  const text = await readWorkspaceFile(workspaceRoot, ARCHITECTURE_CONFIG_FILE, MAX_CONFIG_BYTES);
  return text === undefined ? undefined : parseArchitectureConfig(text).roles;
}

export type WorkspaceArchitectureCheck = Awaited<ReturnType<typeof checkWorkspaceArchitecture>>;

/**
 * Rule names of every violation, keyed `from>to` by the keys of its two files (units, group
 * ids), for the view's edges and matrix cells; pairs within one key are left out.
 */
export function rulesByEdge(
  violations: readonly Pick<ArchitectureViolation, "rule" | "source" | "target">[],
  keyOf: (file: string) => string | number | undefined,
): Record<string, string[]> {
  const rules = new Map<string, Set<string>>();
  for (const { rule, source, target } of violations) {
    const from = keyOf(source);
    const to = keyOf(target);
    if (from === undefined || to === undefined || from === to) continue;
    rules.set(`${from}>${to}`, (rules.get(`${from}>${to}`) ?? new Set()).add(rule));
  }
  return Object.fromEntries([...rules].map(([key, names]) => [key, [...names].sort(byCodeUnit)]));
}
