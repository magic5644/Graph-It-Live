import type { Framework } from "../shared/graph-types";
import type { ReportReads } from "./utils/ReportReads";

export { normalizePath, normalizePathForComparison } from "../shared/path";

/**
 * Error codes for Spider analysis errors
 */
export enum SpiderErrorCode {
  /** File not found or unreadable */
  FILE_NOT_FOUND = "FILE_NOT_FOUND",
  /** File read permission denied */
  PERMISSION_DENIED = "PERMISSION_DENIED",
  /** File is too large to process */
  FILE_TOO_LARGE = "FILE_TOO_LARGE",
  /** Parse error in file content */
  PARSE_ERROR = "PARSE_ERROR",
  /** Module resolution failed */
  RESOLUTION_FAILED = "RESOLUTION_FAILED",
  /** Operation timeout */
  TIMEOUT = "TIMEOUT",
  /** Circular dependency detected */
  CIRCULAR_DEPENDENCY = "CIRCULAR_DEPENDENCY",
  /** Unknown or unclassified error */
  UNKNOWN = "UNKNOWN",
  /** Reverse index not ready (dead code scan guard) */
  INDEX_NOT_READY = "INDEX_NOT_READY",
  /** One name, several declaring modules: the caller must pick one (exit 2 on the CLI). */
  AMBIGUOUS_REFERENCE = "AMBIGUOUS_REFERENCE",
  /** A bounded analysis (C# symbol graph) went past one of its caps: the answer would be partial, so it is an error. */
  ANALYSIS_LIMIT_EXCEEDED = "ANALYSIS_LIMIT_EXCEEDED",
  /** A symbol selector the index does not resolve (not found, stale): the message names a workspace file, never read as a path violation. */
  SYMBOL_UNRESOLVED = "SYMBOL_UNRESOLVED",
}

/**
 * Custom error class for Spider analysis errors with structured metadata
 */
export class SpiderError extends Error {
  readonly code: SpiderErrorCode;
  readonly filePath?: string;
  readonly cause?: Error;
  readonly timestamp: number;
  /** FILE_TOO_LARGE: the file size and the limit it went past, when known (#960). */
  readonly sizeBytes?: number;
  readonly limitBytes?: number;
  /** TIMEOUT: the read timeout that fired, when known (#960). */
  readonly timeoutMs?: number;

  constructor(
    message: string,
    code: SpiderErrorCode,
    options?: {
      filePath?: string;
      cause?: Error;
      sizeBytes?: number;
      limitBytes?: number;
      timeoutMs?: number;
    },
  ) {
    super(message);
    this.name = "SpiderError";
    this.code = code;
    this.filePath = options?.filePath;
    this.cause = options?.cause;
    this.sizeBytes = options?.sizeBytes;
    this.limitBytes = options?.limitBytes;
    this.timeoutMs = options?.timeoutMs;
    this.timestamp = Date.now();

    // Maintains proper stack trace for where error was thrown
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, SpiderError);
    }
  }

  /**
   * Create a SpiderError from a native Error, classifying the error code
   */
  static fromError(error: unknown, filePath?: string): SpiderError {
    if (error instanceof SpiderError) {
      return error;
    }

    const cause = error instanceof Error ? error : undefined;
    const message =
      cause?.message ??
      (error !== null && typeof error === "object"
        ? JSON.stringify(error)
        : String(error));

    // Classify error based on message/code
    let code = SpiderErrorCode.UNKNOWN;
    if (cause) {
      const errCode = (cause as NodeJS.ErrnoException).code;
      if (errCode === "ENOENT") {
        code = SpiderErrorCode.FILE_NOT_FOUND;
      } else if (errCode === "EACCES" || errCode === "EPERM") {
        code = SpiderErrorCode.PERMISSION_DENIED;
      } else if (errCode === "EFBIG") {
        code = SpiderErrorCode.FILE_TOO_LARGE;
      } else if (errCode === "ETIMEDOUT") {
        code = SpiderErrorCode.TIMEOUT;
      } else if (errCode !== undefined) {
        // A system error names its path in the message: a folder called `parse` must not make it a parse error.
        code = SpiderErrorCode.UNKNOWN;
      } else if (message.includes("too large")) {
        code = SpiderErrorCode.FILE_TOO_LARGE;
      } else if (message.includes("parse") || message.includes("syntax")) {
        code = SpiderErrorCode.PARSE_ERROR;
      } else if (message.includes("timeout")) {
        code = SpiderErrorCode.TIMEOUT;
      }
    }

    return new SpiderError(message, code, { filePath, cause });
  }

  /**
   * Check if error is recoverable (can continue processing other files)
   */
  isRecoverable(): boolean {
    return [
      SpiderErrorCode.FILE_NOT_FOUND,
      SpiderErrorCode.PERMISSION_DENIED,
      SpiderErrorCode.PARSE_ERROR,
      SpiderErrorCode.RESOLUTION_FAILED,
    ].includes(this.code);
  }

  /**
   * Get a user-friendly error message
   */
  toUserMessage(): string {
    switch (this.code) {
      case SpiderErrorCode.FILE_NOT_FOUND:
        return `File not found: ${this.filePath || "unknown"}`;
      case SpiderErrorCode.PERMISSION_DENIED:
        return `Permission denied: ${this.filePath || "unknown"}`;
      case SpiderErrorCode.FILE_TOO_LARGE:
        return `File too large to process: ${this.filePath || "unknown"}`;
      case SpiderErrorCode.PARSE_ERROR:
        return `Failed to parse: ${this.filePath || "unknown"}`;
      case SpiderErrorCode.RESOLUTION_FAILED:
        return `Could not resolve module in: ${this.filePath || "unknown"}`;
      case SpiderErrorCode.TIMEOUT:
        return `Operation timed out`;
      case SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED:
        return this.message;
      case SpiderErrorCode.CIRCULAR_DEPENDENCY:
        return `Circular dependency detected`;
      default:
        return this.message;
    }
  }

  /**
   * Serialize error for logging/transport
   */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      filePath: this.filePath,
      timestamp: this.timestamp,
      stack: this.stack,
    };
  }
}

/**
 * Type of import/dependency statement. `side-effect` is a bare `import './x'`:
 * it runs the module but binds no symbol. `mod` is a Rust `mod x;` declaration: it places `x`
 * in the module tree (containment), so cycle detection ignores it. `project` and `contains` are .NET project links (#958):
 * `project` = ProjectReference, Import, shared project import, implicit `Directory.*` file; `contains` = a solution lists a
 * project, a project compiles a `.cs` (containment). Only opt-in readers return them (see `isProjectLink`).
 */
export type DependencyType = "import" | "require" | "export" | "dynamic" | "side-effect" | "mod" | "project" | "contains";

/** A .NET project link (#958): stored apart from code edges, never returned by a default reader. */
export const isProjectLink = (dep: Pick<Dependency, "type">): boolean => dep.type === "project" || dep.type === "contains";

/** Notes of a project-family file (#958): `problems` the model's warnings, `info` what is shown but not wrong. */
export interface ProjectNotes {
  problems: string[];
  info: string[];
}

/** Project links of one file (#958); `complete` is false when the reverse index cannot list them. */
export interface ProjectLinksResult {
  links: Dependency[];
  notes: ProjectNotes;
  complete: boolean;
}

export interface Dependency {
  path: string;
  type: DependencyType;
  line: number;
  module: string; // Original module specifier
  /** Every import of the target is type-only (`import type`, all `type` specifiers, `export type`): erased at runtime (#740) */
  typeOnly?: boolean;
}

/** A referencer of a file; `via` is the re-export barrel it imports the file through, absent for a direct import. */
export type ReferencingFile = Dependency & { via?: string };

export interface SpiderConfig {
  rootDir: string;
  tsConfigPath?: string;
  extensionPath?: string;
  maxDepth?: number;
  excludeNodeModules?: boolean;
  /** Ignore type-only imports/exports on TypeScript files */
  ignoreTypeImports?: boolean;
  /** Interval for worker progress reporting (defaults to 100 files) */
  indexingProgressInterval?: number;
  /** Enable reverse index for O(1) reverse dependency lookups */
  enableReverseIndex?: boolean;
  /** Number of files to process in parallel during indexing */
  indexingConcurrency?: number;
  /** Maximum cache size for dependency results (0 = unlimited) */
  maxCacheSize?: number;
  /** Maximum cache size for symbol analysis results (0 = unlimited) */
  maxSymbolCacheSize?: number;
  /** Maximum files to keep in SymbolAnalyzer memory (default: 100) */
  maxSymbolAnalyzerFiles?: number;
}

export interface ParsedImport {
  module: string;
  type: DependencyType;
  line: number;
  /** Type-only statement, erased at runtime (#740) */
  typeOnly?: boolean;
}

/**
 * Entry in the reverse index mapping a target file to its referencing files
 */
export interface ReverseIndexEntry {
  /** The source file that imports the target */
  sourcePath: string;
  /** Type of import */
  type: DependencyType;
  /** Line number of the import statement */
  line: number;
  /** Original module specifier */
  module: string;
  /** Type-only import, erased at runtime (#740) */
  typeOnly?: boolean;
}

/**
 * File hash for staleness detection (uses mtime + size for performance)
 */
export interface FileHash {
  /** File modification time in milliseconds */
  mtime: number;
  /** File size in bytes */
  size: number;
}

// Re-export IndexerStatus types for convenience
export type {
  IndexerState,
  IndexerStatusCallback,
  IndexerStatusSnapshot
} from "./IndexerStatus";

/**
 * Progress callback for indexing operations
 */
export type IndexingProgressCallback = (
  processed: number,
  total: number,
  currentFile?: string,
) => void;

/**
 * Serializable format for persisting the reverse index
 */
export interface SerializedReverseIndex {
  version: number;
  timestamp: number;
  rootDir: string;
  /** Map of target path -> array of referencing entries */
  reverseMap: Record<string, ReverseIndexEntry[]>;
  /** Map of file path -> file hash */
  fileHashes: Record<string, FileHash>;
  /** Map of source path -> module specifiers that resolved outside the workspace root */
  outOfRootImports?: Record<string, string[]>;
  /** Map of source path -> module specifiers that resolved to nothing (not outside the root) */
  unresolvedImports?: Record<string, string[]>;
  /** .NET project links (#958), target path -> entries; kept apart from `reverseMap` (code edges only) */
  projectReverseMap?: Record<string, ReverseIndexEntry[]>;
  /** Targets dropped on load because a link takes them out of the workspace; once one is back, the index is rebuilt */
  droppedTargets?: string[];
  /** Files the analysis skipped: their folders are known, although no file hash names them */
  skippedFiles?: string[];
  /** Source files an ignore rule left out of the listing the index was made from */
  ignoredFiles?: string[];
}

/** An import of the reverse index; no target when it resolved to nothing. Paths are normalized. */
export interface RecordedImport {
  sourcePath: string;
  specifier: string;
  targetPath: string | null;
}

/** What a full source listing tells beyond its files, to bring a saved index to the answers of a new one (#1037). */
export interface WorkspaceListing {
  ignoredFiles: readonly string[];
  /** Files known to have come or left: the events that named them may have updated the index already. */
  moved?: readonly string[];
  /** Whether an existing source file is one the listing leaves out. */
  isExcluded(filePath: string): boolean;
  /** The files whose imports may have another answer since the `moved` files came or left. */
  importersToReadAgain(imports: readonly RecordedImport[], moved: readonly string[]): Promise<string[]>;
}

export interface SymbolInfo {
  framework?: Framework;
  name: string;
  kind: string; // 'Function', 'Class', 'Interface', 'Variable', etc.
  line: number;
  /** Last line of the declaration (1-based); absent when the analyzer cannot tell */
  endLine?: number;
  isExported: boolean;
  id: string; // Unique ID: filePath:name
  parentSymbolId?: string; // Parent class/namespace ID (for methods/properties)
  category: "function" | "class" | "variable" | "interface" | "type" | "other";
  /** The module's default export, listed under its declared name (`export default function Panel` is `Panel`) */
  isDefaultExport?: boolean;
  /**
   * Python decorators, Java annotations, C# attributes: the definition (or, Java and C#, its enclosing type) carries
   * one, which may register it by reference (routes, commands, fixtures, injection)
   */
  isDecorated?: boolean;
  /**
   * Java `@Override`, C# `override`, any Go method: it may fulfil a supertype
   * contract whose caller is outside the workspace
   */
  overrides?: boolean;
  /** Go, Java, C#: called by the runtime or a test runner, never by the workspace (`convention:main`, `convention:test-function`) */
  entryPoint?: string;
  /** C#: first line of the declaration, attributes and modifiers included (1-based); `line` stays the name line. */
  startLine?: number;
  /** C#: this declaration is one part of a `partial` type; every part is listed in its own file. */
  partial?: true;
  /** C# types: namespace-qualified name as the binder shows an edge (`MyApp.Outer<T>.Inner`), the join key to a use. */
  fullName?: string;
}

/** One written use of a type in a C# file, as the binder sees it; `member` is the segment written right after the bound type. */
export interface SymbolUse {
  /** Binder full name, or `A.U | B.U` when ambiguous */
  module: string;
  line: number;
  column: number;
  member?: string;
}

/**
 * Go, Java, C#: the names a file writes, as the dead-code scan reads them (ADR-699). Declaration names excluded;
 * comments and strings are not code.
 */
export interface NameUses {
  /** Names written alone: `f()`, `T`, `x` */
  bare: string[];
  /** Names written as the member of an access: `x.name`, `pkg.Name`, Java `T::name`, a qualified name's last part */
  members: string[];
  /** Simple names of the types this file's types extend or implement, a `partial` type's own name, a static import's type */
  supertypes: string[];
  /** Java, C#: simple names of every type the file declares, so a subtype's subtypes are found too */
  types?: string[];
  /** C#: the types of `global using static` directives, whose members every file of the project reads bare */
  globalSupertypes?: string[];
  /** Go: the package clause */
  packageName?: string;
  /** Go: the file has a dot import (`import . "x"`): its bare names may use an imported package's exports */
  dotImport?: boolean;
}

export interface SymbolDependency {
  sourceSymbolId: string; // The symbol using the dependency (or 'file' if top-level)
  targetSymbolId: string; // The symbol being used
  targetFilePath: string;
  /** Line of the reference or call site (1-based); absent when unknown */
  line?: number;
  /** Whether this is a type-only import (interface, type alias) vs runtime code */
  isTypeOnly?: boolean;
  /**
   * `REFERENCES`: a runtime reference that is not a call there (`<Card />`, `onClick={save}`, `import('./m')`).
   * Absent: a call or another use of the symbol.
   */
  relation?: "REFERENCES";
}

/**
 * Language-agnostic analyzer interface for parsing imports and resolving paths.
 * Each language (TypeScript, Python, Rust) implements this interface.
 */
export interface ILanguageAnalyzer {
  /**
   * Parse imports/dependencies from a file.
   * @param filePath Absolute path to the file to parse
   * @returns Array of dependencies found in the file
   */
  parseImports(filePath: string): Promise<Dependency[]>;

  /** Every use of a workspace type in a file, not deduplicated, sorted by (line, column). C# only. */
  symbolUses?(filePath: string): Promise<SymbolUse[]>;

  /**
   * Resolve a module specifier to an absolute file path.
   * @param fromFile The file containing the import
   * @param moduleSpecifier The import path (e.g., './utils', '@/components', 'lodash')
   * @returns Resolved absolute path or null if cannot resolve
   */
  resolvePath(
    fromFile: string,
    moduleSpecifier: string,
  ): Promise<string | null>;

  /**
   * Like resolvePath(), but reports a target dropped because it lies outside
   * the workspace root. Analyzers whose resolver applies no root boundary omit it.
   */
  resolveImport?(
    fromFile: string,
    moduleSpecifier: string,
  ): Promise<ImportResolution>;

  /**
   * Every file a module specifier names, for a language where one name can be declared in several files (C# `partial`
   * types). An empty array means unresolved. Callers go through `resolveTargets()`, never `resolvePath()` (#886).
   */
  resolvePaths?(fromFile: string, moduleSpecifier: string): Promise<string[]>;

  /** Files whose edges may change because `filePath` was created, changed or deleted, beyond its importers (#886). */
  affectedBy?(filePath: string, event?: "create" | "change" | "delete"): Promise<string[]>;

  /** Loads persisted workspace declarations before the first scan; false when the payload cannot be used (#886 A1). */
  restoreDeclarations?(data: string): boolean;

  /** The workspace declarations to persist, or null when there is nothing new to write (#886 A1). */
  serializeDeclarations?(): string | null;

  /** The candidate files of an ambiguous specifier, or null when it is not ambiguous. Parses nothing (#886). */
  ambiguityOf?(fromFile: string, moduleSpecifier: string): Promise<string[] | null>;

  /** Bumped whenever the analyzer's workspace index changes; 0 before its first scan (#886). */
  indexRevision?(): number;

  /**
   * Where an import that resolved to nothing deterministically points in the workspace, whether it exists or not
   * (a generated file not built yet), or null when the specifier may name a library. Without it, the TS/JS path
   * resolver decides (relative and alias specifiers) (#774). `reads` shares the file-system reads of one report.
   */
  localTargetOf?(
    fromFile: string,
    moduleSpecifier: string,
    reads?: ReportReads,
  ): Promise<string | null>;
}

/** Outcome of resolving one import against the workspace root boundary. */
export interface ImportResolution {
  /** Resolved absolute path, or null when unresolved or outside the root */
  path: string | null;
  /** True when the import resolved to a file outside the workspace root */
  outsideRoot: boolean;
}

/**
 * Language-agnostic symbol analyzer interface for extracting symbols and dependencies.
 * Provides AST-level analysis for function/class/method dependencies.
 */
export interface ISymbolAnalyzer {
  /**
   * Analyze a file and extract symbols with their dependencies.
   * @param filePath Absolute path to the file to analyze
   * @returns Map of symbol IDs to symbol information
   */
  analyzeFile(filePath: string): Promise<Map<string, SymbolInfo>>;

  /**
   * Get symbol-level dependencies for a file.
   * @param filePath Absolute path to the file
   * @returns Array of symbol dependencies
   */
  getSymbolDependencies(filePath: string): Promise<SymbolDependency[]>;
}
