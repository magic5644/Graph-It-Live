import fs from "node:fs/promises";
import path from "node:path";
import { Node, Parser } from "web-tree-sitter";
import { firstNonNull, firstNonNullConcurrent } from "../../shared/concurrency";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { FileReader } from "../FileReader";
import { Dependency, ILanguageAnalyzer, SpiderError } from "../types";
import { extractFilePath } from "../utils/PathExtractor";
import { ReportReads } from "../utils/ReportReads";
import { mergeImport } from "../utils/resolveFileImports";
import { WasmParserFactory } from "./WasmParserFactory";

/** A `from module import names` statement, whose names may be submodules of a package. */
interface FromImport {
  module: string;
  names: string[];
  line: number;
  typeOnly: boolean;
}

/** Module-level dependencies by specifier: a repeated import folds into the first (mergeImport). */
type SeenImports = Map<string, Dependency>;

const PACKAGE_INIT = /[\\/]__init__\.pyi?$/;
/** `if TYPE_CHECKING:` (typing.TYPE_CHECKING, or any `x.TYPE_CHECKING`): read by type checkers only. */
const TYPE_CHECKING = /^(?:\w+\.)?TYPE_CHECKING$/;

/**
 * Python import parser backed by tree-sitter WASM.
 * Requires `extensionPath` to locate `dist/wasm`.
 * In unit tests, mock `WasmParserFactory` directly to avoid WASM initialization.
 */
export class PythonParser implements ILanguageAnalyzer {
  private parser: Parser | null = null;
  private readonly fileReader: FileReader;
  private readonly rootDir: string;
  private readonly extensionPath?: string;
  private initPromise: Promise<void> | null = null;

  constructor(rootDir?: string, extensionPath?: string) {
    this.fileReader = new FileReader();
    this.rootDir = rootDir || process.cwd();
    this.extensionPath = extensionPath;
  }

  /** Lazily initializes the WASM parser and reuses a single init promise. */
  private async ensureInitialized(): Promise<void> {
    // If parser is already initialized, return immediately
    if (this.parser) {
      return;
    }

    // Start initialization if not already in progress
    this.initPromise ??= (async () => {
      const extensionPath = await this.resolveExtensionPath();
      if (!extensionPath) {
        throw new Error(
          "Extension path required for WASM parser initialization. " +
          "Ensure PythonParser is constructed with extensionPath parameter."
        );
      }

      try {
        const factory = WasmParserFactory.getInstance();

        // Initialize web-tree-sitter with core WASM file
        const treeSitterWasmPath = path.join(
          extensionPath,
          "dist",
          "wasm",
          "tree-sitter.wasm"
        );
        await factory.init(treeSitterWasmPath);

        // Load Python language WASM and get parser
        const pythonWasmPath = path.join(
          extensionPath,
          "dist",
          "wasm",
          "tree-sitter-python.wasm"
        );
        this.parser = await factory.getParser("python", pythonWasmPath);
      } catch (error) {
        // Clear the promise so retry is possible
        this.initPromise = null;
        
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to initialize Python WASM parser: ${errorMessage}`,
          { cause: error }
        );
      }
    })();

    await this.initPromise;
  }

  private async resolveExtensionPath(): Promise<string | undefined> {
    if (this.extensionPath) {
      return this.extensionPath;
    }

    // Test/dev fallback: if running from repository root, use local dist/wasm.
    const cwdExtensionPath = process.cwd();
    const fallbackWasmPath = path.join(cwdExtensionPath, "dist", "wasm", "tree-sitter.wasm");

    try {
      await fs.access(fallbackWasmPath);
      return cwdExtensionPath;
    } catch {
      return undefined;
    }
  }

  /**
   * Parse Python imports from a file
   */
  async parseImports(filePath: string): Promise<Dependency[]> {
    try {
      // Ensure WASM parser is initialized
      await this.ensureInitialized();

      // Extract file path from potential symbol ID
      const actualPath = extractFilePath(filePath);
      const content = await this.fileReader.readFile(actualPath);
      const tree = this.parser?.parse(content);
      if (!tree) {
        throw new Error(`Failed to parse Python file: ${actualPath}`);
      }
      const dependencies: Dependency[] = [];
      const seen: SeenImports = new Map();
      const fromImports: FromImport[] = [];

      try {
        this.traverseTree(tree.rootNode, content, false, (node, typeOnly) => {
          // Handle: import module [as alias]
          if (node.type === "import_statement") {
            this.extractImportStatement(node, dependencies, seen, content, typeOnly);
          }
          // Handle: from module import name [as alias]
          else if (node.type === "import_from_statement") {
            const fromImport = this.extractImportFromStatement(node, dependencies, seen, content, typeOnly);
            if (fromImport) fromImports.push(fromImport);
          }
        });
      } finally {
        tree.delete();
      }

      await this.addImportedSubmodules(actualPath, fromImports, dependencies, seen);
      return dependencies;
    } catch (error) {
      throw SpiderError.fromError(error, filePath);
    }
  }

  /**
   * Resolve Python module path to absolute file path
   */
  async resolvePath(
    fromFile: string,
    moduleSpecifier: string,
  ): Promise<string | null> {
    try {
      // Ensure WASM parser is initialized
      await this.ensureInitialized();

      // Extract file path from potential symbol ID
      const actualFromFile = extractFilePath(fromFile);
      const fromDir = path.dirname(actualFromFile);

      // Handle relative imports (., ..)
      if (moduleSpecifier.startsWith(".")) {
        return await this.resolveRelativeImport(fromDir, moduleSpecifier);
      }

      // Handle absolute imports (workspace-relative)
      return await this.resolveAbsoluteImport(fromDir, moduleSpecifier);
    } catch {
      // Resolution failures are not critical - return null
      return null;
    }
  }

  /**
   * Extract import statement: import x, import x as y
   */
  private extractImportStatement(
    node: Node,
    dependencies: Dependency[],
    seen: SeenImports,
    content: string,
    typeOnly: boolean,
  ): void {
    // The modules imported: `import a.b` (dotted_name) or `import a.b as c` (aliased_import).
    const dottedNames = node.children.flatMap((child) => {
      if (child.type === "dotted_name") return [child];
      const aliased = child.type === "aliased_import" ? child.childForFieldName("name") : null;
      return aliased ? [aliased] : [];
    });

    for (const dottedName of dottedNames) {
      const module = this.getNodeText(dottedName, content);
      if (module) addImport(dependencies, seen, { path: "", type: "import", line: dottedName.startPosition.row + 1, module }, typeOnly);
    }
  }

  /**
   * Extract from...import statement: from x import y. Returns the module and the imported names,
   * which may be submodules of a package (`from pkg import sub`).
   */
  private extractImportFromStatement(
    node: Node,
    dependencies: Dependency[],
    seen: SeenImports,
    content: string,
    typeOnly: boolean,
  ): FromImport | null {
    // Find the module path (can be dotted_name or relative_import)
    let module: string | null = null;

    // Check for relative imports (., .., .module)
    const relativeImport = this.findChildByType(node, "relative_import");
    if (relativeImport) {
      module = this.getNodeText(relativeImport, content);
    } else {
      // Absolute import
      const dottedName = this.findChildByType(node, "dotted_name");
      if (dottedName) {
        module = this.getNodeText(dottedName, content);
      }
    }

    if (!module) return null;
    addImport(dependencies, seen, { path: "", type: "import", line: node.startPosition.row + 1, module }, typeOnly);
    // The imported names follow the `import` keyword: dotted_name or aliased_import.
    const importKeyword = node.children.findIndex((child) => child.type === "import");
    const imported = importKeyword < 0 ? [] : node.children.slice(importKeyword + 1);
    const names = imported.filter((child) => child.type === "dotted_name" || child.type === "aliased_import").flatMap((name) => {
      const dotted = name.type === "aliased_import" ? name.childForFieldName("name") : name;
      const text = dotted ? this.getNodeText(dotted, content) : "";
      return /^[A-Za-z_]\w*$/.test(text) ? [text] : [];
    });
    return names.length > 0 ? { module, names, line: node.startPosition.row + 1, typeOnly } : null;
  }

  /**
   * `from pkg import sub` imports the submodule pkg/sub.py when pkg is a package: add it as a dependency,
   * or its exports used as `sub.name` would have no importer. Only names that resolve to a file are added.
   */
  private async addImportedSubmodules(
    fromFile: string,
    fromImports: readonly FromImport[],
    dependencies: Dependency[],
    seen: SeenImports,
  ): Promise<void> {
    const found = await Promise.all(fromImports.map(async ({ module, names, line, typeOnly }) => {
      const resolved = await this.resolvePath(fromFile, module);
      if (!resolved || !PACKAGE_INIT.test(resolved)) return [];
      const specifiers = names.map((name) => (module.endsWith(".") ? `${module}${name}` : `${module}.${name}`));
      const files = await Promise.all(specifiers.map((specifier) => this.resolvePath(fromFile, specifier)));
      return specifiers.filter((_, i) => files[i] !== null).map((specifier) => ({ specifier, line, typeOnly }));
    }));
    for (const { specifier, line, typeOnly } of found.flat()) {
      addImport(dependencies, seen, { path: "", type: "import", line, module: specifier }, typeOnly);
    }
  }

  /**
   * Resolve relative import (., .., .module)
   */
  private async resolveRelativeImport(
    fromDir: string,
    moduleSpecifier: string,
  ): Promise<string | null> {
    // Count leading dots
    const dotsMatch = /^\.*/u.exec(moduleSpecifier);
    const dots = dotsMatch ? dotsMatch[0].length : 0;
    const modulePath = moduleSpecifier.slice(dots).replaceAll(".", "/");

    // Navigate up directories based on dot count
    let currentDir = fromDir;
    for (let i = 1; i < dots; i++) {
      currentDir = path.dirname(currentDir);
    }

    return this.firstExistingFile(moduleCandidates(currentDir, modulePath));
  }

  /** First existing candidate in candidate order (normalized); by default, probes stop at the first hit. */
  private firstExistingFile(candidates: readonly string[], find = firstNonNull): Promise<string | null> {
    return find(candidates, async (candidate) => ((await this.fileExists(candidate)) ? normalizePath(candidate) : null));
  }

  /**
   * Where an unresolved import deterministically points, existing or not (#774): a relative module (`.models`), or
   * the submodule of a workspace package (`pkg.gen` when `pkg/__init__.py` exists). Null for anything else, as the
   * standard library and site-packages hold most absolute imports.
   */
  async localTargetOf(fromFile: string, moduleSpecifier: string, reads = new ReportReads()): Promise<string | null> {
    const fromDir = path.dirname(extractFilePath(fromFile));
    const dots = /^\.*/u.exec(moduleSpecifier)?.[0].length ?? 0;
    const segments = moduleSpecifier.slice(dots).split(".").filter(Boolean);
    if (dots > 0) {
      let dir = fromDir;
      for (let i = 1; i < dots; i++) dir = path.dirname(dir);
      return segments.length > 0 && isPathWithinRootCanonical(dir, this.rootDir) ? normalizePath(path.join(dir, ...segments)) : null;
    }
    if (segments.length < 2) return null;
    const dirs = await reads.once(`python folders\0${fromDir}`, () => this.searchDirs(fromDir));
    const packages = await Promise.all(dirs.map((dir) => {
      const init = path.join(dir, segments[0], "__init__.py");
      return reads.once(`exists\0${init}`, () => this.fileExists(init));
    }));
    const index = packages.indexOf(true);
    return index < 0 ? null : normalizePath(path.join(dirs[index], ...segments));
  }

  /**
   * The folders an absolute import is looked for in, nearest first: the importing file's folder up to the workspace
   * root (or filesystem root), the configured root if the climb missed it, then their `src/` folders (a `src/` layout
   * puts packages one level down: `examples/app/src/pkg` is imported as `pkg` from `examples/app`).
   */
  private async searchDirs(fromDir: string): Promise<string[]> {
    const normalizedRoot = normalizePath(this.rootDir);
    const dirs = new Map<string, string>();
    const addDir = (dir: string) => {
      const normalizedDir = normalizePath(dir);
      if (!dirs.has(normalizedDir)) dirs.set(normalizedDir, dir);
    };

    let currentDir = fromDir;
    while (true) {
      addDir(currentDir);

      const parentDir = path.dirname(currentDir);
      if (parentDir === currentDir) {
        break; // Reached filesystem root
      }

      // Stop after checking the workspace root to avoid scanning unrelated paths
      if (normalizePath(parentDir) === normalizedRoot) {
        addDir(parentDir);
        break;
      }

      currentDir = parentDir;
    }
    addDir(this.rootDir);

    // Only where a `src/` folder exists: most absolute imports miss (stdlib).
    const srcDirs = await Promise.all([...dirs.values()].map(async (dir) => ((await this.isDirectory(path.join(dir, "src"))) ? [path.join(dir, "src")] : [])));
    return [...dirs.values(), ...srcDirs.flat()];
  }

  /**
   * Resolve absolute import (workspace-relative)
   */
  private async resolveAbsoluteImport(
    fromDir: string,
    moduleSpecifier: string,
  ): Promise<string | null> {
    // Convert module.submodule to module/submodule
    const modulePath = moduleSpecifier.replaceAll(".", "/");
    // Absolute imports mostly miss (stdlib, site-packages): probe every level at once, keep the nearest hit.
    return this.firstExistingFile(
      (await this.searchDirs(fromDir)).flatMap((dir) => moduleCandidates(dir, modulePath)),
      firstNonNullConcurrent,
    );
  }

  private async isDirectory(dirPath: string): Promise<boolean> {
    try {
      return (await fs.stat(dirPath)).isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Check if file exists
   */
  private async fileExists(filePath: string): Promise<boolean> {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /** Visits every node; `typeOnly` is true inside the body of an `if TYPE_CHECKING:` (not its else / elif). */
  private traverseTree(
    node: Node,
    content: string,
    typeOnly: boolean,
    visitor: (node: Node, typeOnly: boolean) => void,
  ): void {
    visitor(node, typeOnly);
    const condition = node.type === "if_statement" ? node.childForFieldName("condition") : null;
    const typeChecking = condition !== null && TYPE_CHECKING.test(this.getNodeText(condition, content));
    const body = typeChecking ? node.childForFieldName("consequence") : null;
    for (const child of node.children) {
      this.traverseTree(child, content, typeOnly || child.id === body?.id, visitor);
    }
  }


  /**
   * Find first child of a specific type
   */
  private findChildByType(
    node: Node,
    type: string,
  ): Node | null {
    for (const child of node.children) {
      if (child.type === type) {
        return child;
      }
    }
    return null;
  }

  /**
   * Get text content of a node
   */
  private getNodeText(node: Node, content: string): string {
    return content.slice(node.startIndex, node.endIndex);
  }
}

/** Records one import of `dependency.module`; a repeat folds into the first, so it stays type-only only while every import is. */
function addImport(dependencies: Dependency[], seen: SeenImports, dependency: Dependency, typeOnly: boolean): void {
  const flagged = typeOnly ? { ...dependency, typeOnly } : dependency;
  const previous = seen.get(dependency.module);
  if (previous) {
    mergeImport(previous, flagged);
    return;
  }
  seen.set(dependency.module, flagged);
  dependencies.push(flagged);
}

/** Files a Python module path can live in under `dir`, in lookup order. */
function moduleCandidates(dir: string, modulePath: string): string[] {
  return [
    path.join(dir, modulePath + ".py"),
    path.join(dir, modulePath + ".pyi"),
    path.join(dir, modulePath, "__init__.py"),
    path.join(dir, modulePath, "__init__.pyi"),
  ];
}
