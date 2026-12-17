import { Project, SyntaxKind } from "ts-morph";
import { describe, expect, it } from "vitest";
import { descendantsOfKind } from "@/analyzer/utils/descendants";

const parse = (text: string) =>
  new Project({ useInMemoryFileSystem: true }).createSourceFile("/a.ts", text);

const SAMPLE = `import type { T } from "./t";
/** Uses {@link helper} and @param value the input. */
export function run(value: T, { a, b: [c] }: { a: number; b: number[] }) {
  const f = () => helper(value, import("./lazy"));
  return [f(), new Outer().m(a + c), (x?.y as unknown)];
}
class Outer {
  // line comment in a class body
  m(n: number) { /* block */ return this.k(n) ?? helper({ /* in an object */ n, // trailing
  }); }
  k(n: unknown) { switch (n) { /* in a switch */ default: return n; } }
}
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

  it.each([SyntaxKind.Identifier, SyntaxKind.CallExpression])(
    "leaves ts-morph's own searches unchanged when it runs first (kind %s)",
    (kind) => {
      const fresh = parse(SAMPLE);
      const expected = fresh.getDescendantsOfKind(kind).map((found) => found.getStart());
      const sourceFile = parse(SAMPLE);
      expect(descendantsOfKind(sourceFile, kind).map((found) => found.getStart())).toEqual(expected);
      expect(sourceFile.getDescendantsOfKind(kind).map((found) => found.getStart())).toEqual(expected);
      expect(sourceFile.getDescendants()).toHaveLength(fresh.getDescendants().length);
    },
  );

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

  // Regression #943: getDescendantsOfKind resumes one generator per level for each node, O(N²)
  // on an expression N deep, and overflowed the stack near 16 000 levels. Both walks here.
  it.each([SyntaxKind.CallExpression, SyntaxKind.Identifier])(
    "walks an expression deeper than the call stack without overflowing (kind %s)",
    (kind) => {
      const sourceFile = parse(`const v = ${Array(20_000).fill("f()").join(" + ")};\n`);
      expect(descendantsOfKind(sourceFile, kind)).toHaveLength(kind === SyntaxKind.CallExpression ? 20_000 : 20_001);
    },
  );

  // sec127 C6b: one `getChildren()` per node made a one-line file of N statements O(N²), JSDoc tags included.
  it("finds the identifiers of JSDoc tags and links, in ts-morph's order, without getChildren below the root", () => {
    const sourceFile = parse(`/** See {@link Alpha} and {@link Beta.gamma}.\n * @param value {@link Delta} */\nexport function run(value: number) { return value; }\n`);
    const expected = sourceFile.getDescendantsOfKind(SyntaxKind.Identifier).map((n) => `${n.getPos()}:${n.getText()}`);
    expect(expected).toContain(`${expected.find((e) => e.endsWith(":Alpha"))}`);
    expect(descendantsOfKind(sourceFile, SyntaxKind.Identifier).map((n) => `${n.getPos()}:${n.getText()}`)).toEqual(expected);
  });

  it("walks a SyntaxList root through its own children", () => {
    const sourceFile = parse("a(); b(); c;\n");
    const list = sourceFile.getChildSyntaxListOrThrow();
    expect(descendantsOfKind(list, SyntaxKind.Identifier).map((n) => n.getText())).toEqual(["a", "b", "c"]);
  });

  it("walks a one-line file of many statements and many JSDoc links", () => {
    const sourceFile = parse(`/** ${Array.from({ length: 3000 }, (_, i) => `{@link L${i}}`).join(" ")} */ const m = 1;${"m.x();".repeat(3000)}`);
    expect(descendantsOfKind(sourceFile, SyntaxKind.Identifier)).toHaveLength(3000 + 1 + 3000 * 2);
  });
});
