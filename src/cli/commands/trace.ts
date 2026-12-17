/**
 * CLI Command: trace
 *
 * Traces execution flow from a symbol.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import { executeTraceFunctionExecution } from "../../mcp/tools";
import { callGraphNotIndexedField } from "../../mcp/tools/workspace";
import { CliError, ExitCode } from "../errors";
import { readIntegerOption } from "../options";
import type { CliOutputFormat } from "../formatter";
import { formatOutput } from "../formatter";
import type { CliRuntime } from "../runtime";
import { parseTargetRef } from "../symbols";

export async function run(
  args: string[],
  runtime: CliRuntime,
  format: CliOutputFormat,
): Promise<string> {
  if (args.length === 0) {
    throw new CliError(
      "Usage: graph-it trace <file#SymbolName> [--maxDepth N]",
      ExitCode.GENERAL_ERROR,
    );
  }

  const ref = parseTargetRef(args[0], runtime.workspaceRoot);
  if (!ref.symbolName) {
    throw new CliError(
      "trace requires a symbol name: file.ts#FunctionName",
      ExitCode.GENERAL_ERROR,
    );
  }

  const maxDepth = readIntegerOption(args, "--maxDepth", { min: 1, max: 100 });

  await runtime.ensureIndexed();

  const result = await executeTraceFunctionExecution({
    filePath: ref.filePath,
    symbolName: ref.symbolName,
    maxDepth,
  });

  // The trace builds the call graph: a file it refused (limit exceeded) is listed, never silently absent.
  const notIndexed = callGraphNotIndexedField();
  const shown = notIndexed ? { ...result, callGraph: { notIndexed } } : result;
  return formatOutput(shown, format, "trace", runtime.workspaceRoot);
}
