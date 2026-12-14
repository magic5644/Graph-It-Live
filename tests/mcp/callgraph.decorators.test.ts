import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { GraphExtractor } from "@/analyzer/callgraph/GraphExtractor";
import { IndexCache } from "@/analyzer/cache/IndexCache";
import { ensureCallGraphReady } from "@/mcp/tools/callgraph";
import { workerState } from "@/mcp/shared/state";
import { normalizePath } from "@/shared/path";

/** Package root holding dist/wasm and dist/queries. */
const EXTENSION_PATH = path.resolve(__dirname, "..", "..");
const HAS_WASM = fs.existsSync(path.join(EXTENSION_PATH, "dist", "wasm", "sqljs.wasm"));
const REASONS = ["read failed", "parse failed", "extraction failed", "write failed", "file too large", "limit exceeded"];

describe.runIf(HAS_WASM)("call graph pass: failures recorded and decorator dependents (MCP/CLI)", () => {
  let tmpDir: string;

  const abs = (relPath: string) => normalizePath(path.join(tmpDir, relPath));
  const write = (relPath: string, content: string): void => {
    const filePath = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content);
  };

  /** One process: index with the on-disk cache, as the CLI and the MCP server do. */
  const indexOnce = async (): Promise<CallGraphIndexer> => {
    workerState.callGraphIndexer = null;
    workerState.callGraphIndexedRoot = null;
    workerState.config = { rootDir: tmpDir, excludeNodeModules: true, maxDepth: 50, extensionPath: EXTENSION_PATH };
    workerState.indexCache = await IndexCache.open(tmpDir);
    await ensureCallGraphReady();
    const indexer = workerState.callGraphIndexer;
    if (!indexer) throw new Error("no indexer");
    return indexer;
  };

  const identityOf = (indexer: CallGraphIndexer, relPath: string) =>
    indexer.getDb().exec("SELECT identity_kind, identity_module, identity_reason FROM decorator_applications WHERE path = ? ORDER BY ordinal", [abs(relPath)])[0]?.values ?? [];

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cg-deco-")));
    write("package.json", "{}");
    // Enough unrelated files that a few re-extractions stay under the rebuild threshold.
    for (let i = 0; i < 30; i++) write(`src/filler${i}.ts`, `export function filler${i}() { return ${i}; }\n`);
    write("src/auth.ts", "export function Auth() { return () => {}; }\n");
    write("src/index.ts", 'export { Auth } from "./auth";\n');
    write("src/service.ts", 'import { Auth } from "./index";\n@Auth() export class Service {}\n');
    write("src/late.ts", 'import { Late } from "./late-deco";\n@Late() export class Waiting {}\n');
    write("src/main.py", "def main():\n    return 1\n");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    workerState.reset();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stores decorator rows on the first pass", async () => {
    const indexer = await indexOnce();

    expect(identityOf(indexer, "src/service.ts")).toEqual([["imported", abs("src/auth.ts"), null]]);
    expect(identityOf(indexer, "src/late.ts")).toEqual([["unresolved", null, 'module "./late-deco" not found']]);
  });

  it("stores C# attribute rows on the first pass and keeps them on a warm run (#924)", async () => {
    write("cs/Foo.cs", "namespace Ns { public class FooAttribute : System.Attribute {} }\n");
    write("cs/Api.cs", "using Ns;\n[Foo] public class Api {}\n");
    const rows = (indexer: CallGraphIndexer) => indexer.getDb().exec(
      "SELECT identity_kind, resolved_type, identity_reason FROM decorator_applications WHERE path = ?", [abs("cs/Api.cs")])[0]?.values ?? [];

    expect(rows(await indexOnce())).toEqual([["imported", "Ns.FooAttribute", "project scope not checked"]]);
    expect(rows(await indexOnce())).toEqual([["imported", "Ns.FooAttribute", "project scope not checked"]]);
  });

  it("reads and parses no source file on a warm run with nothing changed (A9.5, A9.6, A9.7)", async () => {
    await indexOnce();
    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");
    const extractSource = vi.spyOn(GraphExtractor.prototype, "extractSource");

    const indexer = await indexOnce();

    expect(extractFile).not.toHaveBeenCalled();
    expect(extractSource).not.toHaveBeenCalled();
    expect(identityOf(indexer, "src/service.ts")).toEqual([["imported", abs("src/auth.ts"), null]]);
  });

  it("records a failed extraction with a fixed word and retries it on the next pass (F-06)", async () => {
    const real = GraphExtractor.prototype.extractFile;
    const failing = vi.spyOn(GraphExtractor.prototype, "extractFile").mockImplementation(function (this: GraphExtractor, filePath, ...rest) {
      if (filePath === abs("src/service.ts")) return Promise.reject(new Error(`cannot parse ${filePath}: secret source text`));
      if (filePath === abs("src/auth.ts")) return Promise.reject(Object.assign(new Error(`EACCES: ${filePath}`), { code: "EACCES" }));
      if (filePath === abs("src/main.py")) return Promise.reject(new Error("python failure"));
      return real.call(this, filePath, ...rest);
    });
    let indexer = await indexOnce();
    failing.mockRestore();

    const markers = indexer.getNotIndexedFiles();
    expect(markers.map(({ path: file, reason }) => [file, reason])).toEqual([
      [abs("src/auth.ts"), "read failed"],
      [abs("src/main.py"), "extraction failed"],
      [abs("src/service.ts"), "extraction failed"],
    ]);
    expect(markers.every(({ reason }) => REASONS.includes(reason))).toBe(true);
    expect(JSON.stringify(indexer.getDb().exec("SELECT * FROM file_index"))).not.toContain("secret");
    // Every language records its failures: the Python file is listed too (it was a silent skip before).
    expect(indexer.getFileRecord(abs("src/main.py"))).not.toBeNull();

    // The marker never matches a disk mtime, even 0: the next pass retries the file.
    fs.utimesSync(path.join(tmpDir, "src/service.ts"), 0, 0);
    indexer = await indexOnce();
    expect(indexer.getNotIndexedFiles()).toEqual([]);
    expect(identityOf(indexer, "src/service.ts")).toEqual([["imported", abs("src/auth.ts"), null]]);
  });

  it("records a failed write", async () => {
    const real = CallGraphIndexer.prototype.indexFile;
    vi.spyOn(CallGraphIndexer.prototype, "indexFile").mockImplementation(function (this: CallGraphIndexer, ...args) {
      if (args[2] === abs("src/service.ts")) throw new Error("constraint failed");
      return real.apply(this, args);
    });

    const indexer = await indexOnce();

    expect(indexer.getNotIndexedFiles().map(({ reason }) => reason)).toEqual(["write failed"]);
  });

  it("drops the marker of a broken file once it is deleted", async () => {
    const real = GraphExtractor.prototype.extractFile;
    const failing = vi.spyOn(GraphExtractor.prototype, "extractFile").mockImplementation(function (this: GraphExtractor, filePath, ...rest) {
      return filePath === abs("src/service.ts") ? Promise.reject(new Error("broken")) : real.call(this, filePath, ...rest);
    });
    await indexOnce();
    failing.mockRestore();

    fs.rmSync(path.join(tmpDir, "src/service.ts"));
    const indexer = await indexOnce();

    expect(indexer.getNotIndexedFiles()).toEqual([]);
    expect(indexer.getIndexedPaths()).not.toContain(abs("src/service.ts"));
  });

  it("re-extracts a decorated file when the barrel it read changes", async () => {
    await indexOnce();
    write("src/other-auth.ts", "export function Auth() { return () => {}; }\n");
    await indexOnce();
    const extractFile = vi.spyOn(GraphExtractor.prototype, "extractFile");

    write("src/index.ts", 'export { Auth } from "./other-auth";\n');
    const indexer = await indexOnce();

    expect(extractFile.mock.calls.map(([file]) => file)).toContain(abs("src/service.ts"));
    expect(identityOf(indexer, "src/service.ts")).toEqual([["imported", abs("src/other-auth.ts"), null]]);
  });

  it("re-extracts a decorated file when the declaring file is deleted", async () => {
    await indexOnce();

    fs.rmSync(path.join(tmpDir, "src/auth.ts"));
    const indexer = await indexOnce();

    expect(identityOf(indexer, "src/service.ts")).toEqual([["imported", abs("src/index.ts"), '"src/index.ts" does not export "Auth"']]);
  });

  it("re-extracts a decorated file whose unresolved import names a created file", async () => {
    await indexOnce();

    write("src/late-deco.ts", "export function Late() { return () => {}; }\n");
    const indexer = await indexOnce();

    expect(identityOf(indexer, "src/late.ts")).toEqual([["imported", abs("src/late-deco.ts"), null]]);
  });
});

describe.runIf(HAS_WASM)("CallGraphIndexer.getDecoratorDependentFiles", () => {
  const SQL_WASM_PATH = path.join(path.resolve(), "node_modules", "sql.js", "dist", "sql-wasm.wasm");
  let indexer: CallGraphIndexer;

  beforeEach(async () => {
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
  });

  afterEach(() => indexer.dispose());

  const decorated = (file: string, identity: Record<string, unknown>) => {
    indexer.indexFile([], [], file, "typescript", 1, {
      parseError: null,
      members: [],
      applications: [{
        ordinal: 0, target: "class", declaration: "A", className: null, isStatic: false, visibility: null, spelled: "D", isCall: true,
        identity: { kind: "imported", name: "D", module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: [], reason: null, ...identity },
        arguments: [], decoratorLine: 1, decoratorCol: 1, declarationLine: 1, declarationCol: 8,
      }],
    });
  };

  it("returns nothing without decorator rows", () => {
    indexer.indexFile([], [], "/w/a.ts", "typescript", 1, { applications: [], members: [], parseError: null });

    expect(indexer.getDecoratorDependentFiles(["/w/b.ts"], ["/w/c.ts"])).toEqual([]);
  });

  it("finds rows by imported module, declaring module, barrel and created file, never the input files", () => {
    decorated("/w/by-import.ts", { importedFrom: "/w/barrel.ts", module: "/w/decl.ts", via: ["/w/barrel.ts"] });
    decorated("/w/by-module.ts", { importedFrom: "/w/other.ts", module: "/w/decl2.ts" });
    decorated("/w/by-via.ts", { importedFrom: "/w/top.ts", module: "/w/decl3.ts", via: ["/w/top.ts", "/w/mid.ts"] });
    decorated("/w/by-stem.ts", { kind: "unresolved", specifier: "./late" });
    decorated("/w/by-dir.ts", { kind: "unresolved", specifier: "@lib/widgets" });
    indexer.getDb().run("UPDATE decorator_applications SET via = 'not json' WHERE path = '/w/by-module.ts'");

    expect(indexer.getDecoratorDependentFiles(["/w/barrel.ts"], [])).toEqual(["/w/by-import.ts"]);
    expect(indexer.getDecoratorDependentFiles(["/w/decl2.ts"], [])).toEqual(["/w/by-module.ts"]);
    expect(indexer.getDecoratorDependentFiles(["/w/mid.ts"], [])).toEqual(["/w/by-via.ts"]);
    expect(indexer.getDecoratorDependentFiles([], ["/w/src/late.ts", "/w/lib/widgets/index.ts"])).toEqual(["/w/by-dir.ts", "/w/by-stem.ts"]);
    expect(indexer.getDecoratorDependentFiles(["/w/by-import.ts", "/w/barrel.ts"], [])).toEqual([]);
  });

  it("handles 3,000 changed files in one call", () => {
    decorated("/w/user.ts", { importedFrom: "/w/f2999.ts", module: "/w/f2999.ts" });
    const changed = Array.from({ length: 3000 }, (_, index) => `/w/f${index}.ts`);

    expect(indexer.getDecoratorDependentFiles(changed, [])).toEqual(["/w/user.ts"]);
  });
});
