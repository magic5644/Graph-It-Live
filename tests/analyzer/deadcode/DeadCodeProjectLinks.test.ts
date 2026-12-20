import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildArchitectureGraph } from "@/analyzer/architecture/ArchitectureGraphBuilder";
import { Spider } from "@/analyzer/Spider";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "../csharpHarness";

// #958 A6: project-family files and their links never change a code consumer.
const CODE: Record<string, string> = {
  "src/Core/Core.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
  "src/Core/Order.cs": "namespace Shop.Core { public class Order {} public class Unused {} }\n",
  "src/Core/Dead.cs": "namespace Shop.Core { public class Dead {} }\n",
  "src/App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><ProjectReference Include="..\\Core\\Core.csproj" /></ItemGroup></Project>\n',
  "src/App/Checkout.cs": "using Shop.Core;\nnamespace Shop.App { public class Checkout { Order order; } }\n",
  "src/App/LoopA.cs": "namespace Shop.App { public class A { B b; } }\n",
  "src/App/LoopB.cs": "namespace Shop.App { public class B { A a; } }\n",
};
const PROJECT_FAMILY: Record<string, string> = {
  // A solution listing a project missing inside its own folder (julien r3: no reach for its row).
  "Shop.sln": 'Microsoft Visual Studio Solution File, Format Version 12.00\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Core", "src\\Core\\Core.csproj", "{00000000-0000-0000-0000-000000000001}"\nEndProject\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "App", "src\\App\\App.csproj", "{00000000-0000-0000-0000-000000000002}"\nEndProject\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Gone", "src\\Gone\\Gone.csproj", "{00000000-0000-0000-0000-000000000003}"\nEndProject\nGlobal\nEndGlobal\n',
  "Directory.Build.props": "<Project>\n  <PropertyGroup><LangVersion>latest</LangVersion></PropertyGroup>\n</Project>\n",
  "src/App/app.targets": "<Project>\n</Project>\n",
};

async function outputs(files: Record<string, string>) {
  const root = tempFolder();
  writeFiles(root, files);
  const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  try {
    await spider.buildFullIndex();
    // The analyzer writes ids and paths normalizePath'd (forward slashes, lower-case drive): strip the root in that form too.
    const strip = (text: string) => text.replaceAll(normalizePath(root), "<root>").replaceAll(root, "<root>");
    const rel = (file: string) => normalizePath(path.relative(root, file));
    const unreferenced = await spider.scanUnreferencedFiles(root);
    const dead = await spider.scanDeadCode(root);
    const graph = await buildArchitectureGraph(root, (file) => spider.analyzeFromIndex(file));
    return {
      unreferenced: JSON.parse(strip(JSON.stringify(unreferenced))),
      dead: dead.entries.map((entry) => ({ file: rel(entry.filePath), symbols: entry.unusedSymbols.map((symbol) => strip(JSON.stringify(symbol))) })),
      nodes: graph.nodes.map((node) => rel(node.id)).sort(),
      edges: graph.edges.map((edge) => `${edge.sourceRelative} -> ${edge.targetRelative}`).sort(),
      unmatched: "unmatchedFiles" in graph ? graph.unmatchedFiles : undefined,
      impact: (await spider.findReferencingFiles(path.join(root, "src/Core/Order.cs"))).map((dep) => rel(dep.path)),
      callers: spider.getCallerCount(path.join(root, "src/Core/Dead.cs")),
    };
  } finally {
    await spider.dispose();
  }
}

describe("dead code, cycles, impact and architecture with project links (#958 A6)", { timeout: 120_000 }, () => {
  afterEach(() => removeCopies());

  it("are identical with and without the project-family files; a dead file stays dead with an owning csproj", async () => {
    const without = await outputs(CODE);
    const withLinks = await outputs({ ...CODE, ...PROJECT_FAMILY });
    expect(withLinks).toEqual(without);
    expect(JSON.stringify(withLinks.unreferenced)).toContain("Dead.cs");
    expect(withLinks.callers).toBe(0);
    expect(withLinks.impact).toEqual(["src/App/Checkout.cs"]);
    // The A <-> B cycle is there, and nothing else joins it.
    expect(withLinks.edges).toEqual(expect.arrayContaining(["src/App/LoopA.cs -> src/App/LoopB.cs", "src/App/LoopB.cs -> src/App/LoopA.cs"]));
    expect(withLinks.nodes.some((node) => /\.(?:sln|props|targets)$/.test(node))).toBe(false);
  });
});
