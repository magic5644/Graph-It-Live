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
  const shown = visibleText(rootDir ? toWorkspaceRelativePath(filePath, rootDir) : filePath.split(/[\\/]/).at(-1) ?? "");
  return new SpiderError(`C# analysis limit exceeded: ${what} (${count} > ${cap}) in ${shown}`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, { filePath });
}
