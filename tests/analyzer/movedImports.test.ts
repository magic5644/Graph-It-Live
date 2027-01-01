import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageService } from "@/analyzer/LanguageService";
import { importersToReadAgain, namesIn } from "@/analyzer/movedImports";
import type { RecordedImport } from "@/analyzer/types";
import type { PathResolver } from "@/analyzer/utils/PathResolver";
import { ReportReads } from "@/analyzer/utils/ReportReads";

const imported = (sourcePath: string, specifier: string, targetPath: string | null = null): RecordedImport => ({ sourcePath, specifier, targetPath });

/** `found`: where each specifier resolves now; `inside`: whether a path is in the workspace. */
function readAgain(imports: RecordedImport[], moved: string[], found: Record<string, string> = {}, inside = true) {
  const resolvePath = vi.fn(async (_file: string, specifier: string) => found[specifier] ?? null);
  const getAnalyzer = vi.fn((file: string) => {
    if (/\.(?:json|zzz)$/.test(file)) throw new Error(`Unsupported language for file: ${file}`);
    return { resolvePath };
  });
  const localTargetOf = vi.fn(async (_file: string, specifier: string) => (specifier.startsWith(".") ? specifier : null));
  const isWithinWorkspace = vi.fn(() => inside);
  const result = importersToReadAgain(imports, moved, { getAnalyzer } as unknown as LanguageService, { localTargetOf, isWithinWorkspace } as unknown as PathResolver);
  return { result, resolvePath, localTargetOf, isWithinWorkspace };
}

describe("importersToReadAgain", () => {
  // The folders of these paths do not exist: their names are unknown, so each import is looked up.
  let stemsIn: { mockReturnValue(names: ReadonlySet<string> | null): unknown };
  beforeEach(() => {
    stemsIn = vi.spyOn(ReportReads.prototype, "stemsIn").mockReturnValue(null);
  });

  it.each([
    ["the name of a Python module", "c:/w/use.py", "pkg.New", "c:/w/pkg/new.py", true],
    ["the folder of a Python module", "c:/w/use.py", "app.pkg", "c:/w/app/pkg/new.py", true],
    ["a Python import without a name", "c:/w/pkg/use.py", ".", "c:/w/pkg/new.py", true],
    ["a folder inside the import only", "c:/w/use.py", "app.pkg.other", "c:/w/app/new.py", false],
    ["the module of a package", "c:/w/use.py", "app.pkg.other", "c:/w/app/__init__.py", true],
    ["the parent folder of a new package", "c:/w/use.py", "app", "c:/w/app/x/__init__.py", true],
    ["the module of a Rust folder", "/w/src/main.rs", "crate::a::f", "/w/src/a/mod.rs", true],
    ["a Rust crate root", "/w/k/src/b.rs", "std::fmt", "/w/k/src/lib.rs", true],
    ["the root of another crate", "/w/k/src/b.rs", "std::fmt", "/w/kk/src/lib.rs", false],
    ["a Go package", "/w/main.go", "example.com/app/util", "/w/a/util/m.go", true],
    ["a Java class", "/w/App.java", "com.acme.lib.Tool", "/w/lib/com/acme/lib/Tool.java", true],
    ["a file of another language", "/w/use.py", "util", "/w/util.go", false],
  ])("finds the importers by %s", async (_, source, specifier, moved, expected) => {
    expect(await readAgain([imported(source, specifier)], [moved]).result).toEqual(expected ? [source] : []);
  });

  it.each([
    ["the same Windows target", "C:\\w\\x\\index.ts", "c:/w/x/index.ts", []],
    ["another target", "C:\\w\\x.ts", "c:/w/x/index.ts", ["c:/w/use.ts"]],
    ["a target at last", "C:\\w\\x.ts", null, ["c:/w/use.ts"]],
  ])("resolves a TypeScript import again and finds %s", async (_, now, before, expected) => {
    expect(await readAgain([imported("c:/w/use.ts", "./x", before)], ["c:/w/x.ts"], { "./x": now }).result).toEqual(expected);
  });

  it.each([
    ["another name", "./x", "/w/x.ts", "/w/other.ts", 0],
    ["the emitted extension", "./x.js", "/w/x.ts", "/w/other.ts", 0],
    ["a bundler query", "./x.vue?raw", "/w/x.vue", "/w/other.ts", 0],
    ["an alias", "@/lib/x", "/w/src/lib/x.ts", "/w/other.ts", 0],
    ["the same name", "@/lib/x", "/w/src/lib/x.ts", "/w/b/lib/x.js", 1],
    ["the same name in another case", "./X", "/w/x.ts", "/w/X.js", 1],
    ["an index file", "./x", "/w/x.js", "/w/x/index.ts", 1],
    ["the index file of the folder itself", ".", "/w/index.ts", "/w/index.js", 1],
    ["any name, for an alias that hides its target", "config", "/w/src/default.ts", "/w/gen/first.ts", 1],
    ["any name, for a renamed package", "@acme/core", "/w/packages/kernel/index.ts", "/w/packages/kernel/index.js", 1],
  ])("resolves an import with a target again only for %s", async (_, specifier, target, moved, expected) => {
    const run = readAgain([imported("/w/use.ts", specifier, target)], [moved], { [specifier]: target });

    expect(await run.result).toEqual([]);
    expect(run.resolvePath).toHaveBeenCalledTimes(expected);
  });

  it("never looks up a saved specifier that leaves the workspace", async () => {
    const run = readAgain([imported("/w/a.ts", "../../s", "/w/s.ts"), imported("/w/b.ts", "../../s")], ["/w/s.ts"], {}, false);

    expect(await run.result).toEqual(["/w/a.ts"]);
    expect(run.resolvePath).not.toHaveBeenCalled();
    expect(run.localTargetOf).not.toHaveBeenCalled();
  });

  it("looks up only the project imports without a target when no file moved", async () => {
    const files = Array.from({ length: 200 }, (_, i) => imported(`/w/f${i}.ts`, `./g${i}`, `/w/g${i}.ts`));
    const run = readAgain([...files, imported("/w/f0.ts", "react"), imported("/w/f0.ts", "./gone")], []);

    expect(await run.result).toEqual([]);
    expect(run.resolvePath).toHaveBeenCalledTimes(1);
    expect(run.isWithinWorkspace.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it("looks up no relative import whose folder holds no such name", async () => {
    stemsIn.mockReturnValue(new Set(["there"]));
    const run = readAgain([imported("/w/a.ts", "./gone"), imported("/w/b.ts", "./There.js?raw"), imported("/w/c.ts", "@/gone")], [], { "./There.js?raw": "/w/there.ts" });

    expect(await run.result).toEqual(["/w/b.ts"]);
    expect(run.localTargetOf.mock.calls.map(([, specifier]) => specifier)).toEqual(["./There.js?raw", "@/gone"]);
  });

  it("takes an alias that starts with a dot for no relative path", async () => {
    stemsIn.mockReturnValue(new Set());
    const run = readAgain([imported("/w/a.ts", "./.gen/x"), imported("/w/a.ts", ".gen/x"), imported("/w/b.ts", "..gen/x")], [], { ".gen/x": "/w/gen/x.ts", "..gen/x": "/w/gen/x.ts" });

    run.localTargetOf.mockResolvedValue("/w/gen/x");
    expect(await run.result).toEqual(["/w/a.ts", "/w/b.ts"]);
    expect(run.localTargetOf.mock.calls.map(([, specifier]) => specifier)).toEqual([".gen/x", "..gen/x"]);
  });

  it("compares no name longer than a file can have", async () => {
    stemsIn.mockReturnValue(new Set(["b"]));
    const normalize = vi.spyOn(String.prototype, "normalize");
    const run = readAgain([imported("/w/a.ts", `./a${"\u0301".repeat(5000)}`), imported("/w/a.ts", "./b")], []);

    expect(await run.result).toEqual([]);
    expect(Math.max(...normalize.mock.contexts.map((text) => String(text).length))).toBeLessThan(256);
    expect(run.localTargetOf).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["without a target", imported("/w/a.json", "./b")],
    ["with a target", imported("/w/a.zzz", "./b", "/w/b.ts")],
  ])("passes over a saved import %s whose file has no analyzer", async (_, saved) => {
    const run = readAgain([saved, imported("/w/c.ts", "./gone")], ["/w/gone.ts", "/w/b.ts"], { "./gone": "/w/gone.ts" });

    expect(await run.result).toEqual(["/w/c.ts"]);
  });

  it("looks up a bounded number of the imports of one file at the same time", async () => {
    let running = 0;
    let most = 0;
    const run = readAgain(Array.from({ length: 500 }, (_, i) => imported("/w/a.ts", `@/g${i}`)), []);
    run.localTargetOf.mockImplementation(async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((done) => { setImmediate(done); });
      running -= 1;
      return null;
    });

    expect(await run.result).toEqual([]);
    expect(run.localTargetOf).toHaveBeenCalledTimes(500);
    expect(most).toBeLessThanOrEqual(32);
  });

  it("looks up no Node.js built-in", async () => {
    const run = readAgain([imported("/w/a.ts", "node:fs")], []);

    expect(await run.result).toEqual([]);
    expect(run.localTargetOf).not.toHaveBeenCalled();
  });

  it.each([
    ["a missing file", (i: number) => imported(`/w/f${i}/a.ts`, "../gone")],
    ["a package, in one folder", (i: number) => imported(`/w/f${i}.ts`, "vitest")],
  ])("looks %s up once for all its importers", async (_, importOf) => {
    const run = readAgain(Array.from({ length: 50 }, (_unused, i) => importOf(i)), []);

    expect(await run.result).toEqual([]);
    expect(run.localTargetOf).toHaveBeenCalledTimes(1);
    expect(run.resolvePath.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("reads every importer of a file that is there now", async () => {
    const run = readAgain([imported("/w/a/u.ts", "../gone"), imported("/w/b/u.ts", "../gone"), imported("/w/b/v.ts", "./gone")], [], { "../gone": "/w/gone.ts" });

    expect(await run.result).toEqual(["/w/a/u.ts", "/w/b/u.ts"]);
  });

  it.each([100, 200])("does one lookup for each import of %i files", async (count) => {
    const run = readAgain(Array.from({ length: count }, (_, i) => imported(`/w/f${i % 10}.ts`, `./g${i}`)), Array.from({ length: count }, (_, i) => `/w/m${i}.ts`));

    expect(await run.result).toEqual([]);
    expect(run.resolvePath).toHaveBeenCalledTimes(count);
  });
});

describe("namesIn", () => {
  it("lists the names of a specifier in lower case, none for dots", () => {
    expect(namesIn("com.acme.Tool")).toEqual(["com", "acme", "tool"]);
    expect(namesIn("..")).toEqual([]);
  });
});
