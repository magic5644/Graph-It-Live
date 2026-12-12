import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { MAX_NESTING } from "@/analyzer/languages/csharpSyntax";
import { Spider } from "@/analyzer/Spider";
import { SpiderErrorCode, normalizePath } from "@/analyzer/types";
import { deliver, fixturePath, removeCopies, tempFolder, writeFiles } from "./csharpHarness";

/** The C# symbol graph on real files, through the Spider, the AST worker and the binder (#912, 9.4 and 9.5). */
const spiders: Spider[] = [];
afterEach(async () => {
  await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
  removeCopies();
});

async function open(files: Record<string, string>): Promise<{ spider: Spider; root: string }> {
  const root = tempFolder();
  writeFiles(root, { "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', ...files });
  const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  spiders.push(spider);
  await spider.buildFullIndex();
  return { spider, root };
}

/** `source symbol -> target symbol` of a file's edges, root-relative, in source order. */
async function edgesOf(spider: Spider, root: string, file: string): Promise<string[]> {
  const rel = (id: string) => id.replace(`${normalizePath(root)}/`, "");
  const { dependencies } = await spider.getSymbolGraph(path.join(root, file));
  return dependencies.map((d) => `${rel(d.sourceSymbolId)} -> ${rel(d.targetSymbolId)}`);
}

const USER = "namespace Lib { public class User { public static User Create() => new User(); public void Save() {} } }\n";

describe("getSymbolGraph on .cs", { timeout: 120_000 }, () => {
  it("scans unreferenced files without resolving the edges of every file", async () => {
    const { spider, root } = await open({ "User.cs": USER, "Svc.cs": "using Lib;\npublic class Svc { private User _u; }\n" });
    const graph = vi.spyOn(CSharpParser.prototype, "symbolUses");
    const result = await spider.scanUnreferencedFiles(root);
    expect(result.files.length).toBeGreaterThan(0);
    expect(graph).not.toHaveBeenCalled();
  });

  it("lists a C# file nothing imports but starts no cascade from it: DI, reflection and extension methods reach C# types unseen", async () => {
    const { spider, root } = await open({ "User.cs": USER, "Svc.cs": "using Lib;\npublic class Svc { private User _u; }\n" });
    const result = await spider.scanUnreferencedFiles(root);
    const listed = result.files.map((file) => path.basename(file.filePath));
    expect(listed).toContain("Svc.cs");
    expect(listed).not.toContain("User.cs");
  });

  it("lists every symbol and one edge per use of a type of another file, none for same-file types", async () => {
    const { spider, root } = await open({
      "User.cs": USER,
      "Svc.cs": "using Lib;\nnamespace App;\npublic class Svc\n{\n    private User _u;\n    public Svc(User u) { _u = u; }\n    public void Run(Svc other) { var x = new Svc(null); }\n}\n",
    });
    const { symbols } = await spider.getSymbolGraph(path.join(root, "Svc.cs"));
    expect(symbols.map((s) => [s.name, s.kind])).toEqual([["Svc", "Class"], ["_u", "Field"], ["Svc", "Constructor"], ["Run", "Method"]]);
    expect(await edgesOf(spider, root, "Svc.cs")).toEqual(["Svc.cs:Svc._u -> User.cs:User", "Svc.cs:Svc.Svc -> User.cs:User"]);
  });

  it("reads using, using static, global using, aliases and nested namespaces like the binder", async () => {
    const { spider, root } = await open({
      "User.cs": USER,
      "Util.cs": "namespace Lib.Tools { public static class Util { public static int Twice(int x) => x * 2; } public class Nested { } }\n",
      "Global.cs": "global using Lib;\n",
      "Alias.cs": "using U = Lib.User;\nclass Alias\n{\n    U field;\n}\n",
      "Global2.cs": "class UsesGlobal\n{\n    User field;\n}\n",
      "Static.cs": "using static Lib.Tools.Util;\nclass Static\n{\n    int M() => Twice(2);\n}\n",
      "Nest.cs": "namespace Lib\n{\n    class Nest\n    {\n        Tools.Nested n;\n    }\n}\n",
    });
    expect(await edgesOf(spider, root, "Alias.cs")).toEqual(["Alias.cs:(file) -> User.cs:User", "Alias.cs:Alias.field -> User.cs:User"]);
    expect(await edgesOf(spider, root, "Global2.cs")).toEqual(["Global2.cs:UsesGlobal.field -> User.cs:User"]);
    // `using static` names the type (a file-scope edge) and gives no member edge for the bare call.
    expect(await edgesOf(spider, root, "Static.cs")).toEqual(["Static.cs:(file) -> Util.cs:Util"]);
    expect(await edgesOf(spider, root, "Nest.cs")).toEqual(["Nest.cs:Nest.n -> Util.cs:Nested"]);
  });

  it("makes a member edge only for Type.Member, a type edge when the target does not declare the member, none for x.Foo()", async () => {
    const { spider, root } = await open({
      "User.cs": USER,
      "Use.cs": "using Lib;\nclass Use\n{\n    void A() { var u = User.Create(); }\n    void B() { var u = User.Missing(); }\n    void C(User x) { x.Save(); }\n    void D() { var t = typeof(User); }\n}\n",
    });
    expect(await edgesOf(spider, root, "Use.cs")).toEqual([
      "Use.cs:Use.A -> User.cs:User.Create", "Use.cs:Use.B -> User.cs:User", "Use.cs:Use.C -> User.cs:User", "Use.cs:Use.D -> User.cs:User",
    ]);
  });

  it("draws no edge for an ambiguous name, an external type, or a use in inactive #if code", async () => {
    const { spider, root } = await open({
      "A.cs": "namespace One { public class Dup {} }\n",
      "B.cs": "namespace Two { public class Dup {} }\n",
      "Use.cs": "using One;\nusing Two;\nusing System.Collections.Generic;\nclass Use\n{\n    Dup d;\n    List<int> l;\n#if NEVER\n    Lib.User gone;\n#endif\n}\n",
      "User.cs": USER,
    });
    expect(await edgesOf(spider, root, "Use.cs")).toEqual([]);
  });

  it("makes one edge per part of a partial type", async () => {
    const { spider, root } = await open({
      "P1.cs": "namespace N { public partial class Big { public void One() {} } }\n",
      "P2.cs": "namespace N { public partial class Big { public void Two() {} } }\n",
      "Use.cs": "using N;\nclass Use\n{\n    Big b;\n    void M()\n    {\n        Big.Two();\n    }\n}\n",
    });
    expect((await edgesOf(spider, root, "Use.cs")).sort()).toEqual(["Use.cs:Use.M -> P1.cs:Big", "Use.cs:Use.M -> P2.cs:Big.Two", "Use.cs:Use.b -> P1.cs:Big", "Use.cs:Use.b -> P2.cs:Big"].sort());
    const { symbols } = await spider.getSymbolGraph(path.join(root, "P1.cs"));
    expect(symbols[0]).toMatchObject({ partial: true, fullName: "N.Big" });
  });

  it("draws no edge when two files declare the type that is not partial", async () => {
    const { spider, root } = await open({
      "A.cs": "namespace N { public class Twice {} }\n",
      "B.cs": "namespace N { public class Twice {} }\n",
      "Use.cs": "using N;\nclass Use { Twice t; }\n",
    });
    expect(await edgesOf(spider, root, "Use.cs")).toEqual([]);
  });

  it("follows an edit of the target: the next call reads the new declarations", async () => {
    const { spider, root } = await open({ "User.cs": USER, "Use.cs": "using Lib;\nclass Use\n{\n    void M() { User.Create(); }\n}\n" });
    expect(await edgesOf(spider, root, "Use.cs")).toEqual(["Use.cs:Use.M -> User.cs:User.Create"]);
    fs.writeFileSync(path.join(root, "User.cs"), "namespace Lib { public class User { } }\n");
    await deliver(spider, root, [["change", "User.cs"]]);
    expect(await edgesOf(spider, root, "Use.cs")).toEqual(["Use.cs:Use.M -> User.cs:User"]);
    fs.writeFileSync(path.join(root, "User.cs"), "namespace Lib { public class Renamed { } }\n");
    await deliver(spider, root, [["change", "User.cs"]]);
    expect(await edgesOf(spider, root, "Use.cs")).toEqual([]);
  });

  it("draws no edge to a file reached through a symbolic link that leaves the workspace", async () => {
    const outside = tempFolder("graph-it-cs-outside-");
    fs.writeFileSync(path.join(outside, "Out.cs"), "namespace Far { public class Away {} }\n");
    const { spider, root } = await open({ "Use.cs": "using Far;\nclass Use\n{\n    Away a;\n}\n" });
    fs.symlinkSync(path.join(outside, "Out.cs"), path.join(root, "Out.cs"));
    await deliver(spider, root, [["create", "Out.cs"]]);
    expect(await edgesOf(spider, root, "Use.cs")).toEqual([]);
  });

  it("refuses a type of 65 parts with ANALYSIS_LIMIT_EXCEEDED, and answers one of 64", async () => {
    const parts = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`Part${i}.cs`, "namespace N { public partial class Big {} }\n"]));
    const use = { "Use.cs": "using N;\nclass Use { Big b; }\n" };
    const many = await open({ ...parts(65), ...use });
    await expect(many.spider.getSymbolGraph(path.join(many.root, "Use.cs"))).rejects.toMatchObject({
      code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: "C# analysis limit exceeded: parts of one type (65 > 64) in Use.cs",
    });
    const fits = await open({ ...parts(64), ...use });
    expect(await edgesOf(fits.spider, fits.root, "Use.cs")).toHaveLength(64);
  });

  it("keeps the limit code across the worker whatever the path says (parse, syntax, timeout)", async () => {
    const nest = (levels: number) => `${"class C { ".repeat(levels)}${"}".repeat(levels)}\n`;
    const { spider, root } = await open({ "parse syntax timeout/Deep.cs": nest(MAX_NESTING + 1), "parse syntax timeout/Ok.cs": nest(MAX_NESTING) });
    await expect(spider.getSymbolGraph(path.join(root, "parse syntax timeout/Deep.cs"))).rejects.toMatchObject({
      code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, message: "C# analysis limit exceeded: syntax nesting (129 > 128) in parse syntax timeout/Deep.cs",
    });
    await expect(spider.getSymbolGraph(path.join(root, "parse syntax timeout/Ok.cs"))).resolves.toMatchObject({ symbols: expect.any(Array) });
  });

  it("names a path with an invisible character visibly in the limit error", async () => {
    const nest = `${"class C { ".repeat(MAX_NESTING + 1)}${"}".repeat(MAX_NESTING + 1)}\n`;
    const { spider, root } = await open({ "bad\u200Bname/Deep.cs": nest });
    await expect(spider.getSymbolGraph(path.join(root, "bad\u200Bname/Deep.cs"))).rejects.toThrow(String.raw`in bad\u{200B}name/Deep.cs`);
  });

  it("throws, never an empty graph, for a file with more non-exported symbols than the listing cap", async () => {
    const privates = Array.from({ length: 10_001 }, (_, i) => `private int f${i};`).join("\n");
    const { spider, root } = await open({ "Big.cs": `public class Big {\n${privates}\n}\n` });
    await expect(spider.getSymbolGraph(path.join(root, "Big.cs"))).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED });
  });

  it("returns the symbols of a file outside the root without edges", async () => {
    const { spider } = await open({ "User.cs": USER });
    const outside = tempFolder("graph-it-cs-outside-");
    fs.writeFileSync(path.join(outside, "Far.cs"), "using Lib;\nclass Far { User u; }\n");
    const graph = await spider.getSymbolGraph(path.join(outside, "Far.cs"));
    expect(graph.symbols.map((s) => s.name)).toEqual(["Far", "u"]);
    expect(graph.dependencies).toEqual([]);
  });

  it("returns an empty graph for a .csproj, as before", async () => {
    const { spider, root } = await open({ "User.cs": USER });
    expect(await spider.getSymbolGraph(path.join(root, "App.csproj"))).toEqual({ symbols: [], dependencies: [] });
  });
});

describe("getSymbolDependents on .cs", { timeout: 120_000 }, () => {
  it("lists the symbols that use the type, type level", async () => {
    const { spider, root } = await open({
      "User.cs": USER,
      "A.cs": "using Lib;\nclass A { User u; }\n",
      "B.cs": "using Lib;\nclass B { void M(User u) {} }\n",
      "C.cs": "class C { }\n",
    });
    const dependents = await spider.getSymbolDependents(path.join(root, "User.cs"), "User");
    expect(dependents.map((d) => path.relative(root, d.sourceSymbolId.slice(0, d.sourceSymbolId.lastIndexOf(":"))).replaceAll("\\", "/")).sort()).toEqual(["A.cs", "B.cs"]);
  });
});

describe("indexing and parity of .cs", { timeout: 120_000 }, () => {
  it("never asks for a .cs symbol graph at index time", async () => {
    const root = tempFolder();
    writeFiles(root, { "App.csproj": "<Project />\n", "User.cs": USER, "a.ts": "export const a = 1;\n" });
    const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    spiders.push(spider);
    const asked = vi.spyOn((spider as unknown as { symbolService: { getSymbolGraph: (f: string) => Promise<unknown> } }).symbolService, "getSymbolGraph");
    await spider.buildFullIndex();
    expect(asked.mock.calls.map(([file]) => path.basename(file)).filter((file) => file.endsWith(".cs"))).toEqual([]);
    expect(asked.mock.calls.map(([file]) => path.basename(file))).toContain("a.ts");
  });

  it("keeps verify_dependency_usage unverifiable (true) for .cs sources, single and batch, and for a .csproj", async () => {
    const { spider, root } = await open({ "User.cs": USER, "Use.cs": "class Use { }\n" });
    const [use, user, project] = ["Use.cs", "User.cs", "App.csproj"].map((file) => path.join(root, file));
    expect(await spider.verifyDependencyUsage(use, user)).toBe(true);
    expect(await spider.verifyDependencyUsage(project, user)).toBe(true);
    const batch = await spider.verifyDependencyUsageBatch(use, [user]);
    expect([...batch.values()]).toEqual([true]);
  });

  it("reads symbolUses as the binder's uses before deduplication: the first of each module are parseImports", async () => {
    const root = tempFolder();
    const samples = ["using", "global-using", "alias-type", "nested", "partial", "generics", "attribute"].filter((name) => fs.existsSync(fixturePath(name)));
    expect(samples.length).toBeGreaterThan(3);
    for (const name of samples) fs.cpSync(fixturePath(name), path.join(root, name), { recursive: true });
    const parser = new CSharpParser(root, process.cwd());
    const files = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".cs")).map((f) => path.join(root, f)).sort();
    let compared = 0;
    for (const file of files) {
      const imports = await parser.parseImports(file); // NOSONAR: one file at a time, the index is shared
      const uses = await parser.symbolUses(file); // NOSONAR: one file at a time
      const firsts = [...new Map(uses.toReversed().map((use) => [use.module, use])).values()].toReversed();
      expect(firsts.map((use) => [use.module, use.line])).toEqual(imports.map((dep) => [dep.module, dep.line]));
      expect(uses.map((u) => [u.line, u.column])).toEqual(uses.toSorted((a, b) => a.line - b.line || a.column - b.column).map((u) => [u.line, u.column]));
      compared += imports.length;
    }
    expect(compared).toBeGreaterThan(0);
  });

  it("rethrows the nesting error of symbolUses as ANALYSIS_LIMIT_EXCEEDED, while parseImports keeps PARSE_ERROR", async () => {
    const root = tempFolder();
    const deep = `${"class C { ".repeat(MAX_NESTING + 1)}${"}".repeat(MAX_NESTING + 1)}\n`;
    writeFiles(root, { "Deep.cs": deep, "User.cs": USER });
    const parser = new CSharpParser(root, process.cwd());
    await expect(parser.symbolUses(path.join(root, "Deep.cs"))).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED });
    await expect(parser.parseImports(path.join(root, "Deep.cs"))).rejects.toMatchObject({ code: SpiderErrorCode.PARSE_ERROR });
  });

  it("gives no uses for a file outside the root or a non-.cs file", async () => {
    const root = tempFolder();
    const outside = tempFolder("graph-it-cs-outside-");
    writeFiles(outside, { "Far.cs": "class Far { }\n" });
    writeFiles(root, { "readme.txt": "x" });
    const parser = new CSharpParser(root, process.cwd());
    expect(await parser.symbolUses(path.join(outside, "Far.cs"))).toEqual([]);
    expect(await parser.symbolUses(path.join(root, "readme.txt"))).toEqual([]);
  });
});
