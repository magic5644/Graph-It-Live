import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { findDecoratorsInDb, type DecoratorQuery, type QueryStyle } from "@/analyzer/callgraph/decoratorQuery";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "./treeSitterHarness";

const CLI: QueryStyle = { option: (name) => `--${name}`, next: (args) => `graph-it decorators ${args}`, reindex: "--reindex" };
const MCP: QueryStyle = { option: (name) => name, next: (args) => `graphitlive_find_decorators ${args}`, reindex: "rebuild_index" };

const FILES: Record<string, string> = {
  "src/auth.ts": "export function Auth() { return () => {}; }\nexport function Authz() { return () => {}; }\n",
  "src/a/auth.ts": "export function Auth() { return () => {}; }\n",
  "src/b/auth.ts": "export function Auth() { return () => {}; }\n",
  "src/controllers/users.ts": [
    'import { Auth as A } from "../auth";',
    'import { Get, Injectable, Inject, Input } from "@nestjs/common";',
    "@Injectable()",
    "@A()",
    "export class Users {",
    '  @Get("/users") list() {}',
    "  @Get() static load() {}",
    "  @Input() prop = 1;",
    "  constructor(@Inject() x: X) {}",
    "}",
  ].join("\n"),
  "src/controllers/a-user.ts": 'import { Auth } from "../a/auth";\n@Auth() export class AUser {}\n',
  "src/controllers/b-user.ts": 'import { Auth } from "../b/auth";\n@Auth() export class BUser {}\n',
  "src/abcx.ts": 'import { Authz } from "./auth";\n@Authz() export class Abcx {}\n',
  "src/x/x.ts": 'import { Authz } from "../auth";\n@Authz() export class X {}\n',
  "src/..a.ts": "@Sealed export class Dots {}\n",
  "src/broken.ts": "@Sealed export class Broken {}\nconst = ;\n",
  "src/main.py": "def main():\n    return 1\n",
};

describe("findDecoratorsInDb", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  let root: string;

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-decorator-query-");
    root = normalizePath(harness.root);
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
    await fs.writeFile(path.join(root, "src/gone.ts"), "x");
    indexer.markNotIndexed(`${root}/src/gone.ts`, "typescript", "read failed");
  });

  afterAll(async () => {
    indexer.dispose();
    await harness.dispose();
  });

  const find = (query: DecoratorQuery, style: QueryStyle = CLI) => findDecoratorsInDb(indexer.getDb(), root, query, style);
  const rows = (query: DecoratorQuery) => find(query).applications.map((view) => `${view.file}:${view.decoratorLocation.line}:${view.decoratorLocation.column} @${view.decorator} ${view.target} ${view.declaration}`);

  it("lists class and method applications in path, line, column order with the summary (A5.1, A6.3, A1.7)", () => {
    const result = find({});

    expect(result.applications.map((view) => `${view.file}:${view.decoratorLocation.line} @${view.decorator}`)).toEqual([
      "src/..a.ts:1 @Sealed",
      "src/abcx.ts:2 @Authz",
      "src/broken.ts:1 @Sealed",
      "src/controllers/a-user.ts:2 @Auth",
      "src/controllers/b-user.ts:2 @Auth",
      "src/controllers/users.ts:3 @Injectable",
      "src/controllers/users.ts:4 @Auth",
      "src/controllers/users.ts:6 @Get",
      "src/controllers/users.ts:7 @Get",
      "src/x/x.ts:2 @Authz",
    ]);
    expect(result).toMatchObject({ total: 10, returned: 10, truncated: false, nextOffset: null });
    expect(result.unsupported).toEqual({ property: 1, accessor: 0, parameter: 1, other: 0 });
    expect(result.incompleteFiles).toEqual({ count: 1, first: [{ path: "src/broken.ts", reason: "syntax error at line 2" }] });
    expect(result.notIndexedFiles).toEqual({ count: 1, first: [{ path: "src/gone.ts", reason: "read failed" }] });
    expect(result.skippedFiles).toEqual({ count: 1, byExtension: [{ extension: ".py", count: 1 }] });
  });

  it("shows identities, locations, arguments and paths relative to the workspace (A4.4)", () => {
    const view = find({ decorator: "Get", target: "method" }).applications[0];

    expect(view).toEqual({
      file: "src/controllers/users.ts", decorator: "Get", call: true, target: "method", declaration: "list", className: "Users",
      static: false, visibility: "public",
      identity: { kind: "imported", name: "Get", spelledAs: "Get", module: "@nestjs/common", importedFrom: "@nestjs/common", specifier: "@nestjs/common", via: [], reason: null },
      arguments: [{ status: "resolved", value: "/users", text: '"/users"' }],
      decoratorLocation: { line: 6, column: 3 }, declarationLocation: { line: 6, column: 18 },
    });
  });

  it("matches an aliased import by its identity name (A5.2)", () => {
    expect(rows({ decorator: "Auth" })).toEqual([
      "src/controllers/a-user.ts:2:1 @Auth class AUser",
      "src/controllers/b-user.ts:2:1 @Auth class BUser",
      "src/controllers/users.ts:4:1 @Auth class Users",
    ]);
    expect(find({ decorator: "Auth" }).applications[2].identity).toMatchObject({ spelledAs: "A", module: "src/auth.ts" });
  });

  it("keeps one module by workspace path or package specifier (A5.3)", () => {
    expect(rows({ decorator: "Auth", module: "src/a/auth.ts" })).toEqual(["src/controllers/a-user.ts:2:1 @Auth class AUser"]);
    expect(find({ decorator: "Injectable", module: "@nestjs/common" }).total).toBe(1);
  });

  it("lists namesakes from several modules apart in identities (A5.4, A2.4)", () => {
    expect(find({ decorator: "Auth" }).identities).toEqual([
      { name: "Auth", module: "src/a/auth.ts", kind: "imported", count: 1 },
      { name: "Auth", module: "src/auth.ts", kind: "imported", count: 1 },
      { name: "Auth", module: "src/b/auth.ts", kind: "imported", count: 1 },
    ]);
  });

  it("filters rows by target and leaves unsupported counts alone (A5.13)", () => {
    const result = find({ target: "class" });

    expect(result.applications.every((view) => view.target === "class")).toBe(true);
    expect(result.total).toBe(8);
    expect(result.unsupported).toEqual({ property: 1, accessor: 0, parameter: 1, other: 0 });
  });

  it("counts unsupported targets under the same filters (A1.5)", () => {
    expect(find({ decorator: "Get" }).unsupported).toEqual({ property: 0, accessor: 0, parameter: 0, other: 0 });
    expect(find({ scope: "src/controllers/users.ts" }).unsupported).toEqual({ property: 1, accessor: 0, parameter: 1, other: 0 });
  });

  it.each([
    [{ module: "src/auth.ts" }, CLI, "--module needs --decorator; pass --decorator <name>."],
    [{ module: "src/auth.ts" }, MCP, "module needs decorator; pass decorator <name>."],
    [{ decorator: "Auth", module: "./auth" }, CLI, 'Module "./auth" is a relative specifier; pass the workspace-relative path (e.g. src/auth.ts).'],
  ] as const)("rejects %o (A5.5, A5.3)", (query, style, message) => {
    expect(() => find(query, style)).toThrow(message);
  });

  it("names close decorators with counts when a name matches nothing (A5.6)", () => {
    expect(() => find({ decorator: "Auht" })).toThrow(
      'No application of decorator "Auht" in the workspace (10 files indexed, 1 file incomplete (see incompleteFiles)). Closest names found: Auth (3), Authz (2). Next: run graph-it decorators without --decorator to list all.',
    );
    expect(() => find({ decorator: "Auht" }, MCP)).toThrow("Next: run graphitlive_find_decorators without decorator to list all.");
    expect(() => find({ decorator: "Zzzzzz" })).toThrow("No close name found.");
  });

  it("names every active filter and the count without it (A5.6)", () => {
    expect(() => find({ decorator: "Auth", module: "src/zzz.ts", target: "method" })).toThrow(
      'No application of decorator "Auth" from module "src/zzz.ts" with target method in the workspace; 0 applications without --module, 0 applications without --target, 1 file incomplete (see incompleteFiles).',
    );
    expect(() => find({ decorator: "Injectable", target: "method" })).toThrow("1 application without --target, 1 file incomplete (see incompleteFiles).");
  });

  it("explains an empty scope and its unsupported targets (A5.6)", () => {
    expect(() => find({ scope: "src/auth.ts" })).toThrow('No decorator application found in "src/auth.ts" (1 file indexed, 0 with parse errors).');
    expect(() => find({ decorator: "Input" })).toThrow('No application of decorator "Input" in the workspace (10 files indexed, 1 file incomplete (see incompleteFiles)). 1 on properties not listed.');
  });

  it.each([
    ["src/controllers/users.ts", 4],
    ["src/controllers", 6],
    ["src/controllers/", 6],
    ["src\\controllers", 6],
    ["src/controllers/*.ts", 6],
    ["src/*.ts", 3],
    ["src/**/x.ts", 1],
    ["src/x", 1],
  ])("scopes to %s (A5.7, F-03)", (scope, total) => {
    expect(find({ scope }).total).toBe(total);
  });

  it("never lists src/a/b.ts under src/*.ts nor src/abcx.ts under src/**/x.ts (F-03)", () => {
    expect(find({ scope: "src/*.ts" }).applications.map((view) => view.file)).toEqual(["src/..a.ts", "src/abcx.ts", "src/broken.ts"]);
    expect(find({ scope: "src/**/x.ts" }).applications.map((view) => view.file)).toEqual(["src/x/x.ts"]);
  });

  it("suggests close indexed paths for a scope that matches nothing (A5.8)", () => {
    expect(() => find({ scope: "src/controlers/**" })).toThrow('Scope "src/controlers/**" matches no indexed file. Closest: src/controllers/**. Next: check the path.');
    expect(() => find({ scope: "zzz/qqq" })).toThrow('Scope "zzz/qqq" matches no indexed file. Next: check the path.');
  });

  it.each(["../x", "/etc", "src/../../x/**"])("refuses a scope outside the workspace without showing the root (A5.9, F-08): %s", (scope) => {
    let message = "";
    try {
      find({ scope });
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(`Scope "${scope}" is outside workspace; use a path inside the workspace.`);
  });

  it("refuses a scope that leaves the workspace through a symbolic link (A5.9)", async () => {
    const outside = await fs.mkdtemp(path.join(path.dirname(root), "gil-outside-"));
    try {
      await fs.symlink(outside, path.join(root, "link"), "dir");
      expect(() => find({ scope: "link/**" })).toThrow('Scope "link/**" escapes workspace through a symbolic link; use a path inside the workspace.');
    } finally {
      await fs.rm(path.join(root, "link"), { force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("pages in order, with summaries over the whole result (A6.1, A6.3, A6.5)", () => {
    const all = find({}).applications;
    const first = find({ limit: 4 });
    const second = find({ limit: 4, offset: 4 });
    const last = find({ limit: 4, offset: 8 });

    expect([...first.applications, ...second.applications, ...last.applications]).toEqual(all);
    expect(first).toMatchObject({ total: 10, returned: 4, truncated: true, nextOffset: 4 });
    expect(last).toMatchObject({ returned: 2, truncated: false, nextOffset: null });
    expect(first.identities.reduce((sum, entry) => sum + entry.count, 0)).toBe(10);
  });

  it("refuses an offset past the end (A6.4)", () => {
    expect(() => find({ offset: 10 })).toThrow("Offset 10 is beyond the 10 applications; use --offset 0 to 9.");
    expect(() => find({ offset: 10 }, MCP)).toThrow("use offset 0 to 9.");
  });

  it("keeps a file named ..a.ts inside the workspace (F-07)", () => {
    expect(find({ decorator: "Sealed" }).applications.map((view) => view.file)).toEqual(["src/..a.ts", "src/broken.ts"]);
  });
});

describe("findDecoratorsInDb on stored rows", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-decorator-rows-");
  });
  afterAll(() => harness.dispose());

  type Row = Parameters<CallGraphIndexer["indexFile"]>[5];
  function row(file: string, args: string[], spelled = "D"): NonNullable<Row>["applications"][number] {
    return {
      ordinal: 0, target: "class", declaration: "A", className: null, isStatic: false, visibility: null, spelled, isCall: true,
      identity: { kind: "global", name: spelled, module: null, moduleIsPackage: false, importedFrom: null, specifier: null, via: [], reason: null },
      arguments: args.map((text) => ({ status: "unresolved", text })), decoratorLine: 1, decoratorCol: 1, declarationLine: 1, declarationCol: 8,
    };
  }

  it("escapes invisible and control characters as \\u{XXXX}, keeping backslashes (F-04)", async () => {
    const indexer = await harness.newIndexer();
    try {
      const raw = "a\u001B[2Jb\u0007c\u202Ed\u200Be\u2028f\u009Bg\\h";
      indexer.indexFile([], [], "/w/src/a.ts", "typescript", 1, { applications: [row("/w/src/a.ts", [raw], "Do\u202Ec")], members: [], parseError: null });
      const [view] = findDecoratorsInDb(indexer.getDb(), "/w", {}, CLI).applications;

      expect(view.arguments[0].text).toBe(String.raw`a\u{001B}[2Jb\u{0007}c\u{202E}d\u{200B}e\u{2028}f\u{009B}g\h`);
      expect(view.decorator).toBe(String.raw`Do\u{202E}c`);
      expect(JSON.stringify(view)).not.toMatch(/[\u0000-\u001F\u007F-\u009F\u200B\u202E\u2028]/);
    } finally {
      indexer.dispose();
    }
  });

  it("cuts a page at the byte budget and gives the next offset (F-05)", async () => {
    const indexer = await harness.newIndexer();
    try {
      for (let index = 0; index < 1000; index += 1) {
        const file = `/w/src/f${String(index).padStart(4, "0")}.ts`;
        indexer.indexFile([], [], file, "typescript", 1, { applications: [row(file, Array.from({ length: 20 }, () => "x".repeat(500)))], members: [], parseError: null });
      }
      const result = findDecoratorsInDb(indexer.getDb(), "/w", { limit: 1000 }, CLI);

      expect(result.returned).toBeGreaterThan(0);
      expect(result.returned).toBeLessThan(1000);
      expect(result).toMatchObject({ total: 1000, truncated: true, nextOffset: result.returned });
      expect(Buffer.byteLength(JSON.stringify(result.applications))).toBeLessThanOrEqual(256 * 1024 + 20_000);
    } finally {
      indexer.dispose();
    }
  });

  it.each([
    ['[{"text":"x","status":"resolved","value":[null]}]'],
    ['[{"text":"x","status":"partial","value":{"a":null}}]'],
    ['[{"text":"x","status":"bogus"}]'],
    ['[{"text":"x","status":"partial","value":{"a":{"status":"unresolved"}}}]'],
    ['["plain string"]'],
    ['{"text":"x"}'],
    [`[{"text":"x","status":"resolved","value":${"[".repeat(40)}1${"]".repeat(40)}}]`],
  ])("shows stored arguments of another shape as unreadable instead of failing (F-11): %s", async (stored) => {
    const indexer = await harness.newIndexer();
    try {
      indexer.indexFile([], [], "/w/src/a.ts", "typescript", 1, { applications: [row("/w/src/a.ts", ["ok"])], members: [], parseError: null });
      indexer.getDb().run("UPDATE decorator_applications SET arguments = ?", [stored]);

      expect(findDecoratorsInDb(indexer.getDb(), "/w", {}, CLI).applications[0].arguments).toEqual([{ status: "unresolved", text: "(unreadable)" }]);
    } finally {
      indexer.dispose();
    }
  });

  it("puts only plain names in a hint (F-09)", async () => {
    const indexer = await harness.newIndexer();
    try {
      indexer.indexFile([], [], "/w/src/a.ts", "typescript", 1, { applications: [row("/w/src/a.ts", [], "Auth"), { ...row("/w/src/a.ts", [], "Au$h"), ordinal: 1 }], members: [], parseError: null });

      expect(() => findDecoratorsInDb(indexer.getDb(), "/w", { decorator: "Autj" }, CLI)).toThrow("Closest names found: Auth (1).");
    } finally {
      indexer.dispose();
    }
  });

  it("checks stored rows before use: bad JSON, bad via, rows outside the workspace (F-11)", async () => {
    const indexer = await harness.newIndexer();
    try {
      indexer.indexFile([], [], "/w/src/a.ts", "typescript", 1, { applications: [row("/w/src/a.ts", ["ok"])], members: [], parseError: null });
      indexer.indexFile([], [], "/elsewhere/b.ts", "typescript", 1, { applications: [row("/elsewhere/b.ts", ["out"])], members: [], parseError: null });
      indexer.getDb().run("UPDATE decorator_applications SET arguments = 'not json', via = '[1,' WHERE path = '/w/src/a.ts'");
      const result = findDecoratorsInDb(indexer.getDb(), "/w", {}, CLI);

      expect(result.applications.map((view) => view.file)).toEqual(["src/a.ts"]);
      expect(result.applications[0].arguments).toEqual([{ status: "unresolved", text: "(unreadable)" }]);
      expect(result.applications[0].identity.via).toEqual([]);
    } finally {
      indexer.dispose();
    }
  });

  it("shows the longest arguments the extractor writes", async () => {
    const indexer = await harness.newIndexer();
    try {
      const call = `f("${"\\\\".repeat(300)}")`;
      const list = `[${Array(40).fill(call).join(", ")}]`;
      await harness.indexInto(indexer, { "src/big.ts": `import { Dec } from "lib";\n@Dec(${Array(20).fill(list).join(", ")})\nexport class A {}\n` });
      const stored = indexer.getDb().exec("SELECT length(arguments) FROM decorator_applications")[0].values[0][0];
      expect(stored).toBeGreaterThan(256 * 1024);
      const { applications } = findDecoratorsInDb(indexer.getDb(), normalizePath(harness.root), {}, CLI);
      expect(applications[0].arguments).toHaveLength(20);
    } finally {
      indexer.dispose();
    }
  });

  it("bounds every text an edited index holds", async () => {
    const indexer = await harness.newIndexer();
    try {
      indexer.indexFile([], [], "/w/src/a.ts", "typescript", 1, { applications: [row("/w/src/a.ts", ["ok"])], members: [], parseError: null });
      const db = indexer.getDb();
      const big = "x".repeat(2_200_000);
      const columns = ["declaration", "class_name", "visibility", "spelled", "identity_name", "identity_module", "imported_from", "specifier", "via", "identity_reason", "resolved_type", "arguments"];
      db.run(`UPDATE decorator_applications SET ${columns.map((column) => `${column} = ?`).join(", ")}`, columns.map(() => big));
      db.run("UPDATE file_index SET parse_error = ?, index_error = ?", [big, big]);
      const result = findDecoratorsInDb(db, "/w", {}, CLI);

      expect(result.applications).toHaveLength(1);
      expect(result.applications[0].decorator).toBe(`${"x".repeat(4096)}…`);
      expect(result.applications[0].arguments).toEqual([{ status: "unresolved", text: "(unreadable)" }]);
      expect(JSON.stringify(result.incompleteFiles).length).toBeLessThan(500);
      expect(JSON.stringify(result.notIndexedFiles).length).toBeLessThan(500);
      expect(JSON.stringify(result).length).toBeLessThan(100_000);
    } finally {
      indexer.dispose();
    }
  });

  it("names the rebuild step when the table cannot be read (A9.8)", async () => {
    const indexer = await harness.newIndexer();
    try {
      indexer.getDb().run("DROP TABLE decorator_applications");

      expect(() => findDecoratorsInDb(indexer.getDb(), "/w", {}, CLI)).toThrow("The decorator index cannot be read; rebuild it with --reindex.");
      expect(() => findDecoratorsInDb(indexer.getDb(), "/w", {}, MCP)).toThrow("rebuild it with rebuild_index.");
    } finally {
      indexer.dispose();
    }
  });

  it("works with a Windows drive root (A4.4)", async () => {
    const indexer = await harness.newIndexer();
    try {
      indexer.indexFile([], [], "c:/ws/src/a.ts", "typescript", 1, { applications: [row("c:/ws/src/a.ts", [])], members: [], parseError: null });
      const result = findDecoratorsInDb(indexer.getDb(), "C:\\ws", { scope: "src\\a.ts" }, CLI);

      expect(result.applications.map((view) => view.file)).toEqual(["src/a.ts"]);
    } finally {
      indexer.dispose();
    }
  });
});
