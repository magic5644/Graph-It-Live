import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe as suite, expect, it } from "vitest";
// @ts-expect-error untyped repository script
import { describe, jsonDiff, parseOptions } from "../../scripts/qa-compare.mjs";

suite("jsonDiff", () => {
  it("is empty for equal outputs, volatile timing fields left out", () => {
    expect(jsonDiff({ a: [1, { b: "x" }], analysisTimeMs: 5, indexedAt: "t1" }, { a: [1, { b: "x" }], analysisTimeMs: 9, indexedAt: "t2" })).toEqual([]);
  });

  it("names each differing path with both values, missing keys and length changes", () => {
    expect(jsonDiff({ files: [{ exports: 0 }], extra: true }, { files: [{ exports: 3 }] })).toEqual(["$.files[0].exports (0 vs 3)", "$.extra (true vs undefined)"]);
    expect(jsonDiff({ list: [1, 2] }, { list: [1] })).toEqual(["$.list.length (2 vs 1)"]);
    expect(jsonDiff({ v: { a: 1 } }, { v: [1] })).toEqual(["$.v (object vs array)"]);
  });
});

suite("describe", () => {
  it("says identical, lists the first 20 differences, or why it cannot compare", () => {
    expect(describe("check", { json: { a: 1 } }, { json: { a: 1 } })).toBe("check: identical");
    const many = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`k${i}`, i]));
    const line = describe("check", { json: many }, { json: {} });
    expect(line).toMatch(/^check: 25 difference\(s\): \$\.k0 \(0 vs undefined\)/);
    expect(line).toMatch(/\(\+5 more\)$/);
    expect(describe("init", { error: "exit 1: boom" }, { json: {} })).toBe("init: cannot compare (exit 1: boom)");
  });
});

suite("parseOptions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-compare-"));
  const cli = path.join(dir, "graph-it.js");
  fs.writeFileSync(cli, "");

  it("needs --main, a value after each option and at least one existing workspace", () => {
    expect(() => parseOptions([dir])).toThrow("--main");
    expect(() => parseOptions(["--main", "--branch", cli, dir])).toThrow("--main needs a path");
    expect(() => parseOptions(["--main", cli])).toThrow("at least one workspace");
    expect(() => parseOptions(["--main", cli, "--branch", cli, path.join(dir, "absent")])).toThrow("Not found");
  });

  it("resolves the builds and the workspaces", () => {
    expect(parseOptions(["--main", cli, "--branch", cli, dir])).toEqual({ main: cli, branch: cli, workspaces: [dir] });
  });
});
