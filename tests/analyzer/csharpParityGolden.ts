import * as fs from "node:fs";
import * as path from "node:path";
import { Spider } from "@/analyzer/Spider";
import { normalizePath } from "@/analyzer/types";
import { copyFixture, csFiles, fixturePath, removeCopies, tempFolder } from "./csharpHarness";

/**
 * What the unused-export check reads of every `.cs` file of the C# fixtures: the exported symbols and the unused exports,
 * with the workspace root written `<root>`. The golden file next to the fixtures was taken on main 2a4e42f4, before the
 * C# symbol graph (#912): the check must not move.
 */
export async function parityOfFixtures(): Promise<Record<string, unknown>> {
  return { ...(await ofFixtures()), ...(await ofGenerated()) };
}

/** Files that hit the extractor's caps: many private members, a long private name. The unused-export check must read them as before. */
async function ofGenerated(): Promise<Record<string, unknown>> {
  const root = tempFolder();
  const privates = Array.from({ length: 10_001 }, (_, i) => `    private int m${i};`).join("\n");
  fs.writeFileSync(path.join(root, "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
  fs.writeFileSync(path.join(root, "Big.cs"), `namespace N;\npublic class Big\n{\n    public void Used() {}\n${privates}\n}\npublic class Unused { public void Never() {} }\n`);
  fs.writeFileSync(path.join(root, "Long.cs"), `namespace N;\npublic class Long\n{\n    public void Used() {}\n    private int ${"x".repeat(513)};\n}\n`);
  const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  const result: Record<string, unknown> = {};
  try {
    await spider.buildFullIndex();
    for (const file of ["Big.cs", "Long.cs"]) {
      const abs = path.join(root, file);
      const exported = await spider.getExportedSymbols(abs); // NOSONAR: sequential, stable output
      const unused = await spider.findUnusedSymbols(abs); // NOSONAR: sequential, stable output
      result[`generated/${file}`] = JSON.parse(JSON.stringify({ exported, unused }).replaceAll(normalizePath(root), "<root>"));
    }
  } finally {
    await spider.dispose();
    removeCopies();
  }
  return result;
}

async function ofFixtures(): Promise<Record<string, unknown>> {
  const workspaces: Array<[string, string]> = fs.readdirSync(fixturePath("")).map((name) => [name, copyFixture(name)]);
  const project = tempFolder();
  fs.cpSync(path.resolve(__dirname, "../fixtures/csharp-project"), project, { recursive: true });
  workspaces.push(["csharp-project", project]);
  const result: Record<string, unknown> = {};
  try {
    for (const [name, root] of workspaces) {
      const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
      try {
        await spider.buildFullIndex(); // NOSONAR: one workspace at a time
        for (const file of csFiles(root)) {
          const abs = path.join(root, file);
          const exported = await spider.getExportedSymbols(abs); // NOSONAR: sequential, stable output
          const unused = await spider.findUnusedSymbols(abs); // NOSONAR: sequential, stable output
          result[`${name}/${file}`] = JSON.parse(JSON.stringify({ exported, unused }).replaceAll(normalizePath(root), "<root>"));
        }
      } finally {
        await spider.dispose(); // NOSONAR: one workspace at a time
      }
    }
  } finally {
    removeCopies();
  }
  return result;
}
