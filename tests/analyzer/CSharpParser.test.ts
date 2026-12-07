import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { resolveFileImports } from "@/analyzer/utils/resolveFileImports";
import { detectCycles } from "@/shared/cycleUtils";

/** The C# parser reads real files with the real grammar (#886): edges follow declared types, not folders. */
const fixturesDir = path.resolve(__dirname, "../fixtures/csharp-project");

async function edgesByFile(root: string, parser: CSharpParser, files: string[]): Promise<Record<string, string[]>> {
  const result: Record<string, string[]> = {};
  for (const file of files) {
    const deps = await parser.parseImports(path.join(root, file));
    const resolved = await resolveFileImports(parser, path.join(root, file), deps, () => true);
    result[file] = resolved.dependencies.map((d) => `${path.relative(root, d.path).replaceAll("\\", "/")} ${d.module} ${d.line}`);
  }
  return result;
}

const FILES = [
  "Program.cs", "Controllers/UserController.cs", "Services/IUserService.cs", "Services/UserService.cs", "Services/ProductService.cs",
  "Models/User.cs", "Models/Product.cs", "Infrastructure/Database.cs",
];

describe("CSharpParser", { timeout: 30_000 }, () => {
  describe("regression on tests/fixtures/csharp-project (S17)", () => {
    const run = () => edgesByFile(fixturesDir, new CSharpParser(fixturesDir, process.cwd()), FILES);

    it("AC17.1 gives exactly the edges of the fixture, with module and first-use line", async () => {
      expect(await run()).toEqual({
        "Program.cs": ["Services/UserService.cs MyApp.Services.UserService 12"],
        "Controllers/UserController.cs": ["Services/IUserService.cs MyApp.Services.IUserService 10", "Models/User.cs MyApp.Models.User 17"],
        "Services/IUserService.cs": ["Models/User.cs MyApp.Models.User 8"],
        "Services/UserService.cs": [
          "Services/IUserService.cs MyApp.Services.IUserService 8", "Infrastructure/Database.cs MyApp.Infrastructure.Database 10",
          "Models/User.cs MyApp.Models.User 17",
        ],
        "Services/ProductService.cs": [
          "Infrastructure/Database.cs MyApp.Infrastructure.Database 9", "Models/Product.cs MyApp.Models.Product 16",
          "Models/User.cs MyApp.Models.User 26",
        ],
        "Models/User.cs": ["Models/Product.cs MyApp.Models.Order 12"],
        "Models/Product.cs": ["Models/User.cs MyApp.Models.User 17"],
        "Infrastructure/Database.cs": [],
      });
    });

    it("AC17.2 gives Program.cs no edge to the models it only imports", async () => {
      const edges = (await run())["Program.cs"];
      expect(edges.some((edge) => edge.startsWith("Models/"))).toBe(false);
    });

    it("AC17.3 lists the reverse edges", async () => {
      const forward = await run();
      const usersOf = (target: string) => Object.entries(forward).filter(([, edges]) => edges.some((edge) => edge.startsWith(`${target} `))).map(([file]) => file).sort((a, b) => a.localeCompare(b));
      expect(usersOf("Models/User.cs")).toEqual([
        "Controllers/UserController.cs", "Models/Product.cs", "Services/IUserService.cs", "Services/ProductService.cs", "Services/UserService.cs",
      ]);
      expect(usersOf("Models/Product.cs")).toEqual(["Models/User.cs", "Services/ProductService.cs"]);
    });

    it("AC17.4 reports Models/User.cs and Models/Product.cs as a cycle", async () => {
      const forward = await run();
      const edges = Object.entries(forward).flatMap(([source, targets]) => targets.map((target) => ({ source, target: target.split(" ")[0] })));
      expect(detectCycles(edges)).toEqual(new Set(["Models/User.cs", "Models/Product.cs"]));
    });
  });

  describe("parseImports", () => {
    let root = "";
    afterEach(() => {
      vi.restoreAllMocks();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const workspace = (files: Record<string, string>) => {
      root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-parser-")));
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
      }
      return new CSharpParser(root, process.cwd());
    };

    it("AC11.1 has no framework namespace list", () => {
      const parser = new CSharpParser(fixturesDir, process.cwd());
      expect("isFrameworkNamespace" in parser).toBe(false);
      const source = fs.readdirSync(path.resolve("src/analyzer/languages"))
        .map((name) => fs.readFileSync(path.resolve("src/analyzer/languages", name), "utf8")).join("\n");
      expect(source).not.toContain("isFrameworkNamespace");
    });

    it("returns no dependency for a .csproj, and does not read it", async () => {
      const parser = workspace({ "App.csproj": "<Project />\n", "A.cs": "class A { }\n" });
      expect(await parser.parseImports(path.join(root, "App.csproj"))).toEqual([]);
      expect(await parser.resolvePaths("x.cs", "App")).toEqual([]);
    });

    it("fails with a SpiderError for a missing file, as before", async () => {
      const parser = workspace({ "A.cs": "class A { }\n" });
      await expect(parser.parseImports(path.join(root, "Missing.cs"))).rejects.toMatchObject({ name: "SpiderError" });
    });

    it("returns nothing when the grammar yields no tree", async () => {
      const parser = workspace({ "A.cs": "class A { }\n" });
      await parser.parseImports(path.join(root, "A.cs"));
      const inner = parser as unknown as { parser: { parse: (content: string) => unknown } };
      vi.spyOn(inner.parser, "parse").mockReturnValue(null);
      expect(await parser.parseImports(path.join(root, "A.cs"))).toEqual([]);
    });

    const spyParse = async (parser: CSharpParser) => {
      const inner = parser as unknown as { ensureInitialized(): Promise<void>; parser: { parse: (content: string) => unknown } };
      await inner.ensureInitialized();
      return vi.spyOn(inner.parser, "parse");
    };

    it("AC16.5 (A2) parses each file once when cold, the scan's tree is bound, then once per later call", async () => {
      const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`F${i}.cs`, `namespace N { class F${i} { F${(i + 1) % 5} next; } }\n`]));
      const parser = workspace(files);
      const parse = await spyParse(parser);
      const edges: string[][] = [];
      for (const name of Object.keys(files)) edges.push((await parser.parseImports(path.join(root, name))).map((dep) => dep.module));
      expect(parse).toHaveBeenCalledTimes(5);
      expect(edges).toEqual([["N.F1"], ["N.F2"], ["N.F3"], ["N.F4"], ["N.F0"]]);
      await parser.parseImports(path.join(root, "F0.cs"));
      expect(parse).toHaveBeenCalledTimes(6);
    });

    it("A2 keeps the same edges when the kept trees are freed or over budget", async () => {
      const content = "namespace N { class A { B b; } class B { } }\n";
      const parser = workspace({ "A.cs": content });
      const kept = parser as unknown as { keptTrees: Map<string, unknown>; keptChars: number };
      await spyParse(parser);
      await parser.parseImports(path.join(root, "A.cs"));
      expect(kept.keptTrees.size).toBe(0);
      const fresh = workspace({ "A.cs": content });
      await spyParse(fresh);
      await fresh.resolvePaths("x.cs", "N.A");
      const freshKept = fresh as unknown as { keptTrees: Map<string, unknown>; keptChars: number };
      expect(freshKept.keptTrees.size).toBe(1);
      fresh.releaseKeptTrees();
      expect(freshKept.keptTrees.size).toBe(0);
      expect(freshKept.keptChars).toBe(0);
      expect((await fresh.parseImports(path.join(root, "A.cs"))).map((dep) => dep.module)).toEqual(["N.B"]);
    });

    it("A2 evicts the oldest kept tree past the budget and still binds that file", async () => {
      const big = (name: string) => `namespace N { class ${name} { } }\n// ${"x".repeat(2_500_000)}\n`;
      const parser = workspace({ "A.cs": big("A"), "B.cs": big("B"), "U.cs": "namespace N { class U { A a; B b; } }\n" });
      const kept = parser as unknown as { keptTrees: Map<string, unknown> };
      const parse = await spyParse(parser);
      await parser.resolvePaths("x.cs", "N.U");
      expect(kept.keptTrees.size).toBeLessThanOrEqual(2);
      const before = parse.mock.calls.length;
      const modules = (await parser.parseImports(path.join(root, "U.cs"))).map((dep) => dep.module);
      expect(modules).toEqual(["N.A", "N.B"]);
      expect(parse.mock.calls.length).toBeGreaterThan(before - 1);
    });

    it("reports the index revision, 0 before the first scan", async () => {
      const parser = workspace({ "A.cs": "class A { }\n" });
      expect(parser.indexRevision()).toBe(0);
      await parser.parseImports(path.join(root, "A.cs"));
      expect(parser.indexRevision()).toBeGreaterThan(0);
    });

    it("answers affectedBy from the index: the writers of a name a new file declares", async () => {
      const parser = workspace({ "Uses.cs": "namespace N { class Uses { New x; } }\n", "Other.cs": "namespace N { class Other { } }\n" });
      await parser.parseImports(path.join(root, "Uses.cs"));
      expect(await parser.affectedBy(path.join(root, "Other.cs"))).toHaveLength(1);
      fs.writeFileSync(path.join(root, "New.cs"), "namespace N { class New { } }\n");
      expect((await parser.affectedBy(path.join(root, "New.cs"))).map((file) => path.basename(file))).toEqual(["Uses.cs"]);
    });
  });

  describe("resolvePath", () => {
    it("returns the first declaring file of a type, null for a type no file declares", async () => {
      const parser = new CSharpParser(fixturesDir, process.cwd());
      const user = await parser.resolvePath(path.join(fixturesDir, "Program.cs"), "MyApp.Models.User");
      expect(user?.endsWith("Models/User.cs")).toBe(true);
      expect(await parser.resolvePath(path.join(fixturesDir, "Program.cs"), "System.Linq")).toBeNull();
    });
  });
  describe("persisted declarations (#886 A1)", () => {
    type Internals = { ensureInitialized(): Promise<void>; parser: { parse(content: string): unknown } };
    const parsesDuring = async (parser: CSharpParser, work: () => Promise<unknown>): Promise<number> => {
      const internals = parser as unknown as Internals;
      await internals.ensureInitialized();
      const spy = vi.spyOn(internals.parser, "parse");
      await work();
      const count = spy.mock.calls.length;
      spy.mockRestore();
      return count;
    };

    it("rebuilds the index without parsing a single file from the persisted payload, and gives the same answers", async () => {
      const first = new CSharpParser(fixturesDir, process.cwd());
      const cold = await parsesDuring(first, () => first.affectedBy(path.join(fixturesDir, "Program.cs")));
      const payload = first.serializeDeclarations();
      expect(cold).toBeGreaterThan(0);
      expect(payload).not.toBeNull();

      const second = new CSharpParser(fixturesDir, process.cwd());
      expect(second.restoreDeclarations(payload as string)).toBe(true);
      const warm = await parsesDuring(second, () => second.affectedBy(path.join(fixturesDir, "Program.cs")));

      expect(warm).toBe(0);
      expect(second.serializeDeclarations()).toBeNull();
      const user = await second.resolvePath(path.join(fixturesDir, "Program.cs"), "MyApp.Models.User");
      expect(user?.endsWith("Models/User.cs")).toBe(true);
    });

    it("refuses a corrupt payload and still analyzes", async () => {
      const parser = new CSharpParser(fixturesDir, process.cwd());
      expect(parser.restoreDeclarations("{")).toBe(false);
      const user = await parser.resolvePath(path.join(fixturesDir, "Program.cs"), "MyApp.Models.User");
      expect(user?.endsWith("Models/User.cs")).toBe(true);
    });

    it("has nothing to persist before the first scan", () => {
      expect(new CSharpParser(fixturesDir, process.cwd()).serializeDeclarations()).toBeNull();
    });
  });
});
