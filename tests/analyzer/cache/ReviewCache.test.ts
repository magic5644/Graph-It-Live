import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexCache } from "@/analyzer/cache/IndexCache";
import {
  REVIEW_CACHE_MAX_ENTRIES,
  REVIEW_CACHE_MAX_ENTRY_BYTES,
  ReviewCache,
  type CachedReview,
} from "@/analyzer/cache/ReviewCache";
import type { ReviewGateOptions, ReviewGateResult } from "@/analyzer/ReviewGateAnalyzer";
import { captureWarnings } from "./logCapture";
import { PYTHON_INIT_FAILED, PYTHON_PARSE_TIME_LIMIT } from "@/analyzer/languages/pythonSignatureParser";
import { PYTHON_INIT_LIMITATION } from "@/analyzer/utils/pythonReview";

const SETTINGS = { excludeNodeModules: true };
const OPTIONS: ReviewGateOptions = { baseRef: "main" };

function review(score = 0, limitations: string[] = []): CachedReview {
  const result: ReviewGateResult = {
    baseRef: "main",
    headRef: "HEAD",
    changedFiles: ["src/a.ts"],
    symbols: [],
    cycles: [],
    score,
    risk: "low",
    isPartial: limitations.length > 0,
    limitations,
  };
  return { result, headUnitEdges: new Map([["src\0lib", 2]]) };
}

describe("ReviewCache", () => {
  let root: string;
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf-8", stdio: "pipe" });
  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const cache = (): ReviewCache => new ReviewCache(root, SETTINGS);
  const entries = (): string[] => (fs.existsSync(cache().dir) ? fs.readdirSync(cache().dir).filter((name) => name.endsWith(".review")) : []);

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-review-cache-")));
    git("init", "--initial-branch=main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("config", "commit.gpgsign", "false");
    write("src/a.ts", "export const a = 1;\n");
    write("src/b.ts", "export const b = 2;\n");
    write(".gitignore", "ignored/\ngraphit.architecture.json\ngraphit.architecture.baseline.json\n.graphitignore\n");
    git("add", ".");
    git("commit", "-m", "base");
    git("checkout", "-b", "feature");
    write("src/a.ts", "export const a = 10;\n");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("answers a repeated review from the cache, Map included", async () => {
    const compute = vi.fn(async () => review(7));

    const first = await cache().getOrCompute(OPTIONS, compute);
    const second = await cache().getOrCompute(OPTIONS, compute);

    expect(compute).toHaveBeenCalledTimes(1);
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(second.result).toEqual(first.result);
    expect(second.headUnitEdges).toEqual(new Map([["src\0lib", 2]]));
    expect(entries()).toHaveLength(1);
    expect(fs.readFileSync(path.join(root, ".graph-it", ".gitignore"), "utf-8")).toBe("*\n");
  });

  it("says why it reviews again when a cached entry is not a regular file", async () => {
    const compute = vi.fn(() => Promise.resolve(review(7)));
    await cache().getOrCompute(OPTIONS, compute);
    const [entry] = entries();
    fs.rmSync(path.join(cache().dir, entry));
    fs.mkdirSync(path.join(cache().dir, entry));
    let second: { fromCache: boolean } | undefined;
    const warnings = await captureWarnings(async () => { second = await cache().getOrCompute(OPTIONS, compute); });
    expect(warnings).toContain(`Ignoring cache file review/${entry} (not a regular file, not read); it will be rebuilt`);
    expect(second?.fromCache).toBe(false);
  });

  it("keeps a review without head unit edges without them", async () => {
    const { result } = review();
    await cache().getOrCompute(OPTIONS, async () => ({ result }));

    const hit = await cache().getOrCompute(OPTIONS, async () => review());

    expect(hit.fromCache).toBe(true);
    expect(hit).not.toHaveProperty("headUnitEdges");
  });

  it("keeps the key when a file is saved again unchanged", async () => {
    const before = await cache().key(OPTIONS);
    write("src/a.ts", "export const a = 10;\n");
    write("ignored/build.js", "generated();\n");

    expect(await cache().key(OPTIONS)).toBe(before);
  });

  describe("misses the cache when an input of the key changes", () => {
    const inputs: Array<[string, () => void, (() => void)?]> = [
      ["an edited tracked file", () => write("src/b.ts", "export const b = 3;\n")],
      ["a staged edit", () => { write("src/b.ts", "export const b = 4;\n"); git("add", "src/b.ts"); }],
      ["an added untracked file", () => write("src/c.ts", "export const c = 1;\n")],
      ["an edited untracked file", () => write("src/c.ts", "export const c = 1;\n"), () => write("src/c.ts", "export const c = 0;\n")],
      ["a deleted file", () => fs.rmSync(path.join(root, "src/b.ts"))],
      ["a new commit on the head", () => { git("add", "."); git("commit", "-m", "head"); }],
      ["the base ref moving", () => { git("stash"); git("checkout", "main"); write("src/b.ts", "export const b = 5;\n"); git("commit", "-am", "base moves"); git("checkout", "feature"); git("stash", "pop"); }],
      ["the architecture config, git-ignored", () => write("graphit.architecture.json", "{\"rules\":[]}\n")],
      ["the architecture baseline, git-ignored", () => write("graphit.architecture.baseline.json", "{}\n")],
      [".graphitignore, git-ignored", () => write(".graphitignore", "src/b.ts\n")],
      ["an edited tracked .csproj (a ProjectReference added)", () => write("src/A/A.csproj", "<Project><ItemGroup><ProjectReference Include=\"../B/B.csproj\" /></ItemGroup></Project>\n"), () => { write("src/A/A.csproj", "<Project />\n"); git("add", "src/A/A.csproj"); git("commit", "-m", "project"); }],
      ["an untracked .csproj", () => write("src/C/C.csproj", "<Project />\n")],
      ["an edited untracked .sln", () => write("App.sln", "Project(\"{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}\") = \"B\", \"b.csproj\", \"{1}\"\nEndProject\n"), () => write("App.sln", "\n")],
    ];

    it.each(inputs)("%s", async (_name, change, setup) => {
      setup?.();
      const compute = vi.fn(async () => review());
      await cache().getOrCompute(OPTIONS, compute);

      change();
      const second = await cache().getOrCompute(OPTIONS, compute);

      expect(second.fromCache).toBe(false);
      expect(compute).toHaveBeenCalledTimes(2);
    });

    it.each<[string, ReviewGateOptions]>([
      ["the base ref name", { baseRef: "main~0" }],
      ["the head ref", { baseRef: "main", headRef: "feature" }],
      ["--depth", { baseRef: "main", maxDepth: 2 }],
      ["--maxFiles", { baseRef: "main", maxFiles: 10 }],
      ["file cycles off", { baseRef: "main", fileCycles: false }],
    ])("an option: %s", async (_name, options) => {
      expect(await cache().key(options)).not.toBe(await cache().key(OPTIONS));
    });

    it("the excludeNodeModules setting", async () => {
      expect(await new ReviewCache(root, { excludeNodeModules: false }).key(OPTIONS)).not.toBe(await cache().key(OPTIONS));
    });

    it("the analyzer build", async () => {
      const before = await cache().key(OPTIONS);
      vi.stubEnv("GRAPH_IT_BUILD", "another-build");

      expect(await cache().key(OPTIONS)).not.toBe(before);
    });

    it("the CLI version", async () => {
      const before = await cache().key(OPTIONS);
      vi.stubEnv("CLI_VERSION", "99.0.0");
      vi.resetModules();
      const { ReviewCache: OtherVersion } = await import("@/analyzer/cache/ReviewCache");

      expect(await new OtherVersion(root, SETTINGS).key(OPTIONS)).not.toBe(before);
    });

    it.skipIf(process.platform === "win32")("an untracked link's target, never followed", async () => {
      fs.symlinkSync("src/a.ts", path.join(root, "link.ts"));
      const before = await cache().key(OPTIONS);
      fs.rmSync(path.join(root, "link.ts"));
      fs.symlinkSync("src/b.ts", path.join(root, "link.ts"));

      expect(await cache().key(OPTIONS)).not.toBe(before);
    });
  });

  describe("never trusts a damaged entry", () => {
    const damages: Array<[string, (text: string) => string]> = [
      ["truncated", (text) => text.slice(0, text.length / 2)],
      ["empty", () => ""],
      ["edited payload", (text) => text.replace("\"score\":7", "\"score\":8")],
      ["no digest line", (text) => text.slice(65)],
    ];

    it.each(damages)("%s: reviews again and rewrites it", async (_name, damage) => {
      const compute = vi.fn(async () => review(7));
      await cache().getOrCompute(OPTIONS, compute);
      const [entry] = entries();
      const file = path.join(cache().dir, entry);
      fs.writeFileSync(file, damage(fs.readFileSync(file, "utf-8")));

      const again = await cache().getOrCompute(OPTIONS, compute);

      expect(again.fromCache).toBe(false);
      expect(again.result.score).toBe(7);
      expect(compute).toHaveBeenCalledTimes(2);
      expect((await cache().getOrCompute(OPTIONS, compute)).fromCache).toBe(true);
    });

    it.each<[string, (key: string) => unknown]>([
      ["another key", () => ({ key: "0".repeat(64), result: review().result })],
      ["a result of another shape", (key) => ({ key, result: { baseRef: "main" } })],
      ["head unit edges that are no list", (key) => ({ key, result: review().result, headUnitEdges: { a: 1 } })],
      ["head unit edges that are no pairs", (key) => ({ key, result: review().result, headUnitEdges: [5] })],
      ["a null symbol", (key) => ({ key, result: { ...review().result, symbols: [null] } })],
      ["a limitation that is no text", (key) => ({ key, result: { ...review().result, limitations: [5] } })],
      ["a risk that is no level", (key) => ({ key, result: { ...review().result, risk: "x".repeat(300) } })],
      ["a payload that is no JSON", () => "{not json"],
    ])("a valid digest over %s", async (_name, payloadFor) => {
      const key = await cache().key(OPTIONS);
      expect(key).not.toBeNull();
      const value = payloadFor(key as string);
      const payload = typeof value === "string" ? value : JSON.stringify(value);
      const { createHash } = await import("node:crypto");
      fs.mkdirSync(cache().dir, { recursive: true });
      fs.writeFileSync(path.join(cache().dir, `${key}.review`), `${createHash("sha256").update(payload).digest("hex")}\n${payload}`);

      const compute = vi.fn(async () => review(3));
      expect((await cache().getOrCompute(OPTIONS, compute)).result.score).toBe(3);
      expect(compute).toHaveBeenCalledTimes(1);
    });
  });

  it.each([
    ["the C# grammar could not load", "C# signature comparison unavailable: Failed to initialize C# WASM parser: language files could not be loaded"],
    ["the C# compare deadline cut files", "C# comparison deadline reached (30 s): 2 file(s) not compared: a.cs, b.cs"],
    ["a C# file hit the parse-time limit", "Signature evidence unavailable for a.cs: C# analysis limit exceeded: parse time (1503 > 1500) in a.cs"],
    ["the Python grammar could not load", `${PYTHON_INIT_LIMITATION}: ${PYTHON_INIT_FAILED}`],
    ["a Python file hit the parse-time limit", `a.py: Not compared: ${PYTHON_PARSE_TIME_LIMIT}`],
  ])("does not keep a review that says %s: it describes this run, not its inputs (#920)", async (_name, limitation) => {
    const compute = vi.fn(async () => review(5, [limitation]));
    const first = await cache().getOrCompute(OPTIONS, compute);
    expect(first.result.limitations).toEqual([limitation]);
    expect(entries()).toHaveLength(0);
    await cache().getOrCompute(OPTIONS, compute);
    expect(compute).toHaveBeenCalledTimes(2);
  });

  it("keeps a review whose other limitations are about its inputs", async () => {
    const compute = vi.fn(async () => review(5, ["1 file(s): partial types may have parts in other files, not compared (first 3: A.cs)"]));
    await cache().getOrCompute(OPTIONS, compute);
    expect((await cache().getOrCompute(OPTIONS, compute)).fromCache).toBe(true);
  });

  it("runs the review uncached when git cannot answer, and lets its error through", async () => {
    const failure = new Error('Unknown Git ref "nope"');
    const compute = vi.fn(async () => { throw failure; });

    await expect(cache().getOrCompute({ baseRef: "nope" }, compute)).rejects.toBe(failure);
    expect(await cache().key({ baseRef: "-x" })).toBeNull();
    expect(await cache().key({ baseRef: "main", headRef: "" })).toBeNull();
    expect(entries()).toEqual([]);
  });

  it("caches nothing outside a Git repository", async () => {
    const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-review-plain-")));
    try {
      const compute = vi.fn(async () => review());
      await new ReviewCache(plain, SETTINGS).getOrCompute(OPTIONS, compute);
      await new ReviewCache(plain, SETTINGS).getOrCompute(OPTIONS, compute);
      expect(compute).toHaveBeenCalledTimes(2);
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });

  it("does not keep a review when a file changed while it ran", async () => {
    const compute = vi.fn(async () => {
      write("src/b.ts", `export const b = ${compute.mock.calls.length};\n`);
      return review();
    });

    await cache().getOrCompute(OPTIONS, compute);

    expect(entries()).toEqual([]);
  });

  it(`keeps the ${REVIEW_CACHE_MAX_ENTRIES} most recently used reviews`, async () => {
    const total = REVIEW_CACHE_MAX_ENTRIES + 1;
    const keys: string[] = [];
    for (let maxFiles = 1; maxFiles <= total; maxFiles++) {
      const options = { baseRef: "main", maxFiles };
      // Sequential on purpose: each write prunes the entries written before it.
      keys.push((await cache().key(options)) as string); // NOSONAR
      await cache().getOrCompute(options, async () => review()); // NOSONAR
      // Distinct ages: entries written within one millisecond would tie.
      const age = new Date(Date.now() - (total - maxFiles) * 1000);
      fs.utimesSync(path.join(cache().dir, `${keys.at(-1)}.review`), age, age);
    }
    // Reading the oldest survivor makes it the most recent: the next prune spares it.
    await cache().getOrCompute({ baseRef: "main", maxFiles: 2 }, async () => review());
    await cache().getOrCompute({ baseRef: "main", maxFiles: 99 }, async () => review());

    const kept = new Set(entries().map((name) => name.replace(".review", "")));
    expect(kept.size).toBe(REVIEW_CACHE_MAX_ENTRIES);
    expect(kept.has(keys[0])).toBe(false);
    expect(kept.has(keys[1])).toBe(true);
    expect(kept.has(keys[2])).toBe(false);
  });

  it("returns a review over the size cap without keeping it", async () => {
    const compute = vi.fn(async () => review(0, ["x".repeat(REVIEW_CACHE_MAX_ENTRY_BYTES)]));

    const first = await cache().getOrCompute(OPTIONS, compute);

    expect(first.result.limitations[0]).toHaveLength(REVIEW_CACHE_MAX_ENTRY_BYTES);
    expect(entries()).toEqual([]);
  });

  describe("keeps a server's review only once its index caught up with the working tree", () => {
    const validation = (staleFiles: string[] = [], missingFiles: string[] = []) => ({ isValid: true, staleFiles, stalePercentage: 0, missingFiles });

    it("checks the changed and untracked source files the index should hold", async () => {
      write("src/new.ts", "export const n = 1;\n");
      write("notes.md", "# notes\n");
      write("dist/out.js", "built();\n");
      const index = { validateReverseIndex: vi.fn(async () => validation()) };
      const { result } = review();

      await cache().getOrCompute(OPTIONS, async () => ({ result: { ...result, changedFiles: ["src/a.ts", "src/gone.ts"] } }), index);

      const [threshold, files] = index.validateReverseIndex.mock.calls[0] as unknown as [number, string[]];
      expect(threshold).toBe(1);
      // Deleted, non-source and excluded (dist/) files are not expected in the index.
      expect(files.map((file) => path.relative(root, file).replaceAll("\\", "/")).sort((a, b) => a.localeCompare(b))).toEqual(["src/a.ts", "src/new.ts"]);
      expect(entries()).toHaveLength(1);
    });

    it.each<[string, () => Promise<ReturnType<typeof validation> | null>]>([
      ["a stale file", async () => validation(["/x/src/a.ts"])],
      ["a deleted file still indexed", async () => validation([], ["/x/src/b.ts"])],
      ["no reverse index", async () => null],
      ["a failed check", async () => { throw new Error("stat failed"); }],
    ])("not with %s, and the review is still returned", async (_name, validate) => {
      const first = await cache().getOrCompute(OPTIONS, async () => review(5), { validateReverseIndex: vi.fn(validate) });

      expect(first.result.score).toBe(5);
      expect(entries()).toEqual([]);
    });
  });

  it("caches a workspace that is a sub-folder of the repository", async () => {
    write("pkg/src/x.ts", "export const x = 1;\n");
    git("add", ".");
    git("commit", "-m", "pkg");
    const sub = new ReviewCache(path.join(root, "pkg"), SETTINGS);
    const compute = vi.fn(async () => review());

    await sub.getOrCompute(OPTIONS, compute);
    expect((await sub.getOrCompute(OPTIONS, compute)).fromCache).toBe(true);
    write("pkg/src/y.ts", "export const y = 1;\n");
    expect((await sub.getOrCompute(OPTIONS, compute)).fromCache).toBe(false);
    expect(fs.existsSync(path.join(root, "pkg", ".graph-it", "cache", "review"))).toBe(true);
  });

  it.skipIf(process.platform === "win32")("reads a linked .graphitignore through its link, as the review does", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-review-link-"));
    try {
      fs.writeFileSync(path.join(outside, "ignore"), "docs/\n");
      fs.symlinkSync(path.join(outside, "ignore"), path.join(root, ".graphitignore"));
      const before = await cache().key(OPTIONS);
      fs.writeFileSync(path.join(outside, "ignore"), "src/\n");

      expect(await cache().key(OPTIONS)).not.toBe(before);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it("drops a temp file a crashed writer left, not one being written", async () => {
    await cache().getOrCompute(OPTIONS, async () => review());
    const stale = path.join(cache().dir, ".old.review.123.tmp");
    const fresh = path.join(cache().dir, ".new.review.456.tmp");
    fs.writeFileSync(stale, "x");
    fs.writeFileSync(fresh, "x");
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);

    await cache().getOrCompute({ baseRef: "main", maxDepth: 2 }, async () => review());

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
  });

  it("is cleared with the index cache (--reindex) and on its own (rebuild_index)", async () => {
    await cache().getOrCompute(OPTIONS, async () => review());
    new IndexCache(root, []).clear();
    expect(fs.existsSync(cache().dir)).toBe(false);

    await cache().getOrCompute(OPTIONS, async () => review());
    ReviewCache.clear(root);
    expect(fs.existsSync(cache().dir)).toBe(false);
  });
});
