/**
 * E2E contract of `graph-it decorators --require` (#868): the missing-decorator check as a CI gate (exit codes and
 * streams for pass, fail and usage errors), its formats, failure wording, and parity with graphitlive_find_decorators.
 * Runs the built bundle, as a user does.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCommandHelp } from "../../src/cli/commandHelp";
import { toonToJson } from "../../src/shared/toon";
import { closeSession, startMcpSession } from "../../scripts/mcpSession.mts";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DIST_ENTRY = path.join(REPO_ROOT, "dist/graph-it.js");
const distExists = fs.existsSync(DIST_ENTRY) && fs.existsSync(path.join(REPO_ROOT, "dist/mcpServer.mjs"));

const FILES: Record<string, string> = {
  "package.json": "{}",
  "src/auth.ts": "export function Auth() { return () => {}; }\nexport function Controller() { return () => {}; }\n",
  "src/other/auth.ts": "export function Auth() { return () => {}; }\n",
  "src/other/admin.ts": 'import { Auth } from "./auth";\nexport class Admin { @Auth() run() {} }\n',
  "src/users.controller.ts": [
    'import { Auth, Controller } from "./auth";',
    "@Controller()",
    "export class Users {",
    "  @Auth() list() {}",
    "  create() {}",
    "  private helper() {}",
    "}",
    "export class Plain { run() {} }",
  ].join("\n"),
  "src/maybe.controller.ts": 'import { Controller } from "./auth";\n@Controller() export class Maybe { @Auth() go() {} }\n',
  "src/broken.ts": "export class Broken { @(f()) m() {} }\n",
};

const FAIL = ["--require", "Auth", "--requireModule", "src/auth.ts", "--scope", "src", "--target", "method", "--inClassDecorator", "Controller"];
const PASS = [...FAIL, "--excludeName", "create", "--excludeName", "Users.helper"];

describe.skipIf(!distExists)("graph-it decorators --require (E2E)", { timeout: 120_000 }, () => {
  let root: string;

  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [DIST_ENTRY, "decorators", "-w", root, "--no-cache", ...args], { encoding: "utf-8" });

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-decorator-check-")));
    for (const [name, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("fails as a CI gate: report on stdout, one line on stderr, exit 1 (B4.1, B4.3)", () => {
    const { status, stdout, stderr } = cli(...FAIL);

    expect(status).toBe(1);
    expect(stderr).toBe("Error: Decorator check failed: 2 declarations miss @Auth.\n");
    expect(stdout.split("\n").slice(0, 3)).toEqual([
      "FAIL: 2 declarations missing the decorator, 4 checked (satisfied 1, satisfied by class 0, incomplete 1).",
      "Declared members only, no inheritance.",
      "Files not checked: 1: `src/broken.ts` (parse-error: `syntax error at line 1`)",
    ]);
    expect(stdout).toContain("`src/users.controller.ts`\n  5:3      method `Users.create`\n  6:11     method `Users.helper`");
    expect(stdout).toContain("`src/maybe.controller.ts`\n  2:44     method `Maybe.go`  (unresolved-identity: `@Auth`)");
    expect(stdout.trimEnd().split("\n").at(-1)).toBe("1 declaration and 1 file could not be checked (see incomplete).");
  });

  it("passes with exit 0 and an empty stderr, still naming what could not be checked (B4.2, B4.3, B3.6, B1.5)", () => {
    const { status, stdout, stderr } = cli(...PASS);

    expect(status, stderr).toBe(0);
    expect(stderr).toBe("");
    expect(stdout.startsWith("PASS: 0 declarations missing the decorator, 2 checked")).toBe(true);
    expect(stdout.trimEnd().split("\n").at(-1)).toBe("1 declaration and 1 file could not be checked (see incomplete).");
  });

  it("writes the same fields in json, toon and markdown (B4.4, A7.1, A7.3)", () => {
    const json = cli(...FAIL, "--format", "json");
    const toon = cli(...FAIL, "--format", "toon");
    const markdown = cli(...FAIL, "--format", "markdown");
    const data = JSON.parse(json.stdout);

    expect(json.status).toBe(1);
    expect(Object.keys(data)).toEqual([
      "status", "counts", "total", "returned", "truncated", "nextOffset", "missing", "incomplete", "incompleteFiles", "skippedFiles", "satisfiedByClass", "unusedExclusions",
    ]);
    expect(data).toMatchObject({ status: "fail", counts: { checked: 4, satisfied: 1, satisfiedByClass: 0, missing: 2, incomplete: 1 }, total: 3, nextOffset: null });
    for (const field of ["status=fail", "counts.checked=4", "counts.missing=2", "counts.incomplete=1", "total=3", "nextOffset=null", "incompleteFiles.count=1"]) {
      expect(toon.stdout).toContain(field);
    }
    const lines = toon.stdout.split("\n");
    const start = lines.findIndex((line) => line.startsWith("missing("));
    expect(toonToJson(lines.slice(start, start + 3).join("\n"), { objectName: "missing" })).toEqual(data.missing);
    expect(markdown.stdout).toContain("# Decorator check: fail");
    expect(markdown.stdout).toContain("| `src/users.controller.ts` | 5:3 | method | `Users.create` |");
  });

  it("pages over missing then incomplete (B4.6)", () => {
    const page = JSON.parse(cli(...FAIL, "--offset", "1", "--limit", "2", "--format", "json").stdout);

    expect(page).toMatchObject({ total: 3, returned: 2, truncated: false, nextOffset: null });
    expect(page.missing.map((entry: { name: string }) => entry.name)).toEqual(["helper"]);
    expect(page.incomplete.map((entry: { name: string }) => entry.name)).toEqual(["go"]);
  });

  it.each([
    [["--require", "Auth", "--scope", "src"], 1, "Error: Check mode needs --scope and --target with --require; missing: --target. Example: graph-it decorators --require Injectable --scope src/** --target class.\n"],
    [["--require", "Auth", "--scope", "src", "--target", "method"], 2, 'Error: Decorator "Auth" is exported by 2 modules in scope: src/auth.ts, src/other/auth.ts. Next: add --requireModule <module>.\n'],
    [["--require", "Auth", "--requireModule", "src/auth.ts", "--scope", "src/other", "--target", "method", "--inClassDecorator", "Controller"], 1, 'Error: No eligible method in "src/other" (2 files, 1 class). Next: widen --scope or change --inClassDecorator.\n'],
    [["--require", "Auth", "--scope", "../x", "--target", "method"], 5, 'Error: Scope "../x" is outside workspace; use a path inside the workspace.\n'],
    [["--require", "Autth", "--scope", "src", "--target", "method"], 1, 'Error: Decorator "Autth" has no application, import or declaration in the workspace. Closest names found: Auth (3). Next: check the spelling.\n'],
    [["--require", "Auth", "--decorator", "Auth", "--scope", "src", "--target", "method"], 1, "Error: --decorator and --require cannot be combined; use --require for the check, --decorator for the inventory.\n"],
    [["--publicOnly"], 1, "Error: --publicOnly applies to the check; pass --require <name> with --scope and --target.\n"],
    [["--require", "Auth", "--scope", "src", "--target", "class", "--classSatisfies"], 1, "Error: --classSatisfies applies to --target method only.\n"],
    [["--require", "Auth", "--scope", "src", "--target", "method", "--inClassDecoratorModule", "src/auth.ts"], 1, "Error: --inClassDecoratorModule needs --inClassDecorator; pass --inClassDecorator <name>.\n"],
    [["--require", "Auth", "--requireModule", "src/auht.ts", "--scope", "src", "--target", "method"], 1, 'Error: Module "src/auht.ts" of --requireModule matches no indexed file or applied module. Closest: src/auth.ts. Next: check the path.\n'],
    [["--require", "Auth", "--scope", "src", "--target", "property"], 1, 'Error: "--target" must be one of class, method; got "property".\n'],
    [["--require", "Auth", "--requireModule", "src/auth.ts", "--scope", "src", "--target", "method", "--offset", "9"], 1, "Error: Offset 9 is beyond the 5 listed declarations; use --offset 0 to 4.\n"],
    [[...FAIL, "--excludeName", "--publicOnly"], 1, "Error: --excludeName needs a value. Run graph-it decorators --help for its options.\n"],
    [[...FAIL, "--excludeName"], 1, "Error: --excludeName needs a value. Run graph-it decorators --help for its options.\n"],
  ])("fails on %j with exit %i and one line, nothing on stdout (B1, B4.3, A5.14, A5.15)", (args, status, stderr) => {
    const result = cli(...args);

    expect(result.status).toBe(status);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(stderr);
  });

  it("documents the check options, the no-inheritance rule and a check example (A7.6, A7.7, B2.4)", () => {
    const help = getCommandHelp("decorators") ?? "";

    expect(help).toContain("Declared members only, no inheritance for TS/JS;");
    // The global options stay under Options, before the check-only block.
    expect(help.indexOf("--format, -f")).toBeLessThan(help.indexOf("Check options"));
    expect(help.indexOf("--workspace, -w")).toBeLessThan(help.indexOf("Check options"));
    expect(help).toContain("graph-it decorators --require Injectable --scope \"src/**\" --target class");
  });

  it("gives the same verdict through MCP, with isError false on a fail, and the same failures (B4.5, A8.5, A8.6)", async () => {
    const question = { require: "Auth", requireModule: "src/auth.ts", scope: "src", target: "method", inClassDecorator: "Controller" };
    const fromCli = JSON.parse(cli(...FAIL, "--format", "json").stdout);
    const { child, callTool } = await startMcpSession(DIST_ENTRY, root, root);
    try {
      const answer = await callTool("graphitlive_find_decorators", { ...question, response_format: "json" });
      const ambiguous = await callTool("graphitlive_find_decorators", { require: "Auth", scope: "src", target: "method" });

      expect(answer.isError ?? false).toBe(false);
      expect(JSON.parse(answer.content[0].text).data).toEqual(fromCli);
      expect(ambiguous.isError).toBe(true);
      // TOON escapes the comma of a cell.
      expect(ambiguous.content[0].text.replaceAll(String.raw`\,`, ",")).toContain("is exported by 2 modules in scope: src/auth.ts, src/other/auth.ts. Next: add requireModule <module>.");
    } finally {
      await closeSession(child);
    }
  });
});
