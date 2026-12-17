import { toWorkspaceRelativePath } from "../../shared/pathSecurity";
import { SpiderError, SpiderErrorCode } from "../types";
import { visibleText } from "../utils/skippedFiles";

/** Bounds of the C# symbol graph (#912). Each caps one input a file or a request can grow without limit. */
export const MAX_CSHARP_SYMBOLS_PER_FILE = 10_000;
/** A symbol name; longer ones are not listed (non-exported) or refused (exported). */
export const MAX_CSHARP_NAME_CHARS = 512;
/** A symbol id or full name. */
export const MAX_CSHARP_ID_CHARS = 4096;
/** Sum of `string.length` over every string of one file's analysis. */
export const MAX_CSHARP_OUTPUT_BYTES = 8 * 1024 * 1024;
/** Distinct target files read by one request (a Symbol View scan, one `getSymbolDependents`). */
export const MAX_TARGET_FILES_PER_REQUEST = 1000;
/** Sum of `string.length` of what one request keeps of its target files (type keys, ids, member keys). */
export const MAX_REQUEST_RETAINED_CHARS = 32 * 1024 * 1024;
export const MAX_PARTS_PER_TYPE = 64;
/** Bounds of the C# signature comparison (#919). */
export const MAX_CSHARP_SIGNATURE_SOURCE_CHARS = 1_048_576;
export const MAX_CSHARP_PARAMS_PER_MEMBER = 256;
export const MAX_CSHARP_TYPE_PARAMS = 64;
/** Bounds of the C# attribute inventory (#924). */
/** `using` directives and aliases of one file, all namespace blocks and `global using` included. */
export const MAX_CSHARP_USINGS_PER_FILE = 256;
export const MAX_CSHARP_NAMESPACE_BLOCKS = 64;
/** Distinct `global using` facts of the workspace (not `MAX_CSHARP_IMPORTS`: that is the signature path's per-file count). */
export const MAX_CSHARP_GLOBAL_USINGS = 2000;
/** Bytes read from the head of a not-indexed C# file to find its `global using` directives (#925). */
export const MAX_CSHARP_GLOBAL_PREFIX_BYTES = 65_536;
/** Argument JSON of one file. */
export const MAX_CSHARP_ATTRIBUTE_ARG_BYTES = 262_144;
/** One `using` text. */
export const MAX_CSHARP_USING_CHARS = 256;
/** A `using` node span, checked before any `.text` read. */
export const MAX_CSHARP_USING_SPAN = 1024;
/** An attribute name node span, checked before any `.text` read. */
export const MAX_CSHARP_NAME_SPAN = 4096;
export const MAX_CSHARP_NAME_SEGMENTS = 32;
/** Namespaces and types enclosing an attribute site: chars and segments; never truncated. */
export const MAX_CSHARP_CONTAINER_CHARS = 1024;
export const MAX_CSHARP_CONTAINER_SEGMENTS = 64;

/** Whether dotted containers (`nodes.owner`, an attribute site's container) stay within the caps: chars, segments, no `/`. */
export function containerFits(container: string): boolean {
  return container.length <= MAX_CSHARP_CONTAINER_CHARS && container.split(".").length <= MAX_CSHARP_CONTAINER_SEGMENTS && !container.includes("/");
}
/** Stored `csharp_directives` / `csharp_global` JSON, checked in SQL before it is read. */
export const MAX_CSHARP_DIRECTIVES_BYTES = 163_840;
/** Base class and interfaces a type lists. */
export const MAX_CSHARP_BASES_PER_TYPE = 64;
/** `using N;` directives of one side: each one is a namespace a simple base name may come from. */
export const MAX_CSHARP_IMPORTS = 2000;
/** Removed x added base pairs a comparison matches by import (per file); past it the bases are not paired. */
export const MAX_CSHARP_BASE_PAIRS = 500_000;
/** Breaking lines, non-breaking lines and notes of one comparison together. */
export const MAX_CSHARP_CHANGES_PER_FILE = 10_000;
export const MAX_CSHARP_CONSTRAINTS_PER_TYPE_PARAM = 64;
/** Wall clock one side may take to parse: error recovery on garbage costs about 8 microseconds a byte. */
export const MAX_CSHARP_PARSE_MS = 1_500;
/** `symbolName` filter of a C# comparison. */
export const MAX_CSHARP_SYMBOL_FILTER_CHARS = 500;
export const MAX_CSHARP_EDGES_PER_FILE = 10_000;
/** Referencing files `getSymbolDependents` analyses for a C# file. */
export const MAX_DEPENDENT_FILES = 1000;
/** Referencing files a Symbol View incoming scan analyses (the surface applies it). */
export const MAX_INCOMING_SCAN_FILES = 200;

/**
 * The error of a cap. The message names the file workspace-relative (never absolute) with control characters made visible;
 * the code survives the worker, so no surface guesses a reason from the text.
 */
export function limitError(what: string, count: number, cap: number, filePath: string, rootDir: string | undefined): SpiderError {
  // Capped after visibleText (one character can expand 8x) so the message stays far below 1 KiB.
  const shown = visibleText(rootDir ? toWorkspaceRelativePath(filePath, rootDir) : filePath.split(/[\\/]/).at(-1) ?? "").slice(0, 512);
  return new SpiderError(`C# analysis limit exceeded: ${what} (${count} > ${cap}) in ${shown}`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, { filePath });
}

/** Sum of `string.length` of every string one comparison builds (keys, identities, types, names, descriptions, notes). */
export class OutputBudget {
  private used = 0;
  /** `cap` is a test parameter. */
  constructor(private readonly filePath: string, private readonly rootDir: string | undefined, private readonly cap = MAX_CSHARP_OUTPUT_BYTES) {}

  /** Charges `text` as emitted and returns it; overflow is an error, never a truncated list. */
  charge(text: string): string {
    this.used += text.length;
    if (this.used > this.cap) throw limitError("output size", this.used, this.cap, this.filePath, this.rootDir);
    return text;
  }
}
