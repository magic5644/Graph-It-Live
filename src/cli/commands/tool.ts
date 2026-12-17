/**
 * CLI Command: tool
 *
 * MCP parity passthrough — invoke any MCP tool by name.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import { relativizeWorkspacePaths } from "../../shared/path";
import { workerState } from "../../mcp/shared/state";
import { toolSummary } from "../../mcp/toolDescriptions";
import {
  executeAnalyzeBreakingChanges,
  executeAnalyzeDependencies,
  executeCrawlDependencyGraph,
  executeCheckArchitecture,
  executeFindDecorators,
  executeExploreArchitecture,
  executeExportArchitectureDiagram,
  executeFindReferencingFiles,
  executeFindUnusedSymbols,
  executeGenerateCodemap,
  executeGraphContext,
  executeGetImpactAnalysis,
  executeGetIndexStatus,
  executeGetSymbolGraph,
  executeInvalidateFiles,
  executeQueryCallGraph,
  executeRebuildIndex,
  executeResolveModulePath,
  executeScanDeadCode,
  executeTraceFunctionExecution,
  executeVerifyDependencyUsage,
} from "../../mcp/tools";
import type {
  AnalyzeBreakingChangesParams,
  AnalyzeDependenciesParams,
  CrawlDependencyGraphParams,
  CheckArchitectureParams,
  FindDecoratorsParams,
  ExploreArchitectureParams,
  ExportArchitectureDiagramParams,
  FindReferencingFilesParams,
  FindUnusedSymbolsParams,
  GenerateCodemapParams,
  GraphContextParams,
  GetImpactAnalysisParams,
  GetSymbolGraphParams,
  InvalidateFilesParams,
  McpToolName,
  QueryCallGraphParams,
  ResolveModulePathParams,
  ScanDeadCodeParams,
  TraceFunctionExecutionParams,
  VerifyDependencyUsageParams,
} from "../../mcp/types";
import { resolveToolFilePaths, toolSchemas, validateToolParams } from "../../mcp/types";
import { closestNames } from "../../analyzer/utils/SymbolLookup";
import { CliError, ExitCode } from "../errors";
import type { CliOutputFormat } from "../formatter";
import { formatOutput } from "../formatter";
import type { CliRuntime } from "../runtime";

/** All tool names that the CLI supports (excludes set_workspace which is MCP-server only) */
const TOOL_NAMES: McpToolName[] = [
  "graph_context",
  "analyze_dependencies",
  "crawl_dependency_graph",
  "find_referencing_files",
  "verify_dependency_usage",
  "resolve_module_path",
  "get_index_status",
  "invalidate_files",
  "rebuild_index",
  "get_symbol_graph",
  "find_unused_symbols",
  "trace_function_execution",
  "analyze_breaking_changes",
  "get_impact_analysis",
  "generate_codemap",
  "query_call_graph",
  "scan_dead_code",
  "explore_architecture",
  "check_architecture",
  "find_decorators",
  "export_architecture_diagram",
];

/** `graph-it tool find_decorators` takes `--name value` options: its messages name them so. */
const TOOL_DECORATOR_STYLE = {
  option: (name: string) => `--${name}`,
  next: (args: string) => `graph-it tool find_decorators ${args}`,
  reindex: "--reindex",
};

/** Transition aliases removed in v1.20.0, mapped to the command that replaces them. */
const REMOVED_TOOLS: Partial<Record<string, string>> = {
  get_symbol_callers: "tool query_call_graph --direction=callers --depth=1",
  get_symbol_dependents: "tool query_call_graph --direction=callers --depth=1",
  parse_imports: "tool analyze_dependencies",
  expand_node: "tool crawl_dependency_graph",
  analyze_file_logic: "tool generate_codemap (or graph-it explain)",
};

export async function run(
  args: string[],
  runtime: CliRuntime,
  format: CliOutputFormat,
): Promise<string> {
  if (args.length === 0) {
    return "Available tools:\n" + TOOL_NAMES.map((t) => `  ${t}`).join("\n");
  }

  if (args[0] === "--list") {
    const lines = TOOL_NAMES.map((t) => `  ${t.padEnd(28)} ${toolSummary(t)}`);
    return "Available MCP tools:\n\n" + lines.join("\n") + "\n";
  }

  const toolName = args[0] as McpToolName;
  const replacement = REMOVED_TOOLS[toolName];
  if (replacement) {
    throw new CliError(
      `Tool "${toolName}" was removed in v1.20.0. Use: graph-it ${replacement}`,
      ExitCode.GENERAL_ERROR,
    );
  }
  if (!TOOL_NAMES.includes(toolName)) {
    throw new CliError(
      `Unknown tool "${toolName}". Available tools:\n${TOOL_NAMES.join("\n")}`,
      ExitCode.GENERAL_ERROR,
    );
  }

  // Parse --args JSON and --key=value / --key value flags from remaining args
  const params = parseToolArgs(args.slice(1), booleanParams(toolName), runtime.workspaceRoot);
  // The MCP schemas strip unknown keys: a misspelt parameter would run the tool without it.
  const known = Object.keys(toolInputSchema(toolName).properties ?? {});
  const unknown = Object.keys(params).find((key) => !known.includes(key));
  if (unknown !== undefined) {
    const [closest] = closestNames(known, unknown, 1);
    const hint = closest ? ` Did you mean --${closest}?` : "";
    throw new CliError(
      `Unknown parameter --${unknown} for tool ${toolName}.${hint} Run graph-it tool ${toolName} --help for its parameters.`,
      ExitCode.GENERAL_ERROR,
    );
  }

  // Validate params via Zod before indexing so bad input fails fast
  const validation = validateToolParams(toolName, params);
  if (!validation.success) {
    throw new CliError(validation.error, ExitCode.GENERAL_ERROR);
  }

  // Scripts and agents call tools: no indexing or progress line on stderr, even on a TTY (#717).
  await runtime.ensureIndexed({ silent: true });

  const result = await invokeTool(toolName, validation.data);
  return formatOutput(result, format, "tool", runtime.workspaceRoot);
}

/**
 * Tool parameters from CLI flags. `--args '<json>'` provides the base object;
 * named flags override its keys. A flag takes its value after `=` or from the
 * next token, except the tool's boolean parameters, which may stand alone.
 * Any other token is a usage error: dropping it silently would report the
 * parameter as missing instead of pointing at the mistake.
 */
export function parseToolArgs(
  args: string[],
  booleanKeys: ReadonlySet<string> = new Set(),
  workspaceRoot: string = process.cwd(),
): Record<string, unknown> {
  // First check, before any parse: Node itself crashes on argv above about 1 MB.
  const oversized = args.find((arg) => Buffer.byteLength(arg) > MAX_ARGS_BYTES);
  if (oversized !== undefined) {
    throw new CliError(
      `An argument is ${Buffer.byteLength(oversized)} bytes, over the ${MAX_ARGS_BYTES} byte limit. Put the JSON in a file and pass --args-file <path>.`,
      ExitCode.GENERAL_ERROR,
    );
  }
  let base: Record<string, unknown> = {};
  let sourceFlag: string | undefined;
  const named: Record<string, unknown> = {};
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    const eqIdx = arg.indexOf("=");
    if (arg === "--args" || arg === "--args-file") {
      if (sourceFlag !== undefined) {
        throw new CliError("--args and --args-file are mutually exclusive: pass one JSON source.", ExitCode.GENERAL_ERROR);
      }
      sourceFlag = arg;
      const value = args[i + 1];
      if (arg === "--args") base = parseArgsJson(value);
      else base = parseArgsJson(readArgsFile(value, workspaceRoot));
      i += 2;
    } else if (!arg.startsWith("--")) {
      throw new CliError(
        `Unexpected argument "${arg}". Pass tool parameters as --<name>=<value> or --<name> <value> ` +
          `(see graph-it tool <name> --help)`,
        ExitCode.GENERAL_ERROR,
      );
    } else if (eqIdx >= 0) {
      named[arg.slice(2, eqIdx)] = parseFlagValue(arg.slice(eqIdx + 1));
      i += 1;
    } else {
      const { value, width } = readSpacedValue(arg, args[i + 1], booleanKeys.has(arg.slice(2)));
      named[arg.slice(2)] = value;
      i += width;
    }
  }
  return { ...base, ...named };
}

/** Cap of one argument and of an `--args-file` (256 KiB). */
const MAX_ARGS_BYTES = 256 * 1024;

/**
 * Text of `--args-file`: the path resolves inside the workspace, the descriptor is a regular file of
 * at most the cap, and the realpath is the very file opened (a swap between open and check is refused).
 */
function readArgsFile(file: string | undefined, workspaceRoot: string): string {
  if (file === undefined || file.startsWith("--")) {
    throw new CliError("--args-file needs a path: --args-file <path>", ExitCode.GENERAL_ERROR);
  }
  const shown = (p: string) => relativizeWorkspacePaths(p, workspaceRoot);
  const resolved = path.resolve(workspaceRoot, file);
  const denied = () => new CliError(`--args-file ${shown(resolved)} is outside the workspace.`, ExitCode.SECURITY_VIOLATION);
  let fd: number;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  } catch {
    throw new CliError(`--args-file ${shown(resolved)} cannot be opened: check that the file exists and is readable.`, ExitCode.GENERAL_ERROR);
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) {
      throw new CliError(`--args-file ${shown(resolved)} is not a regular file.`, ExitCode.GENERAL_ERROR);
    }
    if (opened.size > MAX_ARGS_BYTES) {
      throw new CliError(`--args-file ${shown(resolved)} is ${opened.size} bytes, over the ${MAX_ARGS_BYTES} byte limit.`, ExitCode.GENERAL_ERROR);
    }
    const real = fs.realpathSync(resolved);
    const rel = path.relative(fs.realpathSync(workspaceRoot), real);
    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw denied();
    const onDisk = fs.statSync(real);
    if (onDisk.dev !== opened.dev || onDisk.ino !== opened.ino) throw denied();
    const buffer = Buffer.alloc(MAX_ARGS_BYTES + 1);
    let length = 0;
    while (length <= MAX_ARGS_BYTES) {
      const read = fs.readSync(fd, buffer, length, MAX_ARGS_BYTES + 1 - length, null);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_ARGS_BYTES) {
      throw new CliError(`--args-file ${shown(resolved)} is over the ${MAX_ARGS_BYTES} byte limit.`, ExitCode.GENERAL_ERROR);
    }
    return buffer.toString("utf8", 0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function parseArgsJson(json: string | undefined): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json ?? "");
  } catch {
    throw new CliError("Invalid JSON after --args", ExitCode.GENERAL_ERROR);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError("--args must be a JSON object", ExitCode.GENERAL_ERROR);
  }
  return parsed as Record<string, unknown>;
}

/** JSON value (number, boolean, array) when the text parses as one, the text otherwise. */
function parseFlagValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Value of a flag written without `=`, and how many tokens it spans. */
function readSpacedValue(
  flag: string,
  next: string | undefined,
  isBoolean: boolean,
): { value: unknown; width: number } {
  if (isBoolean) {
    return next === "true" || next === "false"
      ? { value: next === "true", width: 2 }
      : { value: true, width: 1 };
  }
  if (next === undefined || next.startsWith("--")) {
    throw new CliError(`${flag} needs a value: ${flag}=<value> or ${flag} <value>`, ExitCode.GENERAL_ERROR);
  }
  return { value: parseFlagValue(next), width: 2 };
}

interface ToolInputSchema {
  properties?: Record<string, { type?: string; description?: string }>;
  required?: string[];
}

/** JSON Schema of a tool's input: the same Zod schema that validates it. */
function toolInputSchema(tool: McpToolName): ToolInputSchema {
  return z.toJSONSchema(toolSchemas[tool], { io: "input", unrepresentable: "any" }) as ToolInputSchema;
}

function booleanParams(tool: McpToolName): Set<string> {
  const { properties = {} } = toolInputSchema(tool);
  return new Set(Object.keys(properties).filter((key) => properties[key].type === "boolean"));
}

/**
 * `graph-it tool <name> --help`: the tool's parameters with type, required flag
 * and description, plus an example. Undefined for an unknown tool name, so the
 * caller falls back to the generic `tool` help.
 */
export function getToolHelp(name: string): string | undefined {
  if (!TOOL_NAMES.includes(name as McpToolName)) return undefined;
  const tool = name as McpToolName;
  const { properties = {}, required = [] } = toolInputSchema(tool);
  const params = Object.entries(properties).map(([key, prop]) => {
    const flag = `--${key} <${prop.type ?? "json"}>`.padEnd(32);
    const presence = required.includes(key) ? "required" : "optional";
    return ["  " + flag, presence, prop.description].filter(Boolean).join("  ");
  });
  const example = ["graph-it tool", tool, ...required.map((key) => `--${key} <${key}>`)].join(" ");
  return `graph-it tool ${tool} — ${toolSummary(tool)}

Usage: graph-it tool ${tool} [--<param> <value>...] [--args '<json>' | --args-file <path>] [options]

Parameters:
${params.length > 0 ? params.join("\n") : "  (none)"}

Array and object values are JSON: --<param>='["a","b"]'.

Example:
  ${example}
`;
}

type CliToolHandler = (params: unknown) => Promise<unknown> | void;

const cliToolHandlers: Partial<Record<McpToolName, CliToolHandler>> = {
  graph_context: (params) => executeGraphContext(params as GraphContextParams),
  analyze_dependencies: (params) =>
    executeAnalyzeDependencies(params as AnalyzeDependenciesParams),
  crawl_dependency_graph: (params) =>
    executeCrawlDependencyGraph(params as CrawlDependencyGraphParams),
  find_referencing_files: (params) =>
    executeFindReferencingFiles(params as FindReferencingFilesParams),
  verify_dependency_usage: (params) =>
    executeVerifyDependencyUsage(params as VerifyDependencyUsageParams),
  resolve_module_path: (params) =>
    executeResolveModulePath(params as ResolveModulePathParams),
  get_index_status: () => executeGetIndexStatus(),
  invalidate_files: (params) =>
    Promise.resolve(executeInvalidateFiles(params as InvalidateFilesParams)),
  rebuild_index: () => executeRebuildIndex(() => {/* no-op progress for CLI */}),
  get_symbol_graph: (params) =>
    executeGetSymbolGraph(params as GetSymbolGraphParams),
  find_unused_symbols: (params) =>
    executeFindUnusedSymbols(params as FindUnusedSymbolsParams),
  trace_function_execution: (params) =>
    executeTraceFunctionExecution(params as TraceFunctionExecutionParams),
  analyze_breaking_changes: (params) =>
    executeAnalyzeBreakingChanges(params as AnalyzeBreakingChangesParams),
  get_impact_analysis: (params) =>
    executeGetImpactAnalysis(params as GetImpactAnalysisParams),
  generate_codemap: (params) =>
    executeGenerateCodemap(params as GenerateCodemapParams),
  query_call_graph: (params) =>
    executeQueryCallGraph(params as QueryCallGraphParams),
  scan_dead_code: (params) => executeScanDeadCode(params as ScanDeadCodeParams),
  explore_architecture: (params) => executeExploreArchitecture(params as ExploreArchitectureParams),
  export_architecture_diagram: (params) => executeExportArchitectureDiagram(params as ExportArchitectureDiagramParams),
  check_architecture: (params) => executeCheckArchitecture(params as CheckArchitectureParams),
  find_decorators: (params) => executeFindDecorators(params as FindDecoratorsParams, TOOL_DECORATOR_STYLE),
};

async function invokeTool(tool: McpToolName, params: unknown): Promise<unknown> {
  const config = workerState.getConfig();
  const handler = cliToolHandlers[tool];
  if (!handler) throw new CliError(`Unknown tool: ${tool}`, ExitCode.GENERAL_ERROR);
  return handler(resolveToolFilePaths(tool, params, config.rootDir));
}
