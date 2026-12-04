import type { Node } from "web-tree-sitter";

/**
 * How a name node counts (ADR-699): `bare` written alone, `member` the member of an access, `both` when the grammar
 * does not tell them apart (counting it twice only keeps an export alive), `skip` a declaration name or a package name.
 */
export type NameRole = "bare" | "member" | "both" | "skip";

/** One grammar's name nodes, and the role of each from its parent, its field there and its index among the parent's children. */
export interface NameRules {
  names: ReadonlySet<string>;
  role(parent: Node, field: string | null, index: number): NameRole;
}

/**
 * The names a tree writes, split into bare and member uses. Iterative: a long expression chain nests deeper than the
 * call stack allows. Comments and string literals hold no name node, so they never count.
 */
export function collectNames(root: Node, rules: NameRules): { bare: Set<string>; members: Set<string> } {
  const bare = new Set<string>();
  const members = new Set<string>();
  const stack: Node[] = [root];
  const record = (parent: Node, index: number, name: string) => {
    const role = rules.role(parent, parent.fieldNameForChild(index), index);
    if (role === "bare" || role === "both") bare.add(name);
    if (role === "member" || role === "both") members.add(name);
  };
  for (let node = stack.pop(); node; node = stack.pop()) {
    for (let i = node.childCount - 1; i >= 0; i--) {
      const child = node.child(i);
      if (child && rules.names.has(child.type)) record(node, i, child.text);
      else if (child && child.childCount > 0) stack.push(child);
    }
  }
  return { bare, members };
}

/** Whether `index` is the last named child of `parent`: the name a qualified name or a method reference ends with. */
export function isLastNamed(parent: Node, index: number): boolean {
  for (let i = parent.childCount - 1; i > index; i--) {
    if (parent.child(i)?.isNamed) return false;
  }
  return true;
}
