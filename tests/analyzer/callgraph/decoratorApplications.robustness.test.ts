import fs from "node:fs";
import path from "node:path";
import type { Node as TreeNode } from "web-tree-sitter";
import { describe, expect, it } from "vitest";
import {
  FILE_TOO_LARGE,
  NOT_EXTRACTED,
  TOO_MANY_DECORATORS,
  extractDecoratorApplications,
} from "@/analyzer/callgraph/decoratorApplications";
import { decoratorsOf, parseWith } from "./decoratorHarness";

async function firstRow(source: string) {
  const { decorators } = await decoratorsOf(source);
  return decorators.applications[0];
}

describe("extractDecoratorApplications: bounds (A3.6, F-01, F-05)", () => {
  it("keeps the first 500 decorators of a file and says so", async () => {
    const source = Array.from({ length: 600 }, (_, index) => `@D${index} class C${index} {}`).join("\n");
    const { decorators } = await decoratorsOf(source);

    expect(decorators.applications).toHaveLength(500);
    expect(decorators.applications.at(-1)?.spelled).toBe("D499");
    expect(decorators.parseError).toBe(TOO_MANY_DECORATORS);
  });

  it("skips decorators of a source over 2 MB", async () => {
    const source = `@D() class A {}\n// ${"x".repeat(2 * 1024 * 1024)}`;
    const { decorators } = await decoratorsOf(source);

    expect(decorators).toEqual({ applications: [], members: [], parseError: FILE_TOO_LARGE });
  });

  it("reads 20 arguments and counts the others", async () => {
    const row = await firstRow(`@D(${Array.from({ length: 21 }, (_, index) => index).join(", ")}) class A {}`);

    expect(row.arguments).toHaveLength(20);
    expect(row).toMatchObject({ argumentsTruncated: true, argumentCount: 21, capped: true });
  });

  it("cuts argument text at 500 characters", async () => {
    const value = "a".repeat(600);
    const row = await firstRow(`@D(f("${value}")) class A {}`);

    expect(row.arguments[0].text).toHaveLength(500);
    expect(row.arguments[0]).toMatchObject({ textTruncated: true, status: "unresolved" });
  });

  it.each([
    ["more than 256 value nodes", `[${Array.from({ length: 300 }, (_, index) => index).join(",")}]`],
    ["a value deeper than 8", `${"[".repeat(9)}1${"]".repeat(9)}`],
    ["more than 2,000 characters of leaf text", `["${"a".repeat(800)}", "${"b".repeat(800)}", "${"c".repeat(800)}"]`],
    ["a member chain deeper than the helper guard", Array.from({ length: 40 }, (_, index) => `m${index}`).join(".")],
    ["parentheses deeper than the helper guard", `${"(".repeat(40)}1${")".repeat(40)}`],
  ])("drops the value and keeps the text for %s", async (_label, argument) => {
    const row = await firstRow(`@D(${argument}) class A {}`);

    expect(row.arguments[0]).toMatchObject({ status: "partial", valueTruncated: true });
    expect(row.arguments[0].text.length).toBeGreaterThan(0);
    expect(row.capped).toBe(true);
  });

  it("does not throw on 20,000 levels of nesting", async () => {
    const row = await firstRow(`@D(${"[".repeat(20_000)}${"]".repeat(20_000)}) class A {}`);

    expect(row.capped).toBe(true);
    expect(row.arguments[0]).toMatchObject({ valueTruncated: true, textTruncated: true });
  });

  it("caps stored names at 256 characters ending with …", async () => {
    const name = `C${"x".repeat(300)}`;
    const row = await firstRow(`@${name} class ${name} {}`);

    expect(row.declaration).toHaveLength(256);
    expect(row.declaration?.endsWith("…")).toBe(true);
    expect(row.spelled).toHaveLength(256);
  });

  it("keeps __proto__ and constructor keys as own data", async () => {
    const row = await firstRow('@D({ __proto__: 1, constructor: "c", ["__proto__"]: 2 }) class A {}');
    const value = (row.arguments[0] as { value: Record<string, unknown> }).value;

    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value)).toEqual(["__proto__", "constructor", '["__proto__"]']);
    expect(value.constructor).toEqual({ status: "resolved", value: "c" });
  });

  it("reports the first syntax error in source order, keeping the rows outside it (A1.7)", async () => {
    const { decorators } = await decoratorsOf("@D() class A {}\nconst = ;\nclass B {\n  m( {}\n}");

    expect(decorators.parseError).toBe("syntax error at line 2");
    expect(decorators.applications.map((row) => row.declaration)).toEqual(["A"]);
  });

  it("reports a missing token with its line", async () => {
    const { decorators } = await decoratorsOf("@D() class A {\n  m() { return 1 }\n");

    expect(decorators.parseError).toMatch(/^syntax error at line \d+$/);
  });

  it("stays bounded on a file with 100,000 syntax errors", async () => {
    const source = `@D() class A {}\n${") ".repeat(100_000)}`;
    const { decorators } = await decoratorsOf(source);

    expect(decorators.parseError).toMatch(/^syntax error( at line 2)?$/);
    expect(decorators.applications).toHaveLength(1);
  }, 60_000);

  it("records a failed extraction instead of throwing", () => {
    const broken = new Proxy({ id: 1, startIndex: 0 } as unknown as TreeNode, {
      get(target, property) {
        if (property === "id" || property === "startIndex") return Reflect.get(target, property);
        throw new Error("node released");
      },
    });

    expect(extractDecoratorApplications(broken, "@D class A {}", [broken], []).decorators).toEqual({ applications: [], members: [], parseError: NOT_EXTRACTED });
  });

  it("deduplicates and sorts the captured nodes", async () => {
    const result = await parseWith("@A class X {}\n@B class Y {}", "typescript", (tree, decorators) =>
      extractDecoratorApplications(tree.rootNode, "@A class X {}\n@B class Y {}", [...decorators].reverse().concat(decorators), []));

    expect(result.decorators.applications.map((row) => row.spelled)).toEqual(["A", "B"]);
  });

  it("never evaluates or loads code", () => {
    const source = fs.readFileSync(path.resolve("src/analyzer/callgraph/decoratorApplications.ts"), "utf8");

    expect(source).not.toMatch(/\beval\s*\(|new Function\s*\(|\brequire\s*\(|\bimport\s*\(/);
  });
});
