import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDotnetGraph } from "../../../src/analyzer/architecture/dotnetProjects";
import { workerState } from "../../../src/mcp/shared/state";
import { renderToolMarkdown } from "../../../src/mcp/markdownViews";
import { DOTNET_REFERENCES_CAP } from "../../../src/shared/architecture-model";
import { executeExploreArchitecture, PROJECT_WARNINGS_CAP } from "../../../src/mcp/tools/architecture";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const reference = (ref: string) => `<ProjectReference Include="${ref}" />`;
const csproj = (...refs: string[]) =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map(reference).join("")}</ItemGroup></Project>`;

const units = (params: Record<string, unknown> = {}) => executeExploreArchitecture({ level: "units", ...params } as never) as Promise<Record<string, any>>;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-mcp-dotnet-")));
  workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 3 };
  // No C# file imports another: every edge below is declared by a ProjectReference only.
  vi.spyOn(workerState, "getSpider").mockReturnValue({ analyzeFromIndex: () => Promise.resolve([]) } as never);
});

afterEach(() => {
  workerState.reset();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("explore_architecture level units on a .NET workspace", () => {
  beforeEach(() => {
    write("Api/Api.csproj", csproj("../Core/Core.csproj"));
    write("Api/Program.cs", "class Program {}");
    write("Core/Core.csproj", csproj());
    write("Core/Service.cs", "class Service {}");
  });

  it("returns a declared edge with origin and declaredIn, and no projectWarnings key", async () => {
    const result = await units();
    const edge = result.unitEdges.find((e: any) => e.from === "Api" && e.to === "Core");
    expect(edge).toMatchObject({ origin: "declared", fileEdgeCount: 0, declaredIn: "Api/Api.csproj" });
    expect(result).not.toHaveProperty("projectWarnings");
  });

  it("shows a new ProjectReference after the .csproj is edited", async () => {
    write("Web/Web.csproj", csproj());
    write("Web/Home.cs", "class Home {}");
    expect((await units()).unitEdges.some((e: any) => e.from === "Web")).toBe(false);
    write("Web/Web.csproj", csproj("../Core/Core.csproj"));
    const edge = (await units()).unitEdges.find((e: any) => e.from === "Web" && e.to === "Core");
    expect(edge).toMatchObject({ origin: "declared", declaredIn: "Web/Web.csproj" });
  });

  it("explains an empty evidence page for a declared-only edge", async () => {
    const result = await units({ from: "Api", to: "Core" });
    expect(result.pairs).toEqual([]);
    expect(result).toMatchObject({ origin: "declared", declaredIn: "Api/Api.csproj" });
    expect(result.note).toContain("Declared ProjectReference only");
  });

  it("reports a malformed .csproj as projectWarnings and keeps drawing the rest", async () => {
    write("Bad/Bad.csproj", "<Project><ItemGroup>");
    write("Bad/Bad.cs", "class Bad {}");
    const result = await units();
    // Bad.cs sits under a skipped project: it belongs to no project (#898), a second warning.
    expect(result.projectWarnings).toEqual([expect.objectContaining({ file: "Bad/Bad.csproj" }), expect.objectContaining({ file: ".", reason: expect.stringContaining("belong to no project") })]);
    expect(result.units.map((u: any) => u.key)).toEqual(expect.arrayContaining(["Api", "Core"]));
  });

  it("renders declared-only edges and warnings as Markdown, every cell escaped", async () => {
    write("Bad[x]/Bad.csproj", "<Project><ItemGroup>");
    const text = renderToolMarkdown("graphitlive_explore_architecture", await units());
    expect(text).toContain("## Declared only (no observed use) (1)");
    expect(text).toContain("Api/Api.csproj");
    expect(text).toContain("## Project file warnings (1)");
    expect(text).toContain(String.raw`Bad\[x\]/Bad.csproj`);
    expect(text.split("## Unit edges")[1]?.split("##")[0] ?? "").not.toContain("Api/Api.csproj");
  });
});

describe("explore_architecture: text from project files (#894)", () => {
  it("reaches json and markdown cleaned and capped, with the same warnings as the CLI reader", async () => {
    write("Ok/Ok.csproj", csproj());
    write("Ok/Ok.cs", "class Ok {}");
    // Names legal on every OS: a bidi override (Windows refuses control characters in names) and Markdown syntax.
    write("Bad\u202E/[x](y)@octocat.csproj", `<${"T".repeat(400)}>`);
    write("Bad\u202E/Bad.cs", "class Bad {}");
    const result = await units();
    const cli = readDotnetGraph(root).warnings;
    expect(result.projectWarnings).toEqual([...cli, expect.objectContaining({ file: ".", reason: expect.stringContaining("belong to no project") })]);
    expect(result.projectWarnings.every((warning: { file: string; reason: string }) => !/[\u0000-\u001F\u202E]/.test(warning.file + warning.reason))).toBe(true);
    expect(result.projectWarnings[0].file).toContain(String.raw`\u{202E}`);
    expect(result.projectWarnings[0].reason).toContain(`unclosed <${"T".repeat(40)}…>`);
    const text = renderToolMarkdown("graphitlive_explore_architecture", result);
    expect(text).toContain(String.raw`\[x\]\(y\)@` + "\u200Boctocat.csproj");
    expect(text).not.toMatch(/(?<!\\)\]\(y/);
  });
});

describe("explore_architecture project warnings cap", () => {
  it("keeps 50, says how many exist and how to get the rest", async () => {
    write("Ok/Ok.csproj", csproj());
    write("Ok/Ok.cs", "class Ok {}");
    for (let i = 0; i < PROJECT_WARNINGS_CAP + 5; i++) write(`Bad${i}/Bad${i}.csproj`, "<Project><ItemGroup>");
    const result = await units();
    expect(result.projectWarnings).toHaveLength(PROJECT_WARNINGS_CAP);
    expect(result).toMatchObject({ projectWarningsTotal: PROJECT_WARNINGS_CAP + 5, projectWarningsTruncated: true });
    expect(result.projectWarningsNext).toContain("graph-it check-architecture");
    expect(renderToolMarkdown("graphitlive_explore_architecture", result)).toContain("run graph-it check-architecture");
  });

  it("does not flag truncation at exactly 50", async () => {
    write("Ok/Ok.csproj", csproj());
    write("Ok/Ok.cs", "class Ok {}");
    for (let i = 0; i < PROJECT_WARNINGS_CAP; i++) write(`Bad${i}/Bad${i}.csproj`, "<Project><ItemGroup>");
    const result = await units();
    expect(result.projectWarnings).toHaveLength(PROJECT_WARNINGS_CAP);
    expect(result).not.toHaveProperty("projectWarningsTruncated");
  });
});

describe("explore_architecture when nothing is drawable", () => {
  it("fails with an actionable message naming the file", async () => {
    // A .csproj is itself a graph file, so only a solution with no readable project and no source leaves nothing to draw.
    write("App.slnx", "<Solution>");
    await expect(units()).rejects.toThrow(/No readable \.NET project in App\.slnx.*Fix the XML\.$/);
  });
});

describe("explore_architecture on a non-.NET workspace", () => {
  it("adds none of the .NET keys", async () => {
    write("src/a.ts", "export const a = 1;");
    write("package.json", "{}");
    const result = await units();
    const json = JSON.stringify(result);
    expect(json).not.toMatch(/"origin"|"projectWarnings|"dotnetReferences|"undeclaredFileEdgeCount|"group"|declaredIn/);
  });
});

describe("explore_architecture C# reference findings (#898)", () => {
  it("returns an unused reference with its low-confidence note in markdown", async () => {
    write("Api/Api.csproj", csproj("../Core/Core.csproj"));
    write("Api/Program.cs", "class Program {}");
    write("Core/Core.csproj", csproj());
    write("Core/Service.cs", "class Service {}");
    const result = await units();
    expect(result.dotnetReferences).toEqual({ undeclared: [], unused: [expect.objectContaining({ sourceProject: "Api", targetProject: "Core", confidence: "low" })] });
    const text = renderToolMarkdown("graphitlive_explore_architecture", result) ?? "";
    expect(text).toContain("## Unused project references (1)");
    expect(text).toContain("Low confidence, never fails the check");
    expect(text).not.toContain("Undeclared project references");
  });

  it("keeps 50 of each list, with totals and how to list every one, at 51 findings", async () => {
    write("Core/Core.csproj", csproj());
    write("Core/Service.cs", "class Service {}");
    for (let i = 0; i < DOTNET_REFERENCES_CAP + 1; i++) {
      write(`P${i}/P${i}.csproj`, csproj("../Core/Core.csproj"));
      write(`P${i}/A.cs`, "class A {}");
    }
    const result = await units();
    expect(result.dotnetReferences.unused).toHaveLength(DOTNET_REFERENCES_CAP);
    expect(result.dotnetReferences).toMatchObject({ truncated: true, unusedTotal: DOTNET_REFERENCES_CAP + 1, undeclaredTotal: 0 });
    expect(result.dotnetReferences.next).toContain("graph-it check-architecture");
    expect(renderToolMarkdown("graphitlive_explore_architecture", result)).toContain("run graph-it check-architecture to list every one");
  });

  it("has no dotnetReferences key when every reference is used or none is declared", async () => {
    write("Solo/Solo.csproj", csproj());
    write("Solo/A.cs", "class A {}");
    expect(await units()).not.toHaveProperty("dotnetReferences");
  });
});
