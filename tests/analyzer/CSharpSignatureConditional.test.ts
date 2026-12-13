import { afterEach, describe, expect, it, vi } from "vitest";
import { Parser } from "web-tree-sitter";
import { readCSharpApi } from "@/analyzer/utils/csharpSignatures";
import { breaking, compare, infos, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();
afterEach(() => vi.restoreAllMocks());

const NOTE = "Not compared: 1 conditional-compilation (#if) region(s); only code that is active when no symbols are defined was compared";
const GOOD = "namespace N;\npublic class C { public void M() {} }\n";
const split = (inactive: string, active: string, eol = "\n") =>
  ["namespace N;", "public class C", "#if X", inactive, "#else", active, "#endif", "{ public void M() {} }", ""].join(eol);

describe("a refusal is retried once with the #if directives and inactive branches blanked", () => {
  it("an inactive branch that splits a type header no longer refuses, and the note stays", () => {
    const source = split("  : IFoo", "  : IBar");
    expect(compare(source, source)[0].nonBreakingChanges).toEqual([NOTE]);
    expect(breaking(source, source)).toEqual([]);
  });

  it("the active branch is the one compared", () => {
    const old = split("  : IFoo", "");
    const now = "namespace N;\npublic class C { }\n";
    expect(breaking(old, now).map((c) => [c.type, c.symbolName])).toEqual([["member-removed", "N.C.M"]]);
  });

  it("an active `#if !X` split is rescued without a note", () => {
    const source = "namespace N;\npublic class C\n#if !X\n  : IFoo\n#endif\n{ public void M() {} }\n";
    expect(infos(source, source)).toEqual([]);
  });

  it("still refuses, at the original line, when blanking does not help (LF and CRLF)", () => {
    for (const eol of ["\n", "\r\n"]) {
      const source = split("  : IFoo", "  : IBar", eol).replace("public void M()", "public void M(int a, )");
      expect(() => compare(source, GOOD)).toThrow(/old content of Api\.cs at line 8: public declaration header/);
    }
  });

  it("a file without directives is parsed once", () => {
    const parse = vi.spyOn(Parser.prototype, "parse");
    expect(() => compare("namespace N;\npublic class C { public void M(int a, ) {} }", GOOD)).toThrow(/syntax error/);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("a clean file with directives is parsed once", () => {
    const parse = vi.spyOn(Parser.prototype, "parse");
    readCSharpApi("namespace N;\npublic class C {\n#if X\n public int A;\n#endif\n}", "A.cs");
    expect(parse).toHaveBeenCalledTimes(1);
  });

  it("the second parse has the same limits: a failure there is thrown, not swallowed", () => {
    const real = Parser.prototype.parse;
    let calls = 0;
    vi.spyOn(Parser.prototype, "parse").mockImplementation(function (this: Parser, ...args: Parameters<Parser["parse"]>) {
      return ++calls === 2 ? null : real.apply(this, args);
    });
    expect(() => readCSharpApi(split("  : IFoo", "  : IBar"), "Api.cs")).toThrow("C# parser returned no tree for new content of Api.cs");
    expect(calls).toBe(2);
  });

  it("the source size cap is checked before either parse", () => {
    const parse = vi.spyOn(Parser.prototype, "parse");
    expect(() => readCSharpApi(`${split("  : IFoo", "  : IBar")}${" ".repeat(1_048_577)}`, "Api.cs")).toThrow(/source size/);
    expect(parse).not.toHaveBeenCalled();
  });
});

describe("the implicit parameterless constructor", () => {
  const ctors = (source: string, key = "N.C") =>
    readCSharpApi(source, "A.cs").types.find((type) => type.key === key)?.members.filter((member) => member.kind === "constructor") ?? [];
  const cls = (header: string, body = "") => `namespace N;\n${header}\n{ ${body} }\n`;

  it("a class without constructor has a public one", () => {
    const [ctor, ...rest] = ctors(cls("public class C"));
    expect(rest).toEqual([]);
    expect(ctor).toMatchObject({ identity: ".ctor()", accessibility: "public", params: [] });
  });

  it("an abstract class has a protected one", () => {
    expect(ctors(cls("public abstract class C")).map((c) => c.accessibility)).toEqual(["protected"]);
  });

  it.each([
    ["a static class", cls("public static class C")],
    ["a record", cls("public record C")],
    ["a primary-constructor record", "namespace N;\npublic record C(int A);\n"],
    ["an interface", cls("public interface C")],
    ["an enum", cls("public enum C")],
  ])("%s has none of its own", (_name, source) => {
    expect(ctors(source).filter((c) => c.params.length === 0 && c.line > 0 && c.identity === ".ctor()" && !source.includes("(int A)"))).toEqual([]);
  });

  it("a class with an explicit constructor (even private) has no implicit one", () => {
    expect(ctors(cls("public class C", "private C(int a) {}")).map((c) => c.identity)).toEqual([".ctor(int)"]);
    expect(ctors(cls("public class C", "public C() {}")).map((c) => c.identity)).toEqual([".ctor()"]);
  });

  it("a static constructor is not an instance constructor", () => {
    expect(ctors(cls("public class C", "static C() {}")).map((c) => c.identity)).toEqual([".ctor()"]);
  });

  it("a primary-constructor class has only its primary constructor", () => {
    expect(ctors("namespace N;\npublic class C(int a) {}\n").map((c) => c.identity)).toEqual([".ctor(int)"]);
  });

  it("a struct keeps its parameterless constructor next to explicit ones, and does not repeat an explicit one", () => {
    expect(ctors(cls("public struct C", "public C(int a) {}")).map((c) => c.identity).toSorted()).toEqual([".ctor()", ".ctor(int)"]);
    expect(ctors(cls("public struct C", "public C() {}")).map((c) => c.identity)).toEqual([".ctor()"]);
  });

  it("a nested class without constructor has one, with its own reach", () => {
    const api = readCSharpApi(cls("public class C", "private class D {} public class E {}"), "A.cs");
    expect(api.types.map((t) => [t.key, t.members.filter((m) => m.kind === "constructor").map((m) => m.accessibility)])).toEqual([
      ["N.C", ["public"]], ["N.C.D", ["private"]], ["N.C.E", ["public"]],
    ]);
  });

  it("adding the first explicit constructor removes the implicit one: breaking", () => {
    const found = breaking(cls("public class C"), cls("public class C", "public C(int a) {}"));
    expect(found.map((c) => [c.type, c.symbolName, c.severity, c.oldValue])).toEqual([["member-removed", "N.C..ctor", "error", ".ctor()"]]);
  });

  it("removing the last constructor adds the implicit one, which is not a rename of it", () => {
    expect(breaking(cls("public class C", "public C(int a) {}"), cls("public class C")).map((c) => [c.type, c.oldValue])).toEqual([["member-removed", ".ctor(int)"]]);
    expect(breaking(cls("public class C", "private C(int a) {}"), cls("public class C"))).toEqual([]);
    expect(infos(cls("public class C", "public C(int a) {}"), cls("public class C")).join()).toContain(".ctor()");
  });

  it("an internal class's implicit constructor is off the surface", () => {
    expect(breaking(cls("internal class C"), cls("internal class C", "public C(int a) {}"))).toEqual([]);
  });

  it("an abstract class's constructor becoming explicit and parameterised removes the implicit one", () => {
    expect(breaking(cls("public abstract class C"), cls("public abstract class C", "protected C(int a) {}")).map((c) => c.type)).toEqual(["member-removed"]);
    expect(breaking(cls("public abstract class C", "protected C() {}"), cls("public abstract class C"))).toEqual([]);
  });

  it("does not count toward the declaration cap", () => {
    const fields = Array.from({ length: 9_999 }, (_, i) => `public int F${i};`).join("\n");
    expect(readCSharpApi(cls("public class C", fields), "A.cs").types[0].members).toHaveLength(10_000);
  });
});
