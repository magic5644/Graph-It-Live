import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PythonParser } from "@/analyzer/languages/PythonParser";
import { stemOf, ReportReads } from "@/analyzer/utils/ReportReads";
import { normalizePath } from "@/shared/path";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "graph-it-reads-")));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("ReportReads.stemsIn", () => {
  it("lists files and folders up to their first dot, whatever their case or accents, once per report", () => {
    for (const file of ["User.service.ts", ".env", "e\u0301t\u00e9.ts"]) fs.writeFileSync(path.join(root, file), "");
    fs.mkdirSync(path.join(root, "Lib"));
    const reads = new ReportReads();

    const names = reads.stemsIn(root);
    expect(["user.service", "USER", ".env", "\u00e9t\u00e9.js", "lib"].filter((name) => !names?.has(stemOf(name)))).toEqual([]);
    expect(names?.has(stemOf("gone"))).toBe(false);
    fs.rmSync(path.join(root, "Lib"), { recursive: true });
    expect(reads.stemsIn(root)).toBe(names);
    expect(new ReportReads().stemsIn(root)?.has("lib")).toBe(false);
  });

  it("has no name for a missing folder or a file, and cannot tell after another error", () => {
    fs.writeFileSync(path.join(root, "a.ts"), "");
    const reads = new ReportReads();
    expect(reads.stemsIn(path.join(root, "gone"))?.size).toBe(0);
    expect(reads.stemsIn(path.join(root, "a.ts"))?.size).toBe(0);
    expect(reads.stemsIn(`${root}\0`)).toBeNull();
  });
});

describe("ReportReads.once", () => {
  it("keeps the first answer to a key, null and undefined included", () => {
    const reads = new ReportReads();
    const compute = vi.fn(() => null);
    expect([reads.once("a", compute), reads.once("a", compute)]).toEqual([null, null]);
    expect(compute).toHaveBeenCalledTimes(1);
    const nothing = vi.fn(() => undefined);
    reads.once("b", nothing);
    reads.once("b", nothing);
    expect(nothing).toHaveBeenCalledTimes(1);
  });
});

describe("PythonParser.localTargetOf", () => {
  it("looks for each package once per report", async () => {
    const init = path.join(root, "pkg/__init__.py");
    fs.mkdirSync(path.join(root, "pkg"));
    fs.mkdirSync(path.join(root, "app/sub"), { recursive: true });
    fs.writeFileSync(init, "");
    const parser = new PythonParser(root, process.cwd());
    const reads = new ReportReads();
    const gen = normalizePath(path.join(root, "pkg/gen"));

    expect(await parser.localTargetOf(path.join(root, "app/a.py"), "pkg.gen", reads)).toBe(gen);
    fs.rmSync(init);
    expect(await parser.localTargetOf(path.join(root, "app/b.py"), "pkg.gen", reads)).toBe(gen);
    expect(await parser.localTargetOf(path.join(root, "app/sub/c.py"), "pkg.gen", reads)).toBe(gen);
    expect(await parser.localTargetOf(path.join(root, "app/a.py"), "pkg.gen")).toBeNull();
  });
});
