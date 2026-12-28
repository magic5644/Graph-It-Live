import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  closestFileNames,
  closestNames,
  closestPathsHint,
  symbolNotFoundMessage,
} from "../../../src/analyzer/utils/SymbolLookup";
import { checkSymbolInFile } from "../../../src/analyzer/utils/symbolCheck";
import { SpiderError, SpiderErrorCode, type SymbolInfo } from "../../../src/analyzer/types";

const symbol = (name: string): SymbolInfo => ({
  name,
  kind: "Function",
  line: 1,
  isExported: true,
  id: `/ws/a.ts:${name}`,
  category: "function",
});

const spiderWith = (names: string[]) => ({
  getSymbolGraph: vi.fn(async () => ({ symbols: names.map(symbol) })),
});

describe("checkSymbolInFile", () => {
  it("finds a declared symbol", async () => {
    await expect(checkSymbolInFile(spiderWith(["greet", "Options"]), "/ws/a.ts", "greet")).resolves.toEqual({
      status: "found",
    });
  });

  it("finds a method by its full or member name", async () => {
    const spider = spiderWith(["Greeter", "Greeter.hello"]);
    await expect(checkSymbolInFile(spider, "/ws/a.ts", "Greeter.hello")).resolves.toEqual({ status: "found" });
    await expect(checkSymbolInFile(spider, "/ws/a.ts", "hello")).resolves.toEqual({ status: "found" });
  });

  it("does not match a name that only ends with the requested text", async () => {
    const result = await checkSymbolInFile(spiderWith(["sayHello"]), "/ws/a.ts", "Hello");
    expect(result.status).toBe("missing");
  });

  it("reports a missing symbol with close matches", async () => {
    const result = await checkSymbolInFile(spiderWith(["greet", "greeting", "farewell"]), "/ws/a.ts", "gret");
    expect(result).toEqual({ status: "missing", suggestions: ["greet"] });
  });

  it("is case-sensitive for the match but not for suggestions", async () => {
    const result = await checkSymbolInFile(spiderWith(["Greet"]), "/ws/a.ts", "greet");
    expect(result).toEqual({ status: "missing", suggestions: ["Greet"] });
  });

  it("cannot verify a file without listed symbols", async () => {
    await expect(checkSymbolInFile(spiderWith([]), "/ws/a.go", "Main")).resolves.toEqual({ status: "unverified" });
  });

  it("cannot verify a file whose symbols fail to load", async () => {
    const spider = { getSymbolGraph: vi.fn(async () => { throw new Error("parse error"); }) };
    await expect(checkSymbolInFile(spider, "/ws/a.ts", "x")).resolves.toEqual({ status: "unverified" });
  });
});

describe("checkSymbolInFile on a refused file", () => {
  it("rethrows an ANALYSIS_LIMIT_EXCEEDED refusal instead of reporting unverified", async () => {
    const refusal = new SpiderError("TypeScript source nested too deep", SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    const spider = { getSymbolGraph: vi.fn(async () => { throw refusal; }) };
    await expect(checkSymbolInFile(spider, "/ws/a.ts", "x")).rejects.toBe(refusal);
  });

  it("still reports unverified for a recoverable SpiderError", async () => {
    const spider = { getSymbolGraph: vi.fn(async () => { throw new SpiderError("bad", SpiderErrorCode.PARSE_ERROR); }) };
    await expect(checkSymbolInFile(spider, "/ws/a.ts", "x")).resolves.toEqual({ status: "unverified" });
  });
});

describe("symbolNotFoundMessage control characters", () => {
  it("writes ESC and a bidi override of the symbol name visibly", () => {
    const message = symbolNotFoundMessage("a\u001Bb\u202Ec", "a.ts", []);
    expect(message).toContain(String.raw`'a\u{1B}b\u{202E}c'`);
    expect(message).not.toMatch(/[\u001B\u202E]/);
  });
});

describe("closestNames", () => {
  it("orders by distance, then name, and caps the list", () => {
    expect(closestNames(["abcd", "abce", "abcf", "abc", "zzzz"], "abc", 3)).toEqual(["abc", "abcd", "abce"]);
  });

  it("allows more edits for longer names", () => {
    expect(closestNames(["executeGetImpactAnalysis"], "executeGetImpactAnalysys")).toEqual(["executeGetImpactAnalysis"]);
    expect(closestNames(["completelyDifferentName"], "executeGetImpactAnalysis")).toEqual([]);
  });

  it("returns nothing for an empty list", () => {
    expect(closestNames([], "anything")).toEqual([]);
  });
});

describe("closestFileNames (#803)", () => {
  it("rejects a short name that only shares the extension", () => {
    expect(closestFileNames(["COM.json"], "flow.json")).toEqual([]);
  });

  it("tolerates one edit on a short base name, a swap included", () => {
    expect(closestFileNames(["flow.json", "COM.json"], "flw.json")).toEqual(["flow.json"]);
    expect(closestFileNames(["flow.json"], "flwo.json")).toEqual(["flow.json"]);
    expect(closestFileNames(["flow.json"], "fl.json")).toEqual([]);
  });

  it("suggests only files with the same extension, ignoring its case", () => {
    expect(closestFileNames(["utils.js", "util.ts"], "utils.ts")).toEqual(["util.ts"]);
    expect(closestFileNames(["util.TS"], "utils.ts")).toEqual(["util.TS"]);
  });

  it("still suggests a name that differs only in case", () => {
    expect(closestFileNames(["README.md"], "Readme.md")).toEqual(["README.md"]);
  });

  it("allows more edits for a longer base name", () => {
    expect(closestFileNames(["SymbolLookup.ts"], "SymbloLokup.ts")).toEqual(["SymbolLookup.ts"]);
    expect(closestFileNames(["ArchitectureExplorer.ts"], "SymbolLookup.ts")).toEqual([]);
  });

  it("compares names without an extension together", () => {
    expect(closestFileNames(["Makefile", "Makefile.am"], "Makefle")).toEqual(["Makefile"]);
  });

  it("measures a workspace-relative path without its extension", () => {
    expect(closestFileNames(["src/flow.ts", "src/com.ts"], "scr/flow.ts")).toEqual(["src/flow.ts"]);
    expect(closestFileNames(["a/b/com.ts"], "a/b/flow.ts")).toEqual([]);
  });

  it("caps the list at three, closest first", () => {
    expect(closestFileNames(["abcd.ts", "abce.ts", "abcf.ts", "abc.ts", "abcg.ts"], "abc.ts")).toEqual(["abc.ts", "abcd.ts", "abce.ts"]);
  });
});

describe("closestPathsHint (#803)", () => {
  const workspace = (files: string[]): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "closest-hint-"));
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), "");
    }
    return root;
  };

  it("gives no hint when only unrelated files share the extension", () => {
    const root = workspace(["a/b/2023/COM.json", "a/b/2024/COM.json", "COM.json"]);
    expect(closestPathsHint(path.join(root, "flow.json"), root)).toBe("");
  });

  it("suggests the close file in the same folder", () => {
    const root = workspace(["flow.json", "COM.json"]);
    expect(closestPathsHint(path.join(root, "flw.json"), root)).toBe(" Did you mean: flow.json?");
  });

  it("finds a moved file in another folder (#801)", () => {
    const root = workspace(["docs/flow.json", "other/COM.json"]);
    expect(closestPathsHint(path.join(root, "specs", "flow.json"), root)).toBe(" Did you mean: docs/flow.json?");
  });

  it("suggests the same extension only", () => {
    const root = workspace(["src/utils.js", "src/util.ts"]);
    expect(closestPathsHint(path.join(root, "src", "utils.ts"), root)).toBe(" Did you mean: src/util.ts?");
  });

  it("suggests a name that differs only in case", () => {
    const root = workspace(["README.md"]);
    expect(closestPathsHint(path.join(root, "Readme.md"), root)).toBe(" Did you mean: README.md?");
  });
});

describe("symbolNotFoundMessage", () => {
  it("lists suggestions", () => {
    expect(symbolNotFoundMessage("gret", "src/a.ts", ["greet"])).toBe(
      "Symbol 'gret' not found in src/a.ts. Did you mean: greet?",
    );
  });

  it("writes control characters of a suggested name visibly (sec127 N1)", () => {
    const message = symbolNotFoundMessage("gret", "src/a.ts", ["gre\u001Bet", "gr\u202Eeet"]);
    expect(message).toContain(String.raw`Did you mean: gre\u{1B}et, gr\u{202E}eet?`);
    expect(message).not.toMatch(/[\u001B\u202E]/);
  });

  it("says when nothing is close", () => {
    expect(symbolNotFoundMessage("zzz", "src/a.ts", [])).toBe(
      "Symbol 'zzz' not found in src/a.ts. No symbol with a similar name is declared in this file.",
    );
  });
});

describe("checkSymbolInFile reads the file for a name the symbol graph does not list (#995)", () => {
  const check = async (fileName: string, content: string, listed: string[], symbolName: string) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "symbol-lookup-"));
    try {
      const filePath = path.join(root, fileName);
      fs.writeFileSync(filePath, content);
      return await checkSymbolInFile(spiderWith(listed), filePath, symbolName);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  it.each([
    ["a Python constant", "c.py", "LIMIT = 3\n", [], "LIMIT"],
    ["a TypeScript default export", "d.ts", "export default () => 1;\n", [], "default"],
    ["a named re-export beside a declaration", "r.ts", "export { a } from './a';\nexport const b = 1;\n", ["b"], "a"],
    ["a nested function", "n.ts", "export function outer() { function inner() {} }\n", ["outer"], "inner"],
    ["a class member by its full name", "b.py", "class Box:\n    def open(self): pass\n", ["Box"], "Box.open"],
    ["a Go constant", "m.go", "package m\nconst Max = 1\n", [], "Max"],
    ["a Java field", "Shop.java", "class Shop { static final int MAX = 1; }\n", [], "MAX"],
    ["a GraphQL enum value", "s.graphql", "enum Color { RED }\n", [], "RED"],
    ["a name with a combining mark", "u.py", "cafe\u0301 = 1\n", [], "cafe\u0301"],
    ["a name behind a star re-export", "star.ts", "export * from './a';\n", [], "anything"],
    ["a CommonJS forwarding export", "cj.js", "if (x) module.exports = require('./a');\n", [], "anything"],
    ["a CommonJS default export", "v.js", "module.exports = 1;\n", [], "default"],
    ["a TypeScript export assignment", "e.ts", "const a = 1;\nexport = a;\n", ["a"], "default"],
    ["a Vue default export", "C.vue", "<script setup></script>\n", [], "default"],
  ])("does not refuse %s", async (_case, fileName, content, listed, symbolName) => {
    await expect(check(fileName, content, listed, symbolName)).resolves.toEqual({ status: "unverified" });
  });

  it.each([
    ["Go", "m.go", "package m\nfunc helper() {}\n", [], "nope"],
    ["a truncated Go name", "m.go", "package m\nfunc helper() {}\n", [], "help"],
    ["Java", "Shop.java", "class Shop { void total() {} }\n", [], "nope"],
    ["GraphQL", "s.graphql", "type Query { a: Int }\n", [], "nope"],
    ["an empty file", "empty.ts", "", [], "nope"],
    ["a named re-export only file", "r.ts", "export { a } from './a';\n", [], "nope"],
    ["a CommonJS object export", "v.js", "module.exports = { a: 1 };\n", [], "nope"],
  ])("refuses an unknown name in %s", async (_case, fileName, content, listed, symbolName) => {
    await expect(check(fileName, content, listed, symbolName)).resolves.toMatchObject({ status: "missing" });
  });
});
