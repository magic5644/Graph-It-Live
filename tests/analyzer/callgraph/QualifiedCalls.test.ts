import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { type FileDeclaration, ownedMethod, QUALIFIED_PREFIX, qualifiedCandidates, type QualifiedMember, workspaceFolder } from "@/analyzer/callgraph/qualifiedCalls";
import type { SupportedLang } from "@/shared/callgraph-types";
import { normalizePath } from "@/shared/path";
import { NO_DECORATORS } from "../../testUtils";
import { grammarWasm } from "./treeSitterHarness";

const LANG_OF_EXT: Record<string, SupportedLang> = {
  ".go": "go", ".rs": "rust", ".java": "java", ".cs": "csharp", ".py": "python", ".ts": "typescript", ".js": "javascript",
};
const WASMS = ["go", "rust", "java", "c_sharp", "python", "typescript", "javascript"];
const QUERIES = ["go", "rust", "java", "csharp", "python", "typescript"];
const SQL_WASM = path.resolve("node_modules/sql.js/dist/sql-wasm.wasm");

type Files = Record<string, string>;
/** [title, files, expected CALLS as "file#symbol -> file#symbol"]. */
type Case = [string, Files, string[]];

describe("qualified calls (#507)", () => {
  let root: string;
  let run = 0;

  beforeAll(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "gil-qualified-")));
    const wasm = path.join(root, "dist/wasm");
    const queries = path.join(root, "dist/queries");
    await fs.mkdir(wasm, { recursive: true });
    await fs.mkdir(queries, { recursive: true });
    await fs.copyFile("node_modules/web-tree-sitter/web-tree-sitter.wasm", path.join(wasm, "tree-sitter.wasm"));
    for (const name of WASMS) {
      await fs.copyFile(grammarWasm(name), path.join(wasm, `tree-sitter-${name}.wasm`));
    }
    for (const lang of QUERIES) await fs.copyFile(`resources/queries/${lang}.scm`, path.join(queries, `${lang}.scm`));
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => fs.rm(root, { recursive: true, force: true }));

  /** Write `files` in a fresh workspace (its own root: Go reads go.mod there) and index them in `order`. */
  async function index(files: Files, order = Object.keys(files)) {
    const dir = path.join(root, `case${run++}`);
    for (const [name, source] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
      await fs.writeFile(path.join(dir, name), source);
    }
    const extractor = new GraphExtractor({ extensionPath: root, workspaceRoot: dir });
    const indexer = new CallGraphIndexer(SQL_WASM);
    await indexer.init();
    for (const name of order) {
      const lang = LANG_OF_EXT[path.extname(name)];
      if (!lang) continue;
      const file = normalizePath(path.join(dir, name));
      const result = await extractor.extractSource(file, lang, files[name]);
      indexer.indexFile(result.nodes, result.edges, file, lang, 1, NO_DECORATORS);
    }
    indexer.resolveExternalEdges();
    extractor.dispose();
    return { dir, indexer };
  }

  /** Resolved CALLS of `files` as "file#symbol -> file#symbol". */
  async function calls(files: Files, order?: string[], lines = false): Promise<string[]> {
    const { dir, indexer } = await index(files, order);
    const snapshot = indexer.getIndexSnapshot();
    indexer.dispose();
    const label = new Map(snapshot.nodes.map(n => [n.id, `${normalizePath(path.relative(dir, n.path))}#${n.name}`]));
    const line = new Map(snapshot.nodes.map(n => [n.id, `:${n.startLine}`]));
    return snapshot.edges.filter(e => e.typeRelation === "CALLS")
      .map(e => `${label.get(e.sourceId)} -> ${label.get(e.targetId)}${lines ? line.get(e.targetId) : ""}`).sort();
  }

  /** Same result whatever the indexing order: the decoy may be indexed first or last. */
  async function bothOrders(files: Files, lines = false): Promise<string[]> {
    const forward = await calls(files, undefined, lines);
    expect(await calls(files, Object.keys(files).reverse(), lines)).toEqual(forward);
    return forward;
  }

  /** `lines`: targets carry their 0-based line (`file#name:line`) to tell same-named methods of one file apart. */
  const check = (cases: Case[], lines = false) =>
    it.each(cases)("%s", async (_title, files, expected) => {
      expect(await bothOrders(files, lines)).toEqual(expected);
    });

  describe("calls on a field whose type is written (#988)", () => {
    const ts = "export class S { go(): void {} }\n";
    const decoy = "export class T { go(): void {} }\n";
    check([
      ["TypeScript: an imported type, renamed", {
        "s.ts": ts, "t.ts": decoy,
        "u.ts": 'import { S as Svc } from "./s";\nexport class U { constructor(private s: Svc) {} go(): void { this.s.go(); } }\n',
      }, ["u.ts#go -> s.ts#go"]],
      ["TypeScript: a type the file does not import links nowhere", {
        "s.ts": ts, "u.ts": 'import { X } from "./t";\nexport class U { s: S; x: X; run(): void { this.s.go(); } }\n', "t.ts": decoy,
      }, []],
      ["TypeScript: a method called on what a field's method returns", {
        "s.ts": ts, "t.ts": decoy, "f.ts": 'import { S } from "./s";\nexport class F { make(): S { return new S(); } }\n',
        "u.ts": 'import { F } from "./f";\nexport class U { constructor(private f: F) {} run(): void { this.f.make().go(); } }\n',
      }, ["f.ts#make -> s.ts#S", "u.ts#run -> f.ts#make", "u.ts#run -> s.ts#go"]],
      ["Python: an imported type", {
        "s.py": "class S:\n    def go(self): pass\n", "t.py": "class T:\n    def go(self): pass\n",
        "u.py": "from s import S\nclass U:\n    def __init__(self, s: S):\n        self.s = s\n    def run(self): self.s.go()\n",
      }, ["u.py#run -> s.py#go"]],
      ["Rust: a struct of another file", {
        "s.rs": "pub struct S;\nimpl S { pub fn go(&self) {} }\n", "t.rs": "pub struct T;\nimpl T { pub fn go(&self) {} }\n",
        "u.rs": "use crate::s::S;\npub struct U { s: S }\nimpl U { pub fn run(&self) { self.s.go(); } }\n",
      }, ["u.rs#run -> s.rs#go"]],
      ["C#: this._s like _s", {
        "S.cs": "namespace N; public class S { public void Go() {} }\n", "T.cs": "namespace N; public class T { public void Go() {} }\n",
        "U.cs": "namespace N; public class U { S _s; void Bare() { _s.Go(); } void This() { this._s.Go(); } }\n",
      }, ["U.cs#Bare -> S.cs#Go", "U.cs#This -> S.cs#Go"]],
    ]);
    // #1026: `?.` and `!.` give the edge of the plain dot, on every receiver; `T` declares the same name.
    check(["?.", "!."].map((dot): Case => [`C#: ${dot} on a field, this.field, a parameter and a local`, {
      "S.cs": "namespace N; public class S { public void Go() {} }\n", "T.cs": "namespace N; public class T { public void Go() {} }\n",
      "U.cs": `namespace N; public class U { S? _s; void Bare() { _s${dot}Go(); } void Local() { S? l = null; l${dot}Go(); } void Param(S? p) { p${dot}Go(); } void This() { this._s${dot}Go(); } }\n`,
    }, ["U.cs#Bare -> S.cs#Go", "U.cs#Local -> S.cs#Go", "U.cs#Param -> S.cs#Go", "U.cs#This -> S.cs#Go"]]));
    const generic = (name: string) => `namespace N; public class ${name} { public void Go() {} public void Gen<T>() {} }\n`;
    const typed = { "S.cs": generic("S"), "T.cs": generic("T") };
    check([
      ["C#: a call on a property (#1026)", {
        ...typed,
        "U.cs": "namespace N; public class U { public S Svc { get; set; } public T T { get; } public S? Opt { get; } public dynamic Dyn { get; } void Bare() { Svc.Go(); } void Named() { T.Go(); } void Cond() { Opt?.Go(); } void Untyped() { Dyn.Go(); } }\n",
      }, ["U.cs#Bare -> S.cs#Go", "U.cs#Cond -> S.cs#Go", "U.cs#Named -> T.cs#Go"]],
      ["C#: a field and a property assigned in the constructor (#1026)", {
        ...typed,
        "U.cs": "namespace N; public class U { readonly S _s; T Svc { get; } public U(S s, T svc) { _s = s ?? throw new E(); Svc = svc; } void Field() { _s.Go(); } void Prop() { Svc.Go(); } void Untyped() { var v = Make(); v = s; v.Go(); } }\n",
      }, ["U.cs#Field -> S.cs#Go", "U.cs#Prop -> T.cs#Go"]],
      ["Java: a field assigned in the constructor (#1026)", {
        "S.java": "class S { void go() {} }\n", "T.java": "class T { void go() {} }\n",
        "U.java": "class U { final S s; U(S x) { s = x; } void field() { s.go(); } void untyped() { var v = make(); v = x; v.go(); } }\n",
      }, ["U.java#field -> S.java#go"]],
      ["C#: a call with type arguments (#1026)", {
        ...typed,
        "U.cs": "namespace N; public class U { S _s; void Dot() { _s.Gen<int>(); } void Cond() { this._s?.Gen<int>(); } void Own() { Mine<int>(); } void This() { this.Mine<int>(); } void Mine<X>() {} void Untyped() { var u = Make(); u.Gen<int>(); } }\n",
      }, ["U.cs#Cond -> S.cs#Gen", "U.cs#Dot -> S.cs#Gen", "U.cs#Own -> U.cs#Mine", "U.cs#This -> U.cs#Mine"]],
    ]);
    check([
      ["C#: ?. on a delegate, an untyped value and an indexer links nowhere", {
        "S.cs": "namespace N; public class S { public void Invoke() {} public void Go() {} }\n",
        "U.cs": "namespace N; public class U { event System.Action Ev; void A() { Ev?.Invoke(); } void B() { var u = Make(); u?.Go(); u!.Go(); } void C(S[] a) { a?[0].Go(); } }\n",
      }, []],
      ["C#: ?. on a static member reads the member, as a plain dot does", {
        "S.cs": "namespace N; public class S { public static S Current; public void Go() {} }\n",
        "U.cs": "namespace N; public class U { void Cond(S x) { x?.S.Go(); } void Dot(S x) { x.S.Go(); } }\n",
      }, ["U.cs#Cond -> S.cs#Go", "U.cs#Dot -> S.cs#Go"]],
    ]);
    check([
      ["Rust: two structs of the same file", {
        "u.rs": "struct A;\nimpl A { fn go(&self) {} }\nstruct B;\nimpl B { fn go(&self) {} }\nstruct U { b: B }\nimpl U { fn run(&self) { self.b.go(); } }\n",
      }, ["u.rs#run -> u.rs#go:3"]],
    ], true);
  });

  describe("Go", () => {
    const base = {
      "go.mod": "module example.com/probe\n\ngo 1.22\n",
      "mathx/m.go": "package mathx\n\nfunc Add(a, b int) int { return a + b }\n",
      "decoy/d.go": "package decoy\n\nfunc Add(a, b int) int { return a - b }\n",
    };
    const main = (imports: string, body: string) => ({ ...base, "main.go": `package main\n\n${imports}\n\nfunc Run() int { ${body} }\n` });
    const mathx = 'import "example.com/probe/mathx"';

    check([
      ["links pkg.F() to the imported package, never to a same-named function elsewhere", main(mathx, "return mathx.Add(1, 2)"), ["main.go#Run -> mathx/m.go#Add"]],
      ["follows an alias and ignores a /vN suffix", {
        ...main('import (\n\tm "example.com/probe/mathx"\n\t"example.com/probe/decoy/v2"\n)', "return m.Add(1, 2) + decoy.Add(1, 2)"),
        "decoy/v2/x.go": "package decoy\n\nfunc Add(a int) int { return a }\n",
      }, ["main.go#Run -> decoy/v2/x.go#Add", "main.go#Run -> mathx/m.go#Add"]],
      ["reads the nearest go.mod of a module nested in the workspace", {
        "svc/go.mod": "module example.com/svc\n",
        "svc/lib/l.go": "package lib\n\nfunc Add(a int) int { return a }\n",
        "decoy/d.go": base["decoy/d.go"],
        "svc/main.go": 'package main\n\nimport "example.com/svc/lib"\n\nfunc Run() int { return lib.Add(1) }\n',
      }, ["svc/main.go#Run -> svc/lib/l.go#Add"]],
      ["finds go.mod in a parent directory and a package at the module root", {
        ...base,
        "root.go": "package probe\n\nfunc Add(a int) int { return a }\n",
        "cmd/app/main.go": 'package main\n\nimport "example.com/probe"\n\nfunc Run() int { return probe.Add(1) }\n',
      }, ["cmd/app/main.go#Run -> root.go#Add"]],
      ["creates no edge for a standard library package", main('import "fmt"', "return fmt.Add(1, 2)"), []],
      ["creates no edge for a package of another module", main('import "github.com/other/mathx"', "return mathx.Add(1, 2)"), []],
      ["creates no edge for a path outside the module via ..", main('import "example.com/probe/../decoy"', "return decoy.Add(1, 2)"), []],
      ["creates no edge when a local variable shadows the package name", main(mathx, "mathx := 3\n\t_ = mathx\n\treturn mathx.Add(1, 2)"), []],
      ["creates no edge for a function the package does not declare", main(mathx, "return mathx.Missing(1, 2)"), []],
      ["keeps a call on a receiver that is not an import (unchanged by-name matching)", {
        "a.go": "package a\n\ntype T struct{}\n\nfunc (T) Add(a int) int { return a }\n",
        "main.go": "package main\n\nfunc Run(t T) int { return t.Add(1) }\n",
      }, ["main.go#Run -> a.go#Add"]],
    ]);

    /** Extract one Go file as if the workspace were `workspaceRoot`; the CALLS targets it produced. */
    async function targets(workspaceRoot: string, file: string, source: string): Promise<string[]> {
      const extractor = new GraphExtractor({ extensionPath: root, workspaceRoot });
      const result = await extractor.extractSource(file, "go", source);
      extractor.dispose();
      return result.edges.filter(e => e.typeRelation === "CALLS").map(e => e.targetId);
    }

    it("reads no go.mod outside the workspace, even in a sibling directory sharing its name prefix", async () => {
      const dir = path.join(root, `sibling${run++}`);
      await fs.mkdir(`${dir}-other`, { recursive: true });
      await fs.writeFile(path.join(`${dir}-other`, "go.mod"), "module example.com/x\n");
      expect(await targets(dir, normalizePath(path.join(`${dir}-other`, "main.go")),
        'package main\n\nimport "example.com/x/lib"\n\nfunc Run() { lib.Add(1) }\n')).toEqual([]);
    });

    it("computes the folder of a Windows workspace (drive letter, backslashes)", async () => {
      const original = fs.readFile.bind(fs) as (...args: unknown[]) => Promise<unknown>;
      vi.spyOn(fs, "readFile").mockImplementation(((file: Parameters<typeof fs.readFile>[0], ...rest: unknown[]) => {
        const name = normalizePath(String(file));
        if (name === "c:/ws/go.mod") return Promise.resolve("module example.com/probe\n");
        return name.startsWith("c:/ws/") ? Promise.reject(new Error("ENOENT")) : original(file, ...rest);
      }) as typeof fs.readFile);
      expect(await targets("C:\\ws", "C:\\ws\\cmd\\main.go", `package main\n\n${mathx}\n\nfunc Run() int { return mathx.Add(1) }\n`))
        .toEqual([`${QUALIFIED_PREFIX}${JSON.stringify(["folder", "mathx", "Add"])}`]);
    });
  });

  describe("Rust", () => {
    const base = {
      "src/mathx.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
      "src/decoy.rs": "pub fn add(a: i32, b: i32) -> i32 { a - b }\n",
    };
    const main = (source: string, extra: Files = {}) => ({ ...base, ...extra, "src/main.rs": source });

    check([
      ["links module::f() to the module file, never to a same-named function elsewhere",
        main("mod mathx;\nmod decoy;\n\nfn run() -> i32 { mathx::add(1, 2) }\n"), ["src/main.rs#run -> src/mathx.rs#add"]],
      ["reads the last module segment of a path and a mod.rs directory", main(
        "fn run() -> i32 { crate::mathx::twice(1) + crate::mathx::add(1, 2) }\n",
        { "src/mathx/mod.rs": "pub fn twice(a: i32) -> i32 { 2 * a }\n", "src/decoy/mod.rs": "pub fn twice(a: i32) -> i32 { a }\n" },
      ), ["src/main.rs#run -> src/mathx.rs#add", "src/main.rs#run -> src/mathx/mod.rs#twice"]],
      ["follows `use ... as`", main("use crate::mathx as m;\n\nfn run() -> i32 { m::add(1, 2) }\n"), ["src/main.rs#run -> src/mathx.rs#add"]],
      ["links Type::f() to the file that declares the type", {
        "src/a.rs": "pub struct Foo;\nimpl Foo { pub fn make() -> Foo { Foo } }\n",
        "src/b.rs": "pub struct Bar;\nimpl Bar { pub fn make() -> Bar { Bar } }\n",
        "src/main.rs": "fn run() { Foo::make(); }\n",
      }, ["src/main.rs#run -> src/a.rs#make"]],
      ["keeps in-file matching for Self::, self:: and an inline module",
        main("mod inner { pub fn add() {} }\nstruct S;\nimpl S {\n  fn helper() {}\n  fn go() { Self::helper(); }\n}\nfn run() { inner::add(); }\n"),
        ["src/main.rs#go -> src/main.rs#helper", "src/main.rs#run -> src/main.rs#add"]],
      ["known limits: an inline module links nowhere; crate:: keeps matching by name", {
        "src/a.rs": "pub struct Foo;\npub mod b { pub fn f() {} }\n",
        "src/decoy.rs": "pub fn only() {}\n",
        "src/main.rs": "fn up() { crate::only(); }\nfn run() { b::f(); }\n",
      }, ["src/main.rs#up -> src/decoy.rs#only"]],
      ["links Type::f() to the impl of that type, in another file and beside a second type", {
        "src/a.rs": "pub struct Foo;\npub struct Other;\nimpl Other { pub fn make() {} }\n",
        "src/c.rs": "impl Foo { pub fn make() {} }\n",
        "src/main.rs": "fn run() { Foo::make(); }\n",
      }, ["src/main.rs#run -> src/c.rs#make"]],
      ["reads the impl type through generics, paths and trait impls", {
        "src/a.rs": "pub struct W<T>(T);\nimpl<T> W<T> { pub fn wrap() {} }\npub struct P;\nimpl crate::t::Tr for P { fn tr() {} }\nimpl Tr for Q { fn q() {} }\nimpl (u8, u8) { fn tuple() {} }\n",
        "src/main.rs": "fn run() { W::wrap(); P::tr(); Q::q(); }\n",
      }, ["src/main.rs#run -> src/a.rs#q", "src/main.rs#run -> src/a.rs#tr", "src/main.rs#run -> src/a.rs#wrap"]],
      ["links Trait::f(&x) to the impls of the trait, and Type::f() to the impl of a trait", {
        "src/a.rs": "pub trait Tr { fn f(&self) -> i32; }\npub struct P;\nimpl Tr for P { fn f(&self) -> i32 { 1 } }\n",
        "src/b.rs": "pub trait Other { fn f(&self) -> i32; }\npub struct Q;\nimpl Other for Q { fn f(&self) -> i32 { 2 } }\n",
        "src/main.rs": "fn run(p: &P) -> i32 { Tr::f(p) + P::f(p) }\n",
      }, ["src/main.rs#run -> src/a.rs#f"]],
      ["links Trait::f() to the default method of the trait", {
        "src/a.rs": "pub trait Tr { fn f(&self) -> i32 { 1 } }\n",
        "src/b.rs": "pub trait Other { fn f(&self) -> i32 { 2 } }\n",
        "src/main.rs": "fn run(x: &dyn Tr) -> i32 { Tr::f(x) }\n",
      }, ["src/main.rs#run -> src/a.rs#f"]],
      ["reads a path in the impl type", {
        "src/a.rs": "pub struct Foo;\nimpl m::Foo { pub fn make() {} }\n",
        "src/main.rs": "fn run() { Foo::make(); }\n",
      }, ["src/main.rs#run -> src/a.rs#make"]],
      ["creates no edge for a standard library path or an unknown module",
        main("fn run() { std::mem::swap(&mut 1, &mut 2); nowhere::add(1, 2); }\n", { "src/swap.rs": "pub fn swap() {}\n" }), []],
    ]);
  });

  describe("Rust aliases and typed receivers (#522)", () => {
    const files = (forms: string, extra: Files = {}): Files => ({
      "src/math.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
      "src/other.rs": "pub fn add(a: i32, b: i32) -> i32 { a - b }\n",
      "src/calc.rs": "pub struct Calc;\nimpl Calc { pub fn compute(&self, x: i32) -> i32 { x } }\npub struct OtherCalc;\nimpl OtherCalc { pub fn compute(x: i32) -> i32 { x } }\n",
      ...extra,
      "src/forms.rs": forms,
    });
    const header = "use crate::math::add as sum;\nuse crate::calc::{Calc, OtherCalc};\n";

    check([
      ["links an aliased function to the module it is imported from", files(`${header}pub fn aliased() -> i32 { sum(1, 2) }\n`),
        ["src/forms.rs#aliased -> src/math.rs#add:0"]],
      ["links a function aliased inside a grouped use", files("use crate::math::{add as sum, sub};\npub fn aliased() -> i32 { sum(1, 2) }\n"),
        ["src/forms.rs#aliased -> src/math.rs#add:0"]],
      ["links a function aliased inside a nested group and a bare module path", files("use crate::{math::{add as sum}};\nuse other::add as minus;\npub fn f() -> i32 { sum(1, 2) + minus(1, 2) }\n"),
        ["src/forms.rs#f -> src/math.rs#add:0", "src/forms.rs#f -> src/other.rs#add:0"]],
      ["does not link a same-named function of another module", files(`${header}pub fn aliased() -> i32 { sum(1, 2) }\n`, { "src/forms2.rs": "pub fn sum() {}\n" }),
        ["src/forms.rs#aliased -> src/math.rs#add:0"]],
      ["creates no edge for an alias of crate/self/super items, and a local binding shadows the alias", files(
        "use crate::add as a;\nuse super::add as b;\nuse crate::math::add as sum;\npub fn f(sum: fn(i32) -> i32) -> i32 { a(1) + b(1) + sum(1) }\n", { "src/a.rs": "pub fn a() {}\n" }), []],
      ["creates no edge and does not throw on a malformed use", files("use crate::math::add as ;\nuse {x as};\npub fn f() -> i32 { sum(1, 2) }\n"), []],
      ["links a method call to the type its parameter is declared with", files(`${header}pub fn method(c: &Calc) -> i32 { c.compute(3) }\n`),
        ["src/forms.rs#method -> src/calc.rs#compute:1"]],
      ["links a method call on an annotated let, mut parameter and generic type", files(
        `${header}pub fn f(mut a: Calc, b: &mut Calc<i32>) -> i32 { let c: OtherCalc = make(); a.compute(1) + b.compute(2) + c.compute(3) }\n`),
        ["src/forms.rs#f -> src/calc.rs#compute:1", "src/forms.rs#f -> src/calc.rs#compute:3"]],
      ["links an associated call on a unit struct value to its own impl", files(`${header}pub fn via_new() -> i32 { OtherCalc.compute(1) }\n`),
        ["src/forms.rs#via_new -> src/calc.rs#compute:3"]],
      ["follows a type alias through use as", files("use crate::calc::OtherCalc as O;\npub fn f() -> i32 { O.compute(1) }\n"),
        ["src/forms.rs#f -> src/calc.rs#compute:3"]],
      ["creates no edge for a receiver of unknown or ambiguous type", files(
        `${header}pub fn f(v: Vec<Calc>, w: Calc) -> i32 { let c = Calc; let w: OtherCalc = make(); v.compute(1) + c.compute(2) + w.compute(3) + d.compute(4) }\n`), []],
    ], true);
  });

  describe("aliases and typed receivers in the other languages (#522)", () => {
    check([
      ["TypeScript: links an aliased named import", {
        "math.ts": "export function add(a: number) { return a; }\n",
        "other.ts": "export function add(a: number) { return -a; }\n",
        "forms.ts": "import { add as sum } from './math';\nexport function aliased() { return sum(1); }\n",
      }, ["forms.ts#aliased -> math.ts#add"]],
      ["TypeScript: links a method call on a typed receiver (#499)", {
        "calc.ts": "export class Calc { compute(x: number) { return x; } }\n",
        "forms.ts": "import { Calc } from './calc';\nexport function method(c: Calc) { return c.compute(1); }\n",
      }, ["forms.ts#method -> calc.ts#compute"]],
      ["Python: links an aliased from-import", {
        "math_mod.py": "def add(a):\n    return a\n",
        "other.py": "def add(a):\n    return -a\n",
        "forms.py": "from math_mod import add as sum_\n\ndef aliased():\n    return sum_(1)\n",
      }, ["forms.py#aliased -> math_mod.py#add"]],
      ["Python: links a method call on a typed receiver (#499)", {
        "calc.py": "class Calc:\n    def compute(self, x):\n        return x\n",
        "forms.py": "from calc import Calc\n\ndef method(c: Calc):\n    return c.compute(1)\n",
      }, ["forms.py#method -> calc.py#compute"]],
      ["Go: links a method call on a typed receiver", {
        "calc.go": "package p\n\ntype Calc struct{}\n\nfunc (Calc) Compute(x int) int { return x }\n",
        "forms.go": "package p\n\nfunc Method(c Calc) int { return c.Compute(1) }\n",
      }, ["forms.go#Method -> calc.go#Compute"]],
      ["Java: links a method call on a typed receiver", {
        "Calc.java": "class Calc { int compute(int x) { return x; } }\n",
        "Forms.java": "class Forms { int method(Calc c) { return c.compute(1); } }\n",
      }, ["Forms.java#method -> Calc.java#compute"]],
      ["C#: links a method call on a typed receiver (#499)", {
        "Calc.cs": "class Calc { public int Compute(int x) { return x; } }\n",
        "Forms.cs": "class Forms { int Method(Calc c) { return c.Compute(1); } }\n",
      }, ["Forms.cs#Method -> Calc.cs#Compute"]],
      ["C#: a using alias of a type links its static call", {
        "Calc.cs": "namespace N { class Calc { public static int Compute(int x) { return x; } } }\n",
        "Other.cs": "class Other { public static int Compute(int x) { return -x; } }\n",
        "Forms.cs": "using C = N.Calc;\nusing D = Calc;\nusing static N.Calc;\nusing N;\nclass Forms { int Method() { return C.Compute(1) + D.Compute(2); } }\n",
      }, ["Forms.cs#Method -> Calc.cs#Compute"]],
      ["C#: a foreach variable named like a type links nowhere (#505)", {
        "Calc.cs": "class Calc { public static int Compute(int x) { return x; } }\n",
        "Forms.cs": "class Forms { void Method(System.Collections.Generic.List<Other> xs) { foreach (var Calc in xs) Calc.Compute(1); } }\n",
      }, []],
      ["C#: a using alias of a generic type, or shadowed by a variable, links nowhere", {
        "Calc.cs": "class Calc { public static int Compute(int x) { return x; } }\n",
        "Forms.cs": "using L = System.Collections.Generic.List<int>;\nusing C = Calc;\nclass Forms { int Method(int C) { return L.Compute(1) + C.Compute(1); } }\n",
      }, []],
    ]);
  });

  describe("receiver types across files (#499)", () => {
    // Two classes declare `compute`: a call reaches the one its receiver is proven to be, never the other.
    const ts = (forms: string, extra: Files = {}): Files => ({
      "service.ts": "export class Calculator {\n  compute(x: number) { return x * 2; }\n  static create() { return 0; }\n}\n"
        + "export class OtherCalculator { compute(x: number) { return x * 3; } }\n",
      "decoy.ts": "export function compute(x: number) { return x; }\nexport function get(k: string) { return k; }\nexport function log(m: string) { return m; }\n",
      ...extra,
      "forms.ts": forms,
    });
    const calculator = "import { Calculator, OtherCalculator } from './service';\n";
    const py = (forms: string, extra: Files = {}): Files => ({
      "service.py": "class Calculator:\n    def compute(self, x):\n        return x * 2\n\n    @staticmethod\n    def create():\n        return 0\n\n"
        + "class OtherCalculator:\n    def compute(self, x):\n        return x * 3\n",
      "decoy.py": "def compute(x):\n    return x\n",
      ...extra,
      "forms.py": forms,
    });
    const pyImport = "from service import Calculator, OtherCalculator\n\n";

    check([
      ["TS: a typed parameter reaches its class's method", ts(`${calculator}export function m(c: Calculator) { return c.compute(3); }\n`),
        ["forms.ts#m -> service.ts#compute:1"]],
      ["TS: an aliased import keeps its class apart from a same-named one", ts(
        "import { Calculator as Calc, OtherCalculator as Other } from './service';\nexport function m(a: Calc, b: Other) { return a.compute(1) + b.compute(2); }\n"),
        ["forms.ts#m -> service.ts#compute:1", "forms.ts#m -> service.ts#compute:4"]],
      ["TS: a construction, an inferred variable, a static call and a type-only import", ts(
        "import { Calculator } from './service';\nimport type { OtherCalculator } from './service';\n"
        + "export function m(o: OtherCalculator) { const c = new Calculator(); return new Calculator().compute(1) + c.compute(2) + o.compute(3) + Calculator.create().compute(4); }\n"),
        ["forms.ts#m -> service.ts#Calculator:0", "forms.ts#m -> service.ts#compute:1", "forms.ts#m -> service.ts#compute:4", "forms.ts#m -> service.ts#create:2"]],
      ["TS: follows a barrel re-export and a default-exported class", ts(
        "import { Calculator } from './index';\nimport Calc from './calc';\nexport function m(a: Calculator, b: Calc) { return a.compute(1) + b.compute(2); }\n", {
          "index.ts": "export { Calculator } from './service';\n",
          "calc.ts": "export default class Calc { compute(x: number) { return x; } }\n",
        }), ["forms.ts#m -> calc.ts#compute:0", "forms.ts#m -> service.ts#compute:1"]],
      ["TS: an abstract class's own method", ts("import { Base } from './base';\nexport function m(b: Base) { return b.compute(1); }\n", {
        "base.ts": "export abstract class Base { compute(x: number) { return x; } }\n",
      }), ["forms.ts#m -> base.ts#compute:0"]],
      ["TS: no method edge for a union, an unknown or untyped receiver, or a rebinding", ts(
        `${calculator}export function m(u: Calculator | OtherCalculator, x: Unknown, y, z = 1) {\n`
        + "  let r = new Calculator();\n  r = make();\n  return u.compute(1) + x.compute(2) + y.compute(3) + r.compute(4);\n}\n"),
        ["forms.ts#m -> service.ts#Calculator:0"]],
      ["TS: no edge when a local binding shadows the imported class", ts(
        `${calculator}export function m(Calculator: any) { return Calculator.compute(1); }\n`), []],
      ["TS: no edge for an inherited method (inheritance is not followed)", ts(
        "import { Sub } from './sub';\nexport function m(s: Sub) { return s.compute(1); }\n", {
          "sub.ts": "import { Calculator } from './service';\nexport class Sub extends Calculator { other() { return 1; } }\n",
        }), []],
      ["TS: builtin and global receivers never reach a user function", ts(
        "export function m(map: Map<string, number>) { console.log('x'); return map.get('k') + Math.round(1); }\n"), []],
      ["Python: a typed parameter, an alias, a construction and a static method", py(
        "from service import Calculator, OtherCalculator as Other\n\ndef m(c: Calculator, o: Other):\n"
        + "    return c.compute(1) + o.compute(2) + Calculator().compute(3) + Calculator.create()\n"),
        ["forms.py#m -> service.py#Calculator:0", "forms.py#m -> service.py#compute:1", "forms.py#m -> service.py#compute:9", "forms.py#m -> service.py#create:5"]],
      ["Python: an annotated assignment and a class instance variable", py(
        `${pyImport}def m():\n    c: Calculator = make()\n    o = OtherCalculator()\n    return c.compute(1) + o.compute(2)\n`),
        ["forms.py#m -> service.py#OtherCalculator:8", "forms.py#m -> service.py#compute:1", "forms.py#m -> service.py#compute:9"]],
      ["Python: the last definition of a redefined method, never a nested function of the same name", py(
        "from calc import Calc\n\ndef m(c: Calc):\n    return c.compute(1)\n", {
          "calc.py": "class Calc:\n    def compute(self):\n        return 1\n\n    def compute(self):\n        def compute():\n            return 0\n        return 2\n",
        }), ["forms.py#m -> calc.py#compute:4"]],
      ["Python: no method edge for a union, Optional, an untyped or rebound receiver", py(
        `${pyImport}def m(u: Calculator | OtherCalculator, o: Optional[Calculator], y, c: Calculator):\n`
        + "    c = OtherCalculator()\n    return u.compute(1) + o.compute(2) + y.compute(3) + c.compute(4)\n"),
        ["forms.py#m -> service.py#OtherCalculator:8"]],
      ["Python: no edge when a local name shadows the imported class, or for a module-qualified type", py(
        `import service\n${pyImport}def m(c: Calculator, s: service.Calculator):\n    Calculator = make()\n    return c.compute(1) + s.compute(2)\n`), []],
      ["Java: a typed parameter reaches its class, never the other one", {
        "Calculator.java": "class Calculator { int compute(int x) { return x * 2; } }\n",
        "OtherCalculator.java": "class OtherCalculator { int compute(int x) { return x * 3; } }\n",
        "Forms.java": "class Forms { int m(Calculator c, String s) { s.length(); return c.compute(1); } }\n",
      }, ["Forms.java#m -> Calculator.java#compute:0"]],
      ["C#: a typed parameter and a var reach their class, never the other one", {
        "Calculator.cs": "class Calculator { public int Compute(int x) { return x * 2; } }\n",
        "OtherCalculator.cs": "class OtherCalculator { public int Compute(int x) { return x * 3; } }\n",
        "Forms.cs": "class Forms { int M(Calculator c) { var o = new OtherCalculator(); return c.Compute(1) + o.Compute(2); } }\n",
      }, ["Forms.cs#M -> Calculator.cs#Compute:0", "Forms.cs#M -> OtherCalculator.cs#Compute:0"]],
      ["Go: a typed receiver reaches its type's method, a package call a function only", {
        "go.mod": "module example.com/probe\n",
        "calc.go": "package p\n\ntype Calc struct{}\n\nfunc (c *Calc) Compute(x int) int { return x }\n",
        "other.go": "package p\n\ntype Other struct{}\n\nfunc (Other) Compute(x int) int { return -x }\n",
        "lib/l.go": "package lib\n\ntype T struct{}\n\nfunc (T) Compute() int { return 0 }\n",
        "forms.go": "package p\n\nimport \"example.com/probe/lib\"\n\nfunc M(c *Calc) int { o := Other{}; return c.Compute(1) + o.Compute(2) + lib.Compute() }\n",
      }, ["forms.go#M -> calc.go#Compute:4", "forms.go#M -> other.go#Compute:4"]],
      ["JS: a constructed variable reaches its class; an untyped parameter links nowhere", {
        "service.js": "export class Calculator { compute(x) { return x * 2; } }\nexport class OtherCalculator { compute(x) { return x * 3; } }\n",
        "forms.js": "import { Calculator } from './service.js';\nexport function m(d) { const c = new Calculator(); return c.compute(1) + d.compute(2); }\n",
      }, ["forms.js#m -> service.js#Calculator:0", "forms.js#m -> service.js#compute:0"]],
      ["TS: a file with no import links no member call", ts("export function m(c) { return c.compute(1) + Calculator.compute(2); }\n"), []],
      ["Java: no edge for a variable of unknown type; a reassigned parameter keeps its type", {
        "Calculator.java": "class Calculator { int compute(int x) { return x * 2; } }\n",
        "OtherCalculator.java": "class OtherCalculator { int compute(int x) { return x * 3; } }\n",
        "Forms.java": "class Forms { int m(Calculator c) { var x = make(); c = other(); return x.compute(1) + c.compute(2); } }\n",
      }, ["Forms.java#m -> Calculator.java#compute:0"]],
      ["C#: no edge for a variable of unknown type; a reassigned parameter keeps its type", {
        "Calculator.cs": "class Calculator { public int Compute(int x) { return x * 2; } }\n",
        "OtherCalculator.cs": "class OtherCalculator { public int Compute(int x) { return x * 3; } }\n",
        "Forms.cs": "class Forms { int M(Calculator c) { var x = Make(); c = Other(); return x.Compute(1) + c.Compute(2); } }\n",
      }, ["Forms.cs#M -> Calculator.cs#Compute:0"]],
      ["Go: no edge for a variable of unknown type or a rebound parameter, never by name", {
        "calc.go": "package p\n\ntype Calc struct{}\n\nfunc (Calc) Compute(x int) int { return x }\n",
        "forms.go": "package p\n\nfunc M(c Calc) int { x := make(); c = other(); return x.Compute(1) + c.Compute(2) }\n",
      }, []],
    ], true);
  });

  describe("Java", () => {
    const base = {
      "Util.java": "public class Util { public static int add(int a, int b) { return a + b; } }\n",
      "Decoy.java": "public class Decoy { public static int add(int a, int b) { return a - b; } }\n",
    };
    const main = (body: string, extra: Files = {}) => ({ ...base, "Main.java": `public class Main { int run() { ${body} } }\n`, ...extra });

    check([
      ["links Type.f() to the method of that class, whatever the homonym or order", main("return Util.add(1, 2);"), ["Main.java#run -> Util.java#add"]],
      ["reads the class of a package-qualified receiver", main("return com.acme.Util.add(1, 2);"), ["Main.java#run -> Util.java#add"]],
      ["links a call to a nested class and to the declaring class of the same file", {
        ...base,
        "Outer.java": "public class Outer {\n  static class Inner { static int add() { return 1; } }\n  int run() { return Inner.add() + Outer.helper(); }\n  static int helper() { return 2; }\n}\n",
      }, ["Outer.java#run -> Outer.java#add", "Outer.java#run -> Outer.java#helper"]],
      ["links an overloaded method to one overload", main("return Util.add(1);", {
        "Util.java": "public class Util {\n  static int add(int a) { return a; }\n  static int add(String a) { return 1; }\n}\n",
      }), ["Main.java#run -> Util.java#add"]],
      ["creates no edge for a library class or an unknown member", main("return Math.add(1, 2) + Util.missing();"), []],
      ["creates no edge when a variable is declared with the qualifier's name", main("", {
        "Main.java": "public class Main { int run(Object Util) { return Util.add(1, 2); } }\n",
      }), []],
    ]);
  });

  describe("C#", () => {
    const base = {
      "M.cs": "public static class M { public static int Add(int a, int b) { return a + b; } }\n",
      "D.cs": "public static class D { public static int Add(int a, int b) { return a - b; } }\n",
    };
    const main = (body: string, extra: Files = {}) => ({ ...base, "P.cs": `public class P { public static int Run() { ${body} } }\n`, ...extra });

    check([
      ["links Type.F() to the method of that class, whatever the order", main("return M.Add(1, 2);"), ["P.cs#Run -> M.cs#Add"]],
      ["reads the class of a namespace-qualified receiver", main("return Acme.Tools.M.Add(1, 2);"), ["P.cs#Run -> M.cs#Add"]],
      ["leaves an unqualified call through `using static` to name matching", main("return Add(1, 2);", {
        "P.cs": "using static M;\npublic class P { public static int Run() { return Add(1, 2); } }\n",
      }), ["P.cs#Run -> D.cs#Add"]],
      ["creates no edge for a library class or an unknown member; a property named like its type is read as that type", main("", {
        "Console.cs": "public class Other { public static void WriteLine() {} }\n",
        "P.cs": "public class P {\n  public M M { get; }\n  public int Run() { Console.WriteLine(); return M.Missing() + M.Add(1, 2); }\n}\n",
      }), ["P.cs#Run -> M.cs#Add"]],
    ]);
  });

  describe("C# using alias namespaces (#537)", () => {
    const target = "namespace Bench { public static class MathUtil { public static int Add(int a, int b) { return a + b; } } }\n";
    const decoy = "namespace Other { public static class MathUtil { public static int Add(int a, int b) { return a - b; } } }\n";
    const use = (usings: string, body = "return M.Add(1, 2);") =>
      `${usings}\nnamespace Bench { public static class AliasUse { public static int Run() { ${body} } } }\n`;

    check([
      ["links the alias to the type of the declared namespace, never a homonym of another or the global namespace", {
        "MathUtil.cs": target, "Other.cs": decoy, "Global.cs": "public static class MathUtil { public static int Add(int a, int b) { return a * b; } }\n",
        "AliasUse.cs": use("using M = Bench.MathUtil;"),
      }, ["AliasUse.cs#Run -> MathUtil.cs#Add"]],
      ["reads file-scoped namespaces and global::", {
        "MathUtil.cs": "namespace Bench;\npublic static class MathUtil { public static int Add(int a, int b) { return a + b; } }\n",
        "Other.cs": "namespace Other;\npublic static class MathUtil { public static int Add(int a, int b) { return a - b; } }\n",
        "AliasUse.cs": use("using M = global::Bench.MathUtil;"),
      }, ["AliasUse.cs#Run -> MathUtil.cs#Add"]],
      ["reads an alias declared in a namespace from that namespace too, unless global:: pins it", {
        "Inner.cs": "namespace Bench.Tools { public static class MathUtil { public static int Add(int a) { return a; } } }\n",
        "Top.cs": "namespace Tools { public static class MathUtil { public static int Sub(int a) { return a; } } }\n",
        "Other.cs": "namespace Other.Tools { public static class MathUtil { public static int Add(int a) { return -a; } public static int Sub(int a) { return -a; } } }\n",
        "AliasUse.cs": "namespace Bench { using M = Tools.MathUtil; using G = global::Tools.MathUtil;\n  public static class AliasUse { public static int Run() { return M.Add(1) + G.Sub(1) + G.Add(1); } } }\n",
      }, ["AliasUse.cs#Run -> Inner.cs#Add", "AliasUse.cs#Run -> Top.cs#Sub"]],
      ["binds the qualifier in the innermost namespace declaring it, never an outer one too", {
        "Inner.cs": "namespace Bench.Tools { public static class MathUtil { public static int Add(int a) { return a; } } }\n",
        "Top.cs": "namespace Tools { public static class MathUtil { public static int Add(int a) { return -a; } } }\n",
        "AliasUse.cs": "namespace Bench { using M = Tools.MathUtil;\n  public static class AliasUse { public static int Run() { return M.Add(1); } } }\n",
      }, ["AliasUse.cs#Run -> Inner.cs#Add"]],
      ["links global::Type to the global namespace", {
        "Global.cs": "public static class MathUtil { public static int Add(int a) { return a; } }\n", "MathUtil.cs": target,
        "AliasUse.cs": use("using M = global::MathUtil;", "return M.Add(1);"),
      }, ["AliasUse.cs#Run -> Global.cs#Add"]],
      ["links a type nested in a record struct", {
        "R.cs": "public record struct R { public static class In { public static int Add(int a) { return a; } } }\n",
        "Other.cs": "namespace Other { public record struct R { public static class In { public static int Add(int a) { return -a; } } } }\n",
        "AliasUse.cs": use("using I = R.In;", "return I.Add(1);"),
      }, ["AliasUse.cs#Run -> R.cs#Add"]],
      ["links an alias of a nested type to the method of that nested type", {
        "Outer.cs": "namespace Bench { public static class Outer { public static class Inner { public static int Add(int a) { return a; } } } }\n",
        "Flat.cs": "namespace Bench { public static class Inner { public static int Add(int a) { return -a; } } }\n",
        "AliasUse.cs": use("using M = Bench.Outer.Inner;", "return M.Add(1);"),
      }, ["AliasUse.cs#Run -> Outer.cs#Add"]],
      ["creates no edge when no type of that name is declared in the aliased namespace", {
        "MathUtil.cs": target, "Other.cs": decoy,
        "AliasUse.cs": use("using M = Missing.MathUtil;"),
      }, []],
      ["keeps the direct static call linked", { "MathUtil.cs": target, "AliasUse.cs": use("", "return MathUtil.Add(1, 2);") },
        ["AliasUse.cs#Run -> MathUtil.cs#Add"]],
    ]);

    it("answers callers and callees with the same edge", async () => {
      const { indexer } = await index({ "MathUtil.cs": target, "Other.cs": decoy, "AliasUse.cs": use("using M = Bench.MathUtil;") });
      const { nodes, edges } = indexer.getIndexSnapshot();
      indexer.dispose();
      const run = nodes.find(n => n.name === "Run");
      const adds = nodes.filter(n => n.name === "Add");
      const calls = edges.filter(e => e.typeRelation === "CALLS");
      expect(calls.filter(e => e.sourceId === run?.id).map(e => e.targetId)).toEqual([adds.find(n => n.path.endsWith("/MathUtil.cs"))?.id]);
      expect(adds.map(add => calls.filter(e => e.targetId === add.id).length).sort()).toEqual([0, 1]);
    });

    it("records the enclosing namespaces and types of C# declarations as their owner", async () => {
      const extractor = new GraphExtractor({ extensionPath: root, workspaceRoot: root });
      const owners = async (source: string) => Object.fromEntries((await extractor.extractSource(normalizePath(path.join(root, "O.cs")), "csharp", source))
        .nodes.map(n => [n.name, n.owner ?? null]));
      expect(await owners("namespace A.B { class C { class D { void F() {} } } }\nclass G {}\n")).toEqual({ C: "A.B", D: "A.B.C", F: "A.B.C.D", G: null });
      expect(await owners("namespace A;\nclass C { void F() {} }\n")).toEqual({ C: "A", F: "A.C" });
      extractor.dispose();
    });
  });

  it("keeps every edge after saving the index and loading it in a new indexer (cache round trip), TS and Python included", async () => {
    const { dir, indexer } = await index({
      "go.mod": "module example.com/probe\n",
      "mathx/m.go": "package mathx\n\nfunc Add(a, b int) int { return a + b }\n",
      "decoy/d.go": "package decoy\n\nfunc Add(a, b int) int { return a - b }\n",
      "main.go": 'package main\n\nimport "example.com/probe/mathx"\n\nfunc Run() int { return mathx.Add(1, 2) }\n',
      "lib.ts": "export function tsAdd(a: number) { return a; }\n",
      "app.ts": "import { tsAdd } from './lib';\nexport function tsRun() { return tsAdd(1); }\n",
      "u.py": "def py_add(a):\n    return a\n",
      "v.py": "from u import py_add\ndef py_run():\n    return py_add(1)\n",
    });
    const edges = (i: CallGraphIndexer) => i.getIndexSnapshot().edges.map(e => `${e.sourceId}>${e.targetId}`).sort();
    const dbPath = path.join(dir, "callgraph.db");
    await indexer.saveToFile(dbPath);
    const before = edges(indexer);
    indexer.dispose();

    const reloaded = new CallGraphIndexer(SQL_WASM);
    await reloaded.init();
    await expect(reloaded.loadFromFile(dbPath)).resolves.toBe(true);
    expect(edges(reloaded)).toEqual(before);
    expect(before).toHaveLength(3);
    reloaded.dispose();
  });

  describe("qualifiedCandidates", () => {
    const member = (over: Partial<QualifiedMember>): QualifiedMember =>
      ({ id: "id", path: "/w/a.rs", folder: "", startLine: 1, endLine: 2, isExported: 0, owner: "", ...over });
    const stub = (mode: string, key: string) => `${QUALIFIED_PREFIX}${JSON.stringify([mode, key, "f"])}`;
    const ids = (found: QualifiedMember[]) => found.map(c => c.id);

    it("matches a folder exactly, not its subfolders", () => {
      expect(ids(qualifiedCandidates(stub("folder", "pkg"), () => [member({ folder: "pkg" }), member({ id: "sub", folder: "pkg/sub" })], () => []))).toEqual(["id"]);
    });

    it("matches a type only by the members it encloses", () => {
      const members = [member({ id: "in", startLine: 3, endLine: 4 }), member({ id: "out", startLine: 20, endLine: 21 }), member({ id: "elsewhere", path: "/w/b.rs", startLine: 3, endLine: 4 })];
      expect(ids(qualifiedCandidates(stub("type", "T"), () => members, () => [{ path: "/w/a.rs", startLine: 0, endLine: 10, owner: "" }]))).toEqual(["in"]);
    });

    it("keeps only the types an owner list allows, Windows paths included", () => {
      const members = [member({ id: "bench", path: "c:/w/Bench.cs", startLine: 1, endLine: 2 }), member({ id: "other", path: "c:/w/Other.cs", startLine: 1, endLine: 2 })];
      const types = () => [{ path: "c:/w/Bench.cs", startLine: 0, endLine: 3, owner: "Bench" }, { path: "c:/w/Other.cs", startLine: 0, endLine: 3, owner: "Other" }];
      const typed = (owners: string[]) => `${QUALIFIED_PREFIX}${JSON.stringify(["type", "T", "f", owners])}`;
      expect(ids(qualifiedCandidates(typed(["Bench"]), () => members, types))).toEqual(["bench"]);
      expect(ids(qualifiedCandidates(typed(["", "Missing"]), () => members, types))).toEqual([]);
      expect(ids(qualifiedCandidates(stub("type", "T"), () => members, types))).toEqual(["bench", "other"]);
    });

    it("matches a Rust module by file name or mod.rs directory, and a type by the impl of its methods", () => {
      const members = [
        member({ id: "file", path: "/w/src/key.rs" }),
        member({ id: "dir", path: "/w/src/key/mod.rs" }),
        member({ id: "method", path: "/w/src/other.rs", owner: "key" }),
        member({ id: "viaTrait", path: "/w/src/other.rs", owner: "Sibling,key" }),
        member({ id: "sibling", path: "/w/src/other.rs", owner: "Sibling" }),
        member({ id: "ownedByFile", path: "/w/src/key.rs", owner: "Sibling" }),
        member({ id: "no", path: "/w/src/nope.rs" }),
      ];
      expect(ids(qualifiedCandidates(stub("module", "key"), () => members, () => []))).toEqual(["file", "dir", "method", "viaTrait"]);
    });

    it("compares Windows-normalised paths (drive letter, nested mod.rs directory)", () => {
      const members = [member({ id: "dir", path: "c:/w/src/key/mod.rs" }), member({ id: "file", path: "c:/w/src/key.rs" }), member({ id: "no", path: "c:/w/src/keys.rs" })];
      expect(ids(qualifiedCandidates(stub("module", "key"), () => members, () => []))).toEqual(["dir", "file"]);
    });

    it("returns nothing when the container has no member of that name", () => {
      expect(qualifiedCandidates(stub("type", "T"), () => [], () => [])).toEqual([]);
    });

    it("matches a Go package call to functions only, a typed receiver call to its type's methods only (#499)", () => {
      const members = [member({ id: "fn", folder: "p" }), member({ id: "calc", folder: "p", owner: "Calc" }), member({ id: "other", folder: "p", owner: "Other" })];
      const owned = `${QUALIFIED_PREFIX}${JSON.stringify(["folder", "p", "f", ["Calc"]])}`;
      expect(ids(qualifiedCandidates(stub("folder", "p"), () => members, () => []))).toEqual(["fn"]);
      expect(ids(qualifiedCandidates(owned, () => members, () => []))).toEqual(["calc"]);
    });
  });

  describe("ownedMethod (#499)", () => {
    const decl = (id: string, name: string, type: string, startLine: number, endLine: number): FileDeclaration => ({ id, name, type, startLine, endLine });
    const calc = decl("Calc", "Calc", "class", 0, 20);

    it("picks the method the class declares, not another class's homonym", () => {
      const declarations = [calc, decl("own", "compute", "method", 1, 2), decl("Other", "Other", "class", 21, 30), decl("other", "compute", "method", 22, 23)];
      expect(ownedMethod(declarations, "Calc", "compute")).toBe("own");
      expect(ownedMethod(declarations, "Other", "compute")).toBe("other");
    });

    it("picks the last declaration (Python redefinition, TS overload implementation), Python functions included", () => {
      expect(ownedMethod([calc, decl("first", "compute", "function", 1, 2), decl("last", "compute", "function", 5, 9)], "Calc", "compute")).toBe("last");
    });

    it("skips a function nested in a method and a method of an inner class", () => {
      const declarations = [calc, decl("method", "run", "function", 1, 6), decl("nested", "compute", "function", 2, 3),
        decl("Inner", "Inner", "class", 10, 14), decl("inner", "compute", "method", 11, 12)];
      expect(ownedMethod(declarations, "Calc", "compute")).toBeNull();
      expect(ownedMethod(declarations, "Inner", "compute")).toBe("inner");
    });

    it("keeps a method declared on the class's own line (one-line class)", () => {
      expect(ownedMethod([decl("A", "A", "class", 3, 3), decl("m", "compute", "method", 3, 3)], "A", "compute")).toBe("m");
    });

    it("returns null for a missing or twice-declared class, or an inherited method", () => {
      expect(ownedMethod([decl("m", "compute", "method", 1, 2)], "Calc", "compute")).toBeNull();
      expect(ownedMethod([calc, decl("Calc2", "Calc", "class", 30, 40), decl("m", "compute", "method", 1, 2)], "Calc", "compute")).toBeNull();
      expect(ownedMethod([calc, decl("m", "other", "method", 1, 2)], "Calc", "compute")).toBeNull();
    });
  });
});

describe("workspaceFolder", () => {
  it.each([
    ["a file at the root", "/ws/app/a.go", "/ws/app", ""],
    ["a nested file", "/ws/app/src/p/a.go", "/ws/app", "src/p"],
    ["a root given with a trailing slash", "/ws/app/src/a.go", "/ws/app/", "src"],
    ["a sibling directory sharing the root's prefix", "/ws/app2/a.go", "/ws/app", "/ws/app2"],
    ["Windows separators and drive letter", String.raw`C:\ws\app\src\a.go`, String.raw`C:\ws\app`, "src"],
  ])("returns the folder of %s", (_title, file, root, expected) => {
    expect(workspaceFolder(file, root)).toBe(expected);
  });
});
