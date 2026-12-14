/**
 * E2E contract of `graph-it decorators` (#867): exit codes, streams, formats, failure wording and parity with
 * graphitlive_find_decorators. Runs the built bundle, as a user does.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getCommandHelp } from "../../src/cli/commandHelp";
import { COMMAND_SPECS } from "../../src/cli/commandSpec";
import { toonToJson } from "../../src/shared/toon";
import { closeSession, startMcpSession } from "../../scripts/mcpSession.mts";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DIST_ENTRY = path.join(REPO_ROOT, "dist/graph-it.js");
const distExists = fs.existsSync(DIST_ENTRY) && fs.existsSync(path.join(REPO_ROOT, "dist/mcpServer.mjs"));

const FILES: Record<string, string> = {
  "package.json": "{}",
  "src/auth.ts": "export function Auth() { return () => {}; }\nexport function Authz() { return () => {}; }\n",
  "src/users.ts": [
    'import { Auth as A } from "./auth";',
    'import { Get, Injectable, Input } from "@nestjs/common";',
    "@Injectable()",
    "@A()",
    "export class Users {",
    '  @Get("/users") list() {}',
    "  @Get() static load() {}",
    "  @Input() x = 1;",
    `  @Get("${"long ".repeat(30)}") long() {}`,
    // Raw control characters in the source text of an argument (ESC sequence, OSC 52, CSI, bidi).
    `  @Get("a\u001B[2Jb\u001B]52;c;Zm9v\u0007c\u009Bd\u202Ee") odd() {}`,
    "}",
  ].join("\n"),
  "src/other.ts": 'import { Authz } from "./auth";\n@Authz() export class Other {}\n',
};

describe.skipIf(!distExists)("graph-it decorators (E2E)", { timeout: 120_000 }, () => {
  let root: string;

  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [DIST_ENTRY, "decorators", "-w", root, "--no-cache", ...args], { encoding: "utf-8" });

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-decorators-")));
    for (const [name, content] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.writeFileSync(path.join(root, name), content);
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it("lists every application grouped by file, with the summary in text (A5.1, A6.6, A1.6)", () => {
    const { status, stdout, stderr } = cli();

    expect(status, stderr).toBe(0);
    expect(stdout.split("\n").slice(0, 2)).toEqual([
      "7 decorator applications (7 rows below): TS/JS on classes and methods, C# attributes on every target.",
      "Not listed: 1 decorator on other targets (property 1, accessor 0, parameter 0, other 0).",
    ]);
    expect(stdout).toContain("`src/users.ts`\n  3:1      `@Injectable()`  -> class `Users` from `@nestjs/common`");
    expect(stdout).toContain('  6:3      `@Get("/users")`  -> method `list` from `@nestjs/common`');
    expect(stdout).toContain("`src/other.ts`");
  });

  it("shortens long arguments to 80 characters in text only (A6.6)", () => {
    const text = cli("--decorator", "Get").stdout;
    const json = JSON.parse(cli("--decorator", "Get", "--format", "json").stdout);
    const longLine = text.split("\n").find((line) => line.includes("long long"));

    expect(longLine).toMatch(/`@Get\("(long )+lon…\)`/);
    expect(json.applications[2].arguments[0].text).toHaveLength(152);
  });

  it("shows terminal control sequences only as \\u{XXXX} in text (F-04)", () => {
    const { stdout } = cli("--decorator", "Get");

    expect(stdout).not.toMatch(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202E]/);
    expect(stdout).toContain(String.raw`a\u{001B}[2Jb\u{001B}]52;c;Zm9v\u{0007}c\u{009B}d\u{202E}e`);
  });

  it("writes json, toon and markdown with the summary fields, results on stdout only (A7.1, A7.3, A7.4)", () => {
    const json = cli("--format", "json");
    const toon = cli("--format", "toon");
    const markdown = cli("--format", "markdown");
    const data = JSON.parse(json.stdout);

    expect([json.status, toon.status, markdown.status]).toEqual([0, 0, 0]);
    expect(data).toMatchObject({ total: 7, returned: 7, truncated: false, nextOffset: null, unsupported: { property: 1 } });
    for (const field of ["total=7", "returned=7", "truncated=false", "nextOffset=null", "unsupported.property=1"]) expect(toon.stdout).toContain(field);
    const lines = toon.stdout.split("\n");
    const start = lines.findIndex((line) => line.startsWith("applications("));
    const rows = toonToJson([lines[start], ...lines.slice(start + 1).filter((line, index, rest) => rest.slice(0, index + 1).every((entry) => entry.startsWith("[")))].join("\n"), { objectName: "applications" });
    expect(rows).toHaveLength(7);
    expect(markdown.stdout).toMatch(/^# Decorator applications\n/);
    expect(markdown.stdout).toContain("| `src/users.ts` | 6 | `@Get` | method | `list` | imported `@nestjs/common` | `\"/users\"` |");
    for (const run of [json, toon, markdown]) expect(run.stderr).not.toMatch(/Indexing|Error/);
  });

  it("pages with one truncation line naming the next offset (A6.1, A6.2)", () => {
    const first = cli("--limit", "3");
    const json = JSON.parse(cli("--limit", "3", "--offset", "3", "--format", "json").stdout);

    expect(first.stdout.trimEnd().split("\n").at(-1)).toBe("Showing 3 of 7 applications. Next: --offset 3 (or --scope / --decorator to narrow).");
    expect(json).toMatchObject({ returned: 3, nextOffset: 6, truncated: true });
  });

  it.each([
    [["--decorator", "Auth"], 0, '"spelledAs": "A"'],
    [["--decorator", "Auth", "--module", "src/auth.ts"], 0, '"module": "src/auth.ts"'],
    [["--decorator", "Get", "--module", "@nestjs/common", "--target", "method"], 0, '"total": 4'],
    [["--scope", "src\\other.ts"], 0, '"total": 1'],
    [["--target", "class"], 0, '"total": 3'],
  ])("filters with %j (A5.2-A5.4, A5.7, A5.13)", (args, status, fragment) => {
    const result = cli(...args, "--format", "json");

    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout).toContain(fragment);
  });

  it.each([
    [["--module", "src/auth.ts"], 1, "Error: --module needs --decorator; pass --decorator <name>.\n"],
    [["--decorator", "Auth", "--module", "./auth"], 1, 'Error: Module "./auth" is a relative specifier; pass the workspace-relative path (e.g. src/auth.ts).\n'],
    [["--decorator", "Auht"], 1, 'Error: No application of decorator "Auht" in the workspace (3 files indexed). Closest names found: Auth (1), Authz (1). Next: run graph-it decorators without --decorator to list all.\n'],
    [["--decorator", "Auth", "--module", "src/x.ts"], 1, 'Error: No application of decorator "Auth" from module "src/x.ts" in the workspace; 1 application without --module.\n'],
    [["--decorator", "Input"], 1, 'Error: No application of decorator "Input" in the workspace (3 files indexed). 1 on properties not listed. No close name found. Next: run graph-it decorators without --decorator to list all.\n'],
    [["--scope", "src/othr.ts"], 1, 'Error: Scope "src/othr.ts" matches no indexed file. Closest: src/other.ts. Next: check the path.\n'],
    [["--scope", "../x"], 5, 'Error: Scope "../x" is outside workspace; use a path inside the workspace.\n'],
    [["--decorater", "X"], 1, "Error: Unknown option --decorater for graph-it decorators. Did you mean --decorator? Run graph-it decorators --help for its options.\n"],
    [["--target", "field"], 1, 'Error: "--target" must be one of class, method; got "field".\n'],
    [["--limit", "0"], 1, 'Error: "--limit" must be >= 1; got 0.\n'],
    [["--limit", "1001"], 1, 'Error: "--limit" must be <= 1000; got 1001.\n'],
    [["--limit", "abc"], 1, 'Error: "--limit" must be a number; got "abc".\n'],
    [["--offset", "-1"], 1, 'Error: "--offset" must be >= 0; got -1.\n'],
    [["--offset", "7"], 1, "Error: Offset 7 is beyond the 7 applications; use --offset 0 to 6.\n"],
    [["--decorator"], 1, "Error: --decorator needs a value. Run graph-it decorators --help for its options.\n"],
    [["--format", "xml"], 4, "Error: graph-it decorators does not write --format xml: use text, json, toon, markdown.\n"],
    [["--target", "module"], 1, 'Error: "--target" must be one of class, method; got "module".\n'],
    [["--decorator", "A", "--decorator", "B"], 1, "Error: --decorator is given twice; pass it once.\n"],
  ])("fails on %j with exit %i and one line, nothing on stdout (A5.5-A5.11 incl. A5.10, A6.4, A7.2)", (args, status, stderr) => {
    const result = cli(...args);

    expect(result.status).toBe(status);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(stderr);
  });

  it("exits 3 when the workspace is not found (A5.12)", () => {
    const result = spawnSync(process.execPath, [DIST_ENTRY, "decorators", "-w", path.join(root, "missing")], { encoding: "utf-8" });

    expect(result.status).toBe(3);
    expect(result.stdout).toBe("");
  });

  it("documents every declared option, the location convention and inventory examples (A4.5, A7.6, A7.7)", () => {
    const help = getCommandHelp("decorators") ?? "";

    for (const option of Object.keys(COMMAND_SPECS.decorators.options)) expect(help).toContain(option);
    expect(help).toContain("line and column of the @");
    expect(help).toMatch(/Examples:\n {2}graph-it decorators\n/);
    expect(help).toContain("graph-it decorators --decorator Injectable --format json");
  });

  it("gives the same answer and the same failures as the MCP tool (A7.5, A8.5, A8.6, F-12)", async () => {
    const question = { decorator: "Get", scope: "src", limit: 3 };
    const fromCli = JSON.parse(cli("--decorator", "Get", "--scope", "src", "--limit", "3", "--format", "json").stdout);
    const fromTool = JSON.parse(spawnSync(process.execPath, [DIST_ENTRY, "tool", "find_decorators", "-w", root, "--no-cache", "--args", JSON.stringify(question), "--format", "json"], { encoding: "utf-8" }).stdout);
    const { child, callTool } = await startMcpSession(DIST_ENTRY, root, root);
    try {
      const fromMcp = JSON.parse((await callTool("graphitlive_find_decorators", { ...question, response_format: "json" })).content[0].text).data;
      const failure = await callTool("graphitlive_find_decorators", { module: "src/auth.ts" });

      for (const answer of [fromTool, fromMcp]) expect(answer).toEqual(fromCli);
      expect(fromMcp.applications[0].arguments[0]).toMatchObject({ value: "/users", text: '"/users"' });
      expect(failure.isError).toBe(true);
      expect(failure.content[0].text).toContain("module needs decorator; pass decorator <name>.");
    } finally {
      await closeSession(child);
    }
  });
});
