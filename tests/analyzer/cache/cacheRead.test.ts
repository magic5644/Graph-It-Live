import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cacheFileRefusal, readCacheFile } from "@/analyzer/cache/cacheRead";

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
    expect(readCacheFile(path.join(dir, "empty.json"), 0).length).toBe(0);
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
});
