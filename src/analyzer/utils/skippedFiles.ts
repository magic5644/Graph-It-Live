import { existsSync, lstatSync } from 'node:fs';
import path from 'node:path';
import { normalizePath, SpiderError, SpiderErrorCode } from '../types';

/** A file the analysis could not read or parse, workspace-relative. */
export interface SkippedFile {
  file: string;
  reason: string;
}

const MAX_NAMED = 5;
/** Entries of the `files` array an index status carries; `count` keeps the total. */
export const MAX_REPORTED_FILES = 50;

/** The only reasons a skipped file is reported with: an error message can carry an absolute path, so it is never shown. */
const REASONS = ['binary (NUL bytes)', 'unreadable', 'too large', 'nested too deep', 'parse error', 'limit exceeded'] as const;

/** Not a skip reason: the file is gone, so nothing is listed (ReverseIndexManager.recordSkipped forgets it). */
export const MISSING_FILE = 'missing';

/** Neither the file nor a link at its path exists: a dangling link still is an entry the user can see. */
const isGone = (filePath: string): boolean => {
  if (existsSync(filePath)) return false;
  try {
    lstatSync(filePath);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
};

/**
 * Why a file was skipped, as one word of the fixed vocabulary; `MISSING_FILE` when it no longer exists. Another ENOENT
 * (a missing asset) is a real failure: the file still exists, so it stays listed.
 */
export function skipReason(error: unknown, filePath: string): string {
  const { code, message } = SpiderError.fromError(error);
  if (code === SpiderErrorCode.FILE_NOT_FOUND && isGone(filePath)) return MISSING_FILE;
  if (code === SpiderErrorCode.FILE_TOO_LARGE) return 'too large';
  if (code === SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED) return message.includes('nested too deep') ? 'nested too deep' : 'limit exceeded';
  if (code !== SpiderErrorCode.PARSE_ERROR) return 'unreadable';
  if (message.includes('(NUL bytes)')) return 'binary (NUL bytes)';
  return message.includes('nested too deep') ? 'nested too deep' : 'parse error';
}

/** A control, format or line-separator character (ESC, newline, bidi override, zero width) written visibly as `\u{1B}`. */
export function visibleText(text: string): string {
  return text.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => String.raw`\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`);
}

/** Workspace-relative entries, so no surface prints an absolute path. */
export function relativeSkippedFiles(skipped: ReadonlyArray<SkippedFile>, rootDir: string): SkippedFile[] {
  return skipped.map(({ file, reason }) => ({
    file: visibleText(normalizePath(path.relative(rootDir, file))),
    reason: (REASONS as readonly string[]).includes(reason) ? reason : 'unreadable',
  }));
}

/** One line naming the skipped files (CLI, MCP and extension share it); null when none (#886 AC18.5). */
export function describeSkippedFiles(skipped: ReadonlyArray<SkippedFile>): string | null {
  if (skipped.length === 0) return null;
  const named = skipped.slice(0, MAX_NAMED).map(({ file, reason }) => `${file} (${reason})`).join(', ');
  const more = skipped.length > MAX_NAMED ? `, and ${skipped.length - MAX_NAMED} more` : '';
  return `${skipped.length} ${skipped.length === 1 ? 'file' : 'files'} skipped, unreadable or binary: ${named}${more}. The other files are still indexed.`;
}

/** The `skippedFiles` field of an index status (MCP and LM tool), absent when no file was skipped; `files` stops at 50, `count` and the warning say how many there are. */
export function skippedFilesField(files: ReadonlyArray<SkippedFile>): { skippedFiles?: { count: number; warning: string; files: SkippedFile[] } } {
  const warning = describeSkippedFiles(files);
  return warning ? { skippedFiles: { count: files.length, warning, files: files.slice(0, MAX_REPORTED_FILES) } } : {};
}
