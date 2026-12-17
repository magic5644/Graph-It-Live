import { type KindToNodeMappings, type Node, SyntaxKind, type ts } from "ts-morph";

/** ts-morph's own wrapper factory, the one `getDescendantsOfKind` calls; not in its public typings. */
interface CompilerNodeWrapper {
  _getNodeFromCompilerNode(compilerNode: ts.Node): Node;
}

/**
 * `node.getDescendantsOfKind(kind)` without its nested generators: ts-morph yields every
 * descendant through one `yield*` per level, so each costs O(depth) and an expression
 * N deep costs O(N²) (#943). Same nodes, same pre-order, one explicit stack: node kinds
 * come from the parse tree (`forEachChild`); token and JSDoc kinds go through `tokenDescendants`.
 */
export function descendantsOfKind<K extends SyntaxKind>(node: Node, kind: K): Array<KindToNodeMappings[K]> {
  if (kind < SyntaxKind.FirstNode || kind >= SyntaxKind.FirstJSDocNode || node.getKind() === SyntaxKind.SyntaxList) {
    return tokenDescendants(node, kind) as Array<KindToNodeMappings[K]>;
  }
  // The parse tree: `forEachChild` on compiler nodes keeps no state, as in ts-morph.
  const childrenOf = (parent: ts.Node): ts.Node[] => {
    const children: ts.Node[] = [];
    parent.forEachChild((child) => {
      children.push(child); // a block body: a truthy return would stop forEachChild
    });
    return children;
  };
  const factory = node as unknown as CompilerNodeWrapper;
  // Wrap only the matches, never every visited node (about 140 B each). ts-morph wraps an
  // unwrapped parent recursively first, which overflows the stack on a deep match, so the
  // path down to it is wrapped top-down, each node once.
  const wrapped = new Set<ts.Node>([node.compilerNode]);
  const wrap = (match: ts.Node): Node => {
    const path: ts.Node[] = [];
    for (let at: ts.Node | undefined = match; at && !wrapped.has(at); at = at.parent) path.push(at);
    for (let i = path.length - 1; i > 0; i--) {
      wrapped.add(path[i]);
      factory._getNodeFromCompilerNode(path[i]);
    }
    wrapped.add(match);
    return factory._getNodeFromCompilerNode(match);
  };
  const found: Node[] = [];
  const stack = childrenOf(node.compilerNode).reverse();
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.kind === kind) found.push(wrap(next));
    const children = childrenOf(next);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found as Array<KindToNodeMappings[K]>;
}

/**
 * Token kinds (`Identifier`) and JSDoc kinds walk the parse tree with `forEachChildAsArray()` and the
 * `compilerNode.jsDoc` entries of each node, pushed first as `getChildren()` orders them. `getChildren()`
 * itself is O(children) per call and a one-line file of N statements made it O(N^2) (also inside a JSDoc
 * with N tags), so it is called only for a `SyntaxList` root. shortcut: wraps every visited node (about
 * 140 B each, linear, file size capped); walk the compiler nodes and wrap matches only if a large file runs out of heap.
 */
function tokenDescendants(node: Node, kind: SyntaxKind): Node[] {
  const factory = node as unknown as CompilerNodeWrapper;
  const childrenOf = (parent: Node): Node[] => {
    const docs = (parent.compilerNode as { jsDoc?: ts.Node[] }).jsDoc;
    const children = parent.forEachChildAsArray();
    return docs ? [...docs.map((doc) => factory._getNodeFromCompilerNode(doc)), ...children] : children;
  };
  const found: Node[] = [];
  const stack = (node.getKind() === SyntaxKind.SyntaxList ? node.getChildren() : childrenOf(node)).reverse();
  for (let next = stack.pop(); next; next = stack.pop()) {
    if (next.getKind() === kind) found.push(next);
    const children = childrenOf(next);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return found;
}
