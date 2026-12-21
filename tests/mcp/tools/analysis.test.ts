import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpiderError, SpiderErrorCode } from "../../../src/analyzer/types";
import { workerState } from "../../../src/mcp/shared/state";
import {
    executeAnalyzeDependencies,
    executeVerifyDependencyUsage,
} from "../../../src/mcp/tools/analysis";

const createTempFile = async (dir: string, name: string, content = ""): Promise<string> => {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, content, "utf-8");
  return filePath;
};

describe("analysis tools", () => {
  let tempDir: string;

  const setupWorkerState = (spiderMock: any, parserMock: any) => {
    workerState.spider = spiderMock;
    workerState.parser = parserMock;
    workerState.resolver = {} as any;
    workerState.config = {
      rootDir: tempDir,
      excludeNodeModules: false,
      maxDepth: 3,
    };
    workerState.isReady = true;
  };

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "gitl-analysis-"));
  });

  afterEach(async () => {
    workerState.reset();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe("executeAnalyzeDependencies", () => {
    it("should return enriched dependency info", async () => {
      const entryFile = await createTempFile(tempDir, "entry.ts", "");
      const depFile = path.join(tempDir, "dep.ts");

      const spiderMock = {
        analyze: vi.fn(async () => [
          {
            path: depFile,
            type: "import",
            line: 1,
            module: "./dep",
          },
        ]),
      };

      setupWorkerState(spiderMock, { parse: vi.fn() });

      const result = await executeAnalyzeDependencies({ filePath: entryFile });

      expect(result.dependencyCount).toBe(1);
      expect(result.dependencies[0]).toEqual({
        path: depFile,
        relativePath: "dep.ts",
        type: "import",
        line: 1,
        module: "./dep",
        extension: "ts",
      });
    });
  });

  describe("executeAnalyzeDependencies skipped files (#960)", () => {
    const failWith = async (error: Error) => {
      const entryFile = await createTempFile(tempDir, "big.ts", "");
      const analyze = vi.fn(async () => { throw error; });
      setupWorkerState({ analyze }, { parse: vi.fn() });
      const failure = await executeAnalyzeDependencies({ filePath: entryFile }).catch((e: unknown) => e);
      return { failure, analyze };
    };

    it("asks for a strict analysis", async () => {
      const { analyze } = await failWith(new Error("x"));
      expect(analyze).toHaveBeenCalledWith(expect.any(String), { strict: true });
    });

    it("turns a too-large file into an error with a relative path only", async () => {
      const { failure } = await failWith(
        new SpiderError("File too large", SpiderErrorCode.FILE_TOO_LARGE, { sizeBytes: 3 * 1024 * 1024, limitBytes: 1024 * 1024 }),
      );
      expect(failure).toBeInstanceOf(SpiderError);
      const message = (failure as SpiderError).message;
      expect(message).toMatch(/^Cannot analyse dependencies: big\.ts is too large to analyse \(.+\)\.$/);
      expect(message).not.toContain(tempDir);
      expect((failure as SpiderError).code).toBe(SpiderErrorCode.FILE_TOO_LARGE);
    });

    it("turns a timed-out read into an error", async () => {
      const { failure } = await failWith(new SpiderError("Timeout", SpiderErrorCode.TIMEOUT, { timeoutMs: 5000 }));
      expect((failure as SpiderError).message).toMatch(/^Cannot analyse dependencies: big\.ts took longer than 5 s to read\.$/);
      expect((failure as SpiderError).message).not.toContain(tempDir);
    });

    it("leaves other errors untouched", async () => {
      const other = new SpiderError("parse failed", SpiderErrorCode.PARSE_ERROR);
      const { failure } = await failWith(other);
      expect(failure).toBe(other);
    });

    it("reports a project file problem as a note, not an error", async () => {
      const proj = await createTempFile(tempDir, "App.csproj", "<Project/>");
      const getProjectLinks = vi.fn(async () => ({ links: [], notes: { problems: ["App.csproj is too large to read"], info: [] } }));
      setupWorkerState({ getProjectLinks }, { parse: vi.fn() });
      const result = await executeAnalyzeDependencies({ filePath: proj });
      expect(result.dependencyCount).toBe(0);
      expect(JSON.stringify(result)).toContain("too large to read");
    });
  });

  describe("executeVerifyDependencyUsage", () => {
    it("should report dependency usage", async () => {
      const sourceFile = await createTempFile(tempDir, "source.ts", "");
      const targetFile = await createTempFile(tempDir, "target.ts", "");

      const spiderMock = {
        verifyDependencyUsage: vi.fn(async () => true),
      };

      setupWorkerState(spiderMock, { parse: vi.fn() });

      const result = await executeVerifyDependencyUsage({
        sourceFile,
        targetFile,
      });

      expect(result).toEqual({
        sourceFile,
        targetFile,
        isUsed: true,
        usedSymbolCount: undefined,
      });
    });
  });
});
