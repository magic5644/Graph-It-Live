import path from "node:path";
import { describe, expect, it } from "vitest";
import { SignatureAnalyzer } from "@/analyzer/SignatureAnalyzer";
import { ReviewGateAnalyzer } from "@/analyzer/ReviewGateAnalyzer";
import { breaking, compare, find, infos, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const ns = (body: string, usings = ""): string => `${usings}namespace N;\n${body}\n`;
const abstractWith = (ctor: string, member = ""): string => ns(`public abstract class A { ${ctor} ${member} }`);
const ADDED = "public abstract void M();";
const constant = (type: string, value: string): string => ns(`public class A { public const ${type} K = ${value}; }`);

describe("an abstract member added to an abstract class (reportAdded)", () => {
  it.each([
    ["no declared constructor (implicit protected)", ""],
    ["a public constructor", "public A() {}"],
    ["a protected constructor", "protected A() {}"],
    ["a protected internal constructor", "protected internal A() {}"],
    ["an internal one next to a protected one", "internal A(int a) {} protected A() {}"],
  ])("is an error with %s", (_label, ctor) => {
    expect(find(breaking(abstractWith(ctor), abstractWith(ctor, ADDED)), { type: "member-added", severity: "error", symbol: "N.A.M" })).toBeDefined();
  });

  it.each([
    ["an internal constructor only", "internal A() {}"],
    ["a private constructor only", "private A() {}"],
    ["a private protected constructor only", "private protected A() {}"],
  ])("is no error with %s: nobody outside can derive", (_label, ctor) => {
    expect(breaking(abstractWith(ctor), abstractWith(ctor, ADDED))).toEqual([]);
    expect(infos(abstractWith(ctor), abstractWith(ctor, ADDED)).join("\n")).toContain("Member");
  });

  it("an interface member without a body still breaks implementers", () => {
    expect(find(breaking(ns("public interface I {}"), ns("public interface I { void M(); }")), { type: "member-added", severity: "error" })).toBeDefined();
  });
});

describe("const values compare by value", () => {
  it.each([
    ["1", "0x1"], ["1", "1L"], ["1", "0b1"], ["1000", "1_000"], ["-1", "- 1"], ["255", "0xFF"], ["1", "1 /* one */"],
  ])("int %s = %s", (a, b) => {
    expect(compare(constant("long", a), constant("long", b))).toEqual([]);
  });

  it("another integer is a change, shown as written", () => {
    const change = find(breaking(constant("int", "1"), constant("int", "0x2")), { type: "member-type-changed", symbol: "N.A.K" });
    expect(change).toMatchObject({ oldValue: "1", newValue: "0x2" });
  });

  it.each([
    ['"a"', '@"a"'], ['"a\\nb"', '@"a\nb"'], ['"A"', '"\\u0041"'], ['"say \\"x\\""', '@"say ""x"""'], ['"\\x41"', '"A"'], ['"\\\\"', '@"\\"'],
  ])("string %s = %s", (a, b) => {
    expect(compare(constant("string", a), constant("string", b))).toEqual([]);
  });

  it("another string is a change, and the text shown is the literal as written, not tokens joined by spaces", () => {
    const change = find(breaking(constant("string", '"a  b"'), constant("string", '@"a b"')), { type: "member-type-changed", symbol: "N.A.K" });
    expect(change?.oldValue).toBe('"a  b"');
    expect(change?.newValue).toBe('@"a b"');
    expect(change?.description).toContain('"a  b" -> @"a b"');
  });

  it("a number is not a string, and an expression is still compared by its tokens", () => {
    expect(breaking(constant("string", '"1"'), constant("string", '"2"'))).toHaveLength(1);
    expect(compare(constant("int", "1+2"), constant("int", "1 + 2"))).toEqual([]);
    expect(breaking(constant("int", "1+2"), constant("int", "1+3"))).toHaveLength(1);
  });

  it("a value over 4096 characters compares by digest, equal or not", () => {
    const long = (tail: string): string => `"${"x".repeat(5000)}${tail}"`;
    expect(compare(constant("string", long("a")), constant("string", long("a")))).toEqual([]);
    expect(breaking(constant("string", long("a")), constant("string", long("b")))).toHaveLength(1);
  });
});

describe("partial types: a removal may be a move", () => {
  const part = (body: string): string => ns(`public partial class P ${body}`);

  it("a removed member is a warning that says so, with the note kept", () => {
    const results = compare(part("{ public void M() {} public void K() {} }"), part("{ public void K() {} }"));
    const change = find(results.flatMap((r) => r.breakingChanges), { type: "member-removed", symbol: "N.P.M" });
    expect(change?.severity).toBe("warning");
    expect(change?.description).toContain("partial type");
    expect(results.flatMap((r) => r.nonBreakingChanges).join("\n")).toContain("Not compared: partial type N.P");
  });

  it("a removed base is a warning that says so", () => {
    const change = find(breaking(part(": I {}"), part("{}")), { type: "member-removed", symbol: "N.P" });
    expect(change?.severity).toBe("warning");
    expect(change?.description).toContain("partial type");
  });

  it("a type that is partial only on the new side is treated the same", () => {
    expect(find(breaking(ns("public class P { public void M() {} }"), part("{ }")), { type: "member-removed", symbol: "N.P.M" })?.severity).toBe("warning");
  });

  it("a type no longer partial has no other part: its removals stay errors", () => {
    const old = part("{ public void A() {} public void B() {} }");
    expect(find(breaking(old, ns("public class P { public void A() {} }")), { type: "member-removed", symbol: "N.P.B" })?.severity).toBe("error");
    expect(find(breaking(part(": I {}"), ns("public class P {}")), { type: "member-removed", symbol: "N.P" })?.severity).toBe("error");
  });

  it("an added member stays what it was, and a non-partial removal stays an error", () => {
    expect(infos(part("{ }"), part("{ public void M() {} }")).join("\n")).toContain("Member");
    expect(find(breaking(ns("public class P { public void M() {} }"), ns("public class P { }")), { type: "member-removed", symbol: "N.P.M" })?.severity).toBe("error");
  });
});

describe("a base written simply on one side and qualified on the other", () => {
  const LIST = "System.Collections.Generic";
  const using = `using ${LIST};\n`;
  const derived = (base: string, usings = ""): string => ns(`public class D : ${base} {}`, usings);

  it("is the same base (both directions)", () => {
    expect(compare(derived("List<int>", using), derived(`${LIST}.List<int>`))).toEqual([]);
    expect(compare(derived(`${LIST}.List<int>`), derived("List<int>", using))).toEqual([]);
  });

  it("is still a removal when the other base is a different type", () => {
    expect(find(breaking(derived("List<int>", using), derived(`${LIST}.List<string>`)), { type: "member-removed", severity: "error" })).toBeDefined();
    expect(find(breaking(derived("List<int>", using), derived("Other<int>")), { type: "member-removed", severity: "error" })).toBeDefined();
  });

  it("is still a removal when two imports could both supply the name", () => {
    const old = ns("public class D : Base {}", "using A;\nusing B;\n");
    expect(find(breaking(old, ns("public class D : A.Base, B.Base {}")), { type: "member-removed", severity: "error" })).toBeDefined();
  });

  it("is still a removal when the namespace is not imported", () => {
    expect(find(breaking(derived("List<int>"), derived(`${LIST}.List<int>`)), { type: "member-removed", severity: "error" })).toBeDefined();
  });

  it("is still a removal when a type of the file shadows the imported name", () => {
    const local = (base: string, usings = ""): string => ns(`public class X {}\npublic class C : ${base} {}`, usings);
    expect(find(breaking(local("X", "using A;\n"), local("A.X")), { type: "member-removed", symbol: "N.C", severity: "error" })).toBeDefined();
    expect(find(breaking(local("A.X"), local("X", "using A;\n")), { type: "member-removed", symbol: "N.C", severity: "error" })).toBeDefined();
    const generic = (base: string, usings = ""): string => ns(`public class List<T> {}\npublic class D : ${base} {}`, usings);
    expect(find(breaking(generic("List<int>", using), generic(`${LIST}.List<int>`)), { type: "member-removed", severity: "error" })).toBeDefined();
  });

  it("ignores an alias and a static using", () => {
    const aliased = `using L = ${LIST};\nusing static ${LIST}.Foo;\n`;
    expect(find(breaking(derived("List<int>", aliased), derived(`${LIST}.List<int>`)), { type: "member-removed" })).toBeDefined();
  });
});

describe("wording", () => {
  it("an enum underlying type change names both types, and stays an error", () => {
    const change = find(breaking(ns("public enum E : byte { A }"), ns("public enum E : int { A }")), { type: "member-removed", severity: "error", symbol: "N.E" });
    expect(change?.description).toContain("underlying type changed byte -> int");
    expect(change?.description).not.toContain("derives");
    expect(find(breaking(ns("public enum E { A }"), ns("public enum E : long { A }")), { type: "member-removed" })?.description).toContain("int -> long");
    expect(compare(ns("public enum E { A }"), ns("public enum E : int { A }"))).toEqual([]);
  });

  it("a removed generic base shows the type parameter names, never !0", () => {
    const old = ns("public class B<X> {} public class D<T> : B<T> {}");
    const change = find(breaking(old, ns("public class B<X> {} public class D<T> {}")), { type: "member-removed", symbol: "N.D" });
    expect(change?.description).toContain("B<T>");
    expect(change?.oldValue).toBe("B<T>");
    expect(JSON.stringify(change)).not.toContain("!0");
    const added = infos(ns("public class B<X> {} public class D<T> {}"), old).join("\n");
    expect(added).toContain("B<T>");
  });

  it("a nested type shows the outer type parameter names", () => {
    const old = ns("public class B<X> {} public class O<T> { public class D : B<T> {} }");
    expect(find(breaking(old, ns("public class B<X> {} public class O<T> { public class D {} }")), { type: "member-removed", symbol: "N.O.D" })?.description).toContain("B<T>");
  });
});

describe("the workspace root reaches the C# limit messages (spec 5.5)", () => {
  const ROOT = path.resolve("/ws-root");
  const FILE = path.join(ROOT, "src", "Big.cs");
  const HUGE = "x".repeat(1_048_577);

  it("SignatureAnalyzer names the workspace-relative path", () => {
    expect(() => new SignatureAnalyzer(ROOT).analyzeBreakingChanges(FILE, HUGE, "class A {}")).toThrow(/in src\/Big\.cs$/);
    expect(() => new SignatureAnalyzer(ROOT).analyzeBreakingChanges(FILE, "class A {}", "class A {}", "s".repeat(501))).toThrow(/symbolName length.* in src\/Big\.cs$/);
  });

  it("without a root only the basename is named, never an absolute path", () => {
    expect(() => new SignatureAnalyzer().analyzeBreakingChanges(FILE, HUGE, "class A {}")).toThrow(/in Big\.cs$/);
  });

  it("ReviewGateAnalyzer builds its comparator with the workspace root", () => {
    const gate = new ReviewGateAnalyzer(ROOT) as unknown as { breakingChanges(file: string, a: string, b: string): unknown };
    expect(() => gate.breakingChanges(FILE, HUGE, "class A {}")).toThrow(/in src\/Big\.cs$/);
  });
});
