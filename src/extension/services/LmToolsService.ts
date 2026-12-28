/**
 * LmToolsService — registers Graph-It-Live analyzer tools as native VS Code
 * Language Model Tools (`vscode.lm.registerTool`).
 *
 * This is separate from the MCP server:
 *   - MCP targets external clients (Claude Desktop, Cursor, …)
 *   - LM Tools target Copilot Chat inside VS Code directly
 *
 * Architecture rule: this file IS in the extension layer and MAY import vscode.
 */

import { existsSync, realpathSync, statSync } from 'node:fs';
import { IndexCache } from '@/analyzer/cache/IndexCache';
import type { CallGraphIndexer } from '@/analyzer/callgraph/CallGraphIndexer';
import { LspCallHierarchyAnalyzer } from '@/analyzer/LspCallHierarchyAnalyzer';
import { ReviewGateAnalyzer } from '@/analyzer/ReviewGateAnalyzer';
import { ReviewCache } from '@/analyzer/cache/ReviewCache';
import { reportOutOfRootImports } from '@/analyzer/utils/workspaceBoundary';
import { filesOutsideProjectsField } from '@/analyzer/utils/filesOutsideProjects';
import { skippedFilesField, visibleText } from '@/analyzer/utils/skippedFiles';
import { unresolvedImportsField } from '@/analyzer/utils/unresolvedImports';
import { assertUnusedExportsSupported, confidenceHint, filterByConfidence, scanDeadCode, scanUnreferencedFiles } from '@/analyzer/deadcode/DeadCodeScanner';
import type { DeadCodeConfidence } from '@/analyzer/deadcode/deadCodeConfidence';
import {
  ExportArchitectureDiagramParamsSchema,
  FilePathSchema,
  FindDecoratorsParamsSchema,
  FindUnusedSymbolsParamsSchema,
  GetImpactAnalysisParamsSchema,
  createErrorResponse,
  createSuccessResponse,
  INVALIDATE_FILES_MAX,
  QueryNaturalLanguageParamsSchema,
  CrawlDependencyGraphParamsSchema,
  QueryCallGraphParamsSchema,
  ReviewPrParamsSchema,
  ScanDeadCodeParamsSchema,
  SymbolNameSchema,
  toolSchemas,
  type ExportArchitectureDiagramParams,
  type FindDecoratorsParams,
  type GraphContextParams,
  type QueryNaturalLanguageParams,
  type ReviewPrParams,
} from '@/mcp/types';
import { formatToolResponse, type ResponseFormat } from '@/mcp/responseFormatter';
import { formatParamIssues, parseToolParams } from '@/mcp/paramIssues';
import { z, type ZodType } from 'zod/v4';
import { LM_RESPONSE_FORMAT_PROPERTY } from '@/mcp/toolDescriptions';
import type { Dependency, SymbolDependency } from '@/analyzer/types';
import { closestNames, closestPathsHint, symbolNotFoundMessage } from '@/analyzer/utils/SymbolLookup';
import { notIndexedMessage, notIndexedReason } from '@/analyzer/callgraph/CallGraphSymbolLookup';
import { fileExtToLang } from '@/analyzer/callgraph/GraphExtractor';
import { createIgnoreMatcher, isSupportedSourceFile, shouldSkipDirectory } from '@/analyzer/SourceFileFilters';
import { assertSelectorLanguage, CSHARP_FILE, csharpLogicGraph, verifyCsharpUsage } from '@/mcp/tools/csharpCallGraph';
import { readCurrentFile } from '@/analyzer/utils/currentFile';
import { INIT_FAILED, initCSharpSignatures } from '@/analyzer/languages/csharpSignatureParser';
import { PYTHON_INIT_FAILED, initPythonSignatures } from '@/analyzer/languages/pythonSignatureParser';
import { projectNotesField, readBounded } from '@/mcp/shared/helpers';
import { isProjectFamilyFile, MAX_PROJECT_LINKS_SHOWN } from '@/shared/constants';
import {
  csharpCallFlow,
  CALL_GRAPH_NOT_BUILT,
  csharpImpact,
  csharpMemberId,
  csharpTrace,
  type CsharpToolContext,
  lmMemberImpact,
} from './LmCsharpTools';
import {
  ambiguousOwners,
  asksBareName,
  checkImpactSymbol,
  unverifiedNote,
  indexedNodes,
  listLimited,
  noCallerNote,
  ownersOf,
  PARTIAL_CALLERS_NOTE,
  routeWithSymbols,
  symbolsOf,
  TYPE_KINDS,
  unroutedMemberNote,
  type MemberImpactAnswer,
  type RouteRequest,
} from '@/mcp/tools/memberCallGraph';
import { mapWithConcurrency } from '@/shared/concurrency';
import { convertSpiderToLspFormat } from '@/shared/converters';
import { normalizePath } from '@/shared/path';
import {
  isPathWithinRoot,
  toWorkspaceRelativePath,
  validateWorkspacePath,
} from '@/shared/pathSecurity';
import { detectLanguageFromExtension } from '@/shared/utils/languageDetection';
import * as nodePath from 'node:path';
import { isSkipError, skipSentence } from '../../analyzer/utils/skippedFiles';
import * as vscode from 'vscode';
import type { GraphProvider } from '../GraphProvider';
import type { VsCodeLogger } from '../extensionLogger';

// ─── Input types for each tool ────────────────────────────────────────────────

interface FindReferencingFilesInput {
  targetPath: string;
}

interface AnalyzeDependenciesInput {
  filePath: string;
}

interface CrawlDependencyGraphInput {
  entryFile: string;
  maxDepth?: number;
}

interface GetSymbolGraphInput {
  filePath: string;
}

interface FindUnusedSymbolsInput {
  filePath: string;
  minConfidence?: DeadCodeConfidence;
}

type GraphContextInput = GraphContextParams;

interface GetSymbolCallersInput {
  filePath: string;
  symbolName: string;
  includeTypeOnly?: boolean;
}

interface GetImpactAnalysisInput {
  filePath: string;
  symbolName: string;
  symbolId?: string;
  startLine?: number;
  includeTransitive?: boolean;
  maxDepth?: number;
}

interface ParseImportsInput {
  filePath: string;
}

interface GenerateCodemapInput {
  filePath: string;
}

interface ExpandNodeInput {
  filePath: string;
  knownPaths?: string[];
  extraDepth?: number;
}

interface VerifyDependencyUsageInput {
  sourceFile: string;
  targetFile: string;
}

interface InvalidateFilesInput {
  filePaths: string[];
}

interface GetSymbolDependentsInput {
  filePath: string;
  symbolName: string;
  symbolId?: string;
  startLine?: number;
}

interface TraceFunctionExecutionInput {
  filePath: string;
  symbolName: string;
  symbolId?: string;
  startLine?: number;
  maxDepth?: number;
}

interface AnalyzeFileLogicInput {
  filePath: string;
}

interface ResolveModulePathInput {
  fromFile: string;
  moduleSpecifier: string;
}

interface AnalyzeBreakingChangesInput {
  filePath: string;
  oldContent: string;
  symbolName?: string;
  newContent?: string;
}

interface QueryCallGraphInput {
  filePath: string;
  symbolName: string;
  symbolId?: string;
  startLine?: number;
  direction?: 'callers' | 'callees' | 'both';
  depth?: number;
  relationTypes?: string[];
}

interface ScanDeadCodeInput {
  scopePath?: string;
  maxFiles?: number;
  minConfidence?: DeadCodeConfidence;
  unreferencedFiles?: boolean;
}

// ─── Service options ──────────────────────────────────────────────────────────

interface LmToolsServiceOptions {
  provider: GraphProvider;
  logger: VsCodeLogger;
  /** Locates the WASM parsers review_pr needs to read import cycles outside JS/TS. */
  extensionPath?: string;
}

// ─── Local path helper (mirrors mcp/shared/helpers without importing MCP) ────

function toRelativePath(absolutePath: string, workspaceRoot: string): string {
  const rel = nodePath.relative(workspaceRoot, absolutePath);
  if (rel.startsWith('..') || nodePath.isAbsolute(rel)) {
    return absolutePath;
  }
  return rel.replaceAll('\\', '/');
}

/** Tools with no MCP twin whose parameters are checked as strictly. */
const LM_ONLY_SCHEMAS: Partial<Record<string, ZodType>> = {
  get_symbol_callers: z.object({ filePath: FilePathSchema, symbolName: SymbolNameSchema, includeTypeOnly: z.boolean().optional() }).strict(),
  get_symbol_dependents: GetImpactAnalysisParamsSchema.omit({ includeTransitive: true, maxDepth: true }),
};

const NO_KEYS: ReadonlySet<string> = new Set();
/** Keys whose values are source text kept as written, per LM tool: paths in them are already workspace-relative. */
const UNREDACTED_KEYS: Partial<Record<string, ReadonlySet<string>>> = {
  'graph-it-live_find_decorators': new Set(['arguments']),
};

/** Parameter names as the MCP tool's; next steps name the LM tools. */
const LM_DECORATOR_STYLE = {
  option: (name: string) => name,
  next: (args: string) => `graph-it-live_find_decorators ${args}`,
  reindex: 'graph-it-live_rebuild_index',
};

const CALL_GRAPH_UNAVAILABLE =
  'Call graph index not available. Open the Call Graph panel (graph-it-live.showCallGraph) first to build the index.';

function stripFilePrefix(symbolId: string): string {
  const idx = symbolId.lastIndexOf(':');
  return idx >= 0 ? symbolId.slice(idx + 1) : symbolId;
}

const FILE_SCOPE_SUFFIX = ':(file)';

function symbolFilePath(symbolId: string): string {
  const idx = symbolId.lastIndexOf(':');
  return idx > 0 ? symbolId.slice(0, idx) : symbolId;
}

interface LmCallerInfo {
  callerSymbolId: string;
  callerFilePath: string;
  callerRelativePath: string;
  line: number | null;
  isTypeOnly: boolean;
  /** How the caller reaches the symbol: a call, a runtime reference (`<Card />`, `onClick={save}`) or a type use */
  relation: 'CALLS' | 'REFERENCES' | 'USES';
}

interface SymbolCallersAnswer {
  callers: LmCallerInfo[];
  source: 'call-graph' | 'symbol-dependents';
  note?: string;
}

/** The symbol a `get_symbol_callers` request asks for, with the call graph and the file that declares it. */
interface SymbolCallersQuery extends RouteRequest {
  db: ReturnType<CallGraphIndexer['getDb']>;
  label: string;
  includeTypeOnly: boolean;
  /** What the symbol graph lists, read before the index: ids and edges are read with no wait between them. */
  symbols: Awaited<ReturnType<typeof symbolsOf>>;
}

type IndexedNode = ReturnType<typeof indexedNodes>[number];

/** The index rows that answer a request: `asked` are the names the symbol graph knows them by. */
interface ChosenSymbol {
  shownName: string;
  ids: string[];
  asked: string[];
  several: boolean;
  /** Why an answer without a caller is refused instead of returned. */
  unsure?: string;
  remark?: string;
}

const VALUE_USES_NOTE = 'A use as a value (passed as an argument, stored in a variable) may be missing too.';

const MAX_SHOWN_NAME_CHARS = 200;

/** A name read from a source file or a request, safe to show and short enough to repeat. */
function shownName(name: string): string {
  return visibleText(name.length > MAX_SHOWN_NAME_CHARS ? `${name.slice(0, MAX_SHOWN_NAME_CHARS)}…` : name);
}

const TYPE_USES_NOTE = 'Only type uses were found: pass includeTypeOnly to list them.';

/** The closest files, or nothing in a folder that cannot be listed: the system error would show an absolute path. */
function closestFilesHint(filePath: string, rootDir: string): string {
  try {
    return visibleText(closestPathsHint(filePath, rootDir));
  } catch {
    return '';
  }
}

/** The message of an error of the callers tool; a system error (`sqljs.wasm` missing) would show an absolute path. */
function callersErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'The callers could not be determined.';
  const { syscall, code } = error as NodeJS.ErrnoException;
  if (syscall === undefined) return error.message;
  return `The call graph index could not be read (${code}). Reload the VS Code window; if it fails again, reinstall Graph-It-Live.`;
}

/** The label of a file to analyze; a missing path, a folder or a device is an error, never a symbol without callers. */
function requireRegularFile(filePath: string, rootDir: string): string {
  const label = visibleText(toWorkspaceRelativePath(filePath, rootDir));
  let stats: ReturnType<typeof statSync> | undefined;
  try {
    stats = statSync(filePath, { throwIfNoEntry: false });
  } catch {
    throw new Error(`${label} cannot be read.`);
  }
  if (!stats) throw new Error(`File not found: ${label}.${closestFilesHint(filePath, rootDir)}`);
  if (!stats.isFile()) throw new Error(`filePath must name a file: ${label || '.'} is not one.`);
  return label;
}

/** The workspace-relative target of a path that goes through a symbolic link, itself or one of its folders. */
function linkTarget(filePath: string, rootDir: string): string | undefined {
  try {
    const realRoot = realpathSync(rootDir);
    const real = realpathSync(filePath);
    const direct = nodePath.join(realRoot, nodePath.relative(rootDir, filePath));
    return normalizePath(real) === normalizePath(direct) ? undefined : toWorkspaceRelativePath(real, realRoot);
  } catch {
    // Deleted meanwhile; the system error would show an absolute path.
    return undefined;
  }
}

/** Why the workspace walk leaves a file out of the index, and what to ask instead. */
function unwalkedMessage(filePath: string, rootDir: string, label: string): string | undefined {
  const undetermined = 'so its callers could not be determined.';
  if (!isPathWithinRoot(filePath, rootDir)) {
    const name = visibleText(nodePath.basename(filePath));
    return `${name} is outside the indexed workspace folder, ${undetermined} Open its folder alone in VS Code, then ask again.`;
  }
  const target = linkTarget(filePath, rootDir);
  if (target !== undefined) {
    return `${label} is reached through a symbolic link, which the call graph index does not follow, ${undetermined} Ask for ${visibleText(target)}.`;
  }
  if (fileExtToLang(filePath) === null) return `${label} is not in a language the call graph index supports, ${undetermined}`;
  // The walk reads the extension as written.
  if (!isSupportedSourceFile(nodePath.basename(filePath))) {
    return `${label} is left out of the call graph index (its extension is not in lower case), ${undetermined}`;
  }
  const relative = nodePath.relative(rootDir, filePath);
  const folders = relative.split(nodePath.sep).slice(0, -1);
  if (folders.some((folder) => shouldSkipDirectory(folder, true)) || createIgnoreMatcher(rootDir)(relative, false)) {
    return `${label} is left out of the call graph index (ignored folder, .gitignore or .graphitignore), ${undetermined}`;
  }
  return undefined;
}

/**
 * A file without a `file_index` row has no node either, like a barrel: only the row tells them apart. A row is not
 * enough: Show Call Graph adds one for a file the walk leaves out, without the files that call it.
 */
function requireIndexedFile(db: SymbolCallersQuery['db'], filePath: string, rootDir: string, label: string): void {
  const unwalked = unwalkedMessage(filePath, rootDir, label);
  if (unwalked !== undefined) throw new Error(unwalked);
  const reason = notIndexedReason(db, filePath);
  if (reason !== undefined) throw new Error(notIndexedMessage(label, reason));
  if (db.exec('SELECT 1 FROM file_index WHERE path = ?', [normalizePath(filePath)]).length === 0) {
    throw new Error(`${label} is not in the call graph index, so its callers could not be determined. Ask graph-it-live_get_symbol_dependents, which does not read that index.`);
  }
}

const listedLines = (nodes: IndexedNode[]): string => listLimited(nodes.map((node) => String(node.startLine + 1)));

/** `Owner.name` of the members called `name`, with their line. */
function membersNamed(nodes: IndexedNode[], name: string, lang: string): string[] {
  const owners = ownersOf(nodes);
  return nodes.flatMap((node) => {
    const owner = node.name === name && !TYPE_KINDS.has(node.type) ? owners.get(node)?.names[0] : undefined;
    // A Java member named like its type is a constructor: its uses are those of the type.
    if (owner === undefined || (lang === 'java' && owner.slice(owner.lastIndexOf('.') + 1) === name)) return [];
    return [`${shownName([owner, name].join('.'))} (line ${node.startLine + 1})`];
  });
}

/** The top-level declarations of the name, else its local functions; never a member. */
function chooseDeclared(nodes: IndexedNode[], symbolName: string, lang: string): ChosenSymbol | undefined {
  const owners = ownersOf(nodes);
  const named = nodes.filter((node) => node.name === symbolName);
  const top = named.filter((node) => owners.get(node) && (TYPE_KINDS.has(node.type) || owners.get(node)?.names.length === 0));
  const chosen = top.length > 0 ? top : named.filter((node) => owners.get(node) === null);
  if (chosen.length === 0) return undefined;
  const shown = shownName(symbolName);
  const remarks: string[] = [];
  if (top.length === 0) remarks.push(`'${shown}' is a local function (line ${listedLines(chosen)}).`);
  const repeated = chosen.length > 1 ? `'${shown}' is declared several times (lines ${listedLines(chosen)})` : undefined;
  if (repeated) remarks.push(`${repeated}; their callers are merged.`);
  const members = membersNamed(nodes, symbolName, lang);
  if (members.length > 0) remarks.push(`Members of the same name are not included: ${listLimited(members)}. Ask for one by its qualified name.`);
  return {
    shownName: shown,
    ids: chosen.map((node) => node.id),
    // The symbol graph lists no local: asked the name, it would answer for another binding.
    asked: top.length > 0 ? [symbolName] : [],
    several: top.length > 1,
    // Calls of one name declared twice can be missing from the index: no caller found proves nothing.
    unsure: repeated && `${repeated}.`,
    remark: remarks.join(' ') || undefined,
  };
}

function chooseSymbol(query: SymbolCallersQuery, nodes: IndexedNode[]): ChosenSymbol | undefined {
  const lang = fileExtToLang(query.filePath) ?? '';
  const route = routeWithSymbols(query, lang, nodes, query.symbols, query.label);
  if (!route) return chooseDeclared(nodes, query.symbolName, lang);
  const qualified = `${route.owner}.${route.name}`;
  // Two classes of one name: the index can miss the calls of either.
  const ownerName = route.owner.slice(route.owner.lastIndexOf('.') + 1);
  const owners = nodes.filter((node) => TYPE_KINDS.has(node.type) && node.name === ownerName);
  return {
    unsure: owners.length > 1 ? `'${shownName(ownerName)}' is declared several times (lines ${listedLines(owners)}).` : undefined,
    shownName: shownName(qualified),
    ids: route.roots.map((root) => root.id),
    asked: asksBareName(query, lang, nodes, route) ? [qualified, route.name] : [qualified],
    several: false,
  };
}

/** Whether anything in the index points at the symbol, whatever the relation, its own type uses aside. */
function hasRelation(db: SymbolCallersQuery['db'], ids: string[]): boolean {
  const marks = ids.map(() => '?').join(',');
  const sql = `SELECT 1 FROM edges WHERE target_id IN (${marks}) AND NOT (type_relation = 'USES' AND source_id IN (${marks})) LIMIT 1`;
  return db.exec(sql, [...ids, ...ids]).length > 0;
}

function undeterminedMessage(shown: string, label: string, suggestions: string[] = []): string {
  const next = suggestions.length > 0 ? `Did you mean: ${suggestions.map(shownName).join(', ')}?` : 'Search the workspace text for the name.';
  return `Callers of '${shown}' in ${label} could not be determined. ${next}`;
}

async function dependentsOf(query: SymbolCallersQuery, names: string[]): Promise<SymbolDependency[]> {
  try {
    // One after the other: symbol analysis is not safe under parallel calls.
    const first = names.length > 0 ? await query.spider.getSymbolDependents(query.filePath, names[0]) : [];
    const second = names.length > 1 ? await query.spider.getSymbolDependents(query.filePath, names[1]) : [];
    // A type that names itself is not its own caller.
    const self = `${normalizePath(query.filePath)}:${query.symbolName}`;
    return [...first, ...second].filter((dep) => !(dep.isTypeOnly && dep.sourceSymbolId === self));
  } catch {
    // The cause may hold an absolute path.
    throw new Error(undeterminedMessage(shownName(query.symbolName), query.label));
  }
}

const lastName = (symbolId: string): string => {
  const name = symbolId.slice(symbolId.lastIndexOf(':') + 1);
  return name.slice(name.lastIndexOf('.') + 1);
};

/** The callers of the call graph, then those only the symbol graph knows. */
function mergeCallers(indexed: LmCallerInfo[], others: LmCallerInfo[]): LmCallerInfo[] {
  const key = (caller: LmCallerInfo) => `${normalizePath(caller.callerFilePath)}:${lastName(caller.callerSymbolId)}`;
  const seen = new Set(indexed.map(key));
  const files = new Set(indexed.map((caller) => normalizePath(caller.callerFilePath)));
  return [...indexed, ...others.filter((caller) => !seen.has(key(caller))
    && !(caller.callerSymbolId.endsWith(FILE_SCOPE_SUFFIX) && files.has(normalizePath(caller.callerFilePath))))];
}

/** What the answer does not prove, then what was chosen. */
function callersNote(shown: string, found: number, typeUsesLeftOut: boolean, remark: string | undefined): string {
  const notes = [found > 0 ? `${PARTIAL_CALLERS_NOTE} ${VALUE_USES_NOTE}` : noCallerNote(shown)];
  if (found === 0 && typeUsesLeftOut) notes.push(TYPE_USES_NOTE);
  if (remark) notes.push(remark);
  return notes.join(' ');
}

/** Which edge of a caller wins: a call over a reference over a type-only use. */
const CALLER_RELATION_RANK: Record<LmCallerInfo['relation'], number> = { CALLS: 0, REFERENCES: 1, USES: 2 };

function dependentRelation(dep: { isTypeOnly?: boolean; relation?: 'REFERENCES' }): LmCallerInfo['relation'] {
  if (dep.isTypeOnly) return 'USES';
  return dep.relation ?? 'CALLS';
}

/** Every LM tool accepts `response_format` (default TOON); any other value is refused by registerTool. */
function readResponseFormat(input: unknown): ResponseFormat {
  const value = (input as { response_format?: unknown } | undefined)?.response_format;
  return LM_RESPONSE_FORMAT_PROPERTY.enum.find((format) => format === value) ?? 'toon';
}

/** The refusal of a `response_format` outside the enum, or undefined when it is absent or valid (#769). */
function invalidResponseFormat(input: unknown): string | undefined {
  const value = (input as { response_format?: unknown } | undefined)?.response_format;
  if (value === undefined || (LM_RESPONSE_FORMAT_PROPERTY.enum as readonly unknown[]).includes(value)) return undefined;
  return `"response_format" must be one of ${LM_RESPONSE_FORMAT_PROPERTY.enum.join(', ')}; got ${JSON.stringify(value)}.`;
}

/** The tool parameters without the output format, for the MCP schemas that refuse unknown keys. */
function withoutResponseFormat(input: unknown): unknown {
  if (typeof input !== 'object' || input === null) return input;
  const { response_format: _format, ...params } = input as Record<string, unknown>;
  return params;
}

const INDEX_PASS_STATES = new Set(['counting', 'indexing', 'validating']);

/** The message of an `errorResult()` payload: an object whose only key is `error`. */
function readErrorMessage(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return undefined;
  const entries = Object.entries(payload);
  const [key, value] = entries[0] ?? [];
  return entries.length === 1 && key === 'error' && typeof value === 'string' ? value : undefined;
}

// ─── Service ─────────────────────────────────────────────────────────────────

export class LmToolsService {
  private readonly provider: GraphProvider;
  private readonly logger: VsCodeLogger;
  private readonly extensionPath?: string;

  constructor(options: LmToolsServiceOptions) {
    this.provider = options.provider;
    this.logger = options.logger;
    this.extensionPath = options.extensionPath;
  }

  /**
   * Register all LM tools. Returns an array of Disposable objects.
   * Returns an empty array if VS Code doesn't support native LM tools.
   */
  registerAll(): vscode.Disposable[] {
    if (!('registerTool' in (vscode.lm as Record<string, unknown>))) {
      this.logger.warn('vscode.lm.registerTool not available — Native LM Tools disabled.');
      return [];
    }
    this.logger.info('Registering Graph-It-Live native Language Model Tools');
    return [
      this.registerFindReferencingFiles(),
      this.registerAnalyzeDependencies(),
      this.registerCrawlDependencyGraph(),
      this.registerGetSymbolGraph(),
      this.registerFindUnusedSymbols(),
      this.registerGetSymbolCallers(),
      this.registerGetImpactAnalysis(),
      this.registerGetIndexStatus(),
      this.registerParseImports(),
      this.registerGenerateCodemap(),
      this.registerExpandNode(),
      this.registerVerifyDependencyUsage(),
      this.registerInvalidateFiles(),
      this.registerRebuildIndex(),
      this.registerGetSymbolDependents(),
      this.registerTraceFunctionExecution(),
      this.registerAnalyzeFileLogic(),
      this.registerResolveModulePath(),
      this.registerAnalyzeBreakingChanges(),
      this.registerQueryCallGraph(),
      this.registerFindDecorators(),
      this.registerScanDeadCode(),
      this.registerGraphContext(),
      this.registerReviewPr(),
      this.registerQueryNaturalLanguage(),
      this.registerExportArchitectureDiagram(),
    ];
  }

  // ─── Shared helpers ───────────────────────────────────────────────────────

  private errorResult(message: string): vscode.LanguageModelToolResult {
    return new vscode.LanguageModelToolResult([
      new vscode.LanguageModelTextPart(JSON.stringify({ error: message })),
    ]);
  }

  private registerTool<T>(
    name: string,
    tool: vscode.LanguageModelTool<T>,
  ): vscode.Disposable {
    return vscode.lm.registerTool<T>(name, {
      ...tool,
      invoke: async (options, token) => {
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        const formatError = invalidResponseFormat(options.input);
        if (formatError !== undefined) return this.errorResult(formatError);
        // A tool with an MCP twin takes exactly its parameters: unknown or invalid ones are refused (#769).
        const shortName = name.replace('graph-it-live_', '');
        const schema = (toolSchemas as Partial<Record<string, ZodType>>)[shortName] ?? LM_ONLY_SCHEMAS[shortName];
        const validation = schema === undefined ? undefined : parseToolParams(schema, withoutResponseFormat(options.input));
        if (validation?.success === false) return this.errorResult(validation.error);
        const startedAt = Date.now();
        const result = await tool.invoke(options, token);
        return result
          ? this.encodeToolResult(name, result, readResponseFormat(options.input), startedAt)
          : result;
      },
    });
  }

  /**
   * Redacts every JSON text part, then encodes it like the MCP server does:
   * `json` keeps the redacted payload as is, `toon` and `markdown` go through
   * the shared MCP formatter with the error and freshness envelope.
   */
  private encodeToolResult(
    name: string,
    result: vscode.LanguageModelToolResult,
    format: ResponseFormat,
    startedAt: number,
  ): vscode.LanguageModelToolResult {
    const content: Array<
      vscode.LanguageModelTextPart | vscode.LanguageModelPromptTsxPart
    > = result.content.map((part) => {
      if (!(part instanceof vscode.LanguageModelTextPart)) {
        return part as vscode.LanguageModelPromptTsxPart;
      }
      let payload: unknown;
      try {
        payload = this.redactPublicValue(JSON.parse(part.value) as unknown, UNREDACTED_KEYS[name]);
      } catch {
        return part;
      }
      if (format === 'json') return new vscode.LanguageModelTextPart(JSON.stringify(payload));
      const error = readErrorMessage(payload);
      const executionTimeMs = Date.now() - startedAt;
      const workspaceRoot = this.getWorkspaceRoot() ?? '';
      const response = error === undefined
        ? createSuccessResponse(payload, executionTimeMs, workspaceRoot, undefined, this.freshness())
        : createErrorResponse<unknown>(error, executionTimeMs, workspaceRoot);
      const mcpToolName = name.replace('graph-it-live_', 'graphitlive_');
      return new vscode.LanguageModelTextPart(formatToolResponse(response, format, mcpToolName).content[0].text);
    });
    return new vscode.LanguageModelToolResult(content);
  }

  /**
   * `indexedAt` is the end of the last full index pass. The extension re-analyzes
   * each changed file on its own, so results lag only while an index pass or a
   * file change job is still running.
   */
  private freshness(): { indexedAt: string | null; stale: boolean } | undefined {
    const spider = this.provider.getSpiderForLmTools();
    if (!spider) return undefined;
    const { completedAt, state } = spider.getIndexStatus();
    return {
      indexedAt: completedAt === undefined ? null : new Date(completedAt).toISOString(),
      stale: INDEX_PASS_STATES.has(state) || (this.provider.fileChangeScheduler?.getPendingCount() ?? 0) > 0,
    };
  }

  /** `unredacted`: keys holding source text, never paths (decorator arguments such as `'/users'`). */
  private redactPublicValue(value: unknown, unredacted: ReadonlySet<string> = NO_KEYS): unknown {
    if (typeof value === 'string' && nodePath.isAbsolute(value)) {
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const relative = toWorkspaceRelativePath(value, folder.uri.fsPath);
        if (!relative.startsWith('[external:')) return relative;
      }
      return `[external:${nodePath.basename(value)}]`;
    }
    if (Array.isArray(value)) return value.map((item) => this.redactPublicValue(item, unredacted));
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, unredacted.has(key) ? child : this.redactPublicValue(child, unredacted)]),
    );
  }

  private getWorkspaceRoot(): string | undefined {
    return this.provider.getWorkspaceRoot();
  }

  private csharpContext(spider: NonNullable<ReturnType<GraphProvider['getSpiderForLmTools']>>, rootDir: string): CsharpToolContext {
    return { rootDir, extensionPath: this.extensionPath, spider, callGraph: this.provider.getCallGraphViewServiceForLmTools() };
  }

  /** The context of a C# answer; a C# tool without an open workspace is an error, not an empty answer. */
  private requireToolContext(spider: NonNullable<ReturnType<GraphProvider['getSpiderForLmTools']>>): CsharpToolContext {
    const rootDir = this.getWorkspaceRoot();
    if (!rootDir) throw new Error('No workspace open.');
    return this.csharpContext(spider, rootDir);
  }

  private resolveWorkspacePath(inputPath: string): string {
    if (inputPath.length > 1024 || inputPath.includes('\0')) {
      throw new Error('File path must be at most 1024 characters, without null bytes.');
    }

    // Workspace-relative paths resolve against the analyzed folder, like the MCP tools (#769).
    const root = this.getWorkspaceRoot();
    const resolvedPath = nodePath.isAbsolute(inputPath) || root === undefined
      ? nodePath.resolve(inputPath)
      : nodePath.resolve(root, inputPath);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      try {
        validateWorkspacePath(resolvedPath, folder.uri.fsPath);
        return resolvedPath;
      } catch {
        // Try the next root in a multi-root workspace.
      }
    }
    throw new Error('File path must remain inside an open workspace folder.');
  }

  // ─── Tool: find_referencing_files ─────────────────────────────────────────

  private registerFindReferencingFiles(): vscode.Disposable {
    return this.registerTool<FindReferencingFilesInput>(
      'graph-it-live_find_referencing_files',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<FindReferencingFilesInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const targetPath = this.resolveWorkspacePath(options.input.targetPath);
          const rootDir = this.getWorkspaceRoot();
          try {
            const relative = (p: string) => (rootDir ? toRelativePath(p, rootDir) : p);
            // Same rule as the MCP tool (#958): a project-family target lists its project links; a `.cs` stays code-only and adds its owners.
            const projectTarget = isProjectFamilyFile(targetPath);
            if (projectTarget && !existsSync(targetPath)) throw new Error(`File not found: ${relative(targetPath)}`);
            const projectLinks = projectTarget || /\.cs$/i.test(targetPath) ? spider.findProjectLinksTo(targetPath) : undefined;
            const references = projectTarget ? (projectLinks?.links ?? []) : await spider.findReferencingFilesThroughBarrels(targetPath);
            const owners = !projectTarget && projectLinks ? projectLinks.links.map((link) => relative(link.path)) : [];
            const none = projectTarget && references.length === 0 && projectLinks?.notes.problems.length === 0 ? [`no solution, project or import names ${relative(targetPath)}`] : [];
            const cut = owners.length > MAX_PROJECT_LINKS_SHOWN ? [`${owners.length - MAX_PROJECT_LINKS_SHOWN} owning projects not listed (limit ${MAX_PROJECT_LINKS_SHOWN})`] : [];
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  targetPath,
                  referencingFileCount: references.length,
                  ...(owners.length > 0 ? { owningProjects: owners.slice(0, MAX_PROJECT_LINKS_SHOWN) } : {}),
                  ...projectNotesField(projectLinks?.notes.problems, none, cut),
                  referencingFiles: references.map((ref: Dependency & { via?: string }) => ({
                    path: ref.path,
                    relativePath: relative(ref.path),
                    type: ref.type,
                    line: ref.line,
                    module: ref.module,
                    ...(ref.typeOnly ? { typeOnly: true } : {}),
                    ...(ref.via ? { via: relative(ref.via) } : {}),
                  })),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: analyze_dependencies ──────────────────────────────────────────

  private registerAnalyzeDependencies(): vscode.Disposable {
    return this.registerTool<AnalyzeDependenciesInput>(
      'graph-it-live_analyze_dependencies',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<AnalyzeDependenciesInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          try {
            // A project-family file answers with its project links and the model's notes, as the MCP tool does (#958).
            const projectFile = isProjectFamilyFile(filePath);
            if (projectFile && !existsSync(filePath)) throw new Error(`File not found: ${rootDir ? toRelativePath(filePath, rootDir) : filePath}`);
            const linked = projectFile ? await spider.getProjectLinks(filePath) : undefined;
            // Strict: a file too large or timed out is an error, never an empty list that reads as "no imports" (#960).
            const dependencies = linked ? linked.links : await spider.analyze(filePath, { strict: true });
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  dependencyCount: dependencies.length,
                  ...projectNotesField(linked?.notes.problems, linked?.notes.info),
                  dependencies: dependencies.map((dep) => ({
                    module: dep.module,
                    path: dep.path,
                    relativePath: dep.path && rootDir ? toRelativePath(dep.path, rootDir) : null,
                    type: dep.type,
                    line: dep.line,
                    ...(dep.typeOnly ? { typeOnly: true } : {}),
                  })),
                }),
              ),
            ]);
          } catch (error) {
            return this.dependencyErrorResult(error, filePath, rootDir);
          }
        },
      },
    );
  }

  /** A file skipped on purpose (too large, read timed out) is named with its reason; any other failure keeps its message (#960). */
  private dependencyErrorResult(error: unknown, filePath: string, rootDir: string | undefined): vscode.LanguageModelToolResult {
    if (isSkipError(error)) {
      return this.errorResult(`Cannot analyse dependencies: ${skipSentence(error, rootDir ? toRelativePath(filePath, rootDir) : nodePath.basename(filePath))}.`);
    }
    if (error instanceof Error) return this.errorResult(error.message);
    return this.errorResult(typeof error === 'string' ? error : (JSON.stringify(error) ?? 'Unknown error'));
  }

  // ─── Tool: crawl_dependency_graph ────────────────────────────────────────

  private registerCrawlDependencyGraph(): vscode.Disposable {
    return this.registerTool<CrawlDependencyGraphInput>(
      'graph-it-live_crawl_dependency_graph',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<CrawlDependencyGraphInput>,
          token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const entryFile = this.resolveWorkspacePath(options.input.entryFile);
          const rootDir = this.getWorkspaceRoot() ?? '';
          const controller = new AbortController();
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            // Same paging, token budget, usage filter and communities as the MCP tool (#769).
            const params = CrawlDependencyGraphParamsSchema.parse({ ...(withoutResponseFormat(options.input) as object), entryFile });
            const { crawlDependencyGraph } = await import('../../mcp/tools/graph.js');
            const maxDepth = vscode.workspace.getConfiguration('graph-it-live').get<number>('maxDepth', 50);
            const result = await crawlDependencyGraph({ spider, rootDir, maxDepth }, params, controller.signal);
            return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(result))]);
          } catch (error) {
            if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
              throw new vscode.CancellationError();
            }
            return this.errorResult(error instanceof Error ? error.message : String(error));
          } finally {
            cancellation.dispose();
          }
        },
      },
    );
  }

  // ─── Tool: get_symbol_graph ───────────────────────────────────────────────

  private registerGetSymbolGraph(): vscode.Disposable {
    return this.registerTool<GetSymbolGraphInput>(
      'graph-it-live_get_symbol_graph',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<GetSymbolGraphInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          try {
            const { symbols, dependencies } = await spider.getSymbolGraph(filePath);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  relativePath: rootDir ? toRelativePath(filePath, rootDir) : filePath,
                  symbolCount: symbols.length,
                  dependencyCount: dependencies.length,
                  symbols,
                  dependencies: dependencies.map((dep) => ({
                    ...dep,
                    targetRelativePath: rootDir
                      ? toRelativePath(dep.targetFilePath, rootDir)
                      : dep.targetFilePath,
                  })),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: find_unused_symbols ───────────────────────────────────────────

  private registerFindUnusedSymbols(): vscode.Disposable {
    return this.registerTool<FindUnusedSymbolsInput>(
      'graph-it-live_find_unused_symbols',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<FindUnusedSymbolsInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          const minConfidence = FindUnusedSymbolsParamsSchema.shape.minConfidence.safeParse(options.input.minConfidence);
          if (!minConfidence.success) {
            return this.errorResult(`minConfidence: ${minConfidence.error.issues[0]?.message ?? 'invalid value'}`);
          }
          const min = minConfidence.data ?? 'high';
          try {
            assertUnusedExportsSupported(filePath, rootDir ?? nodePath.dirname(filePath));
            const [found, exported] = await Promise.all([
              spider.findUnusedSymbols(filePath),
              spider.getExportedSymbols(filePath),
            ]);
            const { listed: unusedSymbols, byConfidence } = filterByConfidence(found, min);
            const hint = confidenceHint(byConfidence, min, unusedSymbols.length > 0 ? [filePath] : []);
            const exportedCount = exported.length;
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  relativePath: rootDir ? toRelativePath(filePath, rootDir) : filePath,
                  unusedCount: unusedSymbols.length,
                  totalExportedSymbols: exportedCount,
                  unusedPercentage:
                    exportedCount > 0
                      ? Math.round((found.length / exportedCount) * 100)
                      : 0,
                  unusedSymbols,
                  minConfidence: min,
                  byConfidence,
                  ...(hint ? { hint } : {}),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: get_symbol_callers ─────────────────────────────────────────────

  private registerGetSymbolCallers(): vscode.Disposable {
    return this.registerTool<GetSymbolCallersInput>(
      'graph-it-live_get_symbol_callers',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<GetSymbolCallersInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const { symbolName, includeTypeOnly = false } = options.input;
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          try {
            const { callers, source, note }: SymbolCallersAnswer = rootDir !== undefined && CSHARP_FILE.test(filePath)
              ? { callers: await this.collectCsharpCallers(this.csharpContext(spider, rootDir), filePath, symbolName, includeTypeOnly), source: 'call-graph' }
              : await this.collectSymbolCallers(this.requireToolContext(spider), filePath, symbolName, includeTypeOnly);
            const typeOnlyCallerCount = callers.filter((c) => c.isTypeOnly).length;
            const referenceCallerCount = callers.filter((c) => c.relation === 'REFERENCES').length;
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  symbolName,
                  source,
                  callerCount: callers.length,
                  runtimeCallerCount: callers.length - typeOnlyCallerCount,
                  typeOnlyCallerCount,
                  referenceCallerCount,
                  callers,
                  callerFiles: [...new Set(callers.map((c) => c.callerFilePath))],
                  ...(note ? { note } : {}),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(callersErrorMessage(error));
          }
        },
      },
    );
  }

  /**
   * The call graph index with pending edits applied, or null while none was built (the panel or the
   * background pre-index builds it). Throws `call graph is re-indexing, retry` during a full re-index.
   */
  private freshCallGraphIndexer(): Promise<CallGraphIndexer | null> {
    const service = this.provider.getCallGraphViewServiceForLmTools();
    const root = this.getWorkspaceRoot();
    if (!service || !root || !(service.getCallGraphIndexerForLmTools() ?? service.isIndexLoading())) return Promise.resolve(null);
    return service.ensureFreshForQuery(root);
  }

  /**
   * The callers of exactly the symbol asked in a file that is not C#: a member, else a top-level declaration, else a
   * local function, read from the call graph (built on demand). Anything else is an error, never an empty list.
   */
  private async collectSymbolCallers(
    context: CsharpToolContext,
    filePath: string,
    symbolName: string,
    includeTypeOnly: boolean,
  ): Promise<SymbolCallersAnswer> {
    const { rootDir, spider, callGraph } = context;
    const label = requireRegularFile(filePath, rootDir);
    if (!callGraph) throw new Error(CALL_GRAPH_NOT_BUILT);
    const symbols = await symbolsOf({ filePath, symbolName, rootDir, spider });
    return callGraph.withFreshIndex(rootDir, async (indexer) => {
      const db = indexer.getDb();
      requireIndexedFile(db, filePath, rootDir, label);
      const query: SymbolCallersQuery = { filePath, symbolName, rootDir, spider, db, label, includeTypeOnly, symbols };
      const nodes = indexedNodes(db, filePath);
      const chosen = chooseSymbol(query, nodes);
      return chosen ? this.indexedSymbolCallers(query, chosen) : this.unindexedSymbolCallers(query, nodes);
    });
  }

  private async indexedSymbolCallers(query: SymbolCallersQuery, chosen: ChosenSymbol): Promise<SymbolCallersAnswer> {
    const { db, includeTypeOnly, rootDir, label } = query;
    const all = this.callersOfSymbol(db, chosen.ids, true, rootDir, true);
    const indexed = all.filter((caller) => includeTypeOnly || !caller.isTypeOnly);
    // Asked where the call graph can miss a call: nothing points at the symbol, or the name is declared several times.
    const askSymbolGraph = chosen.several || !hasRelation(db, chosen.ids);
    const dependents = askSymbolGraph ? await dependentsOf(query, chosen.asked) : [];
    const callers = mergeCallers(indexed, this.collectCallersFromDependents(dependents, includeTypeOnly, rootDir));
    const typeUsesLeftOut = !includeTypeOnly && (all.some((caller) => caller.isTypeOnly) || dependents.some((dep) => dep.isTypeOnly));
    if (chosen.unsure && callers.length === 0 && !typeUsesLeftOut) {
      throw new Error(`${undeterminedMessage(chosen.shownName, label)} ${chosen.unsure}`);
    }
    return {
      callers,
      source: indexed.length === 0 && callers.length > 0 ? 'symbol-dependents' : 'call-graph',
      note: callersNote(chosen.shownName, callers.length, typeUsesLeftOut, chosen.remark),
    };
  }

  /** A name the call graph has no row for (constant, `default`, re-export, arrow property): the symbol graph or an error. */
  private async unindexedSymbolCallers(query: SymbolCallersQuery, nodes: IndexedNode[]): Promise<SymbolCallersAnswer> {
    const { symbolName, label, includeTypeOnly, rootDir, symbols } = query;
    const shown = shownName(symbolName);
    const exact = symbols.some((symbol) => symbol.name === symbolName);
    // A Map keeps one entry per name (get and set accessors).
    const qualified = [...new Map(symbols.filter((symbol) => symbol.name.endsWith(`.${symbolName}`)).map((symbol) => [symbol.name, symbol])).values()];
    if (!exact && qualified.length > 1) throw ambiguousOwners(symbolName, qualified, label);
    const asked = !exact && qualified.length === 1 ? qualified[0].name : symbolName;
    const dependents = symbolName.trim() === '' ? [] : await dependentsOf(query, [asked]);
    const callers = this.collectCallersFromDependents(dependents, includeTypeOnly, rootDir);
    if (dependents.length === 0) {
      const members = ownersOf(nodes);
      const names = [...new Set([
        ...symbols.map((symbol) => symbol.name),
        ...nodes.map((node) => [members.get(node)?.names[0], node.name].filter(Boolean).join('.')),
      ])].filter((name) => name !== symbolName);
      const suggestions = closestNames(names, symbolName);
      throw new Error(exact || qualified.length > 0
        ? undeterminedMessage(shown, label, suggestions)
        : symbolNotFoundMessage(shown, `the call graph index of ${label}`, suggestions.map(shownName)));
    }
    const homonyms = membersNamed(nodes, symbolName, fileExtToLang(query.filePath) ?? '');
    const remark = [
      `'${shown}' has no entry in the call graph index: the symbol graph answered.`,
      ...(homonyms.length > 0 ? [`These callers may include those of ${listLimited(homonyms)}.`] : []),
    ].join(' ');
    return {
      callers,
      source: 'symbol-dependents',
      note: callersNote(shown, callers.length, !includeTypeOnly && callers.length === 0, remark),
    };
  }

  /** C# callers: the call graph is built on demand; an unknown or ambiguous name is an error, never an empty list (#913). */
  private async collectCsharpCallers(
    context: CsharpToolContext,
    filePath: string,
    symbolName: string,
    includeTypeOnly: boolean,
  ): Promise<LmCallerInfo[]> {
    const { db, id } = await csharpMemberId(context, { filePath, symbolName });
    return this.callersOfSymbol(db, [id], includeTypeOnly, context.rootDir);
  }

  private callersOfSymbol(
    db: ReturnType<CallGraphIndexer['getDb']>,
    symbolIds: string[],
    includeTypeOnly: boolean,
    rootDir: string | undefined,
    leaveOutOwnTypeUses = false,
  ): LmCallerInfo[] {
    const relations: LmCallerInfo['relation'][] = includeTypeOnly ? ['CALLS', 'REFERENCES', 'USES'] : ['CALLS', 'REFERENCES'];
    const edges = symbolIds.flatMap((id) => this.callGraphBfs(db, id, 'callers', 1, relations)) as Array<{
      relation: LmCallerInfo['relation']; sourceId: string; sourceLine: number; sourceName: string; sourceFile: string;
    }>;

    // One entry per caller symbol: its first edge of the strongest relation (call, then reference, then type use).
    const byCaller = new Map<string, LmCallerInfo>();
    for (const edge of edges) {
      // A type that names itself, or declarations of one name that name each other, are not callers; a recursion is.
      if (leaveOutOwnTypeUses && edge.relation === 'USES' && symbolIds.includes(edge.sourceId)) continue;
      const callerSymbolId = `${edge.sourceFile}:${edge.sourceName}`;
      const existing = byCaller.get(callerSymbolId);
      if (existing && CALLER_RELATION_RANK[existing.relation] <= CALLER_RELATION_RANK[edge.relation]) continue;
      byCaller.set(callerSymbolId, {
        callerSymbolId,
        callerFilePath: edge.sourceFile,
        callerRelativePath: rootDir ? toRelativePath(edge.sourceFile, rootDir) : edge.sourceFile,
        line: edge.sourceLine + 1, // the call graph stores 0-based lines
        isTypeOnly: edge.relation === 'USES',
        relation: edge.relation,
      });
    }
    return [...byCaller.values()];
  }

  /**
   * Callers the call graph cannot give: symbol-level dependents,
   * without file-level imports and, unless requested, without type-only references.
   * JSX and handler references are labelled REFERENCES; ponytail: other references (e.g. a function passed as a
   * callback argument) count as calls here; exact parity needs the shared index (#173).
   */
  private collectCallersFromDependents(
    dependents: Array<{ sourceSymbolId: string; isTypeOnly?: boolean; relation?: 'REFERENCES' }>,
    includeTypeOnly: boolean,
    rootDir: string | undefined,
  ): LmCallerInfo[] {
    const byCaller = new Map<string, LmCallerInfo>();
    for (const dep of dependents) {
      const isTypeOnly = dep.isTypeOnly === true;
      if (isTypeOnly && !includeTypeOnly) continue;
      const existing = byCaller.get(dep.sourceSymbolId);
      if (existing && (existing.isTypeOnly === false || isTypeOnly)) continue;
      const callerFilePath = symbolFilePath(dep.sourceSymbolId);
      byCaller.set(dep.sourceSymbolId, {
        callerSymbolId: dep.sourceSymbolId,
        callerFilePath,
        callerRelativePath: rootDir ? toRelativePath(callerFilePath, rootDir) : callerFilePath,
        line: null,
        isTypeOnly,
        relation: dependentRelation(dep),
      });
    }
    // Module-level code (`<file>:(file)`) is a real caller (MCP impact keeps it) but adds nothing once a symbol of that file already calls.
    const filesWithSymbolCaller = new Set(
      [...byCaller.values()].filter((c) => !c.callerSymbolId.endsWith(FILE_SCOPE_SUFFIX)).map((c) => normalizePath(c.callerFilePath)),
    );
    return [...byCaller.values()].filter(
      (c) => !c.callerSymbolId.endsWith(FILE_SCOPE_SUFFIX) || !filesWithSymbolCaller.has(normalizePath(c.callerFilePath)),
    );
  }

  // ─── Tool: get_impact_analysis ────────────────────────────────────────────

  private buildImpactItem(
    dep: { sourceSymbolId: string; targetFilePath: string; isTypeOnly?: boolean; relation?: 'REFERENCES' },
    depth: number,
    rootDir: string | undefined,
  ): { symbolId: string; filePath: string; relativePath: string; usageType: 'runtime' | 'type-only'; relation?: 'REFERENCES'; depth: number } {
    // The impacted item is the caller: dep.targetFilePath is the file being changed.
    const callerFilePath = symbolFilePath(dep.sourceSymbolId);
    return {
      symbolId: dep.sourceSymbolId,
      filePath: callerFilePath,
      relativePath: rootDir ? toRelativePath(callerFilePath, rootDir) : callerFilePath,
      usageType: dep.isTypeOnly ? 'type-only' : 'runtime',
      ...(dep.relation && { relation: dep.relation }),
      depth,
    };
  }

  private computeImpactLevel(runtimeCount: number, totalCount: number): 'high' | 'medium' | 'low' {
    if (runtimeCount >= 10 || totalCount >= 20) return 'high';
    if (runtimeCount >= 3 || totalCount >= 5) return 'medium';
    return 'low';
  }

  private processTransitiveDep(
    dep: { sourceSymbolId: string; targetFilePath: string; isTypeOnly?: boolean },
    currentDepth: number,
    maxDepth: number,
    visited: Set<string>,
    rootDir: string | undefined,
    queue: Array<{ symbolId: string; depth: number }>,
    result: ReturnType<LmToolsService['buildImpactItem']>[],
  ): void {
    const sourceKey = normalizePath(dep.sourceSymbolId);
    if (visited.has(sourceKey)) return;
    visited.add(sourceKey);
    result.push(this.buildImpactItem(dep, currentDepth, rootDir));
    if (currentDepth < maxDepth) {
      queue.push({ symbolId: dep.sourceSymbolId, depth: currentDepth + 1 });
    }
  }

  private async collectTransitiveDependents(
    directDependents: Array<{ sourceSymbolId: string; targetFilePath: string; isTypeOnly?: boolean }>,
    spider: ReturnType<GraphProvider['getSpiderForLmTools']> & object,
    maxDepth: number,
    rootDir: string | undefined,
    targetSymbolId: string,
  ): Promise<ReturnType<LmToolsService['buildImpactItem']>[]> {
    // The target is seeded so a mutual recursion never lists it as its own impact.
    const visited = new Set<string>([targetSymbolId, ...directDependents.map((d) => d.sourceSymbolId)].map(normalizePath));
    const transitiveItems: ReturnType<LmToolsService['buildImpactItem']>[] = [];
    // Breadth-first, one depth level at a time, results processed in queue order, so `visited` and the
    // item order match a one-by-one walk.
    const walkLevel = async (level: Array<{ symbolId: string; depth: number }>): Promise<void> => {
      const current = level.filter((item) => item.depth <= maxDepth);
      if (current.length === 0) return;
      const results = await mapWithConcurrency(current, 4, (item) => this.symbolDependentsOf(spider, item.symbolId));
      const next: Array<{ symbolId: string; depth: number }> = [];
      results.forEach((deps, i) => {
        for (const dep of deps) {
          this.processTransitiveDep(dep, current[i].depth, maxDepth, visited, rootDir, next, transitiveItems);
        }
      });
      return walkLevel(next);
    };
    await walkLevel(directDependents.map((d) => ({ symbolId: d.sourceSymbolId, depth: 2 })));
    return transitiveItems;
  }

  /** Dependents of a `file:symbol` id; none for a malformed id or a symbol that fails to analyze. */
  private async symbolDependentsOf(
    spider: ReturnType<GraphProvider['getSpiderForLmTools']> & object,
    symbolId: string,
  ): Promise<SymbolDependency[]> {
    const colonIdx = symbolId.lastIndexOf(':');
    if (colonIdx <= 0) return [];
    try {
      return await spider.getSymbolDependents(symbolId.slice(0, colonIdx), symbolId.slice(colonIdx + 1));
    } catch {
      return []; // skip symbols that fail to analyze
    }
  }

  private impactPayload(
    symbolId: string,
    filePath: string,
    symbolName: string,
    impactedItems: Array<{ filePath: string; depth: number; usageType: 'runtime' | 'type-only' }>,
    paging: object = {},
  ): vscode.LanguageModelToolResult {
    const runtimeCount = impactedItems.filter((i) => i.usageType === 'runtime').length;
    const affectedFiles = new Set(impactedItems.map((i) => i.filePath));
    return new vscode.LanguageModelToolResult([
      new vscode.LanguageModelTextPart(
        JSON.stringify({
          symbolId,
          filePath,
          symbolName,
          impactLevel: this.computeImpactLevel(runtimeCount, impactedItems.length),
          totalImpactCount: impactedItems.length,
          directCount: impactedItems.filter((i) => i.depth === 1).length,
          affectedFileCount: affectedFiles.size,
          affectedFiles: [...affectedFiles],
          runtimeCount,
          typeOnlyCount: impactedItems.filter((i) => i.usageType === 'type-only').length,
          impactedItems,
          ...paging,
        }),
      ),
    ]);
  }

  /** C# impact: users of a type from the symbol graph, callers of a member from the call graph (same routing as the MCP tool). */
  private async csharpImpactResult(
    context: CsharpToolContext,
    input: GetImpactAnalysisInput,
    filePath: string,
  ): Promise<vscode.LanguageModelToolResult> {
    const { symbolName, includeTransitive = false, maxDepth = 3 } = input;
    const request = { filePath, symbolName, symbolId: input.symbolId, startLine: input.startLine };
    const impact = await csharpImpact(context, request, includeTransitive ? maxDepth : 1, includeTransitive);
    if (impact.kind === 'type') {
      const items = impact.dependents.map((dep) => this.buildImpactItem(dep, 1, context.rootDir));
      return this.impactPayload(`${filePath}:${symbolName}`, filePath, symbolName, items, impact.paging);
    }
    return this.impactPayload(impact.target.id, filePath, symbolName, impact.items, impact.paging);
  }

  /** A method of a non-C# file is answered by the call graph (#975); undefined without a workspace. */
  private memberAnswer(
    spider: NonNullable<ReturnType<GraphProvider['getSpiderForLmTools']>>,
    filePath: string,
    symbolName: string,
    depth: number,
  ): Promise<MemberImpactAnswer | undefined> {
    const rootDir = this.getWorkspaceRoot();
    return rootDir ? lmMemberImpact(this.csharpContext(spider, rootDir), filePath, symbolName, depth) : Promise.resolve(undefined);
  }

  /**
   * Refuses a name the file does not declare or write, and a missing file. Returns the note of an answer that was not
   * verified, to add to it.
   */
  private async requireSymbol(
    spider: NonNullable<ReturnType<GraphProvider['getSpiderForLmTools']>>,
    filePath: string,
    symbolName: string,
    failure: string | undefined,
    direction: 'callers' | 'callees',
  ): Promise<string | undefined> {
    const rootDir = this.getWorkspaceRoot();
    const symbolCheck = await checkImpactSymbol(spider, filePath, symbolName, failure);
    if (symbolCheck.status === 'missing') {
      const fileLabel = rootDir ? toWorkspaceRelativePath(filePath, rootDir) : nodePath.basename(filePath);
      throw new Error(symbolNotFoundMessage(symbolName, fileLabel, symbolCheck.suggestions));
    }
    if (symbolCheck.status === 'unverified') {
      if (rootDir) requireRegularFile(filePath, rootDir);
      return unverifiedNote(symbolName, direction);
    }
    return direction === 'callers' ? unroutedMemberNote(spider, filePath, symbolName, failure) : undefined;
  }

  private async symbolGraphImpact(
    spider: NonNullable<ReturnType<GraphProvider['getSpiderForLmTools']>>,
    filePath: string,
    input: GetImpactAnalysisInput,
    failure: string | undefined,
  ): Promise<vscode.LanguageModelToolResult> {
    const { symbolName, includeTransitive = false, maxDepth = 3 } = input;
    const rootDir = this.getWorkspaceRoot();
    const note = await this.requireSymbol(spider, filePath, symbolName, failure, 'callers');
    const directDependents = await spider.getSymbolDependents(filePath, symbolName);
    const impactedItems = directDependents.map((dep) => this.buildImpactItem(dep, 1, rootDir));

    if (includeTransitive && maxDepth > 1) {
      const transitiveItems = await this.collectTransitiveDependents(
        directDependents, spider, maxDepth, rootDir, `${filePath}:${symbolName}`,
      );
      impactedItems.push(...transitiveItems);
    }

    return this.impactPayload(`${filePath}:${symbolName}`, filePath, symbolName, impactedItems, note ? { note } : {});
  }

  private registerGetImpactAnalysis(): vscode.Disposable {
    return this.registerTool<GetImpactAnalysisInput>(
      'graph-it-live_get_impact_analysis',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<GetImpactAnalysisInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const { symbolName, includeTransitive = false, maxDepth = 3 } = options.input;
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          try {
            if (rootDir) assertSelectorLanguage({ filePath, symbolName, symbolId: options.input.symbolId, startLine: options.input.startLine }, rootDir);
            if (CSHARP_FILE.test(filePath)) return await this.csharpImpactResult(this.requireToolContext(spider), options.input, filePath);
            const member = await this.memberAnswer(spider, filePath, symbolName, includeTransitive ? maxDepth : 1);
            if (member?.kind === 'member') {
              const { target, items, paging, note } = member;
              return this.impactPayload(target.id, filePath, target.symbolName, items, { ...paging, note });
            }
            return await this.symbolGraphImpact(spider, filePath, options.input, member?.failure);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: get_index_status ───────────────────────────────────────────────

  private registerGetIndexStatus(): vscode.Disposable {
    return this.registerTool<Record<string, never>>(
      'graph-it-live_get_index_status',
      {
        invoke: async (
          _options: vscode.LanguageModelToolInvocationOptions<Record<string, never>>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  state: 'uninitialized',
                  isReady: false,
                  message: 'No workspace open or dependency index not initialized.',
                }),
              ),
            ]);
          }
          try {
            const indexStatus = spider.getIndexStatus();
            const cacheStats = await spider.getCacheStatsAsync();
            const normalizedState =
              indexStatus.state === 'validating' ? 'indexing' : indexStatus.state;
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  state: normalizedState,
                  isReady:
                    indexStatus.state === 'idle' ||
                    indexStatus.state === 'complete',
                  hasReverseIndex: spider.hasReverseIndex(),
                  cacheSize: cacheStats.dependencyCache.size,
                  reverseIndexStats: cacheStats.reverseIndexStats,
                  ...reportOutOfRootImports(spider.getOutOfRootImports(), spider.workspaceRoot),
                  ...unresolvedImportsField(await spider.getUnresolvedImports(), spider.workspaceRoot),
                  ...skippedFilesField(spider.getSkippedFiles()),
                  ...filesOutsideProjectsField(spider.getFilesOutsideProjects()),
                  cacheFiles: IndexCache.fileSizes(IndexCache.dirFor(spider.workspaceRoot)),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: parse_imports ──────────────────────────────────────────────────

  private registerParseImports(): vscode.Disposable {
    return this.registerTool<ParseImportsInput>(
      'graph-it-live_parse_imports',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<ParseImportsInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          try {
            // spider.analyze() runs the full parser pipeline and returns resolved imports
            const imports = await spider.analyze(filePath, { strict: true });
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  importCount: imports.length,
                  imports: imports.map((imp) => ({
                    module: imp.module,
                    type: imp.type,
                    line: imp.line,
                  })),
                }),
              ),
            ]);
          } catch (error) {
            return this.dependencyErrorResult(error, filePath, this.getWorkspaceRoot());
          }
        },
      },
    );
  }

  // ─── Tool: generate_codemap ───────────────────────────────────────────────

  /** The calls between the symbols of a file; a failed analysis is non-fatal and returns an empty flow. */
  private intraFileCallFlow(
    filePath: string,
    symbolGraph: Parameters<typeof convertSpiderToLspFormat>[0],
  ): { callFlow: Array<{ caller: string; callee: string; line: number }>; hasCycle: boolean; cycleSymbols: string[] } {
    try {
      const graph = new LspCallHierarchyAnalyzer().buildIntraFileGraph(filePath, convertSpiderToLspFormat(symbolGraph, filePath));
      return {
        callFlow: graph.edges.map((e) => ({ caller: stripFilePrefix(e.source), callee: stripFilePrefix(e.target), line: e.line })),
        hasCycle: graph.hasCycle,
        cycleSymbols: (graph.cycleNodes ?? []).map(stripFilePrefix),
      };
    } catch {
      return { callFlow: [], hasCycle: false, cycleSymbols: [] }; // call hierarchy analysis failed: partial result
    }
  }

  private registerGenerateCodemap(): vscode.Disposable {
    return this.registerTool<GenerateCodemapInput>(
      'graph-it-live_generate_codemap',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<GenerateCodemapInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          const startTime = Date.now();
          try {
            const ext = nodePath.extname(filePath).toLowerCase();
            const language = detectLanguageFromExtension(ext);
            const relativePath = rootDir ? toRelativePath(filePath, rootDir) : filePath;

            // C#: one bounded read gives the line count and the call flow; a failure is an error, never an empty flow.
            const csharp = ext === '.cs' ? await csharpCallFlow(this.requireToolContext(spider), filePath) : undefined;
            const lineCount = csharp?.lineCount ?? (await readBounded(filePath, relativePath)).split('\n').length;

            const [{ symbols, dependencies: symbolDeps }, deps] = await Promise.all([
              spider.getSymbolGraph(filePath),
              spider.analyze(filePath),
            ]);

            let refs: Dependency[] = [];
            try {
              refs = await spider.findReferencingFiles(filePath);
            } catch {
              // reverse index may not be ready yet — non-fatal
            }

            const { callFlow, hasCycle, cycleSymbols } = csharp
              ? { callFlow: csharp.edges, hasCycle: csharp.hasCycle, cycleSymbols: csharp.cycleSymbols }
              : this.intraFileCallFlow(filePath, { symbols, dependencies: symbolDeps });

            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  relativePath,
                  language,
                  lineCount,
                  exports: symbols
                    .filter((s) => s.isExported)
                    .map((s) => ({
                      name: s.name,
                      kind: s.kind,
                      line: s.line,
                      category: s.category,
                    })),
                  internals: symbols
                    .filter((s) => !s.isExported)
                    .map((s) => ({
                      name: s.name,
                      kind: s.kind,
                      line: s.line,
                      category: s.category,
                    })),
                  dependencies: deps.map((d) => ({
                    module: d.module,
                    resolvedPath: d.path,
                    relativePath: d.path && rootDir ? toRelativePath(d.path, rootDir) : null,
                    type: d.type,
                    line: d.line,
                    ...(d.typeOnly ? { typeOnly: true } : {}),
                  })),
                  dependents: refs.map((r) => ({
                    path: r.path,
                    relativePath: rootDir ? toRelativePath(r.path, rootDir) : r.path,
                    type: r.type,
                    line: r.line,
                    ...(r.typeOnly ? { typeOnly: true } : {}),
                  })),
                  callFlow,
                  hasCycle,
                  cycleSymbols,
                  analysisTimeMs: Date.now() - startTime,
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: expand_node ─────────────────────────────────────────────────────

  private registerExpandNode(): vscode.Disposable {
    return this.registerTool<ExpandNodeInput>(
      'graph-it-live_expand_node',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<ExpandNodeInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const knownPaths = (options.input.knownPaths ?? []).map((knownPath) =>
            this.resolveWorkspacePath(knownPath),
          );
          const rootDir = this.getWorkspaceRoot();
          try {
            const graph = await spider.crawl(filePath);
            const knownSet = new Set(knownPaths.map((p) => p.replaceAll('\\', '/')));
            const newNodes = graph.nodes.filter(
              (n) => !knownSet.has(n.replaceAll('\\', '/')),
            );
            const newNodeIds = new Set(newNodes);
            const newEdges = graph.edges.filter(
              (e) => newNodeIds.has(e.source) || newNodeIds.has(e.target),
            );
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  newNodeCount: newNodes.length,
                  newEdgeCount: newEdges.length,
                  newNodes: newNodes.map((n) => ({
                    path: n,
                    relativePath: rootDir ? toRelativePath(n, rootDir) : n,
                  })),
                  newEdges: newEdges.map((e) => ({
                    source: e.source,
                    target: e.target,
                    sourceRelative: rootDir ? toRelativePath(e.source, rootDir) : e.source,
                    targetRelative: rootDir ? toRelativePath(e.target, rootDir) : e.target,
                    ...(e.typeOnly ? { typeOnly: true } : {}),
                  })),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: verify_dependency_usage ─────────────────────────────────────────

  private registerVerifyDependencyUsage(): vscode.Disposable {
    return this.registerTool<VerifyDependencyUsageInput>(
      'graph-it-live_verify_dependency_usage',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<VerifyDependencyUsageInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const sourceFile = this.resolveWorkspacePath(options.input.sourceFile);
          const targetFile = this.resolveWorkspacePath(options.input.targetFile);
          try {
            if (CSHARP_FILE.test(sourceFile)) {
              const answer = await verifyCsharpUsage(spider, sourceFile, targetFile, this.requireToolContext(spider).rootDir);
              return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(answer))]);
            }
            const isUsed = await spider.verifyDependencyUsage(sourceFile, targetFile);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({ sourceFile, targetFile, isUsed }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: invalidate_files ────────────────────────────────────────────────

  private registerInvalidateFiles(): vscode.Disposable {
    return this.registerTool<InvalidateFilesInput>(
      'graph-it-live_invalidate_files',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<InvalidateFilesInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          if (options.input.filePaths.length > INVALIDATE_FILES_MAX) {
            return this.errorResult(`At most ${INVALIDATE_FILES_MAX} files can be invalidated per invocation; use rebuild_index for the whole workspace.`);
          }
          const filePaths = options.input.filePaths.map((filePath) =>
            this.resolveWorkspacePath(filePath),
          );
          try {
            const invalidatedFiles: string[] = [];
            const notFoundFiles: string[] = [];
            for (const fp of filePaths) {
              const wasInvalidated = spider.invalidateFile(fp);
              if (wasInvalidated) {
                invalidatedFiles.push(fp);
              } else {
                notFoundFiles.push(fp);
              }
            }
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  invalidatedCount: invalidatedFiles.length,
                  invalidatedFiles,
                  notFoundFiles,
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: rebuild_index ───────────────────────────────────────────────────

  private registerRebuildIndex(): vscode.Disposable {
    return this.registerTool<Record<string, never>>(
      'graph-it-live_rebuild_index',
      {
        invoke: async (
          _options: vscode.LanguageModelToolInvocationOptions<Record<string, never>>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          try {
            const startTime = Date.now();
            spider.clearCache();
            await spider.buildFullIndex();
            const rebuildTimeMs = Date.now() - startTime;
            const cacheStats = await spider.getCacheStatsAsync();
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  rebuildTimeMs,
                  newCacheSize: cacheStats.dependencyCache.size,
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: get_symbol_dependents ──────────────────────────────────────────

  private registerGetSymbolDependents(): vscode.Disposable {
    return this.registerTool<GetSymbolDependentsInput>(
      'graph-it-live_get_symbol_dependents',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<GetSymbolDependentsInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const { symbolName } = options.input;
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          try {
            const symbolId = `${filePath}:${symbolName}`;
            const request = { filePath, symbolName, symbolId: options.input.symbolId, startLine: options.input.startLine };
            if (rootDir) assertSelectorLanguage(request, rootDir);
            if (CSHARP_FILE.test(filePath)) {
              const impact = await csharpImpact(this.requireToolContext(spider), request, 1);
              const users = impact.kind === 'type'
                ? impact.dependents.map((dep) => this.buildImpactItem(dep, 1, rootDir))
                : impact.items;
              return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(JSON.stringify({
                  symbolId,
                  dependentCount: users.length,
                  dependents: users.map(({ symbolId: id, filePath: dependentPath, relativePath }) => ({ symbolId: id, filePath: dependentPath, relativePath })),
                  ...impact.paging,
                })),
              ]);
            }
            const member = await this.memberAnswer(spider, filePath, symbolName, 1);
            if (member?.kind === 'member') {
              return new vscode.LanguageModelToolResult([
                new vscode.LanguageModelTextPart(JSON.stringify({
                  symbolId: member.target.id,
                  dependentCount: member.items.length,
                  dependents: member.items.map(({ symbolId: id, filePath: dependentPath, relativePath }) => ({ symbolId: id, filePath: dependentPath, relativePath })),
                  ...member.paging,
                  note: member.note,
                })),
              ]);
            }
            const dependents = await spider.getSymbolDependents(filePath, symbolName);
            const note = dependents.length === 0 ? await this.requireSymbol(spider, filePath, symbolName, member?.failure, 'callers') : undefined;
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  symbolId,
                  dependentCount: dependents.length,
                  ...(note && { note }),
                  // The dependent is the edge source; target* fields are the queried symbol.
                  dependents: dependents.map((d) => {
                    const dependentFilePath = symbolFilePath(d.sourceSymbolId);
                    return {
                      symbolId: d.sourceSymbolId,
                      filePath: dependentFilePath,
                      relativePath: rootDir ? toRelativePath(dependentFilePath, rootDir) : dependentFilePath,
                    };
                  }),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: trace_function_execution ───────────────────────────────────────

  private registerTraceFunctionExecution(): vscode.Disposable {
    return this.registerTool<TraceFunctionExecutionInput>(
      'graph-it-live_trace_function_execution',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<TraceFunctionExecutionInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const { symbolName, maxDepth = 10 } = options.input;
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const rootDir = this.getWorkspaceRoot();
          try {
            if (rootDir) assertSelectorLanguage({ filePath, symbolName, symbolId: options.input.symbolId, startLine: options.input.startLine }, rootDir);
            if (CSHARP_FILE.test(filePath)) {
              const traced = await csharpTrace(
                this.requireToolContext(spider),
                { filePath, symbolName, symbolId: options.input.symbolId, startLine: options.input.startLine },
                maxDepth,
              );
              return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(traced))]);
            }
            const note = await this.requireSymbol(spider, filePath, symbolName, undefined, 'callees');
            const result = await spider.traceFunctionExecution(filePath, symbolName, maxDepth);
            const relativePath = rootDir ? toRelativePath(filePath, rootDir) : filePath;
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  rootSymbol: {
                    id: result.rootSymbol.id,
                    filePath: result.rootSymbol.filePath,
                    relativePath,
                    symbolName: result.rootSymbol.symbolName,
                  },
                  maxDepth,
                  callCount: result.callChain.length,
                  uniqueSymbolCount: result.visitedSymbols.length,
                  maxDepthReached: result.maxDepthReached,
                  callChain: result.callChain.map((entry) => ({
                    depth: entry.depth,
                    callerSymbolId: entry.callerSymbolId,
                    calledSymbolId: entry.calledSymbolId,
                    calledFilePath: entry.calledFilePath,
                    resolvedFilePath: entry.resolvedFilePath,
                    resolvedRelativePath: entry.resolvedFilePath && rootDir
                      ? toRelativePath(entry.resolvedFilePath, rootDir)
                      : null,
                    ...(entry.line !== undefined && { line: entry.line }),
                    ...(entry.relation && { relation: entry.relation }),
                  })),
                  visitedSymbols: result.visitedSymbols,
                  ...(note && { note }),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: analyze_file_logic ──────────────────────────────────────────────

  private registerAnalyzeFileLogic(): vscode.Disposable {
    return this.registerTool<AnalyzeFileLogicInput>(
      'graph-it-live_analyze_file_logic',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<AnalyzeFileLogicInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          const startTime = Date.now();
          try {
            const symbolGraphData = await spider.getSymbolGraph(filePath);
            const lspData = convertSpiderToLspFormat(symbolGraphData, filePath);
            const analyzer = new LspCallHierarchyAnalyzer();
            // C#: the symbol graph has no edge inside a file, the bounded single-file extraction does.
            const { graph, dropped } = CSHARP_FILE.test(filePath)
              ? csharpLogicGraph(analyzer, filePath, lspData, await csharpCallFlow(this.requireToolContext(spider), filePath))
              : { graph: analyzer.buildIntraFileGraph(filePath, lspData), dropped: 0 };
            const analysisTimeMs = Date.now() - startTime;
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  graph: {
                    nodes: graph.nodes,
                    edges: graph.edges,
                    hasCycle: graph.hasCycle,
                    cycleNodes: graph.cycleNodes ?? [],
                    cycleType: graph.cycleType,
                  },
                  analysisTimeMs,
                  ...(dropped > 0
                    ? { isPartial: true, warnings: [`${dropped} call(s) not drawn: their name matches no single symbol of the file.`] }
                    : {}),
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: resolve_module_path ─────────────────────────────────────────────

  private registerResolveModulePath(): vscode.Disposable {
    return this.registerTool<ResolveModulePathInput>(
      'graph-it-live_resolve_module_path',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<ResolveModulePathInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          if (!spider) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          const { moduleSpecifier } = options.input;
          const fromFile = this.resolveWorkspacePath(options.input.fromFile);
          const rootDir = this.getWorkspaceRoot();
          try {
            const resolvedPath = await spider.resolveModuleSpecifier(fromFile, moduleSpecifier);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  fromFile,
                  moduleSpecifier,
                  resolved: resolvedPath !== null,
                  resolvedPath,
                  resolvedRelativePath: resolvedPath && rootDir
                    ? toRelativePath(resolvedPath, rootDir)
                    : null,
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: analyze_breaking_changes ───────────────────────────────────────

  private registerAnalyzeBreakingChanges(): vscode.Disposable {
    return this.registerTool<AnalyzeBreakingChangesInput>(
      'graph-it-live_analyze_breaking_changes',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<AnalyzeBreakingChangesInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const { oldContent, symbolName, newContent: inputNewContent } = options.input;
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          // Only an omitted newContent falls back to the file on disk: "" means the file was emptied.
          let newContent = inputNewContent;
          if (newContent === undefined) {
            try {
              newContent = readCurrentFile(filePath, this.getWorkspaceRoot() ?? nodePath.dirname(filePath));
            } catch (error) {
              // Fixed texts naming the workspace-relative path: never rewrapped, never an absolute path.
              return this.errorResult(error instanceof Error ? error.message : String(error));
            }
          }
          try {
            const extension = nodePath.extname(filePath).toLowerCase();
            // Without the extension path the grammar cannot be found: fail closed with the fixed init error, never a guessed path.
            if (extension === '.cs') {
              if (this.extensionPath === undefined) return this.errorResult(INIT_FAILED);
              await initCSharpSignatures(this.extensionPath);
            } else if (extension === '.py') {
              if (this.extensionPath === undefined) return this.errorResult(PYTHON_INIT_FAILED);
              await initPythonSignatures(this.extensionPath);
            }
            const { SignatureAnalyzer } = await import('../../analyzer/SignatureAnalyzer.js');
            const analyzer = new SignatureAnalyzer(this.getWorkspaceRoot());
            const results = analyzer.analyzeBreakingChanges(filePath, oldContent, newContent, symbolName);
            const breakingChanges = results.flatMap(r => r.breakingChanges);
            const nonBreakingChanges = results.flatMap(r => r.nonBreakingChanges);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(
                JSON.stringify({
                  filePath,
                  symbolName: symbolName ?? null,
                  hasBreakingChanges: breakingChanges.length > 0,
                  breakingChangesCount: breakingChanges.length,
                  nonBreakingChangesCount: nonBreakingChanges.length,
                  breakingChanges,
                  nonBreakingChanges,
                }),
              ),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  private registerGraphContext(): vscode.Disposable {
    return this.registerTool<GraphContextInput>(
      'graph-it-live_graph_context',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<GraphContextInput>,
          token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          const rootDir = this.getWorkspaceRoot();
          const controller = new AbortController();
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            const indexer = await this.freshCallGraphIndexer();
            if (!spider || !indexer || !rootDir) {
              return this.errorResult('No workspace or graph index is available.');
            }
            const { executeGraphContextWithIndexes } = await import('../../mcp/tools/graphContext.js');
            const { projectGraphContextOutput } = await import('../../shared/graph-context-output.js');
            const response = await executeGraphContextWithIndexes(options.input, {
              rootDir,
              spider,
              callGraphIndexer: indexer,
            }, controller.signal);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(JSON.stringify(projectGraphContextOutput(response, options.input.detail))),
            ]);
          } catch (error) {
            if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
              throw new vscode.CancellationError();
            }
            return this.errorResult(error instanceof Error ? error.message : String(error));
          } finally {
            cancellation.dispose();
          }
        },
      },
    );
  }

  // ─── Tool: find_decorators ────────────────────────────────────────────────

  private registerFindDecorators(): vscode.Disposable {
    return this.registerTool<FindDecoratorsParams>(
      'graph-it-live_find_decorators',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<FindDecoratorsParams>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const callGraphService = this.provider.getCallGraphViewServiceForLmTools();
          const rootDir = this.getWorkspaceRoot();
          if (!rootDir) return this.errorResult('No workspace open.');
          if (!callGraphService) return this.errorResult(CALL_GRAPH_UNAVAILABLE);
          try {
            // Same schema, query and messages as the MCP tool; the index is built or refreshed first.
            const params = FindDecoratorsParamsSchema.parse(withoutResponseFormat(options.input));
            const indexer = await callGraphService.ensureFreshForQuery(rootDir);
            const { queryDecoratorsInDb } = await import('../../analyzer/callgraph/decoratorCheck.js');
            // A check that fails is a result (status "fail"), not a tool error, as on MCP.
            const result = queryDecoratorsInDb(indexer.getDb(), rootDir, params, LM_DECORATOR_STYLE);
            return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(result))]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: query_call_graph ────────────────────────────────────────────────

  private registerQueryCallGraph(): vscode.Disposable {
    return this.registerTool<QueryCallGraphInput>(
      'graph-it-live_query_call_graph',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<QueryCallGraphInput>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const filePath = this.resolveWorkspacePath(options.input.filePath);
          try {
            const indexer = await this.freshCallGraphIndexer();
            if (!indexer) {
              return this.errorResult(CALL_GRAPH_UNAVAILABLE);
            }
            // Same lookup, BFS, defaults and paging as the MCP tool (#769).
            const params = QueryCallGraphParamsSchema.parse({ ...(withoutResponseFormat(options.input) as object), filePath });
            const { queryCallGraphInDb } = await import('../../mcp/tools/callgraph.js');
            const result = queryCallGraphInDb(indexer.getDb(), this.getWorkspaceRoot() ?? '', params);
            return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify(result))]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  private callGraphBfs(
    db: import('sql.js').Database,
    rootId: string,
    dir: 'callers' | 'callees',
    maxDepth: number,
    relationFilter: string[] | null,
  ): unknown[] {
    const visited = new Set<string>();
    const results: unknown[] = [];
    let frontier = new Set<string>([rootId]);
    for (let d = 0; d < maxDepth && frontier.size > 0; d++) {
      const next = new Set<string>();
      for (const nodeId of frontier) {
        if (visited.has(nodeId)) continue;
        visited.add(nodeId);
        this.callGraphExpandNode(db, nodeId, dir, relationFilter, results, visited, next);
      }
      frontier = next;
    }
    return results;
  }

  private callGraphExpandNode(
    db: import('sql.js').Database,
    nodeId: string,
    dir: 'callers' | 'callees',
    relationFilter: string[] | null,
    results: unknown[],
    visited: Set<string>,
    next: Set<string>,
  ): void {
    const joinCol = dir === 'callers' ? 'e.target_id' : 'e.source_id';
    const otherCol = dir === 'callers' ? 'e.source_id' : 'e.target_id';
    let sql = `SELECT e.source_id, e.target_id, e.type_relation, e.is_cyclic, e.source_line,
      src.name, src.path, tgt.name, tgt.path
      FROM edges e
      JOIN nodes src ON src.id = e.source_id
      JOIN nodes tgt ON tgt.id = e.target_id
      WHERE ${joinCol} = ?`;
    const params: (string | number)[] = [nodeId];
    if (relationFilter && relationFilter.length > 0) {
      sql += ` AND e.type_relation IN (${relationFilter.map(() => '?').join(',')})`;
      params.push(...relationFilter);
    }
    sql += ` AND ${otherCol} NOT LIKE '@@external:%'`;
    const rows = db.exec(sql, params);
    if (!rows[0]) return;
    for (const r of rows[0].values) {
      results.push({
        sourceId: r[0], targetId: r[1], relation: r[2],
        isCyclic: (r[3] as number) === 1, sourceLine: r[4],
        sourceName: r[5], sourceFile: r[6], targetName: r[7], targetFile: r[8],
      });
      const nextId = (dir === 'callers' ? r[0] : r[1]) as string;
      if (!visited.has(nextId)) next.add(nextId);
    }
  }

  // ─── Tool: scan_dead_code ─────────────────────────────────────────────────

  private registerScanDeadCode(): vscode.Disposable {
    return this.registerTool<ScanDeadCodeInput>(
      'graph-it-live_scan_dead_code',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<ScanDeadCodeInput>,
          token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const scopePath = options.input.scopePath
            ? this.resolveWorkspacePath(options.input.scopePath)
            : undefined;
          const spider = this.provider.getSpiderForLmTools();
          const rootDir = this.getWorkspaceRoot();
          if (!spider || !rootDir) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          // Same parameters as the MCP tool, verbose included (#769).
          const parsed = ScanDeadCodeParamsSchema.safeParse({ ...(withoutResponseFormat(options.input) as object), scopePath });
          if (!parsed.success) return this.errorResult(formatParamIssues(ScanDeadCodeParamsSchema, parsed.error.issues));
          // A whole-workspace scan can take minutes: chat can cancel it between files.
          const abort = new AbortController();
          const cancellation = token.onCancellationRequested(() => abort.abort());
          try {
            const scan = options.input.unreferencedFiles === true ? scanUnreferencedFiles : scanDeadCode;
            const result = await scan(spider, rootDir, parsed.data, abort.signal);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(JSON.stringify(result)),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          } finally {
            cancellation.dispose();
          }
        },
      },
    );
  }

  // ─── Tool: review_pr ──────────────────────────────────────────────────────

  private registerExportArchitectureDiagram(): vscode.Disposable {
    return this.registerTool<ExportArchitectureDiagramParams>(
      'graph-it-live_export_architecture_diagram',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<ExportArchitectureDiagramParams>,
          token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          const rootDir = this.getWorkspaceRoot();
          if (!spider || !rootDir) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          // Every source file is analysed: let the chat cancel it.
          const abort = new AbortController();
          const cancellation = token.onCancellationRequested(() => abort.abort());
          try {
            const params = ExportArchitectureDiagramParamsSchema.parse(withoutResponseFormat(options.input));
            const { exportArchitectureDiagram } = await import('../../mcp/tools/architecture.js');
            const result = await exportArchitectureDiagram(rootDir, (filePath) => spider.analyzeFromIndex(filePath), params, abort.signal, async () => {
              const callGraphService = this.provider.getCallGraphViewServiceForLmTools();
              const indexer = await this.freshCallGraphIndexer();
              if (!callGraphService || !indexer) throw new Error(CALL_GRAPH_UNAVAILABLE);
              return { db: indexer.getDb(), extractor: callGraphService.getGraphExtractorForLmTools(rootDir) };
            });
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(JSON.stringify(result)),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          } finally {
            cancellation.dispose();
          }
        },
      },
    );
  }

  private registerReviewPr(): vscode.Disposable {
    return this.registerTool<ReviewPrParams>(
      'graph-it-live_review_pr',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<ReviewPrParams>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const spider = this.provider.getSpiderForLmTools();
          const rootDir = this.getWorkspaceRoot();
          if (!spider || !rootDir) {
            return this.errorResult('No workspace open or dependency index not initialized.');
          }
          try {
            const params = ReviewPrParamsSchema.parse(withoutResponseFormat(options.input));
            const { createSpiderDependentsProvider } = await import('../../mcp/tools/impact.js');
            const analyzer = new ReviewGateAnalyzer(rootDir, createSpiderDependentsProvider(spider, rootDir, this.extensionPath), undefined, this.extensionPath);
            // Same .graph-it/cache/review/ as the CLI and the MCP server (#840).
            const excludeNodeModules = vscode.workspace.getConfiguration('graph-it-live').get<boolean>('excludeNodeModules', true);
            const { result } = await new ReviewCache(rootDir, { excludeNodeModules }).getOrCompute(params, () => analyzer.analyzeWithDelta(params), spider);
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(JSON.stringify(result)),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }

  // ─── Tool: query_natural_language ─────────────────────────────────────────

  private registerQueryNaturalLanguage(): vscode.Disposable {
    return this.registerTool<QueryNaturalLanguageParams>(
      'graph-it-live_query_natural_language',
      {
        invoke: async (
          options: vscode.LanguageModelToolInvocationOptions<QueryNaturalLanguageParams>,
          _token: vscode.CancellationToken,
        ): Promise<vscode.LanguageModelToolResult> => {
          const rootDir = this.getWorkspaceRoot();
          try {
            const indexer = await this.freshCallGraphIndexer();
            if (!indexer || !rootDir) {
              return this.errorResult(CALL_GRAPH_UNAVAILABLE);
            }
            const params = QueryNaturalLanguageParamsSchema.parse(withoutResponseFormat(options.input));
            const { queryNaturalLanguageWithDb } = await import('../../mcp/tools/query.js');
            // No LLM client: the calling model writes the answer from the subgraph.
            // TOON output carries the subgraph pre-encoded; markdown and json need its nodes and edges.
            const outputFormat = readResponseFormat(options.input) === 'toon' ? 'toon' : 'json';
            const result = await queryNaturalLanguageWithDb(indexer.getDb(), rootDir, { ...params, outputFormat });
            return new vscode.LanguageModelToolResult([
              new vscode.LanguageModelTextPart(JSON.stringify(result)),
            ]);
          } catch (error) {
            return this.errorResult(error instanceof Error ? error.message : String(error));
          }
        },
      },
    );
  }
}
