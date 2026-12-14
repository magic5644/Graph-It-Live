import { describe, expect, it } from "vitest";
import { breaking, compare, infos, inClass, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const GOOD = inClass("public void M(int a) {}\npublic void K() {}");
const wrap = (members: string) => inClass(members);

/** The refusal of `source` as the old side and as the new side: the message names the side, the file and a line, never node text. */
function refusals(source: string): [string, string] {
  const message = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return (error as Error).message;
    }
    return "no refusal";
  };
  return [message(() => compare(source, GOOD)), message(() => compare(GOOD, source))];
}

describe("scoped refusal of syntax errors (5.2)", () => {
  const refused: Array<[string, string, "public declaration header" | "type or namespace level"]> = [
    ["(a) error in a public method's parameter list", wrap("public void M(int a, ) {}"), "public declaration header"],
    ["(a) error in a public declaration's modifiers", wrap("public publc void M() {}"), "public declaration header"],
    ["(a) error in a public field declaration", wrap("public int ] F;"), "public declaration header"],
    ["(b) error directly in a type body", wrap(") public void M() {}"), "type or namespace level"],
    ["(b) error directly in an enum body", wrap("public enum E { A, , B }"), "type or namespace level"],
    ["(c) an error that parents declarations", "namespace N { class A { void M() { if (x { } } class D { Target t; } }", "type or namespace level"],
    ["a block never closed swallows the declarations after it", "{ public class A { public void M() {} }", "type or namespace level"],
  ];

  it.each(refused)("%s: refused on the old side and on the new side", (_name, source, where) => {
    const [old, now] = refusals(source);
    expect(old).toMatch(new RegExp(`^C# syntax error in old content of Api\\.cs at line \\d+: ${where}$`));
    expect(now).toMatch(new RegExp(`^C# syntax error in new content of Api\\.cs at line \\d+: ${where}$`));
  });

  it("a refusal names the first error line", () => {
    const [old] = refusals("namespace N;\n\npublic class C\n{\n    public void M(int a, ) {}\n}\n");
    expect(old).toContain("at line 5");
  });

  it("garbage `{` is a refusal", () => {
    expect(() => compare("{", GOOD)).toThrow(/^C# syntax error in old content/);
  });

  const compared: Array<[string, string]> = [
    ["errors inside a public method body", wrap("public void M(int a) { x y z; ) ( }\npublic void K() {}")],
    ["an error inside a private method body", wrap("private void M() { int x = ; }\npublic void M(int a) {}\npublic void K() {}")],
    ["an error in a field initializer", wrap("public int F = ;\npublic void M(int a) {}\npublic void K() {}")],
    ["an error in the header of a private method", wrap("private void P(int a, ) {}\npublic void M(int a) {}\npublic void K() {}")],
    ["an error in an expression body", wrap("public int P => x y z ) (;\npublic void M(int a) {}\npublic void K() {}")],
    // tree-sitter recovers `n +;` with a hidden MISSING token the cursor never visits (#920 E2E found it silent).
    ["a hidden missing token in a public method body", wrap("public void M(int a) { return a +; }\npublic void K() {}")],
  ];

  it.each(compared)("%s: compared, with a note naming the count, the side and the first line", (_name, source) => {
    const note = infos(source, GOOD).find((line) => line.includes("syntax error"));
    expect(note).toMatch(/^Not compared: \d+ syntax error\(s\) in code outside the public surface \(method bodies, initializers, non-public declarations\) \(first at line \d+ in old content\); only declarations were compared$/);
    expect(infos(GOOD, source).join()).toContain("in new content");
  });

  it("an error in a body does not hide a really removed overload", () => {
    const old = wrap("public void M(int a) { x y z; ) ( }\npublic void M(string s) {}");
    const now = wrap("public void M(int a) { x y z; ) ( }");
    const results = compare(old, now);
    expect(results.flatMap((r) => r.breakingChanges).map((c) => [c.type, c.oldValue])).toEqual([["member-removed", "M(string)"]]);
    expect(results.flatMap((r) => r.nonBreakingChanges).join()).toContain("syntax error(s)");
  });

  it("a refusal and a note never carry node text", () => {
    const secret = "SECRET_TOKEN_IN_BODY";
    const [old] = refusals(wrap(`public void M(int ${secret}, ) {}`));
    expect(old).not.toContain(secret);
    expect(infos(wrap(`public void M(int a) { ${secret} y z; ) ( }`), GOOD).join()).not.toContain(secret);
  });

  it("a conditional-compilation split that blanking does not repair is a refusal that says where", () => {
    const split = "namespace N;\npublic class C\n#if !X\n  , IFoo\n#endif\n{ public void M() {} }\n";
    expect(() => compare(split, split)).toThrow(/at line 4: public declaration header/);
  });

  it("a deep run of `{` is refused without a stack overflow", () => {
    expect(() => compare("{".repeat(100_000), GOOD)).toThrow(/C# (syntax error|analysis limit exceeded)/);
  }, 20_000);
});

describe("notes (3.7): what was not compared is never silent", () => {
  it("inactive #if regions are counted", () => {
    const source = wrap("public void M() {}\n#if A\npublic void X() {}\n#endif\n#if B\npublic void Y() {}\n#else\npublic void Z() {}\n#endif");
    expect(infos(source, source)).toEqual(["Not compared: 2 conditional-compilation (#if) region(s); only code that is active when no symbols are defined was compared"]);
  });

  it("the #else branch of an inactive #if is active and compared", () => {
    const old = wrap("#if A\npublic void X() {}\n#else\npublic void Z() {}\n#endif");
    const changes = breaking(old, wrap(""));
    expect(changes.map((c) => c.symbolName)).toEqual(["N.C.Z"]);
  });

  it("notes of both sides are listed once each, on the first result", () => {
    const results = compare(wrap("public void M() {}\n#if A\n#endif"), wrap("#if A\n#endif"));
    expect(results[0].nonBreakingChanges.filter((line) => line.startsWith("Not compared: "))).toHaveLength(1);
  });

  it("a file with notes and no change gives one result named after the file", () => {
    const source = wrap("#if A\n#endif");
    expect(compare(source, source, undefined, "dir/Thing.cs")).toEqual([
      { symbolName: "Thing.cs", hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: expect.arrayContaining([expect.stringContaining("conditional-compilation")]) },
    ]);
  });

  it("a symbol filter keeps the notes of the file", () => {
    const old = wrap("public void M() {}\npublic void K() {}\n#if A\n#endif");
    const now = wrap("public void K() {}\n#if A\n#endif");
    const filtered = compare(old, now, "N.C.K");
    expect(filtered.flatMap((r) => r.nonBreakingChanges).join()).toContain("conditional-compilation");
    expect(filtered.flatMap((r) => r.breakingChanges)).toEqual([]);
  });
});

describe("symbolName filter", () => {
  const old = wrap("public void M() {}\npublic void K() {}");
  const now = wrap("public void K() {}");

  it("matches a full name, a type name and a member name", () => {
    for (const name of ["N.C.M", "C.M", "M", "N.C", "C"]) {
      expect(compare(old, now, name).flatMap((r) => r.breakingChanges).map((c) => c.symbolName)).toEqual(["N.C.M"]);
    }
  });

  it("an unknown name is an error with close names, never an empty success", () => {
    expect(() => compare(old, now, "N.C.Mx")).toThrow(/Symbol 'N\.C\.Mx' not found.*Did you mean: N\.C\.M/);
  });

  it("a symbol only the new file declares is new, not an error", () => {
    expect(compare(old, wrap("public void M() {}\npublic void K() {}\npublic void Fresh() {}"), "Fresh")[0].nonBreakingChanges.join()).toContain("Fresh");
  });
});
