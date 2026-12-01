/**
 * CLI Command: decorators
 *
 * Lists the TS/JS decorator applications on classes and methods from the call graph index, with the
 * same computation, parameters and messages as graphitlive_find_decorators (only option names differ).
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import type { QueryStyle } from "../../analyzer/callgraph/decoratorQuery";
import { renderToolMarkdown } from "../../mcp/markdownViews";
import { parseToolParams } from "../../mcp/paramIssues";
import { executeFindDecorators } from "../../mcp/tools/decorators";
import { FindDecoratorsParamsSchema } from "../../mcp/types";
import { CliError, ExitCode } from "../errors";
import type { CliOutputFormat } from "../formatter";
import { formatOutput } from "../formatter";
import type { CliRuntime } from "../runtime";
import { renderDecoratorsText } from "./decoratorsReport";

/** Option names and next steps as a CLI user types them. */
export const CLI_DECORATOR_STYLE: QueryStyle = {
  option: (name) => `--${name}`,
  next: (args) => `graph-it decorators ${args}`,
  reindex: "--reindex",
};

const STRING_OPTIONS = ["decorator", "module", "scope", "target"] as const;
const NUMBER_OPTIONS = ["limit", "offset"] as const;

/** The option values as the MCP tool takes them; a number option that is no number stays text for the schema to name. */
function readParams(args: string[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const value = (name: string) => {
    const index = args.indexOf(`--${name}`);
    if (index >= 0 && args.includes(`--${name}`, index + 1)) {
      throw new CliError(`--${name} is given twice; pass it once.`, ExitCode.GENERAL_ERROR);
    }
    return index < 0 ? undefined : args[index + 1];
  };
  for (const name of STRING_OPTIONS) {
    const raw = value(name);
    if (raw !== undefined) params[name] = raw;
  }
  for (const name of NUMBER_OPTIONS) {
    const raw = value(name);
    if (raw !== undefined) params[name] = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw;
  }
  return params;
}

export async function run(args: string[], runtime: CliRuntime, format: CliOutputFormat): Promise<string> {
  const parsed = parseToolParams(FindDecoratorsParamsSchema, readParams(args));
  // The schema names its parameters as quoted keys (`"limit" must be …`): only those become CLI options.
  if (!parsed.success) throw new CliError(parsed.error.replaceAll(/"(decorator|module|scope|target|limit|offset)"(?= must| is)/g, '"--$1"'), ExitCode.GENERAL_ERROR);
  const result = await executeFindDecorators(parsed.data, CLI_DECORATOR_STYLE);
  if (format === "text") return renderDecoratorsText(result);
  if (format === "markdown") {
    const markdown = renderToolMarkdown("find_decorators", result);
    if (markdown === undefined) throw new CliError("graph-it decorators has no markdown view.", ExitCode.UNSUPPORTED_FORMAT);
    return markdown;
  }
  return formatOutput(result, format, "decorators", runtime.workspaceRoot);
}
