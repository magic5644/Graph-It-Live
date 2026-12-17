import { toWorkspaceRelativePath } from "@/shared/pathSecurity";
import type { Tree } from "web-tree-sitter";
import { containerFits, MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS } from "../languages/csharpLimits";
import { SpiderError, SpiderErrorCode } from "../types";
import { visibleText } from "../utils/skippedFiles";

/** Bounded work per file for the call graph extractor: each caps an input a file can grow without limit. */
export const MAX_EXTRACT_SOURCE_BYTES = 1024 * 1024;
export const MAX_AST_DEPTH = 1000;
export const MAX_EXTRACT_CAPTURES = 100_000;

/** The error of an extractor cap: the file is named workspace-relative, control characters made visible. */
export function extractLimitError(what: string, count: number, cap: number, unit: string, filePath: string, rootDir: string): SpiderError {
  const shown = visibleText(toWorkspaceRelativePath(filePath, rootDir));
  return new SpiderError(`Analysis limit exceeded: ${what} (${count} > ${cap}${unit}) in ${shown}`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, { filePath });
}

/**
 * Throws when a C# container is over a cap, so the file is refused before any owner is stored: `nodes.owner` and the
 * qualified stubs repeat it per definition and per call. Segments count the joined container (`namespace A.B.C` is 3).
 */
export function assertContainerFits(container: string, filePath: string, rootDir: string): void {
  if (containerFits(container)) return;
  const segments = container.split(".").length;
  if (container.length > MAX_CSHARP_CONTAINER_CHARS) throw extractLimitError("C# container", container.length, MAX_CSHARP_CONTAINER_CHARS, " chars", filePath, rootDir);
  if (segments > MAX_CSHARP_CONTAINER_SEGMENTS) throw extractLimitError("C# container", segments, MAX_CSHARP_CONTAINER_SEGMENTS, " segments", filePath, rootDir);
  throw extractLimitError("C# container separators", container.split("/").length - 1, 0, "", filePath, rootDir);
}

/** Throws when `source` is over the cap, before anything parses it. UTF-8 takes 3 bytes per UTF-16 unit at most. */
export function assertSourceSize(source: string, filePath: string, rootDir: string): void {
  if (source.length * 3 <= MAX_EXTRACT_SOURCE_BYTES) return;
  const bytes = Buffer.byteLength(source);
  if (bytes > MAX_EXTRACT_SOURCE_BYTES) throw extractLimitError("file size", bytes, MAX_EXTRACT_SOURCE_BYTES, " bytes", filePath, rootDir);
}

/** The depth of a tree (root 0), stopping once it passes `cap`: one iterative pre-order pass, no recursion. */
export function treeDepth(tree: Tree, cap: number = MAX_AST_DEPTH): number {
  const cursor = tree.walk();
  try {
    let depth = 0;
    let deepest = 0;
    for (;;) {
      if (cursor.gotoFirstChild()) {
        depth++;
        if (depth > deepest) deepest = depth;
        if (deepest > cap) return deepest;
        continue;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return deepest;
        depth--;
      }
    }
  } finally {
    cursor.delete();
  }
}

/** Depth of each tree that went through `assertTreeDepth`, read by `nearestScope` to pick its lookup. */
export const checkedTreeDepths = new WeakMap<Tree, number>();

export function assertTreeDepth(tree: Tree, filePath: string, rootDir: string): void {
  const depth = treeDepth(tree);
  checkedTreeDepths.set(tree, depth);
  if (depth > MAX_AST_DEPTH) throw extractLimitError("file nesting depth", depth, MAX_AST_DEPTH, "", filePath, rootDir);
}

export function assertCaptureCount(count: number, filePath: string, rootDir: string): void {
  if (count > MAX_EXTRACT_CAPTURES) throw extractLimitError("file captures", count, MAX_EXTRACT_CAPTURES, "", filePath, rootDir);
}

/** A grammar or its query could not be loaded: the extraction never ran. The message names no path (WASM paths are in `cause`). */
export class LanguageUnavailableError extends Error {
  constructor(grammar: string, cause: unknown) {
    super(`Language unavailable: ${grammar}`, { cause });
    this.name = "LanguageUnavailableError";
  }
}
