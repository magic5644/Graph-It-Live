import path from "node:path";
import { Parser, type Node, type Tree } from "web-tree-sitter";
import { isProjectFamilyFile } from "../../shared/constants";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { FileReader } from "../FileReader";
import { Dependency, ILanguageAnalyzer, SpiderError, SpiderErrorCode, type ProjectNotes, type SymbolUse } from "../types";
import { extractFilePath } from "../utils/PathExtractor";
import { MAX_NESTING } from "./csharpSyntax";
import { limitError } from "./csharpLimits";
import { CSharpProjects } from "./csharpProjectScope";
import { bindSymbolUses, bindUses, createCSharpIndex, isMoreLabel, parseFullName, sitesOfSpecifier, type CSharpIndex } from "./csharpTypeIndex";
import { WasmParserFactory } from "./WasmParserFactory";

/** The sites `visible` keeps, or all of them when it keeps none (#898). */
function seenFirst<T extends { file: string }>(sites: readonly T[], visible: ((file: string) => boolean) | null): readonly T[] {
  if (visible === null) return sites;
  const kept = sites.filter((site) => visible(site.file));
  return kept.length > 0 ? kept : sites;
}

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
  /** Which projects own each file and what they see (#898): the scope names are looked up in. */
  private readonly projects: CSharpProjects;
  /** Edges restored from a cache were bound with a project model this process never saw (#898). */
  private modelUnknown = false;
  private projectRevision = 0;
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
    this.projects = new CSharpProjects(this.rootDir);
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
    if (isProjectFamilyFile(actualPath)) return this.projectLinksOf(normalizePath(actualPath));
    return (await this.withBoundTree(filePath, (root, actualPath, index) => bindUses(root, actualPath, index, this.projects.filterFor(normalizePath(actualPath)), this.rootDir))) ?? [];
  }

  /**
   * Every use of a workspace type in the file, not deduplicated, in (line, column) order (#912): the walk `parseImports`
   * deduplicates. A file outside the root has none. A nesting past the limit is `ANALYSIS_LIMIT_EXCEEDED`, never an empty list.
   */
  async symbolUses(filePath: string): Promise<SymbolUse[]> {
    const limit = (what: string, count: number, cap: number) => limitError(what, count, cap, extractFilePath(filePath), this.rootDir);
    const tooDeep = (depth: number) => limit("syntax nesting", depth, MAX_NESTING);
    try {
      return (await this.withBoundTree(filePath, (root, actualPath, index) => bindSymbolUses(root, index, tooDeep, this.projects.filterFor(normalizePath(actualPath)), limit))) ?? [];
    } catch (error) {
      // The declaration scan of the index reads the file first and refuses it as `parseImports` does: here it is a limit.
      if (error instanceof SpiderError && error.code === SpiderErrorCode.PARSE_ERROR && error.message.includes("nested too deep")) throw tooDeep(MAX_NESTING + 1);
      throw error;
    }
  }

  /** The guards both bindings share: a `.cs` file inside the root, the index ready, a tree freed after `bind`; null when there is nothing to bind. */
  private async withBoundTree<T>(filePath: string, bind: (root: Node, actualPath: string, index: CSharpIndex) => T): Promise<T | null> {
    const actualPath = extractFilePath(filePath);
    if (!CSharpParser.isCSharpSource(actualPath)) return null;
    // A file of no indexed project (an editor tab outside the workspace) resolves against nothing: no edge, never a workspace file (#886 AC20.2).
    if (!isPathWithinRootCanonical(actualPath, this.rootDir)) return null;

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
    if (!this.parser) return null;
    index.factsFor(actualPath, content);

    const tree = this.takeTree(content);
    if (!tree) return null;
    try {
      return bind(tree.rootNode, actualPath, index);
    } finally {
      tree.delete();
    }
  }

  /**
   * The links of a project-family file (#958): one dependency per link of the held model, `module` = the workspace-relative
   * target, line 1 (the model keeps no lines). Opens no file: the model was read through its bounded reader.
   */
  private async projectLinksOf(file: string): Promise<Dependency[]> {
    if (!isPathWithinRootCanonical(file, this.rootDir)) return [];
    const index = this.getIndex();
    await index.ready();
    return this.projects.linksFor(file, index).links.map((link) => ({
      path: link.to,
      type: link.kind === "solution" || link.kind === "compile" ? "contains" : "project",
      line: 1,
      module: link.to,
    }));
  }

  /** Notes of a project-family file (#958); empty for any other file. */
  async projectNotes(filePath: string): Promise<ProjectNotes> {
    const file = normalizePath(extractFilePath(filePath));
    if (!isProjectFamilyFile(file) || !isPathWithinRootCanonical(file, this.rootDir)) return { problems: [], info: [] };
    const index = this.getIndex();
    await index.ready();
    return this.projects.linksFor(file, index).notes;
  }

  /** A use of a type can sit in several files (`partial`): never asked of this method, see `resolvePaths`. */
  async resolvePath(fromFile: string, moduleSpecifier: string): Promise<string | null> {
    return (await this.resolvePaths(fromFile, moduleSpecifier))[0] ?? null;
  }

  /**
   * Every file declaring the type `moduleSpecifier` names, as `fromFile` sees it: the sites in its projects first, all
   * sites when none is (#898). All parts of a `partial` type, none when two files declare it.
   */
  async resolvePaths(fromFile: string, moduleSpecifier: string): Promise<string[]> {
    if (isProjectFamilyFile(fromFile)) {
      const index = this.getIndex();
      await index.ready();
      const target = this.projects.resolveLink(moduleSpecifier, index);
      return target === null ? [] : [target];
    }
    if (!parseFullName(moduleSpecifier)) return [];
    const index = this.getIndex();
    await index.ready();
    return sitesOfSpecifier(index, moduleSpecifier, this.projects.filterFor(normalizePath(fromFile))).map((site) => site.file);
  }

  /**
   * The files declaring the candidates of an ambiguous specifier, or null when it is not ambiguous. Parses nothing: the
   * specifier names its candidates.
   */
  async ambiguityOf(fromFile: string, moduleSpecifier: string): Promise<string[] | null> {
    if (isProjectFamilyFile(fromFile)) return null;
    const index = this.getIndex();
    await index.ready();
    const visible = this.projects.filterFor(normalizePath(fromFile));
    // `and <N> more` counts the candidates a long label leaves out: never a name to look up.
    const names = moduleSpecifier.split(" | ").filter((name) => !isMoreLabel(name));
    if (names.length === 1) {
      const name = parseFullName(moduleSpecifier);
      const sites = name ? seenFirst(index.lookup(name.scope, name.key), visible) : [];
      return sites.length > 1 && !sites.every((site) => site.partial) ? sites.map((site) => site.file) : null;
    }
    return [...new Set(names.flatMap((name) => {
      const full = parseFullName(name);
      return full ? seenFirst(index.lookup(full.scope, full.key), visible).map((site) => site.file) : [];
    }))].sort((a, b) => (a < b ? -1 : Number(a > b)));
  }

  /**
   * Files whose edges may change now that `filePath` changed (#886 D7). A project-family file reloads the model (#958);
   * a `.cs` created or deleted (or `undefined`: a warm run cannot tell) also changes its projects' compiled lists.
   */
  async affectedBy(filePath: string, event?: "create" | "change" | "delete"): Promise<string[]> {
    const file = normalizePath(filePath);
    if (isProjectFamilyFile(file)) return this.projectChanged(file, event);
    const affected = await this.getIndex().affectedBy(file);
    if (event === "change" || !CSharpParser.isCSharpSource(file)) return affected;
    return [...new Set([...affected, ...this.projects.projectFilesOf(file)])];
  }

  /**
   * A `.csproj` changed (#898): the `.cs` files whose scope changed, plus the writers of names whose declarations moved
   * between scopes. The first one after a restore returns every file: restored edges were bound with a model this
   * process never read. A project file the model already holds unchanged gives [].
   */
  private async projectChanged(file: string, event?: "create" | "change" | "delete"): Promise<string[]> {
    const index = this.getIndex();
    await index.ready();
    if (!index.inWorkspace(file)) return [];
    const everyone = this.modelUnknown;
    this.modelUnknown = false;
    const files = index.indexedFiles();
    const { changed, scope, moved, links } = this.projects.reload(file, files, event);
    if (changed) {
      this.projectRevision++;
      index.bumpRevision();
    }
    // An unusable declarations file with a restored reverse index asks for everything too (the untrusted flag).
    const affected = await index.affectedByModel({ scope, moved, everyone });
    // A project can import a file of a folder no index walks (`build/Common.props`): it stays out of the index (#1037).
    return links.size === 0 ? affected : [...new Set([...affected, ...[...links].filter((link) => index.inWorkspace(link))])];
  }

  /** The edges of every file were just bound against the current model: nothing is unknown any more (a full build). */
  bindingsCurrent(): void {
    this.modelUnknown = false;
    this.index?.markBound();
  }

  /** The `.cs` files no project owns, as the model sees them; undefined when the workspace has no .NET project. */
  filesOutsideProjects(files: Iterable<string>): { count: number; examples: { file: string; reason: string }[] } | undefined {
    return this.projects.outside([...files].map((file) => normalizePath(file)));
  }

  /** Owner project folders of each `.cs` file among `files`; undefined when the workspace has no .NET project (#899). */
  fileOwners(files: readonly string[]): Record<string, readonly string[]> | undefined {
    return this.projects.fileOwners(files);
  }

  /** `.csproj` files of the workspace that could not be read, with the reason (#899). */
  unreadableProjects(): { file: string; reason: string }[] {
    return this.projects.unreadableProjects();
  }

  isOutsideAnyProject(file: string): boolean {
    return this.projects.isOutside(normalizePath(file));
  }

  /** Loads the persisted declarations as the baseline of the first scan (#886 A1); false when they cannot be used. */
  restoreDeclarations(data: string): boolean {
    const usable = this.getIndex().restore(data);
    if (usable) this.modelUnknown = true;
    return usable;
  }

  /** The declarations to persist, or null when the index was never built or is as restored (#886 A1). */
  serializeDeclarations(always = false): string | null {
    return this.index?.serialize(always) ?? null;
  }

  /** Bumped when the declarations change: part of the unresolved-report cache key. */
  indexRevision(): number {
    return (this.index?.revision ?? 0) + this.projectRevision;
  }

  /**
   * Never reported as resolving to no file (#774): a type no workspace file declares is a framework or package type,
   * and an ambiguous one is reported through `ambiguityOf`.
   */
  localTargetOf(fromFile?: string, moduleSpecifier?: string): Promise<string | null> {
    // A `missing` project link (#958) names a file inside the root: its intended path, so the row matches the link.
    if (fromFile === undefined || moduleSpecifier === undefined || !isProjectFamilyFile(fromFile)) return Promise.resolve(null);
    return Promise.resolve(this.projects.missingTargetOf(normalizePath(fromFile), moduleSpecifier));
  }
}
