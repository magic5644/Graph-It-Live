/**
 * CLI Error Handling
 *
 * Structured exit codes and error messages for the Graph-It-Live CLI.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import { SpiderError, SpiderErrorCode } from "../analyzer/types";
import { isSkipError } from "../analyzer/utils/skippedFiles";

/** CLI exit codes */
export const ExitCode = {
  /** Command completed successfully */
  SUCCESS: 0,
  /** General/unspecified error */
  GENERAL_ERROR: 1,
  /** Symbol reference is ambiguous (multiple matches) */
  AMBIGUOUS_SYMBOL: 2,
  /** Workspace not found or not indexed */
  WORKSPACE_NOT_FOUND: 3,
  /** Unsupported format/command combination */
  UNSUPPORTED_FORMAT: 4,
  /** Path outside workspace (security violation) */
  SECURITY_VIOLATION: 5,
} as const;

export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

/**
 * CLI-specific error with structured exit code
 */
export class CliError extends Error {
  readonly exitCode: ExitCode;
  /** Printed to stdout before the error: a command's report that also fails the run (e.g. check-architecture). */
  readonly output?: string;

  constructor(message: string, exitCode: ExitCode, output?: string) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.output = output;
  }
}

/**
 * Map well-known error patterns to appropriate exit codes.
 */
export function classifyError(error: unknown): { message: string; exitCode: ExitCode } {
  if (error instanceof CliError) {
    return { message: error.message, exitCode: error.exitCode };
  }

  const message = error instanceof Error ? error.message : String(error);

  // Before the message sniffing: an ambiguity message carries module paths taken from source files.
  if (error instanceof SpiderError && error.code === SpiderErrorCode.AMBIGUOUS_REFERENCE) {
    return { message, exitCode: ExitCode.AMBIGUOUS_SYMBOL };
  }

  // A skipped file (too large, read timed out) names a workspace file: "outside workspace" in that name is no security violation (#960).
  if (isSkipError(error)) {
    return { message, exitCode: ExitCode.GENERAL_ERROR };
  }

  // A limit error names a workspace file: "outside workspace" in that name must not read as a security violation.
  if (error instanceof SpiderError && (error.code === SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED || error.code === SpiderErrorCode.SYMBOL_UNRESOLVED)) {
    return { message, exitCode: ExitCode.GENERAL_ERROR };
  }

  if (message.includes("Path traversal") || message.includes("outside workspace") || message.includes("outside the workspace") || message.includes("escapes workspace")) {
    return { message, exitCode: ExitCode.SECURITY_VIOLATION };
  }

  if (message.includes("not initialized") || message.includes("Workspace not") || message.includes("no rootDir")) {
    return { message, exitCode: ExitCode.WORKSPACE_NOT_FOUND };
  }

  return { message, exitCode: ExitCode.GENERAL_ERROR };
}
