import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IndexCache, restoreOrBuildIndex } from "@/analyzer/cache/IndexCache";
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
      const importers = await spider.findReferencingFiles(path.join(root, target));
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

  it("follows a folder that becomes a link out of the workspace, then a folder again", async () => {
    const root = tempFolder();
    const outside = tempFolder();
    const library = { "x.ts": "export const x = 1;\n" };
    const filler = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`src/f${index}.ts`, "export {};\n"]));
    writeFiles(outside, library);
    writeFiles(root, { ...filler, "lib/x.ts": library["x.ts"], "src/main.ts": 'import { x } from "../lib/x";\nexport const y = x;\n' });
    expect(await run(root, "lib/x.ts")).toEqual({ fromCache: false, importers: ["src/main.ts"] });

    fs.renameSync(path.join(root, "lib"), path.join(root, "..", `${path.basename(root)}-lib`));
    fs.symlinkSync(outside, path.join(root, "lib"), "junction");
    writeFiles(root, { "src/f0.ts": "export const edited = 1;\n" }); // any edit writes the index again, without the edge
    expect(await run(root, "lib/x.ts")).toEqual({ fromCache: true, importers: [] });

    fs.unlinkSync(path.join(root, "lib"));
    fs.renameSync(path.join(root, "..", `${path.basename(root)}-lib`), path.join(root, "lib"));
    expect(await run(root, "lib/x.ts")).toEqual({ fromCache: true, importers: ["src/main.ts"] });
  });
});
