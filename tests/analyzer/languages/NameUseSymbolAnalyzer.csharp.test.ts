import { beforeAll, describe, expect, it } from "vitest";
import { NameUseSymbolAnalyzer } from "@/analyzer/languages/NameUseSymbolAnalyzer";

/** C# exports and written names (ADR-699, stories C1–C5), on the real tree-sitter WASM grammar. */
describe("NameUseSymbolAnalyzer - C#", { timeout: 30_000 }, () => {
  const analyzer = new NameUseSymbolAnalyzer("csharp", process.cwd());
  beforeAll(() => analyzer.ensureInitialized());
  const analyze = (source: string) => analyzer.analyzeFileContent("/ws/src/A.cs", source);
  const exports = (source: string) => analyze(source).symbols.filter((s) => s.isExported).map((s) => [s.id.replace("/ws/src/A.cs:", ""), s.kind]);

  it("lists public types, nested ones, and the public members of an exported type", () => {
    const source = `namespace Acme.Core;
public class A
{
    public int Count { get; set; }
    public const string X = "x", Y = "y";
    public event EventHandler Changed;
    public event EventHandler Custom { add {} remove {} }
    public delegate void D(int x);
    internal void Internal() {}
    private void Hidden() {}
    protected void ForSubclasses() {}
    void IThing.Explicit() {}
    public A() {}
    public static A operator +(A a, A b) => a;
    public int this[int i] => i;
    public void Run() {}
    public class Nested { public void Inner() {} }
    private class Private { public void NotExported() {} }
    public enum Mode { On, Off }
    public record Point(int X) { public int Twice() => 2 * X; }
    public struct S { public int F; }
}
class InternalByDefault { public void NotExported() {} }
`;
    expect(exports(source)).toEqual([
      ["A", "Class"], ["A.Count", "Property"], ["A.X", "Field"], ["A.Y", "Field"], ["A.Changed", "Event"], ["A.Custom", "Event"],
      ["A.D", "Delegate"], ["A.Run", "Method"], ["A.Nested", "Class"], ["A.Nested.Inner", "Method"], ["A.Mode", "Enum"],
      ["A.Point", "Record"], ["A.Point.Twice", "Method"], ["A.S", "Struct"], ["A.S.F", "Field"],
    ]);
  });

  it("reads block namespaces, and interface members as public unless private", () => {
    const source = "namespace Acme { namespace Inner { public interface A { int P { get; } void M(); private void Hidden() {} } } interface Internal { void H(); } }\n";
    expect(exports(source)).toEqual([["A", "Interface"], ["A.P", "Property"], ["A.M", "Method"]]);
  });

  it("marks override, attributes (own or enclosing type) and Main", () => {
    const { symbols } = analyze(`[ApiController]
public class A
{
    public override string ToString() => "";
    public static void Main(string[] args) {}
    public void Plain() {}
}
public class B
{
    public static async Task Main() {}
    [Fact] public void T() {}
    [Obsolete, DebuggerStepThrough] public void Old() {}
    [Xunit.FactAttribute] public void Full() {}
    public void Plain() {}
}
`);
    // [isDecorated, overrides, entryPoint] of every export
    expect(Object.fromEntries(symbols.map((s) => [s.id.replace("/ws/src/A.cs:", ""), [s.isDecorated ?? false, s.overrides ?? false, s.entryPoint]]))).toEqual({
      A: [true, false, "convention:main"], "A.ToString": [true, true, undefined], "A.Main": [true, false, "convention:main"], "A.Plain": [true, false, undefined],
      B: [false, false, "convention:main"], "B.Main": [false, false, "convention:main"], "B.T": [true, false, undefined],
      "B.Old": [false, false, undefined], "B.Full": [true, false, undefined], "B.Plain": [false, false, undefined],
    });
  });

  it("treats every export of a file with top-level statements as an entry point", () => {
    const { symbols } = analyze("using System;\nConsole.WriteLine(Greeter.Hello());\npublic static class Greeter { public static string Hello() => \"hi\"; }\n");
    expect(symbols.map((s) => s.entryPoint)).toEqual(["convention:main", "convention:main"]);
  });

  it("splits bare names from members; declarations, namespaces, comments and strings are no use", () => {
    const { nameUses } = analyze(`using Acme.Util;
using static Acme.Util.Maths;
using Alias = Acme.Other.Thing;
namespace Acme.Core;
public partial class A : Base, IThing<int>, Acme.Contracts.IOther
{
    // IgnoredInComment
    [Route] public void Declared(int param)
    {
        Helper(); this.Own(); base.Parent(); Strings.Trim("QuotedName");
        var local = new List<int>(); x?.Maybe(); nameof(Count); foreach (var item in items) {}
        if (o is Shape shape) {} var (first, second) = pair; int.TryParse(text, out var parsed); try {} catch (FormatException ex) {}
        var anon = new Settings { Level = 1 }; var copy = anon with { Width = 2 };
    }
}
`);
    expect(nameUses.members).toEqual(expect.arrayContaining(["Own", "Parent", "Trim", "Maybe", "Maths", "Thing", "IOther", "Level", "Width"]));
    expect(nameUses.bare).toEqual(expect.arrayContaining(["Helper", "Base", "IThing", "Strings", "List", "Count", "items", "Shape", "Settings", "pair", "FormatException", "Route", "RouteAttribute", "Maths"]));
    for (const absent of ["Declared", "A", "param", "local", "item", "shape", "copy", "first", "second", "parsed", "ex", "IgnoredInComment", "QuotedName"]) {
      expect([...nameUses.bare, ...nameUses.members], absent).not.toContain(absent);
    }
    // Supertypes, the static import, and the type's own name for its other `partial` parts.
    expect(nameUses.supertypes).toEqual(expect.arrayContaining(["Base", "IThing", "IOther", "Maths", "A"]));
  });

  it("reads generic member calls and property patterns as members", () => {
    const { nameUses } = analyze(`class C { void M() {
    svc.Get<int>(); x?.Find<T>(); var l = new List<Item>();
    if (o is { Status: State.Open, Inner.Deep: 1 }) {}
    var r = y switch { { Count: > 0 } => 1, _ => 0 };
} }
`);
    expect(nameUses.members).toEqual(expect.arrayContaining(["Get", "Find", "Status", "Inner", "Deep", "Count", "Open"]));
    expect(nameUses.members).not.toContain("List");
    expect(nameUses.bare).toEqual(expect.arrayContaining(["List", "Item", "State", "T"]));
  });

  it("lists every declared type, and global static usings apart from the file's own", () => {
    const { nameUses } = analyze("global using static Acme.Guard;\nusing static Acme.Local;\nnamespace A;\npublic class X : Y { class Inner {} }\ninternal record Z;\n");
    expect(nameUses.types).toEqual(["X", "Inner", "Z"]);
    expect(nameUses.globalSupertypes).toEqual(["Guard"]);
    expect(nameUses.supertypes).toEqual(expect.arrayContaining(["Local", "Y"]));
    expect(nameUses.supertypes).not.toContain("Guard");
    expect(analyze("namespace A;\npublic class X {}\n").nameUses.globalSupertypes).toBeUndefined();
  });

  it("keeps the declarations around a syntax error inside a body", () => {
    expect(exports("public class A {\n  public void Before() {}\n  void Broken() { int x = ; }\n  public void After() {}\n}\n")).toEqual([
      ["A", "Class"], ["A.Before", "Method"], ["A.After", "Method"],
    ]);
  });
});
