import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCurrentFile } from "@/analyzer/utils/currentFile";

const folders: string[] = [];
const workspace = (): string => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-current-")));
  folders.push(folder);
  return folder;
};
afterEach(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

const messageOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  return "no error";
};

describe("readCurrentFile (5.1, all languages)", () => {
  it("reads a file up to 1 MiB, empty included", () => {
    const root = workspace();
    fs.writeFileSync(path.join(root, "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(root, "empty.ts"), "");
    fs.writeFileSync(path.join(root, "exact.ts"), "x".repeat(1_048_576));
    expect(readCurrentFile(path.join(root, "a.ts"), root)).toBe("export const a = 1;\n");
    expect(readCurrentFile(path.join(root, "empty.ts"), root)).toBe("");
    expect(readCurrentFile(path.join(root, "exact.ts"), root)).toHaveLength(1_048_576);
  });

  it("a file above 1 MiB gets the fixed text with the workspace-relative path", () => {
    const root = workspace();
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "big.ts"), "x".repeat(1_048_577));
    const message = messageOf(() => readCurrentFile(path.join(root, "src", "big.ts"), root));
    expect(message).toBe("File too large to compare: src/big.ts is above 1 MiB.");
    expect(message).not.toContain(root);
  });

  it("a missing file keeps `Cannot read current file:` with the relative path", () => {
    const root = workspace();
    const message = messageOf(() => readCurrentFile(path.join(root, "nope.ts"), root));
    expect(message).toBe("Cannot read current file: nope.ts");
  });

  it("a directory is not a regular file", () => {
    const root = workspace();
    fs.mkdirSync(path.join(root, "dir"));
    expect(messageOf(() => readCurrentFile(path.join(root, "dir"), root))).toBe("Cannot compare dir: not a regular file.");
  });

  it.skipIf(process.platform === "win32")("a symbolic link inside the workspace is refused, not followed", () => {
    const root = workspace();
    fs.writeFileSync(path.join(root, "real.ts"), "x");
    fs.symlinkSync(path.join(root, "real.ts"), path.join(root, "link.ts"));
    const message = messageOf(() => readCurrentFile(path.join(root, "link.ts"), root));
    expect(message).toBe("Cannot compare link.ts: not a regular file.");
  });

  it.skipIf(process.platform === "win32")("a FIFO is refused without hanging", () => {
    const root = workspace();
    execFileSync("/usr/bin/mkfifo", [path.join(root, "pipe.ts")]);
    expect(messageOf(() => readCurrentFile(path.join(root, "pipe.ts"), root))).toBe("Cannot compare pipe.ts: not a regular file.");
  });

  it("control characters in the name are visible and no message carries an absolute path", () => {
    const root = workspace();
    const name = process.platform === "win32" ? "a\u202Eb.ts" : "a\u001Bb.ts";
    const message = messageOf(() => readCurrentFile(path.join(root, name), root));
    expect(message).toMatch(/^Cannot read current file: a\\u\{[0-9A-F]+\}b\.ts$/);
  });
});

describe("readCurrentFile refusal mapping", () => {
  it("a file that grew while it was read (ECACHE_CHANGED) is reported as too large, with no path of the system error", async () => {
    vi.resetModules();
    vi.doMock("@/analyzer/cache/cacheRead", async (original) => ({
      ...(await original<typeof import("@/analyzer/cache/cacheRead")>()),
      readCacheFile: () => {
        throw Object.assign(new Error("/abs/secret/dir/f.ts changed while it was read"), { code: "ECACHE_CHANGED" });
      },
    }));
    const { readCurrentFile: mocked } = await import("@/analyzer/utils/currentFile");
    const message = messageOf(() => mocked("/abs/secret/dir/f.ts", "/abs/secret"));
    vi.doUnmock("@/analyzer/cache/cacheRead");
    expect(message).toBe("File too large to compare: dir/f.ts is above 1 MiB.");
  });
});
