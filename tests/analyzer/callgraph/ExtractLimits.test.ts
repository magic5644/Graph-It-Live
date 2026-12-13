/**
 * Bounded work per file for the call graph extractor: source size before parsing, nesting depth, capture count,
 * and linear time in nesting for every grammar.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { extractionFailure, recordsIndexFailures } from "@/analyzer/callgraph/CallGraphIndexer";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { LanguageUnavailableError, MAX_AST_DEPTH, MAX_EXTRACT_CAPTURES, MAX_EXTRACT_SOURCE_BYTES, treeDepth } from "@/analyzer/callgraph/extractLimits";
import { Parser } from "web-tree-sitter";
import { WasmParserFactory } from "@/analyzer/languages/WasmParserFactory";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { createTreeSitterHarness } from "./treeSitterHarness";

type Harness = Awaited<ReturnType<typeof createTreeSitterHarness>>;
type Lang = "typescript" | "python" | "rust" | "go" | "java" | "csharp";

/** A source of `calls` statement calls inside `n` nested blocks (one block level per `n`), per language. */
const NESTED: Record<Lang, { file: string; build: (n: number, calls: string) => string }> = {
  typescript: { file: "n.ts", build: (n, calls) => `function f(){${"{".repeat(n)}${calls}${"}".repeat(n)}}` },
  java: { file: "N.java", build: (n, calls) => `class A { void m(){${"{".repeat(n)}${calls}${"}".repeat(n)}} }` },
  csharp: { file: "N.cs", build: (n, calls) => `class A { void M(){${"{".repeat(n)}${calls}${"}".repeat(n)}} }` },
  go: { file: "n.go", build: (n, calls) => `package p\nfunc f(){${"{".repeat(n)}${calls}${"}".repeat(n)}}\n` },
  rust: { file: "n.rs", build: (n, calls) => `fn f(){${"{".repeat(n)}${calls}${"}".repeat(n)}}\n` },
  // Python's scanner cannot indent a thousand levels, so its nesting is parentheses around a list of calls.
  python: { file: "n.py", build: (n, calls) => `def g(): pass\ndef f():\n  x = ${"(".repeat(n)}[${calls}]${")".repeat(n)}\n` },
};
const CALL: Record<Lang, string> = { typescript: "g();", java: "g();", csharp: "G();", go: "g();", rust: "g();", python: "g()," };
/** Call sites that stay under the capture cap: a C# call is captured twice. */
const CALLS_UNDER_CAP: Record<Lang, number> = { typescript: 99_000, java: 99_000, csharp: 49_000, go: 99_000, rust: 99_000, python: 99_000 };
/** A call chain `this.M(this.M(...))`, `depth` deep. */
const THIS_CALLS: Record<Lang, (depth: number) => string> = {
  typescript: (d) => `class A { m(){ return ${"this.m(".repeat(d)}1${")".repeat(d)}; } }`,
  java: (d) => `class A { int m(int x){ return ${"this.m(".repeat(d)}1${")".repeat(d)}; } }`,
  csharp: (d) => `class A { int M(int x){ return ${"this.M(".repeat(d)}1${")".repeat(d)}; } }`,
  go: (d) => `package p\nfunc (s S) m(x int) int { return ${"s.m(".repeat(d)}1${")".repeat(d)} }\n`,
  rust: (d) => `impl S { fn m(&self, x: i32) -> i32 { ${"self.m(".repeat(d)}1${")".repeat(d)} } }\n`,
  python: (d) => `class A:\n    def m(self, x):\n        return ${"self.m(".repeat(d)}1${")".repeat(d)}\n`,
};
const LANGS = Object.keys(NESTED) as Lang[];

describe("extractor bounds", () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-extract-limits-"); }, 60_000);
  afterAll(async () => { await harness.dispose(); });

  const extract = (file: string, lang: Lang, source: string) => harness.extractor.extractSource(path.join(harness.root, file), lang, source);
  const limitMessage = async (run: Promise<unknown>): Promise<string> => {
    const error = await run.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(SpiderError);
    expect((error as SpiderError).code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    return (error as SpiderError).message;
  };

  describe("source size", () => {
    it("accepts exactly the cap and refuses one byte more, before any parser is asked for", async () => {
      const filler = (bytes: number) => `// ${"x".repeat(bytes - 4)}\n`;
      await expect(extract("ok.ts", "typescript", filler(MAX_EXTRACT_SOURCE_BYTES))).resolves.toBeDefined();
      const getParser = vi.spyOn(WasmParserFactory.getInstance(), "getParser");
      try {
        const message = await limitMessage(extract("big.ts", "typescript", filler(MAX_EXTRACT_SOURCE_BYTES + 1)));
        expect(message).toBe(`Analysis limit exceeded: file size (${MAX_EXTRACT_SOURCE_BYTES + 1} > ${MAX_EXTRACT_SOURCE_BYTES} bytes) in big.ts`);
        expect(getParser).not.toHaveBeenCalled();
      } finally {
        getParser.mockRestore();
      }
    });

    it("counts UTF-8 bytes, not UTF-16 units", async () => {
      const source = `// ${"é".repeat(MAX_EXTRACT_SOURCE_BYTES / 2)}\n`; // 1 MiB of text plus a few bytes, half as many units
      expect(source.length).toBeLessThan(MAX_EXTRACT_SOURCE_BYTES);
      await limitMessage(extract("multibyte.ts", "typescript", source));
    });

    it("names the file relative to the workspace and makes control characters visible", async () => {
      const message = await limitMessage(extract("sub/a\u001Bb.ts", "typescript", " ".repeat(MAX_EXTRACT_SOURCE_BYTES + 1)));
      expect(message).toContain("in sub/a\\u{1B}b.ts");
      expect(message).not.toContain(harness.root);
    });

    it("refuses a 5 MiB file of call sites before parsing it, in TypeScript and C#", async () => {
      // Refused before the parse, so no tree is built: a work check, which holds where wall-clock and RSS do not.
      const parse = vi.spyOn(Parser.prototype, "parse");
      try {
        await limitMessage(extract("calls.ts", "typescript", `function f(){${"g();".repeat(1_300_000)}}`));
        await limitMessage(extract("Calls.cs", "csharp", `class A { void M(){${"G();".repeat(1_300_000)}} }`));
        expect(parse).not.toHaveBeenCalled();
      } finally {
        parse.mockRestore();
      }
    });

    it("applies to every language, GraphQL included", async () => {
      await limitMessage(harness.extractor.extractSource(path.join(harness.root, "a.graphql"), "graphql", " ".repeat(MAX_EXTRACT_SOURCE_BYTES + 1)));
    });
  });

  describe("extractFile", () => {
    it("refuses a file over the cap from its size, before reading it", async () => {
      const file = path.join(harness.root, "huge.ts");
      await fs.writeFile(file, " ".repeat(MAX_EXTRACT_SOURCE_BYTES + 1));
      const readFile = vi.spyOn(fs, "readFile");
      try {
        const message = await limitMessage(harness.extractor.extractFile(file, "typescript"));
        expect(message).toContain("in huge.ts");
        expect(readFile.mock.calls.filter(([target]) => String(target) === file)).toHaveLength(0);
      } finally {
        readFile.mockRestore();
      }
    });

    it("reads a file at the cap", async () => {
      const file = path.join(harness.root, "edge.ts");
      await fs.writeFile(file, `// ${"x".repeat(MAX_EXTRACT_SOURCE_BYTES - 5)}\nfunction a(){}\n`.slice(0, MAX_EXTRACT_SOURCE_BYTES));
      await expect(harness.extractor.extractFile(file, "typescript")).resolves.toBeDefined();
    });

    it.skipIf(process.platform === "win32")("refuses a FIFO without opening it", async () => {
      const fifo = path.join(harness.root, "pipe.ts");
      execFileSync("/usr/bin/mkfifo", [fifo]);
      const error = await harness.extractor.extractFile(fifo, "typescript").then(() => null, (e: unknown) => e);
      expect((error as NodeJS.ErrnoException).code).toBe("ENOTSUP");
      expect((error as Error).message).not.toContain(harness.root);
    });

    it("fails with a file system code for a missing file", async () => {
      const error = await harness.extractor.extractFile(path.join(harness.root, "missing.ts"), "typescript").then(() => null, (e: unknown) => e);
      expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
    });
  });

  describe("treeDepth", () => {
    it("counts levels with an iterative pass and stops past the cap", async () => {
      const parse = async (source: string) => harness.extractor.parseTree(path.join(harness.root, "d.ts"), "typescript", source);
      const flat = await parse("let a = 1;");
      const nested = await parse(`let a = ${"(".repeat(50)}1${")".repeat(50)};`);
      expect(treeDepth(nested!, Infinity) - treeDepth(flat!, Infinity)).toBe(50);
      expect(treeDepth(nested!, 10)).toBe(11);
      flat!.delete();
      nested!.delete();
    });
  });

  describe("per language", () => {
    /** Depth of `build(n)`'s tree: a linear model measured on two small sizes, since each grammar nests differently. */
    async function depthModel(lang: Lang): Promise<{ base: number; per: number }> {
      const { file, build } = NESTED[lang];
      const measure = async (n: number) => {
        const tree = await harness.extractor.parseTree(path.join(harness.root, file), lang, build(n, CALL[lang]));
        const depth = treeDepth(tree!, Infinity);
        tree!.delete();
        return depth;
      };
      const [a, b] = [await measure(10), await measure(20)];
      return { per: (b - a) / 10, base: a - (b - a) };
    }

    it.each(LANGS)("%s: accepts a tree at the depth cap with a call-site file, refuses one level deeper", async (lang) => {
      const { file, build } = NESTED[lang];
      const { base, per } = await depthModel(lang);
      const fits = Math.floor((MAX_AST_DEPTH - base) / per);
      const timed = async (count: number) => {
        const started = performance.now();
        const result = await extract(file, lang, build(fits, CALL[lang].repeat(count)));
        expect(result.edges.length).toBeGreaterThan(0);
        return performance.now() - started;
      };
      const tenth = await timed(CALLS_UNDER_CAP[lang] / 10);
      const full = await timed(CALLS_UNDER_CAP[lang]);
      // Ten times the calls: linear work takes about ten times longer, work per call that grows with the call
      // count about a hundred. A ratio holds on a loaded or slow runner, where a wall-clock bound does not.
      expect(full / tenth).toBeLessThan(40);
      const message = await limitMessage(extract(file, lang, build(fits + 1, CALL[lang])));
      expect(message).toMatch(/^Analysis limit exceeded: file nesting depth \(\d+ > 1000\) in /);
    }, 60_000);

    it.each(LANGS)("%s: a chain of 2,000 this/self calls is refused in time", async (lang) => {
      const { file } = NESTED[lang];
      const started = performance.now();
      await limitMessage(extract(file, lang, THIS_CALLS[lang](2000)));
      expect(performance.now() - started).toBeLessThan(1000);
    });

    it.each(LANGS)("%s: nested calls M(M(...)) near the cap stay linear", async (lang) => {
      const { file } = NESTED[lang];
      const defined = lang === "python" ? "def g(x): pass\n" : "";
      const nested = (d: number) => `${"g(".repeat(d)}1${")".repeat(d)}`;
      const source = lang === "python" ? `${defined}def f():\n    return ${nested(300)}\n`
        : lang === "go" || lang === "rust" ? `${lang === "go" ? "package p\nfunc f(){" : "fn f(){"}${nested(300)}${lang === "go" ? "}" : ";}"}\n`
          : `${lang === "csharp" ? "class A { void M(){" : lang === "java" ? "class A { void m(){" : "function f(){"}${nested(300)};}${lang === "typescript" ? "" : " }"}`;
      const started = performance.now();
      const result = await extract(file, lang, source);
      expect(result.edges.length).toBeGreaterThan(0);
      expect(performance.now() - started).toBeLessThan(1000);
    });
  });

  describe("captures", () => {
    it("accepts 49,000 C# call sites (two captures each) and refuses past the cap before resolving imports", async () => {
      const started = performance.now();
      await expect(extract("many.cs", "csharp", `class A { void M(){${"G();".repeat(49_000)}} }`)).resolves.toBeDefined();
      expect(performance.now() - started).toBeLessThan(5000);
      const message = await limitMessage(extract("more.cs", "csharp", `class A { void M(){${"G();".repeat(MAX_EXTRACT_CAPTURES / 2 + 1)}} }`));
      expect(message).toMatch(/^Analysis limit exceeded: file captures \(\d+ > 100000\) in more\.cs$/);
    }, 60_000);
  });

  describe("language unavailable", () => {
    it("is a typed error without a path when the query or the grammar cannot be loaded", async () => {
      const broken = new GraphExtractor({ extensionPath: path.join(harness.root, "nowhere"), workspaceRoot: harness.root });
      const error = await broken.extractSource(path.join(harness.root, "a.cs"), "csharp", "class A {}").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(LanguageUnavailableError);
      expect((error as Error).message).toBe("Language unavailable: csharp");
    });
  });

  describe("index failures", () => {
    it("names a bound as `limit exceeded`, a file system error as `read failed`, anything else as `extraction failed`", async () => {
      const limit = await extract("big.ts", "typescript", " ".repeat(MAX_EXTRACT_SOURCE_BYTES + 1)).catch((e: unknown) => e);
      expect(extractionFailure(limit)).toBe("limit exceeded");
      expect(extractionFailure(Object.assign(new Error("x"), { code: "ENOENT" }))).toBe("read failed");
      expect(extractionFailure(new Error("boom"))).toBe("extraction failed");
    });

    it.each(["typescript", "javascript", "python", "rust", "csharp", "go", "java", "graphql"] as const)("records the failures of %s", (lang) => {
      expect(recordsIndexFailures(lang)).toBe(true);
    });

    it("lists a refused .cs file with its reason in the index", async () => {
      const indexer = await harness.newIndexer();
      try {
        const file = path.join(harness.root, "Refused.cs");
        const error = await harness.extractor.extractSource(file, "csharp", " ".repeat(MAX_EXTRACT_SOURCE_BYTES + 1)).catch((e: unknown) => e);
        indexer.markNotIndexed(file, "csharp", extractionFailure(error));
        expect(indexer.getNotIndexedFiles()).toEqual([{ path: file, lang: "csharp", reason: "limit exceeded" }]);
      } finally {
        indexer.dispose();
      }
    });
  });
});
