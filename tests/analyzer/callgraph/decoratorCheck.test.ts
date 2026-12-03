import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { checkDecoratorsInDb, isCheckResult, queryDecoratorsInDb, type CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import type { DecoratorQuery, QueryStyle } from "@/analyzer/callgraph/decoratorQuery";
import type { DecoratorApplicationRow } from "@/analyzer/callgraph/decoratorTypes";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { renderCheckText } from "@/cli/commands/decoratorsReport";
import { renderToolMarkdown } from "@/mcp/markdownViews";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "./treeSitterHarness";

const CLI: QueryStyle = { option: (name) => `--${name}`, next: (args) => `graph-it decorators ${args}`, reindex: "--reindex" };
const MCP: QueryStyle = { option: (name) => name, next: (args) => `graphitlive_find_decorators ${args}`, reindex: "rebuild_index" };

const FILES: Record<string, string> = {
  "src/auth.ts": "export function Auth() { return () => {}; }\nexport function Controller() { return () => {}; }\nexport function Unused() { return () => {}; }\n",
  "src/other/auth.ts": "export function Auth() { return () => {}; }\n",
  "src/api/users.controller.ts": [
    'import { Auth as Guard, Controller } from "../auth";',
    "@Controller()",
    "export class Users {",
    "  @Guard() list() {}",
    "  create() {}",
    "  private helper() {}",
    "  #secret() {}",
    "  get count() { return 1; }",
    "  constructor() {}",
    "}",
    "export class Plain { run() {} }",
  ].join("\n"),
  "src/api/guarded.controller.ts": [
    'import { Auth, Controller } from "../auth";',
    "@Controller() @Auth()",
    "export class Guarded { open() {} @Auth() closed() {} }",
  ].join("\n"),
  "src/api/namesake.controller.ts": [
    'import { Auth } from "../other/auth";',
    'import { Controller } from "../auth";',
    "@Controller()",
    "export class Namesake { @Auth() other() {} }",
  ].join("\n"),
  "src/api/unproven.controller.ts": [
    'import { Controller } from "../auth";',
    "@Controller()",
    "export class Unproven { @Auth() spelled() {} @a.b.c() nameless() {} }",
  ].join("\n"),
  "src/api/maybe.ts": "@Controller() export class Maybe { go() {} }\n",
  "src/api/broken.ts": "export class Broken { @(f()) m() {} }\n",
  "src/base.ts": [
    'import { Auth } from "./auth";',
    "export class Base { @Auth() inherited() {} }",
    "export class Child extends Base { own() {} }",
  ].join("\n"),
  "src/ambient.d.ts": "export declare class Ambient { run(): void }\n",
  "src/main.py": "def main():\n    return 1\n",
};

describe("checkDecoratorsInDb (#868)", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  let indexer: CallGraphIndexer;
  let root: string;

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-decorator-check-");
    root = normalizePath(harness.root);
    indexer = await harness.newIndexer();
    await harness.indexInto(indexer, FILES);
    await fs.writeFile(path.join(root, "src/api/gone.ts"), "x");
    indexer.markNotIndexed(`${root}/src/api/gone.ts`, "typescript", "read failed");
  });

  afterAll(async () => {
    indexer.dispose();
    await harness.dispose();
  });

  const check = (query: Omit<DecoratorQuery, "require"> & { require: string }, style: QueryStyle = CLI): CheckDecoratorsResult =>
    checkDecoratorsInDb(indexer.getDb(), root, query, style);
  const names = (list: { file: string; className: string | null; name: string }[]) => list.map((entry) => `${entry.file} ${entry.className ? `${entry.className}.` : ""}${entry.name}`);
  const failure = (query: DecoratorQuery, style: QueryStyle = CLI): Error => {
    try {
      queryDecoratorsInDb(indexer.getDb(), root, query, style);
    } catch (error) {
      return error as Error;
    }
    throw new Error("expected a failure");
  };
  const controllerMethods = { require: "Auth", requireModule: "src/auth.ts", scope: "src/api", target: "method" as const, inClassDecorator: "Controller" };

  describe("verdicts (B3)", () => {
    it("gives each eligible method a verdict; an alias satisfies, a namesake does not (B3.1, B3.4)", () => {
      const result = check(controllerMethods);

      expect(result.status).toBe("fail");
      expect(result.counts).toEqual({ checked: 10, satisfied: 2, satisfiedByClass: 0, missing: 5, incomplete: 3 });
      expect(names(result.missing)).toEqual([
        "src/api/guarded.controller.ts Guarded.open",
        "src/api/namesake.controller.ts Namesake.other",
        "src/api/users.controller.ts Users.create",
        "src/api/users.controller.ts Users.helper",
        "src/api/users.controller.ts Users.#secret",
      ]);
    });

    it("marks a spelling or a nameless expression that could be the decorator incomplete, with the decorators (B3.3)", () => {
      const result = check(controllerMethods);

      expect(result.incomplete.map((entry) => `${entry.className}.${entry.name} ${entry.reason} ${entry.decorators.join(",")}`)).toEqual([
        "Maybe.go unresolved-identity Controller",
        "Unproven.spelled unresolved-identity Auth",
        "Unproven.nameless unresolved-identity a.b.c",
      ]);
    });

    it("lists files that failed to parse or index, never as checked, and counts other languages (B3.3)", () => {
      const result = check({ require: "Auth", requireModule: "src/auth.ts", scope: "src", target: "method" });

      expect(result.incompleteFiles.first).toEqual([
        { path: "src/api/broken.ts", reason: "parse-error", detail: "syntax error at line 1" },
        { path: "src/api/gone.ts", reason: "file-not-indexed", detail: "read failed" },
      ]);
      expect(names([...result.missing, ...result.incomplete])).not.toContain("src/api/broken.ts Broken.m");
      expect(result.skippedFiles.byExtension).toEqual([{ extension: ".py", count: 1 }]);
    });

    it("does not follow inheritance and never lists ambient classes (B2.4)", () => {
      const result = check({ require: "Auth", requireModule: "src/auth.ts", scope: "src/base.ts", target: "method" });
      const classes = check({ require: "Controller", scope: "src", target: "class", excludeName: ["Base", "Child"] });

      expect(names(result.missing)).toEqual(["src/base.ts Child.own"]);
      expect(names(classes.missing).some((entry) => entry.includes("Ambient"))).toBe(false);
    });

    it("passes with exit-0 status when nothing is missing, still listing incomplete ones (B4.2, B3.6)", () => {
      const result = check({ require: "Controller", scope: "src/api", target: "class", excludeName: ["Plain"] });

      expect(result.status).toBe("pass");
      expect(result.counts.missing).toBe(0);
      expect(names(result.incomplete)).toEqual(["src/api/maybe.ts Maybe"]);
    });
  });

  describe("selector (B1, B2)", () => {
    it("lets the class decorator satisfy its methods only with classSatisfies (B2.1, B2.2)", () => {
      const without = check({ require: "Auth", requireModule: "src/auth.ts", scope: "src/api/guarded.controller.ts", target: "method" });
      const withClass = check({ require: "Auth", requireModule: "src/auth.ts", scope: "src/api/guarded.controller.ts", target: "method", classSatisfies: true });

      expect(names(without.missing)).toEqual(["src/api/guarded.controller.ts Guarded.open"]);
      expect(withClass.status).toBe("pass");
      expect(names(withClass.satisfiedByClass.first)).toEqual(["src/api/guarded.controller.ts Guarded.open"]);
      expect(withClass.counts).toMatchObject({ satisfied: 1, satisfiedByClass: 1, missing: 0 });
    });

    it("leaves out private, protected and #name methods with publicOnly (B1.4)", () => {
      const result = check({ ...controllerMethods, scope: "src/api/users.controller.ts", publicOnly: true });

      expect(names(result.missing)).toEqual(["src/api/users.controller.ts Users.create"]);
    });

    it("excludes by name or Class.method and reports exclusions that matched nothing (B1.5)", () => {
      const result = check({ ...controllerMethods, scope: "src/api/users.controller.ts", excludeName: ["create", "Users.helper", "Nope.x", "#secret"] });

      expect(result.status).toBe("pass");
      expect(result.unusedExclusions).toEqual(["Nope.x"]);
    });

    it("counts an exclusion as used when another filter also leaves its declaration out", () => {
      const result = check({ ...controllerMethods, scope: "src/api/users.controller.ts", publicOnly: true, excludeName: ["#secret", "Plain.run"] });

      expect(result.unusedExclusions).toEqual([]);
    });

    it("reads Windows separators in scope and requireModule", () => {
      const slashes = check(controllerMethods);

      expect(check({ ...controllerMethods, scope: "src\\api", requireModule: "src\\auth.ts" })).toEqual(slashes);
    });

    it("checks every class of the scope, decorated or not, with target class", () => {
      const result = check({ require: "Controller", scope: "src/api/users.controller.ts", target: "class" });

      expect(names(result.missing)).toEqual(["src/api/users.controller.ts Plain"]);
      expect(result.counts.satisfied).toBe(1);
    });
  });

  describe("pagination (B4.6)", () => {
    it("pages one list, missing then incomplete, with a page straddling both", () => {
      const all = check(controllerMethods);
      const page = check({ ...controllerMethods, offset: 5, limit: 2 });

      expect(all.total).toBe(8);
      expect(page.missing.map((entry) => entry.name)).toEqual([]);
      expect(check({ ...controllerMethods, offset: 4, limit: 2 }).missing.map((entry) => entry.name)).toEqual([all.missing[4].name]);
      const straddling = check({ ...controllerMethods, offset: 4, limit: 2 });
      expect(straddling.incomplete.map((entry) => entry.name)).toEqual([all.incomplete[0].name]);
      expect(straddling).toMatchObject({ returned: 2, truncated: true, nextOffset: 6 });
      expect(page).toMatchObject({ returned: 2, truncated: true, nextOffset: 7 });
    });

    it("refuses an offset past the end", () => {
      expect(failure({ ...controllerMethods, offset: 8 }).message).toBe("Offset 8 is beyond the 8 listed declarations; use --offset 0 to 7.");
    });
  });

  describe("failures (A5.14, A5.15, B1)", () => {
    it.each([
      [{ require: "Auth", decorator: "Auth", scope: "src", target: "method" }, "--decorator and --require cannot be combined; use --require for the check, --decorator for the inventory."],
      [{ require: "Auth", module: "src/auth.ts", scope: "src", target: "method" }, "--module applies to the inventory; with --require pass --requireModule <module>."],
      [{ require: "Auth", scope: "src" }, "Check mode needs --scope and --target with --require; missing: --target. Example: graph-it decorators --require Injectable --scope src/** --target class."],
      [{ require: "Auth" }, "Check mode needs --scope and --target with --require; missing: --scope, --target. Example: graph-it decorators --require Injectable --scope src/** --target class."],
      [{ publicOnly: true }, "--publicOnly applies to the check; pass --require <name> with --scope and --target."],
      [{ requireModule: "src/auth.ts", excludeName: ["x"] }, "--requireModule, --excludeName apply to the check; pass --require <name> with --scope and --target."],
      [{ require: "Auth", scope: "src", target: "method", inClassDecoratorModule: "src/auth.ts" }, "--inClassDecoratorModule needs --inClassDecorator; pass --inClassDecorator <name>."],
      [{ require: "Auth", scope: "src", target: "class", classSatisfies: true }, "--classSatisfies applies to --target method only."],
      [{ require: "Auth", scope: "src", target: "method", requireModule: "./auth" }, 'Module "./auth" is a relative specifier; pass the workspace-relative path (e.g. src/auth.ts).'],
      [{ require: "Autth", scope: "src", target: "method" }, 'Decorator "Autth" has no application, import or declaration in the workspace. Closest names found: Auth (6). Next: check the spelling.'],
      [{ require: "Auth", requireModule: "src/auht.ts", scope: "src", target: "method" }, 'Module "src/auht.ts" of --requireModule matches no indexed file or applied module. Closest: src/auth.ts. Next: check the path.'],
      [{ require: "Auth", scope: "src/api", target: "method" }, 'Decorator "Auth" is exported by 2 modules in scope: src/auth.ts, src/other/auth.ts. Next: add --requireModule <module>.'],
      [{ require: "Auth", requireModule: "src/auth.ts", scope: "src/base.ts", target: "method", inClassDecorator: "Controler" }, 'Decorator "Controler" has no application, import or declaration in the workspace. Closest names found: Controller (5). Next: check the spelling.'],
      [{ require: "Auth", requireModule: "src/auth.ts", scope: "src/base.ts", target: "method", inClassDecorator: "Controller" }, 'No eligible method in "src/base.ts" (1 file, 2 classes). Next: widen --scope or change --inClassDecorator.'],
      [{ require: "Auth", scope: "src/atuh", target: "method" }, 'Scope "src/atuh" matches no indexed file. Closest: src/api/**. Next: check the path.'],
    ] as [DecoratorQuery, string][])("%o", (query, message) => {
      expect(failure(query).message).toBe(message);
    });

    it("exits 2 as a SpiderError for an ambiguous name (B1.6)", () => {
      const error = failure({ require: "Auth", scope: "src/api", target: "method" });

      expect(error).toBeInstanceOf(SpiderError);
      expect((error as SpiderError).code).toBe(SpiderErrorCode.AMBIGUOUS_REFERENCE);
    });

    it("refuses a scope outside the workspace with the inventory words (B1.8)", () => {
      expect(failure({ require: "Auth", scope: "../x", target: "method" }).message).toBe('Scope "../x" is outside workspace; use a path inside the workspace.');
    });

    it("runs a name that is declared but never applied: everything is missing (B1.10)", () => {
      const result = check({ require: "Unused", scope: "src/api/users.controller.ts", target: "class" });

      expect(result.counts).toMatchObject({ checked: 2, missing: 2 });
    });

    it("skips the typo test for a package specifier", () => {
      const result = check({ require: "Injectable", requireModule: "@nestjs/common", scope: "src/api/users.controller.ts", target: "class" });

      expect(result.counts.missing).toBe(2);
    });

    it("names options as MCP parameters through the MCP style (A8.6)", () => {
      expect(failure({ require: "Auth", scope: "src" }, MCP).message).toBe("Check mode needs scope and target with require; missing: target. Example: graphitlive_find_decorators require Injectable scope src/** target class.");
    });
  });

  describe("dispatch", () => {
    it("runs the inventory without require and the check with it", () => {
      const inventory = queryDecoratorsInDb(indexer.getDb(), root, { decorator: "Auth" }, CLI);
      const result = queryDecoratorsInDb(indexer.getDb(), root, controllerMethods, CLI);

      expect(isCheckResult(inventory)).toBe(false);
      expect(isCheckResult(result)).toBe(true);
    });
  });
});

describe("checkDecoratorsInDb on edge inputs (#868)", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;

  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-decorator-check-edge-");
  });

  afterAll(async () => {
    await harness.dispose();
  });

  it("escapes source strings in the result, the text and the markdown", async () => {
    const indexer = await harness.newIndexer();
    try {
      // Written as escapes: the fixture file gets the raw characters, this test file does not.
      const hostile = "a\u001Bb\u202Ec|d`e";
      await harness.indexInto(indexer, {
        "src/auth.ts": "export function Auth() { return () => {}; }\n",
        "src/x.ts": `export class Host { '${hostile}'() {} }\n`,
      });
      const root = normalizePath(harness.root);
      const result = checkDecoratorsInDb(indexer.getDb(), root, { require: "Auth", scope: "src/x.ts", target: "method" }, CLI);
      const outputs = [JSON.stringify(result), renderCheckText(result), renderToolMarkdown("find_decorators", result) ?? ""];

      expect(result.missing[0].name).toBe("a\\u{001B}b\\u{202E}c|d`e");
      for (const output of outputs) expect(output).not.toMatch(/[\u001B\u202E]/);
      const row = (renderToolMarkdown("find_decorators", result) ?? "").split("\n").find((line) => line.includes("Host."));
      expect(row?.split(/(?<!\\)\|/)).toHaveLength(6);
    } finally {
      indexer.dispose();
    }
  });

  it("cuts a page at the byte budget and keeps at least one entry", async () => {
    const indexer = await harness.newIndexer();
    try {
      // A declaration name is kept up to 256 characters: 1,000 of them pass the 256 KB budget.
      const long = "m".repeat(300);
      const methods = Array.from({ length: 1000 }, (_, index) => `${long}${index}() {}`).join(" ");
      await harness.indexInto(indexer, { "src/auth.ts": "export function Auth() { return () => {}; }\n", "src/big.ts": `export class Big { ${methods} }\n` });
      const root = normalizePath(harness.root);
      const first = checkDecoratorsInDb(indexer.getDb(), root, { require: "Auth", scope: "src/big.ts", target: "method", limit: 1000 }, CLI);

      expect(first.counts.missing).toBe(1000);
      expect(first.truncated).toBe(true);
      expect(first.returned).toBeGreaterThan(0);
      expect(first.returned).toBeLessThan(1000);
      expect(first.nextOffset).toBe(first.returned);
      const entryBytes = first.missing.reduce((sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry)), 0);
      expect(entryBytes).toBeLessThanOrEqual(256 * 1024);
    } finally {
      indexer.dispose();
    }
  });

  it("works with a Windows drive root", async () => {
    const indexer = await harness.newIndexer();
    try {
      const application: DecoratorApplicationRow = {
        ordinal: 0, target: "class", declaration: "A", className: null, isStatic: false, visibility: null, spelled: "Auth", isCall: true,
        identity: { kind: "imported", name: "Auth", module: "c:/ws/src/auth.ts", moduleIsPackage: false, importedFrom: "./auth", specifier: "./auth", via: [], reason: null },
        arguments: [], decoratorLine: 1, decoratorCol: 1, declarationLine: 1, declarationCol: 14,
      };
      const members = [
        { ordinal: 0, kind: "class" as const, name: "A", className: null, visibility: null, line: 1, col: 14, classLine: null, classCol: null },
        { ordinal: 1, kind: "class" as const, name: "B", className: null, visibility: null, line: 2, col: 14, classLine: null, classCol: null },
      ];
      indexer.indexFile([], [], "c:/ws/src/a.ts", "typescript", 1, { applications: [application], members, parseError: null });
      indexer.indexFile([], [], "c:/ws/src/auth.ts", "typescript", 1, { applications: [], members: [], parseError: null });
      const result = checkDecoratorsInDb(indexer.getDb(), "C:\\ws", { require: "Auth", requireModule: "src\\auth.ts", scope: "src\\a.ts", target: "class" }, CLI);

      expect(result.counts).toMatchObject({ satisfied: 1, missing: 1 });
      expect(result.missing.map((entry) => `${entry.file} ${entry.name}`)).toEqual(["src/a.ts B"]);
    } finally {
      indexer.dispose();
    }
  });
});
