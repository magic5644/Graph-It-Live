import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { maskXml, readDotnetGraph, shown } from "@/analyzer/architecture/dotnetProjects";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const csproj = (...refs: string[]) => {
  const items = refs.map((ref) => '    <ProjectReference Include="' + ref + '" />').join("\n");
  return `<Project Sdk="Microsoft.NET.Sdk">\n  <ItemGroup>\n${items}\n  </ItemGroup>\n</Project>\n`;
};

const CSHARP = "FAE04EC0-301F-11D3-BF4B-00C04F79EFBC";
const FOLDER = "2150E333-8FDC-42A3-9474-1A3956D46DE8";
const entry = (type: string, name: string, file: string, guid: string) => `Project("{${type}}") = "${name}", "${file}", "{${guid}}"\nEndProject\n`;
const sln = (body: string, nested = "") =>
  `Microsoft Visual Studio Solution File, Format Version 12.00\n${body}Global\n\tGlobalSection(NestedProjects) = preSolution\n${nested}\tEndGlobalSection\nEndGlobal\n`;

const refsOf = (graph: ReturnType<typeof readDotnetGraph>) => graph.refs.map((ref) => `${ref.fromFolder}>${ref.toFolder}`);
const reasons = (graph: ReturnType<typeof readDotnetGraph>) => graph.warnings.map((warning) => `${warning.file}: ${warning.reason}`);
const posixOnly = process.platform === "win32" ? it.skip : it;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-dotnet-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("maskXml", () => {
  it("blanks comment and CDATA bodies, keeping the length and the lines", () => {
    const text = "<a><!-- <b/>\n --><![CDATA[<c/>]]></a>";
    const masked = maskXml(text);
    expect(masked).toHaveLength(text.length);
    expect(masked.split("\n")).toHaveLength(2);
    expect(masked).not.toContain("<b/>");
    expect(masked).not.toContain("<c/>");
    expect(masked.startsWith("<a>")).toBe(true);
  });
});

describe("readDotnetGraph: discovery", () => {
  it("finds nothing in a workspace with no project file", () => {
    write("src/a.ts", "export {}");
    write("node_modules/x/X.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(graph).toMatchObject({ projects: [], refs: [], warnings: [], found: false });
    expect(graph.hasBuildProps("a")).toBe(false);
  });

  it("skips node_modules, bin, obj and .git but not build, out or dist", () => {
    for (const folder of ["node_modules", "bin", "obj", ".git", "build", "out", "dist"]) write(`${folder}/P/P.csproj`, csproj());
    expect(readDotnetGraph(root).projects.map((project) => project.file)).toEqual(["build/P/P.csproj", "dist/P/P.csproj", "out/P/P.csproj"]);
  });

  it("lists a project with its stem, folder and no solution", () => {
    write("src/App/App.csproj", csproj());
    write("Root.csproj", csproj());
    expect(readDotnetGraph(root).projects).toMatchObject([
      { file: "Root.csproj", name: "Root", folder: "" },
      { file: "src/App/App.csproj", name: "App", folder: "src/App" },
    ]);
  });
});

describe("readDotnetGraph: .csproj references", () => {
  it("reads attribute and child-element Include, single and double quotes, any layout", () => {
    write("A/A.csproj", `<Project>\n<ItemGroup>\n<ProjectReference Include='../B/B.csproj'/>\n<ProjectReference\n  Include="../C/C.csproj"\n  Condition="'$(X)' == 'y'">\n<Name>C</Name></ProjectReference>\n<ProjectReference><Include>../D/D.csproj</Include></ProjectReference>\n</ItemGroup></Project>`);
    for (const name of ["B", "C", "D"]) write(`${name}/${name}.csproj`, csproj());
    const graph = readDotnetGraph(root);
    expect(refsOf(graph)).toEqual(["A>B", "A>C", "A>D"]);
    expect(graph.warnings).toEqual([]);
  });

  it("ignores Update and Remove items and references inside comments and CDATA", () => {
    write("A/A.csproj", `<Project><ItemGroup>
<!-- <ProjectReference Include="../B/B.csproj" /> -->
<ProjectReference Update="../B/B.csproj" />
<ProjectReference Remove="../B/B.csproj" />
</ItemGroup><Target><Exec Command="x"><![CDATA[<ProjectReference Include="../B/B.csproj" />]]></Exec></Target></Project>`);
    write("B/B.csproj", csproj());
    expect(readDotnetGraph(root).refs).toEqual([]);
  });

  it("reads Windows paths with backslashes and resolves them against the project folder", () => {
    write("src/A/A.csproj", csproj(String.raw`..\B\B.csproj`));
    write("src/B/B.csproj", csproj());
    expect(refsOf(readDotnetGraph(root))).toEqual(["src/A>src/B"]);
  });

  it("matches a reference whose case differs from the folder on disk", () => {
    write("a/A.csproj", csproj("../B/b.csproj"));
    write("b/B.csproj", csproj());
    expect(refsOf(readDotnetGraph(root))).toEqual(["a>b"]);
  });

  it("draws one edge for a reference written twice, and warns about a self reference", () => {
    write("A/A.csproj", csproj("../B/B.csproj", "../B/B.csproj", "A.csproj"));
    write("B/B.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(refsOf(graph)).toEqual(["A>B"]);
    expect(reasons(graph)).toEqual(["A/A.csproj: project references itself; the reference is ignored."]);
  });

  it("warns about a reference to a missing project and draws no edge", () => {
    write("A/A.csproj", csproj("../Gone/Gone.csproj"));
    const graph = readDotnetGraph(root);
    expect(graph.refs).toEqual([]);
    expect(reasons(graph)[0]).toMatch(/^A\/A\.csproj: referenced project \.\.\/Gone\/Gone\.csproj not found; no edge drawn\./);
  });

  it.each(["$(MSBuildThisFileDirectory)B/B.csproj", String.raw`..\*\B.csproj`, "../B/?.csproj", "@(Items)", "%(Item.Path)"])("refuses the unresolved property or wildcard %s", (include) => {
    write("A/A.csproj", csproj(include));
    write("B/B.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(graph.refs).toEqual([]);
    expect(reasons(graph)[0]).toContain("unresolved MSBuild property or wildcard");
  });

  it("caps the references read per project, with one warning", () => {
    write("A/A.csproj", csproj(...Array.from({ length: 1002 }, (_, index) => `../P${index}/P${index}.csproj`)));
    const graph = readDotnetGraph(root);
    expect(reasons(graph).filter((reason) => reason.includes("2 project references not read (limit 1000 per project, 20000 in all)"))).toHaveLength(1);
  });
});

describe("readDotnetGraph: CWE-22", () => {
  it.each([
    ["relative, leaving the root", "../../x/B.csproj"],
    ["absolute POSIX", "/x/B.csproj"],
    ["drive letter, backslash", String.raw`C:\x\B.csproj`],
    ["drive letter, slash", "C:/x/B.csproj"],
    ["UNC", String.raw`\\server\share\B.csproj`],
  ])("refuses a reference that leaves the workspace: %s", (_name, include) => {
    write("A/A.csproj", csproj(include));
    write("B/B.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(graph.refs).toEqual([]);
    expect(graph.projects.map((project) => project.file)).toEqual(["A/A.csproj", "B/B.csproj"]);
    expect(reasons(graph)).toHaveLength(1);
    expect(reasons(graph)[0]).toContain("leaves the workspace");
    expect(reasons(graph)[0]).toContain("refused");
    expect(reasons(graph)[0]).not.toContain(root);
  });

  posixOnly("does not follow a symbolic link to a directory, one warning for it", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-outside-")));
    try {
      fs.mkdirSync(path.join(outside, "Evil"));
      fs.writeFileSync(path.join(outside, "Evil", "Evil.csproj"), csproj());
      write("A/A.csproj", csproj());
      fs.symlinkSync(outside, path.join(root, "link"));
      const graph = readDotnetGraph(root);
      expect(graph.projects.map((project) => project.file)).toEqual(["A/A.csproj"]);
      expect(graph.warnings).toEqual([{ file: "link", reason: expect.stringContaining("symbolic link to a directory not followed") }]);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  posixOnly("does not read a symbolic link to a project file, and a reference to it draws no edge", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-outside-")));
    try {
      fs.writeFileSync(path.join(outside, "Evil.csproj"), csproj());
      write("A/A.csproj", csproj("../Evil/Evil.csproj", "../Inner/Inner.csproj"));
      fs.mkdirSync(path.join(root, "Evil"));
      fs.symlinkSync(path.join(outside, "Evil.csproj"), path.join(root, "Evil", "Evil.csproj"));
      write("real/Inner.csproj", csproj());
      fs.mkdirSync(path.join(root, "Inner"));
      fs.symlinkSync(path.join(root, "real", "Inner.csproj"), path.join(root, "Inner", "Inner.csproj"));
      const graph = readDotnetGraph(root);
      expect(graph.projects.map((project) => project.file)).toEqual(["A/A.csproj", "real/Inner.csproj"]);
      expect(graph.refs).toEqual([]);
      const text = reasons(graph).join("\n");
      expect(text).toContain("Evil/Evil.csproj: symbolic link not followed");
      expect(text).toContain("Inner/Inner.csproj: symbolic link not followed");
      expect(text).toContain("A/A.csproj: project reference leaves the workspace (../Evil/Evil.csproj)");
      expect(text).toContain("A/A.csproj: referenced project ../Inner/Inner.csproj is a symbolic link");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  posixOnly("refuses a reference that reaches a project through a link leaving the root", () => {
    const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-outside-")));
    try {
      fs.mkdirSync(path.join(outside, "Evil"));
      fs.writeFileSync(path.join(outside, "Evil", "Evil.csproj"), csproj());
      write("A/A.csproj", csproj("../link/Evil/Evil.csproj"));
      fs.symlinkSync(outside, path.join(root, "link"));
      const graph = readDotnetGraph(root);
      expect(graph.refs).toEqual([]);
      expect(reasons(graph).join("\n")).toContain("A/A.csproj: project reference leaves the workspace (../link/Evil/Evil.csproj); refused");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("readDotnetGraph: malformed and unreadable files", () => {
  it.each([
    ["unclosed tag", "<Project>\n<ItemGroup>\n<ProjectReference Include=\"../B/B.csproj\" />\n</Project>", "unclosed <ItemGroup> at line 2"],
    ["unclosed at end of file", "<Project>\n<ItemGroup>", "unclosed <ItemGroup> at line 2"],
    ["stray closing tag", "<Project></Project></Project>", "unexpected </Project> at line 1"],
    ["unterminated tag (truncated)", "<Project>\n<ItemGroup><ProjectReference Include=\"../B/B.cs", "unterminated tag at line 2"],
    ["unterminated comment (truncated)", "<Project>\n<!-- <ProjectReference Include=\"../B/B.csproj\" />", "unterminated comment or CDATA at line 2"],
    ["unterminated CDATA", "<Project><![CDATA[ x", "unterminated comment or CDATA at line 1"],
    ["unterminated declaration", "<?xml version=\"1.0\"", "unterminated declaration at line 1"],
    ["too deep", `${"<a>".repeat(250)}${"</a>".repeat(250)}`, "nesting too deep at line 1"],
    ["empty file (truncated to zero bytes)", "", "no XML element, the file is empty or plain text"],
    ["plain text", "not a project", "no XML element, the file is empty or plain text"],
    ["XML declaration only", "<?xml version=\"1.0\"?>", "no XML element, the file is empty or plain text"],
    ["foreign root element", "<Foo><ProjectReference Include=\"../B/B.csproj\" /></Foo>", "root element <Foo> instead of <Project>"],
  ])("skips a malformed .csproj (%s) with a warning naming the problem, the others are drawn", (_name, text, problem) => {
    write("A/A.csproj", text);
    write("B/B.csproj", csproj("../C/C.csproj"));
    write("C/C.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.file)).toEqual(["B/B.csproj", "C/C.csproj"]);
    expect(refsOf(graph)).toEqual(["B>C"]);
    expect(graph.warnings).toEqual([{ file: "A/A.csproj", reason: `malformed .csproj (${problem}); the project is skipped. Fix the XML or exclude the file.` }]);
  });

  it("warns once for a reference to a project that is malformed, not twice", () => {
    write("A/A.csproj", csproj("../B/B.csproj"));
    write("B/B.csproj", "<Project>");
    const graph = readDotnetGraph(root);
    expect(graph.warnings.map((warning) => warning.file)).toEqual(["B/B.csproj"]);
  });

  it("skips a binary file (NUL byte) and a file over 2 MiB, each with its warning", () => {
    write("A/A.csproj", "<Project>\0</Project>");
    write("B/B.csproj", csproj());
    fs.truncateSync(path.join(root, "B/B.csproj"), 2 * 1024 * 1024 + 1);
    const graph = readDotnetGraph(root);
    expect(graph.projects).toEqual([]);
    expect(reasons(graph)).toEqual([
      "A/A.csproj: binary file (NUL byte); the project is skipped.",
      "B/B.csproj: larger than 2 MiB; the project is skipped.",
    ]);
  });

  posixOnly("warns about an unreadable file with the error code", function () {
    if (process.getuid?.() === 0) return;
    write("A/A.csproj", csproj());
    fs.chmodSync(path.join(root, "A/A.csproj"), 0o000);
    try {
      const graph = readDotnetGraph(root);
      expect(graph.projects).toEqual([]);
      expect(reasons(graph)[0]).toMatch(/^A\/A\.csproj: cannot read file \(EACCES\); the project is skipped\./);
    } finally {
      fs.chmodSync(path.join(root, "A/A.csproj"), 0o600);
    }
  });

  posixOnly("warns about an unreadable directory", () => {
    if (process.getuid?.() === 0) return;
    write("A/A.csproj", csproj());
    write("Locked/L.csproj", csproj());
    fs.chmodSync(path.join(root, "Locked"), 0o000);
    try {
      const graph = readDotnetGraph(root);
      expect(graph.projects.map((project) => project.file)).toEqual(["A/A.csproj"]);
      expect(reasons(graph)[0]).toMatch(/^Locked: cannot read directory \(EACCES\)/);
    } finally {
      fs.chmodSync(path.join(root, "Locked"), 0o700);
    }
  });

  it("caps the project files read, with one warning", () => {
    for (let index = 0; index < 2002; index += 1) write(`p${index}/P.csproj`, "<Project></Project>");
    const graph = readDotnetGraph(root);
    expect(graph.projects).toHaveLength(2000);
    expect(reasons(graph)).toEqual([".: 2 project files not read (limit 2000)."]);
  }, 60_000);

  it("caps the directories walked, with one warning", () => {
    for (let index = 0; index < 20_002; index += 1) fs.mkdirSync(path.join(root, `d${index}`));
    write("A/A.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(graph.found).toBe(true);
    expect(reasons(graph).filter((reason) => /directories not read \(limit 20000\)/.test(reason))).toHaveLength(1);
  }, 120_000);
});

describe("readDotnetGraph: classic .sln", () => {
  it("orders the projects as the solution lists them, with its name and solution folders (nested = A / B)", () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj("../Core/Core.csproj"));
    write("src/Aaa/Aaa.csproj", csproj());
    write("tools/Tool/Tool.csproj", csproj());
    write("Other/Other.csproj", csproj());
    write("App.sln", sln(
      entry(FOLDER, "Libs", "Libs", "A1") + entry(FOLDER, "Inner", "Inner", "A2")
      + entry(CSHARP, "Web", String.raw`src\Web\Web.csproj`, "B1") + entry(CSHARP, "Core", String.raw`src\Core\Core.csproj`, "B2")
      + entry(CSHARP, "Tool", String.raw`tools\Tool\Tool.csproj`, "B3"),
      "\t\t{A2} = {A1}\n\t\t{B2} = {A2}\n\t\t{B3} = {A1}\n",
    ));
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => [project.name, project.solution, project.group])).toEqual([
      ["Web", "App.sln", undefined],
      ["Core", "App.sln", "Libs / Inner"],
      ["Tool", "App.sln", "Libs"],
      ["Other", undefined, undefined],
      ["Aaa", undefined, undefined],
    ]);
    expect(graph.warnings).toEqual([]);
  });

  it("warns about a listed project missing on disk and draws no unit for it", () => {
    write("A/A.csproj", csproj());
    write("App.sln", sln(entry(CSHARP, "A", String.raw`A\A.csproj`, "B1") + entry(CSHARP, "Gone", String.raw`Gone\Gone.csproj`, "B2")));
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.name)).toEqual(["A"]);
    expect(reasons(graph)).toEqual([String.raw`App.sln: project Gone\Gone.csproj not found; no unit is drawn for it. Fix the path or remove the entry.`]);
  });

  it("refuses a listed project path that leaves the workspace", () => {
    write("App.sln", sln(entry(CSHARP, "Evil", String.raw`..\Evil\Evil.csproj`, "B1") + entry(CSHARP, "Abs", String.raw`C:\x\Abs.csproj`, "B2")));
    const graph = readDotnetGraph(root);
    expect(reasons(graph).join("\n")).toContain(String.raw`App.sln: project leaves the workspace (..\Evil\Evil.csproj); refused`);
    expect(reasons(graph).join("\n")).toContain(String.raw`project leaves the workspace (C:\x\Abs.csproj); refused`);
  });

  it("ignores projects of other languages in the list", () => {
    write("A/A.csproj", csproj());
    write("App.sln", sln(entry("F184B08F-C81C-45F6-A57F-5ABD9991F28F", "V", String.raw`V\V.vbproj`, "B1") + entry(CSHARP, "A", String.raw`A\A.csproj`, "B2")));
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.name)).toEqual(["A"]);
    expect(graph.warnings).toEqual([]);
  });

  it("warns about a solution that lists no project, and one cut short, and still reads the projects from disk", () => {
    write("A/A.csproj", csproj());
    write("Empty.sln", sln(""));
    write("Cut.sln", `Microsoft Visual Studio Solution File\nProject("{${CSHARP}}") = "A", "A\\A.csproj", "{B1}"\n`);
    write("Half.sln", String.raw`Project("{${CSHARP}}") = "A", "A\A.cs`);
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.name)).toEqual(["A"]);
    expect(reasons(graph)).toEqual([
      expect.stringMatching(/^Cut\.sln: malformed \.sln \(a Project entry is cut or has no EndProject\)/),
      "Empty.sln: lists no project; the solution is ignored. Add a project or remove the file.",
      expect.stringMatching(/^Half\.sln: malformed \.sln/),
    ]);
  });

  it("warns about a binary solution", () => {
    write("A/A.csproj", csproj());
    write("Bin.sln", "Project(\0");
    expect(reasons(readDotnetGraph(root))).toEqual(["Bin.sln: binary file (NUL byte); the solution is ignored."]);
  });
});

describe("readDotnetGraph: .slnx", () => {
  it("lists projects in order, solution folders as A / B, comments ignored", () => {
    write("src/Core/Core.csproj", csproj());
    write("src/Web/Web.csproj", csproj());
    write("Old/Old.csproj", csproj());
    write("App.slnx", `<Solution>
  <!-- <Project Path="Old/Old.csproj" /> -->
  <Folder Name="/Libs/Inner/">
    <Project Path="src/Core/Core.csproj" />
  </Folder>
  <Project Path='src/Web/Web.csproj'/>
</Solution>`);
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => [project.name, project.solution, project.group])).toEqual([
      ["Core", "App.slnx", "Libs / Inner"],
      ["Web", "App.slnx", undefined],
      ["Old", undefined, undefined],
    ]);
  });

  it("warns about a malformed or empty .slnx", () => {
    write("A/A.csproj", csproj());
    write("Bad.slnx", "<Solution><Folder Name=\"/x/\"></Solution>");
    write("Empty.slnx", "<Solution />");
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.name)).toEqual(["A"]);
    expect(reasons(graph)).toEqual([
      "Bad.slnx: malformed .slnx (unclosed <Folder> at line 1); the solution is ignored, its projects are still read from disk. Fix the XML.",
      "Empty.slnx: lists no project; the solution is ignored. Add a project or remove the file.",
    ]);
  });

  it("merges a .sln and a .slnx by project path: the first solution (by name) lists a project", () => {
    write("A/A.csproj", csproj());
    write("B/B.csproj", csproj());
    write("App.sln", sln(entry(CSHARP, "A", String.raw`A\A.csproj`, "B1")));
    write("App.slnx", "<Solution><Project Path=\"A/A.csproj\" /><Project Path=\"B/B.csproj\" /></Solution>");
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => [project.name, project.solution])).toEqual([["A", "App.sln"], ["B", "App.slnx"]]);
  });
});

describe("readDotnetGraph: shared folder", () => {
  it("lists both projects of a folder and warns on the second", () => {
    write("src/X/A.csproj", csproj());
    write("src/X/B.csproj", csproj());
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.file)).toEqual(["src/X/A.csproj", "src/X/B.csproj"]);
    expect(graph.warnings).toEqual([{ file: "src/X/B.csproj", reason: "shares its folder with src/X/A.csproj; one unit is drawn for both." }]);
  });
});

const MB2 = 2 * 1024 * 1024 - 1024;
const repeated = (unit: string, size = MB2) => unit.repeat(Math.floor(size / unit.length));
const timed = <T,>(work: () => T): { result: T; ms: number } => {
  const start = performance.now();
  const result = work();
  return { result, ms: performance.now() - start };
};
// Quadratic time at this size takes minutes; a generous bound keeps a slow runner green.
const BOUND_MS = 5000;

describe("readDotnetGraph: linear scanners", () => {
  it.each([
    ["comment openers", "<!--"],
    ["CDATA openers", "<![CDATA["],
  ])("masks 2 MiB of repeated %s in bounded time and reports the file as malformed", (_name, opener) => {
    const text = repeated(opener);
    expect(timed(() => maskXml(text)).ms).toBeLessThan(BOUND_MS);
    expect(maskXml(text)).toHaveLength(text.length);
    write("A/A.csproj", text);
    const { result, ms } = timed(() => readDotnetGraph(root));
    expect(ms).toBeLessThan(BOUND_MS);
    expect(result.warnings[0].reason).toContain("unterminated comment or CDATA at line 1");
  }, 30_000);

  it("masks every terminated block and stops at the first unterminated opener", () => {
    const text = "<a><!-- x --><![CDATA[ y ]]><!-- z <![CDATA[ w";
    const masked = maskXml(text);
    expect(masked.startsWith("<a>")).toBe(true);
    expect(masked).not.toContain(" x ");
    expect(masked).not.toContain(" y ");
    expect(masked.endsWith("<!-- z <![CDATA[ w")).toBe(true);
    expect(maskXml(repeated("<!-- a -->"))).not.toContain("a");
    expect(maskXml(repeated("<![CDATA[a]]>"))).not.toContain("a");
  });

  it("reads a NestedProjects opener repeated without EndGlobalSection in bounded time", () => {
    write("a/a.csproj", csproj());
    write("x.sln", sln(entry(CSHARP, "A", "a/a.csproj", "B1")).replace("Global\n", `Global\n${repeated("GlobalSection(NestedProjects)\n", MB2 - 400)}`));
    const { result, ms } = timed(() => readDotnetGraph(root));
    expect(ms).toBeLessThan(BOUND_MS);
    expect(result.projects.map((project) => project.name)).toEqual(["a"]);
  }, 30_000);

  it("parses a NestedProjects section with no end line up to the end of the text, and none without a body", () => {
    write("a/a.csproj", csproj());
    write("x.sln", `${entry(FOLDER, "F", "F", "A1")}${entry(CSHARP, "A", "a/a.csproj", "B1")}GlobalSection(NestedProjects) = preSolution\n\t\t{B1} = {A1}\n`);
    expect(readDotnetGraph(root).projects[0].group).toBe("F");
    write("x.sln", `${entry(CSHARP, "A", "a/a.csproj", "B1")}GlobalSection(NestedProjects)`);
    expect(readDotnetGraph(root).projects[0].group).toBeUndefined();
  });
});

describe("readDotnetGraph: caps", () => {
  it("warns when more solution files than the cap exist", () => {
    write("a/a.csproj", csproj());
    for (let index = 0; index < 502; index += 1) write(`s/s${String(index).padStart(3, "0")}.slnx`, '<Solution><Project Path="../a/a.csproj" /></Solution>');
    const graph = readDotnetGraph(root);
    expect(graph.warnings.map((warning) => warning.reason)).toContain("2 solution files not read (limit 500).");
  }, 30_000);

  it("keeps 500 warnings and counts the rest in one last warning", () => {
    write("a/a.csproj", csproj(...Array.from({ length: 600 }, (_, index) => `../m${index}/m${index}.csproj`)));
    const graph = readDotnetGraph(root);
    expect(graph.warnings).toHaveLength(501);
    expect(graph.warnings.at(-1)).toEqual({ file: ".", reason: "100 more project file warnings not shown (limit 500)." });
  });

  it("keeps every warning at the limit, with no count line", () => {
    write("a/a.csproj", csproj(...Array.from({ length: 500 }, (_, index) => `../m${index}/m${index}.csproj`)));
    const graph = readDotnetGraph(root);
    expect(graph.warnings).toHaveLength(500);
    expect(graph.warnings.some((warning) => warning.reason.includes("not shown"))).toBe(false);
  });

  it("warns, per file, once the read budget of 64 MiB is spent, and keeps what was read", () => {
    const filler = `<Project>${repeated(" ", MB2 - 50)}</Project>`;
    for (let index = 0; index < 33; index += 1) write(`p${String(index).padStart(2, "0")}/p${String(index).padStart(2, "0")}.csproj`, filler);
    const graph = readDotnetGraph(root);
    expect(graph.projects).toHaveLength(32);
    expect(graph.warnings).toEqual([{ file: "p32/p32.csproj", reason: "read limit of 64 MiB for all project files reached; the project is skipped." }]);
  }, 60_000);
});

describe("readDotnetGraph: strings from files", () => {
  const ESC = "\u001B]0;x\u0007";

  it("writes control characters visibly and caps names, groups, solutions, tag names and warning files", () => {
    // A file name can hold a bidi override on every OS (Windows refuses control characters in names); ESC is tested in content.
    write("A\u202E/A\u202E.csproj", "<Project><a></Project>");
    write("Long/Long.csproj", csproj());
    write(`B/${"N".repeat(240)}.csproj`, `<${"T".repeat(500)}>`);
    write("S.slnx", `<Solution><Folder Name="/${ESC}${"G".repeat(500)}/"><Project Path="Long/Long.csproj" /></Folder></Solution>`);
    const graph = readDotnetGraph(root);
    const everything = JSON.stringify(graph);
    // eslint-disable-next-line no-control-regex
    expect(everything).not.toMatch(/[\u0000-\u001F]/);
    expect(graph.projects[0].group).toHaveLength(201);
    expect(graph.projects[0].group!.endsWith("…")).toBe(true);
    expect(graph.projects[0].group!.startsWith(String.raw`/\u{1B}`.slice(1))).toBe(true);
    for (const warning of graph.warnings) {
      expect(warning.file.length).toBeLessThanOrEqual(201);
      expect(warning.reason.length).toBeLessThan(500);
    }
    expect(graph.warnings.map((warning) => warning.file).join()).toContain(String.raw`\u{202E}`);
    expect(everything).not.toContain("\u202E");
    expect(graph.warnings.some((warning) => warning.reason.includes(`unclosed <${"T".repeat(40)}…>`))).toBe(true);
  });

  it("caps the project name and the solution name", () => {
    write(`P/${"N".repeat(240)}.csproj`, csproj());
    write(`${"S".repeat(240)}.slnx`, `<Solution><Project Path="P/${"N".repeat(240)}.csproj" /></Solution>`);
    const [project] = readDotnetGraph(root).projects;
    expect(project.name).toHaveLength(201);
    expect(project.solution).toHaveLength(201);
  });

  it("never lets a lone or cut surrogate through (encodeURI of the file would throw)", () => {
    expect(() => encodeURI(shown("a\uD800b"))).not.toThrow();
    expect(() => encodeURI(shown("😀".repeat(150), 101))).not.toThrow();
    expect(shown("\u202Eabc")).toBe(String.raw`\u{202E}abc`);
  });
});

describe("readDotnetGraph: solution parsing", () => {
  it("gives a nested or self-closing .slnx folder its own group", () => {
    write("a/a.csproj", csproj());
    write("b/b.csproj", csproj());
    write("c/c.csproj", csproj());
    write("d/d.csproj", csproj());
    write("S.slnx", `<Solution>
  <Folder Name="/Empty/" />
  <Folder Name="/Outer/">
    <Project Path="a/a.csproj" />
    <Folder Name="/Outer/Inner/">
      <Project Path="b/b.csproj" />
    </Folder>
    <Project Path="c/c.csproj" />
  </Folder>
  <Project Path="d/d.csproj" />
</Solution>`);
    expect(readDotnetGraph(root).projects.map((project) => [project.name, project.group])).toEqual([
      ["a", "Outer"], ["b", "Outer / Inner"], ["c", "Outer"], ["d", undefined],
    ]);
  });

  it("stops a NestedProjects cycle: each folder name once", () => {
    write("a/a.csproj", csproj());
    write("x.sln", sln(entry(FOLDER, "F1", "F1", "A1") + entry(FOLDER, "F2", "F2", "A2") + entry(CSHARP, "A", "a/a.csproj", "B1"), "\t\t{A1} = {A2}\n\t\t{A2} = {A1}\n\t\t{B1} = {A1}\n"));
    expect(readDotnetGraph(root).projects[0].group).toBe("F2 / F1");
  });

  it("warns once about a reference, case-mismatched, to a malformed project", () => {
    write("A/A.csproj", csproj("../b/B.csproj"));
    write("B/B.csproj", "<Project><a></Project>");
    const graph = readDotnetGraph(root);
    expect(graph.warnings.map((warning) => warning.file)).toEqual(["B/B.csproj"]);
  });
});
