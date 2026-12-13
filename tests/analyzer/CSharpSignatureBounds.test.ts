import { Node } from "web-tree-sitter";
import { describe, expect, it, vi } from "vitest";
import { readCSharpApi } from "@/analyzer/utils/csharpSignatures";
import { breaking, compare, inClass, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const LIMIT = /^C# analysis limit exceeded: /;
const MIB = 1_048_576;
const failure = (run: () => unknown): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
};
/** Best of three runs, in ms: a ratio of two of these compares work, not machine speed (testing.md). */
const bestOf3 = (run: () => unknown): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
};
const padTo = (source: string, size: number): string => source + "//".padEnd(Math.max(0, size - source.length - 1), "x") + (source.length < size ? "\n" : "");

describe("6.1 source size, per side", () => {
  const base = "namespace N;\npublic class C { public void M() {} }\n";

  it("1 MiB passes, 1 MiB + 1 is refused for the old side and for the new side", () => {
    const exact = padTo(base, MIB);
    expect(exact).toHaveLength(MIB);
    expect(compare(exact, exact)).toEqual([]);
    const over = exact + "x";
    expect(failure(() => compare(over, base)).message).toMatch(/^C# analysis limit exceeded: source size \(1048577 > 1048576\) in Api\.cs$/);
    expect(failure(() => compare(base, over)).message).toMatch(/source size/);
  });

  it("the size is checked for both sides before any work on either", () => {
    // The old side would be a syntax error; the oversize new side is reported first.
    expect(failure(() => compare("namespace N;\npublic class C { void M(int a, ) {} }", `${base}${" ".repeat(MIB)}`)).message).toMatch(/source size/);
  });

  it("a 1 MiB + 1 file of NUL bytes reports the size, not binary", () => {
    expect(failure(() => compare("\0".repeat(MIB + 1), base)).message).toMatch(/source size/);
  });

  it("a NUL byte is refused as binary, after the size check, with the visible file name", () => {
    expect(failure(() => compare("class A {}\0", base, undefined, "dir/A.cs")).message).toBe("A.cs is binary (NUL bytes), not C# source");
    expect(failure(() => compare(base, "class A {}\0", undefined, "dir/\u001B[2J.cs")).message).toBe(String.raw`\u{1B}[2J.cs is binary (NUL bytes), not C# source`);
  });

  it("the limit message of a file name with control characters shows them as text and stays small", () => {
    const message = failure(() => compare("x".repeat(MIB + 1), base, undefined, `a/${"\u202e".repeat(300)}.cs`)).message;
    expect(message).not.toMatch(/\u202e/);
    expect(message.length).toBeLessThan(1024);
  });
});

describe("6.2 declarations per side", () => {
  it("10_000 declarations pass, the 10_001st stops the walk", () => {
    const fields = (count: number) => Array.from({ length: count }, (_, i) => `public int F${i};`).join("\n");
    expect(readCSharpApi(`public class C {\n${fields(9_999)}\n}`, "C.cs").types[0].members).toHaveLength(10_000);
    expect(failure(() => readCSharpApi(`public class C {\n${fields(10_000)}\n}`, "C.cs")).message).toMatch(/^C# analysis limit exceeded: declarations \(10001 > 10000\)/);
  });

  it("the refusal comes during the walk, not after it (work is bounded by the cap)", () => {
    const members = Array.from({ length: 40_000 }, (_, i) => `public int F${i};`).join("\n");
    const source = `public class C {\n${members}\n}`;
    expect(source.length).toBeLessThan(MIB);
    const reads = vi.spyOn(Node.prototype, "childForFieldName");
    expect(failure(() => readCSharpApi(source, "C.cs")).message).toContain("declarations (10001 > 10000)");
    // A field reads its name and type fields: 40_000 members declared, about 10_000 visited (3 reads each at most).
    expect(reads.mock.calls.length).toBeLessThan(35_000);
    reads.mockRestore();
  });

  it("accessors count as declarations", () => {
    const props = Array.from({ length: 3_400 }, (_, i) => `public int P${i} { get; set; }`).join("\n");
    expect(failure(() => readCSharpApi(`public class C {\n${props}\n}`, "C.cs")).message).toMatch(/declarations/);
  });

  it("parameters and type parameters do not count", () => {
    const params = Array.from({ length: 256 }, (_, i) => `int p${i}`).join(", ");
    const methods = Array.from({ length: 5_000 }, (_, i) => `public void M${i}(${params.slice(0, 40)}) {}`).join("\n");
    expect(readCSharpApi(`public class C {\n${methods}\n}`, "C.cs").types[0].members).toHaveLength(5_001);
  });
});

describe("6.3 nesting", () => {
  const nested = (depth: number, inner = "") => {
    let source = inner;
    for (let level = depth - 1; level >= 0; level--) source = `public class K${level} { ${source} }`;
    return source;
  };

  it("128 levels pass, 129 are a limit error (not a parse error)", () => {
    expect(readCSharpApi(nested(128), "A.cs").types).toHaveLength(128);
    expect(failure(() => readCSharpApi(nested(129), "A.cs")).message).toMatch(LIMIT);
    expect(failure(() => readCSharpApi(nested(129), "A.cs")).message).toContain("nesting (129 > 128)");
  });

  it("a dotted namespace counts one level per segment", () => {
    const segments = (count: number) => Array.from({ length: count }, (_, i) => `S${i}`).join(".");
    // The class inside is one more level.
    expect(readCSharpApi(`namespace ${segments(127)} { public class C {} }`, "A.cs").types).toHaveLength(1);
    expect(failure(() => readCSharpApi(`namespace ${segments(128)} { public class C {} }`, "A.cs")).message).toContain("nesting (129 > 128)");
  });

  it("the same with an error inside a method body", () => {
    expect(failure(() => readCSharpApi(nested(129, "void M() { x y z; ) ( }"), "A.cs")).message).toContain("nesting");
  });
});

describe("6.4 text length and counts", () => {
  const typeText = (length: number) => "T".repeat(length);

  it("a 512-char name passes, 513 is a limit error", () => {
    expect(readCSharpApi(inClass(`public int ${"n".repeat(512)};`), "A.cs").types[0].members).toHaveLength(2);
    expect(failure(() => readCSharpApi(inClass(`public int ${"n".repeat(513)};`), "A.cs")).message).toContain("name length (513 > 512)");
  });

  it("a 4096-char type passes, 4097 is a limit error; the span is checked before the text is built", () => {
    expect(readCSharpApi(inClass(`public ${typeText(4096)} F;`), "A.cs").types[0].members[0].returnType).toHaveLength(4096);
    expect(failure(() => readCSharpApi(inClass(`public ${typeText(4097)} F;`), "A.cs")).message).toContain("type text length (4097 > 4096)");
  });

  it("a 4096-char enum initializer passes, 4097 is a limit error, never a cut", () => {
    const value = (length: number) => "1".repeat(length);
    expect(readCSharpApi(inClass(`public enum E { A = ${value(4096)} }`), "A.cs").types[1].members[0].enumValue).toHaveLength(4096);
    expect(failure(() => readCSharpApi(inClass(`public enum E { A = ${value(4097)} }`), "A.cs")).message).toContain("enum initializer length");
  });

  it("256 parameters pass, 257 are a limit error", () => {
    const params = (count: number) => Array.from({ length: count }, (_, i) => `int p${i}`).join(", ");
    expect(readCSharpApi(inClass(`public void M(${params(256)}) {}`), "A.cs").types[0].members[0].params).toHaveLength(256);
    expect(failure(() => readCSharpApi(inClass(`public void M(${params(257)}) {}`), "A.cs")).message).toContain("parameters per member (257 > 256)");
  });

  it("64 type parameters pass, 65 are a limit error", () => {
    const names = (count: number) => Array.from({ length: count }, (_, i) => `T${i}`).join(", ");
    expect(readCSharpApi(`public class C<${names(64)}> {}`, "A.cs").types[0].key).toBe("C`64");
    expect(failure(() => readCSharpApi(`public class C<${names(65)}> {}`, "A.cs")).message).toContain("type parameters (65 > 64)");
  });

  it("a 4096-char key passes, 4097 is a limit error, stopped when the key is extended", () => {
    const chain = (names: string[]) => names.reduceRight((inner, name) => `public class ${name} { ${inner} }`, "");
    const long = "k".repeat(512);
    // 7 names of 512 + 1 of 505 + 7 dots = 4096.
    const exact = [...Array.from({ length: 7 }, () => long), "k".repeat(505)];
    expect(readCSharpApi(chain(exact), "A.cs").types.at(-1)?.key).toHaveLength(4096);
    expect(failure(() => readCSharpApi(chain([...exact, "x"]), "A.cs")).message).toContain("key length (4098 > 4096)");
  });

  it("a 128-deep chain of 512-char names with 9_000 members stops early (the members are never read)", () => {
    const names = Array.from({ length: 128 }, (_, i) => `n${String(i).padStart(3, "0")}${"n".repeat(508)}`);
    const members = Array.from({ length: 9_000 }, (_, i) => `public int F${i};`).join("");
    const source = names.reduceRight((inner, name) => `public class ${name} { ${inner} }`, members);
    expect(source.length).toBeLessThan(MIB);
    const reads = vi.spyOn(Node.prototype, "childForFieldName");
    expect(failure(() => readCSharpApi(source, "A.cs")).message).toMatch(LIMIT);
    // 9_000 members read 2 fields each (18_000 reads); the walk stops at the key of the deepest type, 128 types in.
    expect(reads.mock.calls.length).toBeLessThan(2_000);
    reads.mockRestore();
  });

  it("an overlong member identity is a limit error", () => {
    const params = Array.from({ length: 2 }, (_, i) => `${typeText(2100)} p${i}`).join(", ");
    expect(failure(() => readCSharpApi(inClass(`public void M(${params}) {}`), "A.cs")).message).toContain("identity length");
  });
});

describe("constraints (12.3)", () => {
  const where = (count: number) => `public class C<T> where T : ${Array.from({ length: count }, (_, i) => `I${i}`).join(", ")} {}`;

  it("64 constraints pass, 65 are a limit error; duplicate clauses count together", () => {
    expect(readCSharpApi(where(64), "A.cs").types[0].constraints[0]).toHaveLength(64);
    expect(failure(() => readCSharpApi(where(65), "A.cs")).message).toContain("constraints per type parameter (65 > 64)");
    const list = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${i}`).join(", ");
    expect(readCSharpApi(`public class C<T> where T : ${list("I", 32)} where T : ${list("J", 32)} {}`, "A.cs").types[0].constraints[0]).toHaveLength(64);
    expect(failure(() => readCSharpApi(`public class C<T> where T : ${list("I", 33)} where T : ${list("J", 32)} {}`, "A.cs")).message).toContain("constraints per type parameter (65 > 64)");
  });

  it("100_000 identical constraints are a limit error before any constraint text is built", () => {
    const tokenizations = vi.spyOn(Node.prototype, "walk");
    expect(failure(() => readCSharpApi(`public class C<T> where T : ${"I, ".repeat(100_000)}I {}`, "A.cs")).message).toContain("constraints per type parameter");
    // The only tokenisation of a type text is `walk()`: the count check comes first, so there is none.
    expect(tokenizations).not.toHaveBeenCalled();
    tokenizations.mockRestore();
  });
});

describe("6.5 duplicates and overload groups", () => {
  const dupes = (count: number, name = "M") => Array.from({ length: count }, () => `public void ${name}(int a) {}`).join("\n");

  it("9_999 identical signatures, old vs new: no change, linear time, and the same list reversed", () => {
    const body = `public class C {\n${dupes(9_999)}\n}`;
    const quarter = `public class C {\n${dupes(2_500)}\n}`;
    expect(compare(body, body)).toEqual([]);
    // 4x the members: about 4x the time if linear, 16x if quadratic.
    expect(bestOf3(() => compare(body, body)) / bestOf3(() => compare(quarter, quarter))).toBeLessThan(8);
    const reordered = `public class C {\n${dupes(9_999).split("\n").toReversed().join("\n")}\n}`;
    expect(compare(body, reordered)).toEqual([]);
  });

  it("9_999 overloads of one name removed are 9_999 removals without quadratic time", () => {
    const removeAll = (count: number) => () => breaking(`public class C {\n${dupes(count)}\n}`, "public class C {}");
    expect(removeAll(9_999)()).toHaveLength(9_999);
    // 4x the overloads: about 4x the time if linear, 16x if quadratic.
    expect(bestOf3(removeAll(9_999)) / bestOf3(removeAll(2_500))).toBeLessThan(8);
  }, 60_000);
});

describe("6.6 output", () => {
  it("10_000 lines pass, 10_001 are a limit error", () => {
    const removed = Array.from({ length: 9_998 }, (_, i) => `public void M${i}() {}`).join("\n");
    const old = `public class C {\n${removed}\n}`;
    // 9_998 removals + 2 added types = 10_000 lines.
    expect(compare(old, "public class C {} public class X1 {} public class X2 {}").flatMap((r) => [...r.breakingChanges, ...r.nonBreakingChanges])).toHaveLength(10_000);
    expect(failure(() => compare(old, "public class C {} public class X1 {} public class X2 {} public class X3 {}")).message).toContain("changes (10001 > 10000)");
  });

  it("notes count against the line cap", () => {
    const removed = Array.from({ length: 9_998 }, (_, i) => `public void M${i}() {}`).join("\n");
    const old = `public class C {\n${removed}\n#if A\n#endif\n}`;
    expect(failure(() => compare(old, "public class C {} public class X1 {} public class X2 {}")).message).toContain("changes");
  });

  it("65 partial parts are a limit error, 64 pass", () => {
    const parts = (count: number) => Array.from({ length: count }, (_, i) => `public partial class P { public int F${i}; }`).join("\n");
    expect(readCSharpApi(parts(64), "A.cs").types[0].members).toHaveLength(65);
    expect(failure(() => readCSharpApi(parts(65), "A.cs")).message).toContain("partial parts (65 > 64)");
  });

  it("changes whose text outgrows the 8 MiB budget are a limit error with a small message", () => {
    const type = (letter: string) => letter.repeat(3_800);
    const methods = (letter: string) => Array.from({ length: 250 }, (_, i) => `public void M${i}(${type(letter)} a) {}`).join("\n");
    const old = `public class C {\n${methods("A")}\n}`;
    const now = `public class C {\n${methods("B")}\n}`;
    expect(old.length).toBeLessThan(MIB);
    const error = failure(() => compare(old, now));
    expect(error.message).toMatch(/^C# analysis limit exceeded: (output size|changes)/);
    expect(error.message.length).toBeLessThan(1024);
  });

  it("a result just under the budget is complete", () => {
    const methods = (letter: string) => Array.from({ length: 20 }, (_, i) => `public void M${i}(${letter.repeat(3_800)} a) {}`).join("\n");
    const changes = breaking(`public class C {\n${methods("A")}\n}`, `public class C {\n${methods("B")}\n}`);
    expect(changes).toHaveLength(20);
  });

  it("control and format characters are charged after they are made visible (one character becomes 8)", () => {
    const side = Array.from({ length: 140 }, (_, i) => `E${i} = "${"\u200B".repeat(4_000)}"`).join(",\n");
    const source = `public enum E {\n${side}\n}`;
    expect(source.length).toBeLessThan(MIB);
    // Each side alone fits the budget (4.5 MB charged); the two together do not.
    expect(readCSharpApi(source, "A.cs").types[0].members).toHaveLength(140);
    expect(failure(() => compare(source, source)).message).toMatch(/output size/);
  });
});

describe("shapes that stress the reader", () => {
  // "Never a hang" is the `it` timeout; the parse deadline itself is asserted through the parse-time message.
  it("1 MiB of `{` is refused or limited, never a hang", () => {
    expect(failure(() => compare("{".repeat(MIB), "class A {}")).message).toMatch(/C# (syntax error|analysis limit exceeded)/);
  }, 30_000);

  it("1 MiB of `;` in a body ends in a result or the parse-time limit, in bounded time", () => {
    const source = `namespace N;\npublic class C { public void M() { ${";".repeat(MIB - 100)} } }`;
    try {
      expect(compare(source, source)).toEqual([]);
    } catch (error) {
      expect((error as Error).message).toMatch(/^C# analysis limit exceeded: parse time/);
    }
  }, 30_000);

  it("1 MiB of error-recovery garbage ends in a limit error or a refusal within the budget", () => {
    const garbage = "x y z; ) ( ".repeat(Math.floor((MIB - 100) / 11));
    const inBody = `class A { void M() { ${garbage} } }`;
    const topLevel = garbage;
    for (const source of [inBody, topLevel]) {
      const error = failure(() => compare(source, "class A {}"));
      expect(error.message).toMatch(/^C# (analysis limit exceeded: parse time|syntax error)/);
    }
  }, 30_000);
});
