import { describe, expect, it } from "vitest";
import { breaking, compare, find, inClass, inInterface, infos, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const wrap = (body: string, header?: string) => inClass(body, header);

describe("overload matching (3.4, AC6)", () => {
  const two = "public void Write(string s) {}\npublic void Write(string s, int n) {}";

  it("removing one of two overloads names the removed signature although another remains", () => {
    const changes = breaking(wrap(two), wrap("public void Write(string s) {}"));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ type: "member-removed", symbolName: "N.C.Write", oldValue: "Write(string,int)" });
    expect(changes[0].description).toContain("Write(string,int)");
  });

  it("swapping the order of two same-count overloads is no change", () => {
    const a = "public void Write(string s) {}\npublic void Write(int n) {}";
    const b = "public void Write(int n) {}\npublic void Write(string s) {}";
    expect(breaking(wrap(a), wrap(b))).toEqual([]);
  });

  it("adding an overload is a non-breaking line", () => {
    const [result] = compare(wrap("public void Write(string s) {}"), wrap(two));
    expect(result.hasBreakingChanges).toBe(false);
    expect(result.nonBreakingChanges.join()).toContain("Write(string,int)");
  });

  it("Write(int) -> Write(long), a single overload, is a parameter type change", () => {
    const changes = breaking(wrap("public void Write(int n) {}"), wrap("public void Write(long n) {}"));
    expect(changes.map((c) => c.type)).toEqual(["parameter-type-changed"]);
  });

  it("a new parameter on the only overload is a required parameter, not a removal and an addition", () => {
    const changes = breaking(wrap("public void Write(int n) {}"), wrap("public void Write(int n, int m) {}"));
    expect(changes.map((c) => c.type)).toEqual(["parameter-added-required"]);
  });

  it("ref <-> out keeps the identity: a parameter modifier change", () => {
    const changes = breaking(wrap("public void M(ref int n) {}"), wrap("public void M(out int n) { n = 1; }"));
    expect(changes.map((c) => c.type)).toEqual(["parameter-modifier-changed"]);
  });

  it("documented shortcut: remove overload A and add overload B of the same arity is paired as a type change", () => {
    const changes = breaking(wrap("public void Write(string s) {}\npublic void Other() {}"), wrap("public void Write(int n) {}\npublic void Other() {}"));
    expect(changes.map((c) => c.type)).toEqual(["parameter-type-changed"]);
  });

  it("two leftovers on each side are not paired: removals and additions", () => {
    const old = "public void W(string a) {}\npublic void W(int a) {}";
    const now = "public void W(long a) {}\npublic void W(bool a) {}";
    const changes = breaking(wrap(old), wrap(now));
    expect(changes.map((c) => c.type)).toEqual(["member-removed", "member-removed"]);
  });

  it("generic methods of different arity are different overloads", () => {
    const changes = breaking(wrap("public void M<T>(T a) {}"), wrap("public void M(int a) {}"));
    expect(changes.map((c) => c.type)).toEqual(["member-removed"]);
  });

  it("duplicates of one identity pair k-th with k-th, in either order", () => {
    const body = "public void M(int a) {}\npublic void M(int b) {}";
    expect(compare(wrap(body), wrap(body))).toEqual([]);
    expect(breaking(wrap(body), wrap("public void M(int a) {}"))).toHaveLength(1);
  });

  it("operator pairs: == removed while != stays gives one removal each", () => {
    const old = "public static bool operator ==(C a, C b) => true;\npublic static bool operator !=(C a, C b) => false;";
    const changes = breaking(wrap(old), wrap("public static bool operator !=(C a, C b) => false;"));
    expect(changes.map((c) => [c.type, c.symbolName])).toEqual([["member-removed", "N.C.operator =="]]);
  });
});

describe("API surface (3.2)", () => {
  it("a public member of an internal class is off the surface", () => {
    expect(breaking(inClass("public void M() {}", "internal class C"), inClass("", "internal class C"))).toEqual([]);
  });

  it("a nested public class of an internal class is off the surface", () => {
    expect(breaking(inClass("public class N1 { public void M() {} }", "internal class C"), inClass("", "internal class C"))).toEqual([]);
  });

  it("a protected member of a sealed class is off the surface", () => {
    expect(breaking(inClass("protected void M() {}", "public sealed class C"), inClass("", "public sealed class C"))).toEqual([]);
  });

  it("a protected member of a static class and of a struct is off the surface", () => {
    expect(breaking(inClass("protected void M() {}", "public static class C"), inClass("", "public static class C"))).toEqual([]);
    expect(breaking(inClass("protected void M() {}", "public struct C"), inClass("", "public struct C"))).toEqual([]);
  });

  it("a protected member of an open class is on the surface", () => {
    expect(breaking(inClass("protected void M() {}"), inClass(""))).toHaveLength(1);
  });

  it("a nested public type inside a public type is on the surface, with its own key", () => {
    const changes = breaking(inClass("public class In { public void M() {} }"), inClass("public class In {}"));
    expect(changes.map((c) => c.symbolName)).toEqual(["N.C.In.M"]);
  });

  it("a protected nested type is on the surface of an open class", () => {
    expect(breaking(inClass("protected class In {}"), inClass(""))).toHaveLength(1);
  });

  it("a member of an interface is public without a modifier", () => {
    expect(breaking(inInterface("void M();"), inInterface("")).map((c) => c.symbolName)).toEqual(["N.C.M"]);
  });

  it("explicit interface implementations are never members of the surface", () => {
    const old = inClass("void System.IDisposable.Dispose() {}\nint System.Collections.IList.this[int i] => 1;\nint IFoo.P { get; }", "public class C : System.IDisposable");
    expect(breaking(old, inClass("", "public class C : System.IDisposable"))).toEqual([]);
  });

  it("a private protected member is off the surface; protected internal is on it", () => {
    expect(breaking(inClass("private protected void M() {}"), inClass(""))).toEqual([]);
    expect(breaking(inClass("protected internal void M() {}"), inClass(""))).toHaveLength(1);
  });

  it("nesting a narrowed outer: members and nested types are not repeated", () => {
    const changes = breaking(inClass("public class In { public void M() {} }"), inClass("internal class In { public void M() {} }"));
    expect(changes.map((c) => [c.type, c.symbolName])).toEqual([["visibility-reduced", "N.C.In"]]);
  });
});

describe("partial types and shapes", () => {
  it("parts are merged: a member moved between parts is no change", () => {
    const old = "namespace N;\npublic partial class P { public void A() {} }\npublic partial class P { public void B() {} }\n";
    const now = "namespace N;\npublic partial class P { public void A() {} public void B() {} }\n";
    expect(breaking(old, now)).toEqual([]);
  });

  it("partial parts of one type: a member removed from one part is a removal", () => {
    const old = "namespace N;\npublic partial class P { public void A() {} }\npublic partial class P { public void B() {} }\n";
    const now = "namespace N;\npublic partial class P { public void A() {} }\npublic partial class P { }\n";
    expect(breaking(old, now).map((c) => c.symbolName)).toEqual(["N.P.B"]);
  });

  it("a partial type notes that other files may hold parts", () => {
    const source = "namespace N;\npublic partial class P { public void A() {} }\n";
    expect(infos(source, source)).toEqual(["Not compared: partial type N.P may have parts in other files"]);
  });

  it("several partial types give one aggregated note", () => {
    const source = "namespace N;\npublic partial class P1 {}\npublic partial class P2 {}\npublic partial class P3 {}\npublic partial class P4 {}\n";
    expect(infos(source, source)).toEqual(["Not compared: 4 partial types may have parts in other files (first: N.P1, N.P2, N.P3)"]);
  });

  it("file-scoped and block namespaces give the same names", () => {
    const fileScoped = "namespace A.B;\npublic class T { public void M() {} }\n";
    const block = "namespace A.B { public class T { public void M() {} } }\n";
    expect(breaking(fileScoped, block)).toEqual([]);
    expect(breaking(fileScoped, "namespace A.B;\npublic class T { }\n").map((c) => c.symbolName)).toEqual(["A.B.T.M"]);
    expect(breaking(block, "namespace A { namespace B { public class T { } } }").map((c) => c.symbolName)).toEqual(["A.B.T.M"]);
  });

  it("types in the global namespace carry no prefix", () => {
    expect(breaking("public class G { public void M() {} }", "public class G { }").map((c) => c.symbolName)).toEqual(["G.M"]);
  });

  it("event type change and event removal (add/remove accessors)", () => {
    const old = inClass("public event System.Action E { add { } remove { } }");
    expect(breaking(old, inClass("public event System.Action<int> E { add { } remove { } }")).map((c) => c.type)).toEqual(["member-type-changed"]);
    expect(breaking(old, inClass("")).map((c) => c.type)).toEqual(["member-removed"]);
  });

  it("delegates: parameter change on a top-level delegate", () => {
    const changes = breaking("namespace N;\npublic delegate void D(int a);\n", "namespace N;\npublic delegate void D(long a);\n");
    expect(find(changes, { type: "parameter-type-changed", symbol: "N.D.Invoke" })).toBeDefined();
  });

  it("static abstract interface member and a default interface method gaining a body", () => {
    expect(breaking(inInterface("static abstract int Z();"), inInterface("static abstract int Z();"))).toEqual([]);
    expect(breaking(inInterface("void M();"), inInterface("void M() {}"))).toEqual([]);
  });

  it("nullable, array, pointer, ref-return and function-pointer types are canonical text", () => {
    const body = "public ref int R(int[,] a, int?[] b, int* p) => throw null;\npublic delegate*<int, void> FP;";
    expect(breaking(wrap(body), wrap(body))).toEqual([]);
    expect(breaking(wrap("public int[] M() => null;"), wrap("public int[,] M() => null;")).map((c) => c.type)).toEqual(["return-type-changed"]);
  });

  it("method type parameters are canonical by position, outer ones by position too", () => {
    expect(breaking(wrap("public void M<A, B>(A a, B b) {}"), wrap("public void M<X, Y>(X a, Y b) {}"))).toEqual([]);
    expect(breaking(wrap("public void M<A, B>(A a, B b) {}"), wrap("public void M<A, B>(B a, A b) {}")).map((c) => c.type)).toEqual(["parameter-type-changed", "parameter-type-changed"]);
  });

  it("a type name that merely looks like the keyword alias after a dot is not folded", () => {
    expect(breaking(wrap("public void M(My.Int32 a) {}"), wrap("public void M(int a) {}")).map((c) => c.type)).toEqual(["parameter-type-changed"]);
  });

  it("BOM, CRLF and non-UTF-8 replacement characters do not matter", () => {
    const bom = String.fromCodePoint(0xfeff);
    const replacement = String.fromCodePoint(0xfffd);
    const source = `${bom}namespace N;\r\npublic class C { public void M() {} }\r\n`;
    expect(breaking(source, source)).toEqual([]);
    const old = "namespace N;\npublic class C { public void M() {} }\n";
    expect(breaking(old, `namespace N;\npublic class C { string s = "${replacement}"; } // ${replacement}${replacement}\n`)).toHaveLength(1);
    // Replacement characters outside a string or comment are a syntax error at the top level: refused, never skipped.
    expect(() => compare("namespace N;\npublic class C { }\n", `namespace N;\npublic class C { }\n${replacement}${replacement}`)).toThrow(/syntax error in new content/);
  });

  it("a file with only comments declares nothing", () => {
    expect(compare("// nothing\n/* here */", "// nothing\n")).toEqual([]);
  });

  it("the `.csproj` and `.csx` names are not routed to the C# reader", () => {
    expect(() => compare("<Project/>", "<Project/>", undefined, "App.csproj")).not.toThrow(/C#/);
  });
});
