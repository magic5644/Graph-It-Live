import { Node, Project, SyntaxKind } from "ts-morph";
import { describe, expect, it, vi } from "vitest";
import { descendantsOfKind } from "@/analyzer/utils/descendants";

const parse = (text: string) =>
  new Project({ useInMemoryFileSystem: true }).createSourceFile("/a.ts", text);

const SAMPLE = `import type { T } from "./t";
/** Uses {@link helper} and @param value the input. */
export function run(value: T, { a, b: [c] }: { a: number; b: number[] }) {
  const f = () => helper(value, import("./lazy"));
  return [f(), new Outer().m(a + c), (x?.y as unknown)];
}
class Outer { m(n: number) { return this.k(n) ?? helper(n); } k(n: number) { return n; } }
type L = typeof import("./types");
import fs = require("fs");
function helper(...args: unknown[]) { return args.length; }
`;

describe("descendantsOfKind", () => {
  it.each([
    SyntaxKind.CallExpression,
    SyntaxKind.Identifier,
    SyntaxKind.BindingElement,
    SyntaxKind.ImportType,
    SyntaxKind.ExternalModuleReference,
    SyntaxKind.ArrowFunction,
  ])("returns the same nodes in the same order as getDescendantsOfKind (kind %s)", (kind) => {
    const sourceFile = parse(SAMPLE);
    for (const root of [sourceFile, ...sourceFile.getStatements()]) {
      expect(descendantsOfKind(root, kind)).toEqual(root.getDescendantsOfKind(kind));
    }
  });

  it("includes identifiers inside JSDoc, as getDescendantsOfKind does", () => {
    const sourceFile = parse(SAMPLE);
    const names = descendantsOfKind(sourceFile, SyntaxKind.Identifier).map((id) => id.getText());
    expect(names).toContain("helper");
    expect(names.filter((name) => name === "helper")).toHaveLength(
      sourceFile.getDescendantsOfKind(SyntaxKind.Identifier).filter((id) => id.getText() === "helper").length,
    );
  });

  it("searches a SyntaxList root through its full children", () => {
    const list = parse(SAMPLE).getChildSyntaxListOrThrow();
    expect(descendantsOfKind(list, SyntaxKind.CallExpression)).toEqual(list.getDescendantsOfKind(SyntaxKind.CallExpression));
  });

  it("returns nothing for a leaf or a kind that is absent", () => {
    const sourceFile = parse("const x = 1;\n");
    const literal = sourceFile.getFirstDescendantByKindOrThrow(SyntaxKind.NumericLiteral);
    expect(descendantsOfKind(literal, SyntaxKind.Identifier)).toEqual([]);
    expect(descendantsOfKind(sourceFile, SyntaxKind.CallExpression)).toEqual([]);
    expect(descendantsOfKind(parse(""), SyntaxKind.Identifier)).toEqual([]);
  });

  // Regression #943: getDescendantsOfKind resumes one generator per level for each node, O(N²) on
  // an expression N deep. Counted through the children lists read, never timed.
  it("reads each node's children once on an expression N deep", () => {
    const work = (n: number, kind: SyntaxKind) => {
      const sourceFile = parse(`const v = ${Array(n).fill("f()").join(" + ")};\n`);
      const parseTree = vi.spyOn(Node.prototype, "forEachChildAsArray");
      const tokens = vi.spyOn(Node.prototype, "getChildren");
      try {
        expect(descendantsOfKind(sourceFile, kind)).toHaveLength(kind === SyntaxKind.CallExpression ? n : n + 1);
        return parseTree.mock.calls.length + tokens.mock.calls.length;
      } finally {
        parseTree.mockRestore();
        tokens.mockRestore();
      }
    };
    for (const kind of [SyntaxKind.CallExpression, SyntaxKind.Identifier]) {
      const base = work(1, kind);
      expect((work(2000, kind) - base) / (work(1000, kind) - base)).toBeLessThanOrEqual(2.2);
    }
  });

  it("walks an expression deeper than the call stack without overflowing", () => {
    const sourceFile = parse(`const v = ${Array(20_000).fill("f()").join(" + ")};\n`);
    expect(descendantsOfKind(sourceFile, SyntaxKind.CallExpression)).toHaveLength(20_000);
  });
});
