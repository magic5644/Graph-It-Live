/**
 * How sure the dead-code scan is that an unused export is really dead (#690, #695), from data the
 * scan already has: the importers of the file, whether only tests use the export, and the modules
 * the workspace loads by computed path. Pure functions; no parse.
 */
import path from "node:path";
import type { SymbolInfo } from "../types";
import { normalizePath } from "../../shared/path";
import { maskNonCode } from "../utils/maskNonCode";

export type DeadCodeConfidence = "high" | "medium" | "low";

/**
 * - `no-importer`: no workspace file imports the file (directly or through a barrel): an entry point by convention, a
 *   script or a config file as often as dead code. `low`.
 * - `test-only-use`: only test files use the export. `medium`.
 * - `dynamic-import-in-workspace`: the workspace loads modules by computed path that may reach the file. `medium`.
 * - `convention:decorated`: a decorator may register the definition by reference (`@app.route`, `@click.command`,
 *   `@pytest.fixture`), or a Java annotation or C# attribute lets a framework call it by reflection, which no import
 *   shows. `medium`.
 * - `convention:implements`: Java `@Override`, C# `override`, any Go method: it
 *   may fulfil a supertype contract whose caller is outside the workspace (`compareTo` called by a sort). `medium`.
 * - `named-in-own-file`: the name is written again in its own file (comments aside): code of the file may use it,
 *   so deleting it may break the file; dropping the `export` keyword may be the fix. `medium`.
 * - `name-written-elsewhere`: Rust only, another Rust file writes the export's name; the Rust analysis does not
 *   follow type uses, `Type::new()` or nested grouped `use`, so it may be used. `medium`.
 * - `convention:test-file`: the file is a test file or lives in a test folder, where fixtures hold unused code by
 *   design and a runner loads files by name. `medium`.
 * - `convention:generated`: the file header says it is generated (`@generated`, `DO NOT EDIT`, `automatically
 *   generated`): the next generation restores a deletion; change the generator's input instead. `medium`.
 * - `published-deep-import`: the file belongs to a published package with no `exports` map that the workspace itself
 *   imports by deep path (`<name>/<file>`), so projects outside the workspace may import the file too. `medium`.
 * - `importers-use-other-exports`: the file has importers and none uses the export. `high`.
 * - `cascade`: unreferenced files only: every production file that imports the file is dead itself (`via`), so it
 *   goes with them. Never above its own level nor theirs; a dead cycle nothing else imports is `low`.
 * - `unresolved-import-in-workspace`: unreferenced files only: a relative or alias import resolves to no file (a
 *   generated file not built yet) whose folder holds the file, so that missing file may import it. One level lower.
 * - `outside-any-project`: a C# file no .NET project owns (below no `.csproj`, `Remove`d, or default items off): another
 *   build may compile it, so it is never `high`.
 * - `excluded-importer-in-workspace`: unreferenced files only: an import resolves to a file the analysis excludes
 *   (.gitignore, .graphitignore), in whose folder the file is; the excluded file's imports are not seen. One level lower.
 */
export type DeadCodeReason =
  | "no-importer"
  | "test-only-use"
  | "dynamic-import-in-workspace"
  | "convention:decorated"
  | "convention:implements"
  | "named-in-own-file"
  | "name-written-elsewhere"
  | "convention:test-file"
  | "convention:generated"
  | "published-deep-import"
  | "importers-use-other-exports"
  | "cascade"
  | "unresolved-import-in-workspace"
  | "excluded-importer-in-workspace"
  | "outside-any-project";

export const DEAD_CODE_CONFIDENCES = ["high", "medium", "low"] as const satisfies readonly DeadCodeConfidence[];

/** Importers listed as evidence; `importers` keeps the full count. */
export const EVIDENCE_PATHS = 3;

export interface DeadCodeEvidence {
  /** Workspace files that import the file (directly or through a barrel), test files included */
  importers: number;
  /** The first of them, workspace-relative */
  firstImporters: string[];
  /** Computed loads that may reach the file: `relative/file:line` */
  dynamicLoads?: string[];
}

/** An unused export with how sure the scan is, and why. */
export interface UnusedSymbol extends SymbolInfo {
  confidence: DeadCodeConfidence;
  reasons: DeadCodeReason[];
  evidence: DeadCodeEvidence;
}

/**
 * An unused export the scan does not report, and why: `declared:<manifest>#<field>` (a language manifest declares it,
 * its file, or a barrel re-exporting it), `generated:<config>#generates[...]` (a graphql-codegen config writes the
 * file), `attribute:#[...]` (Rust), or `convention:framework-default-export` (a JSX or Vue default export a framework
 * may load). What such an export calls inherits its reason.
 */
export interface ExcludedExport {
  filePath: string;
  name: string;
  kind: string;
  line: number;
  reason: string;
}

/**
 * A file no production file imports (#711): `low` with `no-importer` when nothing imports it, `medium` with
 * `test-only-use` when only test files do; or a file only dead files and tests import (`cascade`, #726).
 * `exports` counts its exported symbols (0 for a script or side-effect module).
 */
export interface UnreferencedFile {
  filePath: string;
  exports: number;
  confidence: DeadCodeConfidence;
  reasons: DeadCodeReason[];
  evidence: DeadCodeEvidence;
  /** `test-only-use` only: every test that imports the file, to delete or clean up with it (a quick cleanup win) */
  testImporters?: string[];
  /** `cascade` only: the dead production files that import it, workspace-relative */
  via?: string[];
  /** Tests that import the file and nothing but dead files: to delete with it, workspace-relative */
  tests?: string[];
}

/** An unreferenced file the scan does not report, and why (a manifest declares it, a framework loads it, a test file). */
export interface ExcludedFile {
  filePath: string;
  reason: string;
}

const RANK: Readonly<Record<DeadCodeConfidence, number>> = { low: 0, medium: 1, high: 2 };

export function meetsConfidence(confidence: DeadCodeConfidence, min: DeadCodeConfidence): boolean {
  return RANK[confidence] >= RANK[min];
}

export function countByConfidence(items: readonly { confidence: DeadCodeConfidence }[]): Record<DeadCodeConfidence, number> {
  const counts: Record<DeadCodeConfidence, number> = { high: 0, medium: 0, low: 0 };
  for (const item of items) counts[item.confidence]++;
  return counts;
}

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "e2e", "__fixtures__", "__mocks__", "playwright", "cypress"]);
// `.test.ts`, `.spec.ts`, `.e2e.ts`, and a kind before them: `.integration-test.ts`, `.e2e-spec.ts`.
const TEST_FILE = /\.(?:(?:[a-z\d]+-)?(?:test|spec)|e2e)\.[^/.]+$/;
const PYTHON_TEST_FILE = /(?:^test_[^/]*|_test|^conftest)\.py$/;
// JUnit and Failsafe naming: `FooTest.java`, `FooTests.java`, `FooIT.java`, `TestFoo.java`.
const JAVA_TEST_FILE = /^(?:\w+Tests?|\w*[a-z\d]IT|Test[A-Z\d_]\w*)\.java$/;
// .NET test project folders: `Acme.Tests`, `Acme.UnitTests`, `Acme.IntegrationTests`.
const DOTNET_TEST_PROJECT = /\.(?:Unit|Integration|Functional|Acceptance)?Tests?$/;

/** Test files and the files of test folders (a workspace-relative path with `/`). */
export function isTestFile(relativePath: string): boolean {
  const segments = normalizePath(relativePath).split("/");
  const name = segments.pop() ?? "";
  return TEST_FILE.test(name) || PYTHON_TEST_FILE.test(name) || name.endsWith("_test.go") || JAVA_TEST_FILE.test(name) || segments.some((segment) => TEST_DIRS.has(segment) || DOTNET_TEST_PROJECT.test(segment));
}

export interface ConfidenceInput {
  /** Workspace-relative importers of the file, the barrels that only re-export the symbol excluded */
  importers: readonly string[];
  /** Tests use the export and nothing else does */
  testOnlyUse: boolean;
  /** Computed loads that may reach the file */
  dynamicLoads: readonly string[];
  /** The file is a test file (isTestFile) */
  testFile: boolean;
  /** A decorator may register the definition by reference */
  decorated?: boolean;
  /** It may fulfil a supertype contract (SymbolInfo.overrides) */
  implements?: boolean;
  /** Rust: another Rust file writes the export's name */
  nameWrittenElsewhere?: boolean;
  /** The name is written again in its own file */
  namedInOwnFile?: boolean;
  /** The file belongs to a published package the workspace imports by deep path (deepImportablePackageName) */
  publishedDeepImport?: boolean;
  /** The file header marks it as generated (isGeneratedFile) */
  generated?: boolean;
}

/** A file no .NET project owns is never `high`: it gets `outside-any-project`, and `high` becomes `medium` (#898). */
export function withOutsideProject<T extends { confidence: DeadCodeConfidence; reasons: DeadCodeReason[] }>(item: T, outside: boolean): T {
  if (!outside) return item;
  return { ...item, confidence: item.confidence === "high" ? "medium" : item.confidence, reasons: [...item.reasons, "outside-any-project"] };
}

export function classifyUnused(input: ConfidenceInput): Pick<UnusedSymbol, "confidence" | "reasons" | "evidence"> {
  const evidence: DeadCodeEvidence = {
    importers: input.importers.length,
    firstImporters: input.importers.slice(0, EVIDENCE_PATHS),
    ...(input.dynamicLoads.length > 0 ? { dynamicLoads: input.dynamicLoads.slice(0, EVIDENCE_PATHS) } : {}),
  };
  const reasons: DeadCodeReason[] = [];
  if (input.testOnlyUse) reasons.push("test-only-use");
  if (input.dynamicLoads.length > 0) reasons.push("dynamic-import-in-workspace");
  if (input.decorated) reasons.push("convention:decorated");
  if (input.implements) reasons.push("convention:implements");
  if (input.namedInOwnFile) reasons.push("named-in-own-file");
  if (input.nameWrittenElsewhere) reasons.push("name-written-elsewhere");
  if (input.testFile) reasons.push("convention:test-file");
  if (input.generated) reasons.push("convention:generated");
  if (input.publishedDeepImport) reasons.push("published-deep-import");
  if (input.importers.length === 0) return { confidence: "low", reasons: ["no-importer", ...reasons], evidence };
  if (reasons.length > 0) return { confidence: "medium", reasons, evidence };
  return { confidence: "high", reasons: ["importers-use-other-exports"], evidence };
}

// ---------------------------------------------------------------------------
// Computed module loads
// ---------------------------------------------------------------------------

/**
 * A module loaded by computed path. `scope` is the absolute normalized directory whose files it may reach: the
 * static prefix of the specifier when it has a relative one, the workspace for a bare or aliased prefix, else
 * (fully computed) the caller's own directory.
 * `pathFragment` is set instead for a Python dotted prefix (`pkg.plugins.` + name reaches `pkg/plugins/`).
 * shortcut: a fully computed specifier (`require(name)`) is bounded to the caller's directory tree, where
 * loaders find their plugins; a loader reaching elsewhere by a path built at run time is missed. Upgrade if the
 * precision audit (#698) finds one.
 */
export interface DynamicLoad {
  /** `relative/file:line` of the call */
  at: string;
  scope?: string;
  pathFragment?: string;
}

/** `import(` / `require(` not preceded by `.` or a word character. */
const JS_LOAD = /(?<![\w$.])(?:import|require)\s*\(\s*/g;
/** `importlib.import_module(`, `import_module(`, `__import__(`. */
const PY_LOAD = /(?<![\w.])(?:importlib\s*\.\s*)?(?:import_module|__import__)\s*\(\s*/g;
const PY_FILE = /\.pyi?$/i;
const NON_FILE_URL = /^(?!file:)[a-z][a-z\d+.-]+:/i;

/** Static prefix of the specifier that starts at `from`, null when fully computed, undefined when fully static. */
function jsPrefix(content: string, from: number): string | null | undefined {
  const quote = content[from];
  if (quote === "`") {
    const end = content.indexOf("`", from + 1);
    const body = content.slice(from + 1, end === -1 ? undefined : end);
    const hole = body.indexOf("${");
    return hole === -1 ? undefined : body.slice(0, hole);
  }
  if (quote === "'" || quote === '"') {
    const end = content.indexOf(quote, from + 1);
    if (end === -1) return undefined;
    // `'./x/' + name` is computed after a static prefix; `'./x')` is a plain static load.
    return /^\s*\+/.test(content.slice(end + 1, end + 40)) ? content.slice(from + 1, end) : undefined;
  }
  return null;
}

/** Static prefix of a Python module name that starts at `from`, as for jsPrefix. */
function pyPrefix(content: string, from: number): string | null | undefined {
  const fString = /^[fF]['"]/.test(content.slice(from, from + 2));
  const start = fString ? from + 1 : from;
  const quote = content[start];
  if (quote !== "'" && quote !== '"') return null;
  const end = content.indexOf(quote, start + 1);
  if (end === -1) return undefined;
  const body = content.slice(start + 1, end);
  if (fString) {
    const hole = body.indexOf("{");
    return hole === -1 ? undefined : body.slice(0, hole);
  }
  return /^\s*\+/.test(content.slice(end + 1, end + 40)) ? body : undefined;
}

function lineAt(content: string, index: number): number {
  let line = 1;
  for (let i = content.indexOf("\n"); i !== -1 && i < index; i = content.indexOf("\n", i + 1)) line++;
  return line;
}

/**
 * Python source with `#` comments blanked (same length). A `#` inside a one-line string is kept.
 * shortcut: a `#` in a triple-quoted string spanning lines blanks the rest of its line; upgrade with a tokenizer.
 */
function maskPythonComments(content: string): string {
  return content.split("\n").map((line) => {
    let quote = "";
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (quote && ch === "\\") i++; // the escaped character cannot close the string
      else if (quote && ch === quote) quote = "";
      else if (!quote && (ch === "'" || ch === '"')) quote = ch;
      else if (!quote && ch === "#") return line.slice(0, i) + " ".repeat(line.length - i);
      i++;
    }
    return line;
  }).join("\n");
}

/**
 * The computed loads of one file. A fully static load is in the import graph already and is not returned.
 * Calls in comments (and, for JS/TS, in string or template text) are skipped.
 */
export function findDynamicLoads(filePath: string, relativePath: string, content: string, rootDir: string): DynamicLoad[] {
  const python = PY_FILE.test(filePath);
  const pattern = python ? PY_LOAD : JS_LOAD;
  const code = python ? maskPythonComments(content) : maskNonCode(content);
  const loads: DynamicLoad[] = [];
  for (const match of code.matchAll(pattern)) {
    const from = match.index + match[0].length;
    const prefix = python ? pyPrefix(content, from) : jsPrefix(content, from);
    // A URL other than file: (`data:`, `node:`, `https:`) loads nothing from the workspace.
    if (prefix === undefined || (!python && prefix !== null && NON_FILE_URL.test(prefix))) continue;
    const at = `${relativePath}:${lineAt(content, match.index)}`;
    loads.push({ at, ...loadReach(prefix, python, path.dirname(filePath), rootDir) });
  }
  return loads;
}

/** What a computed load with this static prefix (null: none) may reach. */
function loadReach(prefix: string | null, python: boolean, dir: string, rootDir: string): Omit<DynamicLoad, "at"> {
  if (python && prefix) {
    // `pkg.plugins.` + name reaches pkg/plugins/; `pkg.plug` + name anything under pkg/.
    let fragment = prefix.slice(0, prefix.lastIndexOf(".") + 1).replaceAll(".", "/");
    while (fragment.endsWith("/")) fragment = fragment.slice(0, -1);
    return fragment && !fragment.startsWith("/") ? { pathFragment: fragment } : { scope: normalizePath(rootDir) };
  }
  if (prefix?.startsWith(".")) return { scope: normalizePath(path.resolve(dir, prefix.slice(0, prefix.lastIndexOf("/") + 1) || ".")) };
  // A bare or aliased prefix (`@/plugins/${n}`, `'plugins/' + n`) may name any folder: the whole workspace.
  return { scope: normalizePath(prefix ? rootDir : dir) };
}

/** The loads that may reach `filePath` (absolute normalized). */
export function loadsReaching(filePath: string, loads: readonly DynamicLoad[]): string[] {
  return loads
    .filter((load) =>
      load.scope === undefined
        ? (load.pathFragment !== undefined && `/${filePath}`.includes(`/${load.pathFragment}/`))
        : filePath.startsWith(`${load.scope.replace(/\/$/, "")}/`))
    .map((load) => load.at);
}

/** Cheap pre-check before matching: most files load nothing by computed path. */
export function mayLoadDynamically(content: string): boolean {
  return /\b(?:import|require|import_module|__import__)\s*\(/.test(content);
}

/**
 * The text of a file in which to count names: comments (and JS/TS string text) blanked. Vue and other files stay
 * raw, as a template is not script: a name in text counts, which only keeps more exports.
 */
export function codeForNames(filePath: string, content: string): string {
  if (PY_FILE.test(filePath)) return maskPythonComments(content);
  return /\.[cm]?[jt]sx?$/i.test(filePath) ? maskNonCode(content) : content;
}

/** Whether `name` (an identifier) is written more than once in `code`: its declaration and another use. */
export function namedAgain(code: string, name: string): boolean {
  const escaped = name.replaceAll("$", String.raw`\$`);
  const uses = new RegExp(String.raw`(?<![\w$])${escaped}(?![\w$])`, "g");
  let count = 0;
  while (uses.exec(code) !== null) {
    if (++count === 2) return true;
  }
  return false;
}

/** Every `qualifier::name` pair of a Rust source (`a::b::c` gives `a::b` and `b::c`), comments included. */
export function rustQualifiedPaths(content: string): string[] {
  const pairs = new Set<string>();
  for (const match of content.matchAll(/\b([A-Za-z_]\w*)\s*::\s*(?=([A-Za-z_]\w*))/g)) pairs.add(`${match[1]}::${match[2]}`);
  return [...pairs];
}

/**
 * Whether a Rust export `name` of `filePath` is reached by a qualified path somewhere: `module::name` with the file's
 * module name, a module declared inline in the file, `super::` (from a child module) or, for a crate root, `crate::`.
 * A path the analyzer cannot tie to a file still keeps the export.
 * shortcut: another module with the same name and item hides a dead item; precision first.
 */
export function rustQualifiedUse(filePath: string, content: string, name: string, paths: ReadonlySet<string>): boolean {
  const base = path.basename(filePath, path.extname(filePath));
  const moduleName = base === "mod" ? path.basename(path.dirname(filePath)) : base;
  const crateRoot = base === "lib" || base === "main";
  const qualifiers = ["super", ...(crateRoot ? ["crate"] : []), moduleName, ...[...content.matchAll(/\bmod\s+([A-Za-z_]\w*)\s*\{/g)].map((m) => m[1])];
  return qualifiers.some((qualifier) => paths.has(`${qualifier}::${name}`));
}

/**
 * Whether a Python file reads an attribute by computed name (`getattr(mod, name)`) on anything but `self` / `cls`:
 * any module it imports may then have every export used.
 * shortcut: any receiver counts, not only an imported module; upgrade if it lowers too many items.
 */
export function readsComputedAttribute(content: string): boolean {
  for (const match of content.matchAll(/\bgetattr\s*\(\s*([A-Za-z_][\w.]*)\s*,\s*(?![\s'"])/g)) {
    if (match[1] !== "self" && match[1] !== "cls") return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Container and deployment manifests
// ---------------------------------------------------------------------------

/**
 * Dockerfile / Containerfile (any suffix), `*.dockerfile`, YAML (compose, serverless, SAM, CloudFormation), Procfile,
 * `template.json`. Lock files (`pnpm-lock.yaml`) start nothing.
 */
export function isDeployManifest(fileName: string): boolean {
  const name = fileName.toLowerCase();
  if (name.endsWith("lock.yaml") || name.endsWith("lock.yml")) return false;
  return (
    ["dockerfile", "containerfile"].some((base) => name === base || name.startsWith(`${base}.`)) ||
    [".dockerfile", ".yml", ".yaml", ".template.json"].some((suffix) => name.endsWith(suffix)) ||
    name === "procfile" ||
    name === "template.json"
  );
}

/**
 * Files that run scripts by path, read only for the paths they write (`writtenSourcePaths`): Makefile (`*.mk`),
 * justfile and shell scripts. CI definitions in dot-folders (`.github`, `.circleci`) are walked apart
 * (`CI_DEFINITION_DIRS`); root YAML ones (`.gitlab-ci.yml`, `azure-pipelines.yml`, Taskfile) already count as manifests.
 */
export function isScriptRunner(fileName: string): boolean {
  const name = fileName.toLowerCase();
  return ["makefile", "gnumakefile", "justfile", ".justfile"].includes(name) || name.endsWith(".mk") || name.endsWith(".sh");
}

/** Dot-folders the source walk skips that hold CI definitions running scripts by path. */
export const CI_DEFINITION_DIRS = [".github", ".circleci"] as const;

/**
 * Every `module.name` and `module:name` pair a deployment manifest writes, as `module.name`: a Lambda handler
 * (`src/handler.main`, `CMD ["app.handler"]`, SAM `Handler`) or an ASGI/WSGI target (`uvicorn app:app`). Read as text,
 * no YAML parse and no path resolved, so nothing it writes reaches the file system. `a.b.c` gives `a.b` and `b.c`.
 * Each pair declares the export of the same-name module in the manifest's folder (`deployManifestEntries`).
 */
export function deployManifestReferences(content: string): string[] {
  const refs = new Set<string>();
  for (const match of content.matchAll(/(?<![\w-])([A-Za-z_][\w-]*)(?=[.:]([A-Za-z_$][\w$]*))/g)) refs.add(`${match[1]}.${match[2]}`);
  return [...refs];
}

/** The name a manifest gives the module of `filePath`: its base name, or its folder for `__init__.py`. */
export function deployModuleName(filePath: string): string {
  const base = path.basename(filePath, path.extname(filePath));
  return base === "__init__" ? path.basename(path.dirname(filePath)) : base;
}

/** Whether the nearest package.json folder above `filePath` (absolute, normalized) is marked in `packages`. */
export function inDeepImportedPackage(filePath: string, packages: ReadonlyMap<string, boolean>): boolean {
  for (let dir = path.posix.dirname(filePath); ; dir = path.posix.dirname(dir)) {
    const marked = packages.get(dir);
    if (marked !== undefined) return marked;
    if (path.posix.dirname(dir) === dir) return false;
  }
}

/** Path-like tokens: letters, digits, `_ $ @ . / -`. */
const PATH_TOKEN = /[\w@./-]+/g;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]sx?|vue|svelte|pyi?|rs|go|java|cs)$/;

/**
 * The source file paths a file writes, as written (relative to the workspace or to the file): a bundler entry
 * (`'src/worker.ts'`), a package.json script (`node scripts/x.mjs`), a Dockerfile `CMD python main.py`. Such a file
 * is run or built by name, so no import shows it is used. Absolute paths and URLs are left out.
 */
export function writtenSourcePaths(content: string): string[] {
  const paths = new Set<string>();
  for (const match of content.matchAll(PATH_TOKEN)) {
    let token = match[0];
    // A path ending a sentence: `see src/a.ts.`
    while (token.endsWith(".")) token = token.slice(0, -1);
    // After an interpolated folder (`${dir}/get_donors.js`) the path is relative to it, not absolute.
    if (token.startsWith("/") && content[match.index - 1] === "}") token = token.slice(1);
    if (SOURCE_EXTENSION.test(token) && !token.startsWith("/") && !token.includes("//")) paths.add(token);
  }
  return [...paths];
}

const URL_IMPORT = /\bnew\s+URL\s*\(\s*(["'`])(\.{1,2}\/[^"'`\n$]+)\1\s*,\s*import\.meta\.url\b/g;

/**
 * The relative specifiers of `new URL('./x', import.meta.url)`: how a Vite or webpack project loads a worker or an asset
 * (`new Worker(new URL('./worker', import.meta.url))`), resolved like an import by the bundler.
 */
export function urlImports(content: string): string[] {
  return [...new Set([...content.matchAll(URL_IMPORT)].map((match) => match[2]))];
}

/** A Vite `import.meta.glob(...)` call: its patterns (`!` negated) and its `base` option, as written. */
export interface ViteGlob {
  patterns: string[];
  base?: string;
}

const VITE_GLOB = /\bimport\.meta\.glob(?:Eager)?\s*(?:<[^>]*>\s*)?\(\s*/g;
const QUOTED = /^(["'`])((?:(?!\1)[^\\\n])*)\1/;
/** The options object of the call reaches its `base` key before any other call; a template `${...}` makes it dynamic. */
const GLOB_BASE = /^[^()]*?\bbase\s*:\s*(["'])([^"'\n]*)\1/;

/**
 * The files a Vite-based project (SvelteKit, Nuxt, Astro, Vite) loads with `import.meta.glob`: a string or an array of
 * strings, then options. Only quoted literals count; a pattern with `${` is computed and left out.
 */
export function viteGlobs(content: string): ViteGlob[] {
  return [...content.matchAll(VITE_GLOB)].flatMap((match) => {
    const { patterns, rest } = globPatterns(content.slice(match.index + match[0].length));
    const base = GLOB_BASE.exec(rest)?.[2];
    return patterns.length > 0 ? [{ patterns, ...(base ? { base } : {}) }] : [];
  });
}

/** The quoted literal or array of quoted literals opening `args`, and what follows them. */
function globPatterns(args: string): { patterns: string[]; rest: string } {
  const array = args.startsWith("[");
  let rest = array ? args.slice(1).trimStart() : args;
  const patterns: string[] = [];
  for (let quoted = QUOTED.exec(rest); quoted; quoted = array ? QUOTED.exec(rest) : null) {
    if (!quoted[2].includes("${")) patterns.push(quoted[2]);
    rest = rest.slice(quoted[0].length).replace(/^\s*,?\s*/, "");
  }
  return { patterns, rest: array ? rest.replace(/^\]\s*,?\s*/, "") : rest };
}

/** `{a,b}` alternatives expanded, nested ones included: `*.{ts,js}` gives `*.ts` and `*.js`. */
export function expandBraces(pattern: string): string[] {
  const open = pattern.search(/\{[^{}]*\}/);
  if (open < 0) return [pattern];
  const close = pattern.indexOf("}", open);
  return pattern.slice(open + 1, close).split(",").flatMap((choice) => expandBraces(pattern.slice(0, open) + choice + pattern.slice(close + 1)));
}

/** A `src` / `href` attribute value, quoted or not; `data-src` and escaped quotes in inline JSON are no attribute. */
const HTML_SOURCE_ATTRIBUTE = /(?<![\w-])(?:src|href)\s*=\s*(["']?)([^"'\s>]*)\1/gi;

/**
 * The source paths an HTML page loads: only its `src` / `href` attribute values, never its text or inline data (a
 * report page embedding workspace paths in JSON loads none of them, #757). Vite's `<script type="module"
 * src="/src/main.ts">` names the entry from the page's folder (the Vite root), so a root-relative value counts as
 * relative to it.
 */
export function htmlSourcePaths(content: string): string[] {
  return writtenSourcePaths([...content.matchAll(HTML_SOURCE_ATTRIBUTE)].map((match) => match[2].replace(/^\/(?!\/)/, "")).join("\n"));
}

const TEMPLATE_PATH = /`([\w@./-]*\$\{[^`}]+\}[\w@./${}-]*?)`/g;

/**
 * File names a source builds at run time and loads (`` path.resolve(dir, `config.${mode}.ts`) ``): the name with each
 * `${...}` as `*` (`config.*.ts`). Only names with a literal part besides the extension and the wildcards, so
 * `` `${name}.ts` `` names nothing.
 */
export function templatedSourceNames(content: string): string[] {
  const names = new Set<string>();
  for (const match of content.matchAll(TEMPLATE_PATH)) {
    const name = path.posix.basename(match[1].replaceAll(/\$\{[^}]*\}/g, "*"));
    if (SOURCE_EXTENSION.test(name) && /[\w-]/.test(name.replace(SOURCE_EXTENSION, "").replaceAll(/[*.]/g, ""))) names.add(name);
  }
  return [...names];
}

/**
 * Whether a workspace-relative path lies in a folder a migration tool runs files from (Knex, TypeORM, Sequelize, Prisma,
 * Django, Alembic...): `migrations/`, `data-migrations/`, `*_migrations/`, `alembic/versions/`.
 */
export function isMigrationFile(relativePath: string): boolean {
  const folders = normalizePath(relativePath).toLowerCase().split("/").slice(0, -1);
  return folders.some((folder, i) =>
    folder === "migrations" || folder.endsWith("-migrations") || folder.endsWith("_migrations") ||
    (folder === "versions" && folders[i - 1] === "alembic"));
}

/** `working-directory: <dir>` (GitHub Actions, Azure) and `cd <dir>` in a command. */
const WORKING_DIR = /(?:\bworking[-_]directory\s*:\s*|(?<![\w-])cd\s+)["']?([\w@.][\w@./-]*)/g;

/**
 * The folders a file's commands run in, as written (relative): a CI step's `working-directory`, a `cd` before a
 * command. The paths it writes may be relative to one of them. Absolute and templated folders are left out.
 */
export function writtenWorkingDirs(content: string): string[] {
  return [...new Set([...content.matchAll(WORKING_DIR)].map((match) => match[1]).filter((dir) => dir !== "." && dir !== ".."))];
}

/** Python `if __name__ == "__main__":`, Node `require.main === module`, `import.meta.main`, a Rust `fn main()`. */
const RUN_AS_PROGRAM = /\b__name__\s*==\s*["']__main__["']|\brequire\.main\s*===?\s*module\b|\bimport\.meta\.main\b|\bfn\s+main\s*\(/;

/** Whether the file runs as a program when started by path: an entry point, even with functions it exports. */
export function runsAsProgram(content: string): boolean {
  return RUN_AS_PROGRAM.test(content);
}

/** Generated-file markers, read in the head of the file only (a comment block above the code). */
const GENERATED_MARKER = /@generated\b|\bauto-?generated\b|\bautomatically generated\b|\bdo not (?:edit|modify)\b/i;
const GENERATED_HEAD_CHARS = 1024;

/** Whether the file header says the file is generated: a deletion there comes back with the next generation. */
export function isGeneratedFile(content: string): boolean {
  return GENERATED_MARKER.test(content.slice(0, GENERATED_HEAD_CHARS));
}
