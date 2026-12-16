/**
 * U1: the TS/JS check is byte-identical before and after #925. The golden was written from the code of main (b7812f87);
 * a change of it needs a reason in the pull request. `WRITE_GOLDEN=1` rewrites it.
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { Harness } from "./csharpAttributeHarness";
import { workspace, type CheckQuery } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

const GOLDEN = path.resolve("tests/analyzer/callgraph/__fixtures__/decorator-check-golden.json");
let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-gold-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

const FILES = {
  "src/auth.ts": "export function Auth(): any { return () => {}; }\nexport function Log(): any { return () => {}; }\nexport function Dup(): any { return () => {}; }\n",
  "src/other.ts": "export function Dup(): any { return () => {}; }\n",
  "src/svc.ts": [
    'import { Auth, Log } from "./auth";',
    "function Injectable(): any { return () => {}; }",
    "@Injectable()",
    "export class A {",
    "  @Auth() public run() {}",
    "  @Log() public walk() {}",
    "  private hidden() {}",
    "  public bare() {}",
    "}",
    "@Log()",
    "export class B {",
    "  public open() {}",
    "  @Unknown() public mystery() {}",
    "}",
    "export class Plain {",
    "  public one() {}",
    "}",
    "",
  ].join("\n"),
  "src/dups.ts": 'import { Dup } from "./auth";\nimport { Dup as Dup2 } from "./other";\nexport class D { @Dup() @Dup2() public m() {} }\n',
  "src/broken.ts": "export class Broken { @Auth( }\n",
};

const CASES: Record<string, CheckQuery> = {
  authMethods: { require: "Auth", target: "method", scope: "src/svc.ts" },
  logClasses: { require: "Log", target: "class", scope: "src/svc.ts" },
  injectableSatisfies: { require: "Auth", target: "method", scope: "src/svc.ts", inClassDecorator: "Injectable", classSatisfies: true },
  injectableSelector: { require: "Log", target: "method", scope: "src/svc.ts", inClassDecorator: "Injectable" },
  publicOnly: { require: "Auth", target: "method", scope: "src/svc.ts", publicOnly: true },
  excluded: { require: "Auth", target: "method", scope: "src/svc.ts", excludeName: ["A.bare", "nothing"] },
  paged: { require: "Auth", target: "method", scope: "src/svc.ts", limit: 1 },
  pagedNext: { require: "Auth", target: "method", scope: "src/svc.ts", limit: 1, offset: 1 },
  wholeWorkspace: { require: "Auth", target: "class", scope: "src" },
  typo: { require: "Authh", target: "method", scope: "src/svc.ts" },
  ambiguous: { require: "Dup", target: "class", scope: "src" },
  moduleTypo: { require: "Auth", requireModule: "src/auths.ts", target: "class", scope: "src/svc.ts" },
  module: { require: "Auth", requireModule: "src/auth.ts", target: "method", scope: "src/svc.ts" },
  nothing: { require: "Auth", target: "class", scope: "src/auth.ts" },
  unresolved: { require: "Unknown", target: "method", scope: "src/svc.ts" },
  unresolvedBySelector: { require: "Auth", target: "method", scope: "src/svc.ts", inClassDecorator: "Unknown" },
  badOffset: { require: "Auth", target: "method", scope: "src/svc.ts", offset: 99 },
};

describe("TS check golden (U1)", () => {
  it("every case gives the same result or message as on main, byte for byte", async () => {
    const { check } = await workspace(harness, FILES, open);
    const actual: Record<string, unknown> = {};
    for (const [name, query] of Object.entries(CASES)) {
      try {
        actual[name] = check(query);
      } catch (error) {
        actual[name] = { error: (error as Error).message };
      }
    }
    const text = JSON.stringify(actual, null, 1);
    if (process.env.WRITE_GOLDEN) writeFileSync(GOLDEN, text);
    // A Windows checkout may turn the golden into CRLF; the result is always LF.
    expect(text).toBe(readFileSync(GOLDEN, "utf8").replaceAll("\r\n", "\n"));
  });
});
