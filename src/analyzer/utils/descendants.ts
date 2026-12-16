import { type KindToNodeMappings, type Node, SyntaxKind } from "ts-morph";

/**
 * `node.getDescendantsOfKind(kind)` without its nested generators: ts-morph yields every
 * descendant through one `yield*` per level, so each costs O(depth) and an expression
 * N deep costs O(N²) (#943). Same nodes, same pre-order, one explicit stack: node kinds
 * come from the parse tree (`forEachChild`), token kinds such as `Identifier` and any
 * `SyntaxList` from `getChildren()` (JSDoc included), as ts-morph chooses.
 */
export function descendantsOfKind<K extends SyntaxKind>(node: Node, kind: K): Array<KindToNodeMappings[K]> {
  const parseTreeKind = kind >= SyntaxKind.FirstNode && kind < SyntaxKind.FirstJSDocNode;
  const childrenOf = (parent: Node): Node[] =>
    parseTreeKind && parent.getKind() !== SyntaxKind.SyntaxList ? parent.forEachChildAsArray() : parent.getChildren();
  const found: Node[] = [];
  const stack = childrenOf(node).reverse();
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.getKind() === kind) found.push(next);
    const children = childrenOf(next);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found as Array<KindToNodeMappings[K]>;
}
