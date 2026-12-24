import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IndexCache, restoreOrBuildIndex } from "@/analyzer/cache/IndexCache";
import { ReverseIndex } from "@/analyzer/ReverseIndex";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "./csharpHarness";

/** A warm run answers like a cold one, whatever the way an import writes its path. */
describe("warm restore and import paths", { timeout: 120_000 }, () => {
  afterEach(() => removeCopies());

  async function run(root: string, target: string): Promise<{ fromCache: boolean; importers: string[] }> {
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    try {
      const outcome = await restoreOrBuildIndex(spider, {
        cache: await IndexCache.open(root),
        reverseIndexOptions: { excludeNodeModules: true, ignoreTypeImports: false },
        buildFullIndex: () => spider.buildFullIndex(),
      });
      const file = path.join(root, target);
      const importers = [...(await spider.findReferencingFiles(file)), ...spider.findProjectLinksTo(file).links];
      return { fromCache: outcome.fromCache, importers: importers.map((dep) => normalizePath(path.relative(root, dep.path))).sort() };
    } finally {
      await spider.dispose();
    }
  }

  it("keeps every edge of a specifier holding `.` or `..`", async () => {
    const root = tempFolder();
    writeFiles(root, {
      "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }',
      "package.json": '{ "name": "fx", "imports": { "#in/*": "./src/*" } }',
      "src/b.ts": "export const b = 1;\n",
      "src/a/keep.ts": "export {};\n",
      "src/plain.ts": 'import { b } from "@/b";\nexport const x = b;\n',
      "src/parent.ts": 'import { b } from "@/a/../b";\nexport const x = b;\n',
      "src/dot.ts": 'import { b } from "@/./b";\nexport const x = b;\n',
      "src/base.ts": 'import { b } from "src/a/../b";\nexport const x = b;\n',
      "src/subpath.ts": 'import { b } from "#in/a/../b.ts";\nexport const x = b;\n',
      "src/relative.ts": 'import { b } from "./a/../b";\nexport const x = b;\n',
    });
    const importers = ["base", "dot", "parent", "plain", "relative", "subpath"].map((name) => `src/${name}.ts`);
    expect(await run(root, "src/b.ts")).toEqual({ fromCache: false, importers });
    expect(await run(root, "src/b.ts")).toEqual({ fromCache: true, importers });
  });

  const fillers = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`src/f${index}.ts`, "export {};\n"]));
  const main = (specifier: string) => ({ "src/main.ts": `import { x } from "${specifier}";\nexport const y = x;\n` });

  const importers = Array.from({ length: 10 }, (_, index) => `src/m${index}.ts`);

  // The 20 % stale limit: with many importers, the run that sees the link rebuilds the index instead of updating it.
  it.each<[string, Record<string, string>, string, string[], boolean]>([
    ["a relative import", { ...fillers(12), ...main("../lib/x") }, "lib/x.ts", ["src/main.ts"], true],
    ["an alias that does not name its target", { ...fillers(12), ...main("@core"), "tsconfig.json": '{ "compilerOptions": { "paths": { "@core": ["./lib/x.ts"] } } }' }, "lib/x.ts", ["src/main.ts"], true],
    ["the same alias with many importers", { ...fillers(12), ...Object.fromEntries(importers.map((file) => [file, main("@core")["src/main.ts"]])), "tsconfig.json": '{ "compilerOptions": { "paths": { "@core": ["./lib/x.ts"] } } }' }, "lib/x.ts", importers, false],
    ["a .NET project reference", { ...fillers(12), "app/App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\lib\\Core.csproj" /></ItemGroup></Project>\n' }, "lib/Core.csproj", ["app/App.csproj"], true],
  ])("follows a folder that becomes a link out of the workspace, then a folder again: %s", async (_name, files, target, expected, linkedFromCache) => {
    const root = tempFolder();
    const outside = tempFolder();
    writeFiles(outside, { ...library, "away/keep.txt": "" });
    writeFiles(root, { ...files, "lib/x.ts": library["x.ts"], "lib/Core.csproj": library["Core.csproj"] });
    const lib = path.join(root, "lib");
    const away = path.join(outside, "away", "lib");
    expect(await run(root, target)).toEqual({ fromCache: false, importers: expected });

    fs.renameSync(lib, away);
    fs.symlinkSync(outside, lib, "junction");
    writeFiles(root, { "src/f0.ts": "export const edited = 1;\n" }); // any edit writes the index again, without the edge
    expect(await run(root, target)).toEqual({ fromCache: linkedFromCache, importers: [] });
    writeFiles(root, { "src/f0.ts": "export const edited = 22;\n" });
    expect((await run(root, target)).importers).toEqual([]);

    fs.unlinkSync(lib);
    fs.renameSync(away, lib);
    expect(await run(root, target)).toEqual({ fromCache: false, importers: expected });
    expect(await run(root, target)).toEqual({ fromCache: true, importers: expected });
  });

  const library = { "x.ts": "export const x = 1;\n", "Core.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n' };
  const reference = (folder: string) => `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\${folder}\\Core.csproj" /></ItemGroup></Project>\n`;
  const alias = (name: string, folder: string) => `{ "compilerOptions": { "paths": { "${name}": ["./${folder}/x.ts"] } } }`;

  /** Links `folder` of root out of the workspace; the returned function puts the real folder back. */
  function linkOut(root: string, folder: string): () => void {
    const outside = tempFolder();
    writeFiles(outside, library);
    fs.symlinkSync(outside, path.join(root, folder), "junction");
    return () => {
      fs.unlinkSync(path.join(root, folder));
      writeFiles(root, Object.fromEntries(Object.entries(library).map(([name, text]) => [`${folder}/${name}`, text])));
    };
  }

  it.each<[string, Record<string, string>, string, string]>([
    ["a relative import", main("../lib/x"), "lib/x.ts", "src/main.ts"],
    ["an alias that does not name its target", { ...main("@core"), "tsconfig.json": alias("@core", "lib") }, "lib/x.ts", "src/main.ts"],
    ["a .NET project reference", { "app/App.csproj": reference("lib") }, "lib/Core.csproj", "app/App.csproj"],
  ])("finds the importers of a folder that was a link when the index was built: %s", async (_name, files, target, importer) => {
    const root = tempFolder();
    writeFiles(root, { ...fillers(30), ...files });
    const restore = linkOut(root, "lib");
    expect(await run(root, target)).toEqual({ fromCache: false, importers: [] });
    restore();
    expect((await run(root, target)).importers).toEqual([importer]);
    expect(await run(root, target)).toEqual({ fromCache: true, importers: [importer] });
  });

  it("analyzes only a skipped file again when it is alone in its folder", async () => {
    const root = tempFolder();
    const outside = tempFolder();
    writeFiles(outside, library);
    writeFiles(root, { ...fillers(3), ...main(normalizePath(path.relative(path.join(root, "src"), path.join(outside, "x")))), "odd/big.ts": `// ${"x".repeat(5 * 1024 * 1024)}\n` });
    expect((await run(root, "src/f0.ts")).fromCache).toBe(false);
    const written = (await IndexCache.open(root)).readReverseIndex({ excludeNodeModules: true, ignoreTypeImports: false });
    const index = ReverseIndex.deserialize(JSON.parse(written ?? "{}"), root);
    const onDisk = ["src/main.ts", "src/f0.ts", "src/f1.ts", "src/f2.ts", "odd/big.ts"].map((file) => path.join(root, file));
    expect(index?.getOutOfRootImports().count).toBe(1);
    expect((await index?.validateIndex(1, onDisk))?.staleFiles).toEqual([normalizePath(onDisk[4])]);
  });

  it.each<[string, Record<string, string>, string, [string, string]]>([
    ["aliases", { "src/a.ts": main("@a")["src/main.ts"], "src/b.ts": main("@b")["src/main.ts"], "tsconfig.json": '{ "compilerOptions": { "paths": { "@a": ["./liba/x.ts"], "@b": ["./libb/x.ts"] } } }' }, "x.ts", ["src/a.ts", "src/b.ts"]],
    [".NET project references", { "a/A.csproj": reference("liba"), "b/B.csproj": reference("libb") }, "Core.csproj", ["a/A.csproj", "b/B.csproj"]],
  ])("remembers the second of two linked folders put back one after the other: %s", async (_name, files, target, [first, second]) => {
    const root = tempFolder();
    writeFiles(root, { ...fillers(30), ...files });
    for (const folder of ["liba", "libb"]) writeFiles(root, Object.fromEntries(Object.entries(library).map(([name, text]) => [`${folder}/${name}`, text])));
    expect((await run(root, `libb/${target}`)).importers).toEqual([second]);
    const restores = ["liba", "libb"].map((folder) => {
      fs.rmSync(path.join(root, folder), { recursive: true });
      return linkOut(root, folder);
    });
    expect((await run(root, `libb/${target}`)).importers).toEqual([]);
    restores[0]();
    expect((await run(root, `liba/${target}`)).importers).toEqual([first]);
    expect((await run(root, `libb/${target}`)).importers).toEqual([]);
    restores[1]();
    expect((await run(root, `libb/${target}`)).importers).toEqual([second]);
    expect(await run(root, `libb/${target}`)).toEqual({ fromCache: true, importers: [second] });
  });
});
