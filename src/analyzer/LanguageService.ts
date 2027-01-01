import path from "node:path";
import { Parser } from "./Parser";
import { SymbolAnalyzer } from "./SymbolAnalyzer";
import { dropDotnetGraph } from "./architecture/dotnetProjects";
import { CSharpParser } from "./languages/CSharpParser";
import { GoParser } from "./languages/GoParser";
import { JavaParser } from "./languages/JavaParser";
import { PythonParser } from "./languages/PythonParser";
import { PythonSymbolAnalyzer } from "./languages/PythonSymbolAnalyzer";
import { RustParser } from "./languages/RustParser";
import { RustSymbolAnalyzer } from "./languages/RustSymbolAnalyzer";
import { isProjectFamilyFile } from "../shared/constants";
import { ILanguageAnalyzer, ISymbolAnalyzer, type ProjectNotes } from "./types";
import { Language } from "./language";
import { extractFilePath } from "./utils/PathExtractor";

export { Language };

/**
 * Factory service for obtaining language-specific analyzers.
 * Implements lazy-loading to avoid loading parsers for unused languages.
 */
export class LanguageService {
  private static readonly typeScriptParsers = new Map<string, Parser>();
  private static readonly typeScriptSymbolAnalyzers = new Map<string, SymbolAnalyzer>();
  private static readonly pythonParsers = new Map<string, PythonParser>();
  private static readonly pythonSymbolAnalyzers = new Map<string, PythonSymbolAnalyzer>();
  private static readonly rustParsers = new Map<string, RustParser>();
  private static readonly rustSymbolAnalyzers = new Map<string, RustSymbolAnalyzer>();
  private static readonly csharpParsers = new Map<string, CSharpParser>();
  private static readonly goParsers = new Map<string, GoParser>();
  private static readonly javaParsers = new Map<string, JavaParser>();

  private readonly rootDir?: string;
  private readonly extensionPath?: string;
  private readonly ignoreTypeImports?: boolean;

  constructor(rootDir?: string, _tsConfigPath?: string, extensionPath?: string, ignoreTypeImports?: boolean) {
    this.rootDir = rootDir;
    this.extensionPath = extensionPath;
    this.ignoreTypeImports = ignoreTypeImports;
  }

  /**
   * Instance method to get analyzer with instance-specific config
   */
  getAnalyzer(filePath: string): ILanguageAnalyzer {
    const actualPath = extractFilePath(filePath);
    return LanguageService.getAnalyzer(actualPath, this.rootDir, this.extensionPath, this.ignoreTypeImports);
  }

  /** Files whose dependency edges may change with this file's declarations; [] for an analyzer without `affectedBy`. */
  async affectedBy(filePath: string, event?: "create" | "change" | "delete"): Promise<string[]> {
    if (!LanguageService.isSupported(filePath)) return [];
    return (await this.getAnalyzer(filePath).affectedBy?.(filePath, event)) ?? [];
  }

  /** Notes of a .NET project-family file (#958); empty for any other file. */
  async projectNotes(filePath: string): Promise<ProjectNotes> {
    if (!isProjectFamilyFile(extractFilePath(filePath))) return { problems: [], info: [] };
    return (await this.csharpParser()?.projectNotes(filePath)) ?? { problems: [], info: [] };
  }

  /** Gives the persisted declarations to the analyzer that owns them (C# only); false when unused or unusable (#886 A1). */
  restoreDeclarations(data: string): boolean {
    const probe = path.join(this.rootDir ?? process.cwd(), "declarations.cs");
    return this.getAnalyzer(probe).restoreDeclarations?.(data) ?? false;
  }

  /** What the analyzers already created for this workspace want persisted, or null. Creates none. */
  serializeDeclarations(): string | null {
    const prefix = `${this.rootDir ?? ""}\u0000`;
    for (const [key, parser] of LanguageService.csharpParsers) {
      if (key.startsWith(prefix)) return parser.serializeDeclarations();
    }
    return null;
  }

  /** The workspace's C# parser (created on first ask, like every analyzer). */
  private csharpParser(): CSharpParser | undefined {
    const analyzer = this.getAnalyzer(path.join(this.rootDir ?? process.cwd(), "probe.cs"));
    return analyzer instanceof CSharpParser ? analyzer : undefined;
  }

  /** The `.cs` files among `files` that no .NET project owns; undefined only when the workspace has no .NET project (an empty list gives count 0, #898). */
  filesOutsideProjects(files: readonly string[]): { count: number; examples: { file: string; reason: string }[] } | undefined {
    return this.csharpParser()?.filesOutsideProjects(files);
  }

  /** Owner project folders of each `.cs` file among `files`; undefined when the workspace has no .NET project (#899). */
  fileOwners(files: readonly string[]): Record<string, readonly string[]> | undefined {
    // No `.cs` file asked: nothing to own, and no C# parser is created for a TS-only graph.
    return files.some((file) => file.toLowerCase().endsWith(".cs")) ? this.csharpParser()?.fileOwners(files) : undefined;
  }

  /** `.csproj` files that could not be read (workspace-relative, with the reason); [] without a C# parser (#899). */
  unreadableProjects(): { file: string; reason: string }[] {
    return this.csharpParser()?.unreadableProjects() ?? [];
  }

  /** True when the C# file belongs to no project of a .NET workspace (#898). */
  isOutsideAnyProject(file: string): boolean {
    return path.extname(file).toLowerCase() === ".cs" && (this.csharpParser()?.isOutsideAnyProject(file) ?? false);
  }

  /** Every edge was just bound against the current declarations and project model (a full build). */
  bindingsCurrent(): void {
    for (const [key, parser] of LanguageService.csharpParsers) if (key.startsWith(`${this.rootDir ?? ""}\u0000`)) parser.bindingsCurrent();
  }

  /**
   * `indexRevision()` of every analyzer already created for this workspace, in a fixed language order:
   * part of the unresolved-report cache key, since a declaration index changes without any reverse-index entry moving.
   */
  indexRevisions(): number[] {
    const prefix = `${this.rootDir ?? ""}\u0000`;
    const revisions: number[] = [];
    for (const cache of [LanguageService.typeScriptParsers, LanguageService.pythonParsers, LanguageService.rustParsers,
      LanguageService.csharpParsers, LanguageService.goParsers, LanguageService.javaParsers] as ReadonlyArray<Map<string, ILanguageAnalyzer>>) {
      for (const [key, analyzer] of cache) {
        if (key.startsWith(prefix) && analyzer.indexRevision) revisions.push(analyzer.indexRevision());
      }
    }
    return revisions;
  }

  /**
   * Instance method to get symbol analyzer with instance-specific config
   */
  getSymbolAnalyzer(filePath: string): ISymbolAnalyzer {
    const actualPath = extractFilePath(filePath);
    return LanguageService.getSymbolAnalyzer(actualPath, this.rootDir, this.extensionPath);
  }

  /**
   * Detect the language based on file extension
   */
  static detectLanguage(filePath: string): Language {
    // Extract file path from potential symbol ID
    const actualPath = extractFilePath(filePath);
    const ext = path.extname(actualPath).toLowerCase();

    switch (ext) {
      case ".ts":
      case ".tsx":
      case ".mts":
      case ".cts":
      case ".js":
      case ".jsx":
      case ".mjs":
      case ".cjs":
      case ".vue":
      case ".svelte":
      case ".gql":
      case ".graphql":
        return Language.TypeScript;

      case ".py":
      case ".pyi":
        return Language.Python;

      case ".rs":
      case ".toml":
        return Language.Rust;

      // .NET project-family files (#958, from .sln on): project links only, never symbols or call graphs.
      case ".cs":
      case ".csproj":
      case ".sln":
      case ".slnx":
      case ".props":
      case ".targets":
      case ".projitems":
      case ".shproj":
        return Language.CSharp;

      case ".go":
        return Language.Go;

      case ".java":
        return Language.Java;

      default:
        return Language.Unknown;
    }
  }

  /**
   * Get the appropriate parser for the given file path.
   * Lazy-loads parsers only when needed.
   */
  static getAnalyzer(filePath: string, rootDir?: string, extensionPath?: string, ignoreTypeImports?: boolean): ILanguageAnalyzer {
    const actualPath = extractFilePath(filePath);
    const language = this.detectLanguage(actualPath);

    switch (language) {
      case Language.TypeScript: {
        const cacheKey = this.buildCacheKey(rootDir, ignoreTypeImports ? "ignore-types" : "");
        const cached = this.typeScriptParsers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new Parser(rootDir, ignoreTypeImports);
        this.typeScriptParsers.set(cacheKey, created);
        return created;
      }

      case Language.Python: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.pythonParsers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new PythonParser(rootDir, extensionPath);
        this.pythonParsers.set(cacheKey, created);
        return created;
      }

      case Language.Rust: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.rustParsers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new RustParser(rootDir, extensionPath);
        this.rustParsers.set(cacheKey, created);
        return created;
      }

      case Language.CSharp: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.csharpParsers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new CSharpParser(rootDir, extensionPath);
        this.csharpParsers.set(cacheKey, created);
        return created;
      }

      case Language.Go: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.goParsers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new GoParser(rootDir, extensionPath);
        this.goParsers.set(cacheKey, created);
        return created;
      }

      case Language.Java: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.javaParsers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new JavaParser(rootDir, extensionPath);
        this.javaParsers.set(cacheKey, created);
        return created;
      }
      default:
        throw new Error(`Unsupported language for file: ${filePath}`);
    }
  }

  /**
   * Get the appropriate symbol analyzer for the given file path.
   * Lazy-loads analyzers only when needed.
   */
  static getSymbolAnalyzer(
    filePath: string,
    rootDir?: string,
    extensionPath?: string,
  ): ISymbolAnalyzer {
    const actualPath = extractFilePath(filePath);
    const language = this.detectLanguage(actualPath);

    switch (language) {
      case Language.TypeScript: {
        const cacheKey = this.buildCacheKey(rootDir);
        const cached = this.typeScriptSymbolAnalyzers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new SymbolAnalyzer(rootDir);
        this.typeScriptSymbolAnalyzers.set(cacheKey, created);
        return created;
      }

      case Language.Python: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.pythonSymbolAnalyzers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new PythonSymbolAnalyzer(rootDir, extensionPath);
        this.pythonSymbolAnalyzers.set(cacheKey, created);
        return created;
      }

      case Language.Rust: {
        const cacheKey = this.buildCacheKey(rootDir, extensionPath);
        const cached = this.rustSymbolAnalyzers.get(cacheKey);
        if (cached) {
          return cached;
        }
        const created = new RustSymbolAnalyzer(rootDir, extensionPath);
        this.rustSymbolAnalyzers.set(cacheKey, created);
        return created;
      }

      default:
        throw new Error(`Unsupported language for file: ${filePath}`);
    }
  }

  /**
   * Check if a file extension is supported
   */
  static isSupported(filePath: string): boolean {
    return this.detectLanguage(filePath) !== Language.Unknown;
  }

  /**
   * Reset all cached analyzers (useful for testing)
   */
  static reset(): void {
    this.typeScriptParsers.clear();
    this.typeScriptSymbolAnalyzers.clear();
    this.pythonParsers.clear();
    this.pythonSymbolAnalyzers.clear();
    this.rustParsers.clear();
    this.rustSymbolAnalyzers.clear();
    this.csharpParsers.clear();
    this.goParsers.clear();
    this.javaParsers.clear();
  }

  /** Release parsers owned by an ephemeral workspace without disturbing active projects. */
  static releaseWorkspace(rootDir: string): void {
    const prefix = `${rootDir}\u0000`;
    for (const [key, parser] of this.csharpParsers) if (key.startsWith(prefix)) parser.releaseKeptTrees();
    dropDotnetGraph(rootDir);
    for (const cache of [this.typeScriptParsers, this.typeScriptSymbolAnalyzers, this.pythonParsers,
      this.pythonSymbolAnalyzers, this.rustParsers, this.rustSymbolAnalyzers, this.csharpParsers,
      this.goParsers, this.javaParsers]) {
      for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
    }
  }

  /** Cheap enough to run before each query: see PathResolver.forgetFolders. */
  forgetFolders(): void {
    const prefix = `${this.rootDir ?? ""}\u0000`;
    for (const [key, parser] of LanguageService.typeScriptParsers) if (key.startsWith(prefix)) parser.forgetFolders();
  }

  /**
   * Files came or left: no analyzer may answer from the list of files it made before. New ignore rules (`rulesChanged`)
   * also reach the C# declarations, which the next use compares with the disk as a saved index does.
   */
  filesMoved(rulesChanged: boolean): void {
    const prefix = `${this.rootDir ?? ""}\u0000`;
    for (const key of LanguageService.javaParsers.keys()) if (key.startsWith(prefix)) LanguageService.javaParsers.delete(key);
    if (!rulesChanged) return;
    const csharp = [...LanguageService.csharpParsers].find(([key]) => key.startsWith(prefix))?.[1];
    if (!csharp) return;
    const declarations = csharp.serializeDeclarations(true);
    LanguageService.releaseWorkspace(this.rootDir ?? "");
    if (declarations !== null) this.restoreDeclarations(declarations);
  }

  private static buildCacheKey(...parts: Array<string | undefined>): string {
    return parts.map((part) => part ?? "").join("\u0000");
  }
}
