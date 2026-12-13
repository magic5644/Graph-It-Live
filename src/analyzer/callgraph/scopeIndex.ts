import type { Node as TreeNode, Tree } from "web-tree-sitter";
import { EnclosingDefinitions } from "./enclosingDefinitions";

/** Nodes an ancestor lookup stops at: their types, and an optional filter on a node of those types. */
export interface ScopeKind {
  types: ReadonlySet<string>;
  keep?: (node: TreeNode) => boolean;
}

/** The nodes of one kind in a tree, from one iterative pre-order pass (no recursion, no `.parent`). */
function collect(tree: Tree, kind: ScopeKind): TreeNode[] {
  const found: TreeNode[] = [];
  const cursor = tree.walk();
  try {
    for (;;) {
      if (kind.types.has(cursor.nodeType)) {
        const node = cursor.currentNode;
        if (!kind.keep || kind.keep(node)) found.push(node);
      }
      if (cursor.gotoFirstChild()) continue;
      while (!cursor.gotoNextSibling()) if (!cursor.gotoParent()) return found;
    }
  } finally {
    cursor.delete();
  }
}

interface ScopeIndex {
  byId: Map<string, TreeNode>;
  spans: EnclosingDefinitions;
}

const indexes = new WeakMap<Tree, Map<ScopeKind, ScopeIndex>>();

/**
 * The nearest proper ancestor of `node` of `kind`, or null. web-tree-sitter's `.parent` is O(depth), so an
 * ancestor climb per capture is quadratic in nesting (cubic with a loop on top): the nodes of a kind are
 * listed once per tree and found by byte range, as EnclosingDefinitions does for definitions.
 */
export function nearestScope(node: TreeNode, kind: ScopeKind): TreeNode | null {
  const perTree = indexes.get(node.tree) ?? new Map<ScopeKind, ScopeIndex>();
  indexes.set(node.tree, perTree);
  let index = perTree.get(kind);
  if (!index) {
    const nodes = collect(node.tree, kind);
    index = { byId: new Map(nodes.map(scope => [String(scope.id), scope])), spans: new EnclosingDefinitions(nodes.map(scope => ({ node: scope, nodeId: String(scope.id) }))) };
    perTree.set(kind, index);
  }
  const id = index.spans.find(node);
  return id === null ? null : index.byId.get(id) ?? null;
}
