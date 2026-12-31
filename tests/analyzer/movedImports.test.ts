import { describe, expect, it, vi } from "vitest";
import type { LanguageService } from "@/analyzer/LanguageService";
import { importersToReadAgain, namesIn } from "@/analyzer/movedImports";
import type { RecordedImport } from "@/analyzer/types";
import type { PathResolver } from "@/analyzer/utils/PathResolver";

const imported = (sourcePath: string, specifier: string, targetPath: string | null = null): RecordedImport => ({ sourcePath, specifier, targetPath });

/** `found`: where each specifier resolves now; `inside`: whether a path is in the workspace. */
function readAgain(imports: RecordedImport[], moved: string[], found: Record<string, string> = {}, inside = true) {
  const resolvePath = vi.fn(async (_file: string, specifier: string) => found[specifier] ?? null);
  const getAnalyzer = vi.fn(() => ({ resolvePath }));
  const localTargetOf = vi.fn(async (_file: string, specifier: string) => (specifier.startsWith(".") ? specifier : null));
  const isWithinWorkspace = vi.fn(() => inside);
  const result = importersToReadAgain(imports, moved, { getAnalyzer } as unknown as LanguageService, { localTargetOf, isWithinWorkspace } as unknown as PathResolver);
  return { result, resolvePath, localTargetOf, isWithinWorkspace };
}

describe("importersToReadAgain", () => {
  it.each([
    ["the name of a Python module", "c:/w/use.py", "pkg.New", "c:/w/pkg/new.py", true],
    ["the folder of a Python module", "c:/w/use.py", "app.pkg", "c:/w/app/pkg/new.py", true],
    ["a Python import without a name", "c:/w/pkg/use.py", ".", "c:/w/pkg/new.py", true],
    ["a folder inside the import only", "c:/w/use.py", "app.pkg.other", "c:/w/app/new.py", false],
    ["the module of a package", "c:/w/use.py", "app.pkg.other", "c:/w/app/__init__.py", true],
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
