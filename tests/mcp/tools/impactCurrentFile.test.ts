import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerState } from "../../../src/mcp/shared/state";
import { executeAnalyzeBreakingChanges } from "../../../src/mcp/tools/impact";

const OLD = "export function greet(name: string): string { return name; }";

describe("executeAnalyzeBreakingChanges: omitted newContent (#919 spec 5.1)", () => {
  let root: string;
  const analyze = vi.fn(async () => []);

  const failure = async (file: string): Promise<string> => {
    try {
      await executeAnalyzeBreakingChanges({ filePath: file, oldContent: OLD });
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error("expected a refusal");
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gitl-cur-")));
    workerState.config = { rootDir: root, excludeNodeModules: false, maxDepth: 3 };
    workerState.astWorkerHost = { analyzeBreakingChanges: analyze, stop: () => {} } as never;
    analyze.mockClear();
  });
  afterEach(() => {
    workerState.reset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a file above 1 MiB with the fixed text, relative path, and never calls the analyzer", async () => {
    const file = path.join(root, "big.ts");
    fs.writeFileSync(file, "a".repeat(1_048_577));
    const message = await failure(file);
    expect(message).toBe("File too large to compare: big.ts is above 1 MiB.");
    expect(message).not.toContain(root);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("accepts exactly 1 MiB", async () => {
    const file = path.join(root, "edge.ts");
    fs.writeFileSync(file, "a".repeat(1_048_576));
    await expect(executeAnalyzeBreakingChanges({ filePath: file, oldContent: OLD })).resolves.toBeDefined();
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  it("refuses a directory", async () => {
    const dir = path.join(root, "d.ts");
    fs.mkdirSync(dir);
    const message = await failure(dir);
    expect(message).toBe("Cannot compare d.ts: not a regular file.");
    expect(message).not.toContain(root);
  });

  it.skipIf(process.platform === "win32")("refuses a symbolic link inside the workspace", async () => {
    fs.writeFileSync(path.join(root, "real.ts"), OLD);
    fs.symlinkSync(path.join(root, "real.ts"), path.join(root, "link.ts"));
    const message = await failure(path.join(root, "link.ts"));
    expect(message).toBe("Cannot compare link.ts: not a regular file.");
  });

  it.skipIf(process.platform === "win32")("refuses a FIFO without hanging", async () => {
    const fifo = path.join(root, "pipe.ts");
    execFileSync("mkfifo", [fifo]);
    const message = await failure(fifo);
    expect(message).toBe("Cannot compare pipe.ts: not a regular file.");
  });

  it("keeps the missing-file text, relative", async () => {
    const message = await failure(path.join(root, "missing.cs"));
    expect(message).toBe("Cannot read current file: missing.cs");
    expect(message).not.toContain(root);
  });

  it("refuses a file that grew past 1 MiB while it was read (one byte read past the size)", async () => {
    const file = path.join(root, "grow.ts");
    fs.writeFileSync(file, "a".repeat(1_048_577));
    expect(await failure(file)).toBe("File too large to compare: grow.ts is above 1 MiB.");
  });

  it("passes the content of a small file to the analyzer", async () => {
    const file = path.join(root, "ok.cs");
    fs.writeFileSync(file, "class A {}");
    await executeAnalyzeBreakingChanges({ filePath: file, oldContent: "class A {}" });
    expect(analyze).toHaveBeenCalledWith(file, "class A {}", "class A {}", undefined);
  });
});
