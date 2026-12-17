import type { Node, Tree } from "web-tree-sitter";
import {
  assertNesting, chainRootsIn, encodeChain, flattenChain, inactiveTest, isChainType, namespaceNames, typeDeclarations, usingParts,
  type CSharpGlobalUsing, type CSharpIndex,
} from "./csharpSyntax";
import {
  DeclarationIndex, type DeclarationExtractor, type DeclarationIndexDeps, type DeclarationSite, type FileDeclarations,
} from "./declarationIndex";

export { ambiguityLabel, bindSymbolUses, bindUses, isMoreLabel } from "./csharpBinder";
export type { CSharpGlobalUsing, CSharpIndex };

type Facts = Omit<FileDeclarations<CSharpGlobalUsing>, "hash">;

/** Every identifier written outside inactive code, plus `FooAttribute` for each `[Foo]`: what a change to a declaration can reach. */
function writtenNames(root: Node, isInactive: (index: number) => boolean, intern: (text: string) => string): string[] {
  const names = new Set<string>();
  for (const identifier of root.descendantsOfType("identifier")) {
    if (!isInactive(identifier.startIndex)) names.add(intern(identifier.text));
  }
  for (const attribute of root.descendantsOfType("attribute")) {
    const name = attribute.childForFieldName("name");
    const written = name ? flattenChain(name)?.segs.at(-1)?.name : undefined;
    if (written && !written.endsWith("Attribute") && !isInactive(attribute.startIndex)) names.add(intern(`${written}Attribute`));
  }
  return [...names];
}

function usingKind(node: Node, aliasName: string | undefined): CSharpGlobalUsing["kind"] {
  if (aliasName) return "alias";
  return node.children.some((child) => child.type === "static") ? "static" : "namespace";
}

function encodedChain(root: Node, intern: (text: string) => string): string[] {
  const chain = flattenChain(root);
  return chain ? [intern(encodeChain(chain))] : [];
}

/** `global using A.B;`, `global using static A.U;`, `global using X = A.B.T;` of one tree. */
function globalUsings(root: Node, isInactive: (index: number) => boolean, intern: (text: string) => string): CSharpGlobalUsing[] {
  const facts: CSharpGlobalUsing[] = [];
  for (const node of root.descendantsOfType("using_directive")) {
    if (node.child(0)?.text !== "global" || isInactive(node.startIndex)) continue;
    const { alias, target } = usingParts(node);
    const aliasName = alias?.text;
    if (!target) continue;
    const chains = chainRootsIn(target).flatMap((root) => encodedChain(root, intern));
    const kind = usingKind(node, aliasName);
    const main = isChainType(target.type) ? flattenChain(target) : null;
    facts.push({
      kind,
      target: main ? intern(main.segs.map((seg) => seg.name).join(".")) : "",
      chains,
      key: intern(`${kind}|${aliasName ?? ""}|${chains.join(",")}`),
      ...(aliasName ? { alias: intern(aliasName) } : {}),
      identifiers: [...new Set(identifiersOf(target))].map(intern),
    });
  }
  return facts;
}

function identifiersOf(node: Node): string[] {
  return (node.type === "identifier" ? [node] : node.descendantsOfType("identifier")).map((identifier) => identifier.text);
}

function extractFacts(root: Node, intern: (text: string) => string): Facts {
  assertNesting(root);
  const isInactive = inactiveTest(root);
  const declares = new Map<string, Facts["declares"][number]>();
  for (const decl of typeDeclarations(root, isInactive)) {
    // A type declared twice in one file (`#if` / `#else`, or two parts of one file) is one site of that file.
    if (decl.fileLocal || declares.has(`${decl.scope}\u0000${decl.key}`)) continue;
    declares.set(`${decl.scope}\u0000${decl.key}`, {
      scope: intern(decl.scope), key: intern(decl.key), partial: decl.partial, attribute: decl.attribute, display: intern(decl.display),
    });
  }
  return {
    declares: [...declares.values()],
    scopes: namespaceNames(root, isInactive).map(intern),
    names: writtenNames(root, isInactive, intern),
    workspaceWide: globalUsings(root, isInactive, intern),
  };
}

/**
 * Reads declarations, namespaces, written names and global usings off a parse. The tree is freed right after, unless
 * `keep` takes it (the caller then owns it and must delete it): binding the file reuses it instead of parsing again.
 */
export function createCSharpExtractor(
  parse: (content: string) => Tree | null,
  keep?: (content: string, tree: Tree) => boolean,
): DeclarationExtractor<CSharpGlobalUsing> {
  return {
    extract(content, intern) {
      const tree = parse(content);
      if (!tree) throw new Error("The C# grammar returned no tree");
      let kept = false;
      try {
        const facts = extractFacts(tree.rootNode, intern);
        kept = keep?.(content, tree) ?? false;
        return facts;
      } finally {
        if (!kept) tree.delete();
      }
    },
  };
}

export function createCSharpIndex(
  deps: Omit<DeclarationIndexDeps<CSharpGlobalUsing>, "extractor"> & {
    parse: (content: string) => Tree | null;
    keep?: (content: string, tree: Tree) => boolean;
  },
): CSharpIndex {
  return new DeclarationIndex<CSharpGlobalUsing>({ ...deps, extractor: createCSharpExtractor(deps.parse, deps.keep) });
}

export interface FullName {
  scope: string;
  key: string;
}

/** `Map<TKey,TValue>` -> `` Map`2 ``; a name with no `<` stays as written. */
function arityKey(segment: string): string {
  const open = segment.indexOf("<");
  if (open < 0) return segment;
  // Commas of nested arguments (`Map<K, List<V>>`) are not parameters of this type.
  let depth = 0;
  let arity = 1;
  for (const char of segment.slice(open)) {
    if (char === "<") depth++;
    else if (char === ">") depth--;
    else if (char === "," && depth === 1) arity++;
  }
  return `${segment.slice(0, open)}\`${arity}`;
}

/**
 * `MyApp.Outer<T>.Inner<U>` -> scope `` MyApp.Outer`1 ``, key `` Inner`1 ``. Null for an ambiguous specifier (`A.U | B.U`)
 * or an empty segment.
 */
export function parseFullName(specifier: string): FullName | null {
  if (!specifier || specifier.includes(" | ")) return null;
  const segments: string[] = [];
  let depth = 0;
  let start = 0;
  for (const [i, char] of specifier.split("").entries()) {
    if (char === "<") depth++;
    else if (char === ">") depth--;
    else if (char === "." && depth === 0) {
      segments.push(specifier.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(specifier.slice(start));
  if (segments.includes("")) return null;
  const keys = segments.map(arityKey);
  return { scope: keys.slice(0, -1).join("."), key: keys.at(-1) as string };
}

/** The declaring sites of a full name: every part of a `partial` type, none when two files declare it. */
export function sitesOfSpecifier(index: CSharpIndex, specifier: string, visible: ((file: string) => boolean) | null = null): DeclarationSite[] {
  const name = parseFullName(specifier);
  if (!name) return [];
  const all = index.lookup(name.scope, name.key);
  // The sites of the reader's projects, else all of them (#898).
  const seen = visible === null ? all : all.filter((site) => visible(site.file));
  const sites = seen.length > 0 ? seen : all;
  return sites.length <= 1 || sites.every((site) => site.partial) ? [...sites] : [];
}
