import path from 'node:path';
import { normalizePath } from '../types';

/** A file the analysis could not read or parse, workspace-relative. */
export interface SkippedFile {
  file: string;
  reason: string;
}

const MAX_NAMED = 5;

/** Workspace-relative entries, so no surface prints an absolute path. */
export function relativeSkippedFiles(skipped: ReadonlyArray<SkippedFile>, rootDir: string): SkippedFile[] {
  return skipped.map(({ file, reason }) => ({ file: normalizePath(path.relative(rootDir, file)), reason }));
}

/** One line naming the skipped files (CLI, MCP and extension share it); null when none (#886 AC18.5). */
export function describeSkippedFiles(skipped: ReadonlyArray<SkippedFile>): string | null {
  if (skipped.length === 0) return null;
  const named = skipped.slice(0, MAX_NAMED).map(({ file, reason }) => `${file} (${reason})`).join(', ');
  const more = skipped.length > MAX_NAMED ? `, and ${skipped.length - MAX_NAMED} more` : '';
  return `${skipped.length} ${skipped.length === 1 ? 'file' : 'files'} skipped, unreadable or binary: ${named}${more}. The other files are still indexed.`;
}

/** The `skippedFiles` field of an index status (MCP and LM tool), absent when no file was skipped. */
export function skippedFilesField(files: ReadonlyArray<SkippedFile>): { skippedFiles?: { count: number; warning: string; files: SkippedFile[] } } {
  const warning = describeSkippedFiles(files);
  return warning ? { skippedFiles: { count: files.length, warning, files: [...files] } } : {};
}
