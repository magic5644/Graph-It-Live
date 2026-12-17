/** A node a cross-file stub can resolve to: its file path, export flag and stable id. */
export interface PathCandidate { id: string; path: string; isExported: number }

interface TrieNode<T> { children: Map<string, TrieNode<T>>; best: T }

/** Tie-break inside one directory depth: exported first, then the lowest id. */
function preferred<T extends PathCandidate>(a: T, b: T): T {
  if (a.isExported !== b.isExported) return a.isExported > b.isExported ? a : b;
  return b.id < a.id ? b : a;
}

/** Directory segments of a path, the leading `""` and a drive segment kept. */
const directories = (filePath: string) => filePath.split("/").slice(0, -1);

/**
 * Picker returning, for a caller file, the candidate whose directory shares the most leading segments with it,
 * then exported first, then the lowest id. Each node of a directory trie keeps the best candidate of its subtree,
 * so one pick walks the caller's directory once: O(depth) instead of O(candidates) per stub.
 */
export function nearestCandidatePicker<T extends PathCandidate>(candidates: readonly T[]): (sourcePath: string) => T {
  if (candidates.length === 1) return () => candidates[0];
  const root: TrieNode<T> = { children: new Map(), best: candidates[0] };
  for (const candidate of candidates) {
    let node = root;
    node.best = preferred(node.best, candidate);
    for (const segment of directories(candidate.path)) {
      let child = node.children.get(segment);
      if (!child) {
        child = { children: new Map(), best: candidate };
        node.children.set(segment, child);
      }
      child.best = preferred(child.best, candidate);
      node = child;
    }
  }
  return (sourcePath) => {
    let node = root;
    for (const segment of directories(sourcePath)) {
      const child = node.children.get(segment);
      if (!child) break;
      node = child;
    }
    return node.best;
  };
}
