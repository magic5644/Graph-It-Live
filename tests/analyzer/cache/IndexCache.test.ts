import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  IndexCache,
  INDEX_CACHE_SCHEMA,
  LOCK_STALE_MS,
  MAX_DECLARATIONS_BYTES,
  restoreOrBuildIndex,
  type ReverseIndexOptions,
} from "@/analyzer/cache/IndexCache";
import { MAX_REVERSE_INDEX_BYTES } from "@/analyzer/cache/cacheRead";
import { DECLARATIONS_SCHEMA } from "@/analyzer/languages/declarationIndex";
import type { Spider } from "@/analyzer/Spider";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";

const OPTIONS: ReverseIndexOptions = { excludeNodeModules: true, ignoreTypeImports: false };

/** A pid that existed a moment ago and is gone now. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ["-e", ""]);
  return child.pid ?? 999_999;
}

describe("IndexCache", () => {
  let tmpDir: string;
  let cacheDir: string;
  let lockPath: string;
  const sourceFiles = (): string[] => [path.join(tmpDir, "src", "a.ts")];
  const open = (): IndexCache => new IndexCache(tmpDir, sourceFiles());
  const readMeta = () => JSON.parse(fs.readFileSync(path.join(cacheDir, "meta.json"), "utf-8"));
  const writeLock = (holder: { pid: number; acquiredAt: number }) => {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify(holder));
  };

  beforeEach(() => {
    tmpDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-index-cache-")));
    cacheDir = path.join(tmpDir, ".graph-it", "cache");
    lockPath = path.join(cacheDir, "index.lock");
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "package.json"), "{}");
    fs.writeFileSync(path.join(tmpDir, "src", "a.ts"), "export const a = 1;\n");
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe("payloads and guard", () => {
    it("round-trips the reverse index under a guard naming the workspace", () => {
      expect(open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } })).toBe(true);

      const cache = open();
      expect(cache.isValid()).toBe(true);
      expect(cache.readReverseIndex(OPTIONS)).toBe("INDEX");
      expect(readMeta()).toMatchObject({ schema: INDEX_CACHE_SCHEMA, reverseIndexOptions: OPTIONS });
    });

    it("reports the on-disk size of each saved payload", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS }, callGraph: new Uint8Array(7) });

      expect(IndexCache.fileSizes(cacheDir)).toEqual({ reverseIndexBytes: 5, callGraphBytes: 7, symbolsBytes: 0 });
    });

    // #774: the persisted symbol analyses grow with the workspace too.
    it("counts symbols.cache", () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(path.join(cacheDir, "symbols.cache"), "{}\n");

      expect(IndexCache.fileSizes(cacheDir).symbolsBytes).toBe(3);
    });

    it("reports 0 for payloads not written yet", () => {
      expect(IndexCache.fileSizes(cacheDir)).toEqual({ reverseIndexBytes: 0, callGraphBytes: 0, symbolsBytes: 0 });
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      expect(IndexCache.fileSizes(cacheDir)).toEqual({ reverseIndexBytes: 5, callGraphBytes: 0, symbolsBytes: 0 });
    });

    it("reports 0 when the cache path is unreadable", () => {
      // A file where the directory should be: stat fails (ENOTDIR on POSIX), not only ENOENT.
      fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
      fs.writeFileSync(cacheDir, "not a directory");

      expect(IndexCache.fileSizes(cacheDir)).toEqual({ reverseIndexBytes: 0, callGraphBytes: 0, symbolsBytes: 0 });
    });

    it.each([
      { excludeNodeModules: false, ignoreTypeImports: false },
      { excludeNodeModules: true, ignoreTypeImports: true },
    ])("does not hand out a reverse index built with other options (%o)", (other) => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });

      expect(open().readReverseIndex(other)).toBeNull();
    });

    it("finds the same cache from the other platform's separator style", async () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      const meta = readMeta();
      const swapped: string = meta.workspaceRoot.includes("/")
        ? meta.workspaceRoot.replaceAll("/", "\\")
        : meta.workspaceRoot.replaceAll("\\", "/");
      fs.writeFileSync(path.join(cacheDir, "meta.json"), JSON.stringify({ ...meta, workspaceRoot: swapped }));

      expect((await IndexCache.open(tmpDir)).isValid()).toBe(true);
    });

    it.each([
      ["another version", { version: "999.0.0" }],
      ["another schema", { schema: 1 }],
      ["another workspace", { workspaceRoot: "/somewhere/else" }],
      ["another resolver config", { configFingerprint: "different" }],
    ])("rejects a guard written by %s", (_label, change) => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      fs.writeFileSync(path.join(cacheDir, "meta.json"), JSON.stringify({ ...readMeta(), ...change }));

      expect(open().isValid()).toBe(false);
      expect(open().readReverseIndex(OPTIONS)).toBeNull();
    });

    it("drops a cache another dev build wrote, keeps its own, and reads a release guard without a build (#774)", () => {
      try {
        vi.stubEnv("GRAPH_IT_BUILD", "build-a");
        open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
        expect(readMeta().build).toBe("build-a");
        expect(open().isValid()).toBe(true);

        vi.stubEnv("GRAPH_IT_BUILD", "build-b");
        expect(open().isValid()).toBe(false);
        expect(open().readReverseIndex(OPTIONS)).toBeNull();

        vi.stubEnv("GRAPH_IT_BUILD", "");
        const { build: _build, ...releaseMeta } = readMeta();
        fs.writeFileSync(path.join(cacheDir, "meta.json"), JSON.stringify(releaseMeta));
        expect(open().isValid()).toBe(true);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("rejects a missing or corrupt guard", () => {
      expect(open().isValid()).toBe(false);
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      fs.writeFileSync(path.join(cacheDir, "meta.json"), "{ not json");

      expect(open().isValid()).toBe(false);
    });

    it("returns null when the guard remains but the reverse index is gone", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      fs.rmSync(path.join(cacheDir, "reverse-index.json"));

      expect(open().readReverseIndex(OPTIONS)).toBeNull();
    });

    it("keeps the other payload and its options when the guard still matches", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });

      open().save({ callGraph: new Uint8Array([1, 2]) });

      expect(open().readReverseIndex(OPTIONS)).toBe("INDEX");
      expect(fs.readFileSync(open().callGraphPath)).toEqual(Buffer.from([1, 2]));
    });

    it("deletes the other payload instead of blessing it with a new guard", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      open().save({ callGraph: new Uint8Array([1]) });
      fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), '{"compilerOptions":{"baseUrl":"src"}}');

      open().save({ reverseIndex: { data: "NEW", options: OPTIONS } });
      expect(fs.existsSync(open().callGraphPath)).toBe(false);

      fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), "{}");
      open().save({ callGraph: new Uint8Array([2]) });
      expect(fs.existsSync(path.join(cacheDir, "reverse-index.json"))).toBe(false);
      expect(readMeta().reverseIndexOptions).toBeUndefined();
    });

    // #432: the extension and the MCP server keep one IndexCache for a whole session.
    it("stops restoring once a resolver config changes after it was opened, and saves under the new one", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS }, callGraph: new Uint8Array([1]) });
      const longLived = open();
      expect(longLived.readReverseIndex(OPTIONS)).toBe("INDEX");

      fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), '{"compilerOptions":{"paths":{"@a/*":["src/*"]}}}');

      expect(longLived.isValid()).toBe(false);
      expect(longLived.readReverseIndex(OPTIONS)).toBeNull();
      longLived.save({ reverseIndex: { data: "NEW", options: OPTIONS } });
      expect(fs.existsSync(longLived.callGraphPath)).toBe(false);
      expect(open().readReverseIndex(OPTIONS)).toBe("NEW");
    });

    // #432: `graph-it` builds a fresh IndexCache per run.
    it("does not restore a payload saved before the resolver config changed", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS }, callGraph: new Uint8Array([1]) });
      fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), '{"compilerOptions":{"paths":{"@a/*":["src/*"]}}}');

      const cache = open();
      expect(cache.isValid()).toBe(false);
      expect(cache.readReverseIndex(OPTIONS)).toBeNull();
    });

    it("leaves no temp file behind", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS }, callGraph: new Uint8Array([1]) });

      expect(fs.readdirSync(cacheDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    });

    it("makes .graph-it/ ignore itself in git, without overwriting an edited .gitignore", () => {
      open().save({ callGraph: new Uint8Array([1]) });
      const gitignore = path.join(tmpDir, ".graph-it", ".gitignore");
      expect(fs.readFileSync(gitignore, "utf-8")).toBe("*\n");

      fs.writeFileSync(gitignore, "*\n!keep\n");
      open().save({ callGraph: new Uint8Array([1]) });
      expect(fs.readFileSync(gitignore, "utf-8")).toBe("*\n!keep\n");
    });

    it("reports a failed save instead of throwing when the cache cannot be created", () => {
      fs.writeFileSync(path.join(tmpDir, ".graph-it"), "not a directory");

      expect(open().save({ callGraph: new Uint8Array([1]) })).toBe(false);
    });

    it("is enabled and saves when the resolver config extends a file outside the workspace", () => {
      fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), '{"extends":"../outside.json"}');
      const cache = open();

      expect(cache.enabled).toBe(true);
      expect(cache.save({ callGraph: new Uint8Array([1]) })).toBe(true);
      expect(open().isValid()).toBe(true);
    });

    it("clear() removes the cache, and is safe when there is none", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });

      open().clear();
      expect(fs.existsSync(cacheDir)).toBe(false);
      expect(() => open().clear()).not.toThrow();
    });

    it("clear() leaves another process's lock in place", () => {
      open().save({ reverseIndex: { data: "INDEX", options: OPTIONS } });
      writeLock({ pid: process.ppid, acquiredAt: Date.now() });

      open().clear();

      expect(fs.readdirSync(cacheDir)).toEqual(["index.lock"]);
    });
  });

  describe("lock", () => {
    it("is exclusive across processes", () => {
      writeLock({ pid: process.ppid, acquiredAt: Date.now() });

      expect(open().tryLock()).toBeNull();
    });

    // Only Windows spells one directory several ways (drive-letter case, "/" or "\\").
    it.runIf(process.platform === "win32")("is re-entrant across spellings of the same workspace root", () => {
      const drive = tmpDir[0];
      const otherCase = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
      const respelled = new IndexCache(otherCase + tmpDir.slice(1).replaceAll("\\", "/"), sourceFiles());
      expect(respelled.enabled).toBe(true);
      const release = open().tryLock();

      const nested = respelled.tryLock();

      expect(nested).not.toBeNull();
      nested?.();
      expect(fs.existsSync(lockPath)).toBe(true);
      release?.();
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it("is re-entrant within one process and removed by the last release", () => {
      const first = open().tryLock();
      const second = open().tryLock();
      expect(first && second).toBeTruthy();

      first?.();
      first?.(); // a second call of the same release is a no-op
      expect(fs.existsSync(lockPath)).toBe(true);
      second?.();
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it.each([
      ["whose process is gone", () => ({ pid: deadPid(), acquiredAt: Date.now() })],
      ["older than the stale limit", () => ({ pid: process.ppid, acquiredAt: Date.now() - LOCK_STALE_MS - 1 })],
      ["left behind by an earlier run of this pid", () => ({ pid: process.pid, acquiredAt: Date.now() })],
    ])("takes over a lock %s", (_label, holder) => {
      writeLock(holder());

      const release = open().tryLock();

      expect(release).not.toBeNull();
      expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).pid).toBe(process.pid);
      release?.();
    });

    it("judges an unreadable lock by its age", () => {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(lockPath, "");
      expect(open().tryLock()).toBeNull();

      const old = new Date(Date.now() - LOCK_STALE_MS - 1_000);
      fs.utimesSync(lockPath, old, old);
      const release = open().tryLock();
      expect(release).not.toBeNull();
      release?.();
    });

    it("never deletes a lock another process took over", () => {
      const release = open().tryLock();
      writeLock({ pid: process.ppid, acquiredAt: Date.now() });

      release?.();

      expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).pid).toBe(process.ppid);
    });

    it("waits for the holder, then returns the lock", async () => {
      writeLock({ pid: process.ppid, acquiredAt: Date.now() });
      const onWait = vi.fn();
      setTimeout(() => fs.rmSync(lockPath), 300);

      const release = await open().lock(onWait);

      expect(onWait).toHaveBeenCalledExactlyOnceWith(process.ppid);
      expect(JSON.parse(fs.readFileSync(lockPath, "utf-8")).pid).toBe(process.pid);
      release();
    });

    it("works without a lock when the cache directory cannot be created", () => {
      fs.writeFileSync(path.join(tmpDir, ".graph-it"), "not a directory");

      const release = open().tryLock();

      expect(release).toBeTypeOf("function");
      expect(() => release?.()).not.toThrow();
    });
  });

  describe("restoreOrBuildIndex", () => {
    const createSpider = (overrides: Partial<Record<keyof Spider, unknown>> = {}) => ({
      enableReverseIndex: vi.fn(() => true),
      validateReverseIndex: vi.fn(async () => ({ isValid: true, staleFiles: [], missingFiles: [], stalePercentage: 0 })),
      reindexStaleFiles: vi.fn(async (files: string[]) => files.length),
      handleFileDeleted: vi.fn(),
      clearCache: vi.fn(),
      markBindingsCurrent: vi.fn(),
      getSerializedReverseIndex: vi.fn(() => "SERIALIZED"),
      getCacheStats: vi.fn(() => ({ reverseIndexStats: { indexedFiles: 3 } })),
      useSymbolAnalysisCache: vi.fn(),
      restoreDeclarations: vi.fn(() => true),
      getSerializedDeclarations: vi.fn((): string | null => null),
      getSkippedFiles: vi.fn((): Array<{ file: string; reason: string }> => []),
      ...overrides,
    });
    const run = (spider: ReturnType<typeof createSpider>, cache: IndexCache | null, build = vi.fn(async () => ({ indexedFiles: 4, cancelled: false }))) =>
      restoreOrBuildIndex(spider as unknown as Spider, { cache, reverseIndexOptions: OPTIONS, buildFullIndex: build });

    it("builds from scratch and writes nothing without a cache", async () => {
      const spider = createSpider();
      const build = vi.fn(async () => ({ indexedFiles: 4, cancelled: false }));

      const outcome = await run(spider, null, build);

      expect(build).toHaveBeenCalledOnce();
      expect(spider.clearCache).toHaveBeenCalled();
      expect(outcome).toEqual({ filesIndexed: 3, filesFound: 4, filesAnalyzed: 4, fromCache: false, cancelled: false });
      expect(fs.existsSync(cacheDir)).toBe(false);
      expect(spider.useSymbolAnalysisCache).toHaveBeenCalledExactlyOnceWith(null);
    });

    it("gives the spider a symbol analysis cache in the cache directory", async () => {
      const spider = createSpider();

      await run(spider, open());

      expect(spider.useSymbolAnalysisCache).toHaveBeenCalledExactlyOnceWith(cacheDir);
    });

    it("releases the lock when the symbol analysis cache cannot be set", async () => {
      const spider = createSpider({ useSymbolAnalysisCache: vi.fn(() => { throw new Error("no cache"); }) });

      await expect(run(spider, open())).rejects.toThrow("no cache");
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    // The cache folder is input: a link, a pipe or a directory in place of a payload is refused unread and the run says so.
    it.skipIf(process.platform === "win32").each(["meta.json", "reverse-index.json"])("refuses %s as a link to /dev/zero, rebuilds and warns", async (file) => {
      open().save({ reverseIndex: { data: '{"a":1}', options: OPTIONS } });
      fs.rmSync(path.join(cacheDir, file));
      fs.symlinkSync("/dev/zero", path.join(cacheDir, file));

      const outcome = await run(createSpider({ enableReverseIndex: vi.fn(() => false) }), open());

      expect(open().isValid()).toBe(true);
      expect(outcome.cacheWarning).toContain(`.graph-it/cache/${file}`);
      expect(outcome.fromCache).toBe(false);
    });

    it.each(["meta.json", "reverse-index.json"])("refuses %s as a directory, rebuilds and warns", async (file) => {
      open().save({ reverseIndex: { data: '{"a":1}', options: OPTIONS } });
      fs.rmSync(path.join(cacheDir, file));
      fs.mkdirSync(path.join(cacheDir, file));

      const outcome = await run(createSpider({ enableReverseIndex: vi.fn(() => false) }), open());

      expect(outcome.cacheWarning).toContain(`.graph-it/cache/${file}`);
      expect(outcome.fromCache).toBe(false);
    });

    it("reads a payload unchanged when it is a regular file", () => {
      open().save({ reverseIndex: { data: '{"a":1}', options: OPTIONS } });
      expect(open().readReverseIndex(OPTIONS)).toBe('{"a":1}');
    });

    // #886 AC16.4: a cache cut short is rebuilt, and the run says so.
    it.each(["meta.json", "reverse-index.json"])("warns, naming the cache, when %s is truncated", async (file) => {
      open().save({ reverseIndex: { data: '{"a":1}', options: OPTIONS } });
      fs.writeFileSync(path.join(cacheDir, file), '{"trunc');

      const outcome = await run(createSpider({ enableReverseIndex: vi.fn(() => false) }), open());

      expect(outcome.cacheWarning).toContain(`.graph-it/cache/${file}`);
      expect(outcome.fromCache).toBe(false);
    });

    describe("declarations (#886 A1)", () => {
      const file = () => path.join(cacheDir, "declarations.json");
      const withDeclarations = (overrides: Partial<Record<keyof Spider, unknown>> = {}) =>
        createSpider({ getSerializedDeclarations: vi.fn(() => '{"schema":1,"entries":[]}'), ...overrides });

      it("writes the declarations next to the reverse index, atomically, inside .graph-it/cache only", async () => {
        await run(withDeclarations(), open());

        expect(open().readDeclarations()).toBe('{"schema":1,"entries":[]}');
        expect(fs.readdirSync(cacheDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
        expect(fs.readdirSync(tmpDir).sort()).toEqual([".graph-it", "package.json", "src"]);
        expect(fs.readdirSync(path.join(tmpDir, ".graph-it")).sort()).toEqual([".gitignore", "cache"]);
      });

      it("hands the stored declarations to the spider before the reverse index is restored", async () => {
        await run(withDeclarations(), open());
        const spider = createSpider();

        await run(spider, open());

        expect(spider.restoreDeclarations).toHaveBeenCalledWith('{"schema":1,"entries":[]}');
        const [restoreAt] = spider.restoreDeclarations.mock.invocationCallOrder;
        const [enableAt] = spider.enableReverseIndex.mock.invocationCallOrder;
        expect(restoreAt).toBeLessThan(enableAt);
      });

      it("keeps the declarations when a later save carries none", async () => {
        await run(withDeclarations(), open());
        await run(createSpider(), open());

        expect(open().readDeclarations()).not.toBeNull();
      });

      it("writes declarations that changed even when the reverse index did not", async () => {
        await run(createSpider(), open());
        await run(withDeclarations(), open());

        expect(open().readDeclarations()).toBe('{"schema":1,"entries":[]}');
      });

      it("ignores declarations written for another analyzer version and does not warn", async () => {
        await run(withDeclarations(), open());
        const meta = readMeta();
        fs.writeFileSync(path.join(cacheDir, "meta.json"), JSON.stringify({ ...meta, version: "0.0.0-other" }));
        const spider = createSpider();

        const outcome = await run(spider, open());

        expect(spider.restoreDeclarations).not.toHaveBeenCalled();
        expect(outcome.cacheWarning).toBeUndefined();
      });

      it("drops the declarations when the guard no longer matches and none are rewritten", async () => {
        await run(withDeclarations(), open());
        fs.writeFileSync(path.join(tmpDir, "tsconfig.json"), "{}");

        await run(createSpider(), new IndexCache(tmpDir, [path.join(tmpDir, "tsconfig.json")]));

        expect(fs.existsSync(file())).toBe(false);
      });

      it("warns when the file is truncated, even though the reverse index restored", async () => {
        await run(withDeclarations(), open());
        fs.writeFileSync(file(), '{"trunc');

        const outcome = await run(createSpider({ restoreDeclarations: vi.fn(() => false) }), open());

        expect(outcome.cacheWarning).toContain(".graph-it/cache/declarations.json");
      });

      it("warns when the payload parses but the index refuses it", async () => {
        await run(withDeclarations(), open());
        fs.writeFileSync(file(), JSON.stringify({ schema: DECLARATIONS_SCHEMA, entries: "malformed" }));

        const outcome = await run(createSpider({ restoreDeclarations: vi.fn(() => false) }), open());

        expect(outcome.cacheWarning).toBe(".graph-it/cache/declarations.json unreadable (truncated?); the index was rebuilt");
      });

      it("AC16.4 says another version, not truncated, when the payload carries another schema", async () => {
        await run(withDeclarations(), open());
        fs.writeFileSync(file(), JSON.stringify({ schema: 1, entries: [] }));

        const outcome = await run(createSpider({ restoreDeclarations: vi.fn(() => false) }), open());

        expect(outcome.cacheWarning).toBe(".graph-it/cache/declarations.json from another version; the index was rebuilt");
      });

      it("refuses a declarations file above 64 MB unread, and says the index was rebuilt", async () => {
        await run(withDeclarations(), open());
        const valid = fs.readFileSync(file(), "utf-8");
        fs.truncateSync(file(), MAX_DECLARATIONS_BYTES + 1); // sparse: no 64 MB of real I/O

        expect(open().readDeclarations()).toBeNull();
        expect(open().refusedFiles()).toEqual([{ file: "declarations.json", refusal: "ECACHE_TOO_LARGE" }]);
        fs.rmSync(path.join(cacheDir, "reverse-index.json"), { force: true });
        const spider = createSpider();
        expect((await run(spider, open())).cacheWarning).toBe(".graph-it/cache/declarations.json above 64 MB, not read; the index was rebuilt");
        expect(spider.restoreDeclarations).not.toHaveBeenCalled();

        fs.writeFileSync(file(), valid);
        expect(open().readDeclarations()).toBe(valid);
        expect(open().refusedFiles()).toEqual([]);
      });

      it("AC16.4 says why it rebuilds a declarations file above 64 MB even when the reverse index restores", async () => {
        await run(withDeclarations(), open());
        fs.truncateSync(file(), MAX_DECLARATIONS_BYTES + 1);

        const spider = createSpider();
        const outcome = await run(spider, open());

        expect(outcome.fromCache).toBe(true);
        expect(outcome.cacheWarning).toBe(".graph-it/cache/declarations.json above 64 MB, not read; the index was rebuilt");
        expect(spider.restoreDeclarations).not.toHaveBeenCalled();
      });

      it.skipIf(process.platform === "win32")("refuses a link in place of declarations.json even when the reverse index restores, and says so", async () => {
        await run(withDeclarations(), open());
        fs.rmSync(file());
        fs.symlinkSync("/dev/zero", file());

        const spider = createSpider();
        const outcome = await run(spider, open());

        expect(open().readDeclarations()).toBeNull();
        expect(open().refusedFiles()).toEqual([{ file: "declarations.json", refusal: "ECACHE_NOT_REGULAR" }]);
        expect(spider.restoreDeclarations).not.toHaveBeenCalled();
        expect(outcome.cacheWarning).toBe(".graph-it/cache/declarations.json not a regular file (a link, a pipe or a directory), not read; the index was rebuilt");
      });

      it("refuses a directory in place of declarations.json", async () => {
        await run(withDeclarations(), open());
        fs.rmSync(file());
        fs.mkdirSync(file());

        expect(open().readDeclarations()).toBeNull();
        expect(open().refusedFiles()).toEqual([{ file: "declarations.json", refusal: "ECACHE_NOT_REGULAR" }]);
      });

      it.skipIf(process.platform === "win32")("names a refused reverse index for what it is, not as truncated", async () => {
        await run(withDeclarations(), open());
        const index = path.join(cacheDir, "reverse-index.json");
        fs.rmSync(index);
        fs.symlinkSync("/dev/zero", index);

        const outcome = await run(createSpider(), open());

        expect(outcome.fromCache).toBe(false);
        expect(outcome.cacheWarning).toBe(".graph-it/cache/reverse-index.json not a regular file (a link, a pipe or a directory), not read; the index was rebuilt");
      });

      it("names a reverse index above its cap with the cap", async () => {
        await run(withDeclarations(), open());
        fs.truncateSync(path.join(cacheDir, "reverse-index.json"), MAX_REVERSE_INDEX_BYTES + 1);

        expect((await run(createSpider(), open())).cacheWarning).toBe(".graph-it/cache/reverse-index.json above 256 MB, not read; the index was rebuilt");
      });

      it("is removed by clear()", async () => {
        await run(withDeclarations(), open());
        open().clear();

        expect(fs.existsSync(file())).toBe(false);
      });
    });

    it("AC18.5 hands the files the spider skipped to the outcome, and nothing when none", async () => {
      const skipped = [{ file: "Bin.cs", reason: "Bin.cs is binary (NUL bytes), not C# source" }];
      expect((await run(createSpider({ getSkippedFiles: vi.fn(() => skipped) }), null)).skippedFiles).toEqual(skipped);
      expect((await run(createSpider(), null)).skippedFiles).toBeUndefined();
    });

    it("does not warn on a cold start or a healthy cache", async () => {
      const spider = () => createSpider({ getSerializedReverseIndex: vi.fn(() => "{}") });
      expect((await run(spider(), open())).cacheWarning).toBeUndefined();
      expect((await run(spider(), open())).cacheWarning).toBeUndefined();
      expect(open().unreadableFiles()).toEqual([]);
    });

    it("writes the built index, then releases the lock", async () => {
      await run(createSpider(), open());

      expect(open().readReverseIndex(OPTIONS)).toBe("SERIALIZED");
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it("does not write a cancelled build", async () => {
      await run(createSpider(), open(), vi.fn(async () => ({ indexedFiles: 1, cancelled: true })));

      expect(open().isValid()).toBe(false);
    });

    it("restores without rewriting when nothing changed", async () => {
      open().save({ reverseIndex: { data: "CACHED", options: OPTIONS } });
      const savedAt = readMeta().savedAt;
      const spider = createSpider();
      const build = vi.fn();

      const outcome = await run(spider, open(), build);

      expect(spider.enableReverseIndex).toHaveBeenCalledWith("CACHED");
      expect(build).not.toHaveBeenCalled();
      expect(outcome).toMatchObject({ fromCache: true, filesAnalyzed: 0 });
      expect(readMeta().savedAt).toBe(savedAt);
    });

    it("re-indexes changed files, drops deleted ones and writes the result", async () => {
      open().save({ reverseIndex: { data: "CACHED", options: OPTIONS } });
      const spider = createSpider({
        validateReverseIndex: vi.fn(async () => ({ isValid: true, staleFiles: ["/w/a.ts"], missingFiles: ["/w/gone.ts"], stalePercentage: 0.1 })),
      });
      const onReindexStart = vi.fn();

      const outcome = await restoreOrBuildIndex(spider as unknown as Spider, {
        cache: open(),
        reverseIndexOptions: OPTIONS,
        buildFullIndex: vi.fn(),
        onReindexStart,
      });

      expect(spider.validateReverseIndex).toHaveBeenCalledWith(0.2, sourceFiles(), undefined, undefined);
      expect(spider.handleFileDeleted).toHaveBeenCalledWith("/w/gone.ts");
      expect(onReindexStart).toHaveBeenCalledWith(1);
      // The deleted files let the index re-resolve the files that used their types (#886).
      expect(spider.reindexStaleFiles).toHaveBeenCalledWith(["/w/a.ts"], undefined, ["/w/gone.ts"]);
      expect(outcome).toMatchObject({ fromCache: true, filesAnalyzed: 1, filesFound: 1 });
      expect(open().readReverseIndex(OPTIONS)).toBe("SERIALIZED");
    });

    it("rebuilds when the restored index is too stale or rejected", async () => {
      open().save({ reverseIndex: { data: "CACHED", options: OPTIONS } });
      const stale = createSpider({ validateReverseIndex: vi.fn(async () => ({ isValid: false, staleFiles: [], missingFiles: [], stalePercentage: 1 })) });
      const rejected = createSpider({ enableReverseIndex: vi.fn(() => false) });

      expect((await run(stale, open())).fromCache).toBe(false);
      expect((await run(rejected, open())).fromCache).toBe(false);
    });

    it("releases the lock when the build throws", async () => {
      const failing = vi.fn(async () => { throw new Error("boom"); });

      await expect(run(createSpider(), open(), failing)).rejects.toThrow("boom");
      expect(fs.existsSync(lockPath)).toBe(false);
    });
  });

  describe("restoreOrBuildIndex with a real Spider", () => {
    const files = ["a.ts", "b.ts", "c.ts"];
    const realSpider = () =>
      new SpiderBuilder().withRootDir(tmpDir).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    const restore = async (reverseIndexOptions = OPTIONS) => {
      const spider = realSpider();
      const outcome = await restoreOrBuildIndex(spider, {
        cache: await IndexCache.open(tmpDir),
        reverseIndexOptions,
        buildFullIndex: () => spider.buildFullIndex(),
      });
      await spider.dispose();
      return outcome;
    };

    beforeEach(() => {
      fs.writeFileSync(path.join(tmpDir, "src", "a.ts"), 'import { b } from "./b";\nexport const a = b;\n');
      fs.writeFileSync(path.join(tmpDir, "src", "b.ts"), 'import { c } from "./c";\nexport const b = c;\n');
      fs.writeFileSync(path.join(tmpDir, "src", "c.ts"), "export const c = 1;\n");
    });

    // Regression #279: a session closed mid-index persisted one file's entries,
    // and a restore that only checked those entries reported the index complete.
    it("rebuilds a partial index persisted mid-build instead of restoring it", async () => {
      const partial = realSpider();
      await partial.analyze(path.join(tmpDir, "src", "a.ts"));
      const data = partial.getSerializedReverseIndex();
      await partial.dispose();
      expect(data).not.toBeNull();
      (await IndexCache.open(tmpDir)).save({ reverseIndex: { data: data ?? "", options: OPTIONS } });

      const outcome = await restore();

      expect(outcome).toMatchObject({ fromCache: false, filesIndexed: files.length, filesFound: files.length });
      const saved = JSON.parse((await IndexCache.open(tmpDir)).readReverseIndex(OPTIONS) ?? "{}");
      expect(Object.keys(saved.fileHashes)).toHaveLength(files.length);
    });

    it("rebuilds when the cached reverse index is truncated", async () => {
      await restore();
      const indexPath = path.join(cacheDir, "reverse-index.json");
      const full = fs.readFileSync(indexPath, "utf-8");
      fs.writeFileSync(indexPath, full.slice(0, full.length / 2));

      expect(await restore()).toMatchObject({ fromCache: false, filesIndexed: files.length });
    });

    it("restores a complete index without parsing anything", async () => {
      await restore();

      expect(await restore()).toMatchObject({ fromCache: true, filesAnalyzed: 0, filesIndexed: files.length });
    });

    it("rebuilds exactly once when a reverse-index option changes", async () => {
      const changed = { ...OPTIONS, excludeNodeModules: false };
      await restore();

      expect(await restore(changed)).toMatchObject({ fromCache: false, filesAnalyzed: files.length });
      expect(await restore(changed)).toMatchObject({ fromCache: true, filesAnalyzed: 0 });
    });
  });
});
