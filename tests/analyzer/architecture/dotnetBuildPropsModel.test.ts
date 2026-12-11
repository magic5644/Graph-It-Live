import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildArchitectureGraph, type AnalyzeFile } from "@/analyzer/architecture/ArchitectureGraphBuilder";
import { viewUnitLevel } from "@/analyzer/architecture/architectureView";
import { dropDotnetGraph, getDotnetGraph } from "@/analyzer/architecture/dotnetProjects";
import { workspaceUnits } from "@/analyzer/architecture/workspaceUnits";
import { Spider } from "@/analyzer/Spider";
import { normalizePath } from "@/shared/path";
import { removeCopies, tempFolder, writeFiles } from "../csharpHarness";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const proj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>`;
const props = (body = "") => `<Project>${body}</Project>`;
const ig = (xml: string) => `<ItemGroup>${xml}</ItemGroup>`;
const ref = (id: string, version?: string) => `<PackageReference Include="${id}"${version === undefined ? "" : ` Version="${version}"`} />`;
const central = (id: string, version: string) => `<PackageVersion Include="${id}" Version="${version}" />`;
const CPM = "<PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>";
const versions = (file = "src/A/A.csproj") => getDotnetGraph(root).facts.get(file)?.packages.map((entry) => `${entry.id}@${entry.version ?? "-"}`);

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-props-model-")));
  dropDotnetGraph(root);
});

afterEach(() => {
  dropDotnetGraph(root);
  fs.rmSync(root, { recursive: true, force: true });
  removeCopies();
});

describe("getDotnetGraph keeps props facts fresh (stamps)", () => {
  beforeEach(() => {
    write("src/A/A.csproj", proj(ig(ref("Lib"))));
  });

  it("returns the same model while nothing changed", () => {
    write("Directory.Packages.props", props(CPM + ig(central("Lib", "1.0"))));
    const first = getDotnetGraph(root);
    expect(getDotnetGraph(root)).toBe(first);
  });

  it("rebuilds on an edit, a deletion and a re-creation of Directory.Packages.props", () => {
    write("Directory.Packages.props", props(CPM + ig(central("Lib", "1.0"))));
    expect(versions()).toEqual(["Lib@1.0"]);
    write("Directory.Packages.props", props(CPM + ig(central("Lib", "22.0.0"))));
    expect(versions()).toEqual(["Lib@22.0.0"]);
    fs.rmSync(path.join(root, "Directory.Packages.props"));
    expect(versions()).toEqual(["Lib@-"]);
    write("Directory.Packages.props", props(CPM + ig(central("Lib", "3"))));
    expect(versions()).toEqual(["Lib@3"]);
  });

  it("rebuilds on an edit of an imported props", () => {
    write("build/common.props", props(ig(ref("Common", "1"))));
    write("Directory.Build.props", props('<Import Project="build/common.props" />'));
    expect(versions()).toEqual(["Common@1", "Lib@-"]);
    write("build/common.props", props(ig(ref("Common", "1") + ref("Extra", "2"))));
    expect(versions()).toEqual(["Common@1", "Extra@2", "Lib@-"]);
  });

  it("sees a missing-but-named import created later", () => {
    write("Directory.Build.props", props('<Import Project="later.props" Condition="Exists(\'later.props\')" />'));
    expect(versions()).toEqual(["Lib@-"]);
    expect(getDotnetGraph(root).readProps.has("later.props")).toBe(true);
    write("later.props", props(ig(ref("Later", "1"))));
    expect(versions()).toEqual(["Later@1", "Lib@-"]);
  });

  it("sees a props created in an ancestor folder that holds no file the model read", () => {
    expect(versions()).toEqual(["Lib@-"]);
    write("src/Directory.Packages.props", props(CPM + ig(central("Lib", "9"))));
    expect(versions()).toEqual(["Lib@9"]);
    write("Directory.Build.props", props(ig(ref("Root", "1"))));
    expect(versions()).toEqual(["Lib@9", "Root@1"]);
  });

  it("reads a props that was refused again after it is fixed (the file stays stamped)", () => {
    write("Directory.Packages.props", "<Project><ItemGroup></Project>");
    expect(versions()).toEqual(["Lib@-"]);
    write("Directory.Packages.props", props(CPM + ig(central("Lib", "4"))));
    expect(versions()).toEqual(["Lib@4"]);
  });
});

describe("units carry dotnetProjects", () => {
  const analyzer: AnalyzeFile = () => Promise.resolve([]);

  it("copies the facts sorted by file, never into the view level the webview gets", async () => {
    write("Directory.Packages.props", props(CPM + ig(central("Lib", "1.0"))));
    write("B/B.csproj", proj(ig(ref("Lib"))));
    write("A/A.csproj", proj(ig(ref("Lib"))));
    write("A/A.cs", "");
    write("B/B.cs", "");
    const graph = await buildArchitectureGraph(root, analyzer);
    const source = workspaceUnits(graph, root);
    expect(source.units.dotnetProjects?.map((entry) => entry.file)).toEqual(["A/A.csproj", "B/B.csproj"]);
    expect(source.units.dotnetProjects?.[0].packages).toEqual([{ id: "Lib", version: "1.0", source: "central", declaredIn: "A/A.csproj", versionIn: "Directory.Packages.props" }]);
    const view = viewUnitLevel(source, 50);
    expect(JSON.stringify(view)).not.toContain("dotnetProjects");
    expect(JSON.stringify(view)).not.toContain("Directory.Packages.props");
    expect(view.units).toBeDefined();
  });

  it("omits the key without a .NET project and keeps non-.NET output unchanged", async () => {
    write("src/a.ts", "");
    const graph = await buildArchitectureGraph(root, analyzer);
    const { units } = workspaceUnits(graph, root);
    expect("dotnetProjects" in units).toBe(false);
  });
});

describe("AC5: a package namespace is never reported unresolved (non-regression)", () => {
  const cs = "using Serilog;\nusing Microsoft.Extensions.Logging;\nnamespace App;\npublic class Use { }\n";
  const files = (withPackages: boolean): Record<string, string> => ({
    "App/App.csproj": proj(withPackages ? ig(`${ref("Serilog")}${ref("Microsoft.Extensions.Logging")}`) : ""),
    "App/Use.cs": cs,
    ...(withPackages ? { "Directory.Packages.props": props(CPM + ig(`${central("Serilog", "3.1.1")}${central("Microsoft.Extensions.Logging", "8.0.0")}`)) } : {}),
  });

  async function unresolved(withPackages: boolean) {
    const folder = tempFolder();
    writeFiles(folder, files(withPackages));
    const spider = new Spider({ rootDir: folder, extensionPath: process.cwd(), enableReverseIndex: true });
    try {
      await spider.buildFullIndex();
      return (await spider.getUnresolvedImports())?.map((item) => `${normalizePath(path.relative(folder, item.importer))}:${JSON.stringify(item)}`.replaceAll(normalizePath(folder), "")) ?? [];
    } finally {
      await spider.dispose();
    }
  }

  it("reports the same unresolved imports with and without packages and props, and none for Use.cs", async () => {
    const without = await unresolved(false);
    const withPackages = await unresolved(true);
    expect(withPackages).toEqual(without);
    expect(withPackages.filter((line) => line.startsWith("App/Use.cs"))).toEqual([]);
  }, 60_000);
});
