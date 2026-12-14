import { describe, expect, it } from "vitest";
import { breaking, compare, find, infos, inClass, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const ERROR_NOTE = /syntax error\(s\) in code outside the public surface/;

describe("a member whose code the grammar could not read keeps its shape (#919 review 1)", () => {
  const quiet: Array<[string, string, string]> = [
    ["expression-bodied property", "public int P => 1;", "public int P => ;"],
    ["expression-bodied property of another type", "public long P => 1;", "public long P => ;"],
    ["default value of a parameter", "public void M(int a = 1) {}", "public void M(int a = ) {}"],
  ];

  it.each(quiet)("%s: no change, only a note", (_name, old, now) => {
    expect(breaking(inClass(old), inClass(now))).toEqual([]);
    expect(infos(inClass(old), inClass(now)).some((line) => ERROR_NOTE.test(line))).toBe(true);
    expect(breaking(inClass(now), inClass(old))).toEqual([]);
  });

  it("the read of the broken property is still a property: a real type change is reported once, with no lost accessor", () => {
    const changes = breaking(inClass("public int P => 1;"), inClass("public long P => ;"));
    expect(changes.map((change) => change.type)).toEqual(["member-type-changed"]);
  });

  it("an enum initializer the grammar cannot finish is a note about its value, not a refusal", () => {
    const result = compare(inClass("public enum E { A = 1, B = 2 }"), inClass("public enum E { A = 1, B = 2 + }"));
    expect(result.flatMap((r) => r.breakingChanges)).toEqual([]);
    expect(result.flatMap((r) => r.nonBreakingChanges)).toContain("Not compared: enum value of N.C.E.B");
  });

  it("an unfinished enum initializer is code: counted in the syntax note, the member kept", () => {
    const result = compare(inClass("public enum E { A = 1 }"), inClass("public enum E { A = 1 + (2 }"));
    expect(result.flatMap((r) => r.breakingChanges)).toEqual([]);
    expect(result.flatMap((r) => r.nonBreakingChanges).some((line) => ERROR_NOTE.test(line))).toBe(true);
  });

  it("an enum initializer that swallowed the next member is still refused", () => {
    expect(() => compare(inClass("public enum E { A, B }"), inClass("public enum E { A = ) , B }"))).toThrow(/^C# syntax error in new content/);
  });
});

describe("using aliases", () => {
  const same: Array<[string, string, string]> = [
    ["a file-level alias", "using S = System.String;\nnamespace N;\npublic class C { public S M() => default; }", "namespace N;\npublic class C { public string M() => default; }"],
    ["a namespace-level alias to a generic type", "namespace N { using L = System.Collections.Generic.List<int>; public class C { public void M(L a) {} } }", "namespace N { public class C { public void M(System.Collections.Generic.List<int> a) {} } }"],
    ["a qualified name is not an alias use", "using S = System.String;\nnamespace N;\npublic class C { public X.S M() => default; }", "namespace N;\npublic class C { public X.S M() => default; }"],
  ];

  it.each(same)("%s is resolved on both sides", (_name, old, now) => {
    expect(breaking(old, now)).toEqual([]);
    expect(breaking(now, old)).toEqual([]);
  });

  it("a type written through an alias still differs from another type", () => {
    const old = "using S = System.String;\nnamespace N;\npublic class C { public S M() => default; }";
    const now = "namespace N;\npublic class C { public int M() => default; }";
    expect(find(breaking(old, now), { type: "return-type-changed", severity: "error" })).toBeDefined();
  });

  it("an alias declared with two targets cannot be resolved: a warning, never an error", () => {
    const old = "namespace A { using S = System.String; public class C { public S M() => default; } }\nnamespace B { using S = System.Int32; public class D {} }";
    const now = "namespace A { public class C { public string M() => default; } }\nnamespace B { public class D {} }";
    const changes = breaking(old, now);
    expect(changes.every((change) => change.severity === "warning")).toBe(true);
    expect(changes.length).toBeGreaterThan(0);
  });

  it("an alias inside an inactive #if region is ignored", () => {
    const old = "namespace N;\n#if NEVER\nusing S = System.Int32;\n#endif\npublic class C { public S M() => default; }";
    const now = "namespace N;\npublic class C { public S M() => default; }";
    expect(breaking(old, now)).toEqual([]);
  });

  it("an alias target as long as a type, used many times, is a limit error and not a huge text", () => {
    const target = "N.".repeat(1_900) + "T";
    const uses = Array.from({ length: 40 }, () => "S").join(", ");
    const source = `using S = ${target};\npublic class C { public void M(System.Func<${uses}> a) {} }`;
    expect(() => compare(source, source)).toThrow(/type text length/);
  });
});

describe("nullable annotations are one rule everywhere", () => {
  const cases: Array<[string, string, string, "error" | "warning"]> = [
    ["reference return type", "public string M() => \"\";", "public string? M() => \"\";", "warning"],
    ["reference parameter", "public void M(string a) {}", "public void M(string? a) {}", "warning"],
    ["value return type", "public int M() => 1;", "public int? M() => 1;", "error"],
    ["value parameter", "public void M(int a) {}", "public void M(int? a) {}", "error"],
    ["tuple parameter", "public void M((int, int) a) {}", "public void M((int, int)? a) {}", "error"],
    ["DateTime property", "public System.DateTime P { get; }", "public System.DateTime? P { get; }", "error"],
    ["removed annotation of a value type", "public int? M() => 1;", "public int M() => 1;", "error"],
    ["removed annotation of a reference type", "public string? M() => \"\";", "public string M() => \"\";", "warning"],
  ];

  it.each(cases)("%s", (_name, old, now, severity) => {
    const changes = breaking(inClass(old), inClass(now));
    expect(changes).toHaveLength(1);
    expect(changes[0].severity).toBe(severity);
  });

  it("a struct and an enum of the file are value types, a class is not", () => {
    const decl = "public struct S {} public enum K { A } public class R {}";
    const change = (type: string) => breaking(`${decl}\npublic class C { public ${type} M() => default; }`, `${decl}\npublic class C { public ${type}? M() => default; }`)[0];
    expect(change("S").severity).toBe("error");
    expect(change("K").severity).toBe("error");
    expect(change("R").severity).toBe("warning");
  });
});

describe("abstract members added to an extensible class", () => {
  const abstractClass = (body: string) => inClass(body, "public abstract class C");

  it.each(["public abstract void Z();", "protected abstract int Z { get; }"])("%s is a breaking addition", (member) => {
    const changes = breaking(abstractClass("public void A() {}"), abstractClass(`public void A() {}\n${member}`));
    expect(find(changes, { type: "member-added", severity: "error", symbol: "N.C.Z" })).toBeDefined();
  });

  it("a virtual or concrete member is not", () => {
    expect(breaking(abstractClass(""), abstractClass("public virtual void Z() {}\npublic void Y() {}"))).toEqual([]);
  });

  it.each(["internal abstract void Z();", "private protected abstract void Z();"])("%s cannot be implemented outside the assembly: an error", (member) => {
    const change = find(breaking(abstractClass(""), abstractClass(member)), { type: "member-added", severity: "error", symbol: "N.C.Z" });
    expect(change?.description).toContain("abstract member not accessible outside the assembly: derived types cannot implement it");
  });

  it("protected internal stays the plain abstract addition", () => {
    const change = find(breaking(abstractClass(""), abstractClass("protected internal abstract void Z();")), { type: "member-added", severity: "error", symbol: "N.C.Z" });
    expect(change?.description).toContain("derived types stop compiling");
  });

  it("an internal abstract member of a class nobody can derive from is silent", () => {
    const sealedByCtor = (body: string) => inClass(`internal C() {}\n${body}`, "public abstract class C");
    expect(breaking(sealedByCtor(""), sealedByCtor("internal abstract void Z();"))).toEqual([]);
  });
});

describe("enum values", () => {
  const enumOf = (body: string) => inClass(`public enum E { ${body} }`);
  const changed = (old: string, now: string) => breaking(enumOf(old), enumOf(now)).filter((change) => change.type === "member-type-changed");

  it("reordering shifts the implicit values", () => {
    expect(changed("A, B, C", "A, C, B").map((change) => change.symbolName)).toEqual(["N.C.E.B", "N.C.E.C"]);
  });

  it("inserting a member before others shifts them", () => {
    const changes = changed("A, B, C", "A, X, B, C");
    expect(changes.map((change) => [change.symbolName, change.oldValue, change.newValue])).toEqual([["N.C.E.B", "1", "2"], ["N.C.E.C", "2", "3"]]);
  });

  it("an implicit value equals the same explicit one, in decimal, hex and with separators", () => {
    expect(changed("A, B, C", "A = 0, B = 1, C = 2")).toEqual([]);
    expect(changed("A = 16, B", "A = 0x10, B = 0x11L")).toEqual([]);
    expect(changed("A = 1_000", "A = 1000")).toEqual([]);
    expect(changed("A = -1, B", "A = -1, B = 0")).toEqual([]);
    expect(changed("A = 0b11", "A = 3")).toEqual([]);
  });

  it("appending a member does not change the others", () => {
    expect(changed("A, B", "A, B, C")).toEqual([]);
  });

  it("a computed initializer is a note, never an error, and so are the implicit values after it", () => {
    const result = compare(enumOf("A = 1 << 2, B"), enumOf("A = 1 << 3, B"));
    expect(result.flatMap((r) => r.breakingChanges)).toEqual([]);
    const notes = result.flatMap((r) => r.nonBreakingChanges).filter((line) => line.startsWith("Not compared: enum value of"));
    expect(notes).toEqual(["Not compared: enum value of N.C.E.A", "Not compared: enum value of N.C.E.B"]);
  });

  it("the same computed initializer on both sides is quiet", () => {
    expect(compare(enumOf("A = 1 << 2, B = 1 << 3"), enumOf("A = 1 << 2, B = 1 << 3"))).toEqual([]);
  });

  it("a literal after a computed one is known again", () => {
    expect(changed("A = X.Y, B = 5, C", "A = X.Z, B = 5, C")).toEqual([]);
    expect(changed("A = X.Y, B = 5, C", "A = X.Y, B = 6, C").map((change) => change.symbolName)).toEqual(["N.C.E.B", "N.C.E.C"]);
  });

  it("a number too long to be a literal is a note", () => {
    const huge = "9".repeat(60);
    const result = compare(enumOf(`A = ${huge}`), enumOf(`A = ${huge}8`));
    expect(result.flatMap((r) => r.breakingChanges)).toEqual([]);
  });
});

describe("const", () => {
  const field = (text: string) => inClass(text);

  it("a changed value is breaking", () => {
    const changes = breaking(field("public const int K = 1;"), field("public const int K = 2;"));
    expect(find(changes, { type: "member-type-changed", severity: "error", symbol: "N.C.K", oldValue: "1", newValue: "2" })).toBeDefined();
  });

  it("the same value written differently is quiet; a string keeps its spaces", () => {
    expect(breaking(field("public const int K = 1+2;"), field("public const int K = 1 + 2; // c"))).toEqual([]);
    expect(breaking(field("public const string K = \"a b\";"), field("public const string K = \"ab\";"))).toHaveLength(1);
  });

  it("const -> static readonly is breaking, static readonly -> const is not", () => {
    const changes = breaking(field("public const int K = 1;"), field("public static readonly int K = 1;"));
    expect(find(changes, { type: "modifier-changed", severity: "error", description: "const removed" })).toBeDefined();
    expect(breaking(field("public static readonly int K = 1;"), field("public const int K = 1;"))).toEqual([]);
    expect(infos(field("public static readonly int K = 1;"), field("public const int K = 1;")).join()).toContain("const added");
  });

  it("two constants of one declaration are compared one by one", () => {
    const changes = breaking(field("public const int A = 1, B = 2;"), field("public const int A = 1, B = 3;"));
    expect(changes.map((change) => change.symbolName)).toEqual(["N.C.B"]);
  });

  it("a constant whose initializer is unreadable is not an error", () => {
    expect(breaking(field("public const int K = 1;"), field("public const int K = ;"))).toHaveLength(1);
    expect(breaking(field("public const int K = ;"), field("public const int K = ;"))).toEqual([]);
  });

  it("a long text constant is compared by digest, never refused", () => {
    const text = (letter: string) => `public const string K = "${letter.repeat(20_000)}";`;
    expect(breaking(field(text("a")), field(text("a")))).toEqual([]);
    expect(breaking(field(text("a")), field(text("b")))).toHaveLength(1);
    expect(breaking(field(text("a")), field(text("b")))[0].oldValue).toMatch(/^#[0-9a-f]{16} \(\d+ chars\)$/);
  });

  it("a non-const field value is not compared", () => {
    expect(breaking(field("public static readonly int K = 1;"), field("public static readonly int K = 2;"))).toEqual([]);
  });
});

describe("base list", () => {
  const type = (header: string) => `namespace N;\npublic interface I {} public interface J {} public class B {}\n${header} {}\n`;

  it("a removed base class or interface is breaking, an added one is not", () => {
    const changes = breaking(type("public class C : B, I"), type("public class C : B"));
    expect(find(changes, { type: "member-removed", severity: "error", symbol: "N.C", oldValue: "I" })).toBeDefined();
    expect(breaking(type("public class C : B"), type("public class C : B, I"))).toEqual([]);
    expect(infos(type("public class C : B"), type("public class C : B, I")).join()).toContain("now derives from or implements I");
  });

  it("order does not matter; a base class replaced by another is a removal", () => {
    expect(breaking(type("public class C : B, I, J"), type("public class C : J, I, B"))).toEqual([]);
    expect(breaking(type("public class C : B"), type("public class C : I"))).toHaveLength(1);
  });

  it("generic bases compare with their type parameters renamed by position", () => {
    const generic = (name: string) => `public interface G<T> {}\npublic class C<${name}> : G<${name}> {}`;
    expect(breaking(generic("T"), generic("U"))).toEqual([]);
  });

  it("aliases and primary-constructor arguments do not change a base", () => {
    expect(breaking("using S = System.IDisposable;\npublic class C : S {}", "public class C : System.IDisposable {}")).toEqual([]);
    expect(breaking("public class B { public B(int a) {} }\npublic record R(int a) : B(a);", "public class B { public B(int a) {} }\npublic record R(int a) : B(1);")).toEqual([]);
  });

  it("an enum without a base list is `int`", () => {
    expect(breaking(inClass("public enum E { A }"), inClass("public enum E : int { A }"))).toEqual([]);
    expect(find(breaking(inClass("public enum E : byte { A }"), inClass("public enum E { A }")), { type: "member-removed", oldValue: "byte" })).toBeDefined();
  });

  it("partial parts union their bases", () => {
    const parts = "public partial class C : I {}\npublic partial class C : J {}";
    const old = "namespace N;\npublic interface I {} public interface J {}\npublic class C : I, J {}\n";
    expect(breaking(old, `namespace N;\npublic interface I {} public interface J {}\n${parts}`)).toEqual([]);
  });

  it("65 bases are a limit error, 64 pass", () => {
    const list = (count: number) => Array.from({ length: count }, (_, i) => `I${i}`).join(", ");
    expect(() => compare(`public class C : ${list(64)} {}`, "public class C {}")).not.toThrow();
    expect(() => compare(`public class C : ${list(65)} {}`, "public class C {}")).toThrow(/bases per type \(65 > 64\)/);
  });
});
