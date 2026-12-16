import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DecoratorApplicationView, FindDecoratorsResult } from "@/analyzer/callgraph/decoratorQuery";
import { run } from "@/cli/commands/decorators";
import { renderCheckText, renderDecoratorsText } from "@/cli/commands/decoratorsReport";
import type { CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import { CliError } from "@/cli/errors";
import type { CliRuntime } from "@/cli/runtime";
import { workerState } from "@/mcp/shared/state";

const EXTENSION_PATH = path.resolve(__dirname, "..", "..");
const HAS_WASM = fs.existsSync(path.join(EXTENSION_PATH, "dist", "wasm", "sqljs.wasm"));

function view(overrides: Partial<DecoratorApplicationView>): DecoratorApplicationView {
  return {
    file: "src/a.ts", decorator: "D", call: true, target: "class", declaration: "A", className: null, static: false, visibility: null,
    identity: { kind: "imported", name: "D", spelledAs: "D", module: "src/d.ts", importedFrom: "src/d.ts", specifier: "./d", via: [], reason: null },
    arguments: [], decoratorLocation: { line: 1, column: 1 }, declarationLocation: { line: 1, column: 8 },
    ...overrides,
  };
}

function result(applications: DecoratorApplicationView[], overrides: Partial<FindDecoratorsResult> = {}): FindDecoratorsResult {
  return {
    applications, total: applications.length, returned: applications.length, truncated: false, nextOffset: null,
    unsupported: { property: 0, accessor: 0, parameter: 0, other: 0 }, identities: [],
    incompleteFiles: { count: 0, first: [] }, notIndexedFiles: { count: 0, first: [] }, skippedFiles: { count: 0, byExtension: [] },
    ...overrides,
  };
}

describe("renderDecoratorsText", () => {
  it("names the identity kind and reason when no module is known, and spells a bare decorator without parentheses", () => {
    const text = renderDecoratorsText(result([
      view({ call: false, declaration: null, target: "class", identity: { kind: "global", name: "Sealed", spelledAs: "Sealed", module: null, importedFrom: null, specifier: null, via: [], reason: null } }),
      view({ decoratorLocation: { line: 4, column: 3 }, identity: { kind: "unresolved", name: "Gone", spelledAs: "Gone", module: null, importedFrom: null, specifier: "./gone", via: [], reason: 'module "./gone" not found' } }),
      view({ file: "src/b.ts", arguments: [{ status: "unresolved", text: "a`b" }] }),
    ]));

    expect(text.split("\n")).toEqual([
      "3 decorator applications (3 rows below): TS/JS on classes and methods, C# attributes on every target.",
      "Not listed: 0 decorators on other targets (property 0, accessor 0, parameter 0, other 0).",
      "",
      "`src/a.ts`",
      "  1:1      `@Sealed`  -> class (global)",
      "  4:3      `@Gone()`  -> class `A` (unresolved: `module \"./gone\" not found`)",
      "",
      "`src/b.ts`",
      "  1:1      `@D(a'b)`  -> class `A` from `src/d.ts`",
    ]);
  });

  it("says when arguments were not all read or a value was cut", () => {
    const text = renderDecoratorsText(result([
      view({ arguments: [{ status: "resolved", value: 1, text: "1" }], argumentsTruncated: true, argumentCount: 25, capped: true }),
      view({ decoratorLocation: { line: 2, column: 1 }, capped: true }),
    ]));

    expect(text).toContain("`@D(1)` (+24 arguments not read)  -> class");
    expect(text).toContain("`@D()` (values cut at a limit)  -> class");
  });

  it("lists incomplete, not indexed and skipped files, and the truncation line", () => {
    const text = renderDecoratorsText(result([view({})], {
      total: 2_431, nextOffset: 100, truncated: true,
      unsupported: { property: 3, accessor: 1, parameter: 2, other: 0 },
      incompleteFiles: { count: 22, first: [{ path: "src/x.ts", reason: "syntax error at line 2" }] },
      notIndexedFiles: { count: 1, first: [{ path: "src/y.ts", reason: "read failed" }] },
      skippedFiles: { count: 3, byExtension: [{ extension: ".py", count: 2 }, { extension: ".vue", count: 1 }] },
    }));

    expect(text).toContain("2,431 decorator applications (1 row below): TS/JS on classes and methods, C# attributes on every target.");
    expect(text).toContain("Not listed: 6 decorators on other targets (property 3, accessor 1, parameter 2, other 0).");
    expect(text).toContain("Incomplete files: 22: `src/x.ts` (`syntax error at line 2`), and 21 more");
    expect(text).toContain("Files not indexed: 1: `src/y.ts` (`read failed`)");
    expect(text).toContain("Files of other languages, not read for decorators: 3 (.py 2, .vue 1).");
    expect(text.trimEnd().split("\n").at(-1)).toBe("Showing 1 of 2,431 applications. Next: --offset 100 (or --scope / --decorator to narrow).");
  });
});

describe("renderDecoratorsText on C# attributes (#924)", () => {
  const identity = { kind: "imported" as const, name: "Mine", spelledAs: "Mine", module: "src/Sec.cs", importedFrom: "src/Sec.cs", specifier: null, via: [], reason: 'found through "global using Acme.Sec"; project scope not checked; global using in "src/G.cs"', resolvedType: "Acme.Sec.MineAttribute" };

  it("prints the resolved type after the identity, the caveat, named arguments and the target words", () => {
    const text = renderDecoratorsText(result([
      view({ file: "src/Use.cs", target: "return", declaration: "M", identity, arguments: [
        { status: "resolved", value: "a", text: '"a"' },
        { status: "resolved", value: "x", text: '"x"', name: "Roles", nameKind: "property" },
        { status: "resolved", value: 1, text: "1", name: "scope", nameKind: "parameter" },
      ] }),
      view({ file: "src/Use.cs", target: "assembly", declaration: null, decoratorLocation: { line: 9, column: 12 }, call: false, identity: { ...identity, kind: "global", module: null, reason: null, resolvedType: undefined, spelledAs: "Fo\\u{200D}o" } }),
    ])).split("\n");

    expect(text[0]).toBe("2 decorator applications (2 rows below): TS/JS on classes and methods, C# attributes on every target.");
    expect(text).toContain('  1:1      `@Mine("a", Roles = "x", scope: 1)`  -> return value `M` from `src/Sec.cs` as `Acme.Sec.MineAttribute` (`found through "global using Acme.Sec"; project scope not checked; global using in "src/G.cs"`)');
    expect(text).toContain("  9:12     `@Fo\\u{200D}o`  -> assembly (global)");
  });
});

describe("renderCheckText (#868)", () => {
  const declaration = { file: "src/a.ts", target: "method" as const, name: "run", className: "A", line: 3, column: 5 };
  const check = (overrides: Partial<CheckDecoratorsResult> = {}): CheckDecoratorsResult => ({
    status: "fail",
    counts: { checked: 30, satisfied: 25, satisfiedByClass: 22, missing: 2, incomplete: 1 },
    total: 3, returned: 2, truncated: true, nextOffset: 2,
    missing: [declaration, { ...declaration, file: "src/b.ts", name: "Plain", target: "class", className: null }],
    incomplete: [],
    incompleteFiles: { count: 21, first: [{ path: "src/x.ts", reason: "parse-error", detail: "syntax error at line 2" }] },
    skippedFiles: { count: 2, byExtension: [{ extension: ".py", count: 2 }] },
    satisfiedByClass: { count: 22, first: [{ ...declaration, name: "byClass" }] },
    unusedExclusions: ["Nope"],
    ...overrides,
  });

  it("prints the base class of a base-class row and each limitation on its own line (#925)", () => {
    const text = renderCheckText(check({
      missing: [],
      incomplete: [{ ...declaration, file: "src/A.cs", reason: "base-class", decorators: ["Authorize"], via: "App.Base" }],
      limitations: ["1 missing C# declarations may have a base class outside the workspace or matched by simple name only; attributes inherited from it are not read."],
    }));

    expect(text).toContain("  3:5      method `A.run`  (base-class: `@Authorize`, via `App.Base`)");
    expect(text).toContain("Limitation: 1 missing C# declarations may have a base class outside the workspace");
    expect(renderCheckText(check())).not.toContain("Limitation:");
  });

  it("prints no empty decorator list when a base-class row names none (#925)", () => {
    const text = renderCheckText(check({ incomplete: [{ ...declaration, reason: "base-class", decorators: [], via: "Other.BaseC" }] }));
    expect(text).toContain("  3:5      method `A.run`  (base-class, via `Other.BaseC`)");
    expect(renderCheckText(check({ incomplete: [{ ...declaration, reason: "base-class", decorators: [] }] }))).toContain("`A.run`  (base-class)");
  });

  it("words the inheritance header by language: TS-only keeps the old line, C# says base classes are read (#925)", () => {
    expect(renderCheckText(check())).toContain("\nDeclared members only, no inheritance.\n");
    const csharp = renderCheckText({ ...check(), csharp: true });
    expect(csharp).toContain("Declared members; C# base classes are read inside the workspace only.");
    expect(csharp).not.toContain("no inheritance");
  });

  it("states the verdict, what could not be checked, the missing rows by file and the next page", () => {
    expect(renderCheckText(check()).split("\n")).toEqual([
      "FAIL: 2 declarations missing the decorator, 30 checked (satisfied 25, satisfied by class 22, incomplete 1).",
      "Declared members only, no inheritance.",
      "Files not checked: 21: `src/x.ts` (parse-error: `syntax error at line 2`), and 20 more",
      "Satisfied by class: 22: `src/a.ts`:3 `A.byClass`, and 21 more",
      "Exclusions that matched nothing: `Nope`",
      "Files of other languages, not checked: 2 (.py 2).",
      "",
      "Missing (2):",
      "`src/a.ts`",
      "  3:5      method `A.run`",
      "`src/b.ts`",
      "  3:5      class `Plain`",
      "",
      "Showing 2 of 3 listed declarations. Next: --offset 2 (or --scope to narrow).",
      "",
      "1 declaration and 21 files could not be checked (see incomplete).",
    ]);
  });

  it("lists incomplete declarations with the decorators that could be the required one, and ends a pass with the same line", () => {
    const text = renderCheckText(check({
      status: "pass", counts: { checked: 1, satisfied: 0, satisfiedByClass: 0, missing: 0, incomplete: 1 }, total: 1, returned: 1, truncated: false, nextOffset: null,
      missing: [], incomplete: [{ ...declaration, reason: "unresolved-identity", decorators: ["Auth", "a.b"] }],
      incompleteFiles: { count: 0, first: [] }, skippedFiles: { count: 0, byExtension: [] }, satisfiedByClass: { count: 0, first: [] }, unusedExclusions: [],
    })).split("\n");

    expect(text).toEqual([
      "PASS: 0 declarations missing the decorator, 1 checked (satisfied 0, satisfied by class 0, incomplete 1).",
      "Declared members only, no inheritance.",
      "",
      "Incomplete (1):",
      "`src/a.ts`",
      "  3:5      method `A.run`  (unresolved-identity: `@Auth`, `@a.b`)",
      "",
      "1 declaration and 0 files could not be checked (see incomplete).",
    ]);
  });
});

describe.runIf(HAS_WASM)("graph-it decorators run()", () => {
  let root: string;
  const runtime = () => ({ workspaceRoot: root }) as unknown as CliRuntime;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cli-deco-")));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.writeFileSync(path.join(root, "src/a.ts"), 'function D() { return () => {}; }\n@D("/users") export class A {}\nexport class B { m() {} }\n');
    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50, extensionPath: EXTENSION_PATH };
    workerState.indexCache = null;
  });

  afterAll(() => {
    workerState.reset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("renders every declared format", async () => {
    expect(await run([], runtime(), "text")).toContain('`@D("/users")`  -> class `A` from `src/a.ts`');
    expect(JSON.parse(await run(["--decorator", "D"], runtime(), "json"))).toMatchObject({ total: 1 });
    expect(await run([], runtime(), "toon")).toContain("total=1");
    expect(await run([], runtime(), "markdown")).toMatch(/^# Decorator applications/);
  });

  it("returns a passing check and throws a failing one with its report and one line (#868, B4.1)", async () => {
    const pass = await run(["--require", "D", "--scope", "src", "--target", "class", "--excludeName", "B", "--publicOnly"], runtime(), "json");
    expect(JSON.parse(pass)).toMatchObject({ status: "pass", counts: { satisfied: 1 } });

    const failure = await run(["--require", "D", "--scope", "src", "--target", "class"], runtime(), "markdown").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).message).toBe("Decorator check failed: 1 declaration misses @D.");
    expect((failure as CliError).output).toMatch(/^# Decorator check: fail/);
    await expect(run(["--require", "D", "--scope", "src", "--target", "method", "--classSatisfies"], runtime(), "text")).rejects.toThrow("Decorator check failed: 1 declaration misses @D.");
    await expect(run(["--excludeName", "x", "--classSatisfies", "yes"], runtime(), "text")).rejects.toThrow("--classSatisfies, --excludeName apply to the check");
  });

  it("reads number options and names a bad value with its CLI option", async () => {
    expect(JSON.parse(await run(["--limit", "1", "--offset", "0"], runtime(), "json"))).toMatchObject({ returned: 1 });
    await expect(run(["--limit", "x"], runtime(), "text")).rejects.toThrow('"--limit" must be a number; got "x".');
    await expect(run(["--target", "field"], runtime(), "text")).rejects.toThrow('"--target" must be one of class, method; got "field".');
  });
});

describe.skipIf(!HAS_WASM)("run on a C# workspace (#924)", () => {
  let root: string;
  const runtime = () => ({ workspaceRoot: root }) as unknown as CliRuntime;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cli-cs-")));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src/G.cs"), "global using Acme.Sec;\n");
    fs.writeFileSync(path.join(root, "src/Sec.cs"), "namespace Acme.Sec;\npublic class MineAttribute : System.Attribute { public MineAttribute(string s) {} }\n");
    fs.writeFileSync(path.join(root, "src/Plain.cs"), "namespace App;\npublic class P { }\n");
    fs.writeFileSync(path.join(root, "src/Use.cs"), 'namespace App;\n[Mine("a\u202Eb", Roles = "x")]\n[Fo\u200Do]\npublic class C { }\n');
    workerState.config = { rootDir: root, excludeNodeModules: true, maxDepth: 50, extensionPath: EXTENSION_PATH };
    workerState.indexCache = null;
  });

  afterAll(() => {
    workerState.reset();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("lists attributes with the resolved type, escapes invisible characters and keeps the reason relative", async () => {
    const text = await run([], runtime(), "text");

    expect(text).toContain("C# attributes on every target.");
    expect(text).toContain('`@Mine("a\\u{202E}b", Roles = "x")`  -> class `C` from `src/Sec.cs` as `Acme.Sec.MineAttribute`');
    expect(text).toContain('global using in "src/G.cs"');
    expect(text).toContain("`@Fo\\u{200D}o`");
    expect(text).not.toMatch(/[\u200D\u202E]/);
    expect(text).not.toContain(root);
  });

  it("checks --require on .cs files: pass, a failure with its report, a bad wildcard and an unknown name", async () => {
    const pass = JSON.parse(await run(["--require", "Mine", "--scope", "src/Use.cs", "--target", "class"], runtime(), "json"));
    expect(pass).toMatchObject({ status: "pass" });
    expect(JSON.stringify(pass)).not.toContain(root);

    const failure = await run(["--require", "Mine", "--scope", "src/Plain.cs", "--target", "class"], runtime(), "text").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CliError);
    expect((failure as CliError).message).toBe("Decorator check failed: 1 declaration misses @Mine.");

    await expect(run(["--require", "Http*x", "--scope", "src", "--target", "class"], runtime(), "text")).rejects.toThrow("wildcard that is not the last character");
    await expect(run(["--decorator", "Mien"], runtime(), "text")).rejects.toThrow("Closest names found: Mine");
  });
});
