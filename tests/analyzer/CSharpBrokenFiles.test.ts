import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { ReverseIndexManager } from "@/analyzer/ReverseIndexManager";
import { Spider } from "@/analyzer/Spider";
import { describeSkippedFiles, MAX_REPORTED_FILES, relativeSkippedFiles, skippedFilesField, skipReason, MISSING_FILE, visibleText } from "@/analyzer/utils/skippedFiles";
import { copyFixture, forwardEdges, removeCopies, writeFiles } from "./csharpHarness";

/** Broken and empty C# workspaces (#886 S18): tolerant parse, skipped files named, nothing silent. */
const BINARY = "MZ\0\0\0ÿ￾\0\0garbage";
const WORKER = path.resolve(__dirname, "../../dist/indexerWorker.js");

let spider: Spider | undefined;
afterEach(async () => {
  await spider?.dispose();
  spider = undefined;
  removeCopies();
});

async function open(root: string): Promise<Spider> {
  spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  await spider.buildFullIndex();
  return spider;
}

describe("C# files that do not parse or read", { timeout: 60_000 }, () => {
  it("AC18.4 a syntax error is parsed tolerantly: the uses before and after the error still give edges", async () => {
    const root = copyFixture("broken");
    const edges = await forwardEdges(await open(root), root);
    expect(edges).toEqual(expect.arrayContaining(["Syn.cs -> B.cs [App.B1]", "Syn.cs -> C.cs [App.C1]"]));
    expect((await open(root)).getSkippedFiles()).toEqual([]);
  });

  it("AC18.5 a binary .cs file is skipped and named, the other files are still graphed", async () => {
    const root = copyFixture("broken");
    writeFiles(root, { "Bin.cs": BINARY });
    const instance = await open(root);

    expect(instance.getSkippedFiles()).toEqual([{ file: "Bin.cs", reason: "binary (NUL bytes)" }]);
    expect(instance.getCacheStats().reverseIndexStats?.indexedFiles).toBe(5); // four .cs files and the .csproj
    expect(await forwardEdges(instance, root)).toEqual(expect.arrayContaining(["A.cs -> B.cs [App.B1]"]));
    await expect(instance.analyze(path.join(root, "Bin.cs"))).rejects.toThrow(/binary/);
  });

  it("AC18.5 an unreadable file is skipped with its reason, and a fixed file leaves the list on the next re-index", async () => {
    const root = copyFixture("broken");
    const bin = path.join(root, "Bin.cs");
    writeFiles(root, { "Bin.cs": BINARY });
    const instance = await open(root);
    expect(instance.getSkippedFiles().map((item) => item.file)).toEqual(["Bin.cs"]);

    fs.writeFileSync(bin, "namespace App;\npublic class Bin { B1 b; }\n");
    await instance.reindexStaleFiles([bin]);
    expect(instance.getSkippedFiles()).toEqual([]);

    fs.writeFileSync(bin, BINARY);
    await instance.reindexStaleFiles([bin]);
    expect(instance.getSkippedFiles().map((item) => item.file)).toEqual(["Bin.cs"]);

    fs.rmSync(bin);
    instance.handleFileDeleted(bin);
    await instance.reindexStaleFiles([], undefined, [bin]);
    expect(instance.getSkippedFiles()).toEqual([]);
  });

  it("AC18.5 a binary file created after the scan is skipped and named by the watcher path, and leaves the list once fixed", async () => {
    const root = copyFixture("broken");
    const instance = await open(root);
    const bin = path.join(root, "Late.cs");

    writeFiles(root, { "Late.cs": BINARY });
    await instance.reanalyzeDependentsOf(bin, "create");
    expect(instance.getSkippedFiles().map((item) => item.file)).toEqual(["Late.cs"]);

    writeFiles(root, { "Late.cs": "namespace App;\npublic class Late { B1 b; }\n" });
    await instance.reanalyzeDependentsOf(bin, "change");
    expect(instance.getSkippedFiles()).toEqual([]);
  });

  it("AC18.5 the worker build reports the skipped file as the in-process build does", async () => {
    const root = copyFixture("broken");
    writeFiles(root, { "Bin.cs": BINARY });
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });

    await spider.buildFullIndexInWorker(WORKER);

    expect(spider.getSkippedFiles().map((item) => item.file)).toEqual(["Bin.cs"]);
    expect(spider.getCacheStats().reverseIndexStats?.indexedFiles).toBe(5); // four .cs files and the .csproj
  });

  it("AC20.2 a .cs file outside the workspace has no edge, even when it names a type the workspace declares", async () => {
    const root = copyFixture("broken");
    const outside = copyFixture("broken");
    writeFiles(outside, { "Elsewhere.cs": "namespace App;\npublic class Elsewhere { B1 b; }\n" });
    const instance = await open(root);

    expect(await instance.analyze(path.join(outside, "Elsewhere.cs"))).toEqual([]);
    expect(await instance.analyze(path.join(root, "A.cs"))).toHaveLength(1);
  });

  it("a file deleted since the index was built is forgotten by a re-index, a re-analysis and the index pass, never listed as unreadable", async () => {
    const root = copyFixture("broken");
    writeFiles(root, { "Bin.cs": BINARY, "Gone.cs": "namespace App;\npublic class Gone { B1 b; }\n", "Gone2.cs": "namespace App;\npublic class Gone2 { B1 b; }\n" });
    const instance = await open(root);
    const [gone, gone2] = [path.join(root, "Gone.cs"), path.join(root, "Gone2.cs")];
    expect(await forwardEdges(instance, root)).toEqual(expect.arrayContaining(["Gone.cs -> B.cs [App.B1]"]));

    fs.rmSync(gone);
    await instance.reindexStaleFiles([gone]);
    expect(instance.getSkippedFiles().map((item) => item.file)).toEqual(["Bin.cs"]);
    expect(await forwardEdges(instance, root)).not.toEqual(expect.arrayContaining([expect.stringContaining("Gone.cs ->")]));

    fs.rmSync(gone2);
    await expect(instance.reanalyzeFile(gone2)).resolves.toBeNull();
    expect(instance.getSkippedFiles().map((item) => item.file)).toEqual(["Bin.cs"]);
    // The binary file that exists stays listed, by every route.
    await expect(instance.reanalyzeFile(path.join(root, "Bin.cs"))).resolves.toBeNull();
    expect(instance.getSkippedFiles()).toEqual([{ file: "Bin.cs", reason: "binary (NUL bytes)" }]);
  });

  it("a file that vanishes while the index is built is forgotten, not listed", async () => {
    const root = copyFixture("broken");
    const vanishing = path.join(root, "Vanish.cs");
    writeFiles(root, { "Vanish.cs": "namespace App;\npublic class Vanish { }\n" });
    const original = CSharpParser.prototype.parseImports;
    vi.spyOn(CSharpParser.prototype, "parseImports").mockImplementation(async function (this: CSharpParser, file: string) {
      if (!file.endsWith("Vanish.cs")) return original.call(this, file);
      fs.rmSync(vanishing);
      return original.call(this, file);
    });
    const instance = await open(root);
    expect(instance.getSkippedFiles()).toEqual([]);
    vi.restoreAllMocks();
  });

  it("AC18.6 a workspace with .cs files and no declared type has no edge and no skipped file", async () => {
    const root = copyFixture("no-declarations");
    const instance = await open(root);
    expect(await forwardEdges(instance, root)).toEqual([]);
    expect(instance.getSkippedFiles()).toEqual([]);
    expect(instance.getCacheStats().reverseIndexStats?.indexedFiles).toBe(3);
  });
});

describe("skipped files report", () => {
  it("ReverseIndexManager records, sorts, drops a file when it is re-analysed, and forgets on clear", () => {
    const manager = new ReverseIndexManager("/repo");
    manager.recordSkipped("/repo/b.cs", "binary");
    manager.recordSkipped("/repo/A.cs", "unreadable");
    expect(manager.getSkippedFiles().map((item) => item.file)).toEqual(["/repo/A.cs", "/repo/b.cs"]);
    manager.removeDependenciesFromSource("/repo/b.cs");
    expect(manager.getSkippedFiles().map((item) => item.file)).toEqual(["/repo/A.cs"]);
    manager.clear();
    expect(manager.getSkippedFiles()).toEqual([]);
    manager.recordSkipped("/repo/c.cs", "x");
    manager.disable();
    expect(manager.getSkippedFiles()).toEqual([]);
  });

  it("skipReason says a file is missing only when ENOENT and the file is really gone; ReverseIndexManager forgets it, worker path included", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    expect(skipReason(enoent, path.join(__dirname, "does-not-exist.cs"))).toBe(MISSING_FILE);
    expect(skipReason(enoent, __filename)).toBe("unreadable");
    const manager = new ReverseIndexManager("/repo");
    manager.recordSkipped("/repo/a.cs", "unreadable");
    manager.recordSkipped("/repo/a.cs", MISSING_FILE);
    manager.recordSkipped("/repo/never.cs", MISSING_FILE);
    expect(manager.getSkippedFiles()).toEqual([]);
  });

  it("skipReason names a limit error about nesting 'nested too deep', any other limit 'limit exceeded'", () => {
    const limit = (message: string) => new SpiderError(message, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    expect(skipReason(limit("TypeScript source nested too deep (more than 256 levels of brackets)"), __filename)).toBe("nested too deep");
    expect(skipReason(limit("C# analysis limit exceeded: members"), __filename)).toBe("limit exceeded");
  });

  it("skipReason keeps a dangling symlink listed: only a path with no entry at all is missing", (ctx) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-dangling-"));
    try {
      const link = path.join(dir, "Link.cs");
      try {
        fs.symlinkSync(path.join(dir, "nowhere.cs"), link);
      } catch (error) {
        // Windows without symlink rights (no Developer Mode, no admin) refuses to create one.
        if ((error as NodeJS.ErrnoException).code === "EPERM") ctx.skip();
        throw error;
      }
      const enoent = Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
      expect(skipReason(enoent, link)).toBe("unreadable");
      expect(skipReason(enoent, path.join(dir, "absent.cs"))).toBe(MISSING_FILE);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("describeSkippedFiles names at most five files, relative, and is null when none", () => {
    expect(describeSkippedFiles([])).toBeNull();
    expect(describeSkippedFiles([{ file: "a.cs", reason: "binary" }])).toBe("1 file skipped, unreadable or binary: a.cs (binary). The other files are still indexed.");
    const many = Array.from({ length: 7 }, (_, index) => ({ file: `f${index}.cs`, reason: "r" }));
    expect(describeSkippedFiles(many)).toContain("f4.cs (r), and 2 more.");
    expect(describeSkippedFiles(many)).not.toContain("f5.cs");
    expect(relativeSkippedFiles([{ file: path.join("/repo", "Models", "a.cs"), reason: "parse error" }], "/repo")).toEqual([{ file: "Models/a.cs", reason: "parse error" }]);
  });

  it("writes control, format and line-separator characters of a file name visibly, once at the source", () => {
    const hostile = "dir/\u001B]8;;http:x\u0007a\n::error::boom\u202Eb\u2028c.cs";
    const [entry] = relativeSkippedFiles([{ file: path.join("/repo", hostile), reason: "unreadable" }], "/repo");
    expect(entry.file).toBe(String.raw`dir/\u{1B}]8;;http:x\u{7}a\u{A}::error::boom\u{202E}b\u{2028}c.cs`);
    // eslint-disable-next-line no-control-regex
    expect(entry.file).not.toMatch(/[\u0000-\u001F\u007F\u2028\u2029\u202E]/);
    expect(describeSkippedFiles([entry])).not.toContain("\n");
    expect(visibleText("plain é 日本.cs")).toBe("plain é 日本.cs");
  });

  it("reports a reason from a fixed vocabulary, never an error message with a path", () => {
    const denied = Object.assign(new Error("EACCES: permission denied, open '/home/me/secret/A.cs'"), { code: "EACCES" });
    expect(skipReason(denied, __filename)).toBe("unreadable");
    expect(skipReason(new SpiderError("x is binary (NUL bytes), not C# source", SpiderErrorCode.PARSE_ERROR), __filename)).toBe("binary (NUL bytes)");
    expect(skipReason(new SpiderError("bad /home/me/A.ts", SpiderErrorCode.PARSE_ERROR), __filename)).toBe("parse error");
    expect(skipReason(new SpiderError("/home/me/big.ts", SpiderErrorCode.FILE_TOO_LARGE), __filename)).toBe("too large");
    expect(skipReason("a string with /home/me", __filename)).toBe("unreadable");
    for (const error of [denied, new Error("/abs/path"), "/abs"]) expect(skipReason(error, __filename)).not.toContain("/");
  });

  it("replaces a reason outside the vocabulary (an older cache) with unreadable", () => {
    const [entry] = relativeSkippedFiles([{ file: "/repo/a.cs", reason: "EACCES: open '/home/me/a.cs'" }], "/repo");
    expect(entry.reason).toBe("unreadable");
  });

  it("caps the files of an index status at 50, keeps the total count and says how many more", () => {
    const many = Array.from({ length: MAX_REPORTED_FILES + 25 }, (_, index) => ({ file: `f${index}.cs`, reason: "unreadable" }));
    const { skippedFiles } = skippedFilesField(many);
    expect(skippedFiles?.files).toHaveLength(MAX_REPORTED_FILES);
    expect(skippedFiles?.count).toBe(75);
    expect(skippedFiles?.warning).toContain("75 files skipped");
    expect(skippedFiles?.warning).toContain("and 70 more");
    expect(skippedFilesField(many.slice(0, 3)).skippedFiles?.files).toHaveLength(3);
    expect(skippedFilesField([])).toEqual({});
  });
});
