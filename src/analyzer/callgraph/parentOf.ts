import type { Node as TreeNode } from "web-tree-sitter";

const parents = new WeakMap<TreeNode, TreeNode | null>();

/**
 * The parent of a node, read once. web-tree-sitter's `.parent` walks down from the root on every read (O(depth))
 * and a capture's parent is asked for several times (member access, receiver, argument position), so the
 * extraction reads it through here; nothing else needs to change for a deep file to stay bounded.
 */
export function parentOf(node: TreeNode): TreeNode | null {
  let parent = parents.get(node);
  if (parent === undefined) {
    parent = node.parent;
    parents.set(node, parent);
  }
  return parent;
}
