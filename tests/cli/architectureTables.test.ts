import { describe, expect, it } from "vitest";
import { evidenceView, folderView, matrixView, renderArchitectureView, toonDotnet, unitsView } from "@/cli/commands/architectureTables";
import { EVIDENCE_CELLS, evidenceCell } from "@/mcp/markdownViews";
import type { ArchitectureUnit, DotnetPackage, DotnetProjectInfo, UnitRuleCheck } from "@/shared/architecture-model";
import { buildMatrix } from "@/analyzer/architecture/architectureMatrix";

const unit = (key: string, layer: number, role: ArchitectureUnit["role"], fileCount: number, detail: string): ArchitectureUnit => ({
  key, name: key, folder: key, layer, role, fileCount, internalEdgeCount: 0, confidence: "inferred", evidence: [{ role, detail }],
});

const units = {
  units: [unit("app", 1, "unknown", 2, "no evidence"), unit("core|x", 0, "library", 1, "imported by `app`")],
  unitEdges: [{ from: "app", to: "core|x", fileEdgeCount: 3, kind: "down" as const }],
  layerCount: 2,
  cycles: 0,
  upwardEdges: 0,
  unitsFrom: "manifests" as const,
};

describe("architecture table views (#767)", () => {
  it("renders the units as aligned text tables with counts, the evidence and the next command", () => {
    const text = renderArchitectureView(unitsView(units), "text");
    expect(text).toContain("Units: detected projects\n  2 unit(s) in 2 layer(s), 0 = depends on no other unit; 0 cycle(s), 0 upward edge(s).");
    expect(text).toContain("graph-it architecture --level units --from <unit> --to <unit>");
    expect(text).toContain("Units:\n  Unit    Layer  Role     Evidence           Files\n  app     1      unknown  no evidence        2\n  core|x  0      library  imported by `app`  1");
    expect(text).toContain("Unit edges:\n  From  To      File pairs  Kind\n  app   core|x  3           down");
    expect(text).toContain("Cycles between detected projects: none");
    // No config read: no warnings section, no Rules column.
    expect(text).not.toContain("Config warnings");
    expect(text).not.toContain("Rules");
  });

  it("adds a Name column only when a unit's name differs from its folder (#774)", () => {
    const named = { ...units, units: [{ ...units.units[0], name: "app" }, { ...units.units[1], name: "@acme/core" }] };
    expect(renderArchitectureView(unitsView(named), "text")).toContain("Units:\n  Unit    Name        Layer  Role     Evidence           Files\n  app     app         1      unknown  no evidence        2");
    expect(renderArchitectureView(unitsView(named), "markdown")).toContain("| Unit | Name | Layer | Role | Evidence | Files |");
    expect(renderArchitectureView(unitsView(units), "text")).toContain("Units:\n  Unit    Layer  Role     Evidence");
  });

  it("renders markdown tables with escaped pipes, and says none for an empty table", () => {
    const markdown = renderArchitectureView(unitsView({ ...units, unitEdges: [] }), "markdown");
    expect(markdown).toMatch(/^## Units: detected projects\n/);
    expect(markdown).toContain("| Unit | Layer | Role | Evidence | Files |\n| --- | --- | --- | --- | --- |\n| app | 1 | unknown | no evidence | 2 |\n| core\\|x | 0 | library | imported by `app` | 1 |");
    expect(markdown).toContain("### Unit edges\n\n_None._");
    expect(renderArchitectureView(unitsView({ ...units, unitEdges: [] }), "text")).toContain("Unit edges: none");
  });

  it("says declared for a declared role, else the first evidence of the role cut at 60 cells, never a ?", () => {
    expect(evidenceCell({ role: "library", confidence: "declared", evidence: [{ role: "library", detail: 'roles["core"]' }] })).toBe("declared");
    const long = "x".repeat(80);
    const cell = evidenceCell({ role: "test", confidence: "inferred", evidence: [{ role: "library", detail: "pom.xml jar" }, { role: "test", detail: long }] });
    expect(cell).toBe(`${"x".repeat(EVIDENCE_CELLS - 1)}…`);
    expect(Array.from(cell)).toHaveLength(EVIDENCE_CELLS);
    expect(evidenceCell({ role: "test", confidence: "inferred", evidence: [{ role: "test", detail: "x".repeat(EVIDENCE_CELLS) }] })).toBe("x".repeat(EVIDENCE_CELLS));
    // No entry of the chosen role: the first one; none at all: empty.
    expect(evidenceCell({ role: "test", confidence: "inferred", evidence: [{ role: "library", detail: "pom.xml jar" }] })).toBe("pom.xml jar");
    expect(evidenceCell({ role: "unknown", confidence: "inferred", evidence: [] })).toBe("");
  });

  it("names the declared elements, lists the config warnings, the rules of units and edges and the element cycles", () => {
    const check = (name: string, verdict: UnitRuleCheck["verdict"]): UnitRuleCheck => ({ name, kind: "forbid", severity: "error", checkedPairs: 1, violations: verdict === "pass" ? 0 : 1, newViolations: verdict === "violated" ? 1 : 0, verdict });
    const elements = {
      ...units,
      unitsFrom: "elements" as const,
      configFile: "graphit.architecture.json",
      configWarnings: ['$.roles["(root)"]: "(root)" matches no unit'],
      units: [{ ...units.units[0], rules: [check("leaf", "pass")] }, { ...units.units[1], confidence: "declared" as const }],
      unitEdges: [
        { from: "app", to: "core|x", fileEdgeCount: 3, kind: "cycle" as const, rules: [check("a", "pass"), check("b", "violated")], ruleVerdict: "violated" as const },
        { from: "core|x", to: "app", fileEdgeCount: 1, kind: "cycle" as const },
      ],
      cycles: 1,
      rules: [{ name: "b", kind: "forbid" as const, severity: "error" as const, violations: 1, newViolations: 1, elementPairs: [] }],
    };
    const text = renderArchitectureView(unitsView(elements), "text");
    expect(text).toMatch(/^Units: declared elements of graphit.architecture.json\n/);
    expect(text).toContain('Config warnings:\n  Warning\n  $.roles["(root)"]: "(root)" matches no unit');
    expect(text).toContain("app     1      unknown  no evidence  2      leaf pass");
    expect(text).toContain("core|x  0      library  declared     1");
    expect(text).toContain("app     core|x  3           cycle  a pass, b violated");
    expect(text).toContain("Cycles between declared elements:\n  Units\n  app, core|x");
    expect(text).toContain("Rules:\n  Rule  Kind    Severity  Violations  New\n  b     forbid  error     1           1");
  });

  it("names a folder's groups and edges by key, unassigned and nested groups included", () => {
    const view = folderView("src", [1], {
      groups: [{ id: 1, key: "src/a", label: "a", fileCount: 2, internalEdgeCount: 1 }, { id: 2, key: "src/b", label: "b", fileCount: 1, internalEdgeCount: 0 }],
      unassigned: { fileCount: 1, internalEdgeCount: 0 },
      groupEdges: [{ from: 1, to: 2, fileEdgeCount: 2 }, { from: 0, to: 1, fileEdgeCount: 1 }],
      totals: { files: 4, fileEdges: 4, intraGroupEdges: 1, interGroupEdges: 3 },
    });
    const text = renderArchitectureView(view, "text");
    expect(text).toContain("Folder src\n  2 group(s), 4 file(s), 3 file pair(s) between groups.");
    expect(text).toContain("Groups with sub-folders: src/a (graph-it architecture --folder <key> opens one).");
    expect(text).toContain("src/a         src/b  2");
    expect(text).toContain("(unassigned)  src/a  1");
  });

  it("lists a unit edge's file pairs, or says there is no edge", () => {
    const pairs = { from: { key: "app" }, to: { key: "core" }, kind: "down", pairs: [{ source: "app/a.ts", target: "core/c.ts" }] };
    expect(renderArchitectureView(evidenceView(pairs), "text")).toContain("Unit edge app → core\n  1 file pair(s), kind down.\n\nFile pairs:\n  Source    Target\n  app/a.ts  core/c.ts");
    expect(renderArchitectureView(evidenceView({ ...pairs, kind: undefined, pairs: [] }), "text")).toContain("No file of the first unit imports the second.");
  });

  it("explains a declared-only unit edge instead of an empty pair list", () => {
    const declared = { from: { key: "app" }, to: { key: "core" }, kind: "down", origin: "declared", declaredIn: "app/App.csproj", note: "Declared ProjectReference only: no file import crosses this edge, so there are no file pairs.", pairs: [] };
    const text = renderArchitectureView(evidenceView(declared), "text");
    expect(text).toContain("0 file pair(s), kind down.");
    expect(text).toContain("Origin: declared, declared in app/App.csproj.");
    expect(text).toContain("no file import crosses this edge");
    expect(renderArchitectureView(evidenceView({ ...declared, origin: "both", note: undefined, declaredIn: undefined, pairs: [{ source: "app/a.cs", target: "core/c.cs" }] }), "text")).toContain("Origin: both, declared in an unknown project.");
  });

  it("lists the matrix rows (Ce, Ca, I), the non-zero cells off the diagonal and the cycles", () => {
    const matrix = buildMatrix(
      [{ id: "a", key: "a", label: "a", internalEdgeCount: 2 }, { id: "b", key: "b", label: "b", internalEdgeCount: 0 }, { id: "c", key: "c", label: "c", internalEdgeCount: 0 }],
      [{ from: "a", to: "b", fileEdgeCount: 2 }, { from: "b", to: "a", fileEdgeCount: 1 }, { from: "c", to: "a", fileEdgeCount: 1 }],
    );
    const markdown = renderArchitectureView(matrixView("units", matrix), "markdown");
    expect(markdown).toMatch(/^## Dependency matrix \(units\)/);
    expect(markdown).toContain("3 row(s), 3 non-zero cell(s).");
    expect(markdown).toContain("Cycle 1: a, b.");
    expect(markdown).toContain("| Row | Ce | Ca | I |");
    expect(markdown).toContain("| c | a | 1 |  |");
    expect(markdown).toMatch(/\| [ab] \| [ab] \| [12] \| yes \|/);
    expect(markdown).not.toMatch(/\| a \| a \|/);
  });

  describe(".NET project graph (#894)", () => {
    const dotnet = {
      ...units,
      units: [{ ...units.units[0], group: "Apps / Web" }, units.units[1]],
      unitEdges: [
        { from: "app", to: "core|x", fileEdgeCount: 3, kind: "down" as const, origin: "both" as const },
        { from: "core|x", to: "app", fileEdgeCount: 0, kind: "down" as const, origin: "declared" as const, declaredIn: "core/core.csproj" },
      ],
      projectWarnings: [{ file: "src/Bad/Bad.csproj", reason: "malformed .csproj (unclosed <ItemGroup> at line 12); the project is skipped. Fix the XML or exclude the file." }],
    };

    it("adds Group and Origin columns and the project file warnings, observed when origin is omitted", () => {
      const text = renderArchitectureView(unitsView({ ...dotnet, unitEdges: [...dotnet.unitEdges, { from: "a", to: "b", fileEdgeCount: 1, kind: "down" as const }] }), "text");
      expect(text).toContain("Unit    Group       Layer");
      expect(text).toContain("app     Apps / Web  1");
      expect(text).toContain("core|x  -           0");
      expect(text).toContain("From    To      File pairs  Kind  Origin");
      expect(text).toContain("app     core|x  3           down  both");
      expect(text).toContain("core|x  app     0           down  declared");
      expect(text).toContain("a       b       1           down  observed");
      expect(text).toContain("Project file warnings:\n  File                Problem\n  src/Bad/Bad.csproj");
      expect(text).toContain("unclosed <ItemGroup> at line 12");
    });

    it("renders the same tables as markdown with escaped pipes", () => {
      const markdown = renderArchitectureView(unitsView(dotnet), "markdown");
      expect(markdown).toContain("| Unit | Group | Layer | Role | Evidence | Files |");
      expect(markdown).toContain("| From | To | File pairs | Kind | Origin |");
      expect(markdown).toContain("### Project file warnings");
    });

    it("leaves a workspace with no project file as it was: no Group, Origin or warnings", () => {
      const text = renderArchitectureView(unitsView({ ...units, projectWarnings: undefined }), "text");
      expect(text).not.toMatch(/Group|Origin|Project file warnings/);
    });

    it("adds an Origin column to the matrix cells only when a cell carries one", () => {
      const rows = [{ id: "a", key: "a", label: "a", internalEdgeCount: 0 }, { id: "b", key: "b", label: "b", internalEdgeCount: 0 }];
      const matrix = buildMatrix(rows, [{ from: "a", to: "b", fileEdgeCount: 0, origin: "declared" }, { from: "b", to: "a", fileEdgeCount: 2 }]);
      const withOrigin = renderArchitectureView(matrixView("units", { ...matrix, cells: matrix.cells.map((cell) => ({ ...cell, origin: cell.origin ?? "observed" })) }), "markdown");
      expect(withOrigin).toContain("| Row | Column | File pairs | Upward | Origin |");
      expect(renderArchitectureView(matrixView("units", { ...matrix, cells: matrix.cells.map(({ origin: _origin, ...cell }) => cell) }), "markdown")).toContain("| Row | Column | File pairs | Upward |\n");
    });
  });
});

describe("architecture table views: text from files (#894)", () => {
  const view = { title: "T", notes: [], tables: [{ title: "Project file warnings", headers: ["File", "Problem"], rows: [["::warning::x.csproj", "[a](https://evil.example) ![i](y) @bob <b> |"]] }] };

  it("escapes markdown cells as the MCP tables do", () => {
    const markdown = renderArchitectureView(view, "markdown");
    expect(markdown).toContain(String.raw`| ::warning::x.csproj | \[a\]\(https://evil.example\) \!\[i\]\(y\) @`);
    expect(markdown).toContain("@\u200Bbob \\<b\\> \\| |");
  });

  it("never starts a text line with ::", () => {
    for (const line of renderArchitectureView(view, "text").split("\n")) expect(line.trimStart().startsWith("::")).toBe(false);
  });
});

describe("architecture units .NET findings (#898)", () => {
  const withFindings = {
    ...units,
    unitEdges: [{ from: "app", to: "core|x", fileEdgeCount: 3, kind: "down" as const, undeclaredFileEdgeCount: 2 }, { from: "core|x", to: "app", fileEdgeCount: 1, kind: "down" as const }],
    dotnetReferences: {
      undeclared: [{ sourceProject: "app", targetProject: "core|x", declaredIn: "app/app.csproj", fileEdgeCount: 2, example: { source: "app/a.cs", target: "core/c.cs", line: 3 }, confidence: "high" as const }],
      unused: [{ sourceProject: "app", targetProject: "lib", declaredIn: "app/app.csproj", confidence: "low" as const }],
    },
  };

  it("adds an Undeclared column (0 for an edge with none) and the two finding tables", () => {
    const text = renderArchitectureView(unitsView(withFindings), "text");
    expect(text).toContain("From    To      File pairs  Kind  Undeclared\n  app     core|x  3           down  2\n  core|x  app     1           down  0");
    expect(text).toContain("Undeclared project dependencies:");
    expect(text).toContain("app/a.cs -> core/c.cs:3");
    expect(text).toContain("Unused project references (low confidence):");
    expect(renderArchitectureView(unitsView(withFindings), "markdown")).toContain("| From | To | File pairs | Kind | Undeclared |");
  });

  it("prints no column and no table for a workspace with no finding", () => {
    expect(renderArchitectureView(unitsView(units), "text")).not.toMatch(/Undeclared|Unused/);
  });

  it("writes control characters visibly and caps both finding tables at 50 rows", () => {
    const evil = "A\n::error::x\u001B[0m";
    const many = Array.from({ length: 52 }, (_, index) => ({ sourceProject: index === 0 ? evil : `P${index}`, targetProject: "T", declaredIn: "d", fileEdgeCount: 1, example: { source: "a", target: "b" }, confidence: "high" as const }));
    const unused = many.map(({ sourceProject, targetProject, declaredIn, confidence }) => ({ sourceProject, targetProject, declaredIn, confidence }));
    const view = unitsView({ ...withFindings, dotnetReferences: { undeclared: many, unused } });
    for (const format of ["text", "markdown"] as const) {
      const out = renderArchitectureView(view, format);
      // eslint-disable-next-line no-control-regex
      expect(out).not.toMatch(/\u001B/);
      expect(out).toMatch(/A\\+u\{A\}::error::x/);
      expect(out).not.toContain("P51");
      expect(out.match(/… 2 more/g)).toHaveLength(2);
    }
  });
});


describe("architecture units NuGet packages (#896)", () => {
  const base = { units: [], unitEdges: [], layerCount: 0, cycles: 0, upwardEdges: 0 } as unknown as Parameters<typeof unitsView>[0];
  const info = (file: string, extra: Partial<DotnetProjectInfo> = {}): DotnetProjectInfo => ({ file, targetFrameworks: ["net8.0"], centralVersions: false, packages: [], props: [], ...extra });
  const pkg = (id: string, extra: Partial<DotnetPackage> = {}): DotnetPackage => ({ id, version: "1.0.0", source: "inline", declaredIn: "a/a.csproj", ...extra });
  const render = (dotnetProjects: DotnetProjectInfo[] | undefined, format: "text" | "markdown" = "text") => renderArchitectureView(unitsView({ ...base, dotnetProjects }), format);

  it("prints nothing for a workspace with no .NET project, and no root note", () => {
    expect(render(undefined)).not.toMatch(/NuGet|\.NET projects|props above/);
    expect(render([])).not.toMatch(/NuGet|\.NET projects|props above/);
  });

  it("shows conditional versions, conditional frameworks, unresolved versions and the partial reasons", () => {
    const out = render([
      info("a/a.csproj", { targetFrameworks: [], conditionalValues: { targetFrameworks: ["net8.0", "net48"], outputType: ["Exe"] }, packages: [pkg("P1", { conditional: true }), pkg("P2", { version: undefined, source: "none" })], partial: ["TargetFramework conditionally: net8.0, net48"], inheritedFrom: { rootNamespace: "Directory.Build.props" } }),
    ]);
    expect(out).toMatch(/a\/a\.csproj\s+conditionally: net8\.0, net48\s+conditionally: Exe\s+-\s+-\s+2\s+rootNamespace: Directory\.Build\.props/);
    expect(out).toMatch(/P1\s+1\.0\.0 \(conditional\)\s+inline/);
    expect(out).toMatch(/P2\s+-\s+none/);
    expect(out).toContain("Incomplete project facts:");
    expect(out).toMatch(/TargetFramework conditionally: net8\.0, net48\s+1\s+a\/a\.csproj/);
    expect(out).toContain("Conditions are never evaluated");
    expect(out).toContain("Build props above the workspace root are not read.");
  });

  it("groups the incomplete projects by reason: a count and the first three", () => {
    const shared = Array.from({ length: 5 }, (_, i) => info(`p${i}/p${i}.csproj`, { partial: ["import not followed in Directory.Build.props"] }));
    const out = render(shared);
    expect(out.match(/import not followed in Directory\.Build\.props/g)).toHaveLength(1);
    expect(out).toMatch(/import not followed in Directory\.Build\.props\s+5\s+p0\/p0\.csproj, p1\/p1\.csproj, p2\/p2\.csproj\n/);
  });

  it("uses packagesTotal in the Packages column and caps the package table at 200 rows with the json hint", () => {
    const packages = Array.from({ length: 201 }, (_, i) => pkg(`P${String(i).padStart(3, "0")}`));
    const out = render([info("a/a.csproj", { packages, packagesTotal: 700 })], "markdown");
    expect(out).toContain("| a/a.csproj | net8.0 | - | - | - | 700 | - |");
    expect(out).toContain("… 1 more");
    expect(out).not.toContain("P200");
    expect(out).toContain("--format json lists every package.");
  });

  it("neutralizes hostile ids in text and escapes them in markdown", () => {
    const evil = pkg("A\n::error::x|[l](http://e)");
    expect(render([info("a/a.csproj", { packages: [evil] })])).not.toMatch(/\n::error::/);
    const md = render([info("a/a.csproj", { packages: [evil] })], "markdown");
    expect(md).not.toContain("](http://e)");
    expect(md).not.toMatch(/\n::error::/);
  });
});

describe("toonDotnet (#896)", () => {
  const project = { file: "a/a.csproj", targetFrameworks: ["net8.0"], centralVersions: false, props: [], packages: [{ id: "P", version: "1", source: "inline" as const, declaredIn: "a/a.csproj" }], packagesTotal: 9 };

  it("splits the packages into a flat section for toon only, keeping packagesTotal on the project", () => {
    const out = toonDotnet({ dotnetProjects: [project] }, "toon") as unknown as { dotnetProjects: object[]; dotnetPackages: object[] };
    expect(out.dotnetPackages).toEqual([{ project: "a/a.csproj", id: "P", version: "1", source: "inline", declaredIn: "a/a.csproj" }]);
    expect(out.dotnetProjects[0]).not.toHaveProperty("packages");
    expect(out.dotnetProjects[0]).toHaveProperty("packagesTotal", 9);
  });

  it("leaves json and a workspace with no .NET project untouched", () => {
    const withProjects = { dotnetProjects: [project] };
    expect(toonDotnet(withProjects, "json")).toBe(withProjects);
    const none = { units: [] };
    expect(toonDotnet(none, "toon")).toBe(none);
  });
});
