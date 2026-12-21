import { countBigWalks } from "../callgraph/bigWalkCounter";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFileOwners } from "@/analyzer/architecture/dotnetFileOwners";
import { closureOf, dotnetReferenceFindings, type FileEdge } from "@/analyzer/architecture/dotnetReferences";
import { readDotnetGraph } from "@/analyzer/architecture/dotnetProjects";

let root: string;

function write(relative: string, content = ""): void {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const project = (...refs: string[]) =>
  `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>${refs.map((ref) => `<ProjectReference Include="${ref}" />`).join("")}</ItemGroup></Project>`;

/** Findings of the workspace written so far, for the edges (source -> target, optional line). */
function findings(files: string[], edges: [string, string, number?][]) {
  const graph = readDotnetGraph(root);
  const owners = createFileOwners(graph, files);
  const fileEdges: FileEdge[] = edges.map(([source, target, line]) => ({ source, target, ...(line === undefined ? {} : { line }) }));
  return dotnetReferenceFindings(fileEdges, owners, graph);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-refs-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("closureOf", () => {
  it("holds the folder and everything reachable through references", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project("../C/C.csproj"));
    write("C/C.csproj", project());
    const graph = readDotnetGraph(root);
    expect([...closureOf(graph, "A")].sort((a, b) => (a < b ? -1 : 1))).toEqual(["A", "B", "C"]);
    expect([...closureOf(graph, "C")]).toEqual(["C"]);
  });

  it("ends on a textual ProjectReference cycle", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project("../A/A.csproj"));
    const graph = readDotnetGraph(root);
    expect(closureOf(graph, "A").size).toBe(2);
    expect(closureOf(graph, "B").size).toBe(2);
  });

  it("answers an unknown folder with itself", () => {
    write("A/A.csproj", project());
    expect([...closureOf(readDotnetGraph(root), "Z")]).toEqual(["Z"]);
  });
});

describe("undeclared references", () => {
  it("flags a file of A using a file of B when A reaches no B", () => {
    write("A/A.csproj", project());
    write("B/B.csproj", project());
    const result = findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs", 7]]);
    expect(result.undeclared).toEqual([{
      sourceProject: "A",
      targetProject: "B",
      declaredIn: "A/A.csproj",
      fileEdgeCount: 1,
      example: { source: "A/a.cs", target: "B/b.cs", line: 7 },
      confidence: "high",
    }]);
  });

  it("leaves the example line out when the edge has none", () => {
    write("A/A.csproj", project());
    write("B/B.csproj", project());
    const [found] = findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]).undeclared;
    expect(found.example).toEqual({ source: "A/a.cs", target: "B/b.cs" });
    expect("line" in found.example).toBe(false);
  });

  it("does not flag a direct or a transitive reference", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project("../C/C.csproj"));
    write("C/C.csproj", project());
    const result = findings(["A/a.cs", "B/b.cs", "C/c.cs"], [["A/a.cs", "B/b.cs"], ["A/a.cs", "C/c.cs"]]);
    expect(result.undeclared).toEqual([]);
  });

  it("does not flag an edge inside one project", () => {
    write("A/A.csproj", project());
    expect(findings(["A/a.cs", "A/b.cs"], [["A/a.cs", "A/b.cs"]]).undeclared).toEqual([]);
  });

  it("counts distinct file pairs and keeps the first example by path order", () => {
    write("A/A.csproj", project());
    write("B/B.csproj", project());
    const result = findings(["A/a.cs", "A/z.cs", "B/b.cs"], [["A/z.cs", "B/b.cs", 1], ["A/a.cs", "B/b.cs", 9], ["A/a.cs", "B/b.cs", 9]]);
    expect(result.undeclared[0].fileEdgeCount).toBe(2);
    expect(result.undeclared[0].example).toEqual({ source: "A/a.cs", target: "B/b.cs", line: 9 });
  });

  it("ignores an edge from or to a file no project owns", () => {
    write("A/A.csproj", project());
    write("B/B.csproj", project());
    const result = findings(["A/a.cs", "B/b.cs", "Loose/x.cs"], [["A/a.cs", "Loose/x.cs"], ["Loose/x.cs", "B/b.cs"]]);
    expect(result).toEqual({ undeclared: [], unused: [] });
  });

  it("does not flag a linked file the source project also compiles", () => {
    write("A/A.csproj", `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="..\\S\\s.cs" /></ItemGroup></Project>`);
    write("S/S.csproj", project());
    expect(findings(["A/a.cs", "S/s.cs"], [["A/a.cs", "S/s.cs"]]).undeclared).toEqual([]);
  });

  it("names the root project like its unit, (root)", () => {
    write("R.csproj", project());
    write("B/B.csproj", project());
    const [found] = findings(["r.cs", "B/b.cs"], [["r.cs", "B/b.cs"]]).undeclared;
    expect(found.sourceProject).toBe("(root)");
    expect(found.declaredIn).toBe("R.csproj");
  });

  it.each([
    ["Directory.Build.props above", () => write("Directory.Build.props", "<Project/>")],
    ["Directory.Build.targets in the folder", () => write("A/Directory.Build.targets", "<Project/>")],
  ])("is medium with %s", (_name, setup) => {
    write("A/A.csproj", project());
    write("B/B.csproj", project());
    setup();
    expect(findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]).undeclared[0].confidence).toBe("medium");
  });

  it("is medium when the project has an <Import> (not an SDK import)", () => {
    write("A/A.csproj", `<Project Sdk="Microsoft.NET.Sdk"><Import Project="common.props" /></Project>`);
    write("B/B.csproj", project());
    expect(findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]).undeclared[0].confidence).toBe("medium");
  });

  it("is medium when one of its references is refused or unresolved", () => {
    write("A/A.csproj", project("../../outside/X.csproj", "$(Dir)/Y.csproj"));
    write("B/B.csproj", project());
    expect(findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]).undeclared[0].confidence).toBe("medium");
  });

  it("stays high when a sibling project has the props-free folder", () => {
    write("A/A.csproj", project());
    write("B/B.csproj", project());
    write("B/Directory.Build.props", "<Project/>");
    expect(findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]).undeclared[0].confidence).toBe("high");
  });

  it("reports the pair from each owner of a linked source file", () => {
    write("A/A.csproj", project());
    write("C/C.csproj", `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Include="..\\A\\a.cs" /></ItemGroup></Project>`);
    write("B/B.csproj", project());
    const result = findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]);
    expect(result.undeclared.map((item) => `${item.sourceProject}>${item.targetProject}`)).toEqual(["A>B", "C>B"]);
  });
});

describe("unused references", () => {
  it("flags A -> B when A uses only C (A -> B and A -> C)", () => {
    write("A/A.csproj", project("../B/B.csproj", "../C/C.csproj"));
    write("B/B.csproj", project());
    write("C/C.csproj", project());
    const result = findings(["A/a.cs", "B/b.cs", "C/c.cs"], [["A/a.cs", "C/c.cs"]]);
    expect(result.unused).toEqual([{ sourceProject: "A", targetProject: "B", declaredIn: "A/A.csproj", confidence: "low" }]);
    expect(result.undeclared).toEqual([]);
  });

  it("keeps A -> B when A -> B -> C and A uses only C (its only path to C)", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project("../C/C.csproj"));
    write("C/C.csproj", project());
    expect(findings(["A/a.cs", "B/b.cs", "C/c.cs"], [["A/a.cs", "C/c.cs"]]).unused).toEqual([]);
  });

  it("keeps a used reference and does not judge a project that owns no analysed edge source", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project());
    expect(findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]).unused).toEqual([]);
    expect(findings(["A/a.cs", "B/b.cs"], []).unused).toEqual([]);
  });

  it("flags a reference when the project only uses itself", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project());
    expect(findings(["A/a.cs", "A/b.cs", "B/b.cs"], [["A/a.cs", "A/b.cs"]]).unused).toHaveLength(1);
  });

  it("terminates on a textual cycle", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project("../A/A.csproj"));
    const result = findings(["A/a.cs", "B/b.cs"], [["A/a.cs", "B/b.cs"]]);
    expect(result.undeclared).toEqual([]);
    expect(result.unused.map((item) => `${item.sourceProject}>${item.targetProject}`)).toEqual([]);
  });

  it("returns empty findings for a workspace with no edge", () => {
    write("A/A.csproj", project());
    expect(findings([], [])).toEqual({ undeclared: [], unused: [] });
  });
});

describe("unused references of a project with no outgoing edge (#898)", () => {
  it("is judged when it owns files (ownedFiles), not when it owns none, and not at all with unused: false", () => {
    write("A/A.csproj", project("../B/B.csproj"));
    write("B/B.csproj", project());
    write("C/C.csproj", project("../B/B.csproj"));
    const graph = readDotnetGraph(root);
    const owners = createFileOwners(graph, ["A/A.cs", "B/B.cs"]);
    expect(dotnetReferenceFindings([], owners, graph).unused).toEqual([]);
    expect(dotnetReferenceFindings([], owners, graph, { ownedFiles: ["A/A.cs", "B/B.cs"] }).unused.map((item) => item.sourceProject)).toEqual(["A"]);
    expect(dotnetReferenceFindings([], owners, graph, { ownedFiles: ["A/A.cs"], unused: false }).unused).toEqual([]);
  });
});

describe("hostile reference graphs (CWE-400, #898)", () => {
  it("400 projects each referencing all the others: 20 000 references are read, the rest is warned about, the unused pass is skipped", () => {
    for (let i = 0; i < 400; i += 1) {
      const refs = Array.from({ length: 400 }, (_, j) => (j === i ? "" : `<ProjectReference Include="../p${j}/p${j}.csproj"/>`)).join("");
      write(`p${i}/p${i}.csproj`, `<Project Sdk="Microsoft.NET.Sdk">${refs}</Project>`);
    }
    const graph = readDotnetGraph(root);
    const files = Array.from({ length: 400 }, (_, i) => `p${i}/c${i}.cs`);
    // Work counter, not time: a pass over the 20,000 references per project (or per reference) would walk a big array hundreds of times.
    const { result: found, walks } = countBigWalks(1000, () => dotnetReferenceFindings([], createFileOwners(graph, files), graph, { ownedFiles: files }));
    expect(walks).toBeLessThan(10);
    expect(graph.refs).toHaveLength(20_000);
    expect(graph.warnings.some((warning) => warning.reason.includes("project references not read (limit 1000 per project, 20000 in all)"))).toBe(true);
    expect(found.unused).toEqual([]);
  });

  it("an unused reference is still found next to a needed one (grouped by source)", () => {
    write("A/A.csproj", project("../B/B.csproj", "../C/C.csproj"));
    write("B/B.csproj", project("../C/C.csproj"));
    write("C/C.csproj", project());
    // A uses C only: A -> B is unused (B's closure holds C, reached through A -> C too).
    const result = findings(["A/a.cs", "C/c.cs", "B/b.cs"], [["A/a.cs", "C/c.cs"]]);
    expect(result.unused.map((item) => `${item.sourceProject}->${item.targetProject}`)).toEqual(["A->B"]);
  });
});

describe("undeclaredOf on many projects", () => {
  it("2000 projects with cross-project pairs: no scan of every project per pair", () => {
    const count = 2000;
    for (let at = 0; at < count; at += 1) {
      write(`P${at}/P${at}.csproj`, project());
      write(`P${at}/A.cs`);
    }
    const files = Array.from({ length: count }, (_, at) => `P${at}/A.cs`);
    const edges: [string, string][] = Array.from({ length: count }, (_, at) => [`P${at}/A.cs`, `P${(at + 1) % count}/A.cs`]);
    // Work counter, not time: a scan of every project per pair would walk a 2000-entry collection 2000 times.
    const { result, walks } = countBigWalks(1000, () => findings(files, edges));
    expect(result.undeclared).toHaveLength(count);
    expect(walks).toBeLessThan(100);
  }, 60_000);
});
