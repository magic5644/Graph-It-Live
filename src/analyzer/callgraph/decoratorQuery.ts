/**
 * Decorator inventory over the call graph index (#414, ADR-414 section 5): one computation for the CLI,
 * the MCP tool and the VS Code language model tool. Reads SQLite only; never reads a source file.
 * Stored rows are checked before use (a cache may come from elsewhere): JSON and value shapes, enums,
 * rows outside the workspace skipped, every source-derived string escaped at render time.
 */
import path from "node:path";
import type { Database, SqlValue } from "sql.js";
import { compileFileScope, type CompiledFileScope } from "@/analyzer/graph-context/FileScopeMatcher";
import { closestNames, MAX_SUGGESTION_CANDIDATES } from "@/analyzer/utils/SymbolLookup";
import { MAX_CSHARP_CONTAINER_CHARS } from "@/analyzer/languages/csharpLimits";
import { csharpAttributeLastSegment, csharpAttributeName, csharpAttributeQualifier } from "@/analyzer/languages/csharpSyntax";
import { normalizePath } from "@/shared/path";
import { toWorkspaceRelativePath, validateWorkspacePath } from "@/shared/pathSecurity";
import {
  CSHARP_ATTRIBUTE_FILE,
  DECORATOR_FILE,
  DECORATOR_TARGETS,
  IDENTITY_KINDS,
  type DecoratorArgument,
  type DecoratorIdentity,
  type DecoratorTarget,
  type DecoratorValue,
  type IdentityKind,
} from "./decoratorTypes";

export interface DecoratorQuery {
  decorator?: string;
  module?: string;
  scope?: string;
  target?: "class" | "method";
  limit?: number;
  offset?: number;
  /** Check mode (#868, `decoratorCheck.ts`): the decorator every eligible declaration must carry. */
  require?: string;
  requireModule?: string;
  inClassDecorator?: string;
  inClassDecoratorModule?: string;
  classSatisfies?: boolean;
  publicOnly?: boolean;
  excludeName?: string[];
}

/** How a surface names an option (`--x` or `x`), the command a "Next:" step runs, and how to rebuild the index. */
export interface QueryStyle {
  option(name: string): string;
  next(args: string): string;
  reindex: string;
}

/** Count and first 20 entries, workspace-relative POSIX. */
export interface FileList {
  count: number;
  first: { path: string; reason: string }[];
}

export interface DecoratorApplicationView {
  file: string;
  decorator: string;
  call: boolean;
  target: DecoratorTarget;
  declaration: string | null;
  className: string | null;
  static: boolean;
  visibility: string | null;
  identity: Omit<DecoratorIdentity, "moduleIsPackage" | "resolvedType"> & { spelledAs: string; module: string | null; resolvedType?: string };
  arguments: DecoratorArgument[];
  argumentsTruncated?: true;
  argumentCount?: number;
  capped?: true;
  decoratorLocation: { line: number; column: number };
  declarationLocation: { line: number; column: number } | null;
}

export interface FindDecoratorsResult {
  applications: DecoratorApplicationView[];
  total: number;
  returned: number;
  truncated: boolean;
  nextOffset: number | null;
  unsupported: { property: number; accessor: number; parameter: number; other: number };
  identities: { name: string; module: string | null; kind: IdentityKind; count: number }[];
  incompleteFiles: FileList;
  notIndexedFiles: FileList;
  skippedFiles: { count: number; byExtension: { extension: string; count: number }[] };
}

export const DEFAULT_DECORATOR_LIMIT = 100;
/** Canonical JSON bytes of one page; rows past it move to the next page (at least one row per page). */
export const PAGE_BYTE_BUDGET = 256 * 1024;
export const LISTED_FILES = 20;
/** Invisible and control characters shown as `\u{XXXX}` in every output (bidi, zero-width, tags, separators). */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Variation_Selector}]/gu;
/** Values that may appear in a hint (`Closest`, `Did you mean`): plain names and paths only. */
export const HINT_NAME = /^[A-Za-z_]\w*(\.[A-Za-z_]\w*)?$/;
export const HINT_PATH = /^[\w@./+*-]+$/;
const GLOB_CHARACTER = /[*?[]/;

/** Escapes invisible and control characters as `\u{XXXX}`; a backslash is never touched. */
export function escapeInvisible(value: string): string {
  return value.replaceAll(INVISIBLE, (character) => String.raw`\u{${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}}`);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface StoredRow {
  /** Rows of one page read their `arguments` by this id (the light read leaves the column out). */
  rowid: number;
  path: string;
  target: DecoratorTarget;
  declaration: string | null;
  className: string | null;
  isStatic: boolean;
  visibility: string | null;
  spelled: string;
  isCall: boolean;
  kind: IdentityKind;
  name: string | null;
  module: string | null;
  moduleIsPackage: boolean;
  importedFrom: string | null;
  specifier: string | null;
  via: string | null;
  reason: string | null;
  /** C#: the full type name the workspace proves. */
  resolvedType: string | null;
  /** C# row whose stored lookup columns are not what this schema writes (a foreign cache): shown `unresolved`. */
  unreadable: boolean;
  /** Empty until `loadArguments` reads the page's rows. */
  arguments: string;
  argumentCount: number | null;
  capped: boolean;
  decoratorLine: number;
  decoratorCol: number;
  declarationLine: number | null;
  declarationCol: number | null;
}

/** `arguments` is left out: it is the one large column, read for the rows of a page only (`loadArguments`). */
const ROW_COLUMNS = `rowid, path, target, declaration, class_name, is_static, visibility, spelled, is_call, identity_kind,
  identity_name, identity_module, module_is_package, imported_from, specifier, via, identity_reason,
  argument_count, capped, decorator_line, decorator_col, declaration_line, declaration_col,
  resolved_type, lookup_block, lookup_container`;
export const UNREADABLE_LOOKUP = "using directives unreadable; rebuild the index";

/** Longer than any path or name the extractors store: an edited index must not fill an answer. */
const MAX_SHOWN_TEXT = 4096;
const MAX_SHOWN_REASON = 256;
/** `via` is a JSON list, of which 10 paths are shown: cut, it would not parse. */
const MAX_VIA_TEXT = 64 * 1024;
/** Above the longest list the extractors write: 256 value nodes and 20 texts of 756 characters, each escaped to 6, about 1.25 M. */
const MAX_ARGUMENTS_TEXT = 2 * 1024 * 1024;

const cut = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max)}…` : value);
const text = (value: SqlValue, max = MAX_SHOWN_TEXT): string | null => (typeof value === "string" ? cut(value, max) : null);
const capped = (value: SqlValue, cap: number): string | null => (typeof value === "string" && value.length <= cap ? value : null);
const integer = (value: SqlValue): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null);

/** C# lookup columns this schema writes: a string type or none, an integer block, a container within its cap. */
function lookupReadable(resolvedType: SqlValue, block: SqlValue, container: SqlValue): boolean {
  if (resolvedType !== null && typeof resolvedType !== "string") return false;
  if (block !== null && integer(block) === null) return false;
  return container === null || (typeof container === "string" && container.length <= MAX_CSHARP_CONTAINER_CHARS);
}

/** A stored row, or null when it does not hold what this schema writes (rows from a foreign cache). */
function toStoredRow(values: SqlValue[]): StoredRow | null {
  const [rowid, filePath, target, declaration, className, isStatic, visibility, spelled, isCall, kind] = values;
  const [name, module, moduleIsPackage, importedFrom, specifier, via, reason, argumentCount, isCapped] = values.slice(10);
  const [decoratorLine, decoratorCol, declarationLine, declarationCol, resolvedType, lookupBlock, lookupContainer] = values.slice(19);
  if (typeof filePath !== "string" || filePath.length > MAX_SHOWN_TEXT || typeof spelled !== "string" || typeof rowid !== "number") return null;
  if (!DECORATOR_TARGETS.includes(target as DecoratorTarget) || !IDENTITY_KINDS.includes(kind as IdentityKind)) return null;
  const line = integer(decoratorLine);
  const column = integer(decoratorCol);
  if (line === null || column === null) return null;
  const readable = lookupReadable(resolvedType, lookupBlock, lookupContainer);
  return {
    rowid, path: filePath, target: target as DecoratorTarget, declaration: text(declaration), className: text(className),
    isStatic: isStatic === 1, visibility: text(visibility), spelled: cut(spelled, MAX_SHOWN_TEXT), isCall: isCall === 1, kind: readable ? kind as IdentityKind : "unresolved",
    name: text(name), module: text(module), moduleIsPackage: moduleIsPackage === 1, importedFrom: text(importedFrom),
    specifier: text(specifier), via: capped(via, MAX_VIA_TEXT), reason: readable ? text(reason) : UNREADABLE_LOOKUP,
    resolvedType: readable ? text(resolvedType) : null, unreadable: !readable, arguments: "",
    argumentCount: integer(argumentCount), capped: isCapped === 1, decoratorLine: line, decoratorCol: column,
    declarationLine: integer(declarationLine), declarationCol: integer(declarationCol),
  };
}

/** Reads the `arguments` column of `rows` (the rows of one page), in chunks, by rowid. */
export function loadArguments(db: Database, rows: readonly StoredRow[]): void {
  const byRowid = new Map(rows.map((row) => [row.rowid, row]));
  const ids = [...byRowid.keys()];
  for (let start = 0; start < ids.length; start += ARGUMENT_CHUNK) {
    const chunk = ids.slice(start, start + ARGUMENT_CHUNK);
    const values = db.exec(`SELECT rowid, arguments FROM decorator_applications WHERE rowid IN (${chunk.map(() => "?").join(",")})`, chunk)[0]?.values ?? [];
    for (const [rowid, stored] of values) {
      const row = byRowid.get(rowid as number);
      if (row) row.arguments = capped(stored, MAX_ARGUMENTS_TEXT) ?? "(unreadable)";
    }
  }
}

/** Row ids per `IN (...)` list of `loadArguments`. */
const ARGUMENT_CHUNK = 400;

export interface IndexedFile {
  path: string;
  parseError: string | null;
  indexError: string | null;
}

/** One `class_members` row (#868), checked like the application rows. */
export interface StoredMember {
  path: string;
  kind: "class" | "method";
  name: string;
  className: string | null;
  visibility: string | null;
  line: number;
  col: number;
  classLine: number | null;
  classCol: number | null;
  /** C# only, absent on a TS/JS row (optional: a required member would retype this exported interface, #925). Source order in the file. */
  ordinal?: number;
  /** C# class only. */
  container?: string | null;
  arity?: number | null;
  /** C# partial class or method key. */
  partialKey?: string | null;
  override?: boolean;
}

function toStoredMember(values: SqlValue[]): StoredMember | null {
  const [filePath, kind, name, className, visibility, line, col, classLine, classCol] = values;
  if (typeof filePath !== "string" || typeof name !== "string" || (kind !== "class" && kind !== "method")) return null;
  const position = [integer(line), integer(col)];
  if (position[0] === null || position[1] === null) return null;
  return {
    path: filePath, kind, name: cut(name, MAX_SHOWN_TEXT), className: text(className), visibility: text(visibility), line: position[0], col: position[1],
    classLine: integer(classLine), classCol: integer(classCol),
  };
}

/** Text caps of a C# member row (spec B11): a value over one is a corrupt row. */
const MEMBER_PATH_CAP = 4096;
const MEMBER_NAME_CAP = 512;
const MEMBER_CONTAINER_CAP = 1024;
const MEMBER_KEY_CAP = 2048;
/** Rows of a C# file past this ordinal were never written by this schema (`MAX_MEMBERS_PER_FILE`). */
const MEMBER_ORDINAL_CAP = 2000;
/** C# member rows read per call (S1c); one more means the scope is too large to judge, every C# file of it is left unread. */
export const MAX_CSHARP_MEMBER_ROWS = 500_000;
const CSHARP_VISIBILITIES = new Set(["public", "private", "protected", "internal", "protected internal", "private protected"]);

/** S1c (spec 3.1): the C# member rows of a scope, with their read caps; same columns as `class_members`. */
export const MEMBERS_CSHARP_SQL = `SELECT substr(path,1,${MEMBER_PATH_CAP + 1}), ordinal, kind, substr(name,1,${MEMBER_NAME_CAP + 1}), substr(class_name,1,${MEMBER_NAME_CAP + 1}), visibility, line, col, class_line, class_col, substr(container,1,${MEMBER_CONTAINER_CAP + 1}), arity, substr(partial_key,1,${MEMBER_KEY_CAP + 1}), is_override
  FROM class_members WHERE path GLOB ? AND path GLOB '*.[cC][sS]' AND ordinal < ${MEMBER_ORDINAL_CAP} ORDER BY path, line, col LIMIT ${MAX_CSHARP_MEMBER_ROWS + 1}`;
/** S1b: the C# files that hold a row past the ordinal cap (never written by this schema). */
export const MEMBERS_CSHARP_OVER_SQL = `SELECT DISTINCT substr(path,1,${MEMBER_PATH_CAP + 1}) FROM class_members WHERE path GLOB ? AND path GLOB '*.[cC][sS]' AND ordinal >= ${MEMBER_ORDINAL_CAP} LIMIT 1001`;
/** S1: the TS/JS member rows, unchanged but for the C# exclusion. */
export const MEMBERS_TS_SQL = "SELECT path, kind, name, class_name, visibility, line, col, class_line, class_col FROM class_members WHERE path GLOB ? AND NOT (path GLOB '*.[cC][sS]') ORDER BY path, line, col";

/** The nullable columns of a C# member row are what this schema writes (spec B11). */
function optionalColumnsFit(visibility: SqlValue, className: SqlValue, partialKey: SqlValue, isOverride: SqlValue): boolean {
  if (visibility !== null && !(typeof visibility === "string" && CSHARP_VISIBILITIES.has(visibility))) return false;
  if (isOverride !== 0 && isOverride !== 1) return false;
  return (partialKey === null || capped(partialKey, MEMBER_KEY_CAP) !== null) && (className === null || capped(className, MEMBER_NAME_CAP) !== null);
}

/** One C# member row: the member, or null when a column is not what this schema writes. */
function toCsharpMember(values: SqlValue[]): StoredMember | null {
  const [filePath, ordinal, kind, name, className, visibility, line, col, classLine, classCol, container, arity, partialKey, isOverride] = values;
  const [o, l, c, a] = [integer(ordinal), integer(line), integer(col), integer(arity)];
  const [pathText, nameText] = [capped(filePath, MEMBER_PATH_CAP), capped(name, MEMBER_NAME_CAP)];
  if (pathText === null || nameText === null || o === null || l === null || c === null || (kind !== "class" && kind !== "method")) return null;
  if (!optionalColumnsFit(visibility, className, partialKey, isOverride)) return null;
  if (kind === "class" && (capped(container, MEMBER_CONTAINER_CAP) === null || a === null)) return null;
  const classPosition = kind === "method" ? [integer(classLine), integer(classCol)] : [null, null];
  if (kind === "method" && (classPosition[0] === null || classPosition[1] === null)) return null;
  return {
    path: pathText, kind, name: nameText, className: text(className), visibility: text(visibility), line: l, col: c,
    classLine: classPosition[0], classCol: classPosition[1], ordinal: o, container: kind === "class" ? text(container) : null,
    arity: kind === "class" ? a : null, partialKey: text(partialKey), override: isOverride === 1,
  };
}

export interface ScopeData {
  rows: StoredRow[];
  files: IndexedFile[];
  /** Read only when asked (check mode). */
  members: StoredMember[];
  /** C# files whose member rows could not be read in full (E8): never judged, never `pass`. */
  unreadableMembers: Set<string>;
}

/** A C# file whose member rows cannot be read in full; a row with no usable path cannot be attributed to a file: the index is unreadable as a whole. */
function markUnreadable(pathValue: SqlValue, inScope: (filePath: string) => boolean, unreadable: Set<string>): void {
  const filePath = capped(pathValue, MEMBER_PATH_CAP);
  if (filePath === null) throw new Error("unreadable member path");
  if (inScope(filePath)) unreadable.add(filePath);
}

/** TS/JS member rows (S1) and, when the scope holds C#, the C# member rows (S1c) with the files a corrupt row makes unreadable (E8, S1b). */
function readMembers(db: Database, scope: CompiledFileScope, csharpFiles: readonly string[], inScope: (filePath: string) => boolean): { members: StoredMember[]; unreadableMembers: Set<string> } {
  const members = (db.exec(MEMBERS_TS_SQL, [scope.sqlGlob])[0]?.values ?? []).map(toStoredMember).filter((member): member is StoredMember => member !== null && inScope(member.path));
  const unreadableMembers = new Set<string>();
  if (csharpFiles.length === 0) return { members, unreadableMembers };
  const csharpRows = db.exec(MEMBERS_CSHARP_SQL, [scope.sqlGlob])[0]?.values ?? [];
  if (csharpRows.length > MAX_CSHARP_MEMBER_ROWS) {
    // Over the cap the rows read are a prefix: no C# file can be judged, never a pass.
    for (const file of csharpFiles) unreadableMembers.add(file);
    return { members, unreadableMembers };
  }
  for (const values of csharpRows) {
    const member = toCsharpMember(values);
    if (member !== null) {
      if (inScope(member.path)) members.push(member);
      continue;
    }
    markUnreadable(values[0], inScope, unreadableMembers);
  }
  for (const [value] of db.exec(MEMBERS_CSHARP_OVER_SQL, [scope.sqlGlob])[0]?.values ?? []) markUnreadable(value, inScope, unreadableMembers);
  return { members: members.toSorted((a, b) => compareText(a.path, b.path) || a.line - b.line || a.col - b.col), unreadableMembers };
}

/** Rows and indexed files in scope: SQL GLOB is a superset, each distinct path is confirmed by `matches()`. */
export function readScope(db: Database, scope: CompiledFileScope, style: QueryStyle, withMembers = false): ScopeData {
  try {
    const fileValues = db.exec("SELECT path, parse_error, index_error FROM file_index WHERE path GLOB ?", [scope.sqlGlob])[0]?.values ?? [];
    const confirmed = new Map<string, boolean>();
    const inScope = (filePath: string) => {
      let known = confirmed.get(filePath);
      if (known === undefined) {
        known = scope.matches(filePath);
        confirmed.set(filePath, known);
      }
      return known;
    };
    const files = fileValues
      .filter(([filePath]) => typeof filePath === "string" && filePath.length <= MAX_SHOWN_TEXT && inScope(filePath))
      .map(([filePath, parseError, indexError]) => ({ path: String(filePath), parseError: text(parseError, MAX_SHOWN_REASON), indexError: text(indexError, MAX_SHOWN_REASON) }));
    const rowValues = db.exec(
      `SELECT ${ROW_COLUMNS} FROM decorator_applications WHERE path GLOB ? ORDER BY path, decorator_line, decorator_col`,
      [scope.sqlGlob],
    )[0]?.values ?? [];
    const rows = rowValues.map(toStoredRow).filter((row): row is StoredRow => row !== null && inScope(row.path));
    const { members, unreadableMembers } = withMembers ? readMembers(db, scope, files.filter((file) => CSHARP_ATTRIBUTE_FILE.test(file.path)).map((file) => file.path), inScope) : { members: [], unreadableMembers: new Set<string>() };
    return { rows, files, members, unreadableMembers };
  } catch {
    throw new Error(`The decorator index cannot be read; rebuild it with ${style.reindex}.`);
  }
}

// ---------------------------------------------------------------------------
// Query validation and scope
// ---------------------------------------------------------------------------

export function isRelativeSpecifier(module: string): boolean {
  return module === "." || module === ".." || module.startsWith("./") || module.startsWith("../");
}

function validateQuery(query: DecoratorQuery, style: QueryStyle): void {
  const checkOnly = CHECK_ONLY_OPTIONS.filter((name) => query[name] !== undefined);
  if (checkOnly.length > 0) {
    throw new Error(`${checkOnly.map((name) => style.option(name)).join(", ")} ${checkOnly.length === 1 ? "applies" : "apply"} to the check; pass ${style.option("require")} <name> with ${style.option("scope")} and ${style.option("target")}.`);
  }
  if (query.module !== undefined && query.decorator === undefined) {
    throw new Error(`${style.option("module")} needs ${style.option("decorator")}; pass ${style.option("decorator")} <name>.`);
  }
  if (query.module !== undefined && isRelativeSpecifier(query.module)) {
    throw new Error(`Module "${escapeInvisible(query.module)}" is a relative specifier; pass the workspace-relative path (e.g. src/auth.ts).`);
  }
}

/** Options of the check that mean nothing without `require` (A5.15). */
export const CHECK_ONLY_OPTIONS = ["requireModule", "inClassDecorator", "inClassDecoratorModule", "classSatisfies", "publicOnly", "excludeName"] as const;

export interface ResolvedScope {
  /** As the user wrote it, for messages. */
  label: string;
  pattern: string;
  compiled: CompiledFileScope;
}

function outsideWorkspace(input: string, error: unknown): Error {
  const viaLink = error instanceof Error && error.message.includes("symbolic link");
  return new Error(viaLink
    ? `Scope "${escapeInvisible(input)}" escapes workspace through a symbolic link; use a path inside the workspace.`
    : `Scope "${escapeInvisible(input)}" is outside workspace; use a path inside the workspace.`);
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end -= 1;
  return value.slice(0, end);
}

/** The folder part of a pattern before its first wildcard: what must stay inside the workspace on disk. */
function staticPrefix(pattern: string): string {
  const wildcard = pattern.search(GLOB_CHARACTER);
  if (wildcard < 0) return pattern;
  const slash = pattern.lastIndexOf("/", wildcard);
  return slash < 0 ? "." : pattern.slice(0, slash) || "/";
}

/**
 * A file, a directory (`dir` reads as `dir/**`) or a glob, workspace-relative or absolute inside the workspace.
 * A file is one the index holds; anything else without a wildcard is a directory.
 */
export function resolveScope(db: Database, workspaceRoot: string, input: string | undefined): ResolvedScope {
  if (input === undefined) return { label: "the workspace", pattern: "**", compiled: compileFileScope(workspaceRoot, "**") };
  const normalized = input.replaceAll("\\", "/");
  // Only path checks become "outside workspace": the words classifyError maps to exit 5.
  const inWorkspace = <T>(check: () => T): T => {
    try {
      return check();
    } catch (error) {
      throw outsideWorkspace(input, error);
    }
  };
  inWorkspace(() => validateWorkspacePath(staticPrefix(normalized), workspaceRoot));
  let pattern = trimTrailingSlashes(normalized);
  if (!GLOB_CHARACTER.test(pattern)) {
    // `workspaceRoot` is normalized (forward slashes): a posix join keeps a drive root intact on every OS.
    const absolute = normalizePath(path.posix.isAbsolute(pattern) || /^[a-z]:\//i.test(pattern) ? pattern : path.posix.join(workspaceRoot, pattern));
    const isFile = indexHolds(db, absolute);
    if (!isFile) pattern = pattern === "" || pattern === "." ? "**" : `${pattern}/**`;
  }
  return { label: `"${escapeInvisible(normalized)}"`, pattern, compiled: inWorkspace(() => compileFileScope(workspaceRoot, pattern)) };
}

/** Whether the index holds `filePath`; an unreadable index answers no and fails at the next read. */
export function indexHolds(db: Database, filePath: string): boolean {
  try {
    return db.exec("SELECT 1 FROM file_index WHERE path = ?", [filePath])[0] !== undefined;
  } catch {
    return false;
  }
}

/** Every path of the index, for a hint only (no decorator row is read). */
export function indexedFiles(db: Database, style: QueryStyle): IndexedFile[] {
  try {
    const values = db.exec("SELECT path FROM file_index")[0]?.values ?? [];
    return values.flatMap(([file]) => (typeof file === "string" ? [{ path: file, parseError: null, indexError: null }] : []));
  } catch {
    throw new Error(`The decorator index cannot be read; rebuild it with ${style.reindex}.`);
  }
}

/** Directories and files of the index close to a scope that matched nothing. */
function closestScopes(files: IndexedFile[], workspaceRoot: string, scope: ResolvedScope): string[] {
  const candidates = new Set<string>();
  for (const { path: filePath } of files) {
    const relative = relativePath(filePath, workspaceRoot);
    if (!relative) continue;
    candidates.add(relative);
    for (let folder = path.posix.dirname(relative); folder !== "."; folder = path.posix.dirname(folder)) candidates.add(`${folder}/**`);
  }
  return closestNames([...candidates], scope.pattern).filter((candidate) => HINT_PATH.test(candidate) && !candidate.startsWith("-"));
}

// ---------------------------------------------------------------------------
// Filters and summary
// ---------------------------------------------------------------------------

export function relativePath(filePath: string, workspaceRoot: string): string | null {
  const relative = toWorkspaceRelativePath(filePath, workspaceRoot);
  return relative.startsWith("[external:") ? null : relative;
}

/** A stored module as shown: workspace-relative for a file, the specifier for a package. */
export function shownModule(value: string | null, isPackage: boolean, workspaceRoot: string): string | null {
  // win32 reads both `/ws/a.ts` and a drive path `c:/ws/a.ts` as absolute, whatever the host.
  if (value === null || isPackage || !path.win32.isAbsolute(value)) return value;
  return toWorkspaceRelativePath(value, workspaceRoot);
}

export function isCsharpRow(row: Pick<StoredRow, "path">): boolean {
  return CSHARP_ATTRIBUTE_FILE.test(row.path);
}

/** A `--decorator` / `--require` input read once for a whole row loop (spec 4.2): the name as the check and the inventory both match it. */
export interface ParsedCsharpInput {
  name: string;
  last: string;
  qualifier: ReturnType<typeof csharpAttributeQualifier>;
}

export function parseCsharpInput(decorator: string): ParsedCsharpInput {
  return { name: csharpAttributeName(decorator).name, last: csharpAttributeLastSegment(decorator), qualifier: csharpAttributeQualifier(decorator) };
}

/** The row's name, the input's last segment as written (`@FooAttribute` rows are found by `FooAttribute`), or the alias a row is spelled with. */
export function matchesCsharpNameOnly(row: StoredRow, input: ParsedCsharpInput): boolean {
  return row.name === input.name || row.name === input.last || csharpAttributeName(row.spelled).name === input.name;
}

/** Name and, for a qualified input, the proved namespace (unproved rows stay: the inventory lists what it cannot exclude). */
export function matchesParsedCsharpName(row: StoredRow, input: ParsedCsharpInput): boolean {
  return matchesCsharpNameOnly(row, input) && qualifierHolds(row, input.qualifier);
}

/** The check's stricter reading of a qualified input: the row proves the qualifier (its type, or the alias it is spelled with). */
export function qualifierProved(row: StoredRow, input: ParsedCsharpInput): boolean {
  if (input.qualifier === null) return true;
  if (row.resolvedType === null) return csharpAttributeQualifier(row.spelled)?.qualifier === input.qualifier.qualifier;
  return qualifierHolds(row, input.qualifier);
}

function matchesCsharpName(row: StoredRow, decorator: string): boolean {
  return matchesParsedCsharpName(row, parsedInput(decorator));
}

/** The `--decorator` input parsed once for a whole row loop (one entry: the inventory filters per row with one input). */
let lastInput: { decorator: string; parsed: ParsedCsharpInput } | null = null;
function parsedInput(decorator: string): ParsedCsharpInput {
  if (lastInput?.decorator !== decorator) lastInput = { decorator, parsed: parseCsharpInput(decorator) };
  return lastInput.parsed;
}

/** `Ns.Foo` does not list `Other.Foo`: the qualifier ends the type's namespace on a `.` boundary (`global::` pins it); unproved rows stay. */
function qualifierHolds(row: StoredRow, input: ReturnType<typeof csharpAttributeQualifier>): boolean {
  if (input === null || row.resolvedType === null) return true;
  // An alias-qualified query (`M.Foo` for `[M.Foo]`) names the row's own qualifier: nothing to compare with the type.
  if (csharpAttributeQualifier(row.spelled)?.qualifier === input.qualifier) return true;
  const typeQualifier = row.resolvedType.slice(0, Math.max(0, row.resolvedType.lastIndexOf(".")));
  return input.rooted ? typeQualifier === input.qualifier : typeQualifier === input.qualifier || typeQualifier.endsWith(`.${input.qualifier}`);
}

function matchesName(row: StoredRow, decorator: string): boolean {
  if (isCsharpRow(row)) return matchesCsharpName(row, decorator);
  if (row.name === decorator) return true;
  return (row.kind === "global" || row.kind === "unresolved") && row.spelled === decorator;
}

export function matchesModule(row: StoredRow, module: string, workspaceRoot: string): boolean {
  return shownModule(row.module, row.moduleIsPackage, workspaceRoot) === module
    || shownModule(row.importedFrom, row.moduleIsPackage, workspaceRoot) === module;
}

interface Filters {
  decorator?: string;
  module?: string;
  target?: "class" | "method";
}

/** TS/JS: class and method decorators; C#: every attribute (the stories ask properties, fields, parameters, returns, assemblies). */
export function isListed(row: StoredRow): boolean {
  return isCsharpRow(row) || row.target === "class" || row.target === "method";
}

function applyFilters(rows: StoredRow[], filters: Filters, workspaceRoot: string): StoredRow[] {
  return rows.filter((row) =>
    (filters.decorator === undefined || matchesName(row, filters.decorator))
    && (filters.module === undefined || matchesModule(row, filters.module, workspaceRoot))
    && (filters.target === undefined || !isListed(row) || row.target === filters.target));
}

function unsupportedCounts(rows: StoredRow[]): FindDecoratorsResult["unsupported"] {
  const counts = { property: 0, accessor: 0, parameter: 0, other: 0 };
  for (const row of rows) if (!isListed(row)) counts[row.target as keyof typeof counts] += 1;
  return counts;
}

function identitiesOf(rows: StoredRow[], workspaceRoot: string): FindDecoratorsResult["identities"] {
  const groups = new Map<string, FindDecoratorsResult["identities"][number]>();
  for (const row of rows) {
    const name = escapeInvisible(row.name ?? row.spelled);
    const module = escapeOptional(shownModule(row.module, row.moduleIsPackage, workspaceRoot));
    const key = JSON.stringify([name, module, row.kind]);
    const group = groups.get(key) ?? { name, module, kind: row.kind, count: 0 };
    group.count += 1;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || compareText(a.name, b.name) || compareText(a.module ?? "", b.module ?? ""));
}

export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function fileList(entries: { path: string; reason: string }[], workspaceRoot: string): FileList {
  const shown = entries.flatMap((entry) => {
    const relative = relativePath(entry.path, workspaceRoot);
    return relative === null ? [] : [{ path: escapeInvisible(relative), reason: escapeInvisible(entry.reason) }];
  });
  return { count: shown.length, first: shown.slice(0, LISTED_FILES) };
}

/** Files whose decorators or attributes are listed. */
export function isSourceFile(filePath: string): boolean {
  return DECORATOR_FILE.test(filePath) || CSHARP_ATTRIBUTE_FILE.test(filePath);
}

export function skippedFiles(files: IndexedFile[]): FindDecoratorsResult["skippedFiles"] {
  const byExtension = new Map<string, number>();
  for (const { path: filePath } of files) {
    if (isSourceFile(filePath)) continue;
    const extension = path.posix.extname(filePath).toLowerCase() || "(none)";
    byExtension.set(extension, (byExtension.get(extension) ?? 0) + 1);
  }
  const list = [...byExtension].map(([extension, count]) => ({ extension, count })).sort((a, b) => b.count - a.count || compareText(a.extension, b.extension));
  return { count: list.reduce((sum, entry) => sum + entry.count, 0), byExtension: list };
}

// ---------------------------------------------------------------------------
// Views (render-time escape, workspace-relative paths)
// ---------------------------------------------------------------------------

function escapeOptional(value: string | null): string | null {
  return value === null ? null : escapeInvisible(value);
}

/** Nesting a stored value may have; deeper (only a foreign cache) reads as unreadable. */
const MAX_STORED_DEPTH = 16;
const VALUE_STATUSES = new Set(["resolved", "partial", "unresolved"]);

class UnreadableValue extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A stored value with invisible characters escaped; throws UnreadableValue on any shape this schema never writes. */
function escapeValue(stored: unknown, depth = 0): DecoratorValue {
  if (!isRecord(stored) || !VALUE_STATUSES.has(stored.status as string) || depth > MAX_STORED_DEPTH) throw new UnreadableValue();
  if (stored.status === "unresolved") {
    if (typeof stored.text !== "string") throw new UnreadableValue();
    return { status: "unresolved", text: escapeInvisible(stored.text), ...(stored.textTruncated === true ? { textTruncated: true as const } : {}) };
  }
  const status = stored.status as "resolved" | "partial";
  const inner = stored.value;
  if (Array.isArray(inner)) return { status, value: inner.map((item) => escapeValue(item, depth + 1)) };
  if (typeof inner === "string") return { status: "resolved", value: escapeInvisible(inner) };
  if (inner === null || typeof inner === "number" || typeof inner === "boolean") return { status: "resolved", value: inner };
  if (!isRecord(inner)) throw new UnreadableValue();
  if (typeof inner.identifier === "string" && Object.keys(inner).length === 1) {
    return { status: "resolved", value: { identifier: escapeInvisible(inner.identifier) } };
  }
  if (typeof inner.type === "string" && Object.keys(inner).length === 1) {
    return { status: "resolved", value: { type: escapeInvisible(inner.type) } };
  }
  const entries = Object.entries(inner).map(([key, item]) => [escapeInvisible(key), escapeValue(item, depth + 1)] as const);
  return { status, value: Object.fromEntries(entries) };
}

function escapeArgument(stored: unknown): DecoratorArgument {
  if (!isRecord(stored) || typeof stored.text !== "string") throw new UnreadableValue();
  const named = typeof stored.name === "string" && (stored.nameKind === "property" || stored.nameKind === "parameter")
    ? { name: escapeInvisible(stored.name), nameKind: stored.nameKind as "property" | "parameter" }
    : {};
  const textFields = { text: escapeInvisible(stored.text), ...(stored.textTruncated === true ? { textTruncated: true as const } : {}), ...named };
  if (stored.valueTruncated === true) return { status: "partial", valueTruncated: true, ...textFields };
  // A top-level unresolved argument's text is the argument text itself.
  return { ...escapeValue(stored), ...textFields };
}

/** Stored arguments, or one unreadable entry when the cache holds anything this schema does not write. */
function parseArguments(stored: string): DecoratorArgument[] {
  try {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed)) return parsed.map(escapeArgument);
  } catch {
    // Not JSON, or a value of another shape: shown as unreadable below.
  }
  return [{ status: "unresolved", text: "(unreadable)" }];
}

function parseVia(stored: string | null, workspaceRoot: string): string[] {
  if (stored === null) return [];
  try {
    const parsed: unknown = JSON.parse(stored);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === "string").slice(0, 10).map((entry) => escapeInvisible(toWorkspaceRelativePath(entry, workspaceRoot)))
      : [];
  } catch {
    return [];
  }
}

/**
 * The reason as shown. A C# row that came through another file's `global using` names that file, workspace-relative
 * (`[external:<basename>]` outside the root): the database holds no composed text and no absolute path in a message.
 */
function shownReason(row: StoredRow, workspaceRoot: string): string | null {
  if (row.reason === null || !isCsharpRow(row) || !row.reason.startsWith("found through")) return escapeOptional(row.reason);
  const stored = row.via === null ? null : firstStoredVia(row.via);
  return escapeInvisible(stored === null ? row.reason : `${row.reason}; global using in "${toWorkspaceRelativePath(stored, workspaceRoot)}"`);
}

function firstStoredVia(stored: string): string | null {
  try {
    const parsed: unknown = JSON.parse(stored);
    const first = Array.isArray(parsed) ? parsed[0] : undefined;
    return typeof first === "string" ? first : null;
  } catch {
    return null;
  }
}

function toView(row: StoredRow, workspaceRoot: string): DecoratorApplicationView {
  return {
    file: escapeInvisible(toWorkspaceRelativePath(row.path, workspaceRoot)),
    decorator: escapeInvisible(row.name ?? row.spelled),
    call: row.isCall,
    target: row.target,
    declaration: escapeOptional(row.declaration),
    className: escapeOptional(row.className),
    static: row.isStatic,
    visibility: escapeOptional(row.visibility),
    identity: {
      kind: row.kind,
      name: escapeOptional(row.name),
      spelledAs: escapeInvisible(row.spelled),
      module: escapeOptional(shownModule(row.module, row.moduleIsPackage, workspaceRoot)),
      importedFrom: escapeOptional(shownModule(row.importedFrom, row.moduleIsPackage, workspaceRoot)),
      specifier: escapeOptional(row.specifier),
      via: parseVia(row.via, workspaceRoot),
      reason: shownReason(row, workspaceRoot),
      ...(row.resolvedType === null ? {} : { resolvedType: escapeInvisible(row.resolvedType) }),
    },
    arguments: parseArguments(row.arguments),
    ...(row.argumentCount === null ? {} : { argumentsTruncated: true as const, argumentCount: row.argumentCount }),
    ...(row.capped ? { capped: true as const } : {}),
    decoratorLocation: { line: row.decoratorLine, column: row.decoratorCol },
    declarationLocation: row.declarationLine === null || row.declarationCol === null ? null : { line: row.declarationLine, column: row.declarationCol },
  };
}

/** The rows of one page that fit the byte budget, at least one. */
function pageOf(rows: StoredRow[], offset: number, limit: number, workspaceRoot: string): DecoratorApplicationView[] {
  const views: DecoratorApplicationView[] = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    const view = toView(row, workspaceRoot);
    bytes += Buffer.byteLength(JSON.stringify(view), "utf8");
    if (views.length > 0 && bytes > PAGE_BYTE_BUDGET) break;
    views.push(view);
  }
  return views;
}

// ---------------------------------------------------------------------------
// Empty results
// ---------------------------------------------------------------------------

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

function unsupportedNote(unsupported: FindDecoratorsResult["unsupported"]): string {
  const parts = ([["property", "properties"], ["accessor", "accessors"], ["parameter", "parameters"], ["other", "other targets"]] as const)
    .filter(([key]) => unsupported[key] > 0)
    .map(([key, label]) => `${unsupported[key]} on ${label}`);
  return parts.length > 0 ? ` ${parts.join(", ")} not listed.` : "";
}

/** Names of the scope with their counts, closest to `decorator` first; only plain names enter a hint. */
export function closestDecorators(rows: StoredRow[], decorator: string): string {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const name = row.name ?? row.spelled;
    if (HINT_NAME.test(name)) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  if (counts.size > MAX_SUGGESTION_CANDIDATES) return ` Too many decorator names (over ${MAX_SUGGESTION_CANDIDATES}) to suggest a close one.`;
  const close = closestNames([...counts.keys()], decorator);
  if (close.length === 0) return " No close name found.";
  const listed = close.map((name) => name + " (" + String(counts.get(name) ?? 0) + ")");
  return ` Closest names found: ${listed.join(", ")}.`;
}

/** `(searched "Authorize")`: what a C# name was normalized to, when that differs from what was typed and the scope holds C#. */
function searchedNote(data: ScopeData, decorator: string): string {
  if (!data.files.some((file) => CSHARP_ATTRIBUTE_FILE.test(file.path))) return "";
  const normalized = csharpAttributeName(decorator).name;
  return normalized === decorator ? "" : ` (searched "${escapeInvisible(normalized)}")`;
}

function emptyResultError(data: ScopeData, query: DecoratorQuery, scope: ResolvedScope, style: QueryStyle, workspaceRoot: string): Error {
  const indexed = data.files.filter((file) => file.indexError === null && isSourceFile(file.path)).length;
  const incompleteCount = data.files.filter((file) => file.parseError !== null && isSourceFile(file.path)).length;
  const incomplete = incompleteCount > 0 ? `, ${plural(incompleteCount, "file")} incomplete (see incompleteFiles)` : "";
  const inScope = `in ${scope.label}`;
  if (query.decorator === undefined) {
    const withoutTarget = query.target === undefined ? 0 : applyFilters(data.rows, {}, workspaceRoot).filter(isListed).length;
    const parseErrors = data.files.filter((file) => file.parseError !== null).length;
    const targetNote = withoutTarget > 0 ? ` ${plural(withoutTarget, "application")} without ${style.option("target")}.` : "";
    return new Error(`No decorator application found ${inScope} (${plural(indexed, "file")} indexed, ${parseErrors} with parse errors).${targetNote}${unsupportedNote(unsupportedCounts(data.rows))}`);
  }
  const decorator = `"${escapeInvisible(query.decorator)}"${searchedNote(data, query.decorator)}`;
  const byName = applyFilters(data.rows, { decorator: query.decorator }, workspaceRoot).filter(isListed);
  if (byName.length > 0) {
    const filters = [
      query.module === undefined ? "" : ` from module "${escapeInvisible(query.module)}"`,
      query.target === undefined ? "" : ` with target ${query.target}`,
    ].join("");
    const without = [
      query.module === undefined ? null : [applyFilters(data.rows, { ...query, module: undefined }, workspaceRoot).filter(isListed).length, "module"] as const,
      query.target === undefined ? null : [applyFilters(data.rows, { ...query, target: undefined }, workspaceRoot).filter(isListed).length, "target"] as const,
    ].flatMap((entry) => (entry ? [`${plural(entry[0], "application")} without ${style.option(entry[1])}`] : []));
    return new Error(`No application of decorator ${decorator}${filters} ${inScope}; ${without.join(", ")}${incomplete}.`);
  }
  const unsupported = unsupportedNote(unsupportedCounts(applyFilters(data.rows, { decorator: query.decorator }, workspaceRoot)));
  const closest = closestDecorators(data.rows.filter(isListed), query.decorator);
  const next = style.next(`without ${style.option("decorator")}`);
  return new Error(`No application of decorator ${decorator} ${inScope} (${plural(indexed, "file")} indexed${incomplete}).${unsupported}${closest} Next: run ${next} to list all.`);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/** The scope and its rows; a scope matching no indexed file is an error with the closest paths (A5.8). */
export function loadScope(db: Database, root: string, input: string | undefined, style: QueryStyle, withMembers = false): { scope: ResolvedScope; data: ScopeData } {
  const scope = resolveScope(db, root, input);
  const data = readScope(db, scope.compiled, style, withMembers);
  if (input !== undefined && data.files.length === 0) {
    const closest = closestScopes(indexedFiles(db, style), root, scope);
    const hint = closest.length > 0 ? ` Closest: ${closest.join(", ")}.` : "";
    throw new Error(`Scope ${scope.label} matches no indexed file.${hint} Next: check the path.`);
  }
  return { scope, data };
}

/**
 * Applications of class and method decorators matching `query`, ordered by file, line and column, with a
 * summary over the whole filtered scope. Throws a one-line error for an invalid query, a scope outside the
 * workspace or matching no file, an empty result, an offset past the end, or an unreadable index.
 */
export function findDecoratorsInDb(db: Database, workspaceRoot: string, query: DecoratorQuery, style: QueryStyle): FindDecoratorsResult {
  validateQuery(query, style);
  const root = normalizePath(workspaceRoot);
  const { scope, data } = loadScope(db, root, query.scope, style);
  const filtered = applyFilters(data.rows, query, root);
  const listed = filtered.filter(isListed);
  if (listed.length === 0) throw emptyResultError(data, query, scope, style, root);
  const offset = query.offset ?? 0;
  if (offset >= listed.length) {
    throw new Error(`Offset ${offset} is beyond the ${plural(listed.length, "application")}; use ${style.option("offset")} 0 to ${listed.length - 1}.`);
  }
  const limit = query.limit ?? DEFAULT_DECORATOR_LIMIT;
  // The one large column is read for the page's rows only, in this call, before the byte budget cuts the page.
  loadArguments(db, listed.slice(offset, offset + limit));
  const applications = pageOf(listed, offset, limit, root);
  const end = offset + applications.length;
  return {
    applications,
    total: listed.length,
    returned: applications.length,
    truncated: end < listed.length,
    nextOffset: end < listed.length ? end : null,
    unsupported: unsupportedCounts(filtered),
    identities: identitiesOf(listed, root),
    incompleteFiles: fileList(data.files.flatMap((file) => (file.parseError === null ? [] : [{ path: file.path, reason: file.parseError }])), root),
    notIndexedFiles: fileList(data.files.flatMap((file) => (file.indexError === null ? [] : [{ path: file.path, reason: file.indexError }])), root),
    skippedFiles: skippedFiles(data.files),
  };
}
