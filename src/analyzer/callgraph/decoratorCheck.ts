/**
 * Missing-decorator check over the call graph index (#868, ADR-414 addendum A4): one computation for the CLI,
 * the MCP tool and the VS Code language model tool. Reads SQLite only; never reads a source file.
 * Every eligible declaration ends `satisfied`, `satisfiedByClass`, `missing` (proven absent) or `incomplete`
 * (could not be proven); a file that failed to index or parse is listed, never read as checked. TS/JS and C# (#925):
 * the verdicts are `decoratorJudge.ts`, the name rule `decoratorRequirement.ts`.
 */
import path from "node:path";
import type { Database } from "sql.js";
import { compileFileScope } from "@/analyzer/graph-context/FileScopeMatcher";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { closestNames } from "@/analyzer/utils/SymbolLookup";
import { normalizePath } from "@/shared/path";
import { ARGUMENTS_OVER_BUDGET } from "./csharpAttributes";
import {
  closestDecorators,
  compareText,
  escapeInvisible,
  findDecoratorsInDb,
  HINT_PATH,
  indexedFiles,
  indexHolds,
  isRelativeSpecifier,
  isSourceFile,
  LISTED_FILES,
  loadScope,
  matchesModule,
  PAGE_BYTE_BUDGET,
  plural,
  readScope,
  relativePath,
  shownModule,
  skippedFiles,
  type DecoratorQuery,
  type FindDecoratorsResult,
  type IndexedFile,
  type ScopeData,
  type QueryStyle,
  type StoredMember,
  type StoredRow,
} from "./decoratorQuery";
import { Judge, type CheckStats, type IncompleteReason, type Judged, type Selection, type Verdict } from "./decoratorJudge";
import {
  isUnprovableGlobal, requirementOf, rowNameMatches, rowSpellingMatches, validateRequiredName, type Requirement,
} from "./decoratorRequirement";
import { CSHARP_ATTRIBUTE_FILE, DECORATOR_FILE } from "./decoratorTypes";

export interface CheckedDeclaration {
  file: string;
  target: "class" | "method";
  name: string;
  className: string | null;
  line: number;
  column: number;
}

export interface IncompleteDeclaration extends CheckedDeclaration {
  reason: IncompleteReason;
  /** Decorators that could be the required one, as written. */
  decorators: string[];
  /**
   * `base-class`: the workspace base class that carries a candidate, "Ns.Base" (omitted when the chain is cut or an override's
   * base is outside the workspace). `assembly-attribute`: the workspace-relative file of the `[assembly: X]` application.
   */
  via?: string;
}

export interface CheckDecoratorsResult {
  /** `fail` when at least one declaration is `missing`. */
  status: "pass" | "fail";
  counts: { checked: number; satisfied: number; satisfiedByClass: number; missing: number; incomplete: number };
  /** Over the one ordered list: every `missing`, then every `incomplete`. */
  total: number;
  returned: number;
  truncated: boolean;
  nextOffset: number | null;
  missing: CheckedDeclaration[];
  incomplete: IncompleteDeclaration[];
  incompleteFiles: { count: number; first: { path: string; reason: "parse-error" | "file-not-indexed"; detail: string }[] };
  skippedFiles: FindDecoratorsResult["skippedFiles"];
  satisfiedByClass: { count: number; first: CheckedDeclaration[] };
  unusedExclusions: string[];
  /** Omitted when empty. The fixed sentences LIM1 to LIM4 (counts only). */
  limitations?: string[];
  /** Present (true) only when the scope holds C# files: the report then says base classes are read. */
  csharp?: true;
}

const MAX_LISTED_MODULES = 5;
/** A package specifier: `name` or `@scope/name`, no further segment, no TS/JS extension. */
const PACKAGE_SPECIFIER = /^(@[^/]+\/)?[^/]+$/;

// ---------------------------------------------------------------------------
// Validation (addendum A4 step 1)
// ---------------------------------------------------------------------------

function validateCheck(query: DecoratorQuery, style: QueryStyle): void {
  const option = style.option;
  if (query.decorator !== undefined) {
    throw new Error(`${option("decorator")} and ${option("require")} cannot be combined; use ${option("require")} for the check, ${option("decorator")} for the inventory.`);
  }
  if (query.module !== undefined) {
    throw new Error(`${option("module")} applies to the inventory; with ${option("require")} pass ${option("requireModule")} <module>.`);
  }
  const missing = (["scope", "target"] as const).filter((name) => query[name] === undefined);
  if (missing.length > 0) {
    const example = style.next(`${option("require")} Injectable ${option("scope")} src/** ${option("target")} class`);
    throw new Error(`Check mode needs ${option("scope")} and ${option("target")} with ${option("require")}; missing: ${missing.map((name) => option(name)).join(", ")}. Example: ${example}.`);
  }
  if (query.inClassDecoratorModule !== undefined && query.inClassDecorator === undefined) {
    throw new Error(`${option("inClassDecoratorModule")} needs ${option("inClassDecorator")}; pass ${option("inClassDecorator")} <name>.`);
  }
  if (query.classSatisfies === true && query.target === "class") {
    throw new Error(`${option("classSatisfies")} applies to ${option("target")} method only.`);
  }
  for (const module of [query.requireModule, query.inClassDecoratorModule]) {
    if (module !== undefined && isRelativeSpecifier(module)) {
      throw new Error(`Module "${escapeInvisible(module)}" is a relative specifier; pass the workspace-relative path (e.g. src/auth.ts).`);
    }
  }
  if (query.require !== undefined) validateRequiredName(query.require, "require", style);
  if (query.inClassDecorator !== undefined) validateRequiredName(query.inClassDecorator, "inClassDecorator", style);
}

// ---------------------------------------------------------------------------
// Module, typo and ambiguity (steps 3 to 5)
// ---------------------------------------------------------------------------

interface Workspace {
  db: Database;
  root: string;
  style: QueryStyle;
  /** Every application of the index, for the typo test. */
  rows: StoredRow[];
}

/** A known module (stored or an indexed file), or a package specifier; anything else is an error (step 3). */
interface KnownModule {
  module: string;
  isPackage: boolean;
}

function readModule(workspace: Workspace, input: string, option: string): KnownModule {
  const module = input.replaceAll("\\", "/");
  const { db, root, rows, style } = workspace;
  if (rows.some((row) => matchesModule(row, module, root))) return { module, isPackage: rows.some((row) => row.moduleIsPackage && row.module === module) };
  if (indexHolds(db, normalizePath(path.posix.join(root, module)))) return { module, isPackage: false };
  if (PACKAGE_SPECIFIER.test(module) && !isSourceFile(module)) return { module, isPackage: true };
  const candidates = indexedFiles(db, style).flatMap((file) => {
    const relative = relativePath(file.path, root);
    return relative && isSourceFile(relative) ? [relative] : [];
  });
  const closest = closestNames(candidates, module).filter((candidate) => HINT_PATH.test(candidate) && !candidate.startsWith("-"));
  const hint = closest.length > 0 ? ` Closest: ${closest.join(", ")}.` : "";
  throw new Error(`Module "${escapeInvisible(input)}" of ${style.option(option)} matches no indexed file or applied module.${hint} Next: check the path.`);
}

/** Whether a function, class or function-valued constant with one of `names` exists (in `module` when it is a file). */
function isDeclared(workspace: Workspace, names: readonly string[], module: string | null): boolean {
  try {
    const marks = names.map(() => "?").join(", ");
    const where = names.length === 1 ? "name = ?" : `name IN (${marks})`;
    const values = module === null
      ? workspace.db.exec(`SELECT 1 FROM nodes WHERE ${where} LIMIT 1`, [...names])
      : workspace.db.exec(`SELECT 1 FROM nodes WHERE ${where} AND path = ?`.concat(" LIMIT 1"), [...names, normalizePath(path.posix.join(workspace.root, module))]);
    return values[0] !== undefined;
  } catch {
    throw new Error(`The decorator index cannot be read; rebuild it with ${workspace.style.reindex}.`);
  }
}

/** The names a required one is declared under: C# also `N` and `NAttribute`. */
function declaredNames(requirement: Requirement, csharp: boolean): string[] {
  if (!csharp) return [requirement.name];
  return [...new Set([requirement.name, requirement.csharp.name, `${requirement.csharp.name}Attribute`, requirement.csharp.last])];
}

/** Step 4 (B1.10): a name with no application, import or declaration anywhere is a typo. A wildcard needs one application with the prefix. */
function rejectTypo(workspace: Workspace, input: string, requirement: Requirement, module: { module: string; isPackage: boolean } | undefined): void {
  if (module?.isPackage) return;
  const applied = workspace.rows.some((row) =>
    rowSpellingMatches(row, requirement) && (module === undefined || matchesModule(row, module.module, workspace.root)));
  const csharp = workspace.rows.some((row) => CSHARP_ATTRIBUTE_FILE.test(row.path));
  if (applied || (requirement.prefix === null && isDeclared(workspace, declaredNames(requirement, csharp), module?.module ?? null))) return;
  const closest = closestDecorators(workspace.rows, requirement.name).replace(" No close name found.", "");
  const from = module ? ` from module "${escapeInvisible(module.module)}"` : "";
  throw new Error(`Decorator "${escapeInvisible(input)}"${from} has no application, import or declaration in the workspace.${closest} Next: check the spelling.`);
}

const isResolved = (row: StoredRow) => row.kind === "local" || row.kind === "imported";

/** Step 5 (B1.6): proven identities of one name from several declaring modules, per language (a TS `Auth` and a C# `Auth` are not one). */
function rejectAmbiguity(rows: StoredRow[], input: string, requirement: Requirement, moduleOption: string, root: string, style: QueryStyle): void {
  if (requirement.prefix !== null) return;
  const byLanguage = new Map<boolean, Map<string, string>>([[false, new Map()], [true, new Map()]]);
  for (const row of rows) {
    if (!isResolved(row) || row.reason !== null || row.module === null || !rowNameMatches(row, requirement)) continue;
    byLanguage.get(CSHARP_ATTRIBUTE_FILE.test(row.path))?.set(row.module, escapeInvisible(shownModule(row.module, row.moduleIsPackage, root) ?? row.module));
  }
  const modules = [...byLanguage.values()].find((found) => found.size >= 2);
  if (!modules) return;
  const shown = [...modules.values()].sort(compareText);
  const more = shown.length > MAX_LISTED_MODULES ? ` and ${shown.length - MAX_LISTED_MODULES} more` : "";
  throw new SpiderError(
    `Decorator "${escapeInvisible(input)}" is exported by ${shown.length} modules in scope: ${shown.slice(0, MAX_LISTED_MODULES).join(", ")}${more}. Next: add ${style.option(moduleOption)} <module>.`,
    SpiderErrorCode.AMBIGUOUS_REFERENCE,
  );
}

// ---------------------------------------------------------------------------
// Verdicts (steps 6 to 8)
// ---------------------------------------------------------------------------

function toDeclaration(member: StoredMember, root: string): CheckedDeclaration {
  return {
    file: escapeInvisible(relativePath(member.path, root) ?? member.path),
    target: member.kind,
    name: escapeInvisible(member.name),
    className: member.className === null ? null : escapeInvisible(member.className),
    line: member.line,
    column: member.col,
  };
}

/** The listed form of a declaration whose identity is not proven (B3.1). */
function toIncomplete(entry: Judged, root: string): IncompleteDeclaration {
  return {
    ...toDeclaration(entry.member, root),
    reason: entry.reason ?? "unresolved-identity",
    decorators: [...new Set(entry.candidates.map((row) => escapeInvisible(row.spelled)))],
    ...(entry.via === undefined ? {} : { via: entry.via }),
  };
}

/** The entry exactly as the page returns it, so the byte budget measures what is sent. */
function toEntry(entry: Judged, root: string): CheckedDeclaration | IncompleteDeclaration {
  return entry.verdict === "incomplete" ? toIncomplete(entry, root) : toDeclaration(entry.member, root);
}

type IncompleteFile = { path: string; reason: "parse-error" | "file-not-indexed"; detail: string };

/** Step 6: TS/JS and C# files that failed to index or parse, or whose member rows cannot be read; their declarations get no verdict. */
function uncheckableFiles(files: IndexedFile[], unreadable: ReadonlySet<string>, reindex: string): IncompleteFile[] {
  return files.filter((file) => isSourceFile(file.path)).flatMap((file): IncompleteFile[] => {
    if (file.indexError !== null) return [{ path: file.path, reason: "file-not-indexed", detail: file.indexError }];
    // Arguments over budget only drop argument values: names, targets and positions are intact (#925).
    if (file.parseError !== null && file.parseError !== ARGUMENTS_OVER_BUDGET) return [{ path: file.path, reason: "parse-error", detail: file.parseError }];
    return unreadable.has(file.path) ? [{ path: file.path, reason: "parse-error", detail: `index cannot be read; rebuild with ${reindex}` }] : [];
  });
}

/** Steps 3 to 5: modules, typos and ambiguity of `require` and `inClassDecorator`. */
function validateNames(workspace: Workspace, scopeRows: StoredRow[], query: DecoratorQuery & { require: string }): { requireModule?: KnownModule; classModule?: KnownModule } {
  const { root, style } = workspace;
  const requireModule = query.requireModule === undefined ? undefined : readModule(workspace, query.requireModule, "requireModule");
  const classModule = query.inClassDecoratorModule === undefined ? undefined : readModule(workspace, query.inClassDecoratorModule, "inClassDecoratorModule");
  const required = requirementOf(query.require, undefined);
  rejectTypo(workspace, query.require, required, requireModule);
  if (requireModule === undefined) rejectAmbiguity(scopeRows, query.require, required, "requireModule", root, style);
  if (query.inClassDecorator !== undefined) {
    const selector = requirementOf(query.inClassDecorator, undefined);
    rejectTypo(workspace, query.inClassDecorator, selector, classModule);
    if (classModule === undefined) rejectAmbiguity(scopeRows, query.inClassDecorator, selector, "inClassDecoratorModule", root, style);
  }
  return { requireModule, classModule };
}

/** Step 9: never a pass with nothing checked; names the classes and, with `inClassDecorator`, the closest class decorators. */
function nothingToCheck(data: ScopeData, uncheckable: number, sourceFiles: number, selection: Selection, label: string, style: QueryStyle): Error {
  const { inClass, target } = selection;
  const classes = data.members.filter((member) => member.kind === "class").length;
  const notChecked = uncheckable > 0 ? `, ${plural(uncheckable, "file")} could not be checked` : "";
  const closest = inClass === undefined
    ? ""
    : closestDecorators(data.rows.filter((row) => row.target === "class"), inClass.name)
      .replace(" No close name found.", "")
      .replace(" Closest names found:", " Closest class decorators in scope:");
  const change = inClass === undefined ? "" : ` or change ${style.option("inClassDecorator")}`;
  return new Error(`No eligible ${target} in ${label} (${plural(sourceFiles - uncheckable, "file")}, ${plural(classes, "class", "classes")}${notChecked}).${closest} Next: widen ${style.option("scope")}${change}.`);
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** The declarations of one page that fit the byte budget, at least one. */
function pageOf(judged: Judged[], offset: number, limit: number, root: string): Judged[] {
  const page: Judged[] = [];
  let bytes = 0;
  for (const entry of judged.slice(offset, offset + limit)) {
    bytes += Buffer.byteLength(JSON.stringify(toEntry(entry, root)), "utf8");
    if (page.length > 0 && bytes > PAGE_BYTE_BUDGET) break;
    page.push(entry);
  }
  return page;
}

/** The fixed sentences LIM1 to LIM4 (spec section 5), counts only, in that order; empty when nothing applies. */
function limitationsOf(counts: { externalMissing: number; leftOut: number; unprovable: number; indexOver: boolean }, query: DecoratorQuery & { require: string }, style: QueryStyle): string[] {
  const lines: string[] = [];
  if (counts.externalMissing > 0) lines.push(`${counts.externalMissing} missing C# declarations may have a base class outside the workspace or matched by simple name only; attributes inherited from it are not read.`);
  if (counts.leftOut > 0) {
    const name = escapeInvisible((query.inClassDecorator ?? "").slice(0, 256));
    lines.push(`${counts.leftOut} C# classes were left out of the selection of ${style.option("inClassDecorator")} ${name} and may carry it through a base class outside the workspace or an [assembly: ${name}] attribute.`);
  }
  if (counts.unprovable > 0) {
    const module = escapeInvisible((query.requireModule ?? query.require).slice(0, 256));
    lines.push(`${counts.unprovable} declarations are incomplete because an attribute from a referenced assembly cannot be proved to come from "${module}"; match it by name without ${style.option("requireModule")} or a qualifier.`);
  }
  if (counts.indexOver) lines.push("C# class index over its read limit; inheritance or partial parts not read for some declarations.");
  return lines;
}

/** Test seam: `maxEdgeVisits` lowers `MAX_BASE_EDGE_VISITS`; no surface passes it. */
export interface CheckOptions {
  maxEdgeVisits?: number;
  /** Filled with the work counters of the call. */
  stats?: CheckStats;
}

/**
 * Checks that every eligible class or method in `query.scope` carries `query.require` (B1–B4). Throws a one-line
 * error for an invalid query, a scope or module that matches nothing, a typo, a selector with nothing to check or
 * an offset past the end; a `SpiderError` with code `AMBIGUOUS_REFERENCE` when the name has several modules.
 */
export function checkDecoratorsInDb(db: Database, workspaceRoot: string, query: DecoratorQuery & { require: string }, style: QueryStyle, options: CheckOptions = {}): CheckDecoratorsResult {
  validateCheck(query, style);
  const root = normalizePath(workspaceRoot);
  const target = query.target as "class" | "method";
  const { scope, data } = loadScope(db, root, query.scope, style, true);
  // Typo, hints and ambiguity read the rows of the languages the scope holds: a TS-only scope of a mixed workspace sees no C# name.
  const hasCsharp = data.files.some((file) => CSHARP_ATTRIBUTE_FILE.test(file.path));
  const hasTs = data.files.some((file) => DECORATOR_FILE.test(file.path)) || !hasCsharp;
  const workspaceRows = readScope(db, compileFileScope(root, "**"), style).rows
    .filter((row) => (hasTs && DECORATOR_FILE.test(row.path)) || (hasCsharp && CSHARP_ATTRIBUTE_FILE.test(row.path)));
  const workspace: Workspace = { db, root, style, rows: workspaceRows };
  const { requireModule, classModule } = validateNames(workspace, data.rows, query);

  const incompleteFiles = uncheckableFiles(data.files, data.unreadableMembers, style.reindex);
  const unclean = new Set(incompleteFiles.map((file) => file.path));
  const selection: Selection = {
    target, publicOnly: query.publicOnly === true, classSatisfies: query.classSatisfies === true, exclusions: query.excludeName ?? [],
    inClass: query.inClassDecorator === undefined ? undefined : requirementOf(query.inClassDecorator, classModule?.module),
    required: requirementOf(query.require, requireModule?.module),
  };
  const result = new Judge({
    db, root, style, members: data.members, rows: workspaceRows, scopeFiles: data.files, unclean, selection, maxEdgeVisits: options.maxEdgeVisits, stats: options.stats,
  }).judgeAll();
  const { judged, usedExclusions } = result;
  const sourceFiles = data.files.filter((file) => isSourceFile(file.path));

  if (judged.length === 0) throw nothingToCheck(data, incompleteFiles.length, sourceFiles.length, selection, scope.label, style);

  // Step 10: one ordered list, missing then incomplete.
  const count = (verdict: Verdict) => judged.filter((entry) => entry.verdict === verdict).length;
  const listed = [...judged.filter((entry) => entry.verdict === "missing"), ...judged.filter((entry) => entry.verdict === "incomplete")];
  const offset = query.offset ?? 0;
  if (offset > 0 && offset >= listed.length) {
    const range = listed.length === 0 ? "0" : `0 to ${listed.length - 1}`;
    throw new Error(`Offset ${offset} is beyond the ${plural(listed.length, "listed declaration")}; use ${style.option("offset")} ${range}.`);
  }
  const page = pageOf(listed, offset, query.limit ?? 100, root);
  const end = offset + page.length;
  const byClass = judged.filter((entry) => entry.verdict === "satisfiedByClass");
  const missing = count("missing");
  const unprovable = judged.filter((entry) => entry.reason === "unresolved-identity" && entry.candidates.some((row) => isUnprovableGlobal(row, selection.required))).length;
  const limitations = limitationsOf({ externalMissing: result.externalMissing, leftOut: result.leftOut, unprovable, indexOver: result.indexOver }, query, style);
  return {
    status: missing > 0 ? "fail" : "pass",
    counts: { checked: judged.length, satisfied: count("satisfied"), satisfiedByClass: byClass.length, missing, incomplete: count("incomplete") },
    total: listed.length,
    returned: page.length,
    truncated: end < listed.length,
    nextOffset: end < listed.length ? end : null,
    missing: page.filter((entry) => entry.verdict === "missing").map((entry) => toDeclaration(entry.member, root)),
    incomplete: page.filter((entry) => entry.verdict === "incomplete").map((entry) => toIncomplete(entry, root)),
    incompleteFiles: {
      count: incompleteFiles.length,
      first: incompleteFiles.slice(0, LISTED_FILES).map((file) => ({
        path: escapeInvisible(relativePath(file.path, root) ?? file.path), reason: file.reason, detail: escapeInvisible(file.detail),
      })),
    },
    skippedFiles: skippedFiles(data.files),
    satisfiedByClass: { count: byClass.length, first: byClass.slice(0, LISTED_FILES).map((entry) => toDeclaration(entry.member, root)) },
    unusedExclusions: selection.exclusions.filter((value) => !usedExclusions.has(value)).map((value) => escapeInvisible(value)),
    ...(limitations.length > 0 ? { limitations } : {}),
    ...(hasCsharp ? { csharp: true as const } : {}),
  };
}

/** The inventory, or the check when `require` is set: the one entry point of every surface. */
export function queryDecoratorsInDb(db: Database, workspaceRoot: string, query: DecoratorQuery, style: QueryStyle): FindDecoratorsResult | CheckDecoratorsResult {
  const { require } = query;
  return require === undefined ? findDecoratorsInDb(db, workspaceRoot, query, style) : checkDecoratorsInDb(db, workspaceRoot, { ...query, require }, style);
}

/** Whether a decorator result is a check result. */
export function isCheckResult(result: FindDecoratorsResult | CheckDecoratorsResult): result is CheckDecoratorsResult {
  return "status" in result;
}
