/**
 * Missing-decorator check over the call graph index (#868, ADR-414 addendum A4): one computation for the CLI,
 * the MCP tool and the VS Code language model tool. Reads SQLite only; never reads a source file.
 * Every eligible declaration ends `satisfied`, `satisfiedByClass`, `missing` (proven absent) or `incomplete`
 * (could not be proven); a file that failed to index or parse is listed, never read as checked.
 */
import path from "node:path";
import type { Database } from "sql.js";
import { compileFileScope } from "@/analyzer/graph-context/FileScopeMatcher";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { closestNames } from "@/analyzer/utils/SymbolLookup";
import { normalizePath } from "@/shared/path";
import { NOT_A_NAME } from "./decoratorApplications";
import {
  closestDecorators,
  compareText,
  escapeInvisible,
  findDecoratorsInDb,
  HINT_PATH,
  indexedFiles,
  indexHolds,
  isRelativeSpecifier,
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
  reason: "unresolved-identity";
  /** Decorators that could be the required one, as written. */
  decorators: string[];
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
}

const MAX_LISTED_MODULES = 5;
/** A package specifier: `name` or `@scope/name`, no further segment, no TS/JS extension. */
const PACKAGE_SPECIFIER = /^(@[^/]+\/)?[^/]+$/;

type Verdict = "satisfied" | "satisfiedByClass" | "missing" | "incomplete";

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
  if (PACKAGE_SPECIFIER.test(module) && !DECORATOR_FILE.test(module)) return { module, isPackage: true };
  const candidates = indexedFiles(db, style).flatMap((file) => {
    const relative = relativePath(file.path, root);
    return relative && DECORATOR_FILE.test(relative) ? [relative] : [];
  });
  const closest = closestNames(candidates, module).filter((candidate) => HINT_PATH.test(candidate) && !candidate.startsWith("-"));
  const hint = closest.length > 0 ? ` Closest: ${closest.join(", ")}.` : "";
  throw new Error(`Module "${escapeInvisible(input)}" of ${style.option(option)} matches no indexed file or applied module.${hint} Next: check the path.`);
}

/** Whether a function, class or function-valued constant of that name exists (in `module` when it is a file). */
function isDeclared(workspace: Workspace, name: string, module: string | null): boolean {
  try {
    const values = module === null
      ? workspace.db.exec("SELECT 1 FROM nodes WHERE name = ? LIMIT 1", [name])
      : workspace.db.exec("SELECT 1 FROM nodes WHERE name = ? AND path = ? LIMIT 1", [name, normalizePath(path.posix.join(workspace.root, module))]);
    return values[0] !== undefined;
  } catch {
    throw new Error(`The decorator index cannot be read; rebuild it with ${workspace.style.reindex}.`);
  }
}

/** Step 4 (B1.10): a name with no application, import or declaration anywhere is a typo. */
function rejectTypo(workspace: Workspace, name: string, module: { module: string; isPackage: boolean } | undefined): void {
  if (module?.isPackage) return;
  const applied = workspace.rows.some((row) =>
    (row.name === name || row.spelled === name) && (module === undefined || matchesModule(row, module.module, workspace.root)));
  if (applied || isDeclared(workspace, name, module?.module ?? null)) return;
  const closest = closestDecorators(workspace.rows, name).replace(" No close name found.", "");
  const from = module ? ` from module "${escapeInvisible(module.module)}"` : "";
  throw new Error(`Decorator "${escapeInvisible(name)}"${from} has no application, import or declaration in the workspace.${closest} Next: check the spelling.`);
}

const isResolved = (row: StoredRow) => row.kind === "local" || row.kind === "imported";

/** Step 5 (B1.6): proven identities of one name from several declaring modules. */
function rejectAmbiguity(rows: StoredRow[], name: string, moduleOption: string, root: string, style: QueryStyle): void {
  const modules = new Map<string, string>();
  for (const row of rows) {
    if (!isResolved(row) || row.name !== name || row.reason !== null || row.module === null) continue;
    modules.set(row.module, escapeInvisible(shownModule(row.module, row.moduleIsPackage, root) ?? row.module));
  }
  if (modules.size < 2) return;
  const shown = [...modules.values()].sort(compareText);
  const more = shown.length > MAX_LISTED_MODULES ? ` and ${shown.length - MAX_LISTED_MODULES} more` : "";
  throw new SpiderError(
    `Decorator "${escapeInvisible(name)}" is exported by ${shown.length} modules in scope: ${shown.slice(0, MAX_LISTED_MODULES).join(", ")}${more}. Next: add ${style.option(moduleOption)} <module>.`,
    SpiderErrorCode.AMBIGUOUS_REFERENCE,
  );
}

// ---------------------------------------------------------------------------
// Verdicts (steps 6 to 8)
// ---------------------------------------------------------------------------

interface Requirement {
  name: string;
  module: string | undefined;
}

/** The required decorator, proven: a resolved identity of that name (and module). */
function isMatch(row: StoredRow, required: Requirement, root: string): boolean {
  return isResolved(row) && row.name === required.name && (required.module === undefined || matchesModule(row, required.module, root));
}

/** Could be the required decorator, not proven: unresolved or global spelling, a nameless expression, an approximate module. */
function isCandidate(row: StoredRow, required: Requirement, root: string): boolean {
  if (isMatch(row, required, root)) return false;
  if ((row.kind === "global" || row.kind === "unresolved") && (row.spelled === required.name || row.name === required.name)) return true;
  if (row.kind === "unresolved" && row.reason === NOT_A_NAME) return true;
  return row.kind === "imported" && row.reason !== null && row.name === required.name;
}

const positionKey = (filePath: string, line: number, col: number) => `${filePath}\0${line}\0${col}`;

/** Class and method applications by declaration position. */
function applicationsByPosition(rows: StoredRow[]): Map<string, StoredRow[]> {
  const byPosition = new Map<string, StoredRow[]>();
  for (const row of rows) {
    if ((row.target !== "class" && row.target !== "method") || row.declarationLine === null || row.declarationCol === null) continue;
    const key = positionKey(row.path, row.declarationLine, row.declarationCol);
    byPosition.set(key, [...(byPosition.get(key) ?? []), row]);
  }
  return byPosition;
}

/** Applications on the member and on its class (methods only). */
function applicationsOf(member: StoredMember, byPosition: Map<string, StoredRow[]>): { own: StoredRow[]; ofClass: StoredRow[] } {
  const own = (byPosition.get(positionKey(member.path, member.line, member.col)) ?? []).filter((row) => row.target === member.kind);
  const ofClass = member.kind === "method" && member.classLine !== null && member.classCol !== null
    ? (byPosition.get(positionKey(member.path, member.classLine, member.classCol)) ?? []).filter((row) => row.target === "class")
    : [];
  return { own, ofClass };
}

/** Values of `excludeName` that drop a member: the whole name first, then `Class.method`. */
function excludedBy(member: StoredMember, exclusions: readonly string[]): string[] {
  return exclusions.filter((value) => {
    if (member.name === value) return true;
    const dot = value.indexOf(".");
    return member.kind === "method" && dot > 0 && member.className === value.slice(0, dot) && member.name === value.slice(dot + 1);
  });
}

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
    reason: "unresolved-identity",
    decorators: [...new Set(entry.candidates.map((row) => escapeInvisible(row.spelled)))],
  };
}

/** The entry exactly as the page returns it, so the byte budget measures what is sent. */
function toEntry(entry: Judged, root: string): CheckedDeclaration | IncompleteDeclaration {
  return entry.verdict === "incomplete" ? toIncomplete(entry, root) : toDeclaration(entry.member, root);
}

interface Judged {
  member: StoredMember;
  verdict: Verdict;
  candidates: StoredRow[];
}

/** One verdict, from the applications on the declaration and, under `classSatisfies`, on its class (step 8). */
function judge(member: StoredMember, applied: { own: StoredRow[]; ofClass: StoredRow[] }, required: Requirement, classSatisfies: boolean, classCandidates: StoredRow[], root: string): Judged {
  if (applied.own.some((row) => isMatch(row, required, root))) return { member, verdict: "satisfied", candidates: [] };
  if (classSatisfies && applied.ofClass.some((row) => isMatch(row, required, root))) return { member, verdict: "satisfiedByClass", candidates: [] };
  const candidates = [
    ...applied.own.filter((row) => isCandidate(row, required, root)),
    ...(classSatisfies ? applied.ofClass.filter((row) => isCandidate(row, required, root)) : []),
    ...classCandidates,
  ];
  return { member, verdict: candidates.length > 0 ? "incomplete" : "missing", candidates };
}

type IncompleteFile = { path: string; reason: "parse-error" | "file-not-indexed"; detail: string };

/** Step 6: TS/JS files that failed to index or parse; their declarations get no verdict. */
function uncheckableFiles(files: IndexedFile[]): IncompleteFile[] {
  return files.filter((file) => DECORATOR_FILE.test(file.path)).flatMap((file): IncompleteFile[] => {
    if (file.indexError !== null) return [{ path: file.path, reason: "file-not-indexed", detail: file.indexError }];
    return file.parseError === null ? [] : [{ path: file.path, reason: "parse-error", detail: file.parseError }];
  });
}

interface Selection {
  target: "class" | "method";
  required: Requirement;
  inClass: Requirement | undefined;
  publicOnly: boolean;
  classSatisfies: boolean;
  exclusions: readonly string[];
}

/** Class decorators that could be `inClassDecorator` when none is proven; null when the member is out of the selection. */
function inClassCandidates(selector: StoredRow[], inClass: Requirement | undefined, root: string): StoredRow[] | null {
  if (!inClass || selector.some((row) => isMatch(row, inClass, root))) return [];
  const candidates = selector.filter((row) => isCandidate(row, inClass, root));
  return candidates.length > 0 ? candidates : null;
}

/** Step 7 and 8: the eligible members of clean files with their verdicts, and the exclusions that left one out. */
function judgeAll(members: StoredMember[], rows: StoredRow[], selection: Selection, root: string): { judged: Judged[]; usedExclusions: Set<string> } {
  const byPosition = applicationsByPosition(rows);
  const usedExclusions = new Set<string>();
  const judged: Judged[] = [];
  for (const member of members) {
    if (member.kind !== selection.target) continue;
    // An exclusion is used when it names a declaration of the target, even one the other filters leave out.
    const excluded = excludedBy(member, selection.exclusions);
    for (const value of excluded) usedExclusions.add(value);
    if (excluded.length > 0 || (selection.publicOnly && member.kind === "method" && member.visibility !== "public")) continue;
    const applied = applicationsOf(member, byPosition);
    const classCandidates = inClassCandidates(selection.target === "class" ? applied.own : applied.ofClass, selection.inClass, root);
    if (classCandidates !== null) judged.push(judge(member, applied, selection.required, selection.classSatisfies, classCandidates, root));
  }
  return { judged, usedExclusions };
}

/** Steps 3 to 5: modules, typos and ambiguity of `require` and `inClassDecorator`. */
function validateNames(workspace: Workspace, scopeRows: StoredRow[], query: DecoratorQuery & { require: string }): { requireModule?: KnownModule; classModule?: KnownModule } {
  const { root, style } = workspace;
  const requireModule = query.requireModule === undefined ? undefined : readModule(workspace, query.requireModule, "requireModule");
  const classModule = query.inClassDecoratorModule === undefined ? undefined : readModule(workspace, query.inClassDecoratorModule, "inClassDecoratorModule");
  rejectTypo(workspace, query.require, requireModule);
  if (requireModule === undefined) rejectAmbiguity(scopeRows, query.require, "requireModule", root, style);
  if (query.inClassDecorator !== undefined) {
    rejectTypo(workspace, query.inClassDecorator, classModule);
    if (classModule === undefined) rejectAmbiguity(scopeRows, query.inClassDecorator, "inClassDecoratorModule", root, style);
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

/**
 * Checks that every eligible class or method in `query.scope` carries `query.require` (B1–B4). Throws a one-line
 * error for an invalid query, a scope or module that matches nothing, a typo, a selector with nothing to check or
 * an offset past the end; a `SpiderError` with code `AMBIGUOUS_REFERENCE` when the name has several modules.
 */
export function checkDecoratorsInDb(db: Database, workspaceRoot: string, query: DecoratorQuery & { require: string }, style: QueryStyle): CheckDecoratorsResult {
  validateCheck(query, style);
  const root = normalizePath(workspaceRoot);
  const target = query.target as "class" | "method";
  const { scope, data } = loadScope(db, root, query.scope, style, true);
  // The check reads TS/JS only (#925 reads C#): never a pass that skipped C# classes.
  const csharpFiles = data.files.filter((file) => CSHARP_ATTRIBUTE_FILE.test(file.path)).length;
  if (csharpFiles > 0) {
    throw new Error(`The decorator check does not read C# files yet (${csharpFiles} in ${scope.label}); narrow ${style.option("scope")} to TS/JS files, or list C# attributes without ${style.option("require")}.`);
  }
  const workspaceRows = readScope(db, compileFileScope(root, "**"), style).rows.filter((row) => DECORATOR_FILE.test(row.path));
  const workspace: Workspace = { db, root, style, rows: workspaceRows };
  const { requireModule, classModule } = validateNames(workspace, data.rows, query);

  const incompleteFiles = uncheckableFiles(data.files);
  const unclean = new Set(incompleteFiles.map((file) => file.path));
  const inClass: Requirement | undefined = query.inClassDecorator === undefined ? undefined : { name: query.inClassDecorator, module: classModule?.module };
  const selection: Selection = {
    target, inClass, publicOnly: query.publicOnly === true, classSatisfies: query.classSatisfies === true, exclusions: query.excludeName ?? [],
    required: { name: query.require, module: requireModule?.module },
  };
  const { judged, usedExclusions } = judgeAll(data.members.filter((member) => !unclean.has(member.path)), data.rows, selection, root);
  const sourceFiles = data.files.filter((file) => DECORATOR_FILE.test(file.path));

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
