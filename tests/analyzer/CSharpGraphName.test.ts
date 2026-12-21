import { countBigWalks } from "./callgraph/bigWalkCounter";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { csharpGraphName, csharpGraphParts, fileNoteKind, readCSharpApi } from "@/analyzer/utils/csharpSignatures";
import { isOnSurface } from "@/analyzer/utils/csharpApiModel";
import { removeCopies, tempFolder, writeFiles } from "./csharpHarness";
import { useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();
afterEach(removeCopies);

const read = (source: string) => readCSharpApi(source, "A.cs");
const FIXTURE = path.resolve(__dirname, "../fixtures/csharp-project");

const SAMPLES: Record<string, string> = {
  "Plain.cs": "namespace My.App;\npublic class Plain { public int P { get; set; } public void M(int a) { } public Plain() { } public int F; public event System.Action E; }\n",
  "Generic.cs": "namespace My.App { public class Box<T> { public T Value; public Box<T> Self() => this; public class Cell<U> { public U Item; } } public interface IRepo<TKey, TValue> { TValue Get(TKey key); } }\n",
  "Nested.cs": "namespace My.App { public class Outer { public class Inner { public class Deep { public void Go() { } } public void Run() { } } public int X; } }\n",
  "Global.cs": "public class Globalist { public void G() { } }\npublic struct Pt { public int X; }\n",
  "Part1.cs": "namespace My.App { public partial class Split { public void A() { } } }\n",
  "Part2.cs": "namespace My.App { public partial class Split { public void B() { } } }\n",
  "Enum.cs": "namespace My.App { public enum Color { Red, Green } public record Rec { public int A { get; init; } } public delegate void Handler(int x); }\n",
  "Café.cs": "namespace My.App { public class Café { public void Sers() { } } }\n",
};

describe("csharpGraphName: the symbol-graph name of a comparison name (#920 3.1)", () => {
  it("drops the namespace, keeps a nested chain, drops type parameters", () => {
    const api = read(SAMPLES["Nested.cs"]);
    expect(csharpGraphName(api, "My.App.Outer")).toBe("Outer");
    expect(csharpGraphName(api, "My.App.Outer.Inner")).toBe("Outer.Inner");
    expect(csharpGraphName(api, "My.App.Outer.Inner.Deep.Go")).toBe("Outer.Inner.Deep.Go");
    expect(csharpGraphName(read(SAMPLES["Generic.cs"]), "My.App.Box.Cell.Item")).toBe("Box.Cell.Item");
    expect(csharpGraphName(read(SAMPLES["Generic.cs"]), "My.App.IRepo.Get")).toBe("IRepo.Get");
  });

  it("maps a constructor to its type, whatever the namespace form", () => {
    expect(csharpGraphName(read(SAMPLES["Plain.cs"]), "My.App.Plain..ctor")).toBe("Plain");
    expect(csharpGraphName(read(SAMPLES["Global.cs"]), "Globalist..ctor")).toBe("Globalist");
  });

  it("handles file-scoped, block and global namespaces", () => {
    expect(csharpGraphName(read(SAMPLES["Plain.cs"]), "My.App.Plain.M")).toBe("Plain.M");
    expect(csharpGraphName(read(SAMPLES["Global.cs"]), "Globalist.G")).toBe("Globalist.G");
    expect(csharpGraphName(read(SAMPLES["Global.cs"]), "Pt")).toBe("Pt");
  });

  it("names a member of a non-ASCII type", () => {
    expect(csharpGraphName(read(SAMPLES["Café.cs"]), "My.App.Café.Sers")).toBe("Café.Sers");
  });

  it("returns undefined for a type the api does not hold, and keeps the type apart from a member of its container", () => {
    const api = read(SAMPLES["Nested.cs"]);
    expect(csharpGraphName(api, "My.App.Nope.M")).toBeUndefined();
    expect(csharpGraphName(api, "Other.Outer")).toBeUndefined();
    expect(csharpGraphParts(api, "My.App.Outer.Inner")).toMatchObject({ isType: true, type: "Outer.Inner", display: "My.App.Outer.Inner" });
    expect(csharpGraphParts(api, "My.App.Outer.X")).toMatchObject({ isType: false, type: "Outer", name: "Outer.X" });
  });

  it("does one lookup per cut, not a scan of every type", () => {
    const types = Array.from({ length: 3000 }, (_unused, index) => `public class T${index} { public void M() { } }`).join("\n");
    const api = read(`namespace Big;\n${types}\n`);
    // Work counter, not time: the index is built once (a couple of walks); a scan per lookup would be 3000.
    const { walks } = countBigWalks(1000, () => {
      for (let index = 0; index < 3000; index++) csharpGraphName(api, `Big.T${index}.M`);
    });
    expect(walks).toBeLessThan(10);
  });

  describe("contract with the symbol graph", { timeout: 120_000 }, () => {
    async function check(files: Record<string, string>): Promise<{ mapped: number }> {
      const root = tempFolder();
      writeFiles(root, { "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', ...files });
      const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
      try {
        await spider.buildFullIndex();
        let mapped = 0;
        for (const [file, source] of Object.entries(files)) {
          const names = new Set((await spider.getSymbolGraph(path.join(root, file))).symbols.map((symbol) => symbol.id.slice(symbol.id.lastIndexOf(":") + 1)));
          const api = read(source);
          for (const type of api.types.filter((candidate) => isOnSurface(candidate.mask))) {
            const typeName = csharpGraphName(api, type.display);
            expect(typeName, type.display).toBeDefined();
            expect(names.has(typeName!), `${file}: ${type.display} -> ${typeName}`).toBe(true);
            // A delegate's Invoke is no declaration: a member the graph does not list falls back to the consumers of its type.
            for (const member of type.members.filter((candidate) => type.kind !== "delegate" && isOnSurface(candidate.mask) && ["method", "property", "field", "event"].includes(candidate.kind))) {
              const name = csharpGraphName(api, `${type.display}.${member.name}`);
              expect(names.has(name!), `${file}: ${type.display}.${member.name} -> ${name}`).toBe(true);
              mapped++;
            }
          }
        }
        return { mapped };
      } finally {
        await spider.dispose();
      }
    }

    it("every surface type and member of generic, nested, partial, file-scoped, global and non-ASCII sources maps to a graph symbol", async () => {
      const { mapped } = await check(SAMPLES);
      expect(mapped).toBeGreaterThan(10);
    });

    it("holds for the files of the csharp-project fixture", async () => {
      const files: Record<string, string> = {};
      for (const entry of fs.readdirSync(FIXTURE, { recursive: true, encoding: "utf-8" })) {
        if (entry.endsWith(".cs")) files[entry.replaceAll("\\", "/")] = fs.readFileSync(path.join(FIXTURE, entry), "utf-8");
      }
      expect((await check(files)).mapped).toBeGreaterThan(5);
    });
  });
});

describe("fileNoteKind", () => {
  it.each([
    ["Not compared: partial type App.P may have parts in other files", "partial types"],
    ["Not compared: 3 partial types may have parts in other files (first: A, B, C)", "partial types"],
    ["Not compared: 2 conditional-compilation (#if) region(s); only code that is active when no symbols are defined was compared", "conditional compilation"],
    ["Not compared: 1 syntax error(s) in code outside the public surface (first at line 3 in new content); only declarations were compared", "syntax errors"],
  ])("recognises %s", (line, kind) => expect(fileNoteKind(line)).toBe(kind));

  it.each(["Not compared: enum value of App.E.V", "Member removed", "'X' is new: it is not declared in oldContent"])("leaves %s on its symbol", (line) => {
    expect(fileNoteKind(line)).toBeUndefined();
  });
});
