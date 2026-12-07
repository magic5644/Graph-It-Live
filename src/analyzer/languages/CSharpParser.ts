import path from "node:path";
import { Parser, type Tree } from "web-tree-sitter";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { FileReader } from "../FileReader";
import { Dependency, ILanguageAnalyzer, SpiderError, SpiderErrorCode } from "../types";
import { extractFilePath } from "../utils/PathExtractor";
import { bindUses, createCSharpIndex, parseFullName, sitesOfSpecifier, type CSharpIndex } from "./csharpTypeIndex";
import { WasmParserFactory } from "./WasmParserFactory";

/** Source text whose scan trees may wait for binding: about 100 MB of WASM tree at worst. */
const KEPT_TREES_BUDGET_CHARS = 4_000_000;

/**
 * C# dependency parser backed by tree-sitter WASM: a file depends on the files declaring the types it names (#886).
 * Requires `extensionPath` to locate `dist/wasm`.
 * In unit tests, mock `WasmParserFactory` directly to avoid WASM initialization.
 */
export class CSharpParser implements ILanguageAnalyzer {
  private parser: Parser | null = null;
  private readonly fileReader: FileReader;
    private readonly rootDir: string;
  private readonly extensionPath?: string;
  private initPromise: Promise<void> | null = null;
  private index: CSharpIndex | null = null;
  /** Trees of the declaration scan, by source text, until the file is bound (one parse per file, #886 A2). */
  private readonly keptTrees = new Map<string, Tree>();
  private keptChars = 0;
  /** Reads source text; a file with NUL bytes is binary, never source: it is refused, named by the caller (#886 AC18.5). */
  private readonly textReader = {
    readFile: async (file: string): Promise<string> => {
      const content = await this.fileReader.readFile(file);
      if (content.includes("\0")) {
        throw new SpiderError(`${path.basename(file)} is binary (NUL bytes), not C# source`, SpiderErrorCode.PARSE_ERROR, { filePath: file });
      }
      return content;
    },
  };

    constructor(rootDir?: string, extensionPath?: string) {
    this.fileReader = new FileReader();
        this.rootDir = rootDir ?? process.cwd();
    this.extensionPath = extensionPath;
  }

  /** Lazily initializes the WASM parser and reuses a single init promise. */
  private async ensureInitialized(): Promise<void> {
    if (this.parser) {
      return;
    }

    if (this.initPromise !== null) {
      return this.initPromise;
    }

    this.initPromise = (async () => {
      const extensionPath = this.extensionPath;
      if (!extensionPath) {
        throw new Error(
          "Extension path required for WASM parser initialization. " +
          "Ensure CSharpParser is constructed with extensionPath parameter."
        );
      }

      try {
        const factory = WasmParserFactory.getInstance();

        const treeSitterWasmPath = path.join(extensionPath, "dist", "wasm", "tree-sitter.wasm");
        await factory.init(treeSitterWasmPath);

        const csharpWasmPath = path.join(extensionPath, "dist", "wasm", "tree-sitter-c_sharp.wasm");
        this.parser = await factory.getParser("c_sharp", csharpWasmPath);
      } catch (error) {
        this.initPromise = null;
        const errorMessage = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Failed to initialize C# WASM parser: ${errorMessage}`,
          { cause: error }
        );
      }
    })();

    return this.initPromise;
  }


  /** The declarations of every `.cs` file of the root, built on first use (ADR-886 D2, D3). */
  private getIndex(): CSharpIndex {
    this.index ??= createCSharpIndex({
      root: this.rootDir,
      reader: this.textReader,
      prepare: () => this.ensureInitialized(),
      isSource: CSharpParser.isCSharpSource,
      parse: (content) => this.parser?.parse(content) ?? null,
      keep: (content, tree) => this.keepTree(content, tree),
    });
    return this.index;
  }

  /** Holds a scan tree for the binding pass, oldest first out past the budget (the trees live in WASM memory). */
  private keepTree(content: string, tree: Tree): boolean {
    if (content.length > KEPT_TREES_BUDGET_CHARS || this.keptTrees.has(content)) return false;
    this.keptChars += content.length;
    this.keptTrees.set(content, tree);
    for (const [text, old] of this.keptTrees) {
      if (this.keptChars <= KEPT_TREES_BUDGET_CHARS) break;
      this.keptTrees.delete(text);
      this.keptChars -= text.length;
      old.delete();
    }
    return true;
  }

  private takeTree(content: string): Tree | null {
    const tree = this.keptTrees.get(content);
    if (!tree) return this.parser?.parse(content) ?? null;
    this.keptTrees.delete(content);
    this.keptChars -= content.length;
    return tree;
  }

  /** Frees the trees nobody bound (files outside the Spider's index, a cancelled build). */
  releaseKeptTrees(): void {
    for (const tree of this.keptTrees.values()) tree.delete();
    this.keptTrees.clear();
    this.keptChars = 0;
  }

  /** The predicate `detectLanguage` applies: `Foo.CS` is C#, a `.csproj` is not (#887). */
  private static isCSharpSource(fileName: string): boolean {
    return path.extname(fileName).toLowerCase() === ".cs";
  }

  /**
   * One dependency per full type name the file uses, `module` = that name (`MyApp.Repo<T>`), or the candidates joined by
   * ` | ` when the name is ambiguous. External names give none.
   */
  async parseImports(filePath: string): Promise<Dependency[]> {
    const actualPath = extractFilePath(filePath);
    if (!CSharpParser.isCSharpSource(actualPath)) return [];
    // A file of no indexed project (an editor tab outside the workspace) resolves against nothing: no edge, never a workspace file (#886 AC20.2).
    if (!isPathWithinRootCanonical(actualPath, this.rootDir)) return [];

    let content: string;
    try {
      content = await this.textReader.readFile(actualPath);
    } catch (error) {
      throw SpiderError.fromError(error, actualPath);
    }

    const index = this.getIndex();
    await index.ready();
    // A restored index scans without the grammar (#886 A1).
    await this.ensureInitialized();
    if (!this.parser) return [];
    index.factsFor(actualPath, content);

    const tree = this.takeTree(content);
    if (!tree) return [];
    try {
      return bindUses(tree.rootNode, actualPath, index);
    } finally {
      tree.delete();
    }
  }

  /** A use of a type can sit in several files (`partial`): never asked of this method, see `resolvePaths`. */
  async resolvePath(fromFile: string, moduleSpecifier: string): Promise<string | null> {
    return (await this.resolvePaths(fromFile, moduleSpecifier))[0] ?? null;
  }

  /** Every file declaring the type `moduleSpecifier` names: all parts of a `partial` type, none when two files declare it. */
  async resolvePaths(_fromFile: string, moduleSpecifier: string): Promise<string[]> {
    if (!parseFullName(moduleSpecifier)) return [];
    const index = this.getIndex();
    await index.ready();
    return sitesOfSpecifier(index, moduleSpecifier).map((site) => site.file);
  }

  /**
   * The files declaring the candidates of an ambiguous specifier, or null when it is not ambiguous. Parses nothing: the
   * specifier names its candidates.
   */
  async ambiguityOf(_fromFile: string, moduleSpecifier: string): Promise<string[] | null> {
    const index = this.getIndex();
    await index.ready();
    const names = moduleSpecifier.split(" | ");
    if (names.length === 1) {
      const name = parseFullName(moduleSpecifier);
      const sites = name ? index.lookup(name.scope, name.key) : [];
      return sites.length > 1 && !sites.every((site) => site.partial) ? sites.map((site) => site.file) : null;
    }
    return [...new Set(names.flatMap((name) => {
      const full = parseFullName(name);
      return full ? index.lookup(full.scope, full.key).map((site) => site.file) : [];
    }))].sort((a, b) => (a < b ? -1 : Number(a > b)));
  }

  /** Files whose names may bind differently now that `filePath` changed (#886 D7). */
  affectedBy(filePath: string): Promise<string[]> {
    return this.getIndex().affectedBy(normalizePath(filePath));
  }

  /** Loads the persisted declarations as the baseline of the first scan (#886 A1); false when they cannot be used. */
  restoreDeclarations(data: string): boolean {
    return this.getIndex().restore(data);
  }

  /** The declarations to persist, or null when the index was never built or is as restored (#886 A1). */
  serializeDeclarations(): string | null {
    return this.index?.serialize() ?? null;
  }

  /** Bumped when the declarations change: part of the unresolved-report cache key. */
  indexRevision(): number {
    return this.index?.revision ?? 0;
  }

  /**
   * Never reported as resolving to no file (#774): a type no workspace file declares is a framework or package type,
   * and an ambiguous one is reported through `ambiguityOf`.
   */
  localTargetOf(): Promise<string | null> {
    return Promise.resolve(null);
  }
}
