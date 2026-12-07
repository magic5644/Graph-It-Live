import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheFileRefusal, readCacheFile, refusalMessage, refusalOf } from "@/analyzer/cache/cacheRead";

/** Cache files are input (the folder lives in the repository): a read refuses a link, a pipe, a directory and an oversized file. */
let dir: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cache-read-")));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const code = (action: () => unknown): string | undefined => {
  try {
    action();
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
  return undefined;
};

/** A symlink is not creatable everywhere (Windows without the privilege): the case is skipped there. */
function link(target: string, at: string): boolean {
  try {
    fs.symlinkSync(target, at);
    return true;
  } catch {
    return false;
  }
}

describe("readCacheFile", () => {
  it("reads a regular file whole, empty included, up to the cap", () => {
    fs.writeFileSync(path.join(dir, "a.json"), '{"a":1}');
    fs.writeFileSync(path.join(dir, "empty.json"), "");
    expect(readCacheFile(path.join(dir, "a.json"), 7).toString("utf-8")).toBe('{"a":1}');
    expect(readCacheFile(path.join(dir, "empty.json"), 0)).toHaveLength(0);
  });

  it("refuses a file above the cap, by the size of the opened file", () => {
    fs.writeFileSync(path.join(dir, "a.json"), "12345678");
    expect(code(() => readCacheFile(path.join(dir, "a.json"), 7))).toBe("ECACHE_TOO_LARGE");
    expect(cacheFileRefusal(path.join(dir, "a.json"), 7)).toBe("ECACHE_TOO_LARGE");
  });

  it("refuses a missing file as ENOENT, not as a refusal", () => {
    expect(code(() => readCacheFile(path.join(dir, "none.json"), 10))).toBe("ENOENT");
    expect(cacheFileRefusal(path.join(dir, "none.json"), 10)).toBeNull();
  });

  it("refuses a directory in place of the file", () => {
    fs.mkdirSync(path.join(dir, "d.json"));
    expect(code(() => readCacheFile(path.join(dir, "d.json"), 10))).toMatch(/ECACHE_NOT_REGULAR|EISDIR|EPERM/);
  });

  it.skipIf(process.platform === "win32")("refuses a symbolic link, even to a regular file or to /dev/zero, without reading it", () => {
    fs.writeFileSync(path.join(dir, "real.json"), "{}");
    expect(link(path.join(dir, "real.json"), path.join(dir, "l.json"))).toBe(true);
    expect(link("/dev/zero", path.join(dir, "zero.json"))).toBe(true);
    for (const name of ["l.json", "zero.json"]) {
      expect(code(() => readCacheFile(path.join(dir, name), 1024))).toMatch(/ELOOP|EMLINK|ECACHE_NOT_REGULAR/);
      expect(cacheFileRefusal(path.join(dir, name), 1024)).toBe("ECACHE_NOT_REGULAR");
    }
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe at once instead of waiting for a writer", () => {
    execFileSync("/usr/bin/mkfifo", [path.join(dir, "p.json")]);
    expect(code(() => readCacheFile(path.join(dir, "p.json"), 1024))).toBe("ECACHE_NOT_REGULAR");
    expect(cacheFileRefusal(path.join(dir, "p.json"), 1024)).toBe("ECACHE_NOT_REGULAR");
  });

  it.skipIf(process.platform === "win32")("closes every descriptor it opens, on a read and on each refusal", () => {
    const openFds = () => fs.readdirSync(process.platform === "linux" ? "/proc/self/fd" : "/dev/fd").length;
    fs.writeFileSync(path.join(dir, "ok.json"), "{}");
    fs.writeFileSync(path.join(dir, "big.json"), "x".repeat(64));
    fs.mkdirSync(path.join(dir, "d.json"));
    const before = openFds();
    for (let round = 0; round < 20; round++) {
      readCacheFile(path.join(dir, "ok.json"), 1024);
      code(() => readCacheFile(path.join(dir, "big.json"), 8));
      code(() => readCacheFile(path.join(dir, "d.json"), 8));
      cacheFileRefusal(path.join(dir, "big.json"), 8);
    }
    expect(openFds()).toBe(before);
  });
});

describe("refusalOf and refusalMessage", () => {
  it("maps refusals, a link error included, and leaves other failures alone", () => {
    const failure = (errorCode: string) => Object.assign(new Error(errorCode), { code: errorCode });
    expect(["ECACHE_TOO_LARGE", "ECACHE_NOT_REGULAR", "ECACHE_CHANGED", "ELOOP", "EMLINK", "ENOENT", "EACCES"].map((c) => refusalOf(failure(c))))
      .toEqual(["ECACHE_TOO_LARGE", "ECACHE_NOT_REGULAR", "ECACHE_CHANGED", "ECACHE_NOT_REGULAR", "ECACHE_NOT_REGULAR", null, null]);
    expect(refusalOf(undefined)).toBeNull();
  });

  it("names the file and why, with no path outside the cache folder", () => {
    expect(refusalMessage("symbols.cache", "ECACHE_TOO_LARGE")).toBe("Ignoring cache file symbols.cache (above its size cap, not read); it will be rebuilt");
    expect(refusalMessage("callgraph.db", "ECACHE_NOT_REGULAR")).toContain("not a regular file");
    expect(refusalMessage("review/x.json", "ECACHE_CHANGED")).toContain("changed while it was read");
  });
});
