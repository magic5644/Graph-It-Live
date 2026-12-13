import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Node } from "web-tree-sitter";
import type { SupportedLang } from "@/analyzer/callgraph/GraphExtractor";
import { SHALLOW_TREE_DEPTH } from "@/analyzer/callgraph/scopeIndex";
import { createTreeSitterHarness } from "./treeSitterHarness";

type Harness = Awaited<ReturnType<typeof createTreeSitterHarness>>;

const nest = (depth: number, inner: string) => "(".repeat(depth) + inner + ")".repeat(depth);
const sum = (count: number, call: string) => Array.from({ length: count }, () => call).join(" + ");

/** A same-name method in two types, and `count` own-type calls inside parentheses `depth` deep in a method of the first. */
interface Case { lang: SupportedLang; file: string; links: boolean; source: (depth: number, count: number) => string }
const CASES: Record<string, Case> = {
  python: { links: true, lang: "python", file: "a.py", source: (d, n) => `class A:\n    def m(self):\n        pass\n    def run(self):\n        return ${nest(d, sum(n, "self.m()"))}\nclass B:\n    def m(self):\n        pass\n` },
  typescript: { links: true, lang: "typescript", file: "a.ts", source: (d, n) => `class A {\n m() {}\n run() { return ${nest(d, sum(n, "this.m()"))}; }\n}\nclass B {\n m() {}\n}\n` },
  java: { links: true, lang: "java", file: "A.java", source: (d, n) => `class A {\n void m() {}\n int run() { return ${nest(d, sum(n, "this.m()"))}; }\n}\nclass B {\n void m() {}\n}\n` },
  csharp: { links: true, lang: "csharp", file: "A.cs", source: (d, n) => `class A {\n void m() {}\n int run() { return ${nest(d, sum(n, "this.m()"))}; }\n}\nclass B {\n void m() {}\n}\n` },
  go: { links: true, lang: "go", file: "a.go", source: (d, n) => `package p\ntype A struct{}\ntype B struct{}\nfunc (a A) m() {}\nfunc (b B) m() {}\nfunc (a A) run() int {\n return ${nest(d, sum(n, "a.m()"))}\n}\n` },
  // Rust links no `self.m()` (see homonymTargets): its receiver is a typed parameter, which has its own per-call lookups.
  rust: { links: false, lang: "rust", file: "a.rs", source: (d, n) => `struct A; struct B;\nimpl A {\n fn m(&self) {}\n}\nimpl B {\n fn m(&self) {}\n}\nfn run(x: &A) { let y = ${nest(d, sum(n, "x.m()"))}; }\n` },
};

// Nesting near the cap on depth (1000), and enough calls that a per-call ancestor climb is far over the bound below.
const DEPTH = 400;
const CALLS = 100;

describe("scope lookups of a call do not climb the tree", () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-scope-"); });
  afterAll(async () => { await harness.dispose(); });
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(Object.keys(CASES))("%s: own-type calls resolve to the first type's method with few parent reads", async (name) => {
    const { lang, file, links, source } = CASES[name];
    const parentReads = vi.spyOn(Node.prototype, "parent", "get");
    const result = await harness.extractor.extractSource(path.join(harness.root, file), lang, source(DEPTH, CALLS));
    const reads = parentReads.mock.calls.length;
    parentReads.mockRestore();

    const methods = result.nodes.filter(node => node.name === "m").map(node => node.id);
    expect(methods).toHaveLength(2);
    const calls = result.edges.filter(edge => edge.typeRelation === "CALLS" && edge.targetId.includes(":m:"));
    // Every call reaches the method of the type holding `run`, never its homonym.
    expect(new Set(calls.map(edge => edge.targetId)).size).toBe(links ? 1 : 0);
    // A climb per call reads `.parent` about DEPTH times each; a few reads per call is the order wanted.
    expect(reads).toBeLessThan(CALLS * 20);
  });

  /** A variable of two types in two functions, read through a receiver `depth` deep: its type is found by its enclosing function. */
  const VARIABLES: Record<string, Case> = {
    python: { links: true, lang: "python", file: "v.py", source: (d, n) => `class A:\n    def m(self):\n        pass\nclass B:\n    def m(self):\n        pass\ndef f():\n    b = A()\n    return ${nest(d, sum(n, "b.m()"))}\ndef g():\n    b = B()\n` },
    typescript: { links: true, lang: "typescript", file: "v.ts", source: (d, n) => `class A {\n m() {}\n}\nclass B {\n m() {}\n}\nfunction f() {\n const b = new A();\n return ${nest(d, sum(n, "b.m()"))};\n}\nfunction g() {\n const b = new B();\n}\n` },
  };

  it.each(Object.keys(VARIABLES))("%s: a typed variable receiver resolves with few parent reads", async (name) => {
    const { lang, file, source } = VARIABLES[name];
    const parentReads = vi.spyOn(Node.prototype, "parent", "get");
    const result = await harness.extractor.extractSource(path.join(harness.root, file), lang, source(DEPTH, CALLS));
    const reads = parentReads.mock.calls.length;
    parentReads.mockRestore();

    const calls = result.edges.filter(edge => edge.typeRelation === "CALLS" && edge.targetId.includes(":m:"));
    expect(new Set(calls.map(edge => edge.targetId)).size).toBe(1);
    expect(reads).toBeLessThan(CALLS * 20);
  });

  it.each(Object.keys(CASES))("%s: a shallow tree climbs and gives the same edges as the index of a deep one", async (name) => {
    const { lang, file, source } = CASES[name];
    const edgesAt = async (depth: number) => {
      const result = await harness.extractor.extractSource(path.join(harness.root, file), lang, source(depth, 3));
      return result.edges.filter(edge => edge.typeRelation === "CALLS").map(edge => `${edge.sourceId}>${edge.targetId}`).sort((a, b) => a.localeCompare(b));
    };
    const parentReads = vi.spyOn(Node.prototype, "parent", "get");
    const shallow = await edgesAt(2);
    expect(parentReads).toHaveBeenCalled();
    parentReads.mockRestore();
    expect(await edgesAt(SHALLOW_TREE_DEPTH + 10)).toEqual(shallow);
  });

  it("a name declared with two types in many functions costs one scope walk per scope, not one per receiver", async () => {
    // `n` sibling functions bind `b` to A or B; `n` receivers `b.m()` sit in a function that binds no `b`.
    const source = (n: number) => [
      "class A { m() {} }",
      "class B { m() {} }",
      ...Array.from({ length: n }, (_, i) => `function f${i}() { const b = new ${i % 2 ? "A" : "B"}(); }`),
      `function run() {\n${"  b.m();\n".repeat(n)}}`,
    ].join("\n");
    const time = async (n: number) => {
      const start = performance.now();
      const result = await harness.extractor.extractSource(path.join(harness.root, `w${n}.ts`), "typescript", source(n));
      // Two types for `b` in the file: the receiver stays unresolved, so no call reaches A.m or B.m.
      expect(result.edges.filter(edge => edge.typeRelation === "CALLS" && edge.targetId.includes(":m:"))).toEqual([]);
      return performance.now() - start;
    };
    await time(300); // warm the parser
    const small = await time(600);
    const large = await time(12_000);
    // Linear work grows about 20 times; a filter of every binding per receiver grows about 400 times.
    expect(large / small).toBeLessThan(60);
  }, 120_000);

  it("python: a name bound in many functions costs one scope walk per scope, not one filter of its bindings per call", async () => {
    // `n` sibling functions bind `b`; `n` calls `b.m()` sit in a function that binds no `b`.
    const source = (n: number) => [
      "class A:\n    def m(self):\n        pass",
      ...Array.from({ length: n }, (_, i) => `def f${i}():\n    b = A()`),
      `def run():\n${"    b.m()\n".repeat(n)}`,
    ].join("\n");
    const time = async (n: number) => {
      const start = performance.now();
      const result = await harness.extractor.extractSource(path.join(harness.root, `w${n}.py`), "python", source(n));
      // `b` is not bound in `run` nor in the module, so its type is unproven; the file's only `m` still answers the call.
      expect(result.edges.filter(edge => edge.typeRelation === "CALLS" && edge.targetId.includes(":m:"))).toHaveLength(1);
      return performance.now() - start;
    };
    await time(300); // warm the parser
    const small = await time(600);
    const large = await time(12_000);
    // Linear work grows about 20 times; a filter of every binding per call grows about 400 times.
    expect(large / small).toBeLessThan(60);
  }, 120_000);

  it("python: many distinct names called deep in nested scopes cost one lookup per call, not one step per scope", async () => {
    // 5,000 distinct names, bound nowhere, called in the innermost of `depth` nested lambdas.
    const source = (depth: number) => `${"lambda: ".repeat(depth)}(${Array.from({ length: 5000 }, (_, i) => `g${i}()`).join(", ")})\n`;
    const time = async (depth: number) => {
      const start = performance.now();
      await harness.extractor.extractSource(path.join(harness.root, `d${depth}.py`), "python", source(depth));
      return performance.now() - start;
    };
    await time(50); // warm the parser
    const shallow = await time(50);
    const deep = await time(900);
    // 18 times the nesting: parsing a deeper tree costs about 6 times more; a step per enclosing scope and name
    // on top of it about 20 times.
    expect(deep / shallow).toBeLessThan(12);
  }, 120_000);

  it("rust: the declarations of a function are read once, not once per call", async () => {
    const source = `struct B;\nimpl B {\n fn m(&self) {}\n}\nfn run(x: B) {\n${"x.m();\n".repeat(500)}}\n`;
    const descendants = vi.spyOn(Node.prototype, "descendantsOfType");
    await harness.extractor.extractSource(path.join(harness.root, "b.rs"), "rust", source);
    const reads = descendants.mock.calls.length;
    descendants.mockRestore();
    expect(reads).toBeLessThan(50);
  });
});
