/** Shared setup of the #925 C# attribute check tests: an indexed workspace and a `check` bound to it. */
import { normalizePath } from "@/shared/path";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { checkDecoratorsInDb, type CheckDecoratorsResult, type CheckOptions } from "@/analyzer/callgraph/decoratorCheck";
import type { DecoratorQuery, QueryStyle } from "@/analyzer/callgraph/decoratorQuery";
import { indexed, type Harness } from "./csharpAttributeHarness";

export const CLI: QueryStyle = { option: (name) => `--${name}`, next: (args) => `graph-it decorators ${args}`, reindex: "--reindex" };

export type CheckQuery = Partial<DecoratorQuery> & { require: string };

export async function workspace(harness: Harness, files: Record<string, string>, open: CallGraphIndexer[]) {
  const indexer = await indexed(harness, files);
  open.push(indexer);
  const root = normalizePath(harness.root);
  const check = (query: CheckQuery, options?: CheckOptions): CheckDecoratorsResult =>
    checkDecoratorsInDb(indexer.getDb(), root, { scope: "**", target: "method", ...query }, CLI, options);
  const where = (list: { file: string; name: string; line: number }[]) => list.map((d) => `${d.file}:${d.name}:${d.line}`);
  return { indexer, root, check, where };
}
