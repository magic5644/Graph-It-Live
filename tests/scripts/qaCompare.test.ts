import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe as suite, expect, it, vi } from "vitest";
// @ts-expect-error untyped repository script
import { compareColdWarm, describe, describeDelta, edgeDelta, edgesByKind, jsonDiff, main, parseOptions, reusedCache } from "../../scripts/qa-compare.mjs";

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
    expect(() => parseOptions(["--main", cli, "--base", "--branch", cli])).toThrow("--base needs a Git ref");
    expect(() => parseOptions(["--main", cli])).toThrow("at least one workspace");
    expect(() => parseOptions(["--main", cli, "--branch", cli, path.join(dir, "absent")])).toThrow("Not found");
  });

  it("resolves the builds and the workspaces", () => {
    expect(parseOptions(["--main", cli, "--branch", cli, dir])).toEqual({ main: cli, branch: cli, delta: undefined, base: undefined, workspaces: [dir] });
    expect(parseOptions(["--main", cli, "--base", "main", dir])).toMatchObject({ base: "main", workspaces: [dir] });
  });

  it("takes --delta as a file, not a workspace, in an existing folder", () => {
    const file = path.join(dir, "delta.json");
    expect(parseOptions(["--main", cli, "--delta", file, "--branch", cli, dir])).toEqual({ main: cli, branch: cli, delta: file, workspaces: [dir] });
    expect(() => parseOptions(["--main", cli, "--branch", cli, "--delta", path.join(dir, "absent", "d.json"), dir])).toThrow("Not found");
    expect(() => parseOptions(["--main", cli, "--branch", cli, dir, "--delta"])).toThrow("--delta needs a path");
  });
});

const files = (...pairs: string[][]) => ({ edgeCount: pairs.length, edges: pairs.map(([sourceRelative, targetRelative]) => ({ sourceRelative, targetRelative, line: 1 })) });
const units = (...edges: string[][]) => ({ unitEdges: edges.map(([from, to, kind]) => ({ from, to, kind, fileEdgeCount: 1 })) });

suite("edgesByKind", () => {
  it("keys file edges as import and unit edges by their kind, lines ignored", () => {
    const kinds = edgesByKind({ edgeCount: 2, edges: [{ sourceRelative: "a.ts", targetRelative: "b.ts", line: 1 }, { sourceRelative: "a.ts", targetRelative: "b.ts", line: 9 }] }, units(["api", "core", "down"], ["core", "api", "upward"]));
    expect([...kinds.entries()].map(([kind, set]) => [kind, [...set]])).toEqual([["import", ["a.ts -> b.ts"]], ["unit:down", ["api -> core"]], ["unit:upward", ["core -> api"]]]);
  });

  it("is empty for a workspace without edges", () => {
    expect(edgesByKind(files(), units()).size).toBe(0);
  });

  it("refuses missing or truncated edges instead of reporting them lost", () => {
    expect(() => edgesByKind({ edgeCount: 3, edges: [] }, units())).toThrow("truncated");
    expect(() => edgesByKind({ edgeCount: 0 }, units())).toThrow("edges missing");
    expect(() => edgesByKind(files(), {})).toThrow("unitEdges missing");
  });

  it("refuses a workspace without source files instead of an empty delta", () => {
    expect(() => edgesByKind({ ...files(), scannedFiles: 0 }, units())).toThrow("no source file");
  });
});

suite("edgeDelta", () => {
  it("lists added and lost edges per kind, sorted, unchanged kinds left out", () => {
    const before = edgesByKind(files(["a", "b"], ["a", "c"]), units(["x", "y", "down"], ["p", "q", "down"]));
    const after = edgesByKind(files(["a", "c"], ["z", "b"], ["a", "d"]), units(["x", "y", "upward"], ["p", "q", "down"]));
    expect(edgeDelta(before, after)).toEqual([
      { kind: "import", added: ["a -> d", "z -> b"], lost: ["a -> b"] },
      { kind: "unit:down", added: [], lost: ["x -> y"] },
      { kind: "unit:upward", added: ["x -> y"], lost: [] },
    ]);
  });

  it("is empty when nothing changed, and for two empty graphs", () => {
    const graph = edgesByKind(files(["a", "b"]), units(["x", "y", "down"]));
    expect(edgeDelta(graph, graph)).toEqual([]);
    expect(edgeDelta(new Map(), new Map())).toEqual([]);
  });
});

suite("describeDelta", () => {
  it("says explicitly when no edge changed", () => {
    expect(describeDelta("edges", [])).toEqual(["edges: no edge added or lost"]);
  });

  it("prints one line per kind with counts and the first 20 edges of each sign", () => {
    const added = Array.from({ length: 22 }, (_, i) => `a${String(i).padStart(2, "0")} -> b`);
    const [line, other] = describeDelta("edges", [{ kind: "import", added, lost: ["x -> y"] }, { kind: "unit:cycle", added: [], lost: ["p -> q"] }]);
    expect(line).toMatch(/^edges import: \+22 -1: \+ a00 -> b, /);
    expect(line).toContain("+ a19 -> b, (+2 more), - x -> y");
    expect(line).not.toContain("a20");
    expect(other).toBe("edges unit:cycle: +0 -1: - p -> q");
  });
});

suite("main", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-compare-main-"));
  const savedReviews = path.join(dir, ".graph-it/cache/review");
  // A fake build: prints the JSON of its fixture file for the command it gets (architecture, units, check, init).
  const build = (name: string, outputs: Record<string, unknown>) => {
    const file = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(file, `const o = ${JSON.stringify(outputs)}; const a = process.argv.slice(2);
const key = a[0] === "architecture" ? (a.includes("units") ? "units" : "files") : a[0];
if (o[key] === undefined) { console.error("boom " + key); process.exit(3); }
if (!a.includes("--reindex") && !a.includes("--no-cache")) console.error("Loaded 3 files from cache (nothing changed)");
console.log(JSON.stringify(o[key]));`);
    return file;
  };
  const same = { check: { unused: 0 }, init: { units: 1 }, units: units(["x", "y", "down"]) };
  const log = (run: () => number) => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      return { code: run(), lines };
    } finally {
      spy.mockRestore();
    }
  };

  it("reports an empty delta explicitly, exit 0, and saves it", () => {
    const cli = build("same", { ...same, files: files(["a", "b"]) });
    const out = path.join(dir, "empty.json");
    const { code, lines } = log(() => main(["--main", cli, "--branch", cli, "--delta", out, dir]));
    expect(code).toBe(0);
    expect(lines).toContain("edges main vs branch: no edge added or lost");
    expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual({ main: cli, branch: cli, corpora: [{ workspace: dir, delta: [], coldWarm: [] }] });
  }, 60_000);

  it("lists added and lost edges per kind, exit 1, and saves them", () => {
    const before = build("before", { ...same, files: files(["a", "b"]) });
    const after = build("after", { ...same, files: files(["a", "c"]) });
    const out = path.join(dir, "delta.json");
    const { code, lines } = log(() => main(["--main", before, "--branch", after, "--delta", out, dir]));
    expect(code).toBe(1);
    expect(lines).toContain("edges main vs branch import: +1 -1: + a -> c, - a -> b");
    expect(JSON.parse(fs.readFileSync(out, "utf8")).corpora).toEqual([{ workspace: dir, delta: [{ kind: "import", added: ["a -> c"], lost: ["a -> b"] }], coldWarm: [] }]);
  }, 60_000);

  it("says why it cannot compare edges, exit 1, and saves the error", () => {
    const ok = build("ok", { ...same, files: files(["a", "b"]) });
    const broken = build("broken", { check: same.check, init: same.init });
    const out = path.join(dir, "error.json");
    const { code, lines } = log(() => main(["--main", ok, "--branch", broken, "--delta", out, dir]));
    expect(code).toBe(1);
    expect(lines).toContain("edges main vs branch: cannot compare (exit 3: boom files)");
    expect(JSON.parse(fs.readFileSync(out, "utf8")).corpora).toEqual([{ workspace: dir, error: "exit 3: boom files", coldWarmError: "exit 3: boom files" }]);
  }, 60_000);

  it("prints a cold-warm line, exit 1 on a delta, and saves coldWarm", () => {
    // A build whose warm run (no flag) lists one edge fewer than --reindex.
    const file = path.join(dir, "skew.mjs");
    const full = JSON.stringify(files(["a", "b"]));
    const cut = JSON.stringify(files());
    fs.writeFileSync(file, `const a = process.argv.slice(2);
const cold = a.includes("--reindex") || a.includes("--no-cache");
if (a[0] !== "architecture") { console.log("{}"); process.exit(0); }
if (!cold) console.error("Loaded 3 files from cache (nothing changed)");
console.log(a.includes("units") ? ${JSON.stringify(JSON.stringify(units()))} : cold ? ${JSON.stringify(full)} : ${JSON.stringify(cut)});`);
    const out = path.join(dir, "skew-out.json");
    const { code, lines } = log(() => main(["--main", file, "--branch", file, "--delta", out, dir]));
    expect(code).toBe(1);
    expect(lines).toContain("edges branch warm vs --reindex import: +0 -1: - a -> b");
    expect(JSON.parse(fs.readFileSync(out, "utf8")).corpora[0].coldWarm).toEqual([{ kind: "import", added: [], lost: ["a -> b"] }]);
  }, 60_000);

  /**
   * A build whose `review-pr` prints `evidence` for one symbol (`warm`: without a flag), or a saved review when the workspace has one.
   * It says nothing about its caches, like the real one off a terminal; `architecture` prints `stderr`, and the other commands answer nothing.
   */
  function reviewBuild(name: string, { evidence = ["a", "b"], warm = evidence, stderr = "Loaded 3 files from cache (nothing changed)" }: { evidence?: string[]; warm?: string[]; stderr?: string } = {}) {
    const file = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(file, `import fs from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "architecture") console.error(${JSON.stringify(stderr)});
if (a[0] !== "review-pr" || a[a.indexOf("--base") + 1] !== "HEAD~1") { console.log("{}"); process.exit(0); }
const cold = a.includes("--reindex") || a.includes("--no-cache");
if (fs.existsSync(${JSON.stringify(savedReviews)})) console.log(JSON.stringify({ symbols: [{ evidence: ["saved"] }] }));
else console.log(JSON.stringify({ symbols: [{ evidence: cold ? ${JSON.stringify(evidence)} : ${JSON.stringify(warm)} }] }));`);
    return file;
  }

  it.each([
    ["evidence in another order", { evidence: ["b", "a"] }, ["review-pr main vs branch: identical", "review-pr branch warm vs --reindex: identical"]],
    ["another evidence", { evidence: ["a", "c"] }, ['review-pr main vs branch: 1 difference(s): $.symbols[0].evidence[1] ("b" vs "c")']],
    ["a warm run with another answer", { warm: ["a"] }, ["review-pr branch warm vs --reindex: 1 difference(s): $.symbols[0].evidence.length (2 vs 1)"]],
    ["a warm run that indexed again", { stderr: "Indexed 3/3 files" }, ["review-pr branch warm vs --reindex: cannot compare (warm run did not reuse the index cache)"]],
  ])("compares review-pr with --base: %s", (name, after, expected) => {
    const slug = name.replaceAll(" ", "-");
    const { lines } = log(() => main(["--main", reviewBuild(`${slug}-main`), "--branch", reviewBuild(`${slug}-branch`, after), "--base", "HEAD~1", dir]));
    expect(lines).toEqual(expect.arrayContaining(expected));
  }, 60_000);

  it("computes every review again when the workspace holds a saved one", () => {
    fs.mkdirSync(savedReviews, { recursive: true });
    const { lines } = log(() => main(["--main", reviewBuild("saved-main"), "--branch", reviewBuild("saved-branch", { warm: ["a"] }), "--base", "HEAD~1", dir]));
    expect(lines).toEqual(expect.arrayContaining(["review-pr main vs branch: identical", "review-pr branch warm vs --reindex: 1 difference(s): $.symbols[0].evidence.length (2 vs 1)"]));
  }, 60_000);

  it("says identical cold and warm edges explicitly", () => {
    const cli = build("same2", { ...same, files: files(["a", "b"]) });
    const { lines } = log(() => main(["--main", cli, "--branch", cli, dir]));
    expect(lines).toContain("edges branch warm vs --reindex: no edge added or lost");
  }, 60_000);

  it("reports truncated edges as an error, never as lost edges", () => {
    const ok = build("full", { ...same, files: files(["a", "b"]) });
    const cut = build("cut", { ...same, files: { edgeCount: 1, edges: [] } });
    const { code, lines } = log(() => main(["--main", ok, "--branch", cut, dir]));
    expect(code).toBe(1);
    expect(lines).toContain("edges main vs branch: cannot compare (architecture JSON: edges missing or truncated.)");
  }, 60_000);
});

suite("reusedCache", () => {
  it("is true on nothing changed (also with \\r), false on Indexed and on re-indexed", () => {
    expect(reusedCache("Loaded 3 files from cache (nothing changed)")).toBe(true);
    expect(reusedCache("Loaded 3 files from cache (nothing changed)\r\n")).toBe(true);
    expect(reusedCache("Indexed 3/3 files")).toBe(false);
    expect(reusedCache("Loaded 3 files from cache, re-indexed 1 changed")).toBe(false);
    expect(reusedCache("")).toBe(false);
  });
});

suite("compareColdWarm", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-compare-cw-"));
  // Prints stderr `warmErr` without --reindex and without --no-cache; the edges of `warmFiles` then, `coldFiles` otherwise.
  const build = (name: string, warmErr: string, coldFiles: unknown, warmFiles: unknown, fail = false) => {
    const file = path.join(dir, `${name}.mjs`);
    fs.writeFileSync(file, `const a = process.argv.slice(2);
if (${fail}) { console.error("boom"); process.exit(3); }
const cold = a.includes("--reindex");
if (!cold) console.error(${JSON.stringify(warmErr)});
console.log(JSON.stringify(a.includes("units") ? { unitEdges: [] } : cold ? ${JSON.stringify(coldFiles)} : ${JSON.stringify(warmFiles)}));`);
    return file;
  };
  const reuse = "Loaded 3 files from cache (nothing changed)";

  it("is identical when the warm run reuses the cache and gives the same edges", () => {
    const g = files(["a", "b"]);
    const { entry, lines } = compareColdWarm(build("same", reuse, g, g), dir);
    expect(entry).toEqual({ workspace: dir, delta: [] });
    expect(lines).toEqual(["edges branch warm vs --reindex: no edge added or lost"]);
  }, 60_000);

  it("lists added and lost edges", () => {
    const { entry, lines } = compareColdWarm(build("diff", reuse, files(["a", "b"]), files(["a", "c"])), dir);
    expect(entry.delta).toEqual([{ kind: "import", added: ["a -> c"], lost: ["a -> b"] }]);
    expect(lines).toEqual(["edges branch warm vs --reindex import: +1 -1: + a -> c, - a -> b"]);
  }, 60_000);

  it("is an error when the warm run did not reuse the cache, never an empty delta", () => {
    const g = files(["a", "b"]);
    const { entry, lines } = compareColdWarm(build("rebuilt", "Loaded 3 files from cache, re-indexed 1 changed", g, g), dir);
    expect(entry).toEqual({ workspace: dir, error: "warm run did not reuse the index cache: Loaded 3 files from cache, re-indexed 1 changed" });
    expect(lines[0]).toMatch(/^edges branch warm vs --reindex: cannot compare \(warm run did not reuse/);
  }, 60_000);

  it("is an error when a run fails", () => {
    const { entry } = compareColdWarm(build("fail", reuse, files(), files(), true), dir);
    expect(entry).toEqual({ workspace: dir, error: "exit 3: boom" });
  }, 60_000);
});
