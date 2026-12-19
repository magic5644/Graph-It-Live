import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { IndexCache, restoreOrBuildIndex } from "@/analyzer/cache/IndexCache";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "./csharpHarness";

// #958 D8: a .cs added or deleted between two CLI runs (no watcher) reaches the owning .csproj through `withAffectedFiles`.
describe("warm restore and project links", { timeout: 120_000 }, () => {
  afterEach(() => removeCopies());

  async function run(root: string): Promise<{ fromCache: boolean; owners: Record<string, string[]> }> {
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    try {
      const outcome = await restoreOrBuildIndex(spider, {
        cache: await IndexCache.open(root),
        reverseIndexOptions: { excludeNodeModules: true, ignoreTypeImports: false },
        buildFullIndex: () => spider.buildFullIndex(),
      });
      // The stored reverse links only (no re-analysis): what a warm find_referencing_files sees.
      const owners: Record<string, string[]> = {};
      for (const file of ["p/F0.cs", "p/F3.cs", "p/New.cs", "p/Later.cs"]) owners[file] = spider.findProjectLinksTo(path.join(root, file)).links.map((link) => normalizePath(path.relative(root, link.path)));
      return { fromCache: outcome.fromCache, owners };
    } finally {
      await spider.dispose();
    }
  }

  it("an offline add and delete update the .csproj contains list", async () => {
    const root = tempFolder();
    const files: Record<string, string> = { "p/P.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n' };
    for (let index = 0; index < 30; index++) files[`p/F${index}.cs`] = `namespace N { public class C${index} {} }\n`;
    writeFiles(root, files);
    const cold = await run(root);
    expect(cold.fromCache).toBe(false);
    expect(cold.owners).toEqual({ "p/F0.cs": ["p/P.csproj"], "p/F3.cs": ["p/P.csproj"], "p/New.cs": [], "p/Later.cs": [] });

    writeFiles(root, { "p/New.cs": "namespace N { public class Added {} }\n" });
    fs.rmSync(path.join(root, "p/F3.cs"));
    const warm = await run(root);
    expect(warm.fromCache).toBe(true);
    expect(warm.owners).toEqual({ "p/F0.cs": ["p/P.csproj"], "p/F3.cs": [], "p/New.cs": ["p/P.csproj"], "p/Later.cs": [] });

    // An add alone: no deleted file re-reads the project, the `.cs` event (undefined: create or change) does.
    writeFiles(root, { "p/Later.cs": "namespace N { public class Later {} }\n" });
    const added = await run(root);
    expect(added.fromCache).toBe(true);
    expect(added.owners["p/Later.cs"]).toEqual(["p/P.csproj"]);
  });
});
