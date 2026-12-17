/**
 * A TypeScript file refused for nesting (#sec127): every surface that reads it fails with the limit message,
 * the consumer scan names the refused file, and the 256 / 257 bracket boundary holds through checkSymbolInFile.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Parser } from "@/analyzer/Parser";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { PathResolver } from "@/analyzer/utils/PathResolver";
import { checkSymbolInFile } from "@/analyzer/utils/SymbolLookup";
import { workerState } from "@/mcp/shared/state";
import { executeAnalyzeFileLogic } from "@/mcp/tools/logic";
import { executeGetImpactAnalysis } from "@/mcp/tools/impact";
import { normalizePath } from "@/shared/path";

/** `export function run() { return (((1))); }`: the function body brace is one level, so `parens` + 1 is the bracket depth. */
const nested = (parens: number) => `export function run() { return ${"(".repeat(parens)}1${")".repeat(parens)}; }\n`;

describe("refused TypeScript file across surfaces", { timeout: 60_000 }, () => {
  let root: string;
  const file = (name: string) => path.join(root, "src", name);

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-refused-surfaces-")));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "package.json"), '{ "name": "fx", "version": "0.0.0" }');
    fs.writeFileSync(file("deep.ts"), nested(300));
    fs.writeFileSync(file("edge256.ts"), nested(255));
    fs.writeFileSync(file("edge257.ts"), nested(256));
    fs.writeFileSync(file("target.ts"), "export function run() { return 1; }\n");
    fs.writeFileSync(file("consumer.ts"), `import { run } from "./target";\nexport function go() { return run(); }\nexport const x = ${"(".repeat(300)}1${")".repeat(300)};\n`);
    workerState.parser = new Parser();
    workerState.resolver = new PathResolver(undefined, true, root);
    workerState.spider = new SpiderBuilder().withRootDir(root).withExcludeNodeModules(true).build();
    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 5 };
    workerState.isReady = true;
  });
  afterAll(() => {
    workerState.reset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("checkSymbolInFile accepts 256 levels and refuses 257", async () => {
    const spider = workerState.getSpider();
    expect(await checkSymbolInFile(spider, file("edge256.ts"), "run")).toEqual({ status: "found" });
    await expect(checkSymbolInFile(spider, file("edge257.ts"), "run")).rejects.toMatchObject({ code: SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED });
  });

  it("MCP impact on the refused file is the limit error, not an empty impact", async () => {
    await expect(executeGetImpactAnalysis({ filePath: file("deep.ts"), symbolName: "run" })).rejects.toThrow(/nested too deep/);
  });

  it("execution (analyze_file_logic, explain) refuses with a workspace-relative path", async () => {
    const error = await executeAnalyzeFileLogic({ filePath: file("deep.ts") }).catch((caught: unknown) => caught as Error);
    expect(error.message).toMatch(/^Cannot analyze the logic of src\/deep\.ts: .*nested too deep/);
    expect(error.message).not.toContain(normalizePath(root));
    expect(error.message).not.toContain(root);
  });

  it("the consumer scan names the refused consumer file", async () => {
    const error = await workerState.getSpider().getSymbolDependents(file("target.ts"), "run").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SpiderError);
    expect(normalizePath((error as SpiderError).filePath ?? "")).toBe(normalizePath(file("consumer.ts")));
  });
});
