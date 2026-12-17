import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { ambiguityLabel, isMoreLabel } from "@/analyzer/languages/csharpTypeIndex";
import { DeclarationIndex } from "@/analyzer/languages/declarationIndex";
import { MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS, MAX_CSHARP_USINGS_PER_FILE, MAX_PARTS_PER_TYPE } from "@/analyzer/languages/csharpLimits";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { resolveFileImports } from "@/analyzer/utils/resolveFileImports";
import { skipReason } from "@/analyzer/utils/skippedFiles";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "../csharpHarness";

/** sec127 C4: the C# binder's caps (directives, namespace and type names, parts of one type, ambiguity label) and its per-pass memo. */
async function workspace(files: Record<string, string>): Promise<{ root: string; parser: CSharpParser; file: (name: string) => string }> {
  const root = tempFolder();
  writeFiles(root, files);
  return { root, parser: new CSharpParser(root, process.cwd()), file: (name) => path.join(root, name) };
}

const range = (count: number) => Array.from({ length: count }, (_, i) => i);
const usings = (count: number, prefix = "N") => range(count).map((i) => `using ${prefix}${i};\n`).join("");

async function refusal(promise: Promise<unknown>): Promise<SpiderError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(SpiderError);
  expect((error as SpiderError).code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
  return error as SpiderError;
}

/** Fastest of three timed runs after one warm-up run: the ratio survives a loaded runner. */
async function fastest(run: () => Promise<unknown>): Promise<number> {
  await run();
  let best = Number.POSITIVE_INFINITY;
  for (const _ of range(3)) {
    const start = performance.now();
    await run(); // NOSONAR S9382: timed runs are sequential on purpose
    best = Math.min(best, performance.now() - start);
  }
  return best;
}

describe("C# binder bounds (sec127 C4)", { timeout: 120_000 }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
    removeCopies();
  });

  it("accepts 256 distinct directives and refuses 257, summed over the levels of the file and counted after dedupe", async () => {
    const decl = { "T.cs": "namespace N0 { public class U { } }\n" };
    const at = await workspace({ ...decl, "A.cs": `${usings(MAX_CSHARP_USINGS_PER_FILE)}class C { U u; }\n` });
    expect((await at.parser.parseImports(at.file("A.cs"))).map((d) => d.module)).toEqual(["N0.U"]);

    const dup = await workspace({ ...decl, "A.cs": `${usings(MAX_CSHARP_USINGS_PER_FILE)}using N0;\nclass C { U u; }\n` });
    expect((await dup.parser.parseImports(dup.file("A.cs"))).map((d) => d.module)).toEqual(["N0.U"]);

    const over = await workspace({ ...decl, "A.cs": `${usings(200)}namespace App {\n${usings(57, "M")}class C { U u; }\n}\n` });
    const error = await refusal(over.parser.parseImports(over.file("A.cs")));
    expect(error.message).toBe(`C# analysis limit exceeded: using directives (257 > ${MAX_CSHARP_USINGS_PER_FILE}) in A.cs`);
    expect(skipReason(error, over.file("A.cs"))).toBe("limit exceeded");
    await refusal(over.parser.symbolUses(over.file("A.cs")));
  });

  it("does not count the workspace's global usings against a file, and keeps 110k copies of one using as one", async () => {
    const globals = range(300).map((i) => `global using G${i};\n`).join("");
    const many = await workspace({
      "G.cs": `${range(200).map((i) => `global using G${i};\n`).join("")}`,
      "T.cs": "namespace N0 { public class U { } }\n",
      "A.cs": `${usings(MAX_CSHARP_USINGS_PER_FILE)}class C { U u; }\n`,
      "Over.cs": globals,
    });
    expect((await many.parser.parseImports(many.file("A.cs"))).map((d) => d.module)).toEqual(["N0.U"]);
    await refusal(many.parser.parseImports(many.file("Over.cs")));

    const same = await workspace({ "T.cs": "namespace A { public class U { } }\n", "A.cs": `${"using A;\n".repeat(110_000)}class C { U u; }\n` });
    expect((await same.parser.parseImports(same.file("A.cs"))).map((d) => d.module)).toEqual(["A.U"]);
  });

  it("refuses a namespace level past 1024 characters or 64 segments, and a type name past 1024 characters", async () => {
    // A type in a namespace at the cap would pass the type name cap: the use sits outside it.
    const use = (ns: string) => `class C { U u; }\nnamespace ${ns} { }\n`;
    const segments = (count: number) => range(count).map((i) => `S${i}`).join(".");
    const fits = await workspace({
      "U.cs": "public class U { }\n",
      "Long.cs": use("a".repeat(MAX_CSHARP_CONTAINER_CHARS)),
      "Deep.cs": use(segments(MAX_CSHARP_CONTAINER_SEGMENTS)),
      "Nested.cs": `class C { U u; }\nnamespace A { namespace ${"b".repeat(MAX_CSHARP_CONTAINER_CHARS - 2)} { } }\n`,
      "Type.cs": `namespace N { class ${"T".repeat(MAX_CSHARP_CONTAINER_CHARS - 2)} { U u; } }\n`,
      "LongOver.cs": use("a".repeat(MAX_CSHARP_CONTAINER_CHARS + 1)),
      "DeepOver.cs": use(segments(MAX_CSHARP_CONTAINER_SEGMENTS + 1)),
      "NestedOver.cs": `class C { U u; }\nnamespace A { namespace ${"b".repeat(MAX_CSHARP_CONTAINER_CHARS - 1)} { } }\n`,
      "TypeOver.cs": `namespace N { class ${"T".repeat(MAX_CSHARP_CONTAINER_CHARS - 1)} { U u; } }\n`,
    });
    for (const name of ["Long.cs", "Deep.cs", "Nested.cs", "Type.cs"]) {
      expect((await fits.parser.parseImports(fits.file(name))).map((d) => d.module), name).toEqual(["U"]); // NOSONAR S9382: one parser, sequential
    }
    const messages: string[] = [];
    for (const name of ["LongOver.cs", "DeepOver.cs", "NestedOver.cs", "TypeOver.cs"]) {
      messages.push((await refusal(fits.parser.parseImports(fits.file(name)))).message); // NOSONAR S9382: same reason
    }
    expect(messages).toEqual([
      `C# analysis limit exceeded: namespace length (1025 > 1024) in LongOver.cs`,
      `C# analysis limit exceeded: namespace segments (65 > 64) in DeepOver.cs`,
      `C# analysis limit exceeded: namespace length (1025 > 1024) in NestedOver.cs`,
      `C# analysis limit exceeded: type name length (1025 > 1024) in TypeOver.cs`,
    ]);
  });

  it("gives one edge per part up to 64 parts and refuses the using file past it", async () => {
    const parts = (count: number) => Object.fromEntries(range(count).map((i) => [`P${i}.cs`, "namespace A { public partial class U { } }\n"]));
    const use = { "Use.cs": "namespace A { class Use { U u; } }\n" };
    const fits = await workspace({ ...parts(MAX_PARTS_PER_TYPE), ...use });
    const deps = await fits.parser.parseImports(fits.file("Use.cs"));
    expect((await resolveFileImports(fits.parser, fits.file("Use.cs"), deps, () => true)).dependencies).toHaveLength(MAX_PARTS_PER_TYPE);

    const over = await workspace({ ...parts(MAX_PARTS_PER_TYPE + 1), ...use });
    const error = await refusal(over.parser.parseImports(over.file("Use.cs")));
    expect(error.message).toBe(`C# analysis limit exceeded: parts of one type (65 > ${MAX_PARTS_PER_TYPE}) in Use.cs`);
  });

  it("shows 8 candidates of an ambiguous use then a count, and ambiguityOf lists the files of the shown names only", async () => {
    expect(ambiguityLabel(["A", "B"])).toBe("A | B");
    expect(ambiguityLabel(range(8).map(String))).toBe("0 | 1 | 2 | 3 | 4 | 5 | 6 | 7");
    expect(ambiguityLabel(range(9).map(String))).toBe("0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | and 1 more");
    expect(isMoreLabel("and 12 more")).toBe(true);
    expect(isMoreLabel("A.and")).toBe(false);

    const declared = Object.fromEntries(range(20).map((i) => [`Z${i}.cs`, `namespace Z${i} { public class Z { } }\n`]));
    const ws = await workspace({ ...declared, "A.cs": `${usings(20, "Z")}class C { Z z; }\n` });
    const [dep] = await ws.parser.parseImports(ws.file("A.cs"));
    const shown = ["Z0", "Z1", "Z10", "Z11", "Z12", "Z13", "Z14", "Z15"];
    expect(dep.module).toBe(`${shown.map((ns) => `${ns}.Z`).join(" | ")} | and 12 more`);
    const files = await ws.parser.ambiguityOf(ws.file("A.cs"), dep.module);
    expect(files?.map((file) => path.basename(file))).toEqual(shown.map((ns) => `${ns}.cs`));
    expect(files?.every((file) => file === normalizePath(file))).toBe(true);
  });

  it("binds a homonym declared in 100 namespaces and imported once to that one (no false ambiguity)", async () => {
    const declared = Object.fromEntries(range(100).map((i) => [`H${i}.cs`, `namespace H${i} { public class Program { } }\n`]));
    const ws = await workspace({ ...declared, "A.cs": "using H7;\nclass C { Program p; }\n" });
    expect((await ws.parser.parseImports(ws.file("A.cs"))).map((d) => d.module)).toEqual(["H7.Program"]);
  });

  it("memoises head lookups per pass: 2000 global usings x 40k uses cost the index no more than x 20k (3b)", async () => {
    const declarations = {
      "G.cs": range(2000).map((j) => `global using N${j};\n`).join(""),
      "T.cs": range(2000).map((j) => `namespace N${j} { public class U { } }\n`).join(""),
    };
    const sized = async (uses: number) => {
      const ws = await workspace({ ...declarations, "A.cs": `class C {\n${" U f;\n".repeat(uses)}}\n` });
      const run = () => ws.parser.parseImports(ws.file("A.cs"));
      const [dep] = await run();
      expect(dep.module.endsWith(" | and 1992 more")).toBe(true);
      const calls = (["lookup", "declaresIn", "scopesOf", "hasChildScope"] as const).map((name) => vi.spyOn(DeclarationIndex.prototype, name));
      await run();
      const work = calls.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
      for (const spy of calls) spy.mockRestore();
      return { work, ms: await fastest(run) };
    };
    const small = await sized(20_000);
    const large = await sized(40_000);
    // The old walk asked the index about each of the 2000 imports on every use: 80M calls for 40k uses.
    expect(large.work).toBeLessThanOrEqual(small.work);
    expect(large.work).toBeLessThan(20_000);
    expect(large.ms / Math.max(small.ms, 1)).toBeLessThan(2.2);
  });

  it("keeps 60 namespace levels x 40k uses within 2.2 times one level (min-side and memo)", async () => {
    const levels = range(60).map((i) => `S${i}abcdefghijklm`.slice(0, 16)).join(".");
    const body = `class C {\n${" U f;\n".repeat(40_000)}}\n`;
    const ws = await workspace({ "U.cs": "public class U { }\n", "Deep.cs": `namespace ${levels} { ${body} }\n`, "One.cs": `namespace S0 { ${body} }\n` });
    expect(levels.length).toBeLessThanOrEqual(MAX_CSHARP_CONTAINER_CHARS);
    expect((await ws.parser.parseImports(ws.file("Deep.cs"))).map((d) => d.module)).toEqual(["U"]);
    const deep = await fastest(() => ws.parser.parseImports(ws.file("Deep.cs")));
    const one = await fastest(() => ws.parser.parseImports(ws.file("One.cs")));
    expect(deep / Math.max(one, 1)).toBeLessThan(2.2);
  });
});
