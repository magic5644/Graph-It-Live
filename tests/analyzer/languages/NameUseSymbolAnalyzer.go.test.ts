import { beforeAll, describe, expect, it } from "vitest";
import { NameUseSymbolAnalyzer } from "@/analyzer/languages/NameUseSymbolAnalyzer";

/** Go exports and written names (ADR-699, stories G1–G3), on the real tree-sitter WASM grammar. */
describe("NameUseSymbolAnalyzer - Go", { timeout: 30_000 }, () => {
  const analyzer = new NameUseSymbolAnalyzer("go", process.cwd());
  beforeAll(() => analyzer.ensureInitialized());
  const analyze = (source: string, file = "/ws/pkg/a.go") => analyzer.analyzeFileContent(file, source);
  const exports = (source: string, file?: string) => analyze(source, file).symbols.map((s) => [s.name, s.kind]);

  it("lists capitalised top-level declarations, each name of a group, never lower-case ones", () => {
    const source = `package p
type T struct{ Field int; field int }
type I interface{ M() }
type Alias = T
type Num int
type hidden struct{}
var A, b, C = 1, 2, 3
var ( D = 1; e = 2 )
const ( E = iota; F )
func G() {}
func g() {}
var _ = func() { var Local = 1; _ = Local }
`;
    expect(exports(source)).toEqual([
      ["T", "Struct"], ["I", "Interface"], ["Alias", "Type"], ["Num", "Type"],
      ["A", "Variable"], ["C", "Variable"], ["D", "Variable"], ["E", "Constant"], ["F", "Constant"], ["G", "Function"],
    ]);
  });

  it("treats a Unicode upper-case first letter as exported, other scripts as not", () => {
    expect(exports("package p\nfunc Été() {}\nfunc été() {}\nfunc 名前() {}\n")).toEqual([["Été", "Function"]]);
  });

  it("lists the capitalised methods of a capitalised type, generic or pointer receiver, as overriding", () => {
    const { symbols } = analyze("package p\ntype T[K any] struct{}\ntype u struct{}\nfunc (t *T[K]) Get() {}\nfunc (T[K]) Put() {}\nfunc (t *T[K]) get() {}\nfunc (x u) Run() {}\n");
    expect(symbols.filter((s) => s.kind === "Method").map((s) => [s.name, s.id, s.parentSymbolId, s.overrides])).toEqual([
      ["Get", "/ws/pkg/a.go:T.Get", "/ws/pkg/a.go:T", true],
      ["Put", "/ws/pkg/a.go:T.Put", "/ws/pkg/a.go:T", true],
    ]);
  });

  it("marks go test functions of a _test.go file only", () => {
    const source = "package p\nfunc TestX(t *testing.T) {}\nfunc BenchmarkY(b *testing.B) {}\nfunc ExampleZ() {}\nfunc FuzzW(f *testing.F) {}\nfunc Testify() {}\nfunc Helper() {}\n";
    expect(analyze(source, "/ws/pkg/a_test.go").symbols.map((s) => [s.name, s.entryPoint])).toEqual([
      ["TestX", "convention:test-function"], ["BenchmarkY", "convention:test-function"], ["ExampleZ", "convention:test-function"],
      ["FuzzW", "convention:test-function"], ["Testify", undefined], ["Helper", undefined],
    ]);
    expect(analyze(source).symbols.every((s) => s.entryPoint === undefined)).toBe(true);
  });

  it("marks //export functions for cgo, and counts //go:linkname names as used", () => {
    const { symbols, nameUses } = analyze("package p\n\n//export Callback\nfunc Callback() {}\n\n// export NotADirective\nfunc Plain() {}\n\n//go:linkname localNow runtime.Nanotime\nfunc localNow() int64\n\n//go:linkname Pushed\nfunc Pushed() {}\n");
    expect(symbols.map((s) => [s.name, s.entryPoint])).toEqual([["Callback", "convention:cgo-export"], ["Plain", undefined], ["Pushed", undefined]]);
    expect(nameUses.bare).toEqual(expect.arrayContaining(["localNow", "Nanotime", "Pushed"]));
    expect(nameUses.bare).not.toContain("NotADirective");
  });

  it("splits bare names from selected members; declarations, receivers, packages, comments and strings are no use", () => {
    const { nameUses } = analyze(`package p
import (
  al "example.com/x/y"
  . "example.com/dot"
)
// Commented is not code
func (r *Recv) M() *Ret { return al.New(Bare, "Quoted") }
func F(v al.Type) { var s Local = v.Field; _ = s; Dotted() }
`);
    expect(nameUses.packageName).toBe("p");
    expect(nameUses.dotImport).toBe(true);
    expect(new Set(nameUses.members)).toEqual(new Set(["New", "Type", "Field"]));
    expect(nameUses.bare).toEqual(expect.arrayContaining(["Ret", "Bare", "Local", "Dotted", "al", "v", "s"]));
    for (const absent of ["Recv", "r", "M", "F", "Commented", "Quoted", "p", "y"]) expect(nameUses.bare, absent).not.toContain(absent);
  });

  it("keeps the declarations around a syntax error inside a body", () => {
    expect(exports("package p\nfunc A() {}\nfunc b() { x := }\nfunc C() {}\n")).toEqual([["A", "Function"], ["C", "Function"]]);
  });

  it("returns nothing for an empty file, and no package clause", () => {
    expect(analyze("")).toEqual({ symbols: [], dependencies: [], nameUses: { bare: [], members: [], supertypes: [] } });
  });

  it("refuses to analyse before initialisation", () => {
    expect(() => new NameUseSymbolAnalyzer("go", process.cwd()).analyzeFileContent("/a.go", "package p")).toThrow(/ensureInitialized/);
  });
});
