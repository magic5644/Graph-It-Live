import * as fs from "node:fs";

/**
 * A cache folder lives in the repository and is input: every read of one of its files goes through `readCacheFile`.
 * Caps sit far above real caches (declarations 0.7 MB, reverse index 0.9 MB, symbols 5 MB on this repository and Serilog)
 * and far below what a read could take down: a read holds the whole file in memory.
 */
export const MAX_DECLARATIONS_BYTES = 64 * 1024 * 1024;
export const MAX_REVERSE_INDEX_BYTES = 256 * 1024 * 1024;
export const MAX_SYMBOLS_BYTES = 256 * 1024 * 1024;
export const MAX_CALLGRAPH_BYTES = 512 * 1024 * 1024;
export const MAX_REVIEW_ENTRY_BYTES = 64 * 1024 * 1024;
/** The guard and the lock are a few hundred bytes. */
export const MAX_SMALL_FILE_BYTES = 1024 * 1024;

/** Why a cache file was refused unread; `ECACHE_TOO_LARGE` is its size, `ECACHE_NOT_REGULAR` a link, a pipe, a directory or a device. */
export type CacheRefusal = "ECACHE_TOO_LARGE" | "ECACHE_NOT_REGULAR" | "ECACHE_CHANGED";

function refused(file: string, code: CacheRefusal, why: string): Error {
  return Object.assign(new Error(`${file} ${why}`), { code });
}

/** O_NOFOLLOW and O_NONBLOCK are undefined on Windows; a pipe then cannot be opened to hang on, and a link is caught by lstat. */
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);

/** Opens without following a link and without waiting on a pipe, then requires a regular file of at most `maxBytes`. */
function openRegularFile(file: string, maxBytes: number): { fd: number; size: number } {
  if (fs.constants.O_NOFOLLOW === undefined && fs.lstatSync(file).isSymbolicLink()) throw refused(file, "ECACHE_NOT_REGULAR", "is a symbolic link");
  const fd = fs.openSync(file, OPEN_FLAGS);
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) throw refused(file, "ECACHE_NOT_REGULAR", "is not a regular file");
    if (stats.size > maxBytes) throw refused(file, "ECACHE_TOO_LARGE", `is above ${maxBytes} bytes`);
    return { fd, size: stats.size };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/**
 * The whole content of a cache file. Throws (`ENOENT` when missing, an `ECACHE_*` code when refused) for a link, a
 * non-regular file, a file above `maxBytes`, or one that changes while it is read: the size comes from the opened
 * descriptor, never from a path another process can swap.
 */
export function readCacheFile(file: string, maxBytes: number): Buffer {
  const { fd, size } = openRegularFile(file, maxBytes);
  try {
    // One byte more than the size: a file that grew after the check shows as longer than it was.
    const buffer = Buffer.allocUnsafe(size + 1);
    let filled = 0;
    for (let read = fs.readSync(fd, buffer, filled, buffer.length - filled, null); read > 0; read = fs.readSync(fd, buffer, filled, buffer.length - filled, null)) {
      filled += read;
      if (filled === buffer.length) break;
    }
    if (filled !== size) throw refused(file, "ECACHE_CHANGED", "changed while it was read");
    return buffer.subarray(0, size);
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether `file` would be refused for what it is or its size (null when readable or missing): no content is read. */
export function cacheFileRefusal(file: string, maxBytes: number): CacheRefusal | null {
  try {
    fs.closeSync(openRegularFile(file, maxBytes).fd);
    return null;
  } catch (error) {
    return refusalOf(error);
  }
}

/** The refusal behind an error thrown by `readCacheFile`, or null for any other failure (missing, unreadable). */
export function refusalOf(error: unknown): CacheRefusal | null {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ECACHE_TOO_LARGE" || code === "ECACHE_NOT_REGULAR" || code === "ECACHE_CHANGED") return code;
  // A link opened with O_NOFOLLOW fails with ELOOP (EMLINK on some systems).
  return code === "ELOOP" || code === "EMLINK" ? "ECACHE_NOT_REGULAR" : null;
}

/** The log line for a refused cache file: never silent, never a path outside the cache folder. */
export function refusalMessage(name: string, refusal: CacheRefusal): string {
  const why = { ECACHE_TOO_LARGE: "above its size cap", ECACHE_NOT_REGULAR: "not a regular file", ECACHE_CHANGED: "changed while it was read" }[refusal];
  return `Ignoring cache file ${name} (${why}, not read); it will be rebuilt`;
}
