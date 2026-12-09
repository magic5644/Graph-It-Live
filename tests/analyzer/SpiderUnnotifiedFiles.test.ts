import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { buildArchitectureGraph } from "@/analyzer/architecture/ArchitectureGraphBuilder";
import { removeCopies, tempFolder, writeFiles } from "./csharpHarness";

const csproj = '<Project Sdk="Microsoft.NET.Sdk"></Project>\n';
const LIB = { "Lib/Lib.csproj": csproj, "Lib/Lib.cs": "namespace Lib { public class L {} }\n" };
const APP = { "App/App.csproj": csproj, "App/App.cs": "using Lib;\nnamespace App { public class C : L {} }\n" };

/** Files that appear with no watcher event (#898 CI: Linux VS Code delivered none): a refresh must still find every edge. */
describe("files written without a file event", { timeout: 60_000 }, () => {
  const spiders: Spider[] = [];
  afterEach(async () => {
    await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
    removeCopies();
    vi.restoreAllMocks();
  });

  async function indexedWorkspace(): Promise<{ root: string; spider: Spider }> {
    const root = tempFolder();
    writeFiles(root, { "Seed/Seed.csproj": csproj, "Seed/Seed.cs": "namespace Seed { public class S {} }\n" });
    const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    spiders.push(spider);
    await spider.buildFullIndex();
    return { root, spider };
  }

  const refresh = async (root: string, spider: Spider) => {
    const graph = await buildArchitectureGraph(root, (file) => spider.analyzeFromIndex(file));
    return graph.edges.map((edge) => `${edge.sourceRelative} -> ${edge.targetRelative}`).sort();
  };

  it.each([
    ["declarer written first", [LIB, APP]],
    ["consumer written first", [APP, LIB]],
  ])("a refresh binds a consumer to a declarer, %s", async (_name, order) => {
    const { root, spider } = await indexedWorkspace();
    for (const files of order) writeFiles(root, files);
    expect(await refresh(root, spider)).toEqual(["App/App.cs -> Lib/Lib.cs"]);
    // The settled edges stay on the next refresh.
    expect(await refresh(root, spider)).toEqual(["App/App.cs -> Lib/Lib.cs"]);
  });

  it("a refresh with nothing new analyses no file again", async () => {
    const { root, spider } = await indexedWorkspace();
    const analyze = vi.spyOn(spider, "analyze");
    await refresh(root, spider);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("a project file edited without an event is read again by the refresh", async () => {
    const { root, spider } = await indexedWorkspace();
    writeFiles(root, { ...LIB, ...APP });
    await refresh(root, spider);
    const project = path.join(root, "App/App.csproj");
    const edited = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>\n';
    fs.writeFileSync(project, edited);
    const queued = vi.spyOn(spider as unknown as { queueDependentsOf: Spider["reanalyzeDependentsOf"] }, "queueDependentsOf");
    await refresh(root, spider);
    expect(queued.mock.calls.map(([file]) => path.basename(file))).toContain("App.csproj");
  });
});
