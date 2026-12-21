import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCSharpIndex } from "@/analyzer/languages/csharpTypeIndex";
import {
  DeclarationIndex, type DeclarationExtractor, type FileDeclarations, type WorkspaceFact,
} from "@/analyzer/languages/declarationIndex";
import { WasmParserFactory } from "@/analyzer/languages/WasmParserFactory";
import { FileReader } from "@/analyzer/FileReader";
import { normalizePath } from "@/shared/path";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";

const warn = vi.hoisted(() => vi.fn());
vi.mock("@/shared/logger", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/shared/logger")>();
  return { ...original, getLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }) };
});

interface TestFact extends WorkspaceFact {
  kind: "namespace";
}

/**
 * A line-based extractor, so the lifecycle of the index is tested without a grammar:
 * `decl <scope> <key> [partial] [attribute]`, `scope <ns>`, `name <id>`, `global <key> [alias=X] [ids=a,b]`, `throw`.
 */
const lines: DeclarationExtractor<TestFact> = {
  extract(content, intern) {
    const facts: Omit<FileDeclarations<TestFact>, "hash"> = { declares: [], scopes: [], names: [], workspaceWide: [] };
    const declares: Array<FileDeclarations<TestFact>["declares"][number]> = [];
    const scopes: string[] = [];
    const names: string[] = [];
    const wide: TestFact[] = [];
    for (const line of content.split("\n")) {
      const [word, ...rest] = line.trim().split(/\s+/);
      if (word === "throw") throw new Error("extraction failed");
      if (word === "decl") {
        const [scope, key, ...flags] = rest;
        declares.push({
          scope: intern(scope === "-" ? "" : scope), key: intern(key), partial: flags.includes("partial"),
          attribute: flags.includes("attribute"), display: intern(key),
        });
      } else if (word === "scope") scopes.push(intern(rest[0]));
      else if (word === "name") names.push(intern(rest[0]));
      else if (word === "global") {
        const alias = rest.find((part) => part.startsWith("alias="))?.slice(6);
        const ids = rest.find((part) => part.startsWith("ids="))?.slice(4).split(",") ?? [];
        wide.push({ kind: "namespace", key: intern(rest[0]), identifiers: ids.map(intern), ...(alias ? { alias: intern(alias) } : {}) });
      }
    }
    return { ...facts, declares, scopes, names, workspaceWide: wide };
  },
};

describe("DeclarationIndex", () => {
  let root = "";
  let prepare: ReturnType<typeof vi.fn>;
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  };
  const file = (name: string) => normalizePath(path.join(root, name));
  const make = (extractor: DeclarationExtractor<TestFact> = lines, reader = new FileReader()) =>
    new DeclarationIndex<TestFact>({
      root, extractor, reader, prepare: () => prepare(), isSource: (name) => path.extname(name).toLowerCase() === ".cs",
    });
  /** An index that has scanned and spent its untrusted baseline, so `affectedBy` answers from the diff. */
  const trusted = async (): Promise<DeclarationIndex<TestFact>> => {
    const index = make();
    await index.ready();
    await index.affectedBy(file("zz-baseline.cs"));
    return index;
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-decl-")));
    prepare = vi.fn().mockResolvedValue(undefined);
    warn.mockClear();
    write("zz-baseline.cs", "decl - Baseline\n");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  describe("key-first maps (sec127 C4)", () => {
    it("keeps scopesOf, declaresIn and hasChildScope in step with lookup and hasScope across index, change and removal", async () => {
      write("A.cs", "decl N.M U\ndecl P U\nscope N.M\n");
      write("B.cs", "decl N.M U partial\nscope N.M.Deep\n");
      const index = await trusted();
      expect([...(index.scopesOf("U") ?? new Map()).entries()].sort()).toEqual([["N.M", 2], ["P", 1]]);
      expect(index.declaresIn("N.M", "U")).toBe(true);
      expect(index.declaresIn("N", "U")).toBe(false);
      for (const [parent, name, full] of [["", "N", "N"], ["N", "M", "N.M"], ["N.M", "Deep", "N.M.Deep"], ["N", "Deep", "N.Deep"]]) {
        expect(index.hasChildScope(parent, name), full).toBe(index.hasScope(full));
      }
      expect(index.hasChildScope("N.M", "Deep")).toBe(true);
      const before = index.lookup("N.M", "U");
      expect(index.lookup("N.M", "U")).toBe(before);
      expect(before.map((site) => site.file)).toEqual([file("A.cs"), file("B.cs")]);

      write("B.cs", "decl Q U\n");
      await index.affectedBy(file("B.cs"));
      expect(index.lookup("N.M", "U").map((site) => site.file)).toEqual([file("A.cs")]);
      expect([...(index.scopesOf("U") ?? new Map()).entries()].sort()).toEqual([["N.M", 1], ["P", 1], ["Q", 1]]);
      expect(index.hasChildScope("N.M", "Deep")).toBe(false);
      expect(index.hasChildScope("N", "M")).toBe(true);

      fs.rmSync(path.join(root, "A.cs"));
      await index.affectedBy(file("A.cs"));
      expect([...(index.scopesOf("U") ?? new Map()).keys()]).toEqual(["Q"]);
      expect(index.declaresIn("N.M", "U")).toBe(false);
      expect(index.lookup("N.M", "U")).toEqual([]);
      expect(index.hasChildScope("", "N")).toBe(false);
    });
  });

  describe("scan", () => {
    it("scans once under concurrent callers and awaits prepare first", async () => {
      write("A.cs", "decl N A\n");
      const order: string[] = [];
      prepare.mockImplementation(() => {
        order.push("prepare");
        return Promise.resolve();
      });
      const extract = vi.fn((content: string, intern: (text: string) => string) => {
        order.push("extract");
        return lines.extract(content, intern);
      });
      const index = make({ extract });
      await Promise.all([index.ready(), index.ready(), index.ready()]);
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(extract).toHaveBeenCalledTimes(2);
      expect(order[0]).toBe("prepare");
      expect(index.lookup("N", "A").map((site) => site.file)).toEqual([file("A.cs")]);
    });

    it("resets the promise when the scan fails, so the next call scans again", async () => {
      prepare.mockRejectedValueOnce(new Error("no wasm"));
      const index = make();
      await expect(index.ready()).rejects.toThrow("no wasm");
      await expect(index.ready()).resolves.toBeUndefined();
      expect(prepare).toHaveBeenCalledTimes(2);
    });

    it("honours ignore rules, includes Foo.CS and excludes a .csproj", async () => {
      write(".gitignore", "ignored/\nobj/\n");
      write("ignored/I.cs", "decl N Ignored\n");
      write("obj/O.GlobalUsings.g.cs", "global G\n");
      write("node_modules/P/P.cs", "decl N Package\n");
      write("Foo.CS", "decl N Upper\n");
      write("App.csproj", "decl N Project\n");
      const index = make();
      await index.ready();
      expect(index.lookup("N", "Upper")).toHaveLength(1);
      for (const key of ["Ignored", "Package", "Project"]) expect(index.lookup("N", key)).toEqual([]);
      expect(index.workspaceWide()).toEqual([]);
    });

    it("skips and counts a file the reader rejects and one whose extraction throws, with one warning", async () => {
      write("Bad.cs", "throw\n");
      write("Big.cs", "decl N Big\n");
      write("Good.cs", "decl N Good\n");
      const real = new FileReader();
      const reader = { readFile: (target: string) => (target.endsWith("Big.cs") ? Promise.reject(new Error("too large")) : real.readFile(target)) };
      const index = make(lines, reader);
      await index.ready();
      expect(index.skippedFiles).toBe(2);
      expect(index.lookup("N", "Good")).toHaveLength(1);
      expect(index.lookup("N", "Big")).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("skipped 2 file");
    });

    it("records each skipped file with its reason, moves membershipRevision, and forgets it once it reads again (#960)", async () => {
      write("Bad.cs", "throw\n");
      write("Big.cs", "decl N Big\n");
      write("Slow.cs", "decl N Slow\n");
      const real = new FileReader();
      const failures = new Map<string, Error>([
        ["Big.cs", new SpiderError("too large", SpiderErrorCode.FILE_TOO_LARGE)],
        ["Slow.cs", new SpiderError("slow", SpiderErrorCode.TIMEOUT)],
      ]);
      const reader = { readFile: (target: string) => {
        const failure = failures.get(path.basename(target));
        return failure ? Promise.reject(failure) : real.readFile(target);
      } };
      const index = make(lines, reader);
      await index.ready();
      expect(Object.fromEntries(index.skippedSources())).toEqual({
        [file("Bad.cs")]: "parse error", [file("Big.cs")]: "too large", [file("Slow.cs")]: "timed out",
      });
      const before = index.membershipRevision;
      failures.delete("Big.cs");
      await index.affectedBy(file("Big.cs"));
      expect(index.skippedSources().has(file("Big.cs"))).toBe(false);
      expect(index.membershipRevision).toBeGreaterThan(before);
      // A refresh that fails again records the reason; the same reason twice moves nothing.
      failures.set("Big.cs", new SpiderError("too large", SpiderErrorCode.FILE_TOO_LARGE));
      await index.affectedBy(file("Big.cs"));
      expect(index.skippedSources().get(file("Big.cs"))).toBe("too large");
      const settled = index.membershipRevision;
      await index.affectedBy(file("Big.cs"));
      expect(index.membershipRevision).toBe(settled);
      fs.rmSync(path.join(root, "Slow.cs"));
      await index.affectedBy(file("Slow.cs"));
      expect(index.skippedSources().has(file("Slow.cs"))).toBe(false);
    });

    it("names the first skipped file relative to the root and without control characters, never by absolute path", async () => {
      // Windows refuses control characters in file names; U+202E is a legal format character there.
      const [odd, shown] = process.platform === "win32" ? ["\u202E", String.raw`\u{202E}`] : ["\u001B", String.raw`\u{1B}`];
      write(`Bad${odd}[31m.cs`, "throw\n");
      await make().ready();
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain(`first: Bad${shown}[31m.cs`);
      expect(message).not.toContain(root);
      expect(message).not.toContain(odd);
    });

    it("writes nothing into the workspace", async () => {
      write("A.cs", "decl N A\n");
      await make().ready();
      expect(fs.readdirSync(root).sort((a, b) => a.localeCompare(b))).toEqual(["A.cs", "zz-baseline.cs"]);
    });
  });

  describe("factsFor", () => {
    it("returns the entry for unchanged content and replaces it, bumping the revision, for changed content", async () => {
      write("A.cs", "decl N A\n");
      const index = make();
      await index.ready();
      const first = index.factsFor(file("A.cs"), "decl N A\n");
      const revision = index.revision;
      expect(index.factsFor(file("A.cs"), "decl N A\n")).toBe(first);
      expect(index.revision).toBe(revision);
      expect(index.factsFor(file("A.cs"), "decl N B\n")?.declares[0].key).toBe("B");
      expect(index.revision).toBeGreaterThan(revision);
      expect(index.lookup("N", "A")).toEqual([]);
      expect(index.lookup("N", "B")).toHaveLength(1);
    });

    it("rejects a path outside the root, in .git, ignored, or not a source file", async () => {
      write(".gitignore", "generated/\nobj/\n");
      const index = make();
      await index.ready();
      for (const rejected of [
        path.join(os.tmpdir(), "elsewhere", "X.cs"), file(".git/X.cs"), file("generated/X.cs"), file("obj/X.GlobalUsings.g.cs"),
        file("App.csproj"), file("node_modules/P/X.cs"),
      ]) {
        expect(index.factsFor(rejected, "global G\n"), rejected).toBeNull();
      }
      expect(index.workspaceWide()).toEqual([]);
    });

    it("AC13.1 maps Windows-style keys, drive case and separators, to one entry on every OS", () => {
      const index = new DeclarationIndex<TestFact>({
        root: String.raw`C:\Repo`, extractor: lines, reader: new FileReader(), prepare: () => Promise.resolve(), isSource: (name) => name.endsWith(".cs"),
      });
      index.factsFor(String.raw`C:\Repo\Models\User.cs`, "decl N User\n");
      index.factsFor("c:/Repo/Models/User.cs", "decl N User\nname x\n");
      expect(index.lookup("N", "User").map((site) => site.file)).toEqual(["c:/Repo/Models/User.cs"]);
    });

    it("interns every string it keeps: equal names share one pooled string", async () => {
      const index = make();
      await index.ready();
      const a = index.factsFor(file("a.cs"), "decl N Same\nname Shared\n");
      const b = index.factsFor(file("b.cs"), "decl N Same\nname Shared\n");
      expect(a?.names[0]).toBe(b?.names[0]);
      expect(index.intern("N")).toBe(index.intern("N"));
    });
  });

  describe("affectedBy", () => {
    it("returns every indexed file once after a scan, then trusts the index", async () => {
      write("A.cs", "name Foo\n");
      write("B.cs", "name Bar\n");
      const index = make();
      await index.ready();
      expect(await index.affectedBy(file("A.cs"))).toEqual([file("B.cs"), file("zz-baseline.cs")]);
      expect(await index.affectedBy(file("A.cs"))).toEqual([]);
    });

    it("reaches the files that write a name a new file declares, never the file itself", async () => {
      write("Uses.cs", "name User\n");
      write("Other.cs", "name Other\n");
      const index = await trusted();
      write("User.cs", "decl N User\nname User\n");
      expect(await index.affectedBy(file("User.cs"))).toEqual([file("Uses.cs")]);
    });

    it("reaches the writers of a name whose site changed from class to partial class", async () => {
      write("User.cs", "decl N User\n");
      write("Uses.cs", "name User\n");
      const index = await trusted();
      write("User.cs", "decl N User partial\n");
      expect(await index.affectedBy(file("User.cs"))).toEqual([file("Uses.cs")]);
    });

    it("reaches no file when a change leaves the declarations alone", async () => {
      write("User.cs", "decl N User\nname a\n");
      write("Uses.cs", "name User\n");
      const index = await trusted();
      write("User.cs", "decl N User\nname b\n");
      expect(await index.affectedBy(file("User.cs"))).toEqual([]);
    });

    it("adds only the last segment of a namespace that appeared: MyApp.Feature, not MyApp", async () => {
      write("Base.cs", "scope MyApp\n");
      write("WritesFeature.cs", "name Feature\n");
      write("WritesMyApp.cs", "name MyApp\n");
      const index = await trusted();
      write("Feature.cs", "scope MyApp.Feature\n");
      expect(await index.affectedBy(file("Feature.cs"))).toEqual([file("WritesFeature.cs")]);
    });

    it("reaches a file writing [Foo] when FooAttribute is declared", async () => {
      write("UsesFoo.cs", "name Foo\nname FooAttribute\n");
      write("Plain.cs", "name Foo\n");
      const index = await trusted();
      write("FooAttribute.cs", "decl N FooAttribute attribute\n");
      expect(await index.affectedBy(file("FooAttribute.cs"))).toEqual([file("UsesFoo.cs")]);
    });

    it("gives every file when a global fact changes", async () => {
      write("A.cs", "name A\n");
      const index = await trusted();
      write("Globals.cs", "global ns:System\n");
      expect(await index.affectedBy(file("Globals.cs"))).toEqual([file("A.cs"), file("zz-baseline.cs")]);
    });

    it("reaches a file that writes a global alias name when its target moves or is deleted (N1)", async () => {
      write("Globals.cs", "global alias:U alias=U ids=A,User\n");
      write("User.cs", "decl A User\n");
      write("F.cs", "name U\n");
      const index = await trusted();
      write("User.cs", "decl B User\n");
      expect(await index.affectedBy(file("User.cs"))).toEqual([file("F.cs")]);
      fs.rmSync(file("User.cs"));
      expect(await index.affectedBy(file("User.cs"))).toEqual([file("F.cs")]);
      expect(index.lookup("B", "User")).toEqual([]);
    });

    it("drops the entry of a case-only rename whichever event comes first", async () => {
      write("a.cs", "decl N Case\n");
      const index = await trusted();
      fs.renameSync(file("a.cs"), file("tmp.cs"));
      fs.renameSync(file("tmp.cs"), file("A.cs"));
      const present = new Set(fs.readdirSync(root));
      await index.affectedBy(file("A.cs"));
      await index.affectedBy(file("a.cs"));
      expect(present.has("A.cs") && !present.has("a.cs")).toBe(true);
      expect(index.lookup("N", "Case").map((site) => site.file)).toEqual([file("A.cs")]);
    });

    it("returns nothing and reads no directory for a rejected path", async () => {
      write(".gitignore", "obj/\n");
      const index = await trusted();
      const readdir = vi.spyOn(fsp, "readdir");
      const rejected = [path.join(os.tmpdir(), "elsewhere", "X.cs"), file(".git/X.cs"), file("obj/X.GlobalUsings.g.cs")];
      expect(await Promise.all(rejected.map((name) => index.affectedBy(name)))).toEqual([[], [], []]);
      expect(readdir).not.toHaveBeenCalled();
    });

    it("drops the entry of a file that cannot be read", async () => {
      write("Gone.cs", "decl N Gone\n");
      const index = await trusted();
      fs.writeFileSync(file("Gone.cs"), "throw\n");
      await index.affectedBy(file("Gone.cs"));
      expect(index.lookup("N", "Gone")).toEqual([]);
    });
  });

  describe("lookup", () => {
    it("lists every site of a name by file, with scopes known by their prefixes", async () => {
      write("B.cs", "decl N P partial\nscope X.Y\n");
      write("A.cs", "decl N P partial\n");
      const index = make();
      await index.ready();
      expect(index.lookup("N", "P").map((site) => [path.basename(site.file), site.partial])).toEqual([["A.cs", true], ["B.cs", true]]);
      expect(index.hasScope("X")).toBe(true);
      expect(index.hasScope("X.Y")).toBe(true);
      expect(index.hasScope("X.Z")).toBe(false);
    });
  });
});

describe("DeclarationIndex interning with the C# extractor", () => {
  it("keeps the retained heap of 200 files of 200 KB small", { timeout: 120_000 }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-intern-")));
    try {
      const filler = "// padding padding padding padding padding padding padding padding\n".repeat(3000);
      for (let i = 0; i < 200; i++) {
        fs.writeFileSync(path.join(root, `Type${i}.cs`), `namespace SomeVeryLongNamespace { public class SomeVeryLongTypeName${i} { } }\n${filler}`);
      }
      const factory = WasmParserFactory.getInstance();
      await factory.init(path.resolve("dist/wasm/tree-sitter.wasm"));
      const parser = await factory.getParser("c_sharp", path.resolve("dist/wasm/tree-sitter-c_sharp.wasm"));
      v8.setFlagsFromString("--expose-gc");
      const gc = vm.runInNewContext("gc") as () => void;
      gc();
      const before = process.memoryUsage().heapUsed;
      const index = createCSharpIndex({
        root, reader: new FileReader({ maxSize: 1024 * 1024 }), prepare: () => Promise.resolve(), isSource: (name) => name.endsWith(".cs"),
        parse: (content) => parser.parse(content),
      });
      await index.ready();
      gc();
      const growth = process.memoryUsage().heapUsed - before;
      expect(index.lookup("SomeVeryLongNamespace", "SomeVeryLongTypeName199")).toHaveLength(1);
      expect(growth).toBeLessThan(10 * 1024 * 1024);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
