import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { createLimiter, mapWithConcurrency } from "../shared/concurrency";
import { SUPPORTED_SOURCE_FILE_REGEX } from "../shared/constants";
import { normalizePath } from "../shared/path";
import { detectCycles } from "../shared/cycleUtils";
import { ArchitectureReviewError, renderArchitectureMarkdown, type ArchitectureReview } from "./architecture/architectureReview";
import { renderStructureMarkdown } from "./architecture/architectureStructure";
import type { ArchitectureStructureDiff } from "../shared/architecture-model";
import { isCSharpFile, isPythonFile, SignatureAnalyzer, type BreakingChange, type ReexportedModule, type SignatureComparisonResult, type SignatureInfo } from "./SignatureAnalyzer";
import { SpiderError, SpiderErrorCode, type SymbolDependency, type SymbolInfo } from "./types";
import { initCSharpSignatures, INIT_FAILED } from "./languages/csharpSignatureParser";
import { initPythonSignatures, PYTHON_INIT_FAILED } from "./languages/pythonSignatureParser";
import { csharpDeclaredNames, csharpGraphParts, fileNoteKind, type CSharpApi } from "./utils/csharpSignatures";
import {
  CSharpReviewState, CSHARP_GREP_MAX_BUFFER, CSHARP_INIT_LIMITATION, CSHARP_REVIEW_COMPARE_DEADLINE_MS, csharpTestCandidates, gitFailureReason, globalImportArgs, grepArgs,
  isAbort, isCSharpTestPath, MAX_CSHARP_GREP_FILES, MAX_CSHARP_REMOVED_TYPES, MAX_REVIEW_GIT_PROCESSES, MAX_REVIEW_RETAINED_CHARS, searchName, searchTerms, seesNamespace, shown, typeWord,
} from "./utils/csharpReview";
import { compareVueContracts, readVueContract } from "./sfc/vueContract";
import { PathResolver } from "./utils/PathResolver";
import { functionCalls, hitTimeLimit, mayUseMember, pythonCallee, PYTHON_INIT_LIMITATION, readPythonUses, takeNotes, type PythonUses } from "./utils/pythonReview";
import { maskNonCode } from "./utils/maskNonCode";
import { findRemovedNameImporters, type ImporterSource } from "./utils/removedNameImporters";
import { visibleText } from "./utils/skippedFiles";
import { checkText, isMissingFile, MAX_TEXT_FILE_BYTES, readWorkspaceText } from "./utils/workspaceText";

const execFileAsync = promisify(execFile);
const DEFAULT_MAX_FILES = 200;
const DEFAULT_MAX_DEPTH = 3;
/** Changed symbols of one file reported at once: each reads consumer files, so an unbounded fan-out held every read in memory. */
const SYMBOL_CONCURRENCY = 8;
/**
 * Entries a signature cache keeps: the changed files of two Branch Watch reviews (the only cache
 * user) at its 2,000-file setting maximum. Changed files are not capped: at most 8 git processes
 * run at a time, but the base and head text of every analysed file stays in memory for the
 * review, so time and memory grow with maxFiles.
 */
const SIGNATURE_CACHE_SIZE = 4_000;
/** Output of the changed-path list: 64 MiB holds several hundred thousand paths. */
const CHANGED_FILE_LIST_MAX_BYTES = 64 * 1024 * 1024;
const MAX_MAX_DEPTH = 10;
/** Lowest score of a review with a new error violation of the architecture rules: high risk. */
const ARCHITECTURE_ERROR_SCORE = 50;
/** Bound on the reverse-index walk used to decide whether a consumer is under test. */
const MAX_COVERAGE_LOOKUP_FILES = 200;
const REACT_PROPS_LIMITATION = "React props-contract compatibility is not checked (contrat de props non analysé); JSX consumers must be reviewed manually.";
const VUE_PROPS_LIMITATION = "Vue props/emits compatibility is not checked (contrat de props/emits non analysé); template consumers must be reviewed manually.";
const PYTHON_UNFOUND_USER_LIMITATION = "no user was found for at least one removed or changed Python symbol, but a use through a package `__init__.py` or a module attribute (`package.module.name`) may be missed; check by hand";
const SIGNATURE_ANALYSIS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".py", ".cs"]);

/** Whether the review compares signatures of `file`: the one list review-pr and Branch Watch share. */
export function hasSignatureAnalysis(file: string): boolean {
  return SIGNATURE_ANALYSIS_EXTENSIONS.has(path.extname(file).toLowerCase());
}

export type ReviewRiskLevel = "low" | "medium" | "high" | "critical";

export interface ReviewGateOptions {
  baseRef: string;
  headRef?: string;
  maxFiles?: number;
  maxDepth?: number;
  /** Set to false when the caller reports import cycles itself; default true. */
  fileCycles?: boolean;
}

export interface ReviewEvidence {
  kind: "breaking-change" | "moved" | "impact" | "consumers" | "cycle" | "unused-export" | "test-candidate" | "partial";
  detail: string;
}

export interface ReviewScoreFactors {
  breakingChanges: number;
  /**
   * Weight of consumers left for the author: for a change that breaks call sites,
   * every consumer this diff does not touch, tested or not.
   */
  unverifiedConsumers: number;
  cycles: number;
  unusedExport: number;
  missingTestCandidate: number;
  partialImpact: number;
}

/**
 * Where a changed contract's consumers stand. A consumer that the diff already
 * updates is accounted for. A consumer a test exercises is accounted for only
 * when the change leaves its call sites valid: otherwise it is still broken, and
 * the test merely makes that breakage fail loudly.
 */
export interface ConsumerStanding {
  /**
   * Consumer files the diff already touches. File-level only: the file changed,
   * which does not prove its call to the changed symbol was fixed.
   */
  updated: string[];
  /** Consumer files the diff does not touch but a test reaches, so a real incompatibility fails loudly. */
  covered: string[];
  /** Neither — the risk this gate exists to report. */
  unverified: string[];
}

export interface ReviewSymbol {
  name: string;
  filePath: string;
  score: number;
  risk: ReviewRiskLevel;
  breakingChanges: BreakingChange[];
  impactedSymbolCount: number;
  consumers: ConsumerStanding;
  /**
   * Consumers, tests included, that may handle every member of a union or enum that gained
   * members (switch, `Record<T, …>`, mapped type `[K in T]`): likely to stop compiling.
   */
  exhaustiveConsumers?: string[];
  cycleEvidence: string[];
  unusedExportEvidence: boolean;
  testCandidates: string[];
  scoreFactors: ReviewScoreFactors;
  evidence: ReviewEvidence[];
}

/** An import cycle the diff creates or enlarges, between workspace-relative files. */
export interface ReviewCycle {
  classification: "introduced" | "aggravated";
  files: string[];
  changedFiles: string[];
}

/** File-level cycles the diff adds, or why they could not be determined. */
export interface FileCycleAnalysis {
  cycles: ReviewCycle[];
  limitations: string[];
}

export interface ReviewGateResult {
  baseRef: string;
  headRef: string;
  changedFiles: string[];
  symbols: ReviewSymbol[];
  /** Import cycles the diff introduces or aggravates; a cycle that already existed untouched is not listed. */
  cycles: ReviewCycle[];
  /** What the diff does to the rules of graphit.architecture.json; absent without one. */
  architecture?: ArchitectureReview;
  /** What the diff does to the units and folder groups; present whenever both trees were read, with or without a rules file. Informational: never changes the score or the gate. */
  structure?: ArchitectureStructureDiff;
  score: number;
  risk: ReviewRiskLevel;
  isPartial: boolean;
  limitations: string[];
}

export type ArchitectureDeltaSource = Pick<ReviewGateResult, "baseRef" | "headRef" | "architecture" | "structure"> & {
  limitations: string[];
  /** Head unit edges (`from\0to` -> file pairs): the delta draws the unchanged ones; never part of a ReviewGateResult (#843). */
  headUnitEdges?: ReadonlyMap<string, number>;
};

type ArchitectureReading = { review?: ArchitectureReview; structure?: ArchitectureStructureDiff; headUnitEdges?: ReadonlyMap<string, number>; limitations: string[] };

export interface SymbolDependentsProvider {
  getSymbolDependents(filePath: string, symbolName: string): Promise<Array<{ sourceSymbolId: string }>>;
  /**
   * File-level reverse index: which files reference `filePath`.
   *
   * Used to answer "is this consumer under test", which the symbol traversal
   * cannot answer on its own — it only records what its depth-limited walk from
   * the changed symbol happened to visit.
   */
  findReferencingFiles?(filePath: string): Promise<Array<{ path: string }>>;
  findReferencingFilesWithFallback?(filePath: string): Promise<Array<{ path: string }>>;
  /** findReferencingFilesWithFallback for every file, by normalized path, with one fallback scan of the workspace. */
  findManyReferencingFilesWithFallback?(filePaths: readonly string[]): Promise<Map<string, Array<{ path: string }>>>;
  getSymbolGraph?(filePath: string): Promise<{ symbols: SymbolInfo[]; dependencies: SymbolDependency[] }>;
  findUnusedSymbols?(filePath: string): Promise<SymbolInfo[]>;
  /** Import cycles among `changedFiles` that the diff from `baseRef` to `headRef` adds; absent when the host cannot read the base. */
  findFileCycles?(changedFiles: string[], baseRef: string, headRef: string): Promise<FileCycleAnalysis>;
  /** The architecture rules checked on the base and the head, compared; no review when neither has a config. */
  reviewArchitecture?(changedFiles: string[], baseRef: string, headRef: string): Promise<ArchitectureReading>;
  /** Waits until the review has read the head, or failed to; never rejects. */
  whenHeadRead?(baseRef: string, headRef: string): Promise<void>;
}

type ReviewDependent = Pick<SymbolDependency, "sourceSymbolId"> & Partial<Pick<SymbolDependency, "relation" | "line">>;
interface ReferenceConsumer {
  filePath: string;
  line?: number;
  /** References the changed symbol itself, not a dependent of it: it may call it with any arguments. */
  direct: boolean;
}

interface FileEvidence {
  cycleSymbols: Set<string>;
  unusedSymbols: Set<string>;
  testCandidates: string[];
  /** The file is in an import cycle the diff adds: every changed symbol of it is then in a cycle. */
  inFileCycle: Promise<boolean>;
  /** Top-level functions of the changed file, read from its new content. */
  functions: SignatureInfo[];
  /** The file's limitations: evidence that is partial for this file is reported there. */
  limitations: string[];
}

/** A signature comparison, plus where a removed symbol moved to within the same diff. */
interface ReviewComparison {
  symbolName: string;
  breakingChanges: BreakingChange[];
  /** Workspace-relative file now declaring the symbol; its dependents are walked there. */
  movedTo?: string;
  /** Files that still import the moved or removed symbol from its old module, so they break. */
  staleImporters?: string[];
  /** C#: the symbol's name in the symbol graph (`Type[.Member]`, no namespace); absent when the graph cannot name it. */
  graphName?: string;
  /** C#: the graph name of the declaring type, where a member's consumers are walked from. */
  graphType?: string;
  /** C#: a constructor or static member, which callers can reach without naming its type (see `csharpGraphParts`). */
  graphUnseen?: boolean;
  /** C#: the consumers come from a text search (a removed type), not from the head index. */
  textSearch?: boolean;
  /** C#: the consumers are known to be incomplete. */
  partialImpact?: boolean;
}

/** The declaring type of a C# symbol, whether the symbol is one of its members (a constructor is), and whether callers can skip naming the type. */
interface CSharpOwner {
  type: string;
  member: boolean;
  unseen: boolean;
}

/** One review's pointer into its shared state: the head ref and the caches every file of the review shares. */
interface ReviewRef {
  headRef: string;
  moves: MoveIndex;
}

/** What the C# comparison of one changed file left for the per-symbol work. */
interface CSharpPrepared {
  comparisons: ReviewComparison[];
  limitations: string[];
  /** Types the head file declares, until the review knows which removed types to look for among them. */
  declared?: string[];
}

/** A removed C# type whose consumers a text search must find. */
/** Consumer candidates of each removed type name, and the text read from each candidate (null: unread). */
interface RemovedTypeHits {
  found: Map<string, { files: string[]; partial?: string }>;
  contents: Map<string, string | null>;
}

interface RemovedType {
  relativePath: string;
  comparison: ReviewComparison;
  display: string;
  search: { name: string; changed: boolean };
  /** Namespace of a top-level type (`""` for the global one); absent for a nested type, which inheritance can reach without it. */
  namespace?: string;
}

/** Base and head content of one changed source file. */
interface ChangedSource {
  relativePath: string;
  absolutePath: string;
  oldContent: string | null;
  newContent: string | null;
  /** Why the file could not be read at one of the refs (unsafe, too large, binary); absent when both reads worked. */
  unreadable?: string;
}

/** Cross-file state of one review, used to tell a moved symbol from a removed one. */
interface MoveIndex {
  sources: Map<string, ChangedSource>;
  /** Exported name → changed files that export it at the head ref but not at the base ref; parsed on the first removal. */
  targets: () => Map<string, Array<{ relativePath: string; absolutePath: string; content: string }>>;
  /** Changed Python files past a reading limit, filled with `targets`: what they declare is not known. */
  unread: Array<{ relativePath: string; content: string; limit: string }>;
  /** Memoized stale importers per old module and exported name; null when they could not be checked. */
  stale: Map<string, Promise<string[] | null>>;
  /** Memoized text search for the importers of a deleted module, per module. */
  grep: Map<string, Promise<string[] | string>>;
  /** Memoized head content of the candidate importers, shared by every exported name. */
  contents: Map<string, Promise<string | null>>;
  /** Workspace-relative files that sit in an import cycle the diff adds; awaited only to score, so the files are analyzed meanwhile. */
  cycleFiles: Promise<ReadonlySet<string>>;
  /** Dependent walks, per file, symbol and depth: the members of one type share the walk of the type. */
  walks: Map<string, Promise<SymbolImpact>>;
  /** Exhaustive consumers per type and consumer set, and each consumer's masked code. */
  exhaustive: Map<string, Promise<string[]>>;
  code: Map<string, Promise<string | null>>;
  /** The names each consumer reads as a member, for every widened member of the review. */
  reads: Map<string, Promise<ReadonlySet<string>>>;
  /** Open-paren index to argument count, per consumer file; one linear pass per file for the whole review. */
  parens: Map<string, Map<number, number>>;
  /** What the review learned about its C# files; reported once at the end. */
  csharp: CSharpReviewState;
  /** The C# comparison of each changed `.cs` file, made before the per-file analysis. */
  csharpPrepared: Map<string, CSharpPrepared>;
  /** False when the Python grammar could not be loaded: no `.py` file is compared, one limitation says so. */
  pythonReady: boolean;
  /** Users of a Python class, per module and class: its changed methods share one walk and one importer search. */
  pythonClasses: Map<string, Promise<SymbolImpact>>;
  /** The names each Python consumer uses, read once per review. */
  pythonUses: Map<string, PythonUses>;
}

/** The changed file whose removals are being matched against the other changed files. */
interface MoveScope {
  relativePath: string;
  absolutePath: string;
  oldContent: string;
  headRef: string;
  changedFiles: ReadonlySet<string>;
  moves: MoveIndex;
  limitations: string[];
  /** The file no longer exists at the head ref: the resolver cannot find it, so importers are matched by specifier. */
  deleted?: boolean;
}

interface DependentWalkState {
  seen: Set<string>;
  testDependents: Set<string>;
  consumerFiles: Set<string>;
  edges: Map<string, Set<string>>;
  next: Array<{ filePath: string; symbolName: string }>;
  references: ReferenceConsumer[];
  /** Levels walked so far: 0 while collecting the changed symbol's own dependents. */
  level: number;
  /** Files that depend on the walked symbol itself (level 0). */
  direct: Set<string>;
}

/** Deterministic, local Git-diff review analysis. */
export class ReviewGateAnalyzer {
  private readonly normalizedRoot: string;
  private readonly signatures: SignatureAnalyzer;
  private readonly resolver: PathResolver;
  /** Every git process of this analyzer: a review never runs more than MAX_REVIEW_GIT_PROCESSES at once, whatever starts them. */
  private readonly limitGit = createLimiter(MAX_REVIEW_GIT_PROCESSES);

  /**
   * `signatureCache`: signature comparisons kept between reviews by a caller that repeats them (Branch
   * Watch, on every file event); a comparison only depends on the path and both contents (#605).
   * `extensionPath`: where `dist/wasm` is, for the C# and Python grammars; without it a changed `.cs` or `.py` file is reported as not compared.
   */
  constructor(
    private readonly workspaceRoot: string,
    private readonly dependents?: SymbolDependentsProvider,
    private readonly signatureCache?: Map<string, SignatureComparisonResult[]>,
    private readonly extensionPath?: string,
  ) {
    this.normalizedRoot = normalizePath(path.resolve(workspaceRoot));
    this.signatures = new SignatureAnalyzer(workspaceRoot);
    this.resolver = new PathResolver(undefined, true, workspaceRoot);
  }

  async analyze(options: ReviewGateOptions): Promise<ReviewGateResult> {
    return (await this.analyzeWithDelta(options)).result;
  }

  /** analyze() plus the head unit edges the delta SVG draws as context; the result is the one analyze() returns. */
  async analyzeWithDelta(options: ReviewGateOptions): Promise<{ result: ReviewGateResult; headUnitEdges?: ReadonlyMap<string, number> }> {
    const maxFiles = this.validateLimit(options.maxFiles, DEFAULT_MAX_FILES, Number.POSITIVE_INFINITY, "maxFiles");
    const maxDepth = this.validateLimit(options.maxDepth, DEFAULT_MAX_DEPTH, MAX_MAX_DEPTH, "maxDepth");
    const headRef = await this.checkRefs(options.baseRef, options.headRef);
    const changedFiles = await this.getChangedFiles(options.baseRef, headRef, maxFiles);
    const changedFileSet = new Set(changedFiles);
    const symbols: ReviewSymbol[] = [];
    const limitations: string[] = [];
    const analysisAvailability = { cycle: false, unused: false };

    if (changedFiles.length === maxFiles) {
      limitations.push(`Analysis limited to ${maxFiles} changed files.`);
    }

    // Both settle (never reject) while the files are analyzed: reading the whole head and base graphs takes seconds.
    const architecturePromise = this.collectArchitecture(changedFiles, options.baseRef, headRef);
    const fileCyclesPromise = options.fileCycles === false ? Promise.resolve({ cycles: [], limitations: [] }) : this.collectFileCycles(changedFiles, options.baseRef, headRef);
    const cycleFiles = fileCyclesPromise.then((analysis) => new Set(analysis.cycles.flatMap((cycle) => cycle.changedFiles.map((file) => normalizePath(file)))));
    const sources = await this.loadChangedSources(changedFiles, options.baseRef, headRef);
    // Reading the working tree brings the index up to date: a caller written a moment ago is in no event yet (#1037).
    if (headRef === "HEAD") await this.dependents?.whenHeadRead?.(options.baseRef, headRef);
    let targets: ReturnType<MoveIndex["targets"]> | undefined;
    const unread: MoveIndex["unread"] = [];
    const moves: MoveIndex = {
      sources, targets: () => (targets ??= this.collectMoveTargets(sources, unread)), unread, stale: new Map(), grep: new Map(), contents: new Map(), cycleFiles,
      walks: new Map(), exhaustive: new Map(), code: new Map(), reads: new Map(), parens: new Map(), csharp: new CSharpReviewState(), csharpPrepared: new Map(),
      pythonReady: await this.initPython(changedFiles, limitations), pythonClasses: new Map(), pythonUses: new Map(),
    };
    await this.prepareCSharp(changedFiles, moves, headRef, limitations);
    // Each file gets its own limitations, merged in file order, so the report matches a sequential run.
    // The shared caches memoize promises, so files analyzed at the same time share one lookup.
    const analyses = await mapWithConcurrency(changedFiles, 4, async (relativePath) => {
      const fileLimitations: string[] = [];
      const fileSymbols = await this.analyzeChangedFile(relativePath, headRef, maxDepth, fileLimitations, analysisAvailability, changedFileSet, moves);
      return { fileSymbols, fileLimitations };
    });
    const fileCycles = await fileCyclesPromise;
    limitations.push(...fileCycles.limitations);
    for (const { fileSymbols, fileLimitations } of analyses) {
      symbols.push(...fileSymbols);
      limitations.push(...fileLimitations);
    }
    limitations.push(...moves.csharp.limitations());
    for (const limitation of [REACT_PROPS_LIMITATION, VUE_PROPS_LIMITATION]) {
      if (symbols.some((symbol) => symbol.evidence.some((item) => item.detail === limitation))) limitations.push(limitation);
    }

    const architecture = await architecturePromise;
    // An invalid rules file at the head stops the review: the user can fix it.
    if (architecture.fatal) throw architecture.fatal;
    // Both checks read the same trees: their reading limitations are reported once.
    limitations.push(...architecture.limitations.filter((limitation) => !fileCycles.limitations.includes(limitation)));

    symbols.sort((a, b) => b.score - a.score || byCodeUnit(a.filePath, b.filePath) || byCodeUnit(a.name, b.name));
    const symbolScore = symbols.reduce((highest, symbol) => Math.max(highest, symbol.score), 0);
    const score = architecture.review?.newErrors ? Math.max(symbolScore, ARCHITECTURE_ERROR_SCORE) : symbolScore;
    const result: ReviewGateResult = {
      baseRef: options.baseRef,
      headRef,
      changedFiles,
      symbols,
      cycles: fileCycles.cycles,
      ...(architecture.review ? { architecture: architecture.review } : {}),
      ...(architecture.structure ? { structure: architecture.structure } : {}),
      score,
      risk: riskForScore(score),
      isPartial: limitations.length > 0,
      // Limitations quote repository file names: escaped once here, so no surface prints a raw control character.
      limitations: limitations.map((line) => visibleText(line)),
    };
    return { result, ...(architecture.headUnitEdges ? { headUnitEdges: architecture.headUnitEdges } : {}) };
  }

  /** analyze() minus the symbol work: the architecture review and structure diff only. Throws an invalid head rules file. */
  async analyzeArchitecture(options: { baseRef: string; headRef?: string }): Promise<ArchitectureDeltaSource> {
    const headRef = await this.checkRefs(options.baseRef, options.headRef);
    // Only rules-file edits are read from the changed files; no cap.
    const changedFiles = await this.getChangedFiles(options.baseRef, headRef, Number.POSITIVE_INFINITY);
    const architecture = await this.collectArchitecture(changedFiles, options.baseRef, headRef);
    if (architecture.fatal) throw architecture.fatal;
    return {
      baseRef: options.baseRef,
      headRef,
      ...(architecture.review ? { architecture: architecture.review } : {}),
      ...(architecture.structure ? { structure: architecture.structure } : {}),
      ...(architecture.headUnitEdges ? { headUnitEdges: architecture.headUnitEdges } : {}),
      limitations: architecture.limitations.map((line) => visibleText(line)),
    };
  }

  /** Validates both refs and checks they name commits; returns the head ref (default HEAD). */
  private async checkRefs(baseRef: string, headRef = "HEAD"): Promise<string> {
    this.validateRef(baseRef, "baseRef");
    this.validateRef(headRef, "headRef");
    await this.assertCommit(baseRef);
    await this.assertCommit(headRef);
    return headRef;
  }

  private async collectFileCycles(changedFiles: string[], baseRef: string, headRef: string): Promise<FileCycleAnalysis> {
    if (!this.dependents?.findFileCycles) {
      return { cycles: [], limitations: ["Import-cycle evidence unavailable: file-cycle provider is not configured."] };
    }
    try {
      return await this.dependents.findFileCycles(changedFiles, baseRef, headRef);
    } catch {
      return { cycles: [], limitations: ["Import-cycle evidence unavailable: the dependency graph could not be compared with the base ref."] };
    }
  }

  /** The architecture review and structure diff, or why they are unavailable; settles (never rejects), an invalid head rules file is `fatal`. */
  private async collectArchitecture(changedFiles: string[], baseRef: string, headRef: string): Promise<ArchitectureReading & { fatal?: Error }> {
    if (!this.dependents?.reviewArchitecture) return { limitations: [] };
    try {
      return await this.dependents.reviewArchitecture(changedFiles, baseRef, headRef);
    } catch (error) {
      if (error instanceof ArchitectureReviewError) return { limitations: [], fatal: error };
      return { limitations: [`Architecture rules unavailable: ${limitationReason(error)}`] };
    }
  }

  /** A ref starting with "-" would reach git as an option (for example --output=<file>). */
  private validateRef(ref: string, name: string): void {
    if (ref.length === 0 || ref.startsWith("-")) {
      throw new Error(`${name} must be a Git ref that does not start with "-"`);
    }
  }

  private validateLimit(value: number | undefined, fallback: number, maximum: number, name: string): number {
    const resolved = value ?? fallback;
    if (!Number.isInteger(resolved) || resolved < 1 || resolved > maximum) {
      throw new Error(Number.isFinite(maximum) ? `${name} must be an integer between 1 and ${maximum}` : `${name} must be an integer of at least 1`);
    }
    return resolved;
  }

  /** Base and head content of every changed file the signature analysis supports, read once per review. */
  private async loadChangedSources(changedFiles: string[], baseRef: string, headRef: string): Promise<Map<string, ChangedSource>> {
    const supported = changedFiles.filter(hasSignatureAnalysis);
    // Up to two git processes per file: 4 files at a time keeps at most 8 running, whatever the number of changed files.
    const loaded = await mapWithConcurrency(supported, 4, async (relativePath): Promise<ChangedSource> => {
      const absolutePath = this.resolveWorkspacePath(relativePath);
      try {
        // Drain both reads on failure so Git cannot keep the workspace busy during Windows cleanup.
        const [oldContent, newContent] = await Promise.allSettled([
          this.gitShow(baseRef, relativePath),
          this.readHeadContent(headRef, absolutePath, relativePath),
        ]);
        if (oldContent.status === "rejected") throw oldContent.reason;
        if (newContent.status === "rejected") throw newContent.reason;
        return { relativePath, absolutePath, oldContent: oldContent.value, newContent: newContent.value };
      } catch (error) {
        // An unreadable file is neither added nor deleted: the review goes on with the others, marked partial.
        return { relativePath, absolutePath, oldContent: null, newContent: null, unreadable: limitationReason(error) };
      }
    });
    return new Map(loaded.map((source) => [source.relativePath, source]));
  }

  /** Why a version of a changed file was not read; only a Python file has such a limit. */
  private pythonLimit(relativePath: string, content: string | null): string | undefined {
    return content !== null && isPythonFile(relativePath) ? this.signatures.pythonLimit(content) : undefined;
  }

  /** Names each changed file exports at the head ref but did not export at the base ref: where a removed symbol may have moved. */
  private collectMoveTargets(sources: Map<string, ChangedSource>, unread: MoveIndex["unread"]): ReturnType<MoveIndex["targets"]> {
    const targets: ReturnType<MoveIndex["targets"]> = new Map();
    for (const { relativePath, absolutePath, oldContent, newContent } of sources.values()) {
      // C# identity is the full name: a type moved between files is reported by the removal's own limitation.
      if (newContent === null || isCSharpFile(relativePath)) continue;
      let added: string[];
      try {
        const limit = this.pythonLimit(relativePath, newContent);
        if (limit !== undefined) unread.push({ relativePath, content: newContent, limit });
        // The names of a version that was not read are not known to be new.
        if (limit !== undefined || this.pythonLimit(relativePath, oldContent) !== undefined) continue;
        const before = oldContent === null ? new Set<string>() : this.signatures.possiblyExportedNames(absolutePath, oldContent);
        added = [...this.signatures.possiblyExportedNames(absolutePath, newContent)].filter((name) => !before.has(name));
      } catch {
        continue; // An unparsable file is no move target; its own analysis reports the parse error.
      }
      for (const name of added) {
        targets.set(name, [...targets.get(name) ?? [], { relativePath, absolutePath, content: newContent }]);
      }
    }
    return targets;
  }

  /**
   * The C# comparisons of every changed `.cs` file, made before the files are analyzed: they need the grammar (one init), a
   * review-wide deadline, and one text search for the consumers of all the removed types together.
   * Without the grammar no `.cs` file is compared: one limitation says so, never an empty success.
   */
  private async prepareCSharp(changedFiles: string[], moves: MoveIndex, headRef: string, limitations: string[]): Promise<void> {
    if (!changedFiles.some((file) => isCSharpFile(file))) return;
    const unavailable = await this.initCSharp();
    if (unavailable) {
      limitations.push(unavailable);
      return;
    }
    const csharp = [...moves.sources.values()].filter((source) => isCSharpFile(source.relativePath) && source.unreadable === undefined);
    const removed: RemovedType[] = [];
    const started = Date.now();
    await this.beforeDeadline(csharp.filter((source) => source.oldContent !== null), started, moves, (source) => {
      moves.csharpPrepared.set(source.relativePath, this.compareCSharpFile(source, moves.csharp, removed));
    });
    const declared = new Map<string, string[]>();
    const removedNames = new Set(removed.map((entry) => entry.display));
    const note = (file: string, names: readonly string[]) => {
      for (const name of names.filter((candidate) => removedNames.has(candidate))) declared.set(name, [...declared.get(name) ?? [], file]);
    };
    for (const [file, prepared] of moves.csharpPrepared) {
      note(file, prepared.declared ?? []);
      delete prepared.declared;
    }
    if (removed.length === 0) return;
    // An added file has no comparison: read its declarations here, within the same deadline.
    await this.beforeDeadline(csharp.filter((source) => source.oldContent === null && source.newContent !== null), started, moves, (source) => {
      try {
        note(source.relativePath, csharpDeclaredNames(this.signatures.csharpApi(source.absolutePath, "new", source.newContent!), true));
      } catch {
        // Its own review reports why it cannot be read.
      }
    });
    await this.findRemovedConsumers(removed, declared, moves, headRef, limitations);
  }

  /** Visits the files in order, one event-loop turn between two; the files left when the review-wide deadline passes are listed as not compared. */
  private async beforeDeadline(sources: ChangedSource[], started: number, moves: MoveIndex, visit: (source: ChangedSource) => void): Promise<void> {
    for (const [index, source] of sources.entries()) {
      if (Date.now() - started > CSHARP_REVIEW_COMPARE_DEADLINE_MS) {
        moves.csharp.notCompared.push(...sources.slice(index).map((late) => late.relativePath));
        return;
      }
      visit(source);
      // eslint-disable-next-line no-await-in-loop -- parsing is synchronous: give the event loop a turn between files, as the extension host runs this
      await new Promise<void>((resolve) => setTimeout(resolve, 0)); // NOSONAR: sequential on purpose
    }
  }

  /** Loads the C# grammar once per process; the reason it is unavailable otherwise (fixed text, no path). */
  private async initCSharp(): Promise<string | undefined> {
    if (!this.extensionPath) return `${CSHARP_INIT_LIMITATION}: the host gave the review no extension path, so the C# grammar cannot be loaded`;
    try {
      await initCSharpSignatures(this.extensionPath);
      return undefined;
    } catch {
      return `${CSHARP_INIT_LIMITATION}: ${INIT_FAILED}`;
    }
  }

  /** Loads the Python grammar when a `.py` file changed; false, with one limitation, when it cannot be loaded. */
  private async initPython(changedFiles: string[], limitations: string[]): Promise<boolean> {
    if (!changedFiles.some((file) => isPythonFile(file))) return true;
    if (!this.extensionPath) {
      limitations.push(`${PYTHON_INIT_LIMITATION}: the host gave the review no extension path, so the Python grammar cannot be loaded`);
      return false;
    }
    try {
      await initPythonSignatures(this.extensionPath);
      return true;
    } catch {
      limitations.push(`${PYTHON_INIT_LIMITATION}: ${PYTHON_INIT_FAILED}`);
      return false;
    }
  }

  private preparedCSharp(relativePath: string, moves: MoveIndex, limitations: string[]): ReviewComparison[] {
    const prepared = moves.csharpPrepared.get(relativePath);
    if (!prepared) return [];
    limitations.push(...prepared.limitations);
    return prepared.comparisons;
  }

  /** One `.cs` file's comparison, its three file-level notes moved to the review's aggregate, its symbols named as the symbol graph names them. */
  private compareCSharpFile(source: ChangedSource, state: CSharpReviewState, removed: RemovedType[]): CSharpPrepared {
    const { relativePath, absolutePath } = source;
    const oldContent = source.oldContent ?? "";
    const newContent = source.newContent ?? "";
    const limitations: string[] = [];
    try {
      const results = withoutFileNotes(this.breakingChanges(absolutePath, oldContent, newContent), relativePath, state);
      if (results.length === 0) return { comparisons: [], limitations };
      const apis = { old: this.signatures.csharpApi(absolutePath, "old", oldContent), now: this.signatures.csharpApi(absolutePath, "new", newContent) };
      const comparisons = nameCSharpSymbols(results, apis, relativePath, removed, limitations);
      return { comparisons, limitations, declared: csharpDeclaredNames(apis.now, true) };
    } catch (error) {
      limitations.push(`Signature evidence unavailable for ${relativePath}: ${limitationReason(error)}.`);
      return { comparisons: [], limitations };
    }
  }

  /**
   * The consumers of the removed types, which the head index cannot give (their binder edge vanished with the type): one text search
   * for all of them, each hit checked for the name as a word. They are "may reference", never proof. A removal also declared by
   * another changed file may be a move: it stays an error (D5) with a limitation saying so.
   */
  private async findRemovedConsumers(removed: RemovedType[], declared: ReadonlyMap<string, string[]>, moves: MoveIndex, headRef: string, limitations: string[]): Promise<void> {
    this.noteDeclaredElsewhere(removed, declared, moves);
    const { found, contents } = await this.searchRemovedTypes([...new Set(removed.map((entry) => entry.search.name))].sort(byCodeUnit), { headRef, moves }, limitations);
    const globalImports = removed.some((entry) => entry.namespace) ? await this.grepGlobalImports(headRef) : [];
    const failed = new Map<string, string[]>();
    const clean = new Map<string, string[]>();
    for (const entry of removed) {
      const result = found.get(entry.search.name) ?? { files: [], partial: NOT_SEARCHED };
      const reason = entry.search.changed ? ESCAPED_NAME : result.partial;
      // A file that cannot see the type's namespace names another type of the same simple name.
      const files = result.files.filter((file) => file !== entry.relativePath
        && (entry.namespace === undefined || seesNamespace(contents.get(file) ?? null, entry.namespace, globalImports)));
      if (files.length > 0) entry.comparison.staleImporters = files;
      if (reason) entry.comparison.partialImpact = true;
      const key = reason ? `${entry.relativePath}\0${reason}` : entry.relativePath;
      const group = reason ? failed : clean;
      group.set(key, [...group.get(key) ?? [], entry.display]);
    }
    for (const [key, types] of failed) {
      const [file, reason] = key.split("\0");
      moves.csharpPrepared.get(file)?.limitations.push(`${file}: consumers of removed ${quotedNames(types)} could not all be listed (${reason})`);
    }
    for (const [file, types] of clean) {
      const escapes = String.raw`\uXXXX`;
      moves.csharpPrepared.get(file)?.limitations.push(`${file}: consumers of removed ${quotedNames(types)} found by text search; global using aliases, ${escapes} escapes, UTF-16 files and .razor/.cshtml/.xaml files not followed`);
    }
  }

  /** Limitation for a removed type that another changed file declares under the same full name. */
  private noteDeclaredElsewhere(removed: RemovedType[], declared: ReadonlyMap<string, string[]>, moves: MoveIndex): void {
    for (const entry of removed) {
      const others = (declared.get(entry.display) ?? []).filter((file) => file !== entry.relativePath);
      if (others.length > 0) {
        moves.csharpPrepared.get(entry.relativePath)?.limitations.push(`${entry.relativePath}: '${shown(entry.display)}' also declared in ${others.slice(0, 3).join(", ")}; if it moved, nothing breaks, verify by hand`);
      }
    }
  }

  /** Files naming each removed type: `partial` carries the fixed reason the list may be incomplete. */
  private async searchRemovedTypes(names: string[], ref: ReviewRef, limitations: string[]): Promise<RemovedTypeHits> {
    const found = new Map<string, { files: string[]; partial?: string }>();
    const contents = new Map<string, string | null>();
    const searched = names.slice(0, MAX_CSHARP_REMOVED_TYPES);
    for (const name of names.slice(MAX_CSHARP_REMOVED_TYPES)) found.set(name, { files: [], partial: NOT_SEARCHED });
    if (names.length > searched.length) limitations.push(`more than ${MAX_CSHARP_REMOVED_TYPES} removed C# types: only the first ${MAX_CSHARP_REMOVED_TYPES} were searched for consumers`);
    if (searched.length === 0) return { found, contents };
    let hits: string[];
    try {
      hits = await this.grepCSharp([...new Set(searched.flatMap((name) => searchTerms(name)))], ref.headRef);
    } catch (error) {
      for (const name of searched) found.set(name, { files: [], partial: gitFailureReason(error) });
      return { found, contents };
    }
    const read = hits.slice(0, MAX_CSHARP_GREP_FILES);
    const tooMany = hits.length > read.length;
    if (tooMany) limitations.push(`consumers of removed C# types: ${read.length} of ${hits.length} files read`);
    const texts = await mapWithConcurrency(read, 8, (file) => this.readConsumerContent(file, ref));
    for (const [index, file] of read.entries()) contents.set(file, texts[index]);
    for (const name of searched) {
      const words = searchTerms(name).map(typeWord);
      // An unreadable consumer (or one over the text budget) is kept: unknown is not unaffected.
      const files = read.filter((_file, index) => texts[index] === null || words.some((word) => word.test(texts[index]!)));
      found.set(name, { files, ...(tooMany ? { partial: `more than ${MAX_CSHARP_GREP_FILES} files` } : {}) });
    }
    return { found, contents };
  }

  /** Project-wide namespace import lines of the head (`global using`, `<Using>`); null when the search failed, so nothing is filtered. */
  private async grepGlobalImports(headRef: string): Promise<string[] | null> {
    try {
      const { stdout } = await this.runGit(globalImportArgs(headRef), CSHARP_GREP_MAX_BUFFER);
      return stdout.split("\n");
    } catch (error) {
      return (error as { code?: unknown }).code === 1 ? [] : null;
    }
  }

  /** Workspace-relative `.cs` files of the head that contain one of `names` as a whole word; sorted, so a cut is the same on every run. */
  private async grepCSharp(names: string[], headRef: string): Promise<string[]> {
    try {
      const { stdout } = await this.runGit(grepArgs(names, headRef), CSHARP_GREP_MAX_BUFFER);
      const prefix = headRef === "HEAD" ? "" : `${headRef}:`;
      return stdout.split("\0").filter(Boolean).map((hit) => normalizePath(hit.startsWith(prefix) ? hit.slice(prefix.length) : hit)).sort(byCodeUnit);
    } catch (error) {
      // git grep exits 1 when nothing matches.
      if ((error as { code?: unknown }).code === 1) return [];
      throw error;
    }
  }

  private async analyzeChangedFile(
    relativePath: string,
    headRef: string,
    maxDepth: number,
    limitations: string[],
    availability: { cycle: boolean; unused: boolean },
    changedFiles: ReadonlySet<string>,
    moves: MoveIndex,
  ): Promise<ReviewSymbol[]> {
    const source = moves.sources.get(relativePath);
    if (!source) {
      // Only source code can carry a contract the gate fails to check. Reporting a
      // README or a workflow file as a gap made almost every review "partial".
      if (SUPPORTED_SOURCE_FILE_REGEX.test(relativePath)) {
        limitations.push(`Signature and symbol evidence unavailable for unsupported file type: ${relativePath}.`);
      }
      return [];
    }
    if (source.unreadable !== undefined) {
      limitations.push(`Could not compare ${relativePath}; ${source.unreadable}`);
      return [];
    }
    const { absolutePath, oldContent, newContent } = source;
    if (newContent === null) {
      if (oldContent === null) {
        limitations.push(`Could not compare ${relativePath}; file is unreadable at both refs.`);
        return [];
      }
      // `--no-renames` reports a moved file as its deletion plus the new path, so both land here.
      const scope: MoveScope = { relativePath, absolutePath, oldContent, headRef, changedFiles, moves, limitations, deleted: true };
      const removed = await this.analyzeSignatures(scope, "", limitations);
      const deletedEvidence = { ...DELETED_FILE_EVIDENCE, limitations };
      return mapWithConcurrency(removed, SYMBOL_CONCURRENCY, (comparison) => this.createReviewSymbol(comparison, absolutePath, relativePath, maxDepth, deletedEvidence, changedFiles, { headRef, moves }));
    }
    // A file the diff adds has no prior signature, so nothing downstream can have
    // depended on it and no breaking change is possible. Reporting it as an
    // unanalyzable gap marked every added file — a new test above all — as a
    // limitation, inflating the review instead of crediting the addition.
    if (oldContent === null) return [];
    const scope: MoveScope = { relativePath, absolutePath, oldContent, headRef, changedFiles, moves, limitations };
    const comparisons = await this.analyzeSignatures(scope, newContent, limitations);
    const contract = /\.vue$/i.test(relativePath) ? addVueContractChange(comparisons, absolutePath, oldContent, newContent) : undefined;
    if (contract?.partial) limitations.push(`${relativePath}: ${contract.partial.detail}`);
    // The evidence only scores changed symbols: a body or comment edit needs none of its index lookups (#605).
    if (comparisons.length === 0) return [];
    const fileEvidence = {
      ...await this.collectFileEvidence(absolutePath, relativePath, limitations, availability),
      inFileCycle: moves.cycleFiles.then((files) => files.has(relativePath)),
      functions: this.extractTopLevelFunctions(absolutePath, newContent),
      limitations,
    };
    const symbols = await mapWithConcurrency(comparisons, SYMBOL_CONCURRENCY, (comparison) => this.createReviewSymbol(comparison, absolutePath, relativePath, maxDepth, fileEvidence, changedFiles, { headRef, moves }));
    if (contract) symbols.find((symbol) => symbol.name === contract.symbolName)?.evidence.push(...contract.evidence);
    return symbols;
  }

  /** analyzeBreakingChanges, memoized in the caller's cache (least recently used out); a copy, so callers may change it. */
  private breakingChanges(filePath: string, oldContent: string, newContent: string): SignatureComparisonResult[] {
    if (!this.signatureCache) return this.signatures.analyzeBreakingChanges(filePath, oldContent, newContent);
    const digest = (content: string) => createHash("sha256").update(content).digest("hex");
    const key = `${normalizePath(filePath)}\0${digest(oldContent)}\0${digest(newContent)}`;
    const comparisons = this.signatureCache.get(key) ?? this.signatures.analyzeBreakingChanges(filePath, oldContent, newContent);
    this.signatureCache.delete(key);
    if (hitTimeLimit(comparisons)) return comparisons;
    this.signatureCache.set(key, comparisons);
    if (this.signatureCache.size > SIGNATURE_CACHE_SIZE) this.signatureCache.delete(this.signatureCache.keys().next().value!);
    return structuredClone(comparisons);
  }

  private async analyzeSignatures(scope: MoveScope, newContent: string, limitations: string[]): Promise<ReviewComparison[]> {
    // C# has no re-exports, no module to move and no import to follow: its comparisons were made, and their consumers found, before the files were analyzed.
    if (isCSharpFile(scope.absolutePath)) return this.preparedCSharp(scope.relativePath, scope.moves, limitations);
    const { absolutePath, relativePath, oldContent, headRef } = scope;
    const python = isPythonFile(absolutePath);
    if (python && !scope.moves.pythonReady) return [];
    try {
      const compared = this.breakingChanges(absolutePath, oldContent, newContent);
      // Before moves, re-exports and deleted modules: a note is no changed symbol.
      const comparisons = python ? takeNotes(compared, relativePath, limitations) : compared;
      // Every removed symbol walks its re-export chain: load each module once, not once per symbol.
      const loaded = new Map<string, Promise<ReexportedModule | null>>();
      const reexports = await this.signatures.resolveReexportedRemovals(
        absolutePath, oldContent, newContent, comparisons,
        (fromFile, specifier) => {
          const key = `${normalizePath(fromFile)}\0${specifier}`;
          let module = loaded.get(key);
          if (!module) {
            module = this.loadHeadModule(fromFile, specifier, headRef);
            loaded.set(key, module);
          }
          return module;
        },
      );
      limitations.push(...reexports.limitations.map((limitation) => `${relativePath}: ${limitation}`));
      // A removal still reported as such — not resolved through a re-export — may have moved to another changed file.
      const removals = new Set(comparisons.filter((comparison) => comparison.breakingChanges.length === 1));
      // Parsed only when a removal needs it: most edits remove nothing.
      const headExports = removals.size > 0 ? this.signatures.possiblyExportedNames(absolutePath, newContent) : new Set<string>();
      const results = python ? takeNotes(reexports.results, relativePath, limitations) : reexports.results;
      const resolved = await Promise.all(results.map((result) =>
        removals.has(result) && !headExports.has(exportedNameOf(result.symbolName)) ? this.resolveMove(result, scope) : Promise.resolve(result)));
      return scope.deleted ? await this.withDeletedImporters(resolved, scope) : resolved;
    } catch (error) {
      const detail = limitationReason(error);
      limitations.push(`Signature evidence unavailable for ${relativePath}: ${detail}.`);
      return [];
    }
  }

  /**
   * A removal whose name exactly one other changed file now exports is a move: compared
   * with its new declaration, and still breaking only for files importing the old path.
   * Fails closed: an ambiguous target or unchecked importers keep the removal.
   */
  private async resolveMove(removal: ReviewComparison, scope: MoveScope): Promise<ReviewComparison> {
    const exportedName = exportedNameOf(removal.symbolName);
    const matches = (scope.moves.targets().get(exportedName) ?? [])
      .filter((target) => target.relativePath !== scope.relativePath)
      .flatMap((target) => {
        const moved = this.signatures.compareMovedRemoval(scope.absolutePath, scope.oldContent, removal.symbolName, {
          filePath: target.absolutePath, content: target.content,
        });
        return moved ? [{ target, moved }] : [];
      });
    if (matches.length === 0) {
      this.noteUnreadTargets(exportedName, scope);
      return scope.deleted ? removal : this.withRemovalImporters(removal, scope);
    }
    if (matches.length > 1) {
      addLimitation(scope.limitations, `${scope.relativePath}: '${exportedName}' is newly exported by ${matches.map((match) => match.target.relativePath).join(", ")}; its removal is kept because the move target is ambiguous.`);
      return removal;
    }
    const importers = await this.staleImporters(scope, exportedName);
    if (importers === null) return removal;
    const [{ target, moved }] = matches;
    if (isPythonFile(target.absolutePath)) takeNotes([moved], target.relativePath, scope.limitations);
    return movedComparison(removal, moved.breakingChanges, target.relativePath, importers);
  }

  /** A changed Python file that was not read may declare the removed name: said, but no proof of a move, so the removal stays. */
  private noteUnreadTargets(name: string, scope: MoveScope): void {
    if (!isPythonFile(scope.relativePath)) return;
    for (const { relativePath, content, limit } of scope.moves.unread) {
      if (relativePath === scope.relativePath || !content.includes(name)) continue;
      addLimitation(scope.limitations, `${relativePath}: not read, because ${limit}; names reported as removed from ${scope.relativePath} may have moved there`);
    }
  }

  /**
   * A removal that moved nowhere breaks every file still importing the name, whether or not it calls it:
   * the dependent index links a file to a symbol through calls and references only, so an import-only
   * consumer was missing (#524). Without a reference index the consumers are unknown anyway, so nothing is added.
   */
  private async withRemovalImporters(removal: ReviewComparison, scope: MoveScope): Promise<ReviewComparison> {
    if (!this.dependents?.findReferencingFiles) return removal;
    const name = exportedNameOf(removal.symbolName);
    const importers = await findRemovedNameImporters(scope.relativePath, name, [...scope.changedFiles], this.importerSource(scope));
    if (typeof importers === "string") {
      addLimitation(scope.limitations, `${scope.relativePath}: files importing '${name}' could not all be listed (${importers}); its consumers may be incomplete.`);
      return removal;
    }
    return importers.length > 0 ? { ...removal, staleImporters: importers } : removal;
  }

  private importerSource(ref: ReviewRef): ImporterSource {
    return {
      referencingFiles: (file) => this.referencingFiles(this.toAbsolute(file)),
      read: (file) => this.cachedConsumerContent(file, ref),
      resolve: async (fromFile, specifier) => {
        const target = await this.resolver.resolve(this.toAbsolute(fromFile), specifier);
        return target ? this.toWorkspaceRelative(target) : null;
      },
    };
  }

  /**
   * A deleted module's removals that moved nowhere break every file still importing it. The
   * index no longer knows the module, so those importers come from the head ref's text.
   * A module declaring nothing (a barrel, a side-effect file) is reported once, when it has importers.
   */
  private async withDeletedImporters(results: ReviewComparison[], scope: MoveScope): Promise<ReviewComparison[]> {
    if (results.length === 0) {
      const importers = await this.staleImporters(scope, undefined);
      if (!importers?.length) return [];
      const change: BreakingChange = {
        type: "member-removed", symbolName: MODULE_SYMBOL, severity: "error",
        description: `Module ${scope.relativePath} was deleted, but ${importers.length} file(s) still import it: ${importers.join(", ")}`,
      };
      return [{ symbolName: MODULE_SYMBOL, breakingChanges: [change], staleImporters: importers }];
    }
    return Promise.all(results.map(async (result) => {
      if (result.movedTo !== undefined || result.staleImporters !== undefined) return result;
      const importers = await this.staleImporters(scope, exportedNameOf(result.symbolName));
      return importers?.length ? { ...result, staleImporters: importers } : result;
    }));
  }

  /** Every member of a moved class shares its importers: look them up once per exported name. */
  private staleImporters(scope: MoveScope, exportedName: string | undefined): Promise<string[] | null> {
    const key = `${scope.relativePath}\0${exportedName ?? "*"}`;
    let importers = scope.moves.stale.get(key);
    if (!importers) {
      importers = this.findStaleImporters(scope, exportedName);
      scope.moves.stale.set(key, importers);
    }
    return importers;
  }

  /**
   * Changed files and indexed referrers of the old module that may still reach `exportedName`
   * through it at the head ref. Null, with a limitation, when the referrers cannot be listed.
   */
  private async findStaleImporters(scope: MoveScope, exportedName: string | undefined): Promise<string[] | null> {
    const referrers = scope.deleted ? await this.grepImporters(scope) : await this.referencingFiles(scope.absolutePath);
    if (typeof referrers === "string") {
      scope.limitations.push(scope.deleted
        ? `${scope.relativePath}: module deleted, but files still importing it could not be listed (${referrers}).`
        : `${scope.relativePath}: '${exportedName}' looks moved, but its removal is kept because files importing the old module could not be listed (${referrers}).`);
      return null;
    }
    const candidates = new Set([...scope.changedFiles, ...referrers]);
    candidates.delete(scope.relativePath);
    const sorted = [...candidates].sort(byCodeUnit);
    // Candidates can be every importer in the index: read a bounded number at a time.
    const imports = await mapWithConcurrency(sorted, 8, (file) => this.mayImportFromModule(file, exportedName, scope));
    return sorted.filter((_file, index) => imports[index]);
  }

  /** Workspace-relative files referencing `absolutePath`, or why they could not be listed. */
  private async referencingFiles(absolutePath: string): Promise<string[] | string> {
    if (!this.dependents?.findReferencingFiles) return "no reference index is configured";
    try {
      const references = await this.dependents.findReferencingFiles(absolutePath);
      return references.map((reference) => this.toWorkspaceRelative(normalizePath(reference.path)));
    } catch {
      return "reference index failed";
    }
  }

  /** Memoized per deleted module: every exported name shares the one search. */
  private grepImporters(scope: MoveScope): Promise<string[] | string> {
    let hits = scope.moves.grep.get(scope.relativePath);
    if (!hits) {
      hits = this.searchImporters(scope);
      scope.moves.grep.set(scope.relativePath, hits);
    }
    return hits;
  }

  /**
   * Files whose text mentions the deleted module's name, or why they could not be searched.
   * At "HEAD" the head content is the working tree (see readHeadContent), so that is searched.
   */
  private async searchImporters(scope: MoveScope): Promise<string[] | string> {
    const atHead = scope.headRef === "HEAD";
    const args = ["grep", "-l", "-z", "-F", "--no-full-name", ...(atHead ? ["--untracked"] : []), "-e", moduleNameOf(scope.absolutePath), ...(atHead ? [] : [scope.headRef]), "--"];
    try {
      const { stdout } = await this.runGit(args, CSHARP_GREP_MAX_BUFFER);
      const prefix = atHead ? "" : `${scope.headRef}:`;
      return stdout.split("\0").filter(Boolean).map((hit) => normalizePath(hit.startsWith(prefix) ? hit.slice(prefix.length) : hit));
    } catch (error) {
      // git grep exits 1 when nothing matches.
      if ((error as { code?: unknown }).code === 1) return [];
      return gitFailureReason(error);
    }
  }

  /** Head content of a candidate importer, read once per review; null when unreadable or not a language the review parses. */
  private cachedConsumerContent(file: string, { headRef, moves }: ReviewRef): Promise<string | null> {
    if (!hasSignatureAnalysis(file)) return Promise.resolve(null);
    return this.readConsumerContent(file, { headRef, moves });
  }

  /** Whether `file` imports `exportedName` (any name when omitted) from the old module, or references that module in a form not followed. */
  private async mayImportFromModule(file: string, exportedName: string | undefined, scope: MoveScope): Promise<boolean> {
    // A C# file imports no module of another language.
    if (isCSharpFile(file)) return false;
    const content = await this.cachedConsumerContent(file, scope);
    // A consumer left unread for the review's text budget may import it: kept, never dropped.
    if (content === null) return scope.moves.csharp.isOverBudget(file);
    const absolute = this.toAbsolute(file);
    const specifiers = this.signatures.specifiersThatMayImport(absolute, content, exportedName);
    const resolved = await Promise.all(specifiers.map((specifier) => this.resolver.resolve(absolute, specifier).catch(() => null)));
    return specifiers.some((specifier, index) => {
      const target = resolved[index];
      return target ? normalizePath(target) === scope.absolutePath : scope.deleted === true && namesDeletedModule(absolute, specifier, scope.absolutePath, this.normalizedRoot);
    });
  }

  private async createReviewSymbol(
    comparison: ReviewComparison,
    absolutePath: string,
    relativePath: string,
    maxDepth: number,
    fileEvidence: FileEvidence,
    changedFiles: ReadonlySet<string>,
    ref: ReviewRef,
  ): Promise<ReviewSymbol> {
    const errorBreakingChanges = comparison.breakingChanges.filter(
      (change) => change.severity === "error",
    );
    const staleImporters = comparison.staleImporters ?? [];
    const impact = await this.getContractImpact(comparison, errorBreakingChanges, absolutePath, maxDepth, fileEvidence, { ref, changedFiles });
    // The symbol graph names a C# symbol without its namespace.
    const graphName = comparison.graphName ?? comparison.symbolName;
    const cycles = await fileEvidence.inFileCycle || fileEvidence.cycleSymbols.has(this.toSymbolId(absolutePath, graphName));
    const unusedExport = fileEvidence.unusedSymbols.has(graphName);
    // A dependents provider that actually ran and found zero live consumers (not just
    // "no provider configured", which also reports count: 0 but means unknown impact)
    // means this breaking change already has no real callers to break.
    const hasConfirmedZeroImpact = Boolean(this.dependents) && errorBreakingChanges.length > 0 && impact.count === 0 && !impact.partial;
    // A test that directly depends on the changed symbol fails loudly on a real
    // incompatibility (compile error or assertion failure) — that's live regression
    // coverage, distinct from "no provider configured" (unknown) or "confirmed zero" (untested by definition).
    const hasTestCoverage = impact.testDependents.length > 0;
    const allTestCandidates = [...new Set([...fileEvidence.testCandidates, ...impact.testDependents])];
    const consumers = markStale(await this.getConsumerStanding(impact, changedFiles), staleImporters);
    const consumersMustAct = this.requiresConsumerUpdate(errorBreakingChanges);
    // One change per widened member (SignatureAnalyzer): scan every one. A change naming no member widens the whole type (#546).
    const added = comparison.breakingChanges.filter((change) => change.type === "member-added").map((change) => memberOf(change, comparison.symbolName));
    const widened = [...new Set(added)];
    const members = widened.filter((member): member is string => member !== undefined);
    const readsMembersOnly = widened.length > 0 && members.length === widened.length;
    const typeName = comparison.graphType?.split(".").at(-1) ?? comparison.symbolName;
    const exhaustiveConsumers = widened.length > 0 ? await this.findExhaustiveConsumers(impact, typeName, ref, widened) : undefined;
    const scoreFactors = this.getScoreFactors({
      breakingChangeCount: errorBreakingChanges.length, impact, consumers, consumersMustAct, cycles, unusedExport,
      testCandidateCount: allTestCandidates.length, hasConfirmedZeroImpact, hasTestCoverage,
      moved: comparison.movedTo !== undefined,
      untouchedExhaustiveConsumers: exhaustiveConsumers?.filter((file) => !changedFiles.has(file)).length ?? 0,
      exhaustiveConsumersReadMember: readsMembersOnly,
    });
    const score = Math.min(100, Object.values(scoreFactors).reduce((total, value) => total + value, 0));
    return {
      name: comparison.symbolName, filePath: relativePath, score, risk: riskForScore(score),
      breakingChanges: comparison.breakingChanges, impactedSymbolCount: impact.count, consumers,
      ...(exhaustiveConsumers ? { exhaustiveConsumers } : {}),
      cycleEvidence: cycles ? [comparison.symbolName] : [], unusedExportEvidence: unusedExport,
      testCandidates: allTestCandidates, scoreFactors,
      evidence: this.getEvidence({
        breakingChanges: comparison.breakingChanges, impact, consumers, consumersMustAct, cycles, unusedExport,
        testCandidates: allTestCandidates, hasTestCoverage, exhaustiveConsumers: exhaustiveConsumers ?? [], widened: readsMembersOnly ? members : [],
        lookup: { symbolName: comparison.symbolName, relativePath, dependents: Boolean(this.dependents) },
      }),
    };
  }

  /**
   * Dependents of a changed contract, breaking or not (#546): a compatible change still has consumers
   * to re-check and tests to run. Narrowed to the calls its error-level changes break; a moved symbol's
   * dependents are walked at its new file.
   */
  private async getContractImpact(
    comparison: ReviewComparison,
    errorBreakingChanges: BreakingChange[],
    absolutePath: string,
    maxDepth: number,
    fileEvidence: FileEvidence,
    { ref, changedFiles }: { ref: ReviewRef; changedFiles: ReadonlySet<string> },
  ): Promise<SymbolImpact> {
    if (isCSharpFile(absolutePath)) return this.getCSharpImpact(comparison, absolutePath, maxDepth, fileEvidence, ref);
    // Member-level changes (a single interface/class member removed or retyped) only
    // implicate direct consumers of that member. Hop 2+ chases callers of the *type's*
    // consumers (e.g. everyone who calls a class that merely returns the type) — noise
    // unrelated to the specific member being changed.
    const memberLevel = errorBreakingChanges.length > 0 && errorBreakingChanges.every((change) => isMemberLevelChange(change.type));
    const effectiveMaxDepth = memberLevel ? 1 : maxDepth;
    const declaringPath = comparison.movedTo ? this.toAbsolute(comparison.movedTo) : absolutePath;
    const stale = comparison.staleImporters ?? [];
    // A file still importing a moved symbol from its old path is a verified consumer, indexed or not.
    const withStale = (impact: SymbolImpact) => (stale.length > 0 ? mergeImpacts(impact, { ...EMPTY_IMPACT, count: stale.length, consumerFiles: stale }) : impact);
    if (isPythonFile(absolutePath) && changesPythonMember(comparison, errorBreakingChanges)) {
      return withStale(await this.getPythonMemberImpact(comparison, errorBreakingChanges, { declaringPath, maxDepth, fileEvidence, changedFiles }, ref));
    }
    const contractImpact = this.isVuePropsSymbol(comparison.symbolName)
      ? await this.getVuePropsImpact(absolutePath)
      : await this.getTypeImpactOrPartial(declaringPath, comparison.symbolName, effectiveMaxDepth, fileEvidence, ref);
    const callers = directCallersOnly(contractImpact, errorBreakingChanges);
    if (isPythonFile(absolutePath)) {
      const file = this.toWorkspaceRelative(absolutePath);
      // Before narrowing: afterwards, zero also means every call stays valid. A test has no user by nature (#1002).
      const unfound = errorBreakingChanges.length > 0 && callers.count === 0 && !callers.partial && stale.length === 0;
      if (unfound && this.dependents && !this.isTestFilePath(file)) addLimitation(fileEvidence.limitations, `${file}: ${PYTHON_UNFOUND_USER_LIMITATION}`);
      return withStale(await this.keepPythonCallsThatBreak(callers, comparison.symbolName, errorBreakingChanges, fileEvidence, ref));
    }
    const calls = await this.keepCallsThatBreak(callers, comparison.symbolName, errorBreakingChanges, ref);
    // A parent passes Vue props as template attributes (kebab-case, no type name): not matched by text.
    const impact = this.isVuePropsSymbol(comparison.symbolName)
      ? calls
      : await this.keepMemberUsersThatBreak(calls, { typeName: comparison.symbolName, declaringPath, changedFiles }, errorBreakingChanges, ref);
    return withStale(impact);
  }

  /**
   * Consumers of the changed members of a Python class: the users of the class and the files importing it that may use one of
   * them. The index does not link a call to a method, and an instance can come from a factory, an alias or `getattr`: zero is
   * certain only when no file imports the module. Otherwise the impact stays partial, even with no consumer left.
   */
  private async getPythonMemberImpact(
    comparison: ReviewComparison,
    errors: BreakingChange[],
    scope: { declaringPath: string; maxDepth: number; fileEvidence: FileEvidence; changedFiles: ReadonlySet<string> },
    ref: ReviewRef,
  ): Promise<SymbolImpact> {
    const container = exportedNameOf(comparison.symbolName);
    const key = `${normalizePath(scope.declaringPath)}\0${container}`;
    let users = ref.moves.pythonClasses.get(key);
    if (!users) {
      users = this.pythonClassUsers(container, scope, ref);
      ref.moves.pythonClasses.set(key, users);
    }
    const impact = await users;
    if (!impact.partial) return impact;
    const changes = errors.length > 0 ? errors : comparison.breakingChanges;
    // A change to the class itself concerns every user of it.
    const wholeClass = changes.some((change) => !change.symbolName.includes("."));
    const callees = changes.map((change) => pythonCallee(change.symbolName, change.breaksCallsWithArgs));
    const kept = wholeClass ? impact : await this.keepConsumerFiles(impact, ref, (content, file) => {
      const uses = this.pythonUses(file, content, ref, scope.fileEvidence.limitations);
      return callees.some((callee) => mayUseMember(uses, callee));
    }, { keepReferences: false });
    const none = kept.consumerFiles.length === 0 && kept.testDependents.length === 0;
    if (errors.length === 0) return none ? EMPTY_IMPACT : kept;
    addLimitation(scope.fileEvidence.limitations, `${this.toWorkspaceRelative(scope.declaringPath)}: ${PYTHON_CALLERS_LIMITATION}`);
    return none ? { ...EMPTY_IMPACT, partial: true, textMatched: true } : kept;
  }

  /** The walked dependents of a Python class plus the files importing it, through `__init__.py` too; not partial only when no file imports its module. */
  private async pythonClassUsers(
    container: string,
    { declaringPath, maxDepth, fileEvidence, changedFiles }: { declaringPath: string; maxDepth: number; fileEvidence: FileEvidence; changedFiles: ReadonlySet<string> },
    ref: ReviewRef,
  ): Promise<SymbolImpact> {
    if (!this.dependents) return EMPTY_IMPACT;
    const module = this.toWorkspaceRelative(declaringPath);
    const walk = await this.getTypeImpactOrPartial(declaringPath, container, maxDepth, fileEvidence, ref);
    const referrers = await this.referencingFiles(declaringPath);
    const importers = await findRemovedNameImporters(module, container, [...changedFiles], this.importerSource(ref));
    if (typeof importers === "string") {
      addLimitation(fileEvidence.limitations, `${module}: files importing '${shown(container)}' could not all be listed (${importers}); its consumers may be incomplete.`);
    }
    const known = new Set([...walk.consumerFiles, ...walk.testDependents]);
    const added = typeof importers === "string" ? [] : importers.filter((file) => !known.has(file));
    const unimported = typeof referrers !== "string" && referrers.every((file) => file === module);
    if (unimported && typeof importers !== "string" && added.length === 0 && walk.count === 0 && !walk.partial) return EMPTY_IMPACT;
    const isTest = (file: string) => this.isTestFilePath(file);
    const imported = { ...EMPTY_IMPACT, count: added.length, consumerFiles: added.filter((file) => !isTest(file)), testDependents: added.filter(isTest) };
    return { ...mergeImpacts(walk, imported), partial: true, textMatched: true };
  }

  /**
   * `keepCallsThatBreak` for a Python function: a keyword or `*args` may pass the removed parameter, and a consumer whose calls
   * cannot be read (an alias, the function passed as a value) is kept, as a partial impact.
   */
  private async keepPythonCallsThatBreak(impact: SymbolImpact, symbolName: string, changes: BreakingChange[], fileEvidence: FileEvidence, ref: ReviewRef): Promise<SymbolImpact> {
    const minArgs = argumentsThatBreak(changes);
    if (minArgs === undefined || impact.count === 0) return impact;
    let unclear = false;
    let unread = false;
    const kept = await this.keepConsumerFiles(impact, ref, (content, file) => {
      const uses = this.pythonUses(file, content, ref, fileEvidence.limitations);
      const calls = functionCalls(uses, symbolName, minArgs);
      if (uses.unread !== undefined) unread = true;
      else if (calls === "unclear") unclear = true;
      return calls !== "safe";
    });
    if (unread && !unclear) return { ...kept, partial: true, textMatched: true };
    if (unclear) {
      addLimitation(fileEvidence.limitations, `callers of '${shown(symbolName)}' that use it under another name or as a value are listed without reading their calls`);
      return { ...kept, partial: true, textMatched: true };
    }
    return kept.consumerFiles.length === 0 && kept.testDependents.length === 0 ? { ...EMPTY_IMPACT, partial: impact.partial } : kept;
  }

  /** The uses of one consumer, read once; a file that could not be read in full is named in `limitations`. */
  private pythonUses(file: string, content: string, ref: ReviewRef, limitations: string[]): PythonUses {
    let uses = ref.moves.pythonUses.get(file);
    if (!uses) {
      uses = readPythonUses(content);
      ref.moves.pythonUses.set(file, uses);
    }
    if (uses.unread !== undefined) {
      addLimitation(limitations, `${this.toWorkspaceRelative(file)}: its calls could not all be read, because ${uses.unread}; it is listed as a consumer`);
    }
    return uses;
  }

  /**
   * Consumers of a changed C# symbol. A type or member still declared at the head is walked in the head index by its graph name; a
   * member's consumers are those of its type, not narrowed by text (many C# members bind without their name). A removed type is
   * gone from the index: its consumers came from a text search. Never an empty success: a lookup that fails, or a symbol the graph
   * cannot name, gives a partial impact and a limitation.
   */
  private async getCSharpImpact(comparison: ReviewComparison, absolutePath: string, maxDepth: number, fileEvidence: FileEvidence, ref: ReviewRef): Promise<SymbolImpact> {
    const stale = comparison.staleImporters ?? [];
    let impact: SymbolImpact = EMPTY_IMPACT;
    if (!comparison.textSearch) {
      impact = comparison.graphName === undefined ? { ...EMPTY_IMPACT, partial: true } : await this.walkCSharp(comparison, absolutePath, maxDepth, fileEvidence, ref);
    }
    if (comparison.partialImpact) impact = { ...impact, partial: true };
    return stale.length > 0 ? mergeImpacts(impact, { ...EMPTY_IMPACT, count: stale.length, consumerFiles: stale }) : impact;
  }

  /** The head index's consumers of a C# symbol; a hub or a failing lookup is a partial impact with its fixed reason, never an aborted review. */
  private async walkCSharp(comparison: ReviewComparison, absolutePath: string, maxDepth: number, fileEvidence: FileEvidence, ref: ReviewRef): Promise<SymbolImpact> {
    try {
      return await this.getImpact(absolutePath, comparison.graphName!, maxDepth, ref, comparison.graphType === undefined ? undefined : { type: comparison.graphType, member: comparison.graphName !== comparison.graphType || comparison.symbolName.endsWith("..ctor"), unseen: comparison.graphUnseen === true });
    } catch (error) {
      if (isAbort(error)) throw error;
      const reason = error instanceof SpiderError ? error.code : "dependents lookup failed";
      addLimitation(fileEvidence.limitations, `${this.toWorkspaceRelative(absolutePath)}: consumers of '${shown(comparison.graphType ?? comparison.graphName!)}' not listed (${reason}); use find_referencing_files`);
      return { ...EMPTY_IMPACT, partial: true };
    }
  }

  /**
   * Whether consumers have to be edited for this change, or merely re-checked.
   *
   * A call site breaks when what it *passes in* no longer fits — changed
   * parameters, or a changed member of a type it constructs. A changed return
   * type leaves every call valid: the consumer only receives a different shape,
   * which breaks it only if it reads a part that went away.
   *
   * Deciding that last case needs the direction of the change (members added vs
   * removed), which a textual signature comparison cannot see — so a return-type
   * change is reported and weighted, but its consumers are not counted against
   * the author as unhandled work — nor reported as safe: the evidence says their
   * compatibility is unchecked.
   */
  private requiresConsumerUpdate(errorBreakingChanges: BreakingChange[]): boolean {
    return errorBreakingChanges.some((change) => change.type !== "return-type-changed");
  }

  /**
   * Consumers and tests that may handle every member of `symbolName`, so a member added breaks
   * them: `Record<T, …>` (also under `satisfies`), a mapped type `[K in T]`, or a `switch` in a
   * file naming T. For a widened member (`T.m`), every file reading m outside the forms proven safe
   * (`readsMemberAt`), or keying a Record or mapped type by `T["m"]`: unverified, not must-act (#958).
   * Textual, on code with comments and strings masked: a hint to re-check, not a proof.
   * A file that cannot be read is not flagged: the consumer list already asks to re-check it.
   */
  private findExhaustiveConsumers(impact: SymbolImpact, symbolName: string, ref: ReviewRef, widened: Array<string | undefined>): Promise<string[]> {
    const files = [...new Set([...impact.consumerFiles, ...impact.testDependents])].sort(byCodeUnit);
    // One scan per type, widened members and consumer set; keyed by a digest, never the lists (6,000 members x 1,000 consumers held 3.7 GB).
    const key = `${symbolName}\0${createHash("sha256").update(JSON.stringify([widened, files])).digest("hex")}`;
    let found = ref.moves.exhaustive.get(key);
    if (!found) {
      found = this.scanExhaustiveConsumers(files, symbolName, ref, widened);
      ref.moves.exhaustive.set(key, found);
    }
    return found;
  }

  /** One pass per consumer for every widened member: the members a file reads are listed once per review, then looked up (members x bytes took 148 s). */
  private async scanExhaustiveConsumers(files: string[], symbolName: string, ref: ReviewRef, widened: Array<string | undefined>): Promise<string[]> {
    // `t.Lang` too: a namespace import names the type through its namespace.
    const type = String.raw`(?:[\w$]+\s*\.\s*)?${escapeRegExp(symbolName)}`;
    const total = (name: string) => new RegExp(String.raw`\bRecord\s*<\s*${name}|\bin\s+${name}(?:\s*\]|\s+as\b)`);
    // A bare `Record<T, …>` keys the type itself. A member's values are its indexed access (`T["kind"]`, strings masked to blanks; bounded: no `]` must not rescan the file).
    const typeTotal = total(String.raw`${type}\b`);
    const memberTotal = total(String.raw`${type}\s*\[\s*["'\x60][^\]\n]{0,256}\]`);
    const named = new RegExp(String.raw`(?:^|[^\w$])${escapeRegExp(symbolName)}(?:$|[^\w$])`);
    const wholeType = widened.includes(undefined);
    const members = widened.filter((member): member is string => member !== undefined);
    const flags = await mapWithConcurrency(files, 8, async (file) => {
      const code = await this.consumerCode(file, ref);
      if (code === null) return false;
      if (wholeType && (typeTotal.test(code) || (/\bswitch\s*[({]/.test(code) && named.test(code)))) return true;
      if (members.length === 0) return false;
      if (memberTotal.test(code)) return true;
      // Only a file naming T: a consumer that receives T by inference reads `.m` of anything, and is not counted (stated in the evidence).
      if (!named.test(code)) return false;
      const read = await this.membersRead(file, code, ref);
      // A member that is no identifier (a quoted key) is not tokenized: a file naming T counts as its reader.
      return members.some((member) => !IDENTIFIER.test(member) || read.has(member));
    });
    return files.filter((_file, index) => flags[index]);
  }

  /** The names a consumer reads as a member (`readsMemberAt`) or by key (`d["name"]`), one linear pass per file for the whole review. */
  private membersRead(file: string, code: string, ref: ReviewRef): Promise<ReadonlySet<string>> {
    let read = ref.moves.reads.get(file);
    if (!read) {
      read = this.readConsumerContent(file, ref).then((content) => namesRead(code, content ?? ""));
      ref.moves.reads.set(file, read);
    }
    return read;
  }

  /** A consumer's code with comments and strings masked, once per review; a `.cs` file as it is (the scanner is JavaScript's: `@"C:\temp\"` would hide the code after it). */
  private consumerCode(file: string, ref: ReviewRef): Promise<string | null> {
    let code = ref.moves.code.get(file);
    if (!code) {
      code = this.readConsumerContent(file, ref).then((content) => (content === null || isCSharpFile(file) ? content : maskNonCode(content)));
      ref.moves.code.set(file, code);
    }
    return code;
  }

  /**
   * Split the consumers of a changed contract into the ones this diff already
   * updates, the ones a test exercises, and the ones nobody checked. How much the
   * last two groups weigh depends on whether the change breaks call sites; see
   * `getScoreFactors`.
   */
  private async getConsumerStanding(
    impact: SymbolImpact,
    changedFiles: ReadonlySet<string>,
  ): Promise<ConsumerStanding> {
    const covered = new Set(impact.coveredFiles);
    const standing: ConsumerStanding = { updated: [], covered: [], unverified: [] };
    const files = [...impact.consumerFiles].sort(byCodeUnit);
    // Only consumers neither changed nor already covered ask the reverse index; the lookups are independent.
    const tested = await mapWithConcurrency(files, 8, async (file) =>
      !changedFiles.has(file) && (covered.has(file) || await this.hasTestDependent(file)));
    for (const [index, file] of files.entries()) {
      if (changedFiles.has(file)) standing.updated.push(file);
      else if (tested[index]) standing.covered.push(file);
      else standing.unverified.push(file);
    }
    return standing;
  }

  /**
   * Whether a test file references `file`, directly or through intermediates.
   *
   * The symbol traversal records coverage only for consumers it reached before
   * its depth limit, so a consumer with a test of its own — sitting one hop past
   * that limit — was reported as unverified while the same report stated that a
   * test depends on the changed symbol. This asks the reverse index instead, so
   * the answer no longer depends on where the walk stopped.
   */
  private async hasTestDependent(file: string): Promise<boolean> {
    if (!this.dependents?.findReferencingFiles) return false;
    const findReferencingFiles = this.dependents.findReferencingFiles.bind(this.dependents);

    const visited = new Set([file]);
    const queue = [file];
    while (queue.length > 0 && visited.size <= MAX_COVERAGE_LOOKUP_FILES) {
      let referencing: Array<{ path: string }>;
      try {
        // eslint-disable-next-line no-await-in-loop -- depth-first walk under a visited-file budget: the order decides which files fit it
        referencing = await findReferencingFiles(this.toAbsolute(queue.pop()!));
      } catch {
        continue; // An unreadable entry must not decide the whole question.
      }
      for (const reference of referencing) {
        const referencePath = this.toWorkspaceRelative(normalizePath(reference.path));
        if (this.isTestFilePath(referencePath)) return true;
        if (visited.has(referencePath)) continue;
        visited.add(referencePath);
        queue.push(referencePath);
      }
    }
    return false;
  }

  /**
   * Consumer content at the reviewed ref, or null when it is unreadable, outside the workspace, or over the review's text budget.
   * Read once per review whoever asks (every changed member of a type asks for the same consumers); the text kept is bounded, so a
   * consumer read after the budget is spent is not kept and not read again: callers keep a null consumer as unverified.
   */
  private readConsumerContent(relativePath: string, ref: ReviewRef): Promise<string | null> {
    let pending = ref.moves.contents.get(relativePath);
    if (!pending) {
      pending = this.loadConsumerContent(relativePath, ref);
      ref.moves.contents.set(relativePath, pending);
    }
    return pending;
  }

  private async loadConsumerContent(relativePath: string, { headRef, moves }: ReviewRef): Promise<string | null> {
    let content: string | null;
    try {
      content = await this.readHeadContent(headRef, this.resolveWorkspacePath(relativePath), relativePath);
    } catch {
      if (isCSharpFile(relativePath)) moves.csharp.addUnreadable(relativePath);
      return null;
    }
    if (content === null) return null;
    if (moves.csharp.retained + content.length > MAX_REVIEW_RETAINED_CHARS) {
      moves.csharp.addOverBudget(relativePath);
      return null;
    }
    moves.csharp.retained += content.length;
    return content;
  }

  private toAbsolute(relativePath: string): string {
    return normalizePath(path.resolve(this.workspaceRoot, relativePath));
  }

  private getScoreFactors(input: {
    breakingChangeCount: number;
    impact: SymbolImpact;
    consumers: ConsumerStanding;
    consumersMustAct: boolean;
    cycles: boolean;
    unusedExport: boolean;
    testCandidateCount: number;
    hasConfirmedZeroImpact: boolean;
    hasTestCoverage: boolean;
    /** The symbol moved to another changed file: residual work even when nothing else changed. */
    moved: boolean;
    /** Consumers this diff does not touch that may handle every member of a union or enum that gained members. */
    untouchedExhaustiveConsumers: number;
    /** The consumers above read a widened member (a compatible change), not every value of a union or enum. */
    exhaustiveConsumersReadMember?: boolean;
  }): ReviewScoreFactors {
    // Residual weight: the change is real and worth a look, but nothing downstream
    // has to be edited for it, so it must not drown the findings that do need work.
    // Kept non-zero on purpose — at zero the symbol would vanish from the report.
    const RESIDUAL_WEIGHT = 5;
    // A reader of a widened member may stop compiling, unverified (human decision, #958): 1, not the 5 of a likely break.
    const MEMBER_READER_WEIGHT = 1;
    // When call sites must change, a consumer this diff does not touch is broken
    // whether or not a test reaches it — the test only makes the breakage fail
    // later, in CI. So only a diff that updates every consumer is residual work.
    const untouchedConsumers = input.consumers.covered.length + input.consumers.unverified.length;
    const consumersAccountedFor = input.consumers.updated.length > 0 && untouchedConsumers === 0;
    // Cycles, an unused export or a missing test make a broken contract riskier;
    // on their own they are the state of the code, not a risk this diff creates.
    // A compatible change to a symbol in an existing cycle used to score "medium".
    if (input.breakingChangeCount === 0) {
      // A pure move, or a compatible change with consumers to re-check, keeps the residual weight so
      // it stays visible. Only a consumer that may handle every member of a widened union or enum is
      // likely broken, so only those weigh as consumers (#546).
      const recheck = input.moved || untouchedConsumers > 0 || input.untouchedExhaustiveConsumers > 0;
      return {
        breakingChanges: Number(recheck) * RESIDUAL_WEIGHT, unverifiedConsumers: input.untouchedExhaustiveConsumers * (input.exhaustiveConsumersReadMember ? MEMBER_READER_WEIGHT : 5),
        cycles: 0, unusedExport: 0, missingTestCandidate: 0, partialImpact: 0,
      };
    }
    let breakingChangeWeight = 50;
    if (input.hasConfirmedZeroImpact || !input.consumersMustAct || consumersAccountedFor) {
      breakingChangeWeight = RESIDUAL_WEIGHT;
    } else if (input.hasTestCoverage) {
      breakingChangeWeight = 25;
    }
    return {
      // Once per symbol, not per change: removing four members from one interface is
      // one contract change for its consumers, and who must act on it is already
      // scored by the consumer factors below.
      breakingChanges: breakingChangeWeight,
      // Scored on what the diff leaves broken, not on how widely the contract is
      // used: a heavily used contract whose consumers are all updated is exactly
      // the well-handled change this gate should wave through.
      unverifiedConsumers: input.consumersMustAct ? untouchedConsumers * 5 : 0, cycles: input.cycles ? 20 : 0,
      unusedExport: input.unusedExport ? 10 : 0, missingTestCandidate: input.testCandidateCount === 0 ? 10 : 0,
      // An incomplete impact walk means "there may be consumers I did not see" —
      // a risk only when consumers actually have to be updated. Charging it
      // otherwise bills the author for the analyzer's own precision limits.
      partialImpact: input.impact.partial && input.consumersMustAct ? 10 : 0,
    };
  }

  private getEvidence(input: {
    breakingChanges: BreakingChange[];
    impact: SymbolImpact;
    consumers: ConsumerStanding;
    consumersMustAct: boolean;
    cycles: boolean;
    unusedExport: boolean;
    testCandidates: string[];
    hasTestCoverage: boolean;
    exhaustiveConsumers: string[];
    /** The members whose literals widened, when every widening names one: their exhaustive consumers are the files reading them. */
    widened?: string[];
    /** What the test lookup searched, named when it found nothing. */
    lookup: { symbolName: string; relativePath: string; dependents: boolean };
  }): ReviewEvidence[] {
    const evidence: ReviewEvidence[] = input.breakingChanges.map((change) => ({ kind: evidenceKindOf(change), detail: change.description }));
    if (input.impact.count > 0) evidence.push({ kind: "impact", detail: `${input.impact.count} known dependent symbol(s).` });
    evidence.push(
      ...referenceEvidence(input.impact.references ?? []),
      ...consumerEvidence(input.consumers, input.consumersMustAct, input.breakingChanges, input.exhaustiveConsumers, Boolean(input.impact.references?.length), input.widened),
    );
    if (input.cycles) evidence.push({ kind: "cycle", detail: "Changed symbol participates in a detected symbol dependency cycle, or its file in an import cycle this diff adds." });
    if (input.unusedExport) evidence.push({ kind: "unused-export", detail: "Changed exported symbol is currently reported as unused." });
    if (input.testCandidates.length > 0) {
      evidence.push({ kind: "test-candidate", detail: `Conventional test candidate(s): ${input.testCandidates.join(", ")}.` });
    } else {
      evidence.push({ kind: "test-candidate", detail: missingTestDetail(input.lookup) });
    }
    if (input.hasTestCoverage) evidence.push({ kind: "test-candidate", detail: "Symbol is directly depended on by an existing test — a real incompatibility would fail that test." });
    if (input.impact.fileScoped) {
      evidence.push({
        kind: "partial",
        detail: "Vue prop consumers are tracked at the component file boundary; template-level prop usage still requires review.",
      });
    } else if (input.impact.textMatched) {
      evidence.push({ kind: "partial", detail: PYTHON_CALLERS_EVIDENCE });
    } else if (input.impact.containerScoped) {
      evidence.push({
        kind: "partial",
        detail: input.impact.count === 0
          ? "No indexed file uses the containing type, but a constructor or static member (extension method, using static) can be called without naming it: callers may be missing."
          : "Dependents are tracked per exported symbol, not per member: the count covers consumers of the containing symbol, only some of which touch this member.",
      });
    } else if (input.impact.partial) {
      evidence.push({ kind: "partial", detail: "Impact traversal reached its configured depth limit." });
    }
    return evidence;
  }

  /** One git process in the workspace, through the limiter. `LC_ALL=C`: `assertCommit` reads the wording of git's stderr. */
  private runGit(args: string[], maxBuffer?: number): Promise<{ stdout: string }> {
    return this.limitGit(() => execFileAsync("git", args, { cwd: this.workspaceRoot, env: { ...process.env, LC_ALL: "C" }, ...(maxBuffer === undefined ? {} : { maxBuffer }) }));
  }

  /** A ref git cannot resolve fails here with its name, not later with git's raw "bad revision" output. */
  private async assertCommit(ref: string): Promise<void> {
    try {
      await this.runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("git was not found on the PATH: the review runs git.", { cause: error });
      const { stderr } = error as { stderr?: unknown };
      if (typeof stderr === "string" && stderr.includes("not a git repository")) throw new Error("The workspace is not a Git repository: the review compares two Git refs.", { cause: error });
      throw new Error(`Unknown Git ref "${ref}": pass a branch, tag or commit of this repository.`, { cause: error });
    }
  }

  /** Changed paths relative to the workspace, which may be a subfolder of the repository; changes outside it are left out. */
  private async getChangedFiles(baseRef: string, headRef: string, maxFiles: number): Promise<string[]> {
    const comparison = headRef === "HEAD" ? baseRef : `${baseRef}...${headRef}`;
    // Every changed path, before the maxFiles cut: 1 MiB failed near 10,000 files with long paths.
    const { stdout } = await this.runGit(["diff", "--no-ext-diff", "--no-textconv", "--relative", "--name-only", "-z", "--no-renames", "--diff-filter=ACMDT", comparison, "--"], CHANGED_FILE_LIST_MAX_BYTES);
    return stdout.split("\0")
      .filter(Boolean)
      .slice(0, maxFiles)
      .map((filePath) => normalizePath(filePath))
      .sort(byCodeUnit);
  }

  /** Render an absolute path the way the rest of the report does: workspace-relative. */
  private toWorkspaceRelative(absolutePath: string): string {
    const normalized = normalizePath(absolutePath);
    return normalized.startsWith(`${this.normalizedRoot}/`)
      ? normalized.slice(this.normalizedRoot.length + 1)
      : normalized;
  }

  private resolveWorkspacePath(relativePath: string): string {
    const resolved = normalizePath(path.resolve(this.workspaceRoot, relativePath));
    if (resolved !== this.normalizedRoot && !resolved.startsWith(`${this.normalizedRoot}/`)) {
      throw new SpiderError(`Changed path resolves outside workspace: ${relativePath}`, SpiderErrorCode.PERMISSION_DENIED);
    }
    return resolved;
  }

  /** Content of `relativePath` at `ref`; null when the ref has no such file, throws when it is too large or binary. */
  private async gitShow(ref: string, relativePath: string): Promise<string | null> {
    let stdout: string;
    try {
      ({ stdout } = await this.runGit(["show", `${ref}:./${relativePath}`], MAX_TEXT_FILE_BYTES));
    } catch (error) {
      // Output past maxBuffer means the file exists: reading it as absent made a large file look added or deleted.
      if ((error as { code?: unknown }).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new SpiderError("File exceeds the 2 MiB size limit.", SpiderErrorCode.FILE_TOO_LARGE, { cause: error as Error });
      return null;
    }
    return checkText(stdout);
  }

  /** Head content of a module a changed file re-exports from; null when unresolved or outside the workspace. */
  private async loadHeadModule(fromFile: string, specifier: string, headRef: string): Promise<ReexportedModule | null> {
    const resolved = await this.resolver.resolve(fromFile, specifier);
    if (!resolved) return null;
    let absolutePath: string;
    try {
      absolutePath = this.resolveWorkspacePath(resolved);
    } catch {
      return null;
    }
    const content = await this.readHeadContent(headRef, absolutePath, normalizePath(path.relative(this.normalizedRoot, absolutePath))).catch(() => null);
    return content === null ? null : { filePath: absolutePath, content };
  }

  /**
   * Head content of a file: null when it does not exist there; throws when it is unsafe (a symbolic link,
   * outside the workspace), too large or binary, the files Branch Watch does not read either.
   */
  private async readHeadContent(headRef: string, absolutePath: string, relativePath: string): Promise<string | null> {
    if (headRef !== "HEAD") return this.gitShow(headRef, relativePath);
    try {
      return await readWorkspaceText(this.workspaceRoot, absolutePath);
    } catch (error) {
      if (isMissingFile(error)) return null;
      throw error;
    }
  }

  /** Top-level functions only: a class method is not a factory consumers call by name. */
  private extractTopLevelFunctions(absolutePath: string, content: string): SignatureInfo[] {
    // C# has no top-level factory a consumer calls by name: its consumers come from the symbol graph.
    if (isCSharpFile(absolutePath)) return [];
    try {
      return this.signatures.extractSignatures(absolutePath, content)
        .filter((signature) => signature.kind === "function" || signature.kind === "arrow");
    } catch {
      return [];
    }
  }

  /**
   * Impact of a changed symbol, plus the consumers of same-file functions that return it.
   *
   * A consumer that types its value as `ReturnType<typeof createX>` (or just uses
   * what `createX()` returns) depends on the factory, never on the type by name, so
   * the dependent index links it to the factory only. Without this, such a consumer
   * is invisible: the gate reported no consumer at all, even one updated in the diff.
   */
  /** A consumer the analysis refuses (nested too deep) is a partial impact with a limitation, never an aborted review. */
  private async getTypeImpactOrPartial(filePath: string, symbolName: string, maxDepth: number, fileEvidence: FileEvidence, ref: ReviewRef): Promise<SymbolImpact> {
    try {
      return await this.getTypeImpact(filePath, symbolName, maxDepth, fileEvidence.functions, ref);
    } catch (error) {
      if (isAbort(error)) throw error;
      const refused = error instanceof SpiderError && error.filePath ? `, refused file ${visibleText(this.toWorkspaceRelative(error.filePath))}` : "";
      addLimitation(fileEvidence.limitations, `${this.toWorkspaceRelative(filePath)}: consumers of '${shown(symbolName)}' not listed (${limitationReason(error)}${refused}); use find_referencing_files`);
      return { ...EMPTY_IMPACT, partial: true };
    }
  }

  private async getTypeImpact(
    filePath: string,
    symbolName: string,
    maxDepth: number,
    functions: SignatureInfo[],
    ref: ReviewRef,
  ): Promise<SymbolImpact> {
    if (!this.dependents) return EMPTY_IMPACT;
    // Identifier match, so `Promise<X>`, `X[]` and `X | undefined` all count as returning X.
    const factories = functions.filter((signature) => signature.name !== symbolName
      && signature.returnType.split(/[^\w$]+/).includes(symbolName));
    const [impact, ...factoryImpacts] = await Promise.all([
      this.getImpact(filePath, symbolName, maxDepth, ref),
      ...factories.map((factory) => this.walkDependents(filePath, factory.name, maxDepth, ref)),
    ]);
    // A factory's consumers depend on the factory, not on the symbol: none of their references is direct.
    const throughFactories = factoryImpacts.map((factoryImpact) => ({
      ...factoryImpact, references: factoryImpact.references?.map((reference) => ({ ...reference, direct: false })),
    }));
    return throughFactories.reduce((merged, next) => mergeImpacts(merged, next), impact);
  }

  /** `csharp`: for a C# symbol, the graph name of its declaring type (the dots of a namespace or a nested type say nothing) and whether it is a member of it. */
  private async getImpact(filePath: string, symbolName: string, maxDepth: number, ref: ReviewRef, csharp?: CSharpOwner): Promise<SymbolImpact> {
    if (!this.dependents) return EMPTY_IMPACT;

    // A C# member (constructor included) is consumed through its type. An instance member of a type no file uses has no caller;
    // a constructor or static member (extension methods, `using static`) can be called without naming the type, so its empty
    // walk is partial, never a confirmed zero.
    if (csharp?.member) {
      const walk = await this.walkDependents(filePath, csharp.type, maxDepth, ref);
      return walk.count > 0 || csharp.unseen ? { ...walk, partial: true, containerScoped: true } : walk;
    }

    const direct = await this.walkDependents(filePath, symbolName, maxDepth, ref);
    if (direct.count > 0) return direct;

    // The dependent index is keyed on exported symbols, not on class members, so
    // a member lookup yields 0 whether the member truly has no callers or is
    // simply not tracked. Falling back to the container gives a real consumer
    // count, reported as partial: those consumers touch the class, and only some
    // of them touch this member. Without this, every method signature change
    // reads as "confirmed zero impact" and is scored ten times too low.
    const separator = symbolName.indexOf(".");
    const container = symbolName.slice(0, Math.max(separator, 0));
    if (container === "") return direct;

    const viaContainer = await this.walkDependents(filePath, container, maxDepth, ref);
    if (viaContainer.count === 0) return direct;
    const member = await this.keepFilesNamingMember(viaContainer, symbolName, ref);
    // No consumer of the class even names the member, so none of them can call it.
    if (member.consumerFiles.length === 0 && member.testDependents.length === 0) return direct;
    return { ...member, partial: true, containerScoped: true };
  }

  /**
   * Narrow a container's consumers to the files that name the member.
   *
   * Every file that uses a class is a consumer of the class, but only a file that
   * writes the member's name can call it. Without this, changing one method of a
   * widely used class charged the author for every file that touches the class.
   * A constructor is named by `new Class(` or `super(`, never by "constructor".
   */
  private async keepFilesNamingMember(impact: SymbolImpact, symbolName: string, ref: ReviewRef): Promise<SymbolImpact> {
    const mentions = isConstructor(symbolName)
      ? new RegExp(callPattern(symbolName))
      : new RegExp(String.raw`(^|[^\w$])${escapeRegExp(memberName(symbolName))}($|[^\w$])`);
    return this.keepConsumerFiles(impact, ref, (content) => mentions.test(content));
  }

  /**
   * Narrow consumers to the files that call the symbol with an argument it no longer takes.
   *
   * Removing an optional, defaulted or rest parameter leaves every call that omits
   * it valid: only a call passing at least `breaksCallsWithArgs` arguments breaks.
   * Without this, dropping an optional parameter no caller passed charged the
   * author for every consumer of the symbol.
   */
  private async keepCallsThatBreak(
    impact: SymbolImpact,
    symbolName: string,
    changes: BreakingChange[],
    ref: ReviewRef,
  ): Promise<SymbolImpact> {
    const minArgs = argumentsThatBreak(changes);
    if (minArgs === undefined || impact.count === 0) return impact;
    const calls = new RegExp(callPattern(symbolName), "g");
    const narrowed = await this.keepConsumerFiles(impact, ref, (content, file) => {
      const counts = ref.moves.parens.get(file) ?? argumentCounts(content);
      ref.moves.parens.set(file, counts);
      // Lazy: stops at the first breaking call.
      for (const call of content.matchAll(calls)) {
        if ((counts.get(call.index + call[0].length - 1) ?? Infinity) >= minArgs) return true;
      }
      return false;
    });
    // No call passes the removed argument, so nothing breaks.
    return narrowed.consumerFiles.length === 0 && narrowed.testDependents.length === 0 ? EMPTY_IMPACT : narrowed;
  }

  /**
   * Narrow an interface's consumers to the files a member-level change can break.
   *
   * Reading or writing a removed, renamed or retyped member names it, so a file that
   * never names it cannot break on it. A newly required member breaks only the files
   * that build the type, and a file builds it only where it writes the type's name
   * (see `mayBuildType`). Without this, retyping one member of a result type charged
   * the author for every file that merely passes the type along.
   */
  private async keepMemberUsersThatBreak(
    impact: SymbolImpact,
    { typeName, declaringPath, changedFiles }: { typeName: string; declaringPath: string; changedFiles: ReadonlySet<string> },
    changes: BreakingChange[],
    ref: ReviewRef,
  ): Promise<SymbolImpact> {
    // Only `Type.member` changes: a dropped export is reported as a `member-removed` of the module.
    const ofType = (change: BreakingChange) => isMemberLevelChange(change.type) && change.symbolName.startsWith(`${typeName}.`);
    if (impact.count === 0 || changes.length === 0 || !changes.every(ofType)) return impact;
    const members = changes
      .filter((change) => change.type !== "member-optional-to-required")
      .map((change) => (change.type === "member-renamed" ? change.oldValue ?? memberName(change.symbolName) : memberName(change.symbolName)));
    const naming = members.length > 0 ? new RegExp(String.raw`(^|[^\w$])(?:${members.map(escapeRegExp).join("|")})($|[^\w$])`) : undefined;
    const requiresBuilders = members.length < changes.length;
    const direct = new Set(impact.directFiles ?? []);
    const mentions = new RegExp(String.raw`(?<![\w$])${escapeRegExp(typeName)}(?![\w$])`);
    // A consumer the diff edits is kept as updated: at the head it may no longer name what it used.
    // A direct dependent that never writes the name imports it under an alias (barrels and aliases
    // resolve to the declaration): the alias is not followed, so it may build the type.
    const shape = requiresBuilders ? await this.shapeOf(declaringPath, typeName, ref, changes) : NO_SHAPE;
    const builds = (content: string, file: string) => mentions.test(content)
      ? mayBuildType(content, typeName, this.typesResultOnly(file, content), shape)
      : direct.has(file);
    const narrowed = await this.keepConsumerFiles(impact, ref, (content, file) =>
      changedFiles.has(file) || naming?.test(content) === true || (requiresBuilders && builds(content, file)), { keepReferences: false });
    const none = narrowed.consumerFiles.length === 0 && narrowed.testDependents.length === 0;
    // Only new required members: a builder writes the type's name (or an alias), and the index resolves
    // barrels and aliases, so every builder is a direct dependent. A kept builder may write the type into
    // one of its own, and so may another exported type of the declaring file: their builders sit further.
    // Otherwise, past the depth-1 cut, files only receive values, which gain members: none can break.
    const partial = impact.partial
      && (members.length > 0 || !none || await this.embedsInExportedType(declaringPath, typeName, ref));
    // No consumer names a changed member or builds the type: nothing breaks.
    return none ? { ...EMPTY_IMPACT, partial } : { ...narrowed, partial };
  }

  /**
   * Whether a call's type argument only types its result: the callee is a generic function of the same
   * file and no parameter uses that type parameter (`invoke<T>(name: string): Promise<T>`). Any other
   * callee — imported, a method, a constructor such as `new Map<K, T>()` — may take a T, so it builds one.
   */
  private typesResultOnly(file: string, content: string): (callee: string, index: number) => boolean {
    let functions: SignatureInfo[] | undefined;
    return (callee, index) => {
      functions ??= this.extractTopLevelFunctions(this.toAbsolute(file), content);
      const declaration = functions.find((signature) => signature.kind === "function" && signature.name === callee);
      const parameter = /^[\w$]+/.exec(declaration?.typeParameters?.[index] ?? "")?.[0];
      return declaration !== undefined && parameter !== undefined
        && !declaration.parameters.some((candidate) => candidate.type.split(/[^\w$]+/).includes(parameter));
    };
  }

  /**
   * The required members of `typeName` a literal of it must write: those of the head interface that this change
   * does not touch. No required member (no naming-only relaxation) when the type is no exported interface or cannot be read.
   */
  private async shapeOf(declaringPath: string, typeName: string, ref: ReviewRef, changes: BreakingChange[]): Promise<TypeShape> {
    const content = await this.readConsumerContent(this.toWorkspaceRelative(declaringPath), ref);
    if (content === null) return NO_SHAPE;
    try {
      const touched = new Set(changes.map((change) => memberName(change.symbolName)));
      const members = (this.signatures.extractInterfaceMembers(declaringPath, content).get(typeName) ?? []).filter((member) => member.kind !== "index");
      return {
        required: members.filter((member) => !member.isOptional && !touched.has(member.name)).map((member) => member.name),
        all: members.map((member) => member.name),
      };
    } catch {
      return NO_SHAPE;
    }
  }

  /** Whether another exported interface or type alias of `declaringPath` writes `typeName` (unreadable: assume yes). */
  private async embedsInExportedType(declaringPath: string, typeName: string, ref: ReviewRef): Promise<boolean> {
    const content = await this.readConsumerContent(this.toWorkspaceRelative(declaringPath), ref);
    if (content === null) return true;
    try {
      const names = (type: string) => type.split(/[^\w$]+/).includes(typeName);
      const interfaces = [...this.signatures.extractInterfaceMembers(declaringPath, content)]
        .filter(([name]) => name !== typeName).flatMap(([, members]) => members);
      const aliases = this.signatures.extractTypeAliases(declaringPath, content).filter((alias) => alias.name !== typeName);
      return interfaces.some((member) => names(member.type)) || aliases.some((alias) => names(alias.type));
    } catch {
      return true;
    }
  }

  /**
   * Keep the consumers whose content passes `matches`. A file that cannot be read is kept: unknown is not unaffected.
   * A direct reference that is not a call is kept too unless `keepReferences` is false (a type reference is matched by text);
   * a reference to a dependent of the symbol does not reach the symbol's own signature.
   */
  private async keepConsumerFiles(
    impact: SymbolImpact,
    ref: ReviewRef,
    matches: (content: string, file: string) => boolean,
    { keepReferences = true }: { keepReferences?: boolean } = {},
  ): Promise<SymbolImpact> {
    const files = [...new Set([...impact.consumerFiles, ...impact.testDependents])];
    const contents = await mapWithConcurrency(files, 8, (file) => this.readConsumerContent(file, ref));
    const kept = new Set(files.filter((_file, index) => {
      const content = contents[index];
      return content === null || (keepReferences && impact.references?.some((reference) => reference.direct && reference.filePath === files[index])) || matches(content, files[index]);
    }));
    const keep = (list: string[]): string[] => list.filter((file) => kept.has(file));
    return {
      ...impact,
      consumerFiles: keep(impact.consumerFiles),
      testDependents: keep(impact.testDependents),
      coveredFiles: keep(impact.coveredFiles),
    };
  }

  private isVuePropsSymbol(symbolName: string): boolean {
    return symbolName.endsWith('.props');
  }

  private async getVuePropsImpact(filePath: string): Promise<SymbolImpact> {
    const findReferences = this.dependents?.findReferencingFilesWithFallback ?? this.dependents?.findReferencingFiles;
    if (!findReferences) return EMPTY_IMPACT;
    const lookupReferences = findReferences.bind(this.dependents);

    try {
      const consumerFiles = new Set<string>();
      const testDependents = new Set<string>();
      for (const reference of await lookupReferences(filePath)) {
        const relative = this.toWorkspaceRelative(normalizePath(reference.path));
        if (relative === this.toWorkspaceRelative(filePath)) continue;
        consumerFiles.add(relative);
        if (this.isTestFilePath(relative)) testDependents.add(relative);
      }
      return {
        count: consumerFiles.size,
        partial: false,
        fileScoped: true,
        testDependents: [...testDependents],
        consumerFiles: [...consumerFiles],
        coveredFiles: [],
      };
    } catch {
      return { ...EMPTY_IMPACT, partial: true, fileScoped: true };
    }
  }

  /** Memoized per review: the changed members of one type, and the factories returning it, walk the same dependents once. */
  private walkDependents(filePath: string, symbolName: string, maxDepth: number, ref: ReviewRef): Promise<SymbolImpact> {
    const key = `${normalizePath(filePath)}\0${symbolName}\0${maxDepth}`;
    let walk = ref.moves.walks.get(key);
    if (!walk) {
      walk = this.walkDependentsUncached(filePath, symbolName, maxDepth);
      ref.moves.walks.set(key, walk);
    }
    return walk;
  }

  private async walkDependentsUncached(filePath: string, symbolName: string, maxDepth: number): Promise<SymbolImpact> {
    const state: DependentWalkState = {
      seen: new Set<string>(), testDependents: new Set<string>(), consumerFiles: new Set<string>(),
      edges: new Map<string, Set<string>>(), next: [],
      references: [], level: 0, direct: new Set<string>(),
    };
    const frontier = await this.walkDependentLevel([{ filePath, symbolName }], maxDepth, state);
    // Sorted: the walk fills the sets in lookup completion order, which made the report differ between runs (#840).

    return {
      count: state.seen.size,
      partial: frontier.length > 0,
      testDependents: [...state.testDependents].sort(byCodeUnit),
      consumerFiles: [...state.consumerFiles].sort(byCodeUnit),
      coveredFiles: [...state.consumerFiles].filter((file) => this.reachesTestFile(file, state.edges)),
      references: state.references,
      directFiles: [...state.direct],
    };
  }

  /**
   * One breadth-first level: the frontier's lookups, then their dependents are
   * collected in frontier order, as a sequential walk would. Returns the unexplored frontier.
   */
  private async walkDependentLevel(
    frontier: Array<{ filePath: string; symbolName: string }>,
    remainingDepth: number,
    state: DependentWalkState,
  ): Promise<Array<{ filePath: string; symbolName: string }>> {
    if (remainingDepth <= 0 || frontier.length === 0) return frontier;
    const dependents = await mapWithConcurrency(frontier, 4, (current) =>
      this.dependents!.getSymbolDependents(current.filePath, current.symbolName));
    state.next = [];
    for (const [index, current] of frontier.entries()) {
      const parent = this.toWorkspaceRelative(current.filePath);
      for (const dependent of dependents[index]) this.collectDependent(parent, dependent, state);
    }
    state.level++;
    return this.walkDependentLevel(state.next, remainingDepth - 1, state);
  }

  private collectDependent(
    parent: string,
    dependent: ReviewDependent,
    state: DependentWalkState,
  ): void {
    const separator = dependent.sourceSymbolId.lastIndexOf(":");
    if (separator <= 0) return;
    const dependentPath = normalizePath(dependent.sourceSymbolId.slice(0, separator));
    const child = this.toWorkspaceRelative(dependentPath);
    if (state.level === 0) state.direct.add(child);
    if (dependent.relation === "REFERENCES") {
      state.references.push({ filePath: child, line: dependent.line, direct: state.level === 0 });
    }
    if (child !== parent) {
      const children = state.edges.get(parent) ?? new Set<string>();
      children.add(child);
      state.edges.set(parent, children);
    }
    if (this.isTestFilePath(dependentPath)) state.testDependents.add(child);
    else state.consumerFiles.add(child);
    const target = this.parseDependent(dependent.sourceSymbolId, state.seen);
    if (target) state.next.push(target);
  }

  /** Whether any test file is reachable from `file` through the recorded dependent edges. */
  private reachesTestFile(file: string, edges: Map<string, Set<string>>): boolean {
    const visited = new Set([file]);
    const queue = [file];
    while (queue.length > 0) {
      for (const child of edges.get(queue.pop()!) ?? []) {
        if (visited.has(child)) continue;
        if (this.isTestFilePath(child)) return true;
        visited.add(child);
        queue.push(child);
      }
    }
    return false;
  }

  // A test file that directly depends on the changed symbol will fail to compile/run
  // on a real incompatibility — that's live regression coverage, not just a naming hint.
  private isTestFilePath(filePath: string): boolean {
    return /(^|\/)tests\//.test(filePath) || /\.(test|spec)\.[^/]+$/.test(filePath) || isPytestFile(filePath) || isCSharpTestPath(filePath);
  }


  private parseDependent(symbolId: string, seen: Set<string>): { filePath: string; symbolName: string } | null {
    const separator = symbolId.lastIndexOf(":");
    if (separator <= 0) return null;
    const filePath = normalizePath(symbolId.slice(0, separator));
    const symbolName = symbolId.slice(separator + 1);
    const normalizedSymbolId = `${filePath}:${symbolName}`;
    if (seen.has(normalizedSymbolId)) return null;
    seen.add(normalizedSymbolId);
    return { filePath, symbolName };
  }

  private async collectFileEvidence(
    absolutePath: string,
    relativePath: string,
    limitations: string[],
    availability: { cycle: boolean; unused: boolean },
  ): Promise<{ cycleSymbols: Set<string>; unusedSymbols: Set<string>; testCandidates: string[] }> {
    const testCandidates = await this.findTestCandidates(relativePath);
    const cycleSymbols = await this.collectCycleEvidence(absolutePath, relativePath, limitations, availability);
    const unusedSymbols = await this.collectUnusedEvidence(absolutePath, relativePath, limitations, availability);
    return { cycleSymbols, unusedSymbols, testCandidates };
  }

  private async collectCycleEvidence(absolutePath: string, relativePath: string, limitations: string[], availability: { cycle: boolean }): Promise<Set<string>> {
    const cycleSymbols = new Set<string>();
    if (!this.dependents?.getSymbolGraph) {
      if (!availability.cycle) limitations.push("Cycle evidence unavailable: symbol graph provider is not configured.");
      return cycleSymbols;
    }
    try {
      const graph = await this.dependents.getSymbolGraph(absolutePath);
      const cycleIds = detectCycles(graph.dependencies.map((dependency) => ({ source: dependency.sourceSymbolId, target: dependency.targetSymbolId })));
      for (const symbolId of cycleIds) cycleSymbols.add(this.normalizeSymbolId(symbolId));
      availability.cycle = true;
    } catch { limitations.push(`Cycle evidence unavailable for ${relativePath}.`); }
    return cycleSymbols;
  }

  private async collectUnusedEvidence(absolutePath: string, relativePath: string, limitations: string[], availability: { unused: boolean }): Promise<Set<string>> {
    const unusedSymbols = new Set<string>();
    if (!this.dependents?.findUnusedSymbols) {
      if (!availability.unused) limitations.push("Unused-export evidence unavailable: unused-symbol provider is not configured.");
      return unusedSymbols;
    }
    try {
      for (const symbol of await this.dependents.findUnusedSymbols(absolutePath)) unusedSymbols.add(symbol.name);
      availability.unused = true;
    } catch { limitations.push(`Unused-export evidence unavailable for ${relativePath}.`); }
    return unusedSymbols;
  }

  private async findTestCandidates(relativePath: string): Promise<string[]> {
    const extension = path.extname(relativePath);
    const stem = relativePath.slice(0, -extension.length);
    const baseName = path.basename(stem);
    const sourceDir = path.dirname(relativePath);
    // Most repos mirror src/<area>/x.ts as tests/<area>/x.test.ts. Keeping the
    // "src/" segment would look under tests/src/<area>/, which such a layout
    // never has — so the lookup could never succeed and every symbol was scored
    // as untested.
    const segments = sourceDir.split("/");
    const mirroredDir = segments[0] === "src" ? segments.slice(1).join("/") : sourceDir;
    const candidates = extension === ".cs" ? csharpTestCandidates(relativePath) : [
      `${stem}.test${extension}`,
      `${stem}.spec${extension}`,
      path.join("tests", `${stem}.test${extension}`),
      path.join("tests", sourceDir, `${baseName}.test${extension}`),
      path.join("tests", sourceDir, `${baseName}.spec${extension}`),
      path.join("tests", mirroredDir, `${baseName}.test${extension}`),
      path.join("tests", mirroredDir, `${baseName}.spec${extension}`),
      ...(extension === ".py" ? [
        path.join(sourceDir, `test_${baseName}.py`),
        `${stem}_test.py`,
        path.join("tests", `test_${baseName}.py`),
        path.join("tests", mirroredDir, `test_${baseName}.py`),
      ] : []),
    ].map((candidate) => normalizePath(candidate));
    const sorted = [...new Set(candidates)].sort(byCodeUnit);
    const exists = await Promise.all(sorted.map(async (candidate) => {
      try {
        await fs.access(this.resolveWorkspacePath(candidate));
        return true;
      } catch { return false; /* Candidate is a hint only; absent files are not errors. */ }
    }));
    return sorted.filter((_candidate, index) => exists[index]);
  }

  private toSymbolId(filePath: string, symbolName: string): string {
    return `${normalizePath(filePath)}:${symbolName}`;
  }

  private normalizeSymbolId(symbolId: string): string {
    const separator = symbolId.lastIndexOf(":");
    return separator > 0 ? this.toSymbolId(symbolId.slice(0, separator), symbolId.slice(separator + 1)) : symbolId;
  }
}

/** `test_x.py` or `x_test.py`: the files pytest collects. */
function isPytestFile(filePath: string): boolean {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  return name.endsWith(".py") && (name.startsWith("test_") || name.endsWith("_test.py"));
}

/** Where the consumers of a changed contract stand, and which of them may handle every member of a widened union or enum. */
function consumerEvidence(consumers: ConsumerStanding, consumersMustAct: boolean, changes: BreakingChange[], exhaustive: string[], hasReferences: boolean, members: string[] = []): ReviewEvidence[] {
  const { updated, covered, unverified } = consumers;
  const evidence: ReviewEvidence[] = [];
  const total = updated.length + covered.length + unverified.length;
  if (total > 0) {
    const unverifiedDetail = unverified.length > 0 ? `: ${unverified.join(", ")}` : "";
    let standing = consumersMustAct
      ? `${covered.length + unverified.length} must be updated (${covered.length} with tests that will fail, ${unverified.length} unverified${unverifiedDetail})`
      : `${covered.length} covered by tests, ${unverified.length} neither; ${recheckReason(changes)}`;
    if (hasReferences) standing = `${covered.length + unverified.length} require manual review; runtime references do not establish call-site compatibility`;
    evidence.push({ kind: "consumers", detail: `${total} consumer file(s): ${updated.length} updated in this diff, ${standing}.` });
  }
  if (exhaustive.length > 0) {
    const read = members.map((member) => `'${member}'`).join(", ");
    evidence.push({
      kind: "consumers",
      detail: members.length === 0
        ? `${exhaustive.length} file(s) may handle every member (switch, Record, mapped type) and likely stop compiling: ${exhaustive.join(", ")}.`
        : `${exhaustive.length} file(s) read ${read} (switch, if-chain, narrower type, Record): unverified, may stop compiling: ${exhaustive.join(", ")}. Only files naming the type are counted: a file that receives it by inference, or only under another name (a barrel's export { T as U }, a default import), is not checked, and an imported alias is checked for member reads only, not in a Record, switch or indexed access.`,
    });
  }
  return evidence;
}

function referenceEvidence(references: ReferenceConsumer[]): ReviewEvidence[] {
  if (references.length === 0) return [];
  const evidence = references.map((reference): ReviewEvidence => ({ kind: "impact", detail: `${reference.filePath}:${reference.line ?? "?"}: proven runtime reference consumer.` }));
  if (references.some((reference) => /\.[jt]sx$/i.test(reference.filePath))) evidence.push({ kind: "partial", detail: REACT_PROPS_LIMITATION });
  if (references.some((reference) => /\.vue$/i.test(reference.filePath))) evidence.push({ kind: "partial", detail: VUE_PROPS_LIMITATION });
  return evidence;
}

/** The test lookups that found nothing, named so the reader knows what was searched (#546). */
function missingTestDetail(lookup: { symbolName: string; relativePath: string; dependents: boolean }): string {
  const dependentLookup = lookup.dependents ? `no test depends on '${lookup.symbolName}' within the walked depth` : "test dependents unknown (no dependency index)";
  return `No test file named after ${lookup.relativePath}, ${dependentLookup}; manual test selection is required.`;
}

/** Why consumers of a change that leaves call sites valid are still listed. */
function recheckReason(changes: BreakingChange[]): string {
  return changes.some((change) => change.type === "return-type-changed" && change.severity === "error")
    ? "return-type compatibility is not checked, so these are potentially, not provably, broken: review how each uses the returned value"
    : "the change is compatible, so these are to re-check, not to update";
}

/** Every member of a moved class meets the same ambiguity: report it once. */
/**
 * Props and events a changed `.vue` adds or removes by name (#646), on its `<Component>.props` contract symbol, so its
 * file-level consumers are reported: a removal breaks them, an addition or a contract read in part is evidence only.
 * No type is compared; a removal the signature comparison already reports is not repeated.
 */
function addVueContractChange(
  comparisons: ReviewComparison[],
  filePath: string,
  oldContent: string,
  newContent: string,
): { symbolName: string; evidence: ReviewEvidence[]; partial?: ReviewEvidence } | undefined {
  const change = compareVueContracts(readVueContract(filePath, oldContent), readVueContract(filePath, newContent));
  if (change.removed.length + change.added.length + change.partial.length === 0) return undefined;
  const symbolName = `${path.basename(filePath, path.extname(filePath))}.props`;
  let comparison = comparisons.find((candidate) => candidate.symbolName === symbolName);
  if (!comparison) {
    comparison = { symbolName, breakingChanges: [] };
    comparisons.push(comparison);
  }
  const reported = new Set(comparison.breakingChanges.map((breaking) => breaking.symbolName));
  for (const { name, detail } of change.removed) {
    const member = `${symbolName}.${name}`;
    if (!reported.has(member)) comparison.breakingChanges.push({ type: "member-removed", symbolName: member, description: detail, severity: "error" });
  }
  const partial = change.partial.length > 0
    ? { kind: "partial" as const, detail: `Vue props/emits contract read in part (${change.partial.join("; ")}): names may be missing.` }
    : undefined;
  const evidence: ReviewEvidence[] = change.added.map(({ detail }) => ({ kind: "impact", detail }));
  return { symbolName, evidence: partial ? [...evidence, partial] : evidence, ...(partial ? { partial } : {}) };
}

const NOT_SEARCHED = `more than ${MAX_CSHARP_REMOVED_TYPES} removed types`;
const ESCAPED_NAME = "the type is written with an @ prefix or an escape, which the search does not follow";
const NOTE_LABELS = {
  "partial types": "partial types may have parts in other files, not compared",
  "conditional compilation": "#if regions, only the code active without symbols compared",
  "syntax errors": "syntax errors outside the public surface, only declarations compared",
} as const;

/** `'A', 'B', 'C' and N more`: at most three type names, visible and capped. */
function quotedNames(names: readonly string[]): string {
  const sorted = [...names].sort(byCodeUnit);
  const head = sorted.slice(0, 3).map((name) => `'${shown(name)}'`).join(", ");
  return sorted.length > 3 ? `${head} and ${sorted.length - 3} more` : head;
}

/**
 * A C# result without its three file-level notes (partial type, `#if`, syntax errors): they go to the review's aggregate, one line per
 * kind. A result left with nothing to say was the note's own pseudo-result and goes too; the per-member enum note stays on its symbol.
 */
function withoutFileNotes(results: SignatureComparisonResult[], relativePath: string, state: CSharpReviewState): SignatureComparisonResult[] {
  return results.flatMap((result) => {
    const kept = result.nonBreakingChanges.filter((line) => {
      const kind = fileNoteKind(line);
      if (kind) state.addNote(NOTE_LABELS[kind], relativePath);
      return !kind;
    });
    return result.breakingChanges.length === 0 && kept.length === 0 ? [] : [{ ...result, nonBreakingChanges: kept }];
  });
}

/**
 * Each result named as the symbol graph names it. A type no longer declared at the head is `removed` (its consumers are searched
 * in text); a name no side maps is partial, never zero.
 */
function nameCSharpSymbols(
  results: SignatureComparisonResult[],
  apis: { old: CSharpApi; now: CSharpApi },
  relativePath: string,
  removed: RemovedType[],
  limitations: string[],
): ReviewComparison[] {
  const unmapped: string[] = [];
  const comparisons = results.map((result): ReviewComparison => {
    const now = csharpGraphParts(apis.now, result.symbolName);
    const old = csharpGraphParts(apis.old, result.symbolName);
    // `Ns.Outer.Inner` reads as a member of a surviving `Ns.Outer` too: a type the base declared under exactly that name is the removed one.
    const goneType = old?.isType === true && now?.isType !== true;
    const unseen = now?.unseen === true || old?.unseen === true;
    if (now && !goneType) return { ...result, graphName: now.name, graphType: now.type, graphUnseen: unseen };
    if (!old) {
      unmapped.push(result.symbolName);
      return { ...result, partialImpact: true };
    }
    const comparison: ReviewComparison = { ...result, graphName: old.name, graphType: old.type, graphUnseen: unseen, textSearch: true };
    const namespace = old.type.includes(".") ? undefined : old.display.slice(0, Math.max(0, old.display.length - old.type.length - 1));
    removed.push({ relativePath, comparison, display: old.display, search: searchName(old.type), namespace });
    return comparison;
  });
  if (unmapped.length > 0) limitations.push(`${relativePath}: ${unmapped.length} changed symbol(s) not named by the symbol graph (first: '${shown(unmapped[0])}'); their consumers may be incomplete`);
  if (comparisons.some((comparison) => comparison.breakingChanges.some((change) => change.severity === "error"))) {
    limitations.push(`${relativePath}: call sites are not narrowed for C#: named and optional arguments, target-typed new(), and : base( / : this( constructor calls are not followed; consumers are listed by type use`);
  }
  return comparisons;
}

function addLimitation(limitations: string[], limitation: string): void {
  if (!limitations.includes(limitation)) limitations.push(limitation);
}

/** Exported name a result is about: `Class` for `Class.method`. */
function exportedNameOf(symbolName: string): string {
  return symbolName.split(".")[0];
}

function evidenceKindOf(change: BreakingChange): ReviewEvidence["kind"] {
  return change.type === "symbol-moved" ? "moved" : "breaking-change";
}

/**
 * A removal matched with the declaration it moved to. With no file left importing the
 * old path, only the differences from the new declaration remain; otherwise the removal
 * stays, since those importers break.
 */
function movedComparison(
  removal: ReviewComparison,
  differences: BreakingChange[],
  movedTo: string,
  staleImporters: string[],
): ReviewComparison {
  const { symbolName } = removal;
  const move: BreakingChange = {
    type: "symbol-moved", symbolName, severity: "warning", newValue: movedTo,
    description: staleImporters.length > 0
      ? `'${symbolName}' moved to ${movedTo}, but ${staleImporters.length} file(s) may still reach it through the old module: ${staleImporters.join(", ")}`
      : `'${symbolName}' moved to ${movedTo}`,
  };
  return staleImporters.length > 0
    ? { symbolName, breakingChanges: [...removal.breakingChanges, ...differences, move], staleImporters }
    : { symbolName, breakingChanges: [...differences, move], movedTo };
}

/** Stale importers still break even when the diff touches them: they import a name their module no longer exports. */
function markStale(standing: ConsumerStanding, staleImporters: string[]): ConsumerStanding {
  if (staleImporters.length === 0) return standing;
  const stale = new Set(staleImporters);
  return {
    updated: standing.updated.filter((file) => !stale.has(file)),
    covered: standing.covered.filter((file) => !stale.has(file)),
    unverified: [...new Set([...standing.unverified, ...staleImporters])].sort(byCodeUnit),
  };
}

/** Stands in for a deleted module that declares no export of its own. */
const MODULE_SYMBOL = "(module)";

/** A deleted file has no head content to collect cycle, unused-export or test evidence from. */
const DELETED_FILE_EVIDENCE: Omit<FileEvidence, "limitations"> = { cycleSymbols: new Set(), unusedSymbols: new Set(), testCandidates: [], inFileCycle: Promise.resolve(false), functions: [] };

// `.d.ts` first: a declaration file is imported as `./types`, not `./types.d`.
const MODULE_EXTENSION_REGEX = /(?:\.d)?\.(?:[cm]?[jt]sx?|vue|py)$/i;

/** A folder's entry module, imported by the folder name: `index` in JS/TS, `__init__` in Python. */
const isPackageEntry = (stem: string): boolean => ["index", "__init__"].includes(path.posix.basename(stem));

/** Name a specifier uses for the module: its file name, or its folder's for an `index` or `__init__` file. */
function moduleNameOf(absolutePath: string): string {
  const stem = absolutePath.replace(MODULE_EXTENSION_REGEX, "");
  return path.posix.basename(isPackageEntry(stem) ? path.posix.dirname(stem) : stem);
}

/**
 * Whether `specifier`, written in `fromFile`, names the deleted module. The file is gone, so
 * the resolver cannot say: a relative specifier is resolved by hand; a non-relative one (an alias)
 * matches when it is the tail of the module's path, so unknown is kept rather than dropped.
 */
function namesDeletedModule(fromFile: string, specifier: string, deleted: string, root: string): boolean {
  const stem = deleted.replace(MODULE_EXTENSION_REGEX, "");
  const targets = new Set([stem, isPackageEntry(stem) ? path.posix.dirname(stem) : stem]);
  if (path.extname(fromFile).toLowerCase() === ".py") return namesDeletedPythonModule(fromFile, specifier, targets, root);
  const target = specifier.replace(MODULE_EXTENSION_REGEX, "");
  if (specifier.startsWith(".")) return targets.has(normalizePath(path.resolve(path.dirname(fromFile), target)));
  // shortcut: a bare package named like the module (`react` vs src/react.ts) is kept as an importer; narrow to the tsconfig aliases when that noise shows up.
  const tail = `/${target.replace(/^[@~#]\//, "")}`;
  return [...targets].some((candidate) => candidate.endsWith(tail));
}

/**
 * Python form of `namesDeletedModule`: `..pkg.mod` climbs one folder per dot after the first, then follows the
 * dotted path. An absolute `pkg.mod` is looked up from the importing file's folder up to the workspace root, as
 * PathResolver resolves it, so `import json` names a deleted `json.py` only on that path, never one elsewhere.
 */
function namesDeletedPythonModule(fromFile: string, specifier: string, targets: ReadonlySet<string>, root: string): boolean {
  const dots = specifier.length - specifier.replace(/^\.+/, "").length;
  const dotted = specifier.slice(dots).split(".").filter(Boolean);
  if (dots > 0) {
    const base = path.resolve(path.dirname(fromFile), ..."../".repeat(dots - 1).split("/"));
    return targets.has(normalizePath(path.resolve(base, ...dotted)));
  }
  let folder = normalizePath(path.dirname(fromFile));
  while (folder === root || folder.startsWith(`${root}/`)) {
    if (targets.has(normalizePath(path.resolve(folder, ...dotted)))) return true;
    const parent = normalizePath(path.dirname(folder));
    if (parent === folder) return false; // a filesystem root: `dirname` no longer climbs
    folder = parent;
  }
  return false;
}

const EMPTY_IMPACT: SymbolImpact = {
  count: 0, partial: false, testDependents: [], consumerFiles: [], coveredFiles: [],
};

function escapeRegExp(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

const PYTHON_CALLERS_LIMITATION = "callers of changed Python methods are matched by name in the files that use the class; a caller that gets the instance from a factory, an alias or getattr may be missing";
const PYTHON_CALLERS_EVIDENCE = "Python callers are matched by the names they write: a caller reached through a factory, an alias or getattr may be missing, and a listed file may call another object.";

/** Whether the change is about members of a Python class: `S.init`, or a moved class `S` whose `S.init` changed. */
function changesPythonMember(comparison: ReviewComparison, errors: BreakingChange[]): boolean {
  return comparison.symbolName.includes(".") || errors.some((change) => change.symbolName.includes("."));
}

const NO_SHAPE: TypeShape = { required: [], all: [] };

function memberName(symbolName: string): string {
  return symbolName.slice(symbolName.lastIndexOf(".") + 1);
}

/**
 * A parameter change breaks the calls to the symbol, not the callers of its callers: those call a
 * function whose own signature did not change. Keeps the direct production dependents (the walk past
 * them stays as impact count and test coverage). Kept whole when a direct dependent holds the symbol as a value (`const f = g`,
 * `register(g)`): its callers then call it with the new signature; or when the dependents are those
 * of a containing class (a method's callers may get the instance from a factory).
 */
function directCallersOnly(impact: SymbolImpact, changes: BreakingChange[]): SymbolImpact {
  const parameterLevel = changes.length > 0 && changes.every((change) => change.type.startsWith("parameter-"));
  if (!parameterLevel || impact.directFiles === undefined || impact.containerScoped || impact.fileScoped
    || impact.references?.some((reference) => reference.direct)) return impact;
  const direct = new Set(impact.directFiles);
  const keep = (files: string[]) => files.filter((file) => direct.has(file));
  return {
    ...impact,
    partial: false,
    // Tests past the direct callers still exercise them: coverage, not consumers to update.
    consumerFiles: keep(impact.consumerFiles),
    coveredFiles: keep(impact.coveredFiles),
  };
}

/** The member a `member-added` change names under its type (`Dependency.type` under `Dependency`), or undefined for the type itself. */
function memberOf(change: BreakingChange, symbolName: string): string | undefined {
  return change.symbolName.startsWith(`${symbolName}.`) ? change.symbolName.slice(symbolName.length + 1) : undefined;
}

const IDENTIFIER = /^[\w$]+$/;

/** Every identifier of masked `code` that `readsMemberAt` reads, and every `d["name"]` key of the unmasked `content`. Linear. */
function namesRead(code: string, content: string): Set<string> {
  const read = new Set<string>();
  for (const hit of code.matchAll(/[\w$]+/g)) {
    if (!read.has(hit[0]) && readsMemberAt(code, hit.index, hit[0].length)) read.add(hit[0]);
  }
  // Read on the unmasked text (masking blanks the key); a key in a comment only adds a re-check.
  for (const key of content.matchAll(/\[\s*(["'\x60])([\w$]+)\1\s*\]/g)) read.add(key[2]);
  return read;
}

/**
 * Whether the identifier at `index` of masked code may read that member of a value (#958): a narrower assignment or parameter, an if-chain or switch, a
 * destructuring, a helper's return all start from a read, and a text scan cannot tell which ones still compile. Only the
 * forms proven to leave the widened type unread do not count: a key written (`name: v`, also an annotation `name?: T`), a
 * member assigned (`d.name = v`), and the `type` keyword of a declaration or import. Bounded: a 16-char look around the hit (160 for a pattern key).
 */
function readsMemberAt(code: string, index: number, length: number): boolean {
  const before = code.slice(Math.max(0, index - 16), index).trimEnd();
  const after = code.slice(index + length, index + length + 16);
  const rest = after.trimStart();
  const accessed = before.endsWith(".");
  if (accessed ? /^=(?!=)/.test(rest) : /^\??:/.test(rest)) {
    // `{ name: alias }` of a pattern reads the member; `{ name: "x" }` of a literal writes it.
    return !accessed && isRenamedPatternKey(code.slice(index + length, index + length + 160));
  }
  // `type Alias =`, `import type {`, `{ type Name }`: a keyword, never a value.
  return accessed || !((rest !== after && /^[\w${]/.test(rest)) || /\b(?:import|export)$/.test(before));
}

/**
 * What follows the `}` of a destructuring pattern: an annotation or `=`, the end of a parameter list (after more parameters
 * or not), or `of`/`in` of a for loop.
 * shortcut: a ternary branch `c ? { k: v } : x` or a default `f(x = { k: v }) {` reads as a pattern (weight 1, the file names
 * the type); a nested pattern is missed, and so is a later parameter whose default holds a parenthesis
 * (`({ kind: k }, h = (a) => a) => k`); parse the file if a gate ever needs exact readers.
 */
const PATTERN_CLOSERS = [/^[:=](?!=)/, /^(?:of|in)\b/, /^(?:,[^(){};]{0,64})?\)\s*(?::[^=;{]{0,32})?(?:=>|\{)/];

/** Text after a key `name`: `: alias` inside a `{ … }` that PATTERN_CLOSERS close. Bounded: 160 chars, no nesting. */
function isRenamedPatternKey(tail: string): boolean {
  // `[^{}]` cannot pass the `}`, so the two steps match exactly what one regex would.
  const pattern = /^\s*:\s*[\w$]+(?![\w$])[^{}]{0,120}\}\s*/.exec(tail);
  if (pattern === null) return false;
  const closer = tail.slice(pattern[0].length);
  return PATTERN_CLOSERS.some((closes) => closes.test(closer));
}

/** Code-unit order for every path and name sort of the review: unlike `localeCompare`, the same on every machine and locale (`B` before `a`; S2871 wants an explicit comparator). */
function byCodeUnit(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isMemberLevelChange(type: BreakingChange["type"]): boolean {
  return type === "member-removed" || type === "member-renamed" || type === "member-type-changed" || type === "member-optional-to-required";
}

/**
 * Whether `content` may build a value of the type `typeName`, so a newly required member breaks it.
 *
 * A value is built where the type is written: an annotation (`: T`, `Promise<T>`), `as T`,
 * `satisfies T`, `implements T`, `extends T`, a type argument (`new Map<K, T>()`, `useState<T>({…})`).
 * Two places only name it: an import or export specifier (`import { type T, … }`) and the type
 * argument of a call that `typesResultOnly` says only types the result (`invoke<T>(…)`). Every other
 * mention counts, so an unrecognized form is never missed; an aliased specifier (`T as U`) counts
 * too, since the alias is not followed.
 */
export function mayBuildType(
  content: string,
  typeName: string,
  typesResultOnly: (callee: string, index: number) => boolean = () => false,
  shape: TypeShape = NO_SHAPE,
): boolean {
  const mentions = [...content.matchAll(new RegExp(String.raw`(?<![\w$])${escapeRegExp(typeName)}(?![\w$])`, "g"))];
  // Naming-only forms are trusted only when no literal in the file could be a T: with no known required member, or any literal that
  // could be one, the file may build the T through the very field or container it names.
  const relax = shape.required.length > 0 && !writesLiteralOf(content, shape);
  return mentions.some((mention) => {
    const end = mention.index + typeName.length;
    const after = content.slice(end).trimStart();
    if (isImportOrExportSpecifier(content, mention.index, after)) return false;
    if (isParameterAnnotation(content, mention.index, end)) return false;
    if (relax && isNamingOnly(content, mention.index, end)) return false;
    const call = typeArgumentCall(content, mention.index, after);
    return !call || !typesResultOnly(call.callee, call.index);
  });
}

/**
 * Mentions that write no T value: the type of a field declared without a value (`dotnet?: T;`), an empty
 * `new Map<K, T>()` kept in a variable, and a Map/Set/Array return type. Callers prove no literal of T exists in the file.
 */
function isNamingOnly(content: string, start: number, end: number): boolean {
  const lineStart = content.lastIndexOf("\n", start) + 1;
  const lineEnd = content.indexOf("\n", end);
  if (FIELD_HEAD.test(content.slice(lineStart, start)) && !/[=({]/.test(content.slice(end, lineEnd < 0 ? undefined : lineEnd))) return true;
  if (isEmptyContainer(content, start)) return true;
  return /\)\s*:\s*(?:Readonly)?(?:Map|Set|Array)<[^()]*$/.test(content.slice(Math.max(0, start - 120), start));
}

/** A field head on its own line: `  dotnet?: `, `readonly projects: Map<string, ` (no `=`, `(` or `{`: not a variable, a parameter default or a function type). */
const FIELD_HEAD = /^\s*(?:(?:readonly|public|private|protected)\s+)*[\w$]+\??\s*:[^=(){}]*$/;

/** `T` inside `const v = new C<…, T>()`: an empty container kept in a variable, whose values come from elsewhere. */
function isEmptyContainer(content: string, index: number): boolean {
  const close = closingAngle(content, index);
  const open = content.lastIndexOf("<", index);
  if (open < 0 || close < 0 || !/^\(\s*\)/.test(content.slice(close + 1).trimStart())) return false;
  const head = content.slice(Math.max(0, open - 120), open);
  const created = /new\s+[\w$.]+\s*$/.exec(head);
  return created !== null && head.slice(0, created.index).trimEnd().endsWith("=");
}

/** The members of a type, from its head declaration: `required` are those a literal must write (the newly required ones left out). */
export interface TypeShape {
  required: readonly string[];
  all: readonly string[];
}

interface LiteralFrame {
  open: string;
  keys: Set<string>;
  spread: boolean;
  /** A computed key: the literal may write any member without naming it. */
  computed: boolean;
}

/** What follows a `}` that closes a destructuring pattern or an import list, not a literal. */
const PATTERN_AFTER = /\s*(?:=(?![=>])|(?:of|in|from)\b)/y;

/**
 * Whether some `{…}` of `content` could be a literal of the type: it writes every required member as a key (`a: 1`, `'a': 1`,
 * shorthand `a`, method `a() {}`); or it spreads a value and writes only members of the type (a spread of a T already has
 * the new member, so only a literal that writes members itself can lack it; an excess key is no T); or it computes a key.
 * Interfaces and function bodies are scanned too: a false hit only keeps the file. One pass; strings and comments skipped (a template's `${}` is not).
 * shortcut: no parser, so a regex literal holding a quote can derail the scan; upgrade with ts-morph if that bites.
 */
function writesLiteralOf(content: string, shape: TypeShape): boolean {
  const scan: LiteralScan = { frames: [], previous: "" };
  for (let index = 0; index < content.length; ) {
    const token = tokenAt(content, index);
    if (token.kind !== "space" && token.kind !== "comment") {
      if (scanToken(scan, content, index, token, shape)) return true;
      scan.previous = token.kind === "word" ? "a" : content[index];
    }
    index = token.end;
  }
  return false;
}

interface LiteralScan {
  frames: LiteralFrame[];
  previous: string;
}

/** Applies one code token to the scan; true when it closes a `{…}` that could be a literal of the type. */
function scanToken(scan: LiteralScan, content: string, index: number, { kind, end }: Token, { required, all }: TypeShape): boolean {
  const top = scan.frames.at(-1);
  const literal = top?.open === "{" ? top : undefined;
  const keyStart = literal !== undefined && (scan.previous === "{" || scan.previous === ",");
  if (keyStart && (kind === "word" || kind === "string") && startsKey(content, end, kind)) {
    literal.keys.add(kind === "string" ? content.slice(index + 1, end - 1) : content.slice(index, end));
  } else if (kind === "spread" && literal) {
    literal.spread = true;
  } else if (kind === "open") {
    if (content[index] === "[" && keyStart) literal.computed = true;
    scan.frames.push({ open: content[index], keys: new Set(), spread: false, computed: false });
  } else if (kind === "close") {
    const frame = scan.frames.pop();
    PATTERN_AFTER.lastIndex = end;
    return frame?.open === "{" && !PATTERN_AFTER.test(content) && couldBeLiteral(frame, required, all);
  }
  return false;
}

interface Token {
  kind: TokenKind;
  end: number;
}

type TokenKind = "space" | "comment" | "string" | "word" | "spread" | "open" | "close" | "other";

/** The token starting at `index` and where it ends. */
function tokenAt(content: string, index: number): Token {
  const char = content[index];
  if (/\s/.test(char)) return { kind: "space", end: index + 1 };
  if (content.startsWith("//", index) || content.startsWith("/*", index)) return { kind: "comment", end: commentEnd(content, index) };
  if (char === "'" || char === '"' || char === "`") return { kind: "string", end: quoteEnd(content, index) };
  if (/[A-Za-z_$]/.test(char)) return { kind: "word", end: identifierEnd(content, index) };
  if (content.startsWith("...", index)) return { kind: "spread", end: index + 3 };
  if ("{([".includes(char)) return { kind: "open", end: index + 1 };
  return { kind: ")]}".includes(char) ? "close" : "other", end: index + 1 };
}

/** Whether what follows a name or a quoted text makes it an object key (`:`, a method's `(`, a shorthand's `,` or `}`). */
function startsKey(content: string, end: number, kind: TokenKind): boolean {
  const rest = content.slice(end, end + 20);
  return kind === "string" ? /^\s*:/.test(rest) : /^\s*(?::(?!:)|\(|,|\})/.test(rest);
}

function couldBeLiteral(frame: LiteralFrame, required: readonly string[], all: readonly string[]): boolean {
  if (frame.computed || required.every((member) => frame.keys.has(member))) return true;
  return frame.spread && frame.keys.size > 0 && [...frame.keys].every((key) => all.includes(key));
}

function commentEnd(content: string, index: number): number {
  const end = content.startsWith("//", index) ? content.indexOf("\n", index) : content.indexOf("*/", index);
  return end < 0 ? content.length : end + 1;
}

/** Index after the quoted text starting at `index` (unterminated: the end of `content`). */
function quoteEnd(content: string, index: number): number {
  for (let position = index + 1; position < content.length; position++) {
    if (content[position] === "\\") position++;
    else if (content[position] === content[index]) return position + 1;
  }
  return content.length;
}

function identifierEnd(content: string, index: number): number {
  let end = index + 1;
  while (end < content.length && /[\w$]/.test(content[end])) end++;
  return end;
}

/** A parameter's head up to its type: `units: `, `readonly u?: Pick<`, `...rest: ` (no `=`: a default value builds). */
const PARAMETER_HEAD = /^\s*(?:(?:public|private|protected|readonly|override)\s+)*(?:\.\.\.)?[\w$]+\??\s*:[^=]*$/;

/**
 * `T` in a declared parameter's type (`function f(units: T)`, `(u?: Pick<T, "a">) =>`, a method or a
 * constructor): the function receives a T, it does not build one (#776). Not when the parameter has a
 * default value (`= {…}`), nor in a function type (`cb: (u: T) => void`): whoever calls `cb` builds the T.
 */
function isParameterAnnotation(content: string, start: number, end: number): boolean {
  const open = enclosingParenthesis(content, start);
  if (open < 0 || !opensParameterList(content, open)) return false;
  return PARAMETER_HEAD.test(content.slice(lastTopLevelComma(content, open, start) + 1, start)) && !hasDefaultValue(content, end);
}

/** Index of the unclosed `(` before `index`, or -1 when an unclosed `{`, `[` or a `;` comes first. */
function enclosingParenthesis(content: string, index: number): number {
  let depth = 0;
  for (let position = index - 1; position >= 0; position--) {
    const char = content[position];
    if (char === ")" || char === "]" || char === "}") depth++;
    else if (char === "(" || char === "[" || char === "{") {
      if (depth === 0) return char === "(" ? position : -1;
      depth--;
    } else if (char === ";" && depth === 0) return -1;
  }
  return -1;
}

/** Whether `(` at `open` starts a declaration's parameters: after a name (`f(`, `method<T>(`) or as an arrow function value, never in a type. */
function opensParameterList(content: string, open: number): boolean {
  const before = content.slice(Math.max(0, open - 200), open).replace(/<[^<>()]*>\s*$/, "").trimEnd();
  if (/(?:^|[^\w$.])[\w$]+$/.test(before)) return true;
  // An arrow function value (`= (u: T) =>`, `f((u: T) =>`); after `:`, `|`, `&` or `<` it is a function type.
  return !/[:|&<]$/.test(before) && /^\s*=>/.test(content.slice(closingParenthesis(content, open) + 1));
}

/** Index of the `)` closing the `(` at `open`, or the end of `content`. */
function closingParenthesis(content: string, open: number): number {
  let depth = 0;
  for (let position = open; position < content.length; position++) {
    if (content[position] === "(") depth++;
    else if (content[position] === ")" && --depth === 0) return position;
  }
  return content.length;
}

/** Index of the last `,` between `open` and `index` outside any bracket, or `open`. */
function lastTopLevelComma(content: string, open: number, index: number): number {
  let depth = 0;
  let comma = open;
  for (let position = open + 1; position < index; position++) {
    const char = content[position];
    if ("([{<".includes(char)) depth++;
    else if (")]}".includes(char) || (char === ">" && content[position - 1] !== "=" && depth > 0)) depth--;
    else if (char === "," && depth === 0) comma = position;
  }
  return comma;
}

/** Whether the parameter whose type goes on at `index` has a default value: a top-level `=` before its `,` or `)`. */
function hasDefaultValue(content: string, index: number): boolean {
  let depth = 0;
  for (let position = index; position < content.length; position++) {
    const char = content[position];
    if ("([{<".includes(char)) depth++;
    else if (char === ">" && content[position - 1] === "=") continue;
    else if (")]}>".includes(char)) {
      if (depth === 0) return false;
      depth--;
    } else if (depth === 0 && char === ",") return false;
    else if (depth === 0 && char === "=") return true;
  }
  return false;
}

/** `T` in `import { A, type T }` or `export { T } from`: not in a tuple `[A, T, B]` nor a type literal. */
function isImportOrExportSpecifier(content: string, index: number, after: string): boolean {
  if (!after.startsWith(",") && !after.startsWith("}")) return false;
  const open = content.lastIndexOf("{", index);
  if (open < 0 || /[;}()[\]<>=:]/.test(content.slice(open + 1, index))) return false;
  // `import {`, `export type {`, or after a default import: `import Api, {`.
  const head = content.slice(Math.max(0, open - 80), open).trimEnd();
  return /(?:^|[^\w$])(?:import|export)(?:\s+type)?$/.test(head) || /(?:^|[^\w$])import\s+[\w$]+\s*,$/.test(head);
}

/** The plain function call whose type argument list holds the mention (`callee<A, T>(`), with its position. */
function typeArgumentCall(content: string, index: number, after: string): { callee: string; index: number } | undefined {
  if (!after.startsWith(">") && !after.startsWith(",")) return undefined;
  let depth = 0;
  let commas = 0;
  let open = -1;
  for (let position = index - 1; position >= 0 && open < 0; position--) {
    const char = content[position];
    if (char === ">") depth++;
    else if (char === "<" && depth > 0) depth--;
    else if (char === "<") open = position;
    else if (char === "," && depth === 0) commas++;
    else if (/[;{}()=]/.test(char)) return undefined;
  }
  const close = closingAngle(content, index);
  if (open < 0 || close < 0 || !content.slice(close + 1).trimStart().startsWith("(")) return undefined;
  // A method (`store.put<T>(`) has no plain callee; a constructor (`new Map<K, T>(`) names a class, not a function.
  const callee = /(?:^|[^\w$.])([\w$]+)\s*$/.exec(content.slice(Math.max(0, open - 80), open));
  return callee ? { callee: callee[1], index: commas } : undefined;
}

/** Index of the `>` closing the type argument list that holds `index`, or -1. */
function closingAngle(content: string, index: number): number {
  let depth = 0;
  for (let position = index; position < content.length; position++) {
    const char = content[position];
    if (char === "<") depth++;
    else if (char === ">" && depth > 0) depth--;
    else if (char === ">") return position;
    else if (/[;{}()=]/.test(char)) return -1;
  }
  return -1;
}

function isConstructor(symbolName: string): boolean {
  return symbolName.endsWith(".constructor");
}

/**
 * Source of a regex matching a call to the symbol up to its opening `(`: `new Class(`
 * or `super(` for a constructor, `name(` otherwise. Type arguments are allowed.
 * ponytail: textual, so an aliased import or a call through a variable is missed;
 * use the call graph's call sites if that ever matters.
 */
export function callPattern(symbolName: string): string {
  const callee = isConstructor(symbolName)
    ? String.raw`(?:\bnew\s+${escapeRegExp(symbolName.slice(0, symbolName.lastIndexOf(".")))}|\bsuper)`
    : String.raw`(?:^|[^\w$])${escapeRegExp(memberName(symbolName))}`;
  return String.raw`${callee}\s*(?:<[^()]{0,512}>\s*)?\(`;
}

/** Fewest arguments a breaking call passes, or undefined when some change breaks every call. */
function argumentsThatBreak(changes: BreakingChange[]): number | undefined {
  let fewest: number | undefined;
  for (const change of changes) {
    if (change.breaksCallsWithArgs === undefined) return undefined;
    fewest = Math.min(fewest ?? Infinity, change.breaksCallsWithArgs);
  }
  return fewest;
}

/** Index just past the string or comment starting at `index`, or `index` when none starts there. */
function skipLiteral(text: string, index: number): number {
  const quote = text[index];
  if (quote === '"' || quote === "'" || quote === "`") {
    let end = index + 1;
    while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
    return end + 1;
  }
  let close: string;
  if (text.startsWith("//", index)) close = "\n";
  else if (text.startsWith("/*", index)) close = "*/";
  else return index;
  const end = text.indexOf(close, index + 2);
  return end === -1 ? text.length : end + close.length;
}

/**
 * Argument count of every `(` of the text, by the index of the `(`, in one linear pass. Any closing bracket pops the
 * innermost open one (untyped), so a mismatch only moves counts towards Infinity. A spread counts as Infinity; a `(`
 * left out (inside a string or comment from the start, or never closed) is read as Infinity: the call is kept.
 */
export function argumentCounts(text: string): Map<number, number> {
  const counts = new Map<number, number>();
  const stack: ArgumentFrame[] = [];
  let index = 0;
  while (index < text.length) {
    const skipped = skipLiteral(text, index);
    if (skipped === index) {
      scanBracket(text, index, stack, counts);
      index++;
    } else {
      markNotEmpty(stack);
      index = skipped;
    }
  }
  return counts;
}

interface ArgumentFrame { open: number; paren: boolean; commas: number; empty: boolean; spread: boolean }

const markNotEmpty = (stack: ArgumentFrame[]): void => {
  const top = stack.at(-1);
  if (top) top.empty = false;
};

/** One non-literal character: opens or closes a frame, or feeds the innermost one. */
function scanBracket(text: string, index: number, stack: ArgumentFrame[], counts: Map<number, number>): void {
  const char = text[index];
  const top = stack.at(-1);
  if (top && text.startsWith("...", index)) top.spread = true;
  if (char === "(" || char === "[" || char === "{") {
    markNotEmpty(stack);
    stack.push({ open: index, paren: char === "(", commas: 0, empty: true, spread: false });
  } else if (char === ")" || char === "]" || char === "}") {
    const frame = stack.pop();
    if (frame?.paren) counts.set(frame.open, frame.spread ? Infinity : frame.commas + Number(!frame.empty));
    markNotEmpty(stack);
  } else if (top) {
    if (char === ",") top.commas++;
    top.empty &&= /\s/.test(char);
  }
}

/** What a limitation line may say about a failure: a bounded, visible reason, never a stack or an absolute path. */
export function limitationReason(error: unknown): string {
  if (error instanceof SpiderError) return visibleText(error.message).slice(0, 200);
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^E[A-Z]+$/.test(code)) return `read failed (${code})`;
  const name = error instanceof Error ? error.name : "";
  return `internal error (${/^\w{1,40}$/.test(name) ? name : "Error"})`;
}

/** Union of two walks; the count is a sum, so a dependent reached through both counts twice. */
function mergeImpacts(left: SymbolImpact, right: SymbolImpact): SymbolImpact {
  const union = (a: string[], b: string[]): string[] => [...new Set([...a, ...b])];
  return {
    ...left,
    count: left.count + right.count,
    partial: left.partial || right.partial,
    testDependents: union(left.testDependents, right.testDependents),
    consumerFiles: union(left.consumerFiles, right.consumerFiles),
    coveredFiles: union(left.coveredFiles, right.coveredFiles),
    references: [...left.references ?? [], ...right.references ?? []],
  };
}

/** Result of walking the dependent graph for one changed symbol. */
interface SymbolImpact {
  references?: ReferenceConsumer[];
  count: number;
  /** The count is an over- or under-estimate; see containerScoped. */
  partial: boolean;
  /** Counted against the containing symbol because members are not tracked. */
  containerScoped?: boolean;
  /** Python: consumers were matched by the names they write, so some may be missing or unaffected. */
  textMatched?: boolean;
  /** Consumer files were found through a Vue component's file-level imports. */
  fileScoped?: boolean;
  testDependents: string[];
  /** Production consumer files found in the walk, workspace-relative. */
  consumerFiles: string[];
  /** Consumer files from which a test file is reachable in the walk. */
  coveredFiles: string[];
  /** Files that depend on the changed symbol itself, not on a dependent of it or on a factory returning it. */
  directFiles?: string[];
}

export function riskForScore(score: number): ReviewRiskLevel {
  if (score >= 80) return "critical";
  if (score >= 50) return "high";
  if (score >= 20) return "medium";
  return "low";
}

export function renderReviewMarkdown(result: ReviewGateResult): string {
  // PR-author text (paths, unit keys, refs): no table break, HTML, code span, link or @mention in the PR comment.
  const safe = (value: string): string => value.replaceAll(/[\r\n|<>]/g, " ").replaceAll("`", "'").replaceAll(/[[\]()!]/g, String.raw`\$&`).replaceAll("@", "@\u200B").trim();
  // The consumer columns are the point of the report: a reviewer needs to see what
  // the change still leaves unchecked, not how widely the contract is used.
  const rows = result.symbols.slice(0, 20).map((symbol) =>
    `| ${safe(symbol.risk)} | ${symbol.score} | ${safe(symbol.filePath)} | ${safe(symbol.name)} | ${symbol.consumers.updated.length} | ${symbol.consumers.covered.length} | ${symbol.consumers.unverified.length} |`,
  );

  const untouched = (symbol: ReviewSymbol): string[] => [...symbol.consumers.covered, ...symbol.consumers.unverified];
  const consumerLine = (symbol: ReviewSymbol, files: string[]): string => `- ${safe(symbol.name)}: ${files.map(safe).join(", ")}`;
  const untouchedConsumers = (symbol: ReviewSymbol): string => consumerLine(symbol, untouched(symbol));
  const compatible = (symbol: ReviewSymbol): boolean => !symbol.breakingChanges.some((change) => change.severity === "error");

  // A non-zero consumer weight means the change breaks call sites, so every
  // untouched consumer is to check — a tested one included. For a compatible
  // change, only the consumers that may handle every member of a widened union weigh.
  const unverified = result.symbols
    .filter((symbol) => symbol.scoreFactors.unverifiedConsumers > 0)
    .slice(0, 10)
    .map((symbol) => compatible(symbol) && symbol.exhaustiveConsumers
      ? consumerLine(symbol, untouched(symbol).filter((file) => symbol.exhaustiveConsumers?.includes(file)))
      : untouchedConsumers(symbol));

  // A return-type-only change charges no consumer, yet any of them may use the
  // returned value in a way the new type no longer supports (#530).
  const returnTypeConsumers = result.symbols
    .filter((symbol) => symbol.scoreFactors.unverifiedConsumers === 0
      && symbol.consumers.covered.length + symbol.consumers.unverified.length > 0
      && symbol.breakingChanges.some((change) => change.type === "return-type-changed"))
    .slice(0, 10)
    .map(untouchedConsumers);

  // A compatible change breaks no call site, yet its consumers and their tests are the ones to re-run (#546).
  const compatibleConsumers = result.symbols
    .filter((symbol) => compatible(symbol) && untouched(symbol).length > 0)
    .slice(0, 10)
    .map(untouchedConsumers);

  const moved = result.symbols
    .flatMap((symbol) => symbol.evidence.filter((item) => item.kind === "moved").map((item) => `- ${safe(item.detail)}`))
    .slice(0, 20);

  const impactEvidence = result.symbols
    .flatMap((symbol) => symbol.evidence.filter((item) => item.kind === "impact").map((item) => `- ${safe(item.detail)}`))
    .slice(0, 20);

  const cycles = result.cycles.slice(0, 10).map((cycle) => `- ${cycle.classification}: ${cycle.files.map(safe).join(" <-> ")}`);

  return [
    "<!-- graph-it-review-gate -->",
    `## Graph-It Review Gate: ${result.risk.toUpperCase()} (${result.score}/100)`,
    "",
    `Changed files: ${result.changedFiles.length}. ${result.isPartial ? "Partial analysis; see limitations." : "Complete within configured limits."}`,
    "",
    "| Risk | Score | File | Symbol | Updated | Covered | Unverified |",
    "| --- | ---: | --- | --- | ---: | ---: | ---: |",
    ...(rows.length > 0 ? rows : ["| low | 0 | — | No breaking signatures detected | 0 | 0 | 0 |"]),
    ...(unverified.length > 0 ? ["", "### Consumers to check", ...unverified] : []),
    ...(returnTypeConsumers.length > 0
      ? ["", "### Return type changed: consumers to re-check", "Compatibility of each use of the returned value is not checked; these consumers are potentially, not provably, broken.", ...returnTypeConsumers]
      : []),
    ...(compatibleConsumers.length > 0 ? ["", "### Compatible change: consumers to re-check", ...compatibleConsumers] : []),
    ...(moved.length > 0 ? ["", "### Moved symbols", ...moved] : []),
    ...(impactEvidence.length > 0 ? ["", "### Impact evidence", ...impactEvidence] : []),
    ...(cycles.length > 0 ? ["", "### Import cycles", ...cycles] : []),
    ...(result.architecture ? renderArchitectureMarkdown(result.architecture, safe) : []),
    ...(result.structure ? renderStructureMarkdown(result.structure, safe) : []),
    ...(result.limitations.length > 0 ? ["", "### Limitations", ...result.limitations.map((item) => `- ${safe(item)}`)] : []),
  ].join("\n");
}
