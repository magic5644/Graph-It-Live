import { toWorkspaceRelativePath } from "../../shared/pathSecurity";
import { readCacheFile, refusalOf } from "../cache/cacheRead";
import { visibleText } from "./skippedFiles";

/** An omitted `newContent` reads the file on disk: no more than the 1 MiB an inline `newContent` may hold. */
export const MAX_CURRENT_FILE_BYTES = 1_048_576;

/**
 * The current content of `filePath` for a comparison, read with a bound (opened without following a link, size taken from
 * the descriptor, at most size + 1 bytes read). The messages are fixed texts naming the workspace-relative path: a system
 * error message embeds the absolute one.
 */
export function readCurrentFile(filePath: string, rootDir: string): string {
  const shown = visibleText(toWorkspaceRelativePath(filePath, rootDir)).slice(0, 512);
  try {
    return readCacheFile(filePath, MAX_CURRENT_FILE_BYTES).toString("utf8");
  } catch (error) {
    const refusal = refusalOf(error);
    if (refusal === "ECACHE_NOT_REGULAR") throw new Error(`Cannot compare ${shown}: not a regular file.`, { cause: error });
    if (refusal) throw new Error(`File too large to compare: ${shown} is above 1 MiB.`, { cause: error });
    throw new Error(`Cannot read current file: ${shown}`, { cause: error });
  }
}
