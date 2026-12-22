#!/usr/bin/env node
/**
 * Graph-It-Live CLI Entry Point
 *
 * Usage: graph-it <command> [options]
 *
 * Commands:
 *   scan              Index the workspace
 *   summary [file]    Workspace overview (+ optional codemap)
 *   trace <sym>       Trace execution flow from a symbol
 *   explain <file>    Explain file logic
 *   path <file>       Crawl dependency graph from file
 *   path-in <file>    List files that depend on a file
 *   check-dependencies <file>  Check incoming and outgoing dependencies
 *   cycles <file>     List confirmed dependency cycles involving file
 *   architecture      Build full workspace architecture graph
 *   check-architecture  Check the imports against graphit.architecture.json
 *   decorators        List TS/JS decorators and C# attributes on classes and methods
 *   diagram           Write a static architecture diagram (SVG or HTML)
 *   init              Generate graphit.architecture.json and a quick-win report
 *   check <file>      Check for unused symbols
 *   serve             Launch MCP stdio server
 *   tool <name>       Invoke any MCP tool directly
 *   install           Install CLI to system PATH (opt-in)
 *   update            Update CLI to the latest npm version
 *
 * Options:
 *   --workspace, -w   Workspace root (default: auto-detected)
 *   --format, -f      Output format: text|json|toon|markdown|mermaid (default: text)
 *   --help, -h        Show this help message
 *   --version, -v     Show version
 *   --reindex         Discard the cached index and reviews, rebuild the index
 *   --no-cache        Neither read nor write the index and review cache (also GRAPH_IT_NO_CACHE=1)
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import { parseArgs } from "node:util";
import { applyWasmTiering } from "../analyzer/languages/wasmTiering";
import { flushSession } from "../analyzer/stats/statsPersistence";
import { closestNames } from "../analyzer/utils/SymbolLookup";
import { sessionStats } from "../shared/sessionStats";
import { commandSpec, parseCommandArgs, resolveCommandFormat } from "./commandSpec";
import { classifyError, CliError, ExitCode } from "./errors";
import type { CliOutputFormat } from "./formatter";
import { renderCliOutput } from "./formatter";
import { CliProgress } from "./progress";
import { CliRuntime, resolveCliWorkspaceRoot } from "./runtime";
import { maybeNotifyCliUpdate } from "./versionCheck";

// ============================================================================
// Version (injected at build time via define, fallback for dev/test)
// ============================================================================
const VERSION = process.env.CLI_VERSION ?? "0.0.0-dev";

// Global flags recognized by the top-level parseArgs call below. Kept as a
// standalone table so findCommandStart() can skip their values when locating
// where subcommand-specific args begin in raw argv.
const GLOBAL_OPTIONS: Record<string, { type: "string" | "boolean"; short?: string }> = {
  workspace: { type: "string", short: "w" },
  format: { type: "string", short: "f" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
  reindex: { type: "boolean" },
  "no-cache": { type: "boolean" },
};

// Session stats: this process is the CLI entry point.
sessionStats.setSource("cli");

let activeRuntime: CliRuntime | undefined;
let requestedSignalExitCode: number | undefined;

/** Long commands that draw phase lines on a TTY stderr (#717); never tool or serve, whose stdout feeds a client. */
const PROGRESS_COMMANDS = new Set(["init", "check", "check-architecture", "architecture", "export", "review-pr", "wiki", "scan"]);

// Idempotent stats flush — end-of-run and exit paths may both fire.
let statsFlushed = false;
function flushStatsOnce(): void {
  if (statsFlushed) {
    return;
  }
  statsFlushed = true;
  try {
    // flushSession is synchronous — safe inside an exit handler.
    flushSession(sessionStats.snapshot());
  } catch {
    // Stats persistence is best-effort — never break the CLI run.
  }
}

// Covers every exit path (main uses process.exit throughout).
process.on("exit", () => {
  flushStatsOnce();
});

// `graph-it … | head` closes stdout early: stop quietly instead of printing an EPIPE stack trace.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") throw error;
  process.exit(ExitCode.SUCCESS);
});

// Node does not emit 'exit' on unhandled SIGINT/SIGTERM (e.g. Ctrl+C during a
// long run) — flush, then exit with the conventional signal code.
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    flushStatsOnce();
    activeRuntime?.progress.interrupt();
    requestedSignalExitCode ??= signal === "SIGINT" ? 130 : 143;
    process.exitCode = requestedSignalExitCode;
    if (activeRuntime) {
      void activeRuntime.dispose().catch(() => {/* best-effort; main finally retries */});
    }
  });
}

const HELP = `
graph-it — Graph-It-Live standalone CLI

Usage: graph-it <command> [options]
       graph-it                      Start the interactive REPL (TTY only)
       graph-it <command> --help     Per-command help and options

Commands:
  scan              Index/re-index the workspace
  summary [file]    Workspace overview (+ optional per-file codemap)
  trace <sym>       Trace execution flow: file.ts#FunctionName
  explain <file>    Analyze file logic (intra-file call hierarchy)
  path <file>       Crawl dependency graph from entry file
  path-in <file>    Find incoming dependencies (who imports this file)
  check-dependencies <file>
                    Check incoming and outgoing dependencies for a file
  cycles <file>     List confirmed dependency cycles for a file
  architecture      Build full workspace architecture graph
  check-architecture
                    Check the imports against graphit.architecture.json (exit 1 on a new error)
  decorators        List TS/JS decorators and C# attributes: --decorator <name> --scope <glob>
  diagram           Write an architecture diagram, or one symbol's flow or sequence (--view flow|sequence): --format svg|html|diagram-spec|mermaid --output <file>
  init              Generate graphit.architecture.json from the current code, plus a quick-win report
  check <file>      Find unused exported symbols
  review-pr         Review a Git diff: --base <ref> [--head <ref>]
  serve             Launch MCP stdio server (passthrough)
  tool <name>       Invoke any MCP tool: graph-it tool get_index_status
  install           Install CLI to system PATH (VS Code opt-in)
  update            Update graph-it to the latest version on npm
  query <question>  Query the codebase with natural language
  context <question> Retrieve bounded unified graph context (--detail compact for agents)
  wiki              Generate a navigable markdown wiki: --output <dir>
  stats             Session token stats (TOON encoding size vs JSON equivalent + LLM usage)
  export [scope]    Export dependency graph as standalone HTML: --format html --output <file>

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format; each command lists the ones it writes in graph-it <command> --help.
                    Any other format exits 4.
  --help, -h        Show this help
  --version, -v     Show version
  --reindex         Discard the cached index and reviews, rebuild the index
  --no-cache        Neither read nor write the index and review cache (also GRAPH_IT_NO_CACHE=1)

Unknown options exit 1 with the closest option.

MCP Client Integration:
  Use "graph-it serve" as the MCP server command in any MCP-compatible client.

  Claude Desktop (~/.config/claude/claude_desktop_config.json or macOS equivalent):
    {
      "mcpServers": {
        "graph-it-live": {
          "command": "graph-it",
          "args": ["serve"],
          "env": { "WORKSPACE_ROOT": "/path/to/project" }
        }
      }
    }

  VS Code (.vscode/mcp.json):
    {
      "servers": {
        "graph-it-live": {
          "type": "stdio",
          "command": "graph-it",
          "args": ["serve"],
          "env": { "WORKSPACE_ROOT": "\${workspaceFolder}" }
        }
      }
    }

  Cursor (.cursor/mcp.json):
    {
      "mcpServers": {
        "graph-it-live": {
          "type": "stdio",
          "command": "graph-it",
          "args": ["serve"],
          "env": { "WORKSPACE_ROOT": "\${workspaceFolder}" }
        }
      }
    }

  Codex CLI:
    codex mcp add graph-it-live --env WORKSPACE_ROOT=/path/to/project -- graph-it serve

  Codex config (~/.codex/config.toml or .codex/config.toml):
    [mcp_servers.graph-it-live]
    command = "graph-it"
    args = ["serve"]

    [mcp_servers.graph-it-live.env]
    WORKSPACE_ROOT = "/path/to/project"

  Claude Code CLI:
    claude mcp add graph-it -- graph-it serve

  Windsurf (~/.codeium/windsurf/mcp_config.json):
    {
      "mcpServers": {
        "graph-it-live": {
          "command": "graph-it",
          "args": ["serve"],
          "env": { "WORKSPACE_ROOT": "\${workspaceFolder}" }
        }
      }
    }

  Run "graph-it tool --list" to see the MCP tools it can call.

Examples:
  graph-it scan
  graph-it summary
  graph-it trace src/index.ts#main
  graph-it explain src/utils.ts
  graph-it path src/index.ts
  graph-it path-in src/index.ts
  graph-it check-dependencies src/index.ts
  graph-it cycles src/index.ts
  graph-it architecture
  graph-it architecture --format mermaid
  graph-it check src/api.ts
  graph-it review-pr --base origin/main --format markdown
  graph-it tool analyze_dependencies --filePath=/abs/path/file.ts
  graph-it query "how does Spider crawl files"
  graph-it context "what calls the request handler" --format toon --detail compact
  graph-it wiki --output wiki --top 15
  graph-it stats
  graph-it export --format html --output graph.html
  graph-it update
`.trimStart();

// ============================================================================
// Helpers
// ============================================================================

/**
 * Find the index of `command` in raw argv, skipping over global flags and — for
 * string-typed global flags (e.g. --workspace <path>) — their value, so a value
 * that happens to equal the command name (or precede it) isn't mistaken for it.
 */
export function findCommandStart(argv: string[], command: string): number {
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === command) return i;
    const longName = token.replace(/^--/, "");
    const shortEntry = token.startsWith("-") && !token.startsWith("--")
      ? Object.entries(GLOBAL_OPTIONS).find(([, opt]) => `-${opt.short}` === token)
      : undefined;
    const optDef = GLOBAL_OPTIONS[longName] ?? shortEntry?.[1];
    if (optDef?.type === "string" && i + 1 < argv.length) {
      i += 2;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Remove global flags (and the value of string-typed ones) from a command's raw
 * args. Global flags are already parsed once by main(); left in place, they leak
 * into command parsing: `summary --format toon` reads `--format` as the file,
 * `query ... --workspace dir` appends `dir` to the question, and `context -f json`
 * rejects `-f` as an unknown option.
 */
export function stripGlobalOptions(args: string[]): string[] {
  const result: string[] = [];
  let i = 0;
  while (i < args.length) {
    const token = args[i];
    const [name, inlineValue] = token.startsWith("--") ? token.slice(2).split("=", 2) : [token];
    const optDef = Object.entries(GLOBAL_OPTIONS).find(([long, opt]) =>
      token.startsWith("--") ? long === name : `-${opt.short}` === token,
    )?.[1];
    if (!optDef) {
      result.push(token);
      i += 1;
      continue;
    }
    i += optDef.type === "string" && inlineValue === undefined ? 2 : 1;
  }
  return result;
}

/**
 * Before the command name only global options may stand. Checked before the command itself:
 * `--worksapce . scan` would otherwise report "." as an unknown command.
 */
export function assertGlobalOptions(argv: string[], command: string): void {
  // No command (""): every token is a global option.
  const start = command === "" ? argv.length : findCommandStart(argv, command);
  const [unknownGlobal] = start >= 0 ? stripGlobalOptions(argv.slice(0, start)) : [];
  if (unknownGlobal === undefined) return;
  const names = Object.keys(GLOBAL_OPTIONS).map((name) => `--${name}`);
  const [closest] = closestNames(names, unknownGlobal, 1);
  const hint = closest ? ` Did you mean ${closest}?` : "";
  throw new CliError(
    `Unknown option ${unknownGlobal}.${hint} Global options: ${names.join(", ")}.`,
    ExitCode.GENERAL_ERROR,
  );
}

/**
 * The format and the checked arguments of `command` (see parseCommandArgs). Read from raw argv,
 * not the top-level positionals: parseArgs({ strict: false }) swallows the command flags it does
 * not know (`wiki --output`, `query --depth`) and strips them from its positionals.
 */
export function readCommandLine(
  command: string,
  commandArgs: string[],
  requestedFormat: unknown,
  argv: string[] = process.argv.slice(2),
): { format: CliOutputFormat; args: string[] } {
  const start = findCommandStart(argv, command);
  assertGlobalOptions(argv, command);
  if (requestedFormat !== undefined && (typeof requestedFormat !== "string" || requestedFormat === "")) {
    throw new CliError("--format needs a value. Run graph-it <command> --help for the formats.", ExitCode.GENERAL_ERROR);
  }
  const argsAfterCommand = start >= 0 ? argv.slice(start + 1) : commandArgs;
  return {
    format: resolveCommandFormat(command, requestedFormat),
    args: parseCommandArgs(command, stripGlobalOptions(argsAfterCommand)),
  };
}

/**
 * Build the runtime for this invocation, applying the index-cache flags.
 *
 * Exported so the flag semantics are unit-testable: `main()` itself only runs
 * when the built bundle is the process entry point.
 */
export function createRuntime(
  workspaceRoot: string,
  values: { reindex?: unknown; "no-cache"?: unknown; workspace?: unknown },
): CliRuntime {
  const runtime = new CliRuntime(workspaceRoot, {
    cache: !values["no-cache"],
    requireProject: values.workspace === undefined,
  });
  if (values.reindex) {
    runtime.clearCache();
  }
  return runtime;
}

/** Prints the error on stderr and returns its exit code. */
function reportError(err: unknown): number {
  const { message, exitCode } = classifyError(err);
  // After Ctrl-C the disposed runtime makes the command fail: that error is the signal's echo, not news.
  if (requestedSignalExitCode === undefined) process.stderr.write(`Error: ${message}\n`);
  return exitCode;
}

/** Phase lines only for a long command on a TTY stderr (#717). */
export function createProgress(command: string, stderrIsTTY = process.stderr.isTTY === true): CliProgress {
  return new CliProgress(stderrIsTTY && PROGRESS_COMMANDS.has(command));
}

export function commandWantsHelp(command: string, commandArgs: string[], rawArgvSlice: string[]): boolean {
  return commandArgs.includes("--help") || commandArgs.includes("-h") ||
    (rawArgvSlice.includes("--help") && rawArgvSlice.indexOf(command) < rawArgvSlice.indexOf("--help")) ||
    (rawArgvSlice.includes("-h") && rawArgvSlice.indexOf(command) < rawArgvSlice.indexOf("-h"));
}

/** `tool <name> --help` lists that tool's parameters; anything else gets the command's help. */
async function resolveCommandHelp(command: string, commandArgs: string[]): Promise<string> {
  const { getCommandHelp } = await import("./commandHelp.js");
  const toolHelp = command === "tool" && commandArgs[0]
    ? (await import("./commands/tool.js")).getToolHelp(commandArgs[0])
    : undefined;
  return toolHelp ?? getCommandHelp(command);
}

// ============================================================================
// Main
// ============================================================================

/**
 * The REPL runtime, refused (CliError, exit 3) before anything is written or
 * walked — update-check cache, autocomplete file list — when the root is not a project.
 */
export function createReplRuntime(values: Record<string, unknown>): CliRuntime {
  const runtime = createRuntime(resolveCliWorkspaceRoot(values.workspace as string | undefined), values);
  runtime.assertProjectRoot();
  return runtime;
}

/** Handle the no-command case: launch REPL in TTY, print help otherwise. */
async function handleNoCommand(values: Record<string, unknown>): Promise<void> {
  try {
    assertGlobalOptions(process.argv.slice(2), "");
  } catch (err) {
    process.exit(reportError(err));
  }
  if (process.stdin.isTTY) {
    let runtime: CliRuntime;
    try {
      runtime = createReplRuntime(values);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(err.exitCode);
    }
    await maybeNotifyCliUpdate({ workspaceRoot: runtime.workspaceRoot, currentVersion: VERSION });
    const { run } = await import("./commands/repl.js");
    await run(runtime);
    process.exit(ExitCode.SUCCESS);
  }
  process.stdout.write(HELP);
  process.exit(ExitCode.SUCCESS);
}

async function maybeRunStartupUpdateCheck(command: string, workspaceRoot: string): Promise<void> {
  if (command === "install" || command === "update") {
    return;
  }

  await maybeNotifyCliUpdate({
    workspaceRoot,
    currentVersion: VERSION,
  });
}

/** A report that also fails the run (check-architecture) still goes to stdout, before the error. */
function writeFailingReport(err: unknown, format: CliOutputFormat, workspaceRoot: string): void {
  if (err instanceof CliError && err.output) process.stdout.write(renderCliOutput(err.output, format, workspaceRoot));
}

/** serve's MCP server child applies (and warns about) its own tiering; parsing compiles no WebAssembly before this. */
function applyCliWasmTiering(command: string | undefined): void {
  if (command === "serve") return;
  const warning = applyWasmTiering();
  if (warning) process.stderr.write(`${warning}\n`);
}

async function main(): Promise<void> {
  let parsedArgs: ReturnType<typeof parseArgs>;

  try {
    parsedArgs = parseArgs({
      args: process.argv.slice(2),
      options: GLOBAL_OPTIONS,
      allowPositionals: true,
      strict: false,
    });
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(ExitCode.GENERAL_ERROR);
  }

  const { values, positionals } = parsedArgs;

  const [command, ...commandArgs] = positionals;
  applyCliWasmTiering(command);

  // --help/-h is a global flag recognized regardless of position, so
  // `graph-it <command> --help` must resolve to per-command help, not the
  // generic top-level HELP text. Only fall back to the generic HELP when
  // no command was given at all.
  if (values.help && !command) {
    process.stdout.write(HELP);
    process.exit(ExitCode.SUCCESS);
  }

  if (values.version) {
    process.stdout.write(`graph-it-live v${VERSION}\n`);
    process.exit(ExitCode.SUCCESS);
  }

  if (!command) {
    await handleNoCommand(values);
    return;
  }

  // Per-command --help dispatch (check both parsed positionals and raw argv flags)
  const rawArgvSlice = process.argv.slice(2);
  let format: CliOutputFormat;
  let rawCommandArgs: string[];
  let workspaceRoot: string;
  try {
    assertGlobalOptions(rawArgvSlice, command);
    commandSpec(command);
    if (values.help || commandWantsHelp(command, commandArgs, rawArgvSlice)) {
      process.stdout.write(await resolveCommandHelp(command, commandArgs));
      process.exit(ExitCode.SUCCESS);
    }
    ({ format, args: rawCommandArgs } = readCommandLine(command, commandArgs, values.format));
    workspaceRoot = resolveCliWorkspaceRoot(values.workspace as string | undefined);
  } catch (err) {
    process.exit(reportError(err));
  }
  const runtime = createRuntime(workspaceRoot, values);
  runtime.progress = createProgress(command);
  activeRuntime = runtime;

  // Commands that don't need a workspace (skip runtime init to avoid side-effects)
  // serve: the MCP child builds its own index; outside a project it starts without a workspace.
  const WORKSPACE_FREE = new Set(["install", "update", "stats", "serve"]);
  // Start the runtime themselves, only when their result cache misses (#840).
  const LAZY_INIT = new Set(["review-pr"]);

  try {
    if (!WORKSPACE_FREE.has(command) && !LAZY_INIT.has(command)) {
      runtime.enableErrorCollection();
      await runtime.init();
      runtime.disableErrorCollection(); // Discard init errors (parse/analysis)
    }

    // Its cache lives in <root>/.graph-it/: never write one into a home or root directory.
    if (runtime.isProjectRoot) await maybeRunStartupUpdateCheck(command, workspaceRoot);

    runtime.enableErrorCollection();
    const output = await dispatch(command, rawCommandArgs, runtime, format);
    runtime.disableErrorCollection(); // Discard command parse errors
    runtime.progress.finish();
    if (output) {
      process.stdout.write(renderCliOutput(output, format, workspaceRoot));
    }
    process.exitCode = ExitCode.SUCCESS;
  } catch (err) {
    runtime.progress.end();
    writeFailingReport(err, format, workspaceRoot);
    process.exitCode = reportError(err);
  } finally {
    await runtime.dispose().catch(() => {/* best-effort */});
    activeRuntime = undefined;
    if (requestedSignalExitCode !== undefined) process.exitCode = requestedSignalExitCode;
  }
}

// ============================================================================
// Command Dispatcher
// ============================================================================

async function dispatch(
  command: string,
  args: string[],
  runtime: CliRuntime,
  format: CliOutputFormat,
): Promise<string> {
  if (command === "context") {
    const { run } = await import("./commands/context.js");
    return run(args, runtime, format);
  }

  switch (command) {
    case "scan": {
      const { run } = await import("./commands/scan.js");
      return run(args, runtime, format);
    }
    case "summary": {
      const { run } = await import("./commands/summary.js");
      return run(args, runtime, format);
    }
    case "trace": {
      const { run } = await import("./commands/trace.js");
      return run(args, runtime, format);
    }
    case "explain": {
      const { run } = await import("./commands/explain.js");
      return run(args, runtime, format);
    }
    case "path": {
      const { run } = await import("./commands/path.js");
      return run(args, runtime, format);
    }
    case "path-in": {
      const { run } = await import("./commands/pathIn.js");
      return run(args, runtime, format);
    }
    case "check-dependencies": {
      const { run } = await import("./commands/checkDependencies.js");
      return run(args, runtime, format);
    }
    case "cycles": {
      const { run } = await import("./commands/cycles.js");
      return run(args, runtime, format);
    }
    case "architecture": {
      const { run } = await import("./commands/architecture.js");
      return run(args, runtime, format);
    }
    case "check-architecture": {
      const { run } = await import("./commands/checkArchitecture.js");
      return run(args, runtime, format);
    }
    case "decorators": {
      const { run } = await import("./commands/decorators.js");
      return run(args, runtime, format);
    }
    case "init": {
      const { run } = await import("./commands/init.js");
      return run(args, runtime, format);
    }
    case "diagram": {
      const { run } = await import("./commands/diagram.js");
      return run(args, runtime, format);
    }
    case "check": {
      const { run } = await import("./commands/check.js");
      return run(args, runtime, format);
    }
    case "review-pr": {
      const { run } = await import("./commands/reviewPr.js");
      return run(args, runtime, format);
    }
    case "serve": {
      const { run } = await import("./commands/serve.js");
      return run(args, runtime, format);
    }
    case "tool": {
      const { run } = await import("./commands/tool.js");
      return run(args, runtime, format);
    }
    case "install": {
      const { run } = await import("./install.js");
      return run(args, runtime, format);
    }
    case "update": {
      const { run } = await import("./commands/update.js");
      return run(args, runtime, format);
    }
    case "query": {
      const { run } = await import("./commands/query.js");
      return run(args, runtime, format);
    }
    case "wiki": {
      const { run } = await import("./commands/wiki.js");
      return run(args, runtime, format);
    }
    case "stats": {
      const { run } = await import("./commands/stats.js");
      return run(args, runtime, format);
    }
    case "export": {
      // html is its only format (resolveCommandFormat refuses others): "text" means none was passed.
      const { runExportHtml } = await import("./commands/ExportHtmlCommand.js");
      const workspaceName = runtime.workspaceRoot.split("/").pop() ?? "workspace";
      await runExportHtml(runtime, workspaceName, args);
      return "";
    }
    default:
      // Unreachable: main() refuses an unknown command (commandSpec) before dispatching.
      throw new CliError(`Unknown command "${command}". Run graph-it --help for usage.`, ExitCode.GENERAL_ERROR);
  }
}

// Start — guarded so importing this module (e.g. from tests, to reach the
// exported pure helpers below) doesn't trigger a real CLI run + process.exit.
// Bundled to CJS (esbuild), so require.main is the standard entry-point check.
if (require.main === module) {
  main().catch((err) => {
    process.exit(reportError(err));
  });
}
