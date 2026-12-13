import { describe, expect, it } from "vitest";
import { breaking, compare, find, infos, inClass, type Expected, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const ns = (body: string): string => `namespace N;\n${body}\n`;

interface Row {
  id: string;
  old: string;
  now: string;
  want: Expected;
}

describe("type rows of the C# comparison (3.5 T1-T9)", () => {
  const rows: Row[] = [
    { id: "T1 type removed", old: ns("public class A {}"), now: ns(""), want: { type: "member-removed", severity: "error", symbol: "N.A", description: "Type N.A removed (or renamed)", oldValue: "N.A" } },
    { id: "T1 type renamed is a removal", old: ns("public class A {}"), now: ns("public class B {}"), want: { type: "member-removed", symbol: "N.A", description: "removed (or renamed)" } },
    { id: "T2 class -> struct", old: ns("public class A {}"), now: ns("public struct A {}"), want: { type: "modifier-changed", severity: "error", symbol: "N.A", oldValue: "class", newValue: "struct" } },
    { id: "T2 interface -> class", old: ns("public interface A {}"), now: ns("public class A {}"), want: { type: "modifier-changed", oldValue: "interface", newValue: "class" } },
    { id: "T3 public -> internal", old: ns("public class A {}"), now: ns("internal class A {}"), want: { type: "visibility-reduced", severity: "error", symbol: "N.A", oldValue: "public", newValue: "internal" } },
    { id: "T3 public -> no modifier (internal)", old: ns("public class A {}"), now: ns("class A {}"), want: { type: "visibility-reduced", newValue: "internal" } },
    { id: "T4 abstract added", old: ns("public class A {}"), now: ns("public abstract class A {}"), want: { type: "modifier-changed", severity: "error", symbol: "N.A", description: "abstract added" } },
    { id: "T4 sealed added", old: ns("public class A {}"), now: ns("public sealed class A {}"), want: { type: "modifier-changed", description: "sealed added" } },
    { id: "T4 static added", old: ns("public class A {}"), now: ns("public static class A {}"), want: { type: "modifier-changed", description: "static added" } },
    { id: "T4 static removed", old: ns("public static class A {}"), now: ns("public class A {}"), want: { type: "modifier-changed", description: "static removed" } },
    { id: "T5 gained a type parameter", old: ns("public class A {}"), now: ns("public class A<T> {}"), want: { type: "member-removed", symbol: "N.A", description: "removed" } },
    { id: "T5 lost a type parameter", old: ns("public class A<T> {}"), now: ns("public class A {}"), want: { type: "member-removed", symbol: "N.A" } },
    { id: "T7 nested type removed", old: ns("public class A { public class B {} }"), now: ns("public class A {}"), want: { type: "member-removed", symbol: "N.A.B" } },
    { id: "T7 nested type narrowed", old: ns("public class A { public class B {} }"), now: ns("public class A { internal class B {} }"), want: { type: "visibility-reduced", symbol: "N.A.B" } },
    { id: "T8 readonly struct -> struct", old: ns("public readonly struct S {}"), now: ns("public struct S {}"), want: { type: "modifier-changed", severity: "warning", symbol: "N.S", description: "readonly removed" } },
    { id: "T9 class constraint added", old: ns("public class A<T> {}"), now: ns("public class A<T> where T : class {}"), want: { type: "modifier-changed", severity: "error", symbol: "N.A", oldValue: "", newValue: "class" } },
    { id: "T9 interface constraint added", old: ns("public class A<T> where T : class {}"), now: ns("public class A<T> where T : class, IDisposable {}"), want: { type: "modifier-changed", newValue: "class, IDisposable" } },
    { id: "T9 constraint changed", old: ns("public class A<T> where T : IFoo {}"), now: ns("public class A<T> where T : IBar {}"), want: { type: "modifier-changed", oldValue: "IFoo", newValue: "IBar" } },
  ];

  it.each(rows)("$id", ({ old, now, want }) => {
    const changes = breaking(old, now);
    const hit = find(changes, want);
    expect(hit, JSON.stringify(changes)).toBeDefined();
    expect(hit?.line).toBeGreaterThan(0);
  });

  const quiet: Array<[string, string, string]> = [
    ["T1 internal type removed", ns("internal class A {}"), ns("")],
    ["T1 file-scoped type removed", ns("file class A {}"), ns("")],
    ["T2 same kind", ns("public class A {}"), ns("public class A {}")],
    ["T3 widened (non-breaking)", ns("internal class A {}"), ns("public class A {}")],
    ["T4 abstract removed", ns("public abstract class A {}"), ns("public class A {}")],
    ["T8 readonly added", ns("public struct S {}"), ns("public readonly struct S {}")],
    ["T9 constraint loosened", ns("public class A<T> where T : class {}"), ns("public class A<T> {}")],
    ["T9 renamed type parameter", ns("public class A<T> where T : IFoo {}"), ns("public class A<U> where U : IFoo {}")],
    ["T7 nested type in an internal type is off the surface", ns("internal class A { public class B {} }"), ns("internal class A {}")],
    ["partial added", ns("public class A {}"), ns("public partial class A {}")],
    ["partial removed", ns("public partial class A {}"), ns("public class A {}")],
  ];
  it.each(quiet)("%s reports no breaking change", (_name, old, now) => {
    expect(breaking(old, now)).toEqual([]);
  });

  it("T1/T7: an outer type removed is reported once, its nested types and members are not repeated", () => {
    const changes = breaking(ns("public class A { public class B { public void M() {} } public void N() {} }"), ns(""));
    expect(changes.map((c) => c.symbolName)).toEqual(["N.A"]);
  });

  it("T3: a narrowed type is reported once, not once per member", () => {
    const changes = breaking(ns("public class A { public void M() {} public int P { get; set; } }"), ns("internal class A { public void M() {} public int P { get; set; } }"));
    expect(changes.map((c) => c.type)).toEqual(["visibility-reduced"]);
  });

  it("T6: a new surface type is a non-breaking line, never an error", () => {
    expect(compare(ns(""), ns("public class A {}"))).toEqual([
      { symbolName: "N.A", hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: ["Type N.A added"] },
    ]);
    expect(infos(ns("public class A {}"), ns("public class A {} internal class B {}"))).toEqual([]);
  });

  it("an empty old side is a new file (T6, never an error) and two empty sides give nothing", () => {
    expect(infos("", ns("public class A {} public enum E {}")).sort()).toEqual(["Type N.A added", "Type N.E added"]);
    expect(compare("", "")).toEqual([]);
    expect(compare("  \n\t", "")).toEqual([]);
  });

  it("an identical file reports nothing", () => {
    const source = inClass("public int X { get; set; } public void M(int a, string b = null) {}");
    expect(compare(source, source)).toEqual([]);
  });

  it("results are grouped by symbol, in line order", () => {
    const old = ns("public class A { public void M() {} }\npublic class B { public void M() {} }");
    const now = ns("public class A { }\npublic class B { }");
    expect(compare(old, now).map((r) => r.symbolName)).toEqual(["N.A.M", "N.B.M"]);
  });
});
