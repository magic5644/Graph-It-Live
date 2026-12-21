import { IGNORED_DIRECTORIES } from '../../shared/constants';
import { normalizePath } from '../types';

let cachedRoot: string | undefined;
let cachedRootPrefix = '';

/** `rootDir` normalized, with a trailing `/`; one entry is enough, every caller of a scan passes the same root. */
function rootPrefix(rootDir: string): string {
  if (rootDir !== cachedRoot) {
    cachedRoot = rootDir;
    let root = normalizePath(rootDir);
    while (root.endsWith('/')) root = root.slice(0, -1);
    cachedRootPrefix = `${root}/`;
  }
  return cachedRootPrefix;
}

/**
 * Check if a file path is inside an ignored directory (cross-platform).
 * With `rootDir`, only the part of a path under it is read, so a workspace that itself sits under a directory
 * named like an ignored one (a CI checkout in `.../build`) is analyzed; a path outside the root is read whole.
 * Note: historical name in Spider was `isInNodeModules` but it actually checks all ignored dirs.
 */
export function isInIgnoredDirectory(filePath: string, rootDir?: string): boolean {
  const normalized = normalizePath(filePath);
  const prefix = rootDir ? rootPrefix(rootDir) : '';
  const relative = prefix && normalized.startsWith(prefix) ? normalized.slice(prefix.length) : normalized;

  // Split the path into segments
  const segments = relative.split('/');

  // Check if any segment (excluding the last one which is the filename) matches an ignored directory
  for (let i = 0; i < segments.length - 1; i++) {
    if (IGNORED_DIRECTORIES.includes(segments[i])) {
      return true;
    }
  }

  return false;
}

