import type { Node as TreeNode } from "web-tree-sitter";

/** One declaration node of a file and the call graph node it defines. */
export interface DeclarationSpan {
  /** The declaration node (the parent of the captured name). */
  node: TreeNode;
  /** Resolved after all declarations are known: equal `row:col:type` keys share the last id written. */
  nodeId: string;
}

interface Span {
  start: number;
  end: number;
  treeId: number;
  nodeId: string;
  /** Index of the innermost span containing this one, or -1. */
  parent: number;
}

/** Whether `ancestor` is a proper ancestor of `node`. Used only to order spans of identical range. */
function isAncestor(ancestor: TreeNode, node: TreeNode): boolean {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.id === ancestor.id) return true;
  }
  return false;
}

/** Outer before inner for two nodes of one range; 0 when neither contains the other. */
function compareNesting(a: TreeNode, b: TreeNode): number {
  if (isAncestor(a, b)) return -1;
  return isAncestor(b, a) ? 1 : 0;
}

/**
 * The innermost definition around a reference, found from byte ranges instead of climbing `.parent`
 * (each `.parent` read costs O(depth) in web-tree-sitter, so a climb per capture is cubic in nesting).
 * Declarations nest like the tree does, so a sorted list and a containment forest answer in O(log n + forest depth).
 */
export class EnclosingDefinitions {
  private readonly spans: Span[];

  constructor(declarations: readonly DeclarationSpan[]) {
    const items = declarations.map(({ node, nodeId }) => ({ node, span: { start: node.startIndex, end: node.endIndex, treeId: node.id, nodeId, parent: -1 } }));
    // Outer first; two spans of one range (a wrapper and what it wraps) are ordered by the tree.
    items.sort((a, b) => a.span.start - b.span.start || b.span.end - a.span.end || compareNesting(a.node, b.node));
    this.spans = items.map(item => item.span);
    const open: number[] = [];
    this.spans.forEach((span, index) => {
      while (open.length > 0 && this.spans[open.at(-1)!].end <= span.start) open.pop();
      span.parent = open.at(-1) ?? -1;
      open.push(index);
    });
  }

  /** Id of the nearest definition that strictly encloses `ref`, or null. */
  find(ref: TreeNode): string | null {
    const [start, end] = [ref.startIndex, ref.endIndex];
    let low = 0;
    let high = this.spans.length - 1;
    let last = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.spans[mid].start <= start) { last = mid; low = mid + 1; } else high = mid - 1;
    }
    for (let index = last; index !== -1; index = this.spans[index].parent) {
      const span = this.spans[index];
      if (span.end >= end && span.treeId !== ref.id) return span.nodeId;
    }
    return null;
  }
}
