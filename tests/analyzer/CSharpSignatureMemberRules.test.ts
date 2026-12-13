import { describe, expect, it } from "vitest";
import { breaking, compare, find, inClass, inInterface, infos, type Expected, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

interface Row {
  id: string;
  old: string;
  now: string;
  want: Expected;
  header?: string;
}

const run = ({ old, now, header }: Row) => {
  const wrap = (body: string) => (header === "interface" ? inInterface(body) : inClass(body, header ?? "public class C"));
  return breaking(wrap(old), wrap(now));
};

describe("member rows of the C# comparison (3.5 M1-M12, E1-E3, P1)", () => {
  const rows: Row[] = [
    { id: "M1 method removed", old: "public void M() {}", now: "", want: { type: "member-removed", severity: "error", symbol: "N.C.M", description: "Member M() removed (or renamed)", oldValue: "M()" } },
    { id: "M1 property removed", old: "public int P { get; set; }", now: "", want: { type: "member-removed", symbol: "N.C.P" } },
    { id: "M1 field removed", old: "public int F;", now: "", want: { type: "member-removed", symbol: "N.C.F" } },
    { id: "M1 event removed", old: "public event System.Action E;", now: "", want: { type: "member-removed", symbol: "N.C.E" } },
    { id: "M1 protected member removed", old: "protected void M() {}", now: "", want: { type: "member-removed", symbol: "N.C.M" } },
    { id: "M1 constructor removed", old: "public C(int a) {}", now: "", want: { type: "member-removed", symbol: "N.C..ctor", oldValue: ".ctor(int)" } },
    { id: "M1 last constructor removed leaves the implicit one", old: "public C() {}\npublic C(int a) {}", now: "public C() {}", want: { type: "member-removed", symbol: "N.C..ctor", oldValue: ".ctor(int)" } },
    { id: "M1 operator removed", old: "public static C operator +(C a, C b) => a;", now: "", want: { type: "member-removed", symbol: "N.C.operator +" } },
    { id: "M1 conversion removed", old: "public static implicit operator int(C a) => 1;", now: "", want: { type: "member-removed", symbol: "N.C.implicit operator int" } },
    { id: "M1 indexer removed", old: "public int this[int i] => i;", now: "", want: { type: "member-removed", symbol: "N.C.this[]" } },
    { id: "M2i interface member added without a body", old: "void A();", now: "void A(); void B();", header: "interface", want: { type: "member-added", severity: "error", symbol: "N.C.B" } },
    { id: "M2i static abstract member added", old: "void A();", now: "void A(); static abstract int Z();", header: "interface", want: { type: "member-added", severity: "error", symbol: "N.C.Z" } },
    { id: "M3 public -> internal", old: "public void M() {}", now: "internal void M() {}", want: { type: "visibility-reduced", severity: "error", symbol: "N.C.M", oldValue: "public", newValue: "internal" } },
    { id: "M3 public -> protected", old: "public void M() {}", now: "protected void M() {}", want: { type: "visibility-reduced", newValue: "protected" } },
    { id: "M3 protected -> internal (incomparable)", old: "protected void M() {}", now: "internal void M() {}", want: { type: "visibility-reduced" } },
    { id: "M3 protected internal -> protected", old: "protected internal void M() {}", now: "protected void M() {}", want: { type: "visibility-reduced" } },
    { id: "M3 setter narrowed", old: "public int P { get; set; }", now: "public int P { get; internal set; }", want: { type: "visibility-reduced", symbol: "N.C.P.set" } },
    { id: "M4 static added", old: "public void M() {}", now: "public static void M() {}", want: { type: "modifier-changed", severity: "error", description: "static added" } },
    { id: "M4 static removed", old: "public static void M() {}", now: "public void M() {}", want: { type: "modifier-changed", description: "static removed" } },
    { id: "M5 abstract added", old: "public virtual void M() {}", now: "public abstract void M();", header: "public abstract class C", want: { type: "modifier-changed", description: "abstract added" } },
    { id: "M5 sealed added to an override", old: "public override string ToString() => \"\";", now: "public sealed override string ToString() => \"\";", want: { type: "modifier-changed", description: "sealed added" } },
    { id: "M5 readonly added to a field", old: "public int F;", now: "public readonly int F;", want: { type: "modifier-changed", description: "readonly added" } },
    { id: "M5v virtual removed", old: "public virtual void M() {}", now: "public void M() {}", want: { type: "modifier-changed", severity: "error", description: "virtual removed" } },
    { id: "M5o override removed", old: "public override string ToString() => \"\";", now: "public new string ToString() => \"\";", want: { type: "modifier-changed", severity: "warning", description: "override removed" } },
    { id: "M5q required added", old: "public string P { get; set; }", now: "public required string P { get; set; }", want: { type: "modifier-changed", description: "required added" } },
    { id: "M5g method constraint added", old: "public void M<T>() {}", now: "public void M<T>() where T : class {}", want: { type: "modifier-changed", severity: "error", symbol: "N.C.M", newValue: "class" } },
    { id: "M5d default body removed", old: "void M() {}", now: "void M();", header: "interface", want: { type: "modifier-changed", description: "default implementation removed" } },
    { id: "M6 required parameter added", old: "public void M(int a) {}", now: "public void M(int a, string b) {}", want: { type: "parameter-added-required", severity: "error", symbol: "N.C.M", newValue: "string" } },
    { id: "M6 constructor parameter added", old: "public C(int a) {}", now: "public C(int a, int b) {}", want: { type: "parameter-added-required", symbol: "N.C..ctor" } },
    { id: "M7 parameter removed", old: "public void M(int a, string b) {}", now: "public void M(int a) {}", want: { type: "parameter-removed", severity: "error", oldValue: "string" } },
    { id: "M7 optional parameter removed carries breaksCallsWithArgs", old: "public void M(int a, string b = null) {}", now: "public void M(int a) {}", want: { type: "parameter-removed" } },
    { id: "M8 parameter type changed", old: "public void M(int a) {}", now: "public void M(long a) {}", want: { type: "parameter-type-changed", severity: "error", oldValue: "int", newValue: "long", description: "M(long): parameter 1 type changed int -> long" } },
    { id: "M8 nullable annotation only is a warning", old: "public void M(string a) {}", now: "public void M(string? a) {}", want: { type: "parameter-type-changed", severity: "warning" } },
    { id: "M8 receiver type changed (position 0)", old: "public static void M(this string s) {}", now: "public static void M(this object s) {}", want: { type: "parameter-type-changed", oldValue: "string", newValue: "object" } },
    { id: "M9 ref -> out", old: "public void M(ref int a) {}", now: "public void M(out int a) { a = 1; }", want: { type: "parameter-modifier-changed", severity: "error" } },
    { id: "M9 ref added", old: "public void M(int a) {}", now: "public void M(ref int a) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M9 in removed", old: "public void M(in int a) {}", now: "public void M(int a) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M9 ref readonly added", old: "public void M(ref int a) {}", now: "public void M(ref readonly int a) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M9 scoped added", old: "public void M(ref int a) {}", now: "public void M(scoped ref int a) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M9 params removed", old: "public void M(params int[] a) {}", now: "public void M(int[] a) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M9 this removed (extension -> instance call)", old: "public static void M(this string s) {}", now: "public static void M(string s) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M9 this added", old: "public static void M(string s) {}", now: "public static void M(this string s) {}", want: { type: "parameter-modifier-changed" } },
    { id: "M10 default removed", old: "public void M(int a = 1) {}", now: "public void M(int a) {}", want: { type: "parameter-optional-to-required", severity: "error" } },
    { id: "M11 return type changed", old: "public int M() => 1;", now: "public long M() => 1;", want: { type: "return-type-changed", severity: "error", oldValue: "int", newValue: "long" } },
    { id: "M11 operator return type", old: "public static int operator +(C a, C b) => 1;", now: "public static long operator +(C a, C b) => 1;", want: { type: "return-type-changed" } },
    { id: "M11 property type", old: "public int P { get; }", now: "public long P { get; }", want: { type: "member-type-changed", symbol: "N.C.P" } },
    { id: "M11 field type", old: "public int F;", now: "public long F;", want: { type: "member-type-changed" } },
    { id: "M11 event type", old: "public event System.Action E;", now: "public event System.Action<int> E;", want: { type: "member-type-changed" } },
    { id: "M11 indexer type", old: "public int this[int i] => i;", now: "public long this[int i] => i;", want: { type: "member-type-changed", symbol: "N.C.this[]" } },
    { id: "M11 delegate return type", old: "public delegate int D(int a);", now: "public delegate long D(int a);", want: { type: "return-type-changed", symbol: "N.C.D.Invoke" } },
    { id: "M12 getter removed", old: "public int P { get; set; }", now: "public int P { set { } }", want: { type: "member-removed", symbol: "N.C.P.get" } },
    { id: "M12 setter removed", old: "public int P { get; set; }", now: "public int P { get; }", want: { type: "member-removed", symbol: "N.C.P.set" } },
    { id: "M12 init removed", old: "public int P { get; init; }", now: "public int P { get; }", want: { type: "member-removed", symbol: "N.C.P.init" } },
    { id: "E1 enum member removed", old: "public enum E { A, B }", now: "public enum E { A }", header: "public static class C", want: { type: "member-removed", symbol: "N.C.E.B" } },
    { id: "E2 enum member added is a warning", old: "public enum E { A }", now: "public enum E { A, B }", want: { type: "member-added", severity: "warning", symbol: "N.C.E.B" } },
    { id: "E3 enum initializer changed", old: "public enum E { A = 1 }", now: "public enum E { A = 2 }", want: { type: "member-type-changed", oldValue: "1", newValue: "2" } },
  ];

  it.each(rows)("$id", (row) => {
    const changes = run(row);
    const hit = find(changes, row.want);
    expect(hit, JSON.stringify(changes)).toBeDefined();
    expect(hit?.line).toBeGreaterThan(0);
  });

  it("M7: the removed optional parameter says which calls break", () => {
    const hit = find(run({ id: "", old: "public void M(int a, string b = null) {}", now: "public void M(int a) {}", want: { type: "parameter-removed" } }), { type: "parameter-removed" });
    expect(hit?.breaksCallsWithArgs).toBe(2);
    const required = find(run({ id: "", old: "public void M(int a, string b) {}", now: "public void M(int a) {}", want: { type: "parameter-removed" } }), { type: "parameter-removed" });
    expect(required?.breaksCallsWithArgs).toBeUndefined();
  });

  const quiet: Array<[string, string, string, string?]> = [
    ["M1 private member removed", "private void M() {}", ""],
    ["M1 internal member removed", "internal void M() {}", ""],
    ["M1 explicit interface implementation removed", "void System.IDisposable.Dispose() {}", ""],
    ["M2 member added", "", "public void M() {}"],
    ["M2 interface member added WITH a body", "void A();", "void A(); void B() {}", "interface"],
    ["M3w widened", "internal void M() {}", "public void M() {}"],
    ["M5r abstract -> virtual", "public abstract void M();", "public virtual void M() {}", "public abstract class C"],
    ["M5r sealed removed", "public sealed override string ToString() => \"\";", "public override string ToString() => \"\";"],
    ["M5r readonly removed", "public readonly int F;", "public int F;"],
    ["M6o optional parameter added", "public void M(int a) {}", "public void M(int a, int b = 1) {}"],
    ["M6o params parameter added", "public void M(int a) {}", "public void M(int a, params int[] b) {}"],
    ["M9p params added", "public void M(int[] a) {}", "public void M(params int[] a) {}"],
    ["M10o default added", "public void M(int a) {}", "public void M(int a = 1) {}"],
    ["M12o accessor added", "public int P { get; }", "public int P { get; set; }"],
    ["generic T -> U rename", "public void M<T>(T a) {}", "public void M<U>(U a) {}"],
    ["int <-> Int32", "public void M(int a) {}", "public void M(System.Int32 a) {}"],
    ["String <-> string", "public string M(String a) => a;", "public string M(string a) => a;"],
    ["global:: prefix", "public void M(global::System.Int32 a) {}", "public void M(int a) {}"],
    ["comment inside a type", "public void M(List<int /* c */> a) {}", "public void M(List<int> a) {}"],
    ["whitespace inside a type", "public void M(List< int > a) {}", "public void M(List<int> a) {}"],
    ["tuple element names", "public (int a, string b) M() => default;", "public (int x, string y) M() => default;"],
    ["parameter renamed (not detected)", "public void M(int a) {}", "public void M(int b) {}"],
    ["default value changed (not detected)", "public void M(int a = 1) {}", "public void M(int a = 2) {}"],
    ["attribute added (not detected)", "public void M() {}", "[System.Obsolete] public void M() {}"],
    ["new modifier (not detected)", "public int F;", "public new int F;"],
    ["const -> static readonly (not detected)", "public const int F = 1;", "public static readonly int F = 1;"],
    ["struct field added (not detected)", "public int A;", "public int A; public int B;", "public struct C"],
    ["member under an inactive #if is not compared", "public void M() {}", "public void M() {}\n#if NEVER\npublic void X() {}\n#endif"],
  ];
  it.each(quiet)("%s reports no breaking change", (_name, old, now, header) => {
    const wrap = (body: string) => (header === "interface" ? inInterface(body) : inClass(body, header ?? "public class C"));
    expect(breaking(wrap(old), wrap(now))).toEqual([]);
  });

  it("M2 / M3w / M5r / M6o / M10o / M12o produce a non-breaking line", () => {
    const wrap = (body: string, header = "public class C") => inClass(body, header);
    expect(infos(wrap(""), wrap("public void M() {}")).join()).toContain("M()");
    expect(infos(wrap("internal void M() {}"), wrap("public void M() {}")).join()).toContain("now public");
    expect(infos(wrap("protected void M() {}"), wrap("public void M() {}")).join()).toContain("widened");
    expect(infos(wrap("public readonly int F;"), wrap("public int F;")).join()).toContain("readonly removed");
    expect(infos(wrap("public void M(int a) {}"), wrap("public void M(int a, int b = 1) {}")).join()).toContain("parameter 2 added (optional)");
    expect(infos(wrap("public void M(int a) {}"), wrap("public void M(int a = 1) {}")).join()).toContain("gained a default value");
    expect(infos(wrap("public int P { get; }"), wrap("public int P { get; set; }")).join()).toContain("Accessor 'set'");
  });

  it("a type parameter of the declaring type renamed is no change", () => {
    expect(breaking(inClass("public T M() => default;", "public class C<T>"), inClass("public U M() => default;", "public class C<U>"))).toEqual([]);
  });

  it("E2/E3: an unchanged enum is quiet; an implicit value is shown as such", () => {
    expect(breaking(inClass("public enum E { A, B = 5 }"), inClass("public enum E { A, B = 5 }"))).toEqual([]);
    expect(find(breaking(inClass("public enum E { A }"), inClass("public enum E { A = 3 }")), { type: "member-type-changed", oldValue: "" })).toBeDefined();
  });

  it("P1: a positional record parameter removed is a constructor change and a property removal", () => {
    const changes = breaking("namespace N;\npublic record R(int A, string B);\n", "namespace N;\npublic record R(int A);\n");
    expect(find(changes, { type: "parameter-removed", symbol: "N.R..ctor", oldValue: "string" })).toBeDefined();
    expect(find(changes, { type: "member-removed", symbol: "N.R.B" })).toBeDefined();
  });

  it("P1: a record parameter type change changes the property too", () => {
    const changes = breaking("namespace N;\npublic record R(int A);\n", "namespace N;\npublic record R(long A);\n");
    expect(find(changes, { type: "parameter-type-changed", symbol: "N.R..ctor" })).toBeDefined();
    expect(find(changes, { type: "member-type-changed", symbol: "N.R.A" })).toBeDefined();
  });

  it("P1: a class primary-constructor parameter is not a member: removing one is a constructor change only", () => {
    const changes = breaking("namespace N;\npublic class K(int a, int b) {}\n", "namespace N;\npublic class K(int a) {}\n");
    expect(changes.map((c) => [c.type, c.symbolName])).toEqual([["parameter-removed", "N.K..ctor"]]);
  });

  it("P1: an explicit property of the same name replaces the synthesized one", () => {
    const source = "namespace N;\npublic record R(int A) { public int A { get; init; } }\n";
    expect(breaking(source, source)).toEqual([]);
  });

  it("record struct and struct primary constructors are read", () => {
    const changes = breaking("namespace N;\npublic record struct S(int A, int B);\n", "namespace N;\npublic record struct S(int A);\n");
    expect(find(changes, { type: "member-removed", symbol: "N.S.B" })).toBeDefined();
  });

  it("M6-M8: a parameter inserted in the middle shifts every later position (one change per shifted parameter)", () => {
    const changes = breaking(inClass("public void M(int a, string b, bool c) {}"), inClass("public void M(int a, double x, string b, bool c) {}"));
    expect(changes.map((c) => [c.type, c.description.replace(/^.*: /, "")])).toEqual([
      ["parameter-type-changed", "parameter 2 type changed string -> double"],
      ["parameter-type-changed", "parameter 3 type changed bool -> string"],
      ["parameter-added-required", "parameter 4 added and required"],
    ]);
  });

  it("every breaking row of a parameter carries only the parameter's type text", () => {
    const hit = find(breaking(inClass("public void M(System.Collections.Generic.List<int> a) {}"), inClass("public void M(System.Collections.Generic.List<long> a) {}")), { type: "parameter-type-changed" });
    expect(hit?.oldValue).toBe("System.Collections.Generic.List<int>");
    expect(hit?.newValue).toBe("System.Collections.Generic.List<long>");
  });

  it("results name the member symbol and keep the old line for removals", () => {
    const [result] = compare(inClass("\npublic void M() {}"), inClass(""));
    expect(result.symbolName).toBe("N.C.M");
    expect(result.breakingChanges[0].line).toBe(5);
  });
});
