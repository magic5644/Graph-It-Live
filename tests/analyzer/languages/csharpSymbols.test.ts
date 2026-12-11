import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MAX_NESTING } from "@/analyzer/languages/csharpSyntax";
import { extractCSharpSymbols, type CSharpExtractOptions } from "@/analyzer/languages/csharpSymbols";
import {
  MAX_CSHARP_ID_CHARS, MAX_CSHARP_NAME_CHARS, MAX_CSHARP_OUTPUT_BYTES, MAX_CSHARP_SYMBOLS_PER_FILE,
} from "@/analyzer/languages/csharpLimits";
import { parseFullName } from "@/analyzer/languages/csharpTypeIndex";
import { WasmParserFactory } from "@/analyzer/languages/WasmParserFactory";
import { SpiderErrorCode, type SymbolInfo } from "@/analyzer/types";
import type { Parser } from "web-tree-sitter";

/** The C# symbol list (#912, 9.2): every declaration, its lines, ids and `fullName`, and the bounds of the non-exported listing. */
const EXTRACTION_BOUND_MS = 10_000;

describe("extractCSharpSymbols - symbol list", { timeout: 60_000 }, () => {
  let parser: Parser;
  beforeAll(async () => {
    const factory = WasmParserFactory.getInstance();
    await factory.init(path.resolve("dist/wasm/tree-sitter.wasm"));
    parser = await factory.getParser("c_sharp", path.resolve("dist/wasm/tree-sitter-c_sharp.wasm"));
  });

  const FILE = "/ws/src/A.cs";
  function extract(source: string, options: CSharpExtractOptions = { rootDir: "/ws" }) {
    const tree = parser.parse(source);
    if (!tree) throw new Error("no tree");
    try {
      return extractCSharpSymbols(tree.rootNode, FILE, options);
    } finally {
      tree.delete();
    }
  }
  const rows = (source: string) => extract(source).symbols.map((s) => [s.id.replace(`${FILE}:`, ""), s.kind, s.isExported]);
  const byId = (symbols: SymbolInfo[], id: string) => symbols.find((s) => s.id === `${FILE}:${id}`);

  it("lists every kind of declaration, constructors, fields per declarator, both event forms", () => {
    const { symbols } = extract(`namespace Acme.Core;
public class A
{
    public int Count { get; set; }
    private int a, b;
    public event System.EventHandler Changed;
    public event System.EventHandler Custom { add {} remove {} }
    public A() {}
    internal void Hidden() {}
    public void Run() {}
    public delegate void D(int x);
    public class Nested { public void Inner() {} }
    private enum Mode { On }
}
internal struct S { }
interface I { void M(); }
public record R(int X);
`);
    expect(symbols.map((s) => [s.id.replace(`${FILE}:`, ""), s.kind, s.isExported])).toEqual([
      ["A", "Class", true], ["A.Count", "Property", true], ["A.a", "Field", false], ["A.b", "Field", false], ["A.Changed", "Event", true],
      ["A.Custom", "Event", true], ["A.A", "Constructor", false], ["A.Hidden", "Method", false], ["A.Run", "Method", true],
      ["A.D", "Delegate", true], ["A.Nested", "Class", true], ["A.Nested.Inner", "Method", true], ["A.Mode", "Enum", false],
      ["S", "Struct", false], ["I", "Interface", false], ["I.M", "Method", false], ["R", "Record", true],
    ]);
    const nested = byId(symbols, "A.Nested.Inner");
    expect(nested?.parentSymbolId).toBe(`${FILE}:A.Nested`);
    expect(byId(symbols, "A.Nested")?.parentSymbolId).toBe(`${FILE}:A`);
    expect(byId(symbols, "A.A")?.category).toBe("function");
    expect(byId(symbols, "A.a")?.category).toBe("variable");
  });

  it("keeps the exported subset of main: a private nested type of an exported type, and what is in it, is not exported", () => {
    expect(rows("public class A { private class P { public void M() {} } public class Q { public int F; } }")).toEqual([
      ["A", "Class", true], ["A.P", "Class", false], ["A.P.M", "Method", false], ["A.Q", "Class", true], ["A.Q.F", "Field", true],
    ]);
  });

  it("states the lines: startLine counts attributes and modifiers, line stays the name line, endLine the end", () => {
    const { symbols } = extract("namespace N;\n[Serializable]\npublic sealed class A\n{\n    [Obsolete]\n    public void M()\n    {\n    }\n}\n");
    expect(byId(symbols, "A")).toMatchObject({ startLine: 2, line: 3, endLine: 9 });
    expect(byId(symbols, "A.M")).toMatchObject({ startLine: 5, line: 6, endLine: 8 });
    for (const s of symbols) expect(s.startLine as number).toBeLessThanOrEqual(s.line);
    for (const s of symbols) expect(s.line).toBeLessThanOrEqual(s.endLine as number);
  });

  it("marks each part of a partial type and lists its members in its own file", () => {
    const { symbols } = extract("namespace N { public partial class P { public void One() {} } }");
    expect(byId(symbols, "P")).toMatchObject({ partial: true, fullName: "N.P" });
    expect(byId(symbols, "P.One")?.partial).toBeUndefined();
    expect(extract("class Plain {}").symbols[0].partial).toBeUndefined();
  });

  it("lists an explicit interface implementation as a non-exported member named from the AST nodes", () => {
    const { symbols } = extract(`class A : IFoo<int>, N.IBar {
    void IFoo<int>.Bar() {}
    int N.IBar.Prop { get; }
    event System.EventHandler N.IBar.Raised;
    public void Plain() {}
}`);
    expect(symbols.map((s) => [s.name, s.kind, s.isExported])).toEqual([
      ["A", "Class", false], ["IFoo<int>.Bar", "Method", false], ["N.IBar.Prop", "Property", false], ["N.IBar.Raised", "Event", false], ["Plain", "Method", false],
    ]);
    expect(byId(symbols, "A.IFoo<int>.Bar")?.parentSymbolId).toBe(`${FILE}:A`);
  });

  it("builds an explicit specifier from nodes only: a comment inside it and whitespace do not reach the name", () => {
    const { symbols } = extract("class A { void IFoo < int , string > /* x */ . Bar() {} }");
    expect(symbols[1].name).toBe("IFoo<int,string>.Bar");
  });

  it("reads file-scoped and block namespaces, and keeps the symbols around a syntax error", () => {
    expect(rows("namespace Acme { public class A { public void M() {} } }").map((r) => r[0])).toEqual(["A", "A.M"]);
    const broken = extract("public class A { public void Before() {} void Broken( { } public void After() {} }");
    expect(broken.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(["A", "Before", "After"]));
  });

  it("gives every type a fullName with the (scope, key) the index stores it under", () => {
    const { symbols } = extract(`namespace My.App
{
    public class Outer<T, U>
    {
        public class Inner { }
        public struct Pair<K> { }
    }
    public class Plain { }
}
class Global { }
`);
    const full = (id: string) => byId(symbols, id)?.fullName;
    expect(full("Outer")).toBe("My.App.Outer<T,U>");
    expect(full("Outer.Inner")).toBe("My.App.Outer<T,U>.Inner");
    expect(full("Outer.Pair")).toBe("My.App.Outer<T,U>.Pair<K>");
    expect(full("Global")).toBe("Global");
    expect(parseFullName(full("Outer.Pair") as string)).toEqual({ scope: "My.App.Outer`2", key: "Pair`1" });
    for (const s of symbols.filter((x) => x.fullName)) expect(parseFullName(s.fullName as string)).not.toBeNull();
    expect(symbols.filter((s) => s.kind === "Method" || s.kind === "Field").every((s) => s.fullName === undefined)).toBe(true);
  });

  it("looks names up safely: members and types named like Object.prototype keys", () => {
    const { symbols } = extract("public class constructor { public void __proto__() {} public int toString; public class hasOwnProperty { public void valueOf() {} } }");
    expect(symbols.map((s) => s.name)).toEqual(["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"]);
    expect(Object.getPrototypeOf(symbols[0])).toBe(Object.prototype);
  });

  it("keeps the entry point rules: an exported static Main marks its type, a private one does not", () => {
    const exported = extract("public class P { public static void Main() {} }").symbols;
    expect(exported.map((s) => s.entryPoint)).toEqual(["convention:main", "convention:main"]);
    const hidden = extract("public class P { private static void Main() {} }").symbols;
    expect(hidden[0].entryPoint).toBeUndefined();
    expect(extract("System.Console.WriteLine(1); class T {}").symbols[0].entryPoint).toBe("convention:main");
  });

  it("does not list enum members, indexers, operators, finalizers, local functions or primary constructor parameters", () => {
    const { symbols } = extract(`public class A(int p)
{
    public int this[int i] => i;
    public static A operator +(A a, A b) => a;
    ~A() {}
    public void M() { void Local() {} }
}
public enum E { One, Two }`);
    expect(symbols.map((s) => s.name)).toEqual(["A", "M", "E"]);
  });

  describe("bounds", () => {
    const members = (count: number, modifier = "private") => Array.from({ length: count }, (_, i) => `${modifier} int f${i};`).join("\n");

    it("lists 10,000 non-exported members and counts the 10,001st in overflow", () => {
      expect(MAX_CSHARP_SYMBOLS_PER_FILE).toBe(10_000);
      const atCap = extract(`public class A {\n${members(MAX_CSHARP_SYMBOLS_PER_FILE)}\n}`);
      expect(atCap.symbols).toHaveLength(MAX_CSHARP_SYMBOLS_PER_FILE + 1);
      expect(atCap.overflow).toBeUndefined();
      const over = extract(`public class A {\n${members(MAX_CSHARP_SYMBOLS_PER_FILE + 1)}\n}`);
      expect(over.symbols).toHaveLength(MAX_CSHARP_SYMBOLS_PER_FILE + 1);
      expect(over.overflow).toBe(1);
    });

    it("never caps the exported symbols by count: more than the cap stay listed", () => {
      const result = extract(`public class A {\n${members(MAX_CSHARP_SYMBOLS_PER_FILE + 5, "public")}\n}`);
      expect(result.symbols).toHaveLength(MAX_CSHARP_SYMBOLS_PER_FILE + 6);
      expect(result.overflow).toBeUndefined();
    });

    it("omits and counts a non-exported name over 512 chars, keeps one of 512", () => {
      expect(MAX_CSHARP_NAME_CHARS).toBe(512);
      const exact = extract(`class A { int ${"x".repeat(512)}; }`);
      expect(exact.overflow).toBeUndefined();
      const over = extract(`class A { int ${"x".repeat(513)}; int ok; }`);
      expect(over.overflow).toBe(1);
      expect(over.symbols.map((s) => s.name)).toEqual(["A", "ok"]);
      expect(over.nameUses.bare).toBeDefined();
    });

    it("omits a non-exported 1 MB name and still reads it as a written name", () => {
      const huge = "y".repeat(1_000_000);
      const result = extract(`public class A { private int ${huge}; public void M() { ${huge} = 1; } }`);
      expect(result.overflow).toBe(1);
      expect(result.symbols.map((s) => s.name)).toEqual(["A", "M"]);
      expect(result.nameUses.bare).toContain(huge);
    });

    it("refuses an exported name over 512 chars, and an id over 4,096", () => {
      expect(MAX_CSHARP_ID_CHARS).toBe(4096);
      expect(() => extract(`public class ${"z".repeat(513)} {}`)).toThrowError(expect.objectContaining({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED }));
      const longPath = `/ws/${"d/".repeat(2100)}A.cs`;
      const tree = parser.parse("public class A {}");
      try {
        expect(() => extractCSharpSymbols((tree as NonNullable<typeof tree>).rootNode, longPath, { rootDir: "/ws" })).toThrowError(/symbol id length/);
      } finally {
        tree?.delete();
      }
    });

    it("names the file relative to the root, with control characters visible, in the limit error", () => {
      const tree = parser.parse(`public class ${"z".repeat(513)} {}`);
      try {
        const file = "/ws/sr\nc/Bad.cs";
        expect(() => extractCSharpSymbols((tree as NonNullable<typeof tree>).rootNode, file, { rootDir: "/ws" })).toThrowError(
          String.raw`C# analysis limit exceeded: symbol name length (513 > 512) in sr\u{A}c/Bad.cs`,
        );
      } finally {
        tree?.delete();
      }
    });

    it("throws ANALYSIS_LIMIT_EXCEEDED past 128 levels of nesting and reads 128 levels", () => {
      const nest = (levels: number) => `${"class C { ".repeat(levels)}${"}".repeat(levels)}`;
      expect(extract(nest(MAX_NESTING)).symbols).toHaveLength(MAX_NESTING);
      expect(() => extract(nest(MAX_NESTING + 1))).toThrowError(expect.objectContaining({
        code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: expect.stringContaining("syntax nesting (129 > 128) in src/A.cs"),
      }));
    });

    it("keeps within the output budget: omits non-exported symbols over it, refuses exported content over it", () => {
      expect(MAX_CSHARP_OUTPUT_BYTES).toBe(8 * 1024 * 1024);
      const source = `public class A {\n${members(200)}\n}`;
      const tight = extract(source, { rootDir: "/ws", outputBudget: 4000 });
      expect(tight.overflow).toBeGreaterThan(0);
      expect(tight.symbols.length + (tight.overflow ?? 0)).toBe(201);
      const exportedOnly = `public class A {\n${members(200, "public")}\n}`;
      expect(() => extract(exportedOnly, { rootDir: "/ws", outputBudget: 4000 })).toThrowError(/analysis output size/);
    });

    it("refuses name uses over the output budget", () => {
      const many = Array.from({ length: 300 }, (_, i) => `v${i}`).join(" = ");
      expect(() => extract(`class A { void M() { ${many} = 1; } }`, { rootDir: "/ws", outputBudget: 100 })).toThrowError(/analysis output size/);
    });

    // Linear, not quadratic: main took 24 s on 200,000 types. Compared with a quarter of the input, so the bound holds under coverage and on a slow runner.
    it("extracts types in linear time with a raised budget, and refuses 200,000 of them with the default one", () => {
      const parse = (count: number) => parser.parse(Array.from({ length: count }, (_, i) => `public class T${i} {}`).join("\n")) as NonNullable<ReturnType<Parser["parse"]>>;
      const timed = (count: number) => {
        const tree = parse(count);
        try {
          const started = performance.now();
          const result = extractCSharpSymbols(tree.rootNode, FILE, { rootDir: "/ws", outputBudget: 1_000_000_000 });
          expect(result.symbols).toHaveLength(count);
          return performance.now() - started;
        } finally {
          tree.delete();
        }
      };
      timed(5000); // warm up
      const small = timed(50_000);
      const large = timed(200_000);
      // Linear is 4x; the quadratic scan would be 16x.
      expect(large / small).toBeLessThan(8);
      const tree = parse(200_000);
      try {
        const started = performance.now();
        expect(() => extractCSharpSymbols(tree.rootNode, FILE, { rootDir: "/ws" })).toThrowError(expect.objectContaining({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED }));
        expect(performance.now() - started).toBeLessThan(EXTRACTION_BOUND_MS);
      } finally {
        tree.delete();
      }
    }, 180_000);
  });
});
