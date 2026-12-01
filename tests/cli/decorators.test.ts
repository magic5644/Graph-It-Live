import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DecoratorApplicationView, FindDecoratorsResult } from "@/analyzer/callgraph/decoratorQuery";
import { run } from "@/cli/commands/decorators";
import { renderDecoratorsText } from "@/cli/commands/decoratorsReport";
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
      "3 decorator applications on classes and methods (3 rows below).",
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

    expect(text).toContain("2,431 decorator applications on classes and methods (1 row below).");
    expect(text).toContain("Not listed: 6 decorators on other targets (property 3, accessor 1, parameter 2, other 0).");
    expect(text).toContain("Incomplete files: 22: `src/x.ts` (`syntax error at line 2`), and 21 more");
    expect(text).toContain("Files not indexed: 1: `src/y.ts` (`read failed`)");
    expect(text).toContain("Files of other languages, not read for decorators: 3 (.py 2, .vue 1).");
    expect(text.trimEnd().split("\n").at(-1)).toBe("Showing 1 of 2,431 applications. Next: --offset 100 (or --scope / --decorator to narrow).");
  });
});

describe.runIf(HAS_WASM)("graph-it decorators run()", () => {
  let root: string;
  const runtime = () => ({ workspaceRoot: root }) as unknown as CliRuntime;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cli-deco-")));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "package.json"), "{}");
    fs.writeFileSync(path.join(root, "src/a.ts"), 'function D() { return () => {}; }\n@D("/users") export class A {}\n');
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

  it("reads number options and names a bad value with its CLI option", async () => {
    expect(JSON.parse(await run(["--limit", "1", "--offset", "0"], runtime(), "json"))).toMatchObject({ returned: 1 });
    await expect(run(["--limit", "x"], runtime(), "text")).rejects.toThrow('"--limit" must be a number; got "x".');
    await expect(run(["--target", "field"], runtime(), "text")).rejects.toThrow('"--target" must be one of class, method; got "field".');
  });
});
