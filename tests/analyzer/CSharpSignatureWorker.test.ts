import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstWorkerHost } from "@/analyzer/ast/AstWorkerHost";

const WORKER = path.resolve(__dirname, "../../dist/astWorker.js");
const INIT_FAILED = "Failed to initialize C# WASM parser: language files could not be loaded";
const OLD = "namespace N;\npublic class C { public void M() {} }\n";
const NEW = "namespace N;\npublic class C { }\n";

let host: AstWorkerHost | undefined;
afterEach(async () => {
  await host?.stop();
  host = undefined;
});

async function start(extensionPath?: string, rootDir?: string): Promise<AstWorkerHost> {
  host = new AstWorkerHost(WORKER, extensionPath, rootDir);
  await host.start();
  return host;
}

describe("the AST worker initialises the C# grammar for a .cs comparison", () => {
  it("compares a .cs file through the real worker bundle (first call initialises, second is memoised)", async () => {
    const worker = await start(process.cwd());
    const first = await worker.analyzeBreakingChanges("/w/A.cs", OLD, NEW);
    expect(first.flatMap((r) => r.breakingChanges).map((c) => [c.type, c.symbolName])).toEqual([["member-removed", "N.C.M"]]);
    const second = await worker.analyzeBreakingChanges("/w/A.cs", OLD, NEW);
    expect(second).toEqual(first);
  });

  it("without an extensionPath the worker uses its cwd (the repository here)", async () => {
    const worker = await start();
    expect(await worker.analyzeBreakingChanges("/w/A.cs", OLD, OLD)).toEqual([]);
  });

  it("a wrong extensionPath gives the fixed message with no path or separator", async () => {
    const worker = await start("/definitely/not/an/extension");
    const error = await worker.analyzeBreakingChanges("/w/A.cs", OLD, NEW).catch((e: Error) => e);
    expect((error as Error).message).toContain(INIT_FAILED);
    expect((error as Error).message.replace("/w/A.cs", "")).not.toContain("/definitely");
  });

  it("a TypeScript comparison never waits for the C# grammar", async () => {
    const worker = await start("/definitely/not/an/extension");
    const results = await worker.analyzeBreakingChanges("/w/a.ts", "export function f(a: number) {}", "export function f(a: string) {}");
    expect(results.flatMap((r) => r.breakingChanges)).toHaveLength(1);
  });

  it("a limit error survives the worker as its message", async () => {
    const worker = await start(process.cwd());
    const error = await worker.analyzeBreakingChanges("/w/A.cs", "x".repeat(1_048_577), NEW).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/^C# analysis limit exceeded: source size/);
    expect((error as Error).message.length).toBeLessThan(1024);
  });

  it("the workspace root given to the host reaches the limit message as a workspace-relative path (5.5)", async () => {
    const root = path.resolve("/ws-root");
    const worker = await start(process.cwd(), root);
    const error = await worker.analyzeBreakingChanges(path.join(root, "src", "A.cs"), "x".repeat(1_048_577), NEW).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/^C# analysis limit exceeded: source size \(1048577 > \d+\) in src\/A\.cs$/);
  });
});
