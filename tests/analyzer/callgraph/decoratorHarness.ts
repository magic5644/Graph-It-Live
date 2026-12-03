/** Parses a TS/JS source with the shipped grammars and query, as `GraphExtractor` does, for decorator tests. */
import fs from "node:fs";
import path from "node:path";
import { Query, type Node as TreeNode, type Tree } from "web-tree-sitter";
import { WasmParserFactory } from "@/analyzer/languages/WasmParserFactory";
import { extractDecoratorApplications, type DecoratorExtraction } from "@/analyzer/callgraph/decoratorApplications";

export type DecoratorGrammar = "typescript" | "tsx";

const queries = new Map<DecoratorGrammar, Query>();

function querySource(grammar: DecoratorGrammar): string {
  const files = grammar === "tsx" ? ["typescript.scm", "tsx.scm"] : ["typescript.scm"];
  return files.map((file) => fs.readFileSync(path.resolve("resources/queries", file), "utf8")).join("\n");
}

export async function parseWith<T>(source: string, grammar: DecoratorGrammar, read: (tree: Tree, decorators: TreeNode[], classBodies: TreeNode[]) => T | Promise<T>): Promise<T> {
  const factory = WasmParserFactory.getInstance();
  await factory.init(path.resolve("node_modules/web-tree-sitter/web-tree-sitter.wasm"));
  const parser = await factory.getParser(grammar, path.resolve(`node_modules/tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`));
  const language = parser.language;
  if (!language) throw new Error(`no language for ${grammar}`);
  let query = queries.get(grammar);
  if (!query) {
    query = new Query(language, querySource(grammar));
    queries.set(grammar, query);
  }
  const tree = parser.parse(source);
  if (!tree) throw new Error("no tree");
  try {
    const captures = query.captures(tree.rootNode);
    const decorators = captures.filter((capture) => capture.name === "decorator").map((capture) => capture.node);
    const classBodies = captures.filter((capture) => capture.name === "class_body").map((capture) => capture.node);
    // Awaited here: the tree is freed only once an async reader is done with it.
    return await read(tree, decorators, classBodies);
  } finally {
    tree.delete();
  }
}

export function decoratorsOf(source: string, grammar: DecoratorGrammar = "typescript"): Promise<DecoratorExtraction> {
  return parseWith(source, grammar, (tree, decorators, classBodies) => extractDecoratorApplications(tree.rootNode, source, decorators, classBodies));
}
