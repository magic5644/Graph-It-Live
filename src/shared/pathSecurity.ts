import * as fs from "node:fs";
import * as path from "node:path";
import { normalizePathForComparison } from "./path";

function resolveExistingAncestor(filePath: string): string {
  let currentPath = filePath;

  while (!fs.existsSync(currentPath)) {
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) return filePath;
    currentPath = parentPath;
  }

  return fs.realpathSync.native(currentPath);
}

/** Both normalized for comparison. A file system or drive root (`/`, `c:/`) already ends with the separator. */
function isSameOrInside(filePath: string, root: string): boolean {
  return filePath === root || filePath.startsWith(root.endsWith("/") ? root : `${root}/`);
}

export function isPathWithinRoot(filePath: string, rootDir: string): boolean {
  const resolvedPath = normalizePathForComparison(path.resolve(rootDir, filePath));
  const resolvedRoot = normalizePathForComparison(path.resolve(rootDir));
  return isSameOrInside(resolvedPath, resolvedRoot);
}

export function isPathWithinRootCanonical(
  filePath: string,
  rootDir: string,
): boolean {
  if (!isPathWithinRoot(filePath, rootDir)) return false;

  const resolvedRoot = path.resolve(rootDir);
  if (!fs.existsSync(resolvedRoot)) return true;

  const resolvedPath = path.resolve(rootDir, filePath);
  const canonicalRoot = normalizePathForComparison(fs.realpathSync.native(resolvedRoot));
  const canonicalPath = normalizePathForComparison(resolveExistingAncestor(resolvedPath));
  return isSameOrInside(canonicalPath, canonicalRoot);
}

/**
 * Check that filePath stays inside rootDir and return the absolute path that
 * was checked. A relative path is resolved against rootDir, not the process
 * cwd: callers must use the returned path for file I/O.
 */
export function validateWorkspacePath(filePath: string, rootDir: string): string {
  if (filePath.includes("\0")) {
    throw new Error("Path contains null bytes");
  }
  if (!isPathWithinRoot(filePath, rootDir)) {
    throw new Error(`File path is outside workspace: ${filePath}`);
  }
  if (!isPathWithinRootCanonical(filePath, rootDir)) {
    throw new Error(`File path escapes workspace through a symbolic link: ${filePath}`);
  }
  return path.resolve(rootDir, filePath);
}

export function toWorkspaceRelativePath(
  absolutePath: string,
  workspaceRoot: string,
): string {
  const relativePath = path.relative(workspaceRoot, absolutePath);
  // The first segment decides: `..a.ts` is a file inside the root, `../a.ts` is not.
  const firstSegment = relativePath.split(/[\\/]/, 1)[0];
  if (firstSegment === ".." || path.isAbsolute(relativePath)) {
    return `[external:${path.basename(absolutePath)}]`;
  }
  return relativePath.replaceAll("\\", "/");
}

/** Validate that a file exists and is a regular file. */
export async function validateFileExists(filePath: string): Promise<void> {
  try {
    const stats = await fs.promises.stat(filePath);
    if (!stats.isFile()) {
      throw new Error(`Path is not a file: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`File not found: ${filePath}`, { cause: error });
    }
    throw error;
  }
}
