/**
 * MCP (Model Context Protocol) Types
 *
 * Defines the message protocol between MCP server, worker host, and worker thread.
 * Also includes response types with enriched metadata for LLM consumption.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import * as fs from "node:fs";
import * as nodePath from "node:path";
import { z } from "zod/v4";
import { COMMUNITY_MODES } from "../shared/graph-types";
import type { CycleKind, CycleScope, UnownedReason } from "../shared/cycleUtils";
import {
  DEFAULT_SEQUENCE_DEPTH, DEFAULT_SEQUENCE_MESSAGES, defaultDiagramFile, DIAGRAM_FORMATS, DIAGRAM_THEMES, DIAGRAM_VIEWS, diagramLevel, MAX_FLOW_STEPS, MAX_SEQUENCE_MESSAGES,
} from "../analyzer/diagram/diagramStyle";
import type { Dependency, DependencyType } from "../analyzer/types";
import type { ReviewGateResult } from "../analyzer/ReviewGateAnalyzer";
import { DEAD_CODE_CONFIDENCES, type DeadCodeConfidence, type UnusedSymbol } from "../analyzer/deadcode/deadCodeConfidence";
import type { OutOfRootReport } from "../analyzer/utils/workspaceBoundary";
import type { FilesOutsideProjects } from "../analyzer/utils/filesOutsideProjects";
import type { UnresolvedImportsField } from "../analyzer/utils/unresolvedImports";
import { parseToolParams } from "./paramIssues";
import { closestPathsHint } from "../analyzer/utils/SymbolLookup";
import {
  getRelativePath as _getRelativePath,
  normalizePath,
} from "../shared/path";
import {
  isPathWithinRoot as _isPathWithinRoot,
  isPathWithinRootCanonical as _isPathWithinRootCanonical,
  validateWorkspacePath,
} from "../shared/pathSecurity";

// ============================================================================
// Versions
// ============================================================================

/** Response-envelope format version (`metadata.toolVersion`), not the package version: bump it when that format changes. */
export const MCP_TOOL_VERSION = "1.1.0";

/** Package version reported as `serverInfo.version`; esbuild `define` stamps it at build time (CI sets it from the tag). */
export const MCP_SERVER_VERSION = process.env.CLI_VERSION ?? "0.0.0-dev";

// ============================================================================
// Worker Message Protocol
// ============================================================================

/**
 * Message sent from McpWorkerHost to McpWorker
 */
export type McpWorkerMessage =
  | { type: "init"; config: McpWorkerConfig }
  | { type: "invoke"; requestId: string; tool: McpToolName; params: unknown }
  | { type: "cancel"; requestId: string }
  | { type: "shutdown" };

/**
 * Configuration for the MCP Worker
 */
export interface McpWorkerConfig {
  rootDir: string;
  tsConfigPath?: string;
  /**
   * Path to the VS Code extension directory.
   * Required for WASM parser initialization (locating .wasm files in dist/).
   * The MCP server defaults to the installed package root when running standalone.
   *
   * Example: context.extensionPath from VS Code extension activation
   *
   * @see Requirements 5.3 - Support Electron Environment
   */
  extensionPath?: string;
  excludeNodeModules: boolean;
  maxDepth: number;
  /**
   * Restore and persist the indexes in `<rootDir>/.graph-it/cache/`, shared with
   * the CLI and the VS Code extension so whichever starts first indexes for all.
   */
  shareIndexCache?: boolean;
}

/**
 * Response sent from McpWorker to McpWorkerHost
 */
export type McpWorkerResponse =
  | { type: "ready"; warmupDuration: number; indexedFiles: number }
  | {
      type: "result";
      requestId: string;
      data: unknown;
      executionTimeMs: number;
    }
  | { type: "error"; requestId: string; error: string; code?: string }
  /** handleInit failed: the host rejects start() at once instead of waiting for the warmup timeout. */
  | { type: "init-error"; error: string }
  | {
      type: "warmup-progress";
      processed: number;
      total: number;
      currentFile?: string;
    }
  | {
      type: "file-invalidated";
      filePath: string;
      event: "change" | "add" | "unlink";
    };

// ============================================================================
// Tool Names
// ============================================================================

export type McpToolName =
  | "set_workspace" // NEW: Set workspace directory dynamically
  | "graph_context"
  | "analyze_dependencies"
  | "crawl_dependency_graph"
  | "find_referencing_files"
  | "verify_dependency_usage" // NEW: Verify if a dependency is actually used
  | "resolve_module_path"
  | "get_index_status"
  | "invalidate_files"
  | "rebuild_index"
  | "get_symbol_graph"
  | "find_unused_symbols"
  | "trace_function_execution"
  | "analyze_breaking_changes" // NEW: Detect breaking changes
  | "review_pr" // Deterministic local Git diff review
  | "get_impact_analysis" // NEW: Full impact analysis
  | "generate_codemap" // NEW: Full codemap generation for a single file
  | "query_call_graph" // NEW: Cross-file call graph query (callers/callees via SQLite)
  | "scan_dead_code" // NEW: Workspace-wide dead code scan
  | "query_natural_language" // Natural language query over the call graph
  | "generate_wiki" // Generate markdown wiki from call graph
  | "explore_architecture" // Grouped architecture summary, group boundary, edge evidence
  | "check_architecture" // Declared architecture rules checked against the imports
  | "find_decorators" // TS/JS decorator applications from the call graph index
  | "export_architecture_diagram"; // Static architecture diagram as SVG or HTML

// ============================================================================
// Zod Schemas for Tool Parameters
// ============================================================================

/**
 * Common format parameter for output formatting
 * - 'json': Standard JSON format (default)
 * - 'toon': Token-Oriented Object Notation (compact format for large datasets)
 */
export const OutputFormatSchema = z
  .enum(["json", "toon"])
  .default("json")
  .describe(
    "Output format: 'json' (default) or 'toon' (Token-Oriented Object Notation for reduced token usage)",
  );
export type OutputFormat = z.infer<typeof OutputFormatSchema>;

// ============================================================================
// Payload Size Limits (Performance & Security)
// ============================================================================

/**
 * Maximum allowed sizes for various payload types to prevent memory exhaustion
 * and DoS attacks while supporting legitimate use cases.
 */
export const PAYLOAD_LIMITS = {
  /** File paths (1 KB = ~200 chars, covers deeply nested paths) */
  FILE_PATH: 1024,
  /** Symbol names (500 bytes, covers reasonable function/class names) */
  SYMBOL_NAME: 500,
  /** File content (1 MB = ~40K lines of code, covers large source files) */
  FILE_CONTENT: 1024 * 1024,
  /** Generic strings (10 KB, general purpose limit) */
  GENERIC_STRING: 10 * 1024,
} as const;

/**
 * Reusable Zod schema for file paths with size validation
 */
export const FilePathSchema = z
  .string()
  .max(
    PAYLOAD_LIMITS.FILE_PATH,
    `File path exceeds maximum length of ${PAYLOAD_LIMITS.FILE_PATH} bytes`,
  )
  .refine((val) => !val.includes("\0"), "File path contains null bytes");

/**
 * Reusable Zod schema for symbol names with size validation
 */
export const SymbolNameSchema = z
  .string()
  .max(
    PAYLOAD_LIMITS.SYMBOL_NAME,
    `Symbol name exceeds maximum length of ${PAYLOAD_LIMITS.SYMBOL_NAME} bytes`,
  )
  .refine((val) => !val.includes("\0"), "Symbol name contains null bytes");

/**
 * Reusable Zod schema for file content with size validation
 */
export const FileContentSchema = z
  .string()
  .max(
    PAYLOAD_LIMITS.FILE_CONTENT,
    `File content exceeds maximum size of ${PAYLOAD_LIMITS.FILE_CONTENT} bytes (~1 MB)`,
  )
  .refine((val) => !val.includes("\0"), "File content contains null bytes");

/**
 * Reusable Zod schema for generic strings with size validation
 */
export const GenericStringSchema = z
  .string()
  .max(
    PAYLOAD_LIMITS.GENERIC_STRING,
    `String exceeds maximum length of ${PAYLOAD_LIMITS.GENERIC_STRING} bytes`,
  )
  .refine((val) => !val.includes("\0"), "String contains null bytes");

/**
 * Pagination limits for MCP tools
 * Prevents excessive memory usage and response sizes. MAX_LIMIT bounds one page only:
 * offset reads the rest, so no result is lost.
 */
export const PAGINATION_LIMITS = {
  /** Maximum number of items per page */
  MAX_LIMIT: 10000,
  /** Maximum offset value */
  MAX_OFFSET: 100000,
  /** Default limit if not specified */
  DEFAULT_LIMIT: 1000,
} as const;

// ============================================================================
// GraphData Schemas (F2: hub-score-visual)
// ============================================================================

/**
 * Zod schema for per-node visual/structural metadata.
 * Validates hubScore in [0, 1], optional loc (positive int), optional fileExtension string.
 */
export const GraphNodeMetadataSchema = z.object({
  hubScore: z
    .number()
    .min(0, "hubScore must be >= 0")
    .max(1, "hubScore must be <= 1"),
  loc: z.number().int().positive().optional(),
  fileExtension: z.string().optional(),
  communityId: z.number().int().min(0).optional(), // 0 = no domain, 1+ = cluster
  communityKey: z.string().optional(),
});
export type GraphNodeMetadataSchemaType = z.infer<typeof GraphNodeMetadataSchema>;

/**
 * Zod schema for a graph edge (source → target with optional relationType).
 */
export const GraphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  relationType: z.enum(["dependency", "call", "reference", "containment"]).optional(),
});

/**
 * Zod schema for GraphData — validates the full graph payload including
 * the optional F2 nodeMetadata field.
 */
export const GraphDataSchema = z.object({
  nodes: z.array(z.string()),
  edges: z.array(GraphEdgeSchema),
  nodeLabels: z.record(z.string(), z.string()).optional(),
  parentCounts: z.record(z.string(), z.number()).optional(),
  unusedEdges: z.array(z.string()).optional(),
  nodeMetadata: z.record(z.string(), GraphNodeMetadataSchema).optional(),
});
export type GraphDataSchemaType = z.infer<typeof GraphDataSchema>;

export const SetWorkspaceParamsSchema = z.object({
  workspacePath: FilePathSchema.describe(
    "Absolute path to the project/workspace directory to analyze",
  ),
  tsConfigPath: FilePathSchema.optional().describe(
    "Optional path to tsconfig.json for path alias resolution. Omitted: kept when the same workspace is selected again, otherwise each file uses its nearest tsconfig.json",
  ),
  excludeNodeModules: z
    .boolean()
    .optional()
    .describe("Whether to exclude node_modules (default: true)"),
  maxDepth: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe("Maximum crawl depth (default: 50, min: 1, max: 100)"),
}).strict();
export type SetWorkspaceParams = z.infer<typeof SetWorkspaceParamsSchema>;

export const AnalyzeDependenciesParamsSchema = z.object({
  filePath: FilePathSchema.describe("Workspace-relative or absolute path to the file to analyze"),
}).strict();
export type AnalyzeDependenciesParams = z.infer<
  typeof AnalyzeDependenciesParamsSchema
>;

// Same bounds and default as graph_context, plus 0 for no limit. A cut result
// reports `truncated`, `omitted` counts and a `nextOffset` for the rest.
const GraphToolTokenBudgetSchema = z
  .union([z.literal(0), z.number().int().min(500).max(16000)])
  .default(4000)
  .optional()
  .describe(
    "Maximum output size in tokens (default: 4000, 500-16000, or 0 for no limit). " +
      "A larger result is cut and reports truncated=true, omitted counts and nextOffset; " +
      "pass nextOffset as offset to read the rest.",
  );

const GraphToolOffsetSchema = z
  .number()
  .int()
  .min(0)
  .max(PAGINATION_LIMITS.MAX_OFFSET)
  .optional()
  .describe("Items to skip, usually the nextOffset of the previous response (default: 0)");

export const CrawlDependencyGraphParamsSchema = z.object({
  entryFile: FilePathSchema.describe("Workspace-relative or absolute path to the entry file"),
  maxDepth: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Maximum depth to crawl (default: from config, min: 1, max: 100)",
    ),
  limit: z
    .number()
    .min(1)
    .max(PAGINATION_LIMITS.MAX_LIMIT)
    .optional()
    .describe(
      `Maximum number of nodes to return (for pagination, max: ${PAGINATION_LIMITS.MAX_LIMIT})`,
    ),
  offset: z
    .number()
    .min(0)
    .max(PAGINATION_LIMITS.MAX_OFFSET)
    .optional()
    .describe(
      `Number of nodes to skip (for pagination, max: ${PAGINATION_LIMITS.MAX_OFFSET})`,
    ),
  onlyUsed: z
    .boolean()
    .optional()
    .describe(
      "If true, only returns edges where symbols are actually used (requires AST analysis, slower)",
    ),
  communityMode: z
    .enum(COMMUNITY_MODES)
    .optional()
    .describe(
      "How nodes are grouped into communityId/communityKey: 'path' (default) by folder, " +
        "'louvain' by import structure (deterministic Louvain over the crawled graph)",
    ),
  tokenBudget: GraphToolTokenBudgetSchema,
}).strict();
export type CrawlDependencyGraphParams = z.infer<
  typeof CrawlDependencyGraphParamsSchema
>;

export const FindReferencingFilesParamsSchema = z.object({
  targetPath: FilePathSchema.describe(
    "Workspace-relative or absolute path to the file to find references for",
  ),
}).strict();
export type FindReferencingFilesParams = z.infer<
  typeof FindReferencingFilesParamsSchema
>;

export const VerifyDependencyUsageParamsSchema = z.object({
  sourceFile: FilePathSchema.describe(
    "Workspace-relative or absolute path to the source file (the one importing using symbols)",
  ),
  targetFile: FilePathSchema.describe(
    "Workspace-relative or absolute path to the target file (the one providing symbols)",
  ),
}).strict();
export type VerifyDependencyUsageParams = z.infer<
  typeof VerifyDependencyUsageParamsSchema
>;

export const ResolveModulePathParamsSchema = z.object({
  fromFile: FilePathSchema.describe(
    "Workspace-relative or absolute path of the file containing the import",
  ),
  moduleSpecifier: GenericStringSchema.describe(
    'The module specifier to resolve (e.g., "./utils", "@/components/Button")',
  ),
}).strict();
export type ResolveModulePathParams = z.infer<
  typeof ResolveModulePathParamsSchema
>;

export const GetIndexStatusParamsSchema = z.object({}).strict();
export type GetIndexStatusParams = z.infer<typeof GetIndexStatusParamsSchema>;

/**
 * Paths one invalidate_files call accepts (MCP and LM tool). Bounds the request payload only:
 * more files can be sent in several calls, and rebuild_index refreshes the whole workspace.
 */
export const INVALIDATE_FILES_MAX = 10_000;

export const InvalidateFilesParamsSchema = z.object({
  filePaths: z
    .array(FilePathSchema)
    .max(INVALIDATE_FILES_MAX)
    .describe(
      `Array of file paths, workspace-relative or absolute, to invalidate from the cache (max: ${INVALIDATE_FILES_MAX} per call; use rebuild_index for the whole workspace). Needed only for edits the file watcher missed: it invalidates changed files on its own.`,
    ),
}).strict();
export type InvalidateFilesParams = z.infer<typeof InvalidateFilesParamsSchema>;

export const RebuildIndexParamsSchema = z.object({}).strict();
export type RebuildIndexParams = z.infer<typeof RebuildIndexParamsSchema>;

export const GetSymbolGraphParamsSchema = z.object({
  filePath: FilePathSchema.describe(
    "Workspace-relative or absolute path to the file to analyze for symbols",
  ),
}).strict();
export type GetSymbolGraphParams = z.infer<typeof GetSymbolGraphParamsSchema>;

const MinConfidenceSchema = z
  .enum(DEAD_CODE_CONFIDENCES)
  .optional()
  .describe(
    "Lowest confidence listed (default: high). high: the file is imported, no importer uses the export and no other " +
      "evidence of use was found: a deletion candidate. " + "medium: only tests use it, a computed import may reach it, a decorator may register it, its name is written again in its file (or, in Rust, in another file), or it sits in a test file. low: nothing " +
      "imports the file (entry point by convention, script, config), review only. Unlisted items are counted in byConfidence.",
  );

export const FindUnusedSymbolsParamsSchema = z.object({
  filePath: FilePathSchema.describe(
    "Workspace-relative or absolute path to the file to check for unused exported symbols",
  ),
  minConfidence: MinConfidenceSchema,
}).strict();
export type FindUnusedSymbolsParams = z.infer<
  typeof FindUnusedSymbolsParamsSchema
>;

export const TraceFunctionExecutionParamsSchema = z.object({
  filePath: FilePathSchema.describe(
    "Workspace-relative or absolute path to the file containing the root symbol",
  ),
  symbolName: SymbolNameSchema.describe(
    "Name of the root symbol to trace from",
  ),
  maxDepth: z
    .number()
    .min(1)
    .max(100)
    .optional()
    .describe(
      "Maximum depth to trace the call chain (default: 10, min: 1, max: 100)",
    ),
  symbolId: SymbolNameSchema.optional().describe(
    "C# files only: exact node id taken from a previous result or candidate (valid for the current index only, since ids embed the line). Narrows symbolName to that node; on any other file the call is an error.",
  ),
  startLine: z
    .number()
    .int()
    .min(1, "startLine is 1-based (the editor line): the first line is 1")
    .optional()
    .describe(
      "C# files only: declaration line of the symbol, 1-based (the editor line). Selects one of several same-name symbols such as the overloads of a method; on any other file the call is an error.",
    ),
}).strict();
export type TraceFunctionExecutionParams = z.infer<
  typeof TraceFunctionExecutionParamsSchema
>;

// NEW: Schema for analyze_breaking_changes
export const AnalyzeBreakingChangesParamsSchema = z.object({
  filePath: FilePathSchema.describe("Workspace-relative or absolute path to the file to analyze"),
  symbolName: SymbolNameSchema.optional().describe(
    "Optional: Only analyze changes to this specific symbol",
  ),
  oldContent: FileContentSchema.describe("The old version of the file content"),
  newContent: FileContentSchema.optional().describe(
    "The new version of the file content (if not provided, reads current file)",
  ),
}).strict();
export type AnalyzeBreakingChangesParams = z.infer<
  typeof AnalyzeBreakingChangesParamsSchema
>;

export const ReviewPrParamsSchema = z.object({
  baseRef: GenericStringSchema.describe("Git base ref to compare against, for example origin/main"),
  headRef: GenericStringSchema.optional().describe("Optional Git head ref; defaults to the checked-out worktree"),
  maxFiles: z.number().int().min(1).optional().describe("Optional cap on changed files analysed (default: 200, no upper bound)"),
  maxDepth: z.number().int().min(1).max(10).optional(),
}).strict();
export type ReviewPrParams = z.infer<typeof ReviewPrParamsSchema>;

// NEW: Schema for get_impact_analysis
export const GetImpactAnalysisParamsSchema = z.object({
  filePath: FilePathSchema.describe("Workspace-relative or absolute path to the file being modified"),
  symbolName: SymbolNameSchema.describe("Name of the symbol being modified"),
  includeTransitive: z
    .boolean()
    .optional()
    .describe("Include transitive dependents (default: false)"),
  maxDepth: z
    .number()
    .min(1)
    .max(20)
    .optional()
    .describe(
      "Maximum depth for transitive analysis (default: 3, min: 1, max: 20)",
    ),
  symbolId: SymbolNameSchema.optional().describe(
    "C# files only: exact node id taken from a previous result or candidate (valid for the current index only, since ids embed the line). Narrows symbolName to that node; on any other file the call is an error.",
  ),
  startLine: z
    .number()
    .int()
    .min(1, "startLine is 1-based (the editor line): the first line is 1")
    .optional()
    .describe(
      "C# files only: declaration line of the symbol, 1-based (the editor line). Selects one of several same-name symbols such as the overloads of a method; on any other file the call is an error.",
    ),
}).strict();
export type GetImpactAnalysisParams = z.infer<
  typeof GetImpactAnalysisParamsSchema
>;

// Schema for `graph-it explain` (intra-file call hierarchy)
export const AnalyzeFileLogicParamsSchema = z.object({
  filePath: FilePathSchema.describe("Workspace-relative or absolute path to the file to analyze"),
  includeExternal: z
    .boolean()
    .optional()
    .describe("Include calls to external modules (default: false)"),
}).strict();
export type AnalyzeFileLogicParams = z.infer<
  typeof AnalyzeFileLogicParamsSchema
>;

// NEW: Schema for generate_codemap (comprehensive file codemap)
export const GenerateCodemapParamsSchema = z.object({
  filePath: FilePathSchema.describe("Workspace-relative or absolute path to the file to generate a codemap for"),
}).strict();
export type GenerateCodemapParams = z.infer<
  typeof GenerateCodemapParamsSchema
>;

// NEW: Schema for query_call_graph (cross-file call graph query)
export const QueryCallGraphParamsSchema = z.object({
  filePath: FilePathSchema.describe(
    "Workspace-relative or absolute path to the file containing the target symbol.",
  ),
  symbolName: SymbolNameSchema.describe(
    "Name of the symbol to query (function, class, method). A bare name shared by several symbols in the file returns reason='ambiguous' with candidates; qualified names such as 'Class.method' are not supported.",
  ),
  symbolId: SymbolNameSchema.optional().describe(
    "Exact node id taken from a previous result or candidate (valid for the current index only, since ids embed the line). Narrows symbolName to that node; a stale id returns reason='stale_selector'.",
  ),
  startLine: z
    .number()
    .int()
    .min(1, "startLine is 1-based (the editor line): the first line is 1")
    .optional()
    .describe(
      "Declaration line of the symbol, 1-based (the editor line) like 'startLine' in results and candidates. Selects one of several same-name symbols.",
    ),
  direction: z
    .enum(["callers", "callees", "both"])
    .optional()
    .describe("Direction of traversal: 'callers', 'callees', or 'both' (default: 'both')"),
  depth: z
    .number()
    .min(1)
    .max(10)
    .optional()
    .describe("Maximum BFS traversal depth (default: 2, min: 1, max: 10)"),
  relationTypes: z
    .array(z.enum(["CALLS", "INHERITS", "IMPLEMENTS", "USES", "REFERENCES"]))
    .optional()
    .describe("Filter by relation types (default: CALLS, INHERITS, IMPLEMENTS and REFERENCES; USES is added with includeTypeOnly)"),
  includeTypeOnly: z
    .boolean()
    .optional()
    .describe(
      "Also include USES edges (type-only references such as interfaces and type aliases). Default is false. Ignored when relationTypes is set.",
    ),
  offset: GraphToolOffsetSchema,
  tokenBudget: GraphToolTokenBudgetSchema,
}).strict();
export type QueryCallGraphParams = z.infer<
  typeof QueryCallGraphParamsSchema
>;

// NEW: Schema for query_natural_language (natural language query over call graph)
export const QueryNaturalLanguageParamsSchema = z.object({
  question: z
    .string()
    .max(1024)
    .describe("Natural language question about the codebase"),
  depth: z
    .number()
    .int()
    .min(1)
    .max(5)
    .default(2)
    .optional()
    .describe("BFS traversal depth from seed nodes (default: 2, min: 1, max: 5)"),
  tokenBudget: z
    .number()
    .int()
    .min(500)
    .max(16000)
    .default(4000)
    .optional()
    .describe("Maximum token budget for the output subgraph (default: 4000)"),
  fileFilter: z
    .string()
    .max(256)
    .optional()
    .describe("Workspace-relative glob restricting the search (e.g. 'src/analyzer/**'); a glob matching no indexed file is an error"),
}).strict();

/** What the worker receives: the server derives outputFormat from response_format. */
const QueryNaturalLanguageWorkerParamsSchema = QueryNaturalLanguageParamsSchema.extend({
  outputFormat: z.enum(["toon", "json"]).optional(),
});
export type QueryNaturalLanguageParams = z.infer<typeof QueryNaturalLanguageWorkerParamsSchema>;

const GraphContextSeedSchema = z.object({
  id: GenericStringSchema.refine(value => value.trim().length > 0, "Seed ID must not be empty").optional(),
  filePath: FilePathSchema.refine(value => value.trim().length > 0, "Seed file path must not be empty").optional(),
  symbolName: SymbolNameSchema.refine(value => value.trim().length > 0, "Seed symbol name must not be empty").optional(),
  label: GenericStringSchema.refine(value => value.trim().length > 0, "Seed label must not be empty").optional(),
}).refine(
  seed => seed.id !== undefined
    || seed.filePath !== undefined
    || seed.symbolName !== undefined
    || seed.label !== undefined,
  "A seed must contain an id, filePath, symbolName, or label",
);

const GraphContextRelationSchema = z.enum([
  "CONTAINS",
  "IMPORTS",
  "CALLS",
  "INHERITS",
  "IMPLEMENTS",
  "USES",
  "TESTED_BY",
  "IMPACTED_BY",
  "BELONGS_TO",
  "REFERENCES",
  "EXPLAINS",
  "DOCUMENTS",
]);

/** graph_context parameters before the default mode: the MCP server extends it with response_format. */
export const GraphContextParamsObject = z.object({
  question: z.string().max(1024).optional(),
  seeds: z.array(GraphContextSeedSchema).max(500).optional(),
  mode: z.enum(["search", "neighbors", "path", "impact", "refactor", "overview"]).optional(),
  from: GraphContextSeedSchema.optional(),
  to: GraphContextSeedSchema.optional(),
  relations: z.array(GraphContextRelationSchema)
    .max(12)
    .refine(relations => new Set(relations).size === relations.length, "Relations must be unique")
    .optional(),
  scope: z.string().max(256).optional(),
  depth: z.number().int().min(1).max(5).optional(),
  maxNodes: z.number().int().min(1).max(500).optional(),
  tokenBudget: z.number().int().min(500).max(16000).optional(),
  directed: z.boolean().optional(),
  cursor: z.string().min(1).max(4096).optional(),
  detail: z.enum(["compact", "standard", "full"]).optional(),
}).strict().superRefine((params, context) => {
  const hasQuestion = params.question !== undefined && params.question.trim().length > 0;
  const hasSeeds = (params.seeds?.length ?? 0) > 0;
  const hasFrom = params.from !== undefined;
  const hasTo = params.to !== undefined;

  if (hasFrom !== hasTo) {
    context.addIssue({
      code: "custom",
      message: "Both from and to are required for a path request",
    });
  }
  if (params.mode === "path" && !(hasFrom && hasTo)) {
    context.addIssue({
      code: "custom",
      message: "Path mode requires both from and to",
    });
  }
  if (params.mode !== undefined && params.mode !== "path" && (hasFrom || hasTo)) {
    context.addIssue({
      code: "custom",
      message: "from and to are only valid in path mode",
    });
  }
  if (params.mode === undefined && hasFrom && hasTo && (hasQuestion || hasSeeds)) {
    context.addIssue({
      code: "custom",
      message: "Set mode to path when combining endpoints with a question or seeds",
    });
  }
  if (!hasQuestion && !hasSeeds && !(hasFrom && hasTo)) {
    context.addIssue({
      code: "custom",
      message: "Provide a question, at least one seed, or both from and to",
    });
  }
});

export const GraphContextParamsSchema = GraphContextParamsObject.transform(params => {
  const hasQuestion = params.question !== undefined && params.question.trim().length > 0;
  const hasSeeds = (params.seeds?.length ?? 0) > 0;
  const hasEndpoints = params.from !== undefined && params.to !== undefined;
  if (params.mode === undefined && !hasQuestion && !hasSeeds && hasEndpoints) {
    return { ...params, mode: "path" as const };
  }
  return params;
});
export type GraphContextParams = z.infer<typeof GraphContextParamsSchema>;

// Schema for generate_wiki
export const GenerateWikiParamsSchema = z.object({
  outputDir: FilePathSchema.optional()
    .refine((value) => value === undefined || !nodePath.isAbsolute(value), "Output directory must be relative to the workspace")
    .describe("Workspace-relative output directory for wiki files (default: wiki)"),
  topHubsLimit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Number of top hub files to list (max: 50, default: 10)"),
  scope: FilePathSchema.optional()
    .refine((value) => value === undefined || !nodePath.isAbsolute(value), "Scope must be relative to the workspace")
    .describe("Relative path within workspace to restrict wiki to (e.g. 'src/'; default: the whole workspace)"),
  exclude: z.array(GenericStringSchema).max(100).optional()
    .describe("Relative glob-like patterns to exclude (e.g. ['tests/**', '**/*.test.ts']); omitted: tests/, dist/, *.test.ts and the other default exclusions"),
}).strict();
export type GenerateWikiParams = z.infer<typeof GenerateWikiParamsSchema>;

const GroupRefSchema = z
  .union([z.number().int().min(0), z.string().min(1).max(256)])
  .describe("Numeric group id from a previous response, or a group key (e.g. 'analyzer') or label as a string; 0 or 'unassigned' for files without a group");

export const ExploreArchitectureParamsSchema = z.object({
  communityMode: z
    .enum(COMMUNITY_MODES)
    .optional()
    .describe("How files are grouped: 'path' (default) by folder domain, 'louvain' by import structure"),
  maxFiles: z
    .number()
    .int()
    .min(1)
    .max(PAGINATION_LIMITS.MAX_OFFSET)
    .optional()
    .describe("Analyse only the first maxFiles source files, like graph-it architecture --maxFiles (default: all)"),
  level: z
    .enum(["groups", "units"])
    .optional()
    .describe("groups (default): folder or Louvain groups; units: the declared elements of graphit.architecture.json, else the detected projects (a top-level folder for files outside every project), with their layers, roles and role evidence, unit edges (down, upward, cycle) with their rules, and cycles, like graph-it architecture --level units"),
  folder: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("communityMode 'path' only: walk down one level, below this unit key (from level units) or group key; groups are then its sub-folders plus its own files (key = folder), nestedGroups those holding sub-folders; group, from and to then name groups of this level"),
  view: z
    .enum(["matrix", "coupling"])
    .optional()
    .describe("A view of the whole level (units with level units, a folder's groups with folder, else the groups). matrix: the dependency structure matrix: rows ordered by layer with each cycle's rows together, non-zero cells (row imports column, diagonal = pairs inside) paged by offset/limit, per-row Ce/Ca/instability with their formula, cycles and totals of every cell, like graph-it architecture --matrix. coupling: coupledPairs (two rows, aToB + bToA file pairs, mutual, heaviest first) and bridgingFiles (files whose import pairs cross into 2 or more other rows, with their links), each with up to 3 evidence file pairs and the formulas, both paged by offset/limit, like graph-it architecture --coupling"),
  group: GroupRefSchema.optional().describe("Return this group's files and its incoming / outgoing group edges"),
  from: GroupRefSchema.optional().describe("Source group of the edge whose file pairs to return (requires to); with level units, a unit key such as 'apps/web', 'scripts' or a declared element name"),
  to: GroupRefSchema.optional().describe("Target group of the edge whose file pairs to return (requires from); with level units, a unit key"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe("Items per page: groups and group edges, a group's files and its incoming and outgoing edges, or file pairs (default: 50)"),
  offset: GraphToolOffsetSchema,
  revision: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe("context.revision of the response the group ids or offset come from; the call fails if the architecture has changed since"),
}).strict().superRefine((params, context) => {
  if ((params.from === undefined) !== (params.to === undefined)) {
    context.addIssue({ code: "custom", message: "Both from and to are required for edge evidence" });
  }
  if (params.group !== undefined && params.from !== undefined) {
    context.addIssue({ code: "custom", message: "Pass either group or from and to, not both" });
  }
  if (params.level === "units" && params.group !== undefined) {
    context.addIssue({ code: "custom", message: "level units lists units and unit edges, or with from and to a unit edge's file pairs: drop group" });
  }
  if (params.folder !== undefined && (params.level === "units" || params.communityMode === "louvain")) {
    context.addIssue({ code: "custom", message: "folder walks the path-mode folders: drop level units and communityMode louvain" });
  }
  if (params.view !== undefined && (params.group !== undefined || params.from !== undefined)) {
    context.addIssue({ code: "custom", message: `view ${params.view} returns the whole level: drop group, from and to (call them afterwards for a row or a pair)` });
  }
});
export type ExploreArchitectureParams = z.infer<typeof ExploreArchitectureParamsSchema>;

const RulesFileSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine((value) => !nodePath.isAbsolute(value) && !nodePath.win32.isAbsolute(value), "Must be relative to the workspace");

export const CheckArchitectureParamsSchema = z.object({
  config: RulesFileSchema.optional().describe("Rules file, relative to the workspace (default: graphit.architecture.json)"),
  baseline: RulesFileSchema.optional()
    .describe("Accepted violations, relative to the workspace (default: graphit.architecture.baseline.json when it exists)"),
  rule: z.string().min(1).max(128).optional().describe("Return only the violations of this rule"),
  limit: z.number().int().min(1).max(500).optional()
    .describe("Violations per page; also caps unmatchedFiles and resolved (default: 50)"),
  offset: GraphToolOffsetSchema,
  revision: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional()
    .describe("context.revision of the response the offset comes from; the call fails if the code, rules or baseline changed since"),
}).strict();
export type CheckArchitectureParams = z.infer<typeof CheckArchitectureParamsSchema>;

export const FindDecoratorsParamsSchema = z.object({
  decorator: SymbolNameSchema.min(1).optional()
    .describe("Decorator (TS/JS) or attribute (C#) name, as declared (an alias import matches by the imported name), e.g. Injectable; C#: Authorize and AuthorizeAttribute match the same attributes"),
  module: FilePathSchema.min(1).optional()
    .describe("Module of the decorator, with decorator: a workspace-relative path (src/auth.ts) or a package specifier (@nestjs/common); C#: a workspace-relative .cs path or a full namespace such as Microsoft.AspNetCore.Authorization"),
  scope: z.string().min(1).max(256).refine((value) => !value.includes("\0"), "Scope contains null bytes").optional()
    .describe("Workspace-relative file, directory or glob (src/**/*.controller.ts, src/Api/**/*.cs); default: the whole workspace"),
  target: z.enum(["class", "method"]).optional().describe("List only class or only method decorators (C#: attributes on types or on methods; other C# targets are listed without a filter)"),
  limit: z.number().int().min(1).max(1000).optional().describe("Applications per page, 1 to 1000 (default: 100)"),
  offset: z.number().int().min(0).max(1_000_000).optional()
    .describe("Applications (check: listed declarations) to skip, usually the nextOffset of the previous response (default: 0)"),
  require: SymbolNameSchema.min(1).optional()
    .describe("Check mode: the decorator every eligible declaration must carry, or a prefix ending in * (Http*); needs scope and target (e.g. Injectable). C#: Authorize and AuthorizeAttribute are one name; a qualified Ns.Name pins the namespace"),
  requireModule: FilePathSchema.min(1).optional()
    .describe("Check mode: module of the required decorator, a workspace-relative path or a package specifier"),
  inClassDecorator: SymbolNameSchema.min(1).optional()
    .describe("Check mode: only classes carrying this decorator, or the methods of those classes (e.g. Controller); one name, no wildcard. C#: a class inheriting it from a workspace base is kept as incomplete"),
  inClassDecoratorModule: FilePathSchema.min(1).optional()
    .describe("Check mode: module of inClassDecorator, a workspace-relative path or a package specifier"),
  classSatisfies: z.boolean().optional()
    .describe("Check mode, target method: the required decorator on the class satisfies its methods (listed as satisfiedByClass)"),
  publicOnly: z.boolean().optional()
    .describe("Check mode: leave out private, protected and #name methods (C#: also non-public classes with target class)"),
  excludeName: z.array(SymbolNameSchema.min(1)).max(100).optional()
    .describe("Check mode: names (Class or method) or Class.method to leave out, at most 100; unused values are listed in unusedExclusions"),
}).strict();
export type FindDecoratorsParams = z.infer<typeof FindDecoratorsParamsSchema>;

/** The parameters of one symbol's views (flow, sequence), of each, and those of the architecture levels they refuse. */
const ENTRY_DIAGRAM_PARAMS = ["filePath", "symbolName", "startLine"] as const;
const FLOW_DIAGRAM_PARAMS = ["maxSteps"] as const;
const SEQUENCE_DIAGRAM_PARAMS = ["depth", "maxMessages", "participants"] as const;
const LEVEL_DIAGRAM_PARAMS = ["folder", "rules", "config", "baseline"] as const;
/** What `spec` names itself: its view, level or entry symbol. */
const SPEC_REPLACED_PARAMS = ["view", "folder", ...ENTRY_DIAGRAM_PARAMS, ...FLOW_DIAGRAM_PARAMS, ...SEQUENCE_DIAGRAM_PARAMS] as const;
/** The refusal of diagramFormat mermaid for any diagram but a sequence. */
const MERMAID_ISSUE = "diagramFormat mermaid writes view sequence only: use svg, html or diagram-spec for this view.";

export const ExportArchitectureDiagramParamsSchema = z.object({
  view: z.enum(DIAGRAM_VIEWS).optional()
    .describe("'units' (default): every unit; 'folder': the groups of the unit or folder named by folder (default when folder is set); 'matrix': the dependency structure matrix of that level; 'flow': the call flow of one entry symbol (filePath + symbolName), from the call graph index; 'sequence': that symbol's calls in order as a sequence diagram (lifelines, activations, alt / opt / loop / catch fragments)"),
  folder: z.string().min(1).max(1024).optional()
    .describe("Unit or folder key, '/'-separated as explore_architecture returns it (e.g. 'src/analyzer')"),
  filePath: FilePathSchema.optional()
    .describe("With view flow or sequence: file of the entry symbol, workspace-relative or absolute, inside the workspace"),
  symbolName: SymbolNameSchema.optional().describe("With view flow or sequence: name of the entry symbol (a function, method or class)"),
  startLine: z.number().int().min(1, "startLine is 1-based (the editor line): the first line is 1").optional()
    .describe("With view flow or sequence: declaration line of the entry symbol, 1-based (the editor line); selects one of several same-name symbols"),
  maxSteps: z.number().int().min(1).max(MAX_FLOW_STEPS).optional()
    .describe(`With view flow: most steps drawn, 1 to ${MAX_FLOW_STEPS} (default: 8); a step is one file's symbols the flow enters`),
  depth: z.number().int().min(1).optional()
    .describe(`With view sequence: deepest call level drawn, at least 1 (default: ${DEFAULT_SEQUENCE_DEPTH}); the entry's own calls are level 1`),
  maxMessages: z.number().int().min(1).max(MAX_SEQUENCE_MESSAGES).optional()
    .describe(`With view sequence: most messages drawn, 1 to ${MAX_SEQUENCE_MESSAGES} (default: ${DEFAULT_SEQUENCE_MESSAGES}); one message per call`),
  participants: z.enum(["file", "class"]).optional()
    .describe("With view sequence: one lifeline per file (default), or per class for methods (a free function stays on its file's)"),
  diagramFormat: z.enum(DIAGRAM_FORMATS).optional()
    .describe("'svg' (default): a bare SVG; 'html': one self-contained page following the reader's light or dark scheme; 'diagram-spec': the level's (or the flow's, or the sequence's) data as JSON (schemas/diagram-spec.schema.json) for a diagram skill; 'mermaid': view sequence only, a Mermaid sequenceDiagram text that GitHub renders"),
  theme: z.enum(DIAGRAM_THEMES).optional().describe("Colours of the SVG (default: light); svg only"),
  rules: z.boolean().optional()
    .describe("Draw the violations of graphit.architecture.json in the error colour, and the baseline's accepted ones dashed"),
  config: RulesFileSchema.optional().describe("Rules file with rules, relative to the workspace (default: graphit.architecture.json)"),
  baseline: RulesFileSchema.optional()
    .describe("Accepted violations with rules, relative to the workspace (default: graphit.architecture.baseline.json when it exists)"),
  output: RulesFileSchema.optional()
    .describe("File to write, relative to the workspace and inside it; without it, a diagram over the inline cap goes to architecture.<diagramFormat> (architecture.diagram-spec.json for a spec; flow.<diagramFormat> for view flow or a flow spec, sequence.<diagramFormat> for view sequence or a sequence spec, .mmd for mermaid)"),
  spec: RulesFileSchema.optional()
    .describe("Annotated diagram-spec JSON written by diagramFormat 'diagram-spec', relative to the workspace: draws its rewritten texts (flow: node title and subtitle, edge label, caption title and caption; sequence: lifeline title, message label, operand guard, caption title and caption; architecture: node label, caption title and caption) on the current index; any other difference is an error naming its JSON path. The spec names its view, level or entry symbol, so view, folder, filePath, symbolName, startLine, maxSteps, depth, maxMessages and participants are refused with it; rules, config and baseline apply to an architecture spec"),
}).strict().superRefine((params, context) => {
  for (const message of diagramViewIssues(params)) context.addIssue({ code: "custom", message });
  if (params.theme !== undefined && (params.diagramFormat ?? "svg") !== "svg") {
    context.addIssue({ code: "custom", message: "theme sets the colours of diagramFormat svg; the HTML page follows the reader's scheme and a spec has none" });
  }
  const format = params.diagramFormat ?? "svg";
  const extensions = format === "mermaid" ? [".mmd", ".mermaid"] : [nodePath.extname(defaultDiagramFile(format))];
  if (params.output !== undefined && !extensions.includes(nodePath.extname(params.output).toLowerCase())) {
    context.addIssue({ code: "custom", message: `output must end with ${extensions.join(" or ")} for diagramFormat ${format}; got ${params.output}` });
  }
});

/** The parameters that name no single diagram for the view asked, each issue naming its parameter. */
function diagramViewIssues(params: {
  view?: (typeof DIAGRAM_VIEWS)[number]; folder?: string; rules?: boolean; config?: string; baseline?: string;
  filePath?: string; symbolName?: string; startLine?: number; maxSteps?: number; spec?: string;
  depth?: number; maxMessages?: number; participants?: string; diagramFormat?: string;
}): string[] {
  const rulesIssues = !params.rules && (params.config !== undefined || params.baseline !== undefined)
    ? ["config and baseline apply to the rules overlay: add rules: true."]
    : [];
  if (params.spec !== undefined) {
    return [
      ...SPEC_REPLACED_PARAMS.filter((key) => params[key] !== undefined).map((key) => `${key}: spec draws the view, level or symbol written in the spec; drop ${key}.`),
      ...rulesIssues,
    ];
  }
  if (params.view === "flow" || params.view === "sequence") return entryViewIssues(params, params.view);
  const issues = [
    ...ENTRY_DIAGRAM_PARAMS.filter((key) => params[key] !== undefined).map((key) => `${key} applies to view flow or sequence only.`),
    ...FLOW_DIAGRAM_PARAMS.filter((key) => params[key] !== undefined).map((key) => `${key} applies to view flow only.`),
    ...SEQUENCE_DIAGRAM_PARAMS.filter((key) => params[key] !== undefined).map((key) => `${key} applies to view sequence only.`),
    ...(params.diagramFormat === "mermaid" ? [MERMAID_ISSUE] : []),
  ];
  const { folder } = params;
  const { view } = diagramLevel(params.view, folder);
  if (view === "folder" && folder === undefined) issues.push("view folder draws the groups of one unit or folder: pass folder.");
  if (view === "units" && folder !== undefined) issues.push("view units draws every unit: drop folder, or use view folder.");
  return [...issues, ...rulesIssues];
}

/** The issues of view flow or sequence: the entry symbol missing, or a parameter of the levels or of the other view. */
function entryViewIssues(params: Parameters<typeof diagramViewIssues>[0], view: "flow" | "sequence"): string[] {
  const other = view === "flow" ? SEQUENCE_DIAGRAM_PARAMS : FLOW_DIAGRAM_PARAMS;
  return [
    ...(["filePath", "symbolName"] as const).filter((key) => params[key] === undefined)
      .map((key) => `view ${view} draws one symbol's ${view === "flow" ? "flow" : "calls"}: pass ${key}.`),
    ...LEVEL_DIAGRAM_PARAMS.filter((key) => params[key] !== undefined).map((key) => `${key} applies to view units, folder or matrix, not ${view}.`),
    ...other.filter((key) => params[key] !== undefined).map((key) => `${key} applies to view ${view === "flow" ? "sequence" : "flow"}, not ${view}.`),
    ...(view === "flow" && params.diagramFormat === "mermaid" ? [MERMAID_ISSUE] : []),
  ];
}
export type ExportArchitectureDiagramParams = z.infer<typeof ExportArchitectureDiagramParamsSchema>;

// NEW: Schema for scan_dead_code (workspace-wide dead code scan)
export const ScanDeadCodeParamsSchema = z.object({
  scopePath: FilePathSchema.optional().describe(
    "Folder to scope the scan, workspace-relative or absolute (default: workspace root). Must be inside the workspace.",
  ),
  // No upper bound: heap stays flat on a full scan (12,000 files measured), only duration grows.
  maxFiles: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(
      "Optional cap on analysed files (default: every analysable file in scope, no upper bound). " +
        "When the cap stops the scan, truncated=true and filesBeyondLimit > 0: the result is partial.",
    ),
  minConfidence: MinConfidenceSchema,
  verbose: z
    .boolean()
    .optional()
    .describe(
      "Also list the unused exports left out as excluded, each with its reason: the manifest field that declares it " +
        "(declared:package.json#exports[\"./x\"]), a Rust attribute, or convention:framework-default-export (default: false)",
    ),
  unreferencedFiles: z
    .boolean()
    .optional()
    .describe(
      "List whole files no production file imports instead of unused exports (default: false): low (no-importer) when " +
        "nothing imports the file, medium (test-only-use) when only tests do. minConfidence then defaults to low. " +
        "medium items list testImporters, the tests to delete or clean up with the file. Left out (excluded with verbose): " +
        "test files, manifest entry points, files a non-test file names by path (bundler entry, package.json script, CI workflow, " +
        "Makefile, shell script), JSX/Vue default exports, framework route files (Next.js, SvelteKit, Remix, Nuxt, Astro...), " +
        "files a bundler loads (import.meta.glob, new URL, HTML entry), migrations, .d.ts files, *.config.* files, files a folder's .gitignore ignores, " +
        "Python package __init__.py. Then the files only dead files and tests import (reason cascade, via = their dead importers); " +
        "tests = the tests that import nothing but dead files.",
    ),
}).strict();
export type ScanDeadCodeParams = z.infer<typeof ScanDeadCodeParamsSchema>;

// ============================================================================
// Validation Utilities
// ============================================================================

/**
 * Map of tool names to their Zod validation schemas
 */
export const toolSchemas: Record<McpToolName, z.ZodType<unknown>> = {
  set_workspace: SetWorkspaceParamsSchema,
  graph_context: GraphContextParamsSchema,
  analyze_dependencies: AnalyzeDependenciesParamsSchema,
  crawl_dependency_graph: CrawlDependencyGraphParamsSchema,
  find_referencing_files: FindReferencingFilesParamsSchema,
  verify_dependency_usage: VerifyDependencyUsageParamsSchema,
  resolve_module_path: ResolveModulePathParamsSchema,
  get_index_status: GetIndexStatusParamsSchema,
  invalidate_files: InvalidateFilesParamsSchema,
  rebuild_index: RebuildIndexParamsSchema,
  get_symbol_graph: GetSymbolGraphParamsSchema,
  find_unused_symbols: FindUnusedSymbolsParamsSchema,
  trace_function_execution: TraceFunctionExecutionParamsSchema,
  analyze_breaking_changes: AnalyzeBreakingChangesParamsSchema,
  review_pr: ReviewPrParamsSchema,
  get_impact_analysis: GetImpactAnalysisParamsSchema,
  generate_codemap: GenerateCodemapParamsSchema,
  query_call_graph: QueryCallGraphParamsSchema,
  scan_dead_code: ScanDeadCodeParamsSchema,
  explore_architecture: ExploreArchitectureParamsSchema,
  check_architecture: CheckArchitectureParamsSchema,
  find_decorators: FindDecoratorsParamsSchema,
  export_architecture_diagram: ExportArchitectureDiagramParamsSchema,
  query_natural_language: QueryNaturalLanguageParamsSchema,
  generate_wiki: GenerateWikiParamsSchema,
};

/**
 * Result of parameter validation
 */
export type ValidationResult<T> =
  | { success: true; data: T }
  | { success: false; error: string; issues: z.core.$ZodIssue[] };

/**
 * Validate tool parameters against their Zod schema
 *
 * @param tool - The tool name
 * @param params - The raw parameters to validate
 * @returns Validation result with parsed data or error details
 */
export function validateToolParams<T>(
  tool: McpToolName,
  params: unknown,
  { worker = false }: { worker?: boolean } = {},
): ValidationResult<T> {
  // The worker also takes the parameters the server derives (query outputFormat).
  const schema = worker && tool === "query_natural_language" ? QueryNaturalLanguageWorkerParamsSchema : toolSchemas[tool];

  if (!schema) {
    return {
      success: false,
      error: `No schema defined for tool: ${tool}`,
      issues: [],
    };
  }

  const result = parseToolParams(schema, params);
  return result.success ? { success: true, data: result.data as T } : result;
}

/**
 * Normalize a path for cross-platform comparison.
 * - Converts backslashes to forward slashes
 * - Lowercases drive letters on Windows for consistent comparison
 * - Removes trailing slashes
 *
 * @param filePath - The path to normalize
 * @returns Normalized path
 */
export { normalizePathForComparison } from "../shared/path";

/**
 * Check if a path is within a root directory (cross-platform safe).
 * Uses path.resolve to handle .. and relative paths correctly.
 *
 * @param filePath - The file path to check
 * @param rootDir - The root directory
 * @returns true if filePath is within rootDir
 */
export function isPathWithinRoot(filePath: string, rootDir: string): boolean {
  return _isPathWithinRoot(filePath, rootDir);
}

/** Verifies containment after resolving existing symbolic links. */
export function isPathWithinRootCanonical(filePath: string, rootDir: string): boolean {
  return _isPathWithinRootCanonical(filePath, rootDir);
}

/**
 * Validate a file path for security (path traversal prevention)
 * Cross-platform safe: works on Windows (C:\...), Mac, and Linux
 *
 * @param filePath - The file path to validate
 * @param rootDir - The workspace root directory
 * @returns the absolute path that was validated (relative paths resolve
 *   against rootDir); throws if the path leaves the workspace
 */
export function validateFilePath(filePath: string, rootDir: string): string {
  return validateWorkspacePath(filePath, rootDir);
}

/** File-path parameters of each tool, absolute or relative to the workspace. */
const TOOL_FILE_PATH_PARAMS: Partial<Record<McpToolName, readonly string[]>> = {
  analyze_dependencies: ["filePath"],
  crawl_dependency_graph: ["entryFile"],
  find_referencing_files: ["targetPath"],
  verify_dependency_usage: ["sourceFile", "targetFile"],
  resolve_module_path: ["fromFile"],
  invalidate_files: ["filePaths"],
  get_symbol_graph: ["filePath"],
  find_unused_symbols: ["filePath"],
  trace_function_execution: ["filePath"],
  analyze_breaking_changes: ["filePath"],
  get_impact_analysis: ["filePath"],
  generate_codemap: ["filePath"],
  query_call_graph: ["filePath"],
  scan_dead_code: ["scopePath"],
  export_architecture_diagram: ["filePath"],
};

/** Parameters naming a folder instead of a file. */
const FOLDER_PATH_PARAMS = new Set(["scopePath"]);

/** invalidate_files may name deleted files: the index forgets them. */
const MAY_BE_MISSING = new Set<McpToolName>(["invalidate_files"]);

/** The validated absolute path, or an error naming the closest existing paths. */
function resolveExistingPath(tool: McpToolName, key: string, value: string, rootDir: string): string {
  const absolute = validateFilePath(value, rootDir);
  if (MAY_BE_MISSING.has(tool)) return absolute;
  const folder = FOLDER_PATH_PARAMS.has(key);
  const stats = fs.statSync(absolute, { throwIfNoEntry: false });
  if (stats?.isDirectory() === folder) return absolute;
  const label = normalizePath(nodePath.relative(rootDir, absolute)) || ".";
  if (stats) throw new Error(`"${key}" must name a ${folder ? "folder" : "file"}: ${label} is a ${folder ? "file" : "folder"}.`);
  throw new Error(`${folder ? "Folder" : "File"} not found: ${label}.${closestPathsHint(absolute, rootDir)}`);
}

/**
 * Validate the file-path parameters of a tool call and replace each one with
 * the absolute path that was validated. Both dispatchers (MCP worker, CLI
 * `tool`) run this, so an executor never reads a relative path against the
 * process cwd after it was checked against the workspace (CWE-22).
 */
export function resolveToolFilePaths<T>(tool: McpToolName, params: T, rootDir: string): T {
  const keys = TOOL_FILE_PATH_PARAMS[tool];
  if (!keys || typeof params !== "object" || params === null) return params;
  const resolved = { ...params } as Record<string, unknown>;
  for (const key of keys) {
    const value = resolved[key];
    if (typeof value === "string") {
      resolved[key] = resolveExistingPath(tool, key, value, rootDir);
    } else if (Array.isArray(value)) {
      resolved[key] = value.map((item: string) => resolveExistingPath(tool, key, item, rootDir));
    }
  }
  return resolved as T;
}

/**
 * Validate and sanitize string input
 *
 * @param input - The string to sanitize
 * @param maxLength - Maximum allowed length (default: 10000)
 * @returns Sanitized string
 */
export function sanitizeString(input: string, maxLength = 10000): string {
  if (typeof input !== "string") {
    throw new TypeError("Expected string input");
  }

  if (input.length > maxLength) {
    throw new Error(`Input exceeds maximum length of ${maxLength} characters`);
  }

  // Remove null bytes which can cause issues
  return input.replaceAll("\0", "");
}

// ============================================================================
// Tool Response Types with Enriched Metadata
// ============================================================================

/**
 * Metadata included in every tool response for LLM context
 */
export interface McpResponseMetadata {
  /** Time taken to execute the tool in milliseconds */
  executionTimeMs: number;
  /** Response-envelope format version (MCP_TOOL_VERSION), not the package version */
  toolVersion: string;
  /** ISO timestamp of when the response was generated */
  timestamp: string;
  /** Workspace root directory */
  workspaceRoot: string;
  /** ISO timestamp of the last completed full index pass, when known */
  indexedAt?: string | null;
  /**
   * True when a file changed after the last full index pass. The watcher
   * invalidates the affected file immediately, so results stay usable; the flag
   * only says they may not reflect every edit yet.
   */
  stale?: boolean;
}

/**
 * Pagination info for large result sets
 */
export interface PaginationInfo {
  /** Total number of items available */
  total: number;
  /** Maximum items per page */
  limit: number;
  /** Number of items skipped */
  offset: number;
  /** Whether there are more items available */
  hasMore: boolean;
}

/**
 * Generic wrapper for all MCP tool responses
 */
export interface McpToolResponse<T> {
  /** Whether the operation succeeded */
  success: boolean;
  /** The actual data returned by the tool */
  data: T;
  /** Metadata about the execution */
  metadata: McpResponseMetadata;
  /** Pagination info (only present for paginated responses) */
  pagination?: PaginationInfo;
  /** Error message (only present when success is false) */
  error?: string;
  /** Allow additional properties for MCP SDK compatibility */
  [key: string]: unknown;
}

// ============================================================================
// Tool-Specific Response Data Types
// ============================================================================

/**
 * Type of import statement (alias for DependencyType from analyzer)
 */
export type ImportType = DependencyType;

/**
 * Result of analyze_dependencies tool
 */
export interface AnalyzeDependenciesResult {
  /** The analyzed file path */
  filePath: string;
  /** Number of dependencies found */
  dependencyCount: number;
  /** List of dependencies with full details */
  dependencies: DependencyInfo[];
  /** Project-family files only: what the model warns about (at most 20 lines, then `+N more`). */
  notes?: string[];
}

/**
 * Dependency information enriched for LLM consumption
 */
export interface DependencyInfo {
  /** Absolute path to the dependency */
  path: string;
  /** Relative path from workspace root (easier for humans/LLMs to read) */
  relativePath: string;
  /** Type of import statement */
  type: ImportType;
  /** Line number where the import appears */
  line: number;
  /** Original module specifier as written in code */
  module: string;
  /** File extension of the dependency */
  extension: string;
  /** Every import of the target is type-only (`import type`, Python `if TYPE_CHECKING:`): erased at runtime (#745) */
  typeOnly?: true;
}

/**
 * Result of crawl_dependency_graph tool
 */
export interface CrawlDependencyGraphResult {
  /** Entry file used for crawling */
  entryFile: string;
  /** Maximum depth used for crawling */
  maxDepth: number;
  /** Total number of unique files in the graph */
  nodeCount: number;
  /** Total number of edges (import relationships) */
  edgeCount: number;
  /** List of all file paths in the graph */
  nodes: NodeInfo[];
  /** List of all edges (import relationships) */
  edges: EdgeInfo[];
  /** Number of circular dependencies in the whole crawl */
  cycleCount: number;
  /** Circular dependencies of this page: each cycle comes with the page of its last listed member */
  circularDependencies: string[][];
  /** Kind of each circular dependency, same order: `type-only` when every import closing it is type-only (#745) */
  cycleKinds: CycleKind[];
  /** Set when more cycles exist than the bounded listing holds: `cycleCount` stays exact */
  cyclesTruncated?: true;
  /** With `cyclesTruncated`: exact number of cycles through `entryFile` (#899), counted on the raw edges */
  entryCycleCount?: number;
  /** Scope of each circular dependency, same order (#899): `null` = no `.cs` file in it. Present when the crawled graph holds a `.cs` file of a workspace with a .NET project (even with no cycle), absent otherwise */
  cycleScopes?: (CycleScope | null)[];
  /** Project folders (workspace-relative, at most 50, names cut at 256 characters) of each cycle, same order */
  cycleProjects?: (string[] | null)[];
  /** Files no project owns in each `unowned` cycle (workspace-relative, at most 50), else `null`, same order */
  cycleUnownedFiles?: (string[] | null)[];
  /** Per unowned file, same order as `cycleUnownedFiles`: "no-csproj", "unreadable-csproj" (a .csproj above it could not be read) or "too-many-owners" (more than 32 owning projects) */
  cycleUnownedReasons?: (UnownedReason[] | null)[];
  /** `.csproj` files the reader could not use, as `<relative file>: <reason>` (sanitized, at most 20) */
  cycleScopeWarnings?: string[];
  /** Per cycle, same order: its project or unowned-file list was cut at 50 */
  cycleProjectsTruncated?: boolean[];
  /** Scored cycles inside one project (whole crawl) */
  intraProjectCycleCount?: number;
  /** Scored cycles across projects or with an unowned file (whole crawl) */
  crossProjectCycleCount?: number;
  /** Only the first 1000 cycles (1000 files each) are scored; the others have scope `null` */
  cycleScopesTruncated?: true;
  /** Offset of the next page when nodes remain; pass it back as offset */
  nextOffset?: number;
  /** Set when a tokenBudget was applied: true if nodes or edges were cut */
  truncated?: boolean;
  /** Nodes, edges and cycles of the page cut by the tokenBudget */
  omitted?: { nodes: number; edges: number; cycles: number };
  /** What the crawl left out of the project links (.NET files only; at most 20 lines, then `+N more`) */
  notes?: string[];
}

/**
 * Node information in the dependency graph
 */
export interface NodeInfo {
  /** Absolute path */
  path: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** File extension */
  extension: string;
  /** Number of outgoing edges (dependencies) */
  dependencyCount: number;
  /** Number of incoming edges (dependents) */
  dependentCount: number;
  /** Hub score 0–1: proportion of workspace files that import this node */
  hubScore?: number;
  /** Community id: 0 = isolated, 1+ = cluster (folder or Louvain, see communityMode) */
  communityId?: number;
  /** Community name: folder domain (path) or dominant folder/hub (louvain); absent when isolated */
  communityKey?: string;
}

/**
 * Edge information in the dependency graph
 */
export interface EdgeInfo {
  /** Source file (the one with the import statement) */
  source: string;
  /** Target file (the one being imported) */
  target: string;
  /** Relative paths for readability */
  sourceRelative: string;
  targetRelative: string;
}

/**
 * Result of find_referencing_files tool
 */
export interface FindReferencingFilesResult {
  /** The target file being referenced */
  targetPath: string;
  /** Number of files that reference the target */
  referencingFileCount: number;
  /** List of files that import/require the target */
  referencingFiles: ReferencingFileInfo[];
  /** Project-family target or `.cs` only: what the project links leave out (at most 20 lines, then `+N more`). */
  notes?: string[];
  /** `.cs` target only: its owning `.csproj` files, workspace-relative; the counts above stay code-only. */
  owningProjects?: string[];
}

/**
 * Information about a file that references the target
 */
export interface ReferencingFileInfo {
  /** Absolute path of the referencing file */
  path: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** Type of import used */
  type: ImportType;
  /** Line number of the import statement */
  line: number;
  /** Original module specifier */
  module: string;
  /** Every import of the target is type-only (`import type`, Python `if TYPE_CHECKING:`): erased at runtime (#745) */
  typeOnly?: true;
  /** Workspace-relative re-export barrel this file imports the target through; absent for a direct import */
  via?: string;
}

/**
 * Result of verify_dependency_usage tool
 */
export interface VerifyDependencyUsageResult {
  /** The source file */
  sourceFile: string;
  /** The target file */
  targetFile: string;
  /** Whether the dependency is actually used */
  isUsed: boolean;
  /** Number of used symbols (if isUsed is true) */
  usedSymbolCount?: number;
  /** C# only: the symbols of the target the source uses (workspace-relative ids), at most 20 */
  usedSymbols?: string[];
  /** C# only: used symbols past the 20 listed */
  usedSymbolsOmitted?: number;
}

/** Where a C# answer comes from: the call graph (members) or the symbol graph (users of a type). */
export type CsharpDataSource = "call-graph" | "symbol-graph";

/** Fields of a C# trace or impact answer that is cut at the relation cap: where it ends and the command that reads the next page. */
export interface CsharpPaging {
  /** C#, and a method of another language (#975) */
  dataSource?: CsharpDataSource;
  /** More relations exist than are listed */
  truncated?: true;
  /** `--offset` of query_call_graph for the next relations */
  nextOffset?: number;
  /** `graph-it tool query_call_graph ...` for the next page, quoted for a POSIX shell, run from the workspace root */
  nextPageCommand?: string;
}

/**
 * Result of resolve_module_path tool
 */
export interface ResolveModulePathResult {
  /** The source file */
  fromFile: string;
  /** The original module specifier */
  moduleSpecifier: string;
  /** Whether resolution was successful */
  resolved: boolean;
  /** Resolved absolute path (null if not resolved) */
  resolvedPath: string | null;
  /** Resolved relative path from workspace root */
  resolvedRelativePath: string | null;
  /** Reason for resolution failure (if not resolved) */
  failureReason?: string;
}

/**
 * Result of set_workspace tool
 */
export interface SetWorkspaceResult {
  /** Whether the workspace was successfully set */
  success: boolean;
  /** The new workspace path (reported as "." once it is the active root) */
  workspacePath: string;
  /** Directory name of the new workspace root, so the active root is identifiable */
  workspaceName?: string;
  /** Number of files indexed during warmup */
  filesIndexed: number;
  /** Time taken to index in milliseconds */
  indexingTimeMs: number;
  /** Previous workspace path (if any) */
  previousWorkspace?: string;
  /** Message describing the result */
  message: string;
}

/**
 * Result of get_index_status tool
 */
export interface GetIndexStatusResult extends OutOfRootReport {
  /** Relative and alias imports resolving to no file (absent when the reverse index is off) */
  unresolvedImports?: UnresolvedImportsField;
  /** Current indexing state */
  state: "idle" | "counting" | "indexing" | "complete" | "error";
  /** Whether the index is ready for queries */
  isReady: boolean;
  /** Whether reverse index is enabled */
  reverseIndexEnabled: boolean;
  /** Files whose analysis is held in memory: 0 right after a restore from the on-disk cache, capped on large workspaces */
  cacheSize: number;
  /** Reverse index statistics (if available) */
  reverseIndexStats?: {
    /** Number of indexed source files */
    indexedFiles: number;
    /** Number of unique target files referenced */
    targetFiles: number;
    /** Total number of reference entries */
    totalReferences: number;
  };
  /** Files the analysis could not read or parse (binary, unreadable); absent when none. */
  skippedFiles?: {
    count: number;
    warning: string;
    files: Array<{ file: string; reason: string }>;
  };
  /**
   * C# files no .csproj owns, workspace-relative (#898); absent when no .NET project is found, `count` 0 when all are owned.
   * Read from the project model of the thread that answers: another thread may hold an older one until its next change event.
   */
  filesOutsideProjects?: FilesOutsideProjects;
  /** Indexing progress (if currently indexing) */
  progress?: {
    processed: number;
    total: number;
    percentage: number;
    currentFile?: string;
  };
  /** Warmup information */
  warmup: {
    /** Whether warmup has completed */
    completed: boolean;
    /** Time taken for warmup in ms (if completed) */
    durationMs?: number;
    /** Number of source files held in the index */
    filesIndexed?: number;
    /** Number of source files discovered on disk */
    filesFound?: number;
    /** Files parsed during this run — 0 when a warm cache answered everything */
    filesAnalyzed?: number;
    /** Whether the index was restored from disk rather than rebuilt */
    fromCache?: boolean;
  };
  /**
   * Call graph coverage, when a call graph has been built. Its file count is
   * lower than reverseIndexStats.indexedFiles because the call graph only covers
   * languages that ship a Tree-sitter query.
   */
  callGraph?: {
    indexedFiles: number;
    symbols: number;
    relations: number;
    /** Auto-imports (Nuxt, unplugin) the call graph binds; absent when no project declares or lacks any */
    autoImports?: CallGraphAutoImports;
    /** Files the call graph could not index (over a size or nesting bound, unreadable), with a fixed reason; absent when none. `files` stops at 50. */
    notIndexed?: { count: number; files: Array<{ file: string; reason: string }> };
  };
  /**
   * On-disk size of the shared `.graph-it/cache/` payloads, 0 for one not written
   * yet. Absent when this process runs without the shared cache.
   */
  cacheFiles?: {
    reverseIndexBytes: number;
    callGraphBytes: number;
    /** Persisted symbol analyses (`symbols.cache`), reused by a warm run */
    symbolsBytes: number;
  };
}

/** Generated auto-import declarations the call graph read, and those a project lacks, workspace-relative. */
export interface CallGraphAutoImports {
  /** Projects whose declaration files bind names, with the number of names */
  projects: Array<{ project: string; sources: string[]; entries: number }>;
  /** Declarations a project's tooling should have generated: their names stay unresolved until it does */
  missing: Array<{ project: string; source: string; hint: string }>;
}

/**
 * Result of invalidate_files tool
 */
export interface InvalidateFilesResult {
  /** Number of files invalidated from cache */
  invalidatedCount: number;
  /** List of file paths that were invalidated */
  invalidatedFiles: string[];
  /** List of file paths that were not in cache */
  notFoundFiles: string[];
  /** Whether the reverse index was also updated */
  reverseIndexUpdated: boolean;
}

/**
 * Result of rebuild_index tool
 */
export interface RebuildIndexResult {
  /** Number of files re-indexed */
  reindexedCount: number;
  /** Time taken to rebuild in milliseconds */
  rebuildTimeMs: number;
  /** New cache size after rebuild */
  newCacheSize: number;
  /** New reverse index statistics */
  reverseIndexStats: {
    indexedFiles: number;
    targetFiles: number;
    totalReferences: number;
  };
  /** Call graph rebuilt from scratch (no cache), or why it could not be */
  callGraph?: {
    rebuilt: boolean;
    indexedFiles?: number;
    symbols?: number;
    relations?: number;
    error?: string;
  };
}

/**
 * Symbol information for get_symbol_graph result
 */
export interface SymbolInfo {
  /** Symbol name */
  name: string;
  /** Symbol ID (unique identifier: filePath:symbolName) */
  id: string;
  /** Symbol kind (e.g., 'FunctionDeclaration', 'ClassDeclaration') */
  kind: string;
  /** Line number where symbol is defined */
  line: number;
  /** Whether the symbol is exported */
  isExported: boolean;
  /** Symbol type category for filtering */
  category?: "function" | "class" | "variable" | "interface" | "type" | "other";
  /** Parent symbol ID (for methods/properties belonging to a class) */
  parentSymbolId?: string;
}

/**
 * Symbol dependency edge for get_symbol_graph result
 */
export interface SymbolDependencyEdge {
  /** Source symbol ID */
  sourceSymbolId: string;
  /** Target symbol ID */
  targetSymbolId: string;
  /** Target file path */
  targetFilePath: string;
  /** Relative path of target file from workspace root */
  targetRelativePath: string;
  /** 1-based line of the use in the source file */
  line?: number;
  /** "REFERENCES": a runtime reference that is not a call there (`<Card />`, `onClick={save}`) */
  relation?: "REFERENCES";
}

/**
 * Result of get_symbol_graph tool
 */
export interface GetSymbolGraphResult {
  /** The analyzed file path */
  filePath: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** Number of exported symbols found */
  symbolCount: number;
  /** Number of symbol dependencies found */
  dependencyCount: number;
  /** List of exported symbols */
  symbols: SymbolInfo[];
  /** List of symbol dependencies */
  dependencies: SymbolDependencyEdge[];
  /** Whether to show this in symbol view mode (vs file view) */
  isSymbolView: boolean;
}

/**
 * Result of find_unused_symbols tool
 */
export interface FindUnusedSymbolsResult {
  /** The analyzed file path */
  filePath: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** Number of unused exported symbols listed (at minConfidence or above) */
  unusedCount: number;
  /** Unused exported symbols at minConfidence or above, each with its confidence, reasons and evidence */
  unusedSymbols: UnusedSymbol[];
  minConfidence: DeadCodeConfidence;
  /** Every unused export found, listed or not, per confidence */
  byConfidence: Record<DeadCodeConfidence, number>;
  /** How to list the items below minConfidence, and the Python warning when a listed file is Python */
  hint?: string;
  /** Total number of exported symbols in the file */
  totalExportedSymbols: number;
  /** Percentage of exports that are unused, every confidence counted */
  unusedPercentage: number;
}

/**
 * Call chain entry for trace_function_execution result
 */
export interface CallChainEntry {
  /** Depth in the call chain (1 = direct call from root) */
  depth: number;
  /** The symbol making the call */
  callerSymbolId: string;
  /** The symbol being called */
  calledSymbolId: string;
  /** The module path as written in the import */
  calledFilePath: string;
  /** The resolved absolute file path (null if unresolved) */
  resolvedFilePath: string | null;
  /** Relative path from workspace root (null if unresolved) */
  resolvedRelativePath: string | null;
  /** 1-based line of the call or reference in the caller's file */
  line?: number;
  /** "REFERENCES": a runtime reference that is not a call there (`<Card />`, `onClick={save}`); absent for a call */
  relation?: "REFERENCES";
}

/**
 * Result of trace_function_execution tool
 */
export interface TraceFunctionExecutionResult extends CsharpPaging {
  /** Set when the root symbol is not listed in the symbol graph: its callees were not verified */
  note?: string;
  /** The root symbol being traced */
  rootSymbol: {
    id: string;
    filePath: string;
    relativePath: string;
    symbolName: string;
  };
  /** Maximum depth used for tracing */
  maxDepth: number;
  /** Number of calls in the chain */
  callCount: number;
  /** Number of unique symbols visited */
  uniqueSymbolCount: number;
  /** Whether the trace hit the max depth limit */
  maxDepthReached: boolean;
  /** The full call chain in traversal order */
  callChain: CallChainEntry[];
  /** List of all unique symbol IDs visited */
  visitedSymbols: string[];
}

// ============================================================================
// NEW: Breaking Changes Analysis Result
// ============================================================================

/**
 * Types of breaking changes that can be detected
 */
export type BreakingChangeType =
  | "parameter-added-required" // New required parameter added
  | "parameter-removed" // Parameter removed
  | "parameter-type-changed" // Parameter type changed
  | "parameter-optional-to-required" // Optional param became required
  | "return-type-changed" // Return type changed
  | "visibility-reduced" // public → private/protected
  | "member-removed" // Interface/class member removed
  | "member-renamed" // Interface/class member renamed
  | "member-type-changed" // Interface/class member type changed
  | "member-optional-to-required" // Optional member became required
  | "type-alias-changed" // Type alias definition changed
  | "member-added" // Union or enum gained members: exhaustive consumers stop compiling
  | "symbol-moved" // Removed here, declared by another changed file (review_pr)
  | "parameter-modifier-changed" // C#: ref/out/in/ref readonly/scoped/params/this added, removed or changed
  | "modifier-changed"; // C#: static, abstract, sealed, virtual, required, readonly, type kind, generic constraints

/**
 * A single breaking change detected
 */
export interface BreakingChangeInfo {
  /** Type of breaking change */
  type: BreakingChangeType;
  /** Name of the affected symbol */
  symbolName: string;
  /** Human-readable description */
  description: string;
  /** Severity (error = definite break, warning = potential break) */
  severity: "error" | "warning";
  /** The old value/signature */
  oldValue?: string;
  /** The new value/signature */
  newValue?: string;
  /** Line number in the new file */
  line?: number;
}

/**
 * Result of analyze_breaking_changes tool
 */
export interface AnalyzeBreakingChangesResult {
  /** The file being analyzed */
  filePath: string;
  /** Total number of breaking changes detected */
  breakingChangeCount: number;
  /** Number of error-level changes */
  errorCount: number;
  /** Number of warning-level changes */
  warningCount: number;
  /** List of all breaking changes */
  breakingChanges: BreakingChangeInfo[];
  /** List of non-breaking changes (for info) */
  nonBreakingChanges: string[];
  /** Symbols that were removed entirely */
  removedSymbols: string[];
}

/** Result of deterministic local PR review analysis. */
export type ReviewPrResult = ReviewGateResult;

// ============================================================================
// NEW: Impact Analysis Result
// ============================================================================

/**
 * Impact level categorization
 */
export type ImpactLevel = "high" | "medium" | "low";

/**
 * Information about an impacted file/symbol
 */
export interface ImpactedItem {
  /** Proven usage location in the consumer file, 1-based. */
  line?: number;
  /** The symbol ID that would be affected */
  symbolId: string;
  /** The file path */
  filePath: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** How the item uses the target symbol */
  usageType: "runtime" | "type-only";
  /** "REFERENCES": the item renders or passes the target (`<Card />`, `onClick={save}`) without calling it */
  relation?: "REFERENCES";
  /** Depth in dependency chain (1 = direct, 2+ = transitive) */
  depth: number;
}

/**
 * Result of get_impact_analysis tool
 */
export interface GetImpactAnalysisResult extends CsharpPaging {
  /** The target symbol being analyzed */
  targetSymbol: {
    id: string;
    filePath: string;
    relativePath: string;
    symbolName: string;
  };
  /** Overall impact level */
  impactLevel: ImpactLevel;
  /** Total number of impacted items */
  totalImpactCount: number;
  /** Number of directly impacted items (depth=1) */
  directImpactCount: number;
  /** Number of transitively impacted items (depth>1) */
  transitiveImpactCount: number;
  /** Number of runtime impacts */
  runtimeImpactCount: number;
  /** Number of type-only impacts */
  typeOnlyImpactCount: number;
  /** List of all impacted items */
  impactedItems: ImpactedItem[];
  /** Unique files affected */
  affectedFiles: string[];
  /** Summary for LLM consumption */
  summary: string;
}

/**
 * Result of `graph-it explain` (intra-file call hierarchy)
 * Returns LSP-based intra-file call hierarchy with symbol nodes and edges
 */
export interface AnalyzeFileLogicResult {
  /** File path analyzed */
  filePath: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** Detected programming language */
  language: string;
  /** Intra-file graph structure */
  graph: {
    /** Symbol nodes (functions, classes, methods) */
    nodes: Array<{
      id: string;
      name: string;
      symbolType: "Function" | "Class" | "Method" | "ArrowFunction" | "Unknown";
      line: number;
      isExported: boolean;
    }>;
    /** Call/reference edges between symbols */
    edges: Array<{
      source: string;
      target: string;
      edgeType: "call" | "reference";
      line?: number;
    }>;
    /** Cycle detection */
    hasCycle: boolean;
    /** Node IDs involved in cycles */
    cycleNodes?: string[];
  };
  /** Analysis metadata */
  metadata: {
    /** Total symbol count */
    nodeCount: number;
    /** Total edge count */
    edgeCount: number;
    /** Number of circular dependencies detected */
    cycleCount: number;
    /** Time taken to analyze (ms) */
    analysisTimeMs: number;
  };
  /** Human-readable summary */
  summary: string;
  /** T065: Flag indicating if results are partial due to timeout or errors */
  isPartial?: boolean;
  /** T065: List of warnings encountered during analysis */
  warnings?: string[];
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Create a successful MCP tool response with metadata
 */
export function createSuccessResponse<T>(
  data: T,
  executionTimeMs: number,
  workspaceRoot: string,
  pagination?: PaginationInfo,
  freshness?: { indexedAt: string | null; stale: boolean },
): McpToolResponse<T> {
  return {
    success: true,
    data,
    metadata: {
      executionTimeMs,
      toolVersion: MCP_TOOL_VERSION,
      timestamp: new Date().toISOString(),
      workspaceRoot,
      ...(freshness && { indexedAt: freshness.indexedAt, stale: freshness.stale }),
    },
    ...(pagination && { pagination }),
  };
}

/**
 * Create an error MCP tool response
 */
export function createErrorResponse<T>(
  error: string,
  executionTimeMs: number,
  workspaceRoot: string,
): McpToolResponse<T> {
  return {
    success: false,
    data: null as unknown as T,
    error,
    metadata: {
      executionTimeMs,
      toolVersion: MCP_TOOL_VERSION,
      timestamp: new Date().toISOString(),
      workspaceRoot,
    },
  };
}

// ============================================================================
// NEW: Scan Dead Code Result
// ============================================================================

/**
 * Per-file entry in the dead code scan result
 */
export interface DeadCodeFileEntry {
  /** Absolute path to the file */
  filePath: string;
  /** Relative path from workspace root */
  relativePath: string;
  /** Number of unused exported symbols found */
  unusedCount: number;
  /** Unused exported symbols at minConfidence or above, each with its confidence, reasons and evidence */
  unusedSymbols: UnusedSymbol[];
}

/** An unused export the scan leaves out, and why (`declared:<manifest>#<field>`, `attribute:#[...]`, `convention:...`) */
export interface ExcludedDeadCodeItem {
  relativePath: string;
  name: string;
  kind: string;
  line: number;
  reason: string;
}

/**
 * Result of scan_dead_code tool
 */
export interface ScanDeadCodeResult {
  /** Workspace root directory */
  rootDir: string;
  /** Absolute path of the scanned scope */
  scopePath: string;
  /** Number of files that were analysed */
  scannedFiles: number;
  /** Number of files listed: with at least one unused export at minConfidence or above */
  filesWithDeadCode: number;
  /** Unused exports listed across all files */
  totalUnusedSymbols: number;
  minConfidence: DeadCodeConfidence;
  /** Every unused export found, listed or not, per confidence */
  byConfidence: Record<DeadCodeConfidence, number>;
  /** How to list the items below minConfidence, and the Python warning when a listed file is Python */
  hint?: string;
  /** Per-file entries (only files with dead code are included) */
  entries: DeadCodeFileEntry[];
  /** Files a graphql-codegen config generates whose unused exports are left out */
  generatedFiles: number;
  /** verbose only: unused exports left out, each with why (a manifest field, a Rust attribute, a framework convention) */
  excluded?: ExcludedDeadCodeItem[];
  /** Number of files skipped (unsupported language / parse error) */
  skippedFiles: number;
  /** True when maxFiles stopped the scan: unscanned files may hold dead code too */
  truncated: boolean;
  /** Analysable files left out by maxFiles */
  filesBeyondLimit: number;
  /** Relative and alias imports resolving to no file: the files they would import look unused (absent when not tracked) */
  unresolvedImports?: UnresolvedImportsField;
  /** Total analysis time in milliseconds */
  analysisTimeMs: number;
}

/**
 * Convert a Dependency to DependencyInfo with enriched data
 * Cross-platform safe.
 */
export function enrichDependency(
  dep: Dependency,
  workspaceRoot: string,
): DependencyInfo {
  const relativePath = getRelativePath(dep.path, workspaceRoot);
  const extension = dep.path.split(".").pop() ?? "";

  return {
    path: dep.path,
    relativePath,
    type: dep.type,
    line: dep.line,
    module: dep.module,
    extension,
    ...(dep.typeOnly ? { typeOnly: true } : {}),
  };
}

/**
 * Get relative path from workspace root
 * Cross-platform safe: uses Node.js path.relative which handles
 * Windows drive letters and path separators correctly.
 *
 * @param absolutePath - The absolute path to convert
 * @param workspaceRoot - The workspace root directory
 * @returns Relative path with forward slashes (for consistent output)
 */
export const getRelativePath = _getRelativePath;
