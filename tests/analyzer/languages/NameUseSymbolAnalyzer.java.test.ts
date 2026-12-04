import { beforeAll, describe, expect, it } from "vitest";
import { NameUseSymbolAnalyzer } from "@/analyzer/languages/NameUseSymbolAnalyzer";

/** Java exports and written names (ADR-699, stories J1–J5), on the real tree-sitter WASM grammar. */
describe("NameUseSymbolAnalyzer - Java", { timeout: 30_000 }, () => {
  const analyzer = new NameUseSymbolAnalyzer("java", process.cwd());
  beforeAll(() => analyzer.ensureInitialized());
  const analyze = (source: string) => analyzer.analyzeFileContent("/ws/src/A.java", source);
  const exports = (source: string) => analyze(source).symbols.map((s) => [s.id.replace("/ws/src/A.java:", ""), s.kind]);

  it("lists public types, nested ones, and the public members of an exported type", () => {
    const source = `package a;
public class A {
  public int count;
  public static final String X = "x", Y = "y";
  int packagePrivate;
  private void hidden() {}
  protected void forSubclasses() {}
  public A() {}
  public void run() {}
  public static class Nested { public void inner() {} }
  private static class Hidden { public void notExported() {} }
  public enum Mode { ON, OFF; public boolean on() { return true; } }
  public record Point(int x) { public int twice() { return 2 * x; } }
  public @interface Marker {}
}
class PackagePrivate { public void notExported() {} }
`;
    expect(exports(source)).toEqual([
      ["A", "Class"], ["A.count", "Field"], ["A.X", "Field"], ["A.Y", "Field"], ["A.run", "Method"],
      ["A.Nested", "Class"], ["A.Nested.inner", "Method"], ["A.Mode", "Enum"], ["A.Mode.on", "Method"],
      ["A.Point", "Record"], ["A.Point.twice", "Method"], ["A.Marker", "Annotation"],
    ]);
  });

  it("treats interface members as public unless private", () => {
    const source = "package a;\npublic interface A { int LIMIT = 1; void m(); default void d() {} private void p() {} static void s() {} }\ninterface Hidden { void h(); }\n";
    expect(exports(source)).toEqual([["A", "Interface"], ["A.LIMIT", "Field"], ["A.m", "Method"], ["A.d", "Method"], ["A.s", "Method"]]);
  });

  it("marks @Override, annotations (own or enclosing type) and main", () => {
    const { symbols } = analyze(`package a;
@Component
public class A {
  @Override public String toString() { return ""; }
  @java.lang.Override public int hashCode() { return 0; }
  public static void main(String[] args) {}
  public void plain() {}
}
public class B {
  public static void main(final String... args) {}
  public void main(String[] args) {}
  @Inject public void set() {}
  public void plain() {}
}
`);
    const flags = (id: string) => {
      const s = symbols.find((x) => x.id === `/ws/src/A.java:${id}`);
      return [s?.isDecorated ?? false, s?.overrides ?? false, s?.entryPoint];
    };
    expect(flags("A")).toEqual([true, false, "convention:main"]);
    expect(flags("A.toString")).toEqual([true, true, undefined]);
    expect(symbols.find((s) => s.id.endsWith("B.main"))?.isDecorated).toBeUndefined();
    expect(flags("A.hashCode")).toEqual([true, true, undefined]);
    expect(flags("A.main")).toEqual([true, false, "convention:main"]);
    expect(flags("A.plain")).toEqual([true, false, undefined]);
    expect(symbols.filter((s) => s.id.endsWith("B.main")).map((s) => s.entryPoint)).toEqual(["convention:main", undefined]);
    // The class of a main is launched by the JVM; @Override and @Deprecated register nothing.
    expect(symbols.find((s) => s.id.endsWith(":B"))?.entryPoint).toBe("convention:main");
    expect(analyze("package a;\npublic class C { @Override @Deprecated public String toString() { return \"\"; } }\n").symbols.map((s) => s.isDecorated)).toEqual([undefined, undefined]);
    expect(flags("B.set")).toEqual([true, false, undefined]);
    expect(symbols.find((s) => s.id.endsWith("B.plain"))?.isDecorated).toBeUndefined();
  });

  it("splits bare names from members; declarations, packages, comments and strings are no use", () => {
    const { nameUses } = analyze(`package com.acme;
import com.acme.util.Strings;
import static com.acme.util.Maths.square;
import static com.acme.util.Text.*;
public class A extends Base implements I, a.b.K<T> {
  // ignoredInComment
  public void declared(int param) {
    helper(); this.own(); super.parent(); Strings.trim("quotedName");
    Runnable r = Util::ref; x.y.Z.CONST.length(); new Listener() { public void on() {} };
  }
}
`);
    expect(nameUses.members).toEqual(expect.arrayContaining(["Strings", "square", "own", "parent", "trim", "ref", "Z", "CONST", "length"]));
    expect(nameUses.bare).toEqual(expect.arrayContaining(["helper", "Base", "I", "K", "Util", "Runnable", "Listener", "x"]));
    for (const absent of ["declared", "A", "param", "ignoredInComment", "quotedName", "on"]) {
      expect([...nameUses.bare, ...nameUses.members], absent).not.toContain(absent);
    }
    expect(nameUses.supertypes).toEqual(expect.arrayContaining(["Base", "I", "K", "Text", "Listener"]));
    expect(nameUses.supertypes).not.toContain("Maths");
  });

  it("collects the supertypes of every type of the file, exported or not", () => {
    const { nameUses } = analyze("package a;\nclass Hidden extends Base { private static class Deep implements Deeper {} }\ninterface J extends K {}\n");
    expect(nameUses.supertypes).toEqual(expect.arrayContaining(["Base", "Deeper", "K"]));
    expect(nameUses.types).toEqual(["Hidden", "Deep", "J"]);
  });

  it("keeps the declarations around a syntax error inside a body", () => {
    expect(exports("package a;\npublic class A {\n  public void before() {}\n  void broken() { int x = ; }\n  public void after() {}\n}\n")).toEqual([
      ["A", "Class"], ["A.before", "Method"], ["A.after", "Method"],
    ]);
  });
});
