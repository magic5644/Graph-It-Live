import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MAX_NESTING } from "@/analyzer/languages/csharpSyntax";
import { Spider } from "@/analyzer/Spider";
import { describeSkippedFiles, relativeSkippedFiles, skipReason } from "@/analyzer/utils/skippedFiles";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { forwardEdges, removeCopies, tempFolder, writeFiles } from "./csharpHarness";

/** The nesting limit of types, namespaces and local functions (#886): a file past it is skipped and named, never a failed scan. */
const USER = "namespace Lib { public class User {} }\n";
/** Generous for a slow CI runner: the unbounded version took 4 s at 1000 levels and ran out of memory at 20000. */
const BOUND_MS = 10_000;
const repeat = (text: string, times: number) => text.repeat(times);
const levels = (open: (level: number) => string, count: number, body: string, close = "}") =>
  `using Lib;\n${Array.from({ length: count }, (_, level) => open(level)).join("\n")}\n${body}\n${repeat(close, count)}\n`;

let spider: Spider | undefined;
afterEach(async () => {
  await spider?.dispose();
  spider = undefined;
  removeCopies();
});

async function open(files: Record<string, string>): Promise<{ spider: Spider; root: string; ms: number }> {
  const root = tempFolder();
  writeFiles(root, { "User.cs": USER, "Other.cs": "using Lib;\nclass Other { User u; }\n", ...files });
  const started = Date.now();
  spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  await spider.buildFullIndex();
  return { spider, root, ms: Date.now() - started };
}

describe("C# nesting limit", { timeout: 120_000 }, () => {
  beforeAll(() => {
    expect(MAX_NESTING).toBe(128);
  });

  it("indexes a file nested to the limit and skips, naming it, one level more", async () => {
    const atLimit = await open({ "Deep.cs": levels((level) => `class C${level} {`, MAX_NESTING, "User u;") });
    expect(atLimit.spider.getSkippedFiles()).toEqual([]);
    expect(await forwardEdges(atLimit.spider, atLimit.root)).toContain("Deep.cs -> User.cs [Lib.User]");
    await atLimit.spider.dispose();

    const past = await open({ "Deep.cs": levels((level) => `class C${level} {`, MAX_NESTING + 1, "User u;") });
    expect(past.spider.getSkippedFiles()).toEqual([{ file: "Deep.cs", reason: "nested too deep" }]);
    expect(await forwardEdges(past.spider, past.root)).toEqual(expect.arrayContaining(["Other.cs -> User.cs [Lib.User]"]));
    expect(await forwardEdges(past.spider, past.root)).not.toContainEqual(expect.stringContaining("Deep.cs ->"));
  });

  it("counts a dotted namespace one level per segment, and types and local functions with it", async () => {
    const segments = Array.from({ length: MAX_NESTING + 1 }, (_, i) => "a" + i).join(".");
    const dotted = `namespace ${segments} { class K { Lib.User u; } }`;
    const { spider: first } = await open({ "Dotted.cs": dotted });
    expect(first.getSkippedFiles()).toEqual([{ file: "Dotted.cs", reason: "nested too deep" }]);
    await first.dispose();

    const mixed = `namespace A.B { ${repeat("class C { ", 60)} void M() { ${repeat("void F() { ", 67)} ${repeat("} ", 67)} } ${repeat("} ", 60)} }`;
    const { spider: second } = await open({ "Mixed.cs": mixed });
    expect(second.getSkippedFiles()).toEqual([{ file: "Mixed.cs", reason: "nested too deep" }]);
  });

  it.each([
    ["nested classes", 20_000, (level: number) => `class C${level} {`, "User u;"],
    ["nested namespaces", 20_000, (level: number) => `namespace N${level} {`, "class K { User u; }"],
    ["levels with one field each", 4000, (level: number) => `class C${level} { User u${level};`, ""],
    ["nested local functions", 4000, (level: number) => `void F${level}() {`, "User u;"],
  ])("skips %s far past the limit in bounded time and still indexes the other files", async (_name, count, openLevel, body) => {
    const wrapped = _name === "nested local functions" ? `class K { void M() {\n${levels(openLevel, count, body).replace("using Lib;\n", "")} } }` : levels(openLevel, count, body);
    const { spider: opened, root, ms } = await open({ "Deep.cs": wrapped.startsWith("using") ? wrapped : `using Lib;\n${wrapped}` });
    expect(ms).toBeLessThan(BOUND_MS);
    expect(opened.getSkippedFiles()).toEqual([{ file: "Deep.cs", reason: "nested too deep" }]);
    expect(await forwardEdges(opened, root)).toEqual(expect.arrayContaining(["Other.cs -> User.cs [Lib.User]"]));
  });

  it.each([
    ["a chain of additions", `var x = ${repeat("1+", 20_000)}1;`],
    ["parentheses", `var x = ${repeat("(", 20_000)}1${repeat(")", 20_000)};`],
    ["conditional expressions", `var x = ${repeat("a ? 1 : ", 20_000)}1;`],
    ["lambdas", `var x = ${repeat("y => ", 20_000)}1;`],
    ["blocks", `${repeat("{", 20_000)}${repeat("}", 20_000)}`],
  ])("keeps indexing a file with %s nested 20000 deep: only types, namespaces and local functions count", async (_name, statement) => {
    const { spider: opened, root, ms } = await open({ "Expr.cs": `using Lib;\nclass K { void M() { ${statement} User u; } }\n` });
    expect(ms).toBeLessThan(BOUND_MS);
    expect(opened.getSkippedFiles()).toEqual([]);
    expect(await forwardEdges(opened, root)).toContain("Expr.cs -> User.cs [Lib.User]");
  });

  it("keeps indexing a type with 20000 nested generic arguments", async () => {
    const { spider: opened, root } = await open({ "Gen.cs": `using Lib;\nclass K { ${repeat("List<", 20_000)}User${repeat(">", 20_000)} u; }\n` });
    expect(opened.getSkippedFiles()).toEqual([]);
    expect(await forwardEdges(opened, root)).toContain("Gen.cs -> User.cs [Lib.User]");
  });

  it("names the file with a fixed reason on every surface: skipReason, the allow-list, the warning", () => {
    const error = new SpiderError("C# source nested too deep (more than 128 levels of types, namespaces and local functions)", SpiderErrorCode.PARSE_ERROR);
    expect(skipReason(error, __filename)).toBe("nested too deep");
    const root = path.resolve("ws");
    const skipped = relativeSkippedFiles([{ file: path.join(root, "Deep.cs"), reason: "nested too deep" }], root);
    expect(skipped).toEqual([{ file: "Deep.cs", reason: "nested too deep" }]);
    expect(describeSkippedFiles(skipped)).toContain("Deep.cs (nested too deep)");
  });
});
