import { execFileSync } from "node:child_process";
import { rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { SpiderErrorCode } from "@/analyzer/types";
import { ensureCallGraphReady } from "@/mcp/tools/callgraph";
import { executeGraphContext } from "@/mcp/tools/graphContext";
import { executeGetImpactAnalysis, executeReviewPr } from "@/mcp/tools/impact";
import { CUT_CALLERS_NOTE, memberImpact, ownersOf, routeMember, unroutedMemberNote, type MemberImpactAnswer, type MemberNode } from "@/mcp/tools/memberCallGraph";
import { workerState } from "@/mcp/shared/state";
import type { GetImpactAnalysisResult } from "@/mcp/types";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "../../analyzer/callgraph/treeSitterHarness";

vi.mock("@/mcp/tools/callgraph", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/mcp/tools/callgraph")>();
  return { ...actual, ensureCallGraphReady: vi.fn(actual.ensureCallGraphReady) };
});

const FILES: Record<string, string> = {
  "ts/service.ts": [
    "export class Service {",
    "  init(): void {}",
    "  loop(n: number): void { if (n) this.loop(n - 1); }",
    "  get value(): number { return 1; }",
    "  set value(v: number) {}",
    "  handler = () => {};",
    "  unused(): void {}",
    "}",
  ].join("\n"),
  "ts/main.ts": [
    'import { Service } from "./service";',
    "export function boot(): void { const s = new Service(); s.init(); s.loop(2); s.handler(); }",
    "export function start(s: Service): void { s.init(); }",
  ].join("\n"),
  "ts/app.ts": [
    'import { boot } from "./main";',
    "export class App {",
    "  launch(): void { boot(); }",
    "}",
    "export function run(app: App): void { app.launch(); }",
  ].join("\n"),
  "ts/shape.ts": "export interface Shape { size: number }\nexport type Id = string;",
  "ts/uses.ts": 'import type { Shape } from "./shape";\nexport function area(s: Shape): number { return s.size; }',
  "amb/two.ts": "export class A {\n  run(): void {}\n}\nexport class B {\n  run(): void {}\n}",
  "amb/use.ts": 'import { A, B } from "./two";\nexport function useA(a: A): void { a.run(); }\nexport function useB(b: B): void { b.run(); }',
  "amb/arrow.ts": "export class Repo {\n  save = () => 1;\n}\nexport class Draft {\n  save(): void {}\n}",
  "amb/base.ts": "export abstract class Base {\n  abstract act(): void;\n}\nexport class Child extends Base {\n  act(): void {}\n}",
  "py/local.py": "def one():\n    class S:\n        def go(self):\n            pass\n    S().go()\n\ndef two():\n    class S:\n        def go(self):\n            pass\n    S().go()\n",
  "py/service.py": "class Service:\n    def init(self):\n        pass\n",
  "py/main.py": "from service import Service\n\ndef boot():\n    s = Service()\n    s.init()\n\ndef start(s: Service):\n    s.init()\n",
  "go/service.go": "package p\n\ntype Service struct{}\n\nfunc (s *Service) Init() {}\n",
  "go/main.go": "package p\n\nfunc boot() {\n\ts := &Service{}\n\ts.Init()\n}\n\nfunc start(s *Service) {\n\ts.Init()\n}\n",
  "java/Service.java": "public class Service {\n  void init() {}\n  void init(int a) {}\n}\n",
  "java/Main.java": "public class Main {\n  void boot() { Service s = new Service(); s.init(); }\n  void start(Service s) { s.init(1); }\n}\n",
  "hub/hub.ts": `export class Hub {\n  target(): void {}\n${Array.from({ length: 1100 }, (_, i) => `  c${i}(): void { this.target(); }`).join("\n")}\n}\n`,
  "java/Hub.java": "public class Hub {\n  void target() {}\n  void target(int a) {}\n}\n",
  "java/HubUse.java": `public class HubUse {\n${Array.from({ length: 1200 }, (_, i) => `  void c${i}(Hub h) { h.target(${i % 2 ? "1" : ""}); }`).join("\n")}\n}\n`,
  "py/mixin.py": "class Encoding:\n    def encode(self):\n        pass\n\nclass Request(Encoding):\n    def prepare(self):\n        self.encode()\n\ndef send(r: Request):\n    r.prepare()\n",
  "var/http.ts": 'const make = () => (): void => {};\nexport const get = make();\nexport class Cache {\n  get(): void {}\n}\nexport class Store {\n  get(): void {}\n}',
  "var/use.ts": 'import { get } from "./http";\nexport function load(): void { get(); }',
  "var/http.py": "def make():\n    return print\n\nget = make()\n\nclass Cache:\n    def get(self):\n        pass\n",
  "var/use_http.py": "from http import get\n\ndef load():\n    get()\n",
  "rs/file_level.rs": "pub struct Fixed;\nimpl Fixed {\n    pub const fn create() -> u8 { 1 }\n}\nstatic X: u8 = Fixed::create();\n",
  "java/Records.java": "public class Records {\n  record A(int x) {\n    void go() {}\n  }\n  record B(int x) {\n    void go() {}\n  }\n  void useA(A a) { a.go(); }\n  void useB(B b) { b.go(); }\n}\n",
  "java/Point.java": "public record Point(int x) {\n  int twice() { return x * 2; }\n}\n",
  "java/PointUse.java": "public class PointUse {\n  int read(Point p) { return p.twice(); }\n}\n",
  "forms/m.py": "class S:\n    def generic[T](self, x: T) -> T:\n        return x\n    async def later(self):\n        pass\n    def \\\n        joined(self,\n               a=1):\n        pass\n",
  "forms/u.py": "from m import S\n\ndef c_generic(s: S):\n    s.generic(1)\n\nasync def c_later(s: S):\n    await s.later()\n\ndef c_joined(s: S):\n    s.joined()\n",
  "forms/m.go": "package forms\n\ntype Stack[T any] struct{ v []T }\n\nfunc (s *Stack[T]) Push(x T) {}\n\ntype Base struct{}\n\nfunc (b Base) Val() {}\n",
  "forms/u.go": "package forms\n\nfunc CPush(s *Stack[int]) { s.Push(1) }\n\nfunc CVal(b Base) { b.Val() }\n",
  "forms/m.rs": "pub struct Heap<T> { v: Vec<T> }\nimpl<T> Heap<T> {\n    pub fn push_it(&mut self) {}\n}\npub enum Mode { On }\nimpl Mode {\n    pub fn flip(&self) {}\n}\nfn c_push(s: &mut Heap<u8>) { s.push_it(); }\nfn c_flip(m: &Mode) { m.flip(); }\n",
  "forms/m.ts": "export class Gen<T> {\n  gen(x: T): T { return x; }\n  async *iter(): AsyncGenerator<number> {}\n  static stat(): void {}\n}\nexport function cGen(g: Gen<number>): void { g.gen(1); }\nexport function cIter(g: Gen<number>): void { g.iter(); }\nexport function cStat(): void { Gen.stat(); }\n",
  // A receiver typed by an alias: the symbol graph alone knows the call.
  "rs/alias_depth.rs": "pub struct Codec;\nimpl Codec {\n    pub fn encode(&self) -> u8 { 1 }\n}\npub type Alias = Codec;\npub fn helper(c: &Codec) -> u8 { c.encode() }\npub fn run(c: &Alias) -> u8 {\n    let x = c.encode();\n    x + helper(&Codec)\n}\n",
  "rs/alias_homonym.rs": "pub struct Coder;\nimpl Coder {\n    pub fn pack(&self) -> u8 { 1 }\n}\npub type Alias = Coder;\npub struct Writer;\nimpl Writer {\n    pub fn write(&self, c: &Alias) -> u8 { c.pack() }\n}\npub struct Server;\nimpl Server {\n    pub fn write(&self) -> u8 { 2 }\n}\npub fn start(w: &Writer) -> u8 { w.write(&Coder) }\npub fn unrelated(s: &Server) -> u8 { s.write() }\n",
  "rs/alias_hub.rs": `pub struct Press;\nimpl Press {\n    pub fn squeeze(&self) -> u8 { 1 }\n}\npub type Alias = Press;\npub fn again(p: &Alias) -> u8 { p.squeeze() + again(p) }\n${Array.from({ length: 1100 }, (_, i) => `pub fn c${i}() -> u8 { again(&Press) }`).join("\n")}\n`,
  "rs/two_types.rs": "pub struct One;\nimpl One {\n    pub const fn build() -> u8 { 1 }\n}\npub struct Two;\nimpl Two {\n    pub const fn build() -> u8 { 2 }\n}\nstatic X: u8 = One::build();\n",
  "py/overload.py": "from typing import overload\n\nclass Encoder:\n    @overload\n    def encode_params(self, data: str) -> str: ...\n    @overload\n    def encode_params(self, data: bytes) -> bytes: ...\n    def encode_params(self, data):\n        return data\n\nclass Prepared(Encoder):\n    def prepare_url(self):\n        return self.encode_params('a')\n\ndef send_all(p: Prepared):\n    p.prepare_url()\n",
  "rs/service.rs": "pub struct Service;\nimpl Service {\n    pub fn init(&self) {}\n}\n",
  "rs/main.rs": "mod service;\nuse service::Service;\nfn boot(s: Service) {\n    s.init();\n}\nfn start(s: &Service) {\n    s.init();\n}\n",
};

describe("get_impact_analysis of a method (#975)", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: Awaited<ReturnType<Awaited<ReturnType<typeof createTreeSitterHarness>>["newIndexer"]>>;

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gitl-member-impact-");
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
    const spider = new SpiderBuilder().withRootDir(harness.root).withReverseIndex(true).withExtensionPath(harness.root).build();
    await spider.buildFullIndex();
    workerState.spider = spider;
    workerState.parser = {} as typeof workerState.parser;
    workerState.resolver = {} as typeof workerState.resolver;
    workerState.config = { rootDir: harness.root, excludeNodeModules: true, maxDepth: 5, extensionPath: harness.root };
    workerState.callGraphIndexer = indexer;
    workerState.callGraphIndexedRoot = harness.root;
    workerState.isReady = true;
  }, 120_000);

  afterAll(async () => {
    workerState.callGraphIndexer = null;
    workerState.callGraphIndexedRoot = null;
    indexer.dispose();
    await harness.dispose();
  });

  const impact = (file: string, symbolName: string, extra: { includeTransitive?: boolean; maxDepth?: number } = {}) =>
    executeGetImpactAnalysis({ filePath: path.join(harness.root, file), symbolName, ...extra });
  const names = (result: GetImpactAnalysisResult) => result.impactedItems.map((item) => item.symbolId.replace(/:\d+$/, "").split(":").at(-1)).sort();

  it.each([
    ["ts/service.ts", "init", "Service.init"],
    ["py/service.py", "init", "Service.init"],
    ["go/service.go", "Init", "Service.Init"],
    ["java/Service.java", "init", "Service.init"],
    ["rs/service.rs", "init", "Service.init"],
  ])("%s lists the callers, bare and qualified alike", async (file, bare, qualified) => {
    const result = await impact(file, bare);
    expect(names(result)).toEqual(["boot", "start"]);
    expect(result.dataSource).toBe("call-graph");
    expect(result.summary).toContain("some callers may be missing");
    expect(result.summary).not.toContain("safe");
    const byOwner = await impact(file, qualified);
    expect(byOwner.impactedItems).toEqual(result.impactedItems);
    expect(byOwner.summary).toBe(result.summary);
  });

  it("walks a method, a function and a method transitively", async () => {
    const result = await impact("ts/service.ts", "init", { includeTransitive: true, maxDepth: 5 });
    expect(names(result)).toEqual(["boot", "launch", "run", "start"]);
    expect(result.directImpactCount).toBe(2);
    expect(result.transitiveImpactCount).toBe(2);
  });

  it("never lists a recursive method as its own caller", async () => {
    expect(names(await impact("ts/service.ts", "loop", { includeTransitive: true }))).toEqual(["boot", "launch", "run"]);
  });

  it("never says safe for a method without caller", async () => {
    const result = await impact("ts/service.ts", "unused");
    expect(result.totalImpactCount).toBe(0);
    expect(result.summary).toBe(
      "No caller of 'Service.unused' was found in the call graph. Calls outside a function, and calls whose receiver type is not resolved (untyped, dynamic, inherited, interface-typed), are not tracked, so this does not prove the change is safe.",
    );
  });

  it("answers a getter and setter of one class together", async () => {
    expect(await impact("ts/service.ts", "value")).toMatchObject({ dataSource: "call-graph", targetSymbol: { symbolName: "Service.value" } });
  });

  it.each(["handler", "Service.handler"])("says it cannot determine the callers of the arrow property %s", async (symbol) => {
    const result = await impact("ts/service.ts", symbol);
    expect(result.summary).toContain("could not be determined");
    expect(result.summary).not.toContain("Changes should be safe");
  });

  it("reports two owners as ambiguous and never mixes their callers", async () => {
    await expect(impact("amb/two.ts", "run")).rejects.toMatchObject({
      code: SpiderErrorCode.AMBIGUOUS_REFERENCE,
      message: expect.stringContaining("A.run (line 2), B.run (line 5)"),
    });
    expect(names(await impact("amb/two.ts", "A.run"))).toEqual(["useA"]);
    expect(names(await impact("amb/two.ts", "B.run"))).toEqual(["useB"]);
  });

  it.each([
    ["amb/arrow.ts", "save", "Draft.save (line 5), Repo.save (line 2)"],
    ["amb/base.ts", "act", "Child.act (line 5), Base.act (line 2)"],
  ])("reports %s %s as ambiguous when one owner has no call graph node", async (file, symbol, listed) => {
    await expect(impact(file, symbol)).rejects.toMatchObject({ code: SpiderErrorCode.AMBIGUOUS_REFERENCE, message: expect.stringContaining(listed) });
  });

  it.each(["go", "S.go"])("never merges %s of two function-local classes of the same name", async (symbol) => {
    await expect(impact("py/local.py", symbol)).rejects.toMatchObject({
      code: SpiderErrorCode.AMBIGUOUS_REFERENCE,
      message: expect.stringContaining("(lines 3, 9). Run query_call_graph with startLine"),
    });
  });

  const depths = (result: GetImpactAnalysisResult) => Object.fromEntries(result.impactedItems.map(({ symbolId, depth }) => [symbolId.replace(/:\d+$/, "").split(":").at(-1), depth]));

  it("keeps a call on an overloaded inherited method, which only the symbol graph lists, and follows it", async () => {
    expect(depths(await impact("py/overload.py", "encode_params"))).toEqual({ prepare_url: 1 });
    expect(depths(await impact("py/overload.py", "Encoder.encode_params", { includeTransitive: true }))).toEqual({ prepare_url: 1, send_all: 2 });
  });

  it("lists a caller both graphs reach once, at its nearest depth", async () => {
    const result = await impact("rs/alias_depth.rs", "encode", { includeTransitive: true });
    expect(depths(result)).toEqual({ helper: 1, run: 1 });
    expect(result.totalImpactCount).toBe(2);
    expect(result.impactedItems.find((item) => item.symbolId.includes(":run:"))?.line).toBe(8);
  });

  it("follows the function that holds the call, not another method of its name", async () => {
    expect(depths(await impact("rs/alias_homonym.rs", "pack", { includeTransitive: true }))).toEqual({ write: 1, start: 2 });
  });

  // `again` calls itself, so the cut walk adds 999 callers and the total stays at the cap: only the walk tells.
  it("says so when the callers of such a caller are cut", async () => {
    const result = await impact("rs/alias_hub.rs", "squeeze", { includeTransitive: true, maxDepth: 2 });
    expect(result.totalImpactCount).toBe(1000);
    expect(result.truncated).toBe(true);
    expect(result.summary).toContain(CUT_CALLERS_NOTE.trim());
    expect((await impact("rs/alias_hub.rs", "squeeze")).truncated).toBeUndefined();
  });

  it("does not take the use of another type for its own when two types share the method name", async () => {
    const result = await impact("rs/two_types.rs", "Two.build");
    expect(result.totalImpactCount).toBe(0);
    expect(result.summary).toContain("does not prove the change is safe");
  });

  it.skipIf(process.platform === "win32")("answers a method of a linked Python file", async () => {
    const link = path.join(harness.root, "py/linked.py");
    await symlink(path.join(harness.root, "py/service.py"), link);
    try {
      await expect(impact("py/linked.py", "Service.init")).resolves.toMatchObject({ targetSymbol: { symbolName: "Service.init" } });
    } finally {
      await rm(link);
    }
  });

  it.each(["var/http.ts", "var/http.py"])("leaves the top-level variable of %s to the symbol graph, not to a method of its name", async (file) => {
    const result = await impact(file, "get");
    expect(result.dataSource).toBeUndefined();
    expect(result.targetSymbol.id.endsWith(":get")).toBe(true);
    const method = await impact(file, "Cache.get");
    expect(method.targetSymbol.symbolName).toBe("Cache.get");
    expect(names(method)).not.toContain("load");
  });

  it("lists the importers of a top-level variable that shares its name with methods", async () => {
    expect(names(await impact("var/http.ts", "get"))).toEqual(["load"]);
  });

  it.each(["create", "Fixed.create"])("keeps the use of %s outside any function", async (symbol) => {
    const result = await impact("rs/file_level.rs", symbol);
    expect(result.impactedItems).toMatchObject([{ relativePath: "rs/file_level.rs", depth: 1, usageType: "runtime" }]);
    expect(result.impactedItems[0].symbolId.endsWith("rs/file_level.rs:(file)")).toBe(true);
  });

  it.each(["init", "Service.init"])("never says safe for %s of a Python file the extractor refuses", async (symbol) => {
    const file = path.join(harness.root, "py/service.py");
    await writeFile(file, `${FILES["py/service.py"]}\n${"# filler\n".repeat(150_000)}`);
    try {
      workerState.getSpider().invalidateFile(file);
      const result = await impact("py/service.py", symbol);
      expect(result.summary).toContain("could not be determined");
      expect(result.summary).not.toContain("Changes should be safe");
    } finally {
      await writeFile(file, FILES["py/service.py"]);
      workerState.getSpider().invalidateFile(file);
    }
  });

  it("never mixes the callers of two Java records of one file", async () => {
    await expect(impact("java/Records.java", "go")).rejects.toMatchObject({
      code: SpiderErrorCode.AMBIGUOUS_REFERENCE,
      message: expect.stringContaining("Records.A.go (line 3), Records.B.go (line 6)"),
    });
    expect(names(await impact("java/Records.java", "A.go"))).toEqual(["useA"]);
    expect(names(await impact("java/Point.java", "Point.twice"))).toEqual(["read"]);
  });

  // The declaration forms of each language reference: type parameters, async, joined lines, value receivers, enum methods.
  it.each([
    ["forms/m.py", "S.generic", "c_generic"], ["forms/m.py", "S.later", "c_later"], ["forms/m.py", "S.joined", "c_joined"],
    ["forms/m.go", "Stack.Push", "CPush"], ["forms/m.go", "Base.Val", "CVal"],
    ["forms/m.rs", "Heap.push_it", "c_push"], ["forms/m.rs", "Mode.flip", "c_flip"],
    ["forms/m.ts", "Gen.gen", "cGen"], ["forms/m.ts", "Gen.iter", "cIter"], ["forms/m.ts", "Gen.stat", "cStat"],
  ])("%s: %s lists %s", async (file, symbol, caller) => {
    expect(names(await impact(file, symbol))).toEqual([caller]);
  });

  it("pages a member with more callers than one answer holds", async () => {
    const result = await impact("hub/hub.ts", "Hub.target");
    expect(result.totalImpactCount).toBe(1000);
    expect(result).toMatchObject({ truncated: true, nextOffset: 1000 });
    expect(result.nextPageCommand).toContain("--symbolName 'target' --startLine 2 --direction callers --depth 1 --offset 1000");
  });

  it("keeps the error of an unknown member", async () => {
    await expect(impact("ts/service.ts", "Service.nope")).rejects.toThrow("Symbol 'Service.nope' not found");
  });

  it("says it cannot determine the callers when the index refused the file", async () => {
    const file = normalizePath(path.join(harness.root, "amb/two.ts"));
    const source = FILES["amb/two.ts"];
    indexer.markNotIndexed(file, "typescript", "limit exceeded");
    try {
      const result = await impact("amb/two.ts", "A.run");
      expect(result.summary).toContain("Callers of 'A.run' could not be determined (limit exceeded)");
    } finally {
      await harness.indexInto(indexer, { "amb/two.ts": source, "amb/use.ts": FILES["amb/use.ts"] });
    }
  });

  it.each([
    ["ts/main.ts", "boot"],
    ["ts/service.ts", "Service"],
    ["ts/shape.ts", "Shape"],
  ])("leaves %s %s to the symbol graph, without opening the call graph", async (file, symbol) => {
    vi.mocked(ensureCallGraphReady).mockClear();
    const result = await impact(file, symbol);
    expect(ensureCallGraphReady).not.toHaveBeenCalled();
    expect(result.dataSource).toBeUndefined();
    expect(result.targetSymbol.id.endsWith(`:${symbol}`)).toBe(true);
  });

  // Not affected by #975: both are pinned on the same fixture.
  it("graph_context in impact mode already lists the callers of a method", async () => {
    const response = await executeGraphContext({ mode: "impact", seeds: [{ filePath: "ts/service.ts", symbolName: "init" }] } as Parameters<typeof executeGraphContext>[0]);
    expect(JSON.stringify(response)).toContain("boot");
  });

  it("review-pr marks a changed method signature as partially analysed", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: harness.root });
    git("init", "--initial-branch=main");
    git("add", "ts");
    git("commit", "-m", "base");
    const file = path.join(harness.root, "ts/service.ts");
    await writeFile(file, FILES["ts/service.ts"].replace("init(): void {}", "init(force: boolean): void {}"));
    try {
      const result = await executeReviewPr({ baseRef: "main", maxDepth: 1 });
      expect(JSON.stringify(result)).toContain('"partial"');
    } finally {
      await writeFile(file, FILES["ts/service.ts"]);
    }
  }, 60_000);

  // SQLite keeps text in an INTEGER column: an edited cache must not reach the suggested command.
  it.each(["start_line", "start_col", "end_line"])("refuses a stored %s that is not a number", async (column) => {
    const db = indexer.getDb();
    const file = normalizePath(path.join(harness.root, "hub/hub.ts"));
    const [[stored]] = db.exec(`SELECT ${column} FROM nodes WHERE path = ? AND name = 'target'`, [file])[0].values;
    db.run(`UPDATE nodes SET ${column} = '1; echo x' WHERE path = ? AND name = 'target'`, [file]);
    try {
      await expect(impact("hub/hub.ts", "Hub.target")).rejects.toThrow("invalid row: run rebuild_index");
    } finally {
      db.run(`UPDATE nodes SET ${column} = ? WHERE path = ? AND name = 'target'`, [stored, file]);
    }
  });

  // The call graph links every call to the first overload: half of them are moved to the second one here.
  it("caps the callers of all overloads together", async () => {
    const db = indexer.getDb();
    const ids = db.exec("SELECT id FROM nodes WHERE path LIKE '%java/Hub.java' AND name = 'target' ORDER BY start_line")[0].values.map(([id]) => id as string);
    db.run("UPDATE edges SET target_id = ? WHERE target_id = ? AND source_line % 2 = 0", [ids[1], ids[0]]);
    const result = await impact("java/Hub.java", "target");
    expect(result.totalImpactCount).toBe(1000);
    expect(result.truncated).toBe(true);
    expect(result.nextPageCommand).toBeUndefined();
    expect(result.summary).toContain(CUT_CALLERS_NOTE.trim());
  });

  it("refuses a caller path stored outside the workspace", async () => {
    const db = indexer.getDb();
    const caller = normalizePath(path.join(harness.root, "amb/use.ts"));
    db.run("PRAGMA foreign_keys = OFF");
    db.run("UPDATE nodes SET path = '/outside/use.ts' WHERE path = ? AND name = 'useA'", [caller]);
    try {
      await expect(impact("amb/two.ts", "A.run")).rejects.toThrow("outside the workspace");
    } finally {
      db.run("UPDATE nodes SET path = ? WHERE path = '/outside/use.ts'", [caller]);
    }
  });
});

describe("member owners", () => {
  const node = (type: string, name: string, startLine: number, startCol: number, endLine: number, owner?: string): MemberNode =>
    ({ id: `C:\\w\\a.ts:${name}:${startLine}`, type, name, startLine, startCol, endLine, ...(owner === undefined ? {} : { owner }) });

  it("keeps two one-line classes of one line apart and qualifies nested classes", () => {
    const oneLine = [node("class", "A", 0, 6, 0), node("method", "run", 0, 10, 0), node("class", "B", 0, 26, 0), node("method", "run", 0, 30, 0)];
    expect(() => routeMember(oneLine, "run", "a.ts")).toThrow("A.run (line 1), B.run (line 1)");
    const nested = [node("class", "Outer", 0, 0, 9), node("class", "Builder", 1, 0, 8), node("function", "build", 2, 0, 3)];
    expect(routeMember(nested, "Builder.build", "a.java")?.owner).toBe("Outer.Builder");
  });

  it("does not take a function local to a method for a member", () => {
    const nodes = [node("class", "A", 0, 0, 9), node("method", "a", 1, 0, 5), node("function", "local", 2, 0, 3)];
    expect(routeMember(nodes, "local", "a.ts")).toBeUndefined();
  });

  it("matches a Rust method by its type or its trait", () => {
    const nodes = [node("function", "t", 0, 0, 1, "S,Tr")];
    expect(routeMember(nodes, "Tr.t", "a.rs")?.owner).toBe("S");
  });

  it("keeps the methods of same-named Rust types apart, and several impl blocks of one type together", () => {
    const methods = [node("function", "go", 2, 4, 2, "S"), node("function", "go", 7, 4, 7, "S")];
    expect(() => routeMember([node("class", "S", 1, 4, 1), methods[0], node("class", "S", 6, 4, 6), methods[1]], "S.go", "a.rs")).toThrow("several types of the same name");
    expect(routeMember([node("class", "S", 1, 4, 1), ...methods], "S.go", "a.rs")?.roots).toHaveLength(2);
  });

  it("lists at most 20 owners", () => {
    const nodes = Array.from({ length: 25 }, (_, i) => node("function", "run", i, 0, i, `T${i}`));
    expect(() => routeMember(nodes, "run", "a.rs")).toThrow("T19.run (line 20), and 5 more");
  });

  it("reads each node once when the file doubles", () => {
    let reads = 0;
    const build = (count: number) => Array.from({ length: count }, (_, i) => {
      const entry = node("class", `C${i}`, i, 0, i);
      return new Proxy(entry, { get: (target, key) => (reads++, Reflect.get(target, key)) });
    });
    const cost = (count: number) => {
      const nodes = build(count);
      reads = 0;
      ownersOf(nodes);
      return reads;
    };
    expect(cost(2000) / cost(1000)).toBeLessThan(2.5);
  });
});

describe("members the call graph cannot answer", () => {
  const request = {
    filePath: "/w/a.ts",
    symbolName: "A.run",
    rootDir: "/w",
    depth: 1,
    spider: { getSymbolGraph: async () => ({ symbols: [] }), getSymbolDependents: async () => [] },
    openDb: async () => { throw new Error("not opened"); },
  };

  it("reports why the file could not be extracted", async () => {
    const answer = await memberImpact({ ...request, withExtractor: async () => { throw new Error("boom"); } });
    expect(answer).toEqual({ kind: "other", failure: "extraction failed" });
  });

  it("leaves a language without extraction to the symbol graph", async () => {
    const answer = await memberImpact({ ...request, filePath: "/w/a.md", withExtractor: async () => { throw new Error("unused"); } });
    expect(answer).toEqual({ kind: "other" });
  });

  it("merges the dependents of the symbol graph without listing a caller twice", async () => {
    const harness = await createTreeSitterHarness("gitl-member-merge-");
    const indexer = await harness.newIndexer();
    try {
      await harness.indexInto(indexer, {
        "s.py": "class S:\n    def go(self):\n        self.go()\n",
        "u.py": "from s import S\n\ndef listed(s: S):\n    s.go()\n\nclass B:\n    def only(self):\n        pass\n",
      });
      const at = (file: string) => normalizePath(path.join(harness.root, file));
      const dep = (file: string, name: string, line: number, isTypeOnly = false) =>
        ({ sourceSymbolId: `${at(file)}:${name}`, targetSymbolId: "", targetFilePath: at("s.py"), isTypeOnly, line });
      const asked: string[] = [];
      const answer = await memberImpact({
        filePath: path.join(harness.root, "s.py"), symbolName: "go", rootDir: harness.root, depth: 1,
        withExtractor: (use) => use(harness.extractor), openDb: async () => indexer.getDb(),
        spider: {
          getSymbolGraph: async () => ({ symbols: [] }),
          getSymbolDependents: async (_file, name) => {
            asked.push(name);
            return name === "go" ? [dep("u.py", "listed", 4), dep("u.py", "Renamed", 4), dep("s.py", "go", 3), dep("s.py", "S", 3), dep("u.py", "B.only", 7, true)] : [];
          },
        },
      });
      expect(asked).toEqual(["S.go", "go"]);
      expect(answer).toMatchObject({ kind: "member", items: [{ line: 4, usageType: "runtime" }, { symbolId: `${at("u.py")}:only:7`, line: 7, usageType: "type-only", depth: 1 }] });
      expect((answer as { items: unknown[] }).items).toHaveLength(2);
    } finally {
      indexer.dispose();
      await harness.dispose();
    }
  });

  it("reads each file once and follows a bounded number of symbol graph dependents", async () => {
    const harness = await createTreeSitterHarness("gitl-member-cost-");
    const indexer = await harness.newIndexer();
    try {
      const count = 2400;
      await harness.indexInto(indexer, {
        "s.py": "class S:\n    def go(self):\n        pass\n",
        "many.py": Array.from({ length: count }, (_, i) => `def f${i}():\n    pass\n`).join(""),
      });
      const at = (file: string) => normalizePath(path.join(harness.root, file));
      const queries = async (dependents: number, depth: number) => {
        const exec = vi.spyOn(indexer.getDb(), "exec");
        const answer = await memberImpact({
          filePath: path.join(harness.root, "s.py"), symbolName: "S.go", rootDir: harness.root, depth,
          withExtractor: (use) => use(harness.extractor), openDb: async () => indexer.getDb(),
          spider: {
            getSymbolGraph: async () => ({ symbols: [] }),
            getSymbolDependents: async (_file, name) => (name === "go" ? Array.from({ length: dependents }, (_, i) =>
              ({ sourceSymbolId: `${at("many.py")}:f${i}`, targetSymbolId: "", targetFilePath: at("s.py"), isTypeOnly: false, line: i * 2 + 2 })) : []),
          },
        });
        const calls = exec.mock.calls.length;
        exec.mockRestore();
        return { calls, items: (answer as { items: unknown[] }).items.length };
      };
      const [half, full] = [await queries(400, 1), await queries(800, 1)];
      expect(half.items).toBe(400);
      expect(full).toEqual({ calls: half.calls, items: 800 });
      expect((await queries(count, 2)).calls).toBeLessThanOrEqual(half.calls + 1000);
    } finally {
      indexer.dispose();
      await harness.dispose();
    }
  }, 60_000);

  /** Runs `use` on an index of `files`; `ask` answers `S.go` of s.py with `dependents` as those only the symbol graph knows. */
  async function withSymbolGraph(files: Record<string, string>, use: (context: {
    indexer: CallGraphIndexer;
    ask: (dependents: Array<[file: string, name: string, line: number]>, depth: number) => Promise<Extract<MemberImpactAnswer, { kind: "member" }>>;
  }) => Promise<void>): Promise<void> {
    const harness = await createTreeSitterHarness("gitl-member-symbols-");
    const indexer = await harness.newIndexer();
    const at = (file: string) => normalizePath(path.join(harness.root, file));
    try {
      await harness.indexInto(indexer, { "s.py": "class S:\n    def go(self):\n        pass\n", ...files });
      await use({
        indexer,
        ask: async (dependents, depth) => await memberImpact({
          filePath: path.join(harness.root, "s.py"), symbolName: "S.go", rootDir: harness.root, depth,
          withExtractor: (run) => run(harness.extractor), openDb: async () => indexer.getDb(),
          spider: {
            getSymbolGraph: async () => ({ symbols: [] }),
            getSymbolDependents: async (_file, name) => (name === "go" ? dependents.map(([file, symbol, line]) =>
              ({ sourceSymbolId: `${at(file)}:${symbol}`, targetSymbolId: "", targetFilePath: at("s.py"), isTypeOnly: false, line })) : []),
          },
        }) as Extract<MemberImpactAnswer, { kind: "member" }>,
      });
    } finally {
      indexer.dispose();
      await harness.dispose();
    }
  }

  it.each([1, 2])("keeps a caller only the symbol graph knows when the call graph fills the answer (depth %i)", async (depth) => {
    const direct = Array.from({ length: 1100 }, (_, i) => `def f${i}(s: S):\n    s.go()\n`).join("");
    await withSymbolGraph({ "many.py": `from s import S\n${direct}`, "alias.py": "def only_alias(p):\n    p.go()\n" }, async ({ ask }) => {
      const answer = await ask([["alias.py", "only_alias", 2]], depth);
      expect(answer.items).toHaveLength(1001);
      expect(answer.items.map((item) => path.posix.basename(item.symbolId))).toContain("alias.py:only_alias:1");
      expect(answer.paging).toMatchObject({ truncated: true, nextOffset: 1000 });
    });
  }, 60_000);

  it("reads the callers that added callers share once", async () => {
    const cost = async (count: number) => {
      const added = Array.from({ length: count }, (_, i) => `def a${i}(p):\n    p.go()\n`).join("");
      const hub = `def hub():\n${Array.from({ length: count }, (_, i) => `    a${i}(1)\n`).join("")}`;
      const above = Array.from({ length: count }, (_, i) => `def h${i}():\n    hub()\n`).join("");
      let calls = 0;
      await withSymbolGraph({ "many.py": `${added}${hub}${above}` }, async ({ indexer, ask }) => {
        const exec = vi.spyOn(indexer.getDb(), "exec");
        const answer = await ask(Array.from({ length: count }, (_, i) => ["many.py", `a${i}`, i * 2 + 2]), 3);
        calls = exec.mock.calls.length;
        exec.mockRestore();
        expect(answer.items.map((item) => item.depth).filter((depth) => depth === 3)).toHaveLength(count);
        expect(answer.items).toHaveLength(2 * count + 1);
      });
      return calls;
    };
    expect(await cost(200) / await cost(100)).toBeLessThan(2.2);
  }, 60_000);

  it("counts a caller shared by many added callers once against the cap", async () => {
    const added = Array.from({ length: 40 }, (_, i) => `def a${i}(p):\n    p.go()\n`).join("");
    const all = Array.from({ length: 40 }, (_, i) => `    a${i}(1)\n`).join("");
    const shared = Array.from({ length: 30 }, (_, i) => `def s${i}():\n${all}`).join("");
    await withSymbolGraph({ "many.py": `${added}${shared}def z_last():\n    a39(1)\n` }, async ({ ask }) => {
      const answer = await ask(Array.from({ length: 40 }, (_, i) => ["many.py", `a${i}`, i * 2 + 2]), 2);
      expect(answer.items.filter((item) => item.depth === 2)).toHaveLength(31);
      expect(answer.items.map((item) => item.symbolId).join()).toContain("many.py:z_last:");
      expect(answer.paging.truncated).toBeUndefined();
    });
  }, 60_000);

  it("follows every added caller when they are more than one list holds", async () => {
    const near = Array.from({ length: 600 }, (_, i) => `def b${i}(p):\n    helper(p)\n    p.go()\n`).join("");
    const far = Array.from({ length: 500 }, (_, i) => `def c${i}(p):\n    p.go()\n`).join("");
    const source = `from s import S\ndef helper(s: S):\n    s.go()\n${near}${far}def top():\n    c499(1)\n`;
    await withSymbolGraph({ "many.py": source }, async ({ ask }) => {
      const answer = await ask([
        ...Array.from({ length: 600 }, (_, i): [string, string, number] => ["many.py", `b${i}`, 3 + i * 3 + 3]),
        ...Array.from({ length: 500 }, (_, i): [string, string, number] => ["many.py", `c${i}`, 1803 + i * 2 + 2]),
      ], 2);
      expect(answer.items).toHaveLength(1102);
      expect(answer.items.map((item) => item.symbolId).join()).toContain("many.py:top:");
      expect(answer.paging.truncated).toBeUndefined();
    });
  }, 60_000);

  it("does not count the callers already listed against the cap of the followed ones", async () => {
    const listed = Array.from({ length: 1000 }, (_, i) => `def b${i}(s: S):\n    s.go()\n    a0(1)\n`).join("");
    await withSymbolGraph({ "many.py": `from s import S\ndef a0(p):\n    p.go()\n${listed}def z_last():\n    a0(1)\n` }, async ({ ask }) => {
      const answer = await ask([["many.py", "a0", 3]], 2);
      expect(answer.items).toHaveLength(1002);
      expect(answer.items.map((item) => item.symbolId).join()).toContain("many.py:z_last:");
      expect(answer.paging.truncated).toBeUndefined();
    });
  }, 60_000);

  // Under the item cap: only the walk knows it stopped at the character bound.
  it("says the list is cut when the followed callers pass the character bound", async () => {
    const above = Array.from({ length: 700 }, (_, i) => `def h${i}():\n    a0(1)\n`).join("");
    await withSymbolGraph({ "many.py": `def a0(p):\n    p.go()\n${above}` }, async ({ indexer, ask }) => {
      const long = `:${"x".repeat(3500)}h`;
      indexer.getDb().run("UPDATE nodes SET id = replace(id, ':h', ?) WHERE name LIKE 'h%'", [long]);
      indexer.getDb().run("UPDATE edges SET source_id = replace(source_id, ':h', ?)", [long]);
      const answer = await ask([["many.py", "a0", 2]], 2);
      expect(answer.items.length).toBeGreaterThan(1);
      expect(answer.items.length).toBeLessThan(701);
      expect(answer.paging.truncated).toBe(true);
      expect(answer.note).toContain(CUT_CALLERS_NOTE.trim());
    });
  }, 60_000);

  it("walks the callers of all overloads at once", async () => {
    const queries = async (overloads: number) => {
      const source = `from typing import overload\nclass S:\n${"    @overload\n    def go(self): ...\n".repeat(overloads)}    def go(self):\n        pass\n`;
      let calls = 0;
      await withSymbolGraph({ "s.py": source, "use.py": "from s import S\ndef use(s: S):\n    s.go()\n" }, async ({ indexer, ask }) => {
        const exec = vi.spyOn(indexer.getDb(), "exec");
        const answer = await ask([], 3);
        calls = exec.mock.calls.length;
        exec.mockRestore();
        expect(answer.items.map((item) => path.posix.basename(item.symbolId))).toEqual(["use.py:use:2"]);
      });
      return calls;
    };
    expect(await queries(40)).toBe(await queries(4));
  }, 60_000);

  it("refuses an oversized id stored in the index, as for a call graph caller", async () => {
    await withSymbolGraph({ "alias.py": "def only_alias(p):\n    p.go()\n" }, async ({ indexer, ask }) => {
      indexer.getDb().run("UPDATE nodes SET id = ? WHERE name = 'only_alias'", ["x".repeat(10_000)]);
      await expect(ask([["alias.py", "only_alias", 2]], 1)).rejects.toThrow("Analysis limit exceeded: name length (10000 > 4096)");
    });
  });

  it("notes a member of the symbol graph only", async () => {
    const spider = { getSymbolGraph: async () => ({ symbols: [{ name: "A" }, { name: "A.run" }] }) };
    expect(await unroutedMemberNote(spider, "/w/a.ts", "run", "parse failed")).toContain("could not be determined (parse failed)");
    expect(await unroutedMemberNote(spider, "/w/a.ts", "A")).toBeUndefined();
    expect(await unroutedMemberNote({ getSymbolGraph: async () => { throw new Error("no"); } }, "/w/a.ts", "A.run")).toBeUndefined();
  });
});
