/**
 * A TypeScript file refused for nesting is an error through the built CLI, never an empty trace:
 * `trace` exits 1 with the limit message and a symbol name with control characters is written visibly.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIST_ENTRY = path.resolve(__dirname, "../../dist/graph-it.js");

describe.skipIf(!fs.existsSync(DIST_ENTRY))("refused TypeScript file (E2E)", { timeout: 60_000 }, () => {
  let workspace: string;
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [DIST_ENTRY, "-w", workspace, ...args, "--format", "json"], { encoding: "utf-8" });

  beforeAll(() => {
    workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-refused-ts-")));
    fs.mkdirSync(path.join(workspace, "src"));
    fs.writeFileSync(path.join(workspace, "package.json"), '{ "name": "fx", "version": "0.0.0" }');
    fs.writeFileSync(path.join(workspace, "src", "deep.ts"), `export function run() { return ${"(".repeat(300)}1${")".repeat(300)}; }\n`);
    fs.writeFileSync(path.join(workspace, "src", "ok.ts"), "export function run() { return 1; }\n");
  });

  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

  it("trace on the refused file exits 1 and says why", () => {
    const result = cli("trace", "src/deep.ts#run");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("nested too deep");
    expect(result.stdout).not.toContain("callChain");
  });

  it("trace of a missing symbol writes ESC and a bidi override visibly", () => {
    const result = cli("trace", "src/ok.ts#a\u001Bb\u202Ec");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(String.raw`'a\u{1B}b\u{202E}c'`);
    expect(result.stderr).not.toMatch(/[\u001B\u202E]/);
  });
});
