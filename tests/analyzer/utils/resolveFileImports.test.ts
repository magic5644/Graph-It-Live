import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { normalizePath, type Dependency, type ILanguageAnalyzer } from "@/analyzer/types";
import { PathResolver } from "@/analyzer/utils/PathResolver";
import { resolveFileImports, resolveTargets } from "@/analyzer/utils/resolveFileImports";

const imp = (module: string, line = 1): Dependency => ({ path: "", type: "import", line, module });

/** Regression tests for #264: imports dropped by the root boundary are counted, not lost. */
describe("resolveFileImports", () => {
  it("keeps a target type-only only while every import of it is (#740)", async () => {
    const analyzer: ILanguageAnalyzer = {
      parseImports: async () => [],
      resolvePath: async () => null,
      resolveImport: async (_from, specifier) => ({ path: `/repo/apps/worker/src/${specifier.replaceAll(/^\.\/|\.ts$/g, "")}.ts`, outsideRoot: false }),
    };
    const typed = (module: string, line: number): Dependency => ({ ...imp(module, line), typeOnly: true });
    const result = await resolveFileImports(analyzer, from, [typed("./a", 1), typed("./a.ts", 2), typed("./b", 3), imp("./b.ts", 4)], insideRoot);
    expect(result.dependencies).toEqual([
      { path: "/repo/apps/worker/src/a.ts", type: "import", line: 1, module: "./a", typeOnly: true },
      { path: "/repo/apps/worker/src/b.ts", type: "import", line: 3, module: "./b" },
    ]);
  });

  it("keeps a target lazy only while every runtime import of it is import() (#741)", async () => {
    const analyzer: ILanguageAnalyzer = {
      parseImports: async () => [],
      resolvePath: async () => null,
      resolveImport: async (_from, specifier) => ({ path: `/repo/apps/worker/src/${specifier.replaceAll(/^\.\/|\.ts$/g, "")}.ts`, outsideRoot: false }),
    };
    const lazy = (module: string, line: number): Dependency => ({ ...imp(module, line), type: "dynamic" });
    const typed = (module: string, line: number): Dependency => ({ ...imp(module, line), typeOnly: true });
    const result = await resolveFileImports(analyzer, from, [lazy("./a", 1), { ...imp("./a.ts", 2), type: "side-effect" }, typed("./b", 3), lazy("./b.ts", 4), lazy("./c", 5), typed("./c.ts", 6)], insideRoot);
    expect(result.dependencies).toEqual([
      { path: "/repo/apps/worker/src/a.ts", type: "side-effect", line: 1, module: "./a" },
      { path: "/repo/apps/worker/src/b.ts", type: "dynamic", line: 3, module: "./b" },
      { path: "/repo/apps/worker/src/c.ts", type: "dynamic", line: 5, module: "./c" },
    ]);
  });

  const from = "/repo/apps/worker/src/a.ts";
  const insideRoot = (p: string) => normalizePath(p).startsWith("/repo/apps/worker/");

  it("keeps in-root imports, deduplicated, and counts boundary drops reported by resolveImport()", async () => {
    const targets: Record<string, { path: string | null; outsideRoot: boolean }> = {
      "./y": { path: "/repo/apps/worker/src/y.ts", outsideRoot: false },
      "./y.ts": { path: "/repo/apps/worker/src/y.ts", outsideRoot: false },
      "@core/x": { path: null, outsideRoot: true },
      "missing": { path: null, outsideRoot: false },
    };
    const analyzer: ILanguageAnalyzer = {
      parseImports: async () => [],
      resolvePath: async () => {
        throw new Error("resolveImport() must be preferred");
      },
      resolveImport: async (_from, specifier) => targets[specifier],
    };

    const result = await resolveFileImports(
      analyzer,
      from,
      [imp("./y", 1), imp("./y.ts", 2), imp("@core/x", 3), imp("@core/x", 4), imp("missing", 5)],
      insideRoot,
    );

    expect(result.dependencies).toEqual([
      { path: "/repo/apps/worker/src/y.ts", type: "import", line: 1, module: "./y" },
    ]);
    expect(result.outOfRootImports).toEqual(["@core/x"]);
    expect(result.unresolvedImports).toEqual(["missing"]);
  });

  it("AC16.1 lists same-line targets by path, whatever order the analyzer resolves them in (#886)", async () => {
    const analyzer: ILanguageAnalyzer = {
      parseImports: () => Promise.resolve([]),
      resolvePath: () => Promise.resolve(null),
      resolvePaths: (_from, specifier) => Promise.resolve(
        ({ "N.Z": ["/repo/z.cs", "/repo/m.cs"], "N.B": ["/repo/b.cs"] })[specifier] ?? ["/repo/y.cs"],
      ),
    };
    const result = await resolveFileImports(analyzer, "/repo/a.cs", [imp("N.Z", 2), imp("N.B", 2), imp("N.Y", 1)], () => true);
    expect(result.dependencies.map((d) => [d.line, d.path])).toEqual([[1, "/repo/y.cs"], [2, "/repo/b.cs"], [2, "/repo/m.cs"], [2, "/repo/z.cs"]]);
  });

  it("keeps source order and first-seen line when resolutions settle out of order", async () => {
    const delays: Record<string, number> = { "./slow": 20, "./fast": 0, "./slow-alias": 5 };
    const targets: Record<string, string> = {
      "./slow": String.raw`C:\repo\apps\worker\src\slow.ts`,
      "./fast": String.raw`C:\repo\apps\worker\src\fast.ts`,
      "./slow-alias": "c:/repo/apps/worker/src/slow.ts",
    };
    const analyzer: ILanguageAnalyzer = {
      parseImports: async () => [],
      resolvePath: async () => null,
      resolveImport: (_from, specifier) =>
        new Promise((resolve) =>
          setTimeout(() => resolve({ path: targets[specifier], outsideRoot: false }), delays[specifier]),
        ),
    };

    const result = await resolveFileImports(
      analyzer,
      from,
      [imp("./slow", 1), imp("./fast", 2), imp("./slow-alias", 3)],
      insideRoot,
    );

    expect(result.dependencies.map((d) => [d.module, d.line, d.path])).toEqual([
      ["./slow", 1, normalizePath(targets["./slow"])],
      ["./fast", 2, normalizePath(targets["./fast"])],
    ]);
  });

  it("applies the boundary itself for analyzers without resolveImport()", async () => {
    const analyzer: ILanguageAnalyzer = {
      parseImports: async () => [],
      resolvePath: async (_from, specifier) =>
        specifier === "../../../core/x" ? "/repo/core/x.py" : null,
    };

    const result = await resolveFileImports(analyzer, from, [imp("../../../core/x"), imp("nowhere")], insideRoot);

    expect(result.dependencies).toEqual([]);
    expect(result.outOfRootImports).toEqual(["../../../core/x"]);
  });

  it("never reports an absolute specifier verbatim (POSIX and Windows)", async () => {
    const analyzer: ILanguageAnalyzer = {
      parseImports: async () => [],
      resolvePath: async () => null,
      resolveImport: async () => ({ path: null, outsideRoot: true }),
    };

    const result = await resolveFileImports(
      analyzer,
      from,
      [imp("/home/dev/repo/core/x.ts"), imp("C:\\Users\\dev\\repo\\core\\z.ts")],
      insideRoot,
    );

    expect(result.outOfRootImports).toEqual(["[external:x.ts]", "[external:z.ts]"]);
    expect(result.outOfRootImports.join(" ")).not.toMatch(/home|Users/);
  });
});

describe("PathResolver.resolveImport", () => {
  let mono: string;
  let worker: string;
  let from: string;

  const write = (relative: string, content = "{}") => {
    const file = path.join(mono, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };

  beforeEach(() => {
    mono = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-boundary-resolver-")));
    worker = path.join(mono, "apps", "worker");
    write("core/src/x.ts", "export const x = 1;");
    write("apps/worker/package.json");
    write(
      "apps/worker/tsconfig.json",
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@core/*": ["../../core/src/*"] } } }),
    );
    write("apps/worker/src/y.ts", "export const y = 2;");
    from = write("apps/worker/src/a.ts", "");
  });
  afterEach(() => fs.rmSync(mono, { recursive: true, force: true }));

  it("flags alias and relative targets outside the root, and resolve() still returns null for them", async () => {
    const resolver = new PathResolver(undefined, true, worker);

    expect(await resolver.resolveImport(from, "@core/x")).toEqual({ path: null, outsideRoot: true });
    expect(await resolver.resolveImport(from, "../../../core/src/x")).toEqual({ path: null, outsideRoot: true });
    expect(await resolver.resolve(from, "@core/x")).toBeNull();
  });

  it("does not flag in-root, unresolvable or node_modules imports", async () => {
    const resolver = new PathResolver(undefined, true, worker);

    expect(await resolver.resolveImport(from, "./y")).toEqual({
      path: normalizePath(path.join(worker, "src", "y.ts")),
      outsideRoot: false,
    });
    expect(await resolver.resolveImport(from, "./missing")).toEqual({ path: null, outsideRoot: false });
    expect(await resolver.resolveImport(from, "lodash")).toEqual({ path: null, outsideRoot: false });
  });

  it("resolves the same alias once the monorepo root is the workspace root", async () => {
    const resolver = new PathResolver(undefined, true, mono);

    expect(await resolver.resolveImport(from, "@core/x")).toEqual({
      path: normalizePath(path.join(mono, "core", "src", "x.ts")),
      outsideRoot: false,
    });
  });
});

describe("resolveTargets and N targets (#886)", () => {
  const from = "/repo/src/Use.cs";
  const inside = (p: string) => normalizePath(p).startsWith("/repo/");
  const multi = (targets: Record<string, string[]>): ILanguageAnalyzer => ({
    parseImports: async () => [],
    resolvePath: async () => null,
    resolvePaths: async (_from, specifier) => targets[specifier] ?? [],
  });

  it("returns every path of resolvePaths, each against the boundary", async () => {
    const analyzer = multi({ "N.P": ["/repo/A.cs", "/elsewhere/B.cs"] });
    expect(await resolveTargets(analyzer, from, "N.P", inside)).toEqual([
      { path: "/repo/A.cs", outsideRoot: false },
      { path: null, outsideRoot: true },
    ]);
  });

  it("wraps resolveImport or resolvePath as one target, and returns a null path for no target", async () => {
    const viaImport: ILanguageAnalyzer = { parseImports: async () => [], resolvePath: async () => null, resolveImport: async () => ({ path: "/repo/x.ts", outsideRoot: false }) };
    expect(await resolveTargets(viaImport, from, "./x")).toEqual([{ path: "/repo/x.ts", outsideRoot: false }]);
    const viaPath: ILanguageAnalyzer = { parseImports: async () => [], resolvePath: async () => "/other/x.ts" };
    expect(await resolveTargets(viaPath, from, "./x", inside)).toEqual([{ path: null, outsideRoot: true }]);
    expect(await resolveTargets(viaPath, from)).toEqual([{ path: "/other/x.ts", outsideRoot: false }]);
  });

  it("maps one import to N targets, dedups by path keeping the first module and line", async () => {
    const analyzer = multi({ "N.P": ["/repo/A.cs", "/repo/B.cs"], "N.Q": ["/repo/B.cs"] });
    const result = await resolveFileImports(analyzer, from, [imp("N.P", 3), imp("N.Q", 5)], inside);
    expect(result.dependencies.map((d) => [d.path, d.module, d.line])).toEqual([["/repo/A.cs", "N.P", 3], ["/repo/B.cs", "N.P", 3]]);
    expect(result.unresolvedImports).toEqual([]);
  });

  it("records an import with no target as unresolved, and an out-of-root one as out of root", async () => {
    const analyzer = multi({ "N.Out": ["/elsewhere/O.cs"] });
    const result = await resolveFileImports(analyzer, from, [imp("N.None"), imp("N.Out")], inside);
    expect(result.unresolvedImports).toEqual(["N.None"]);
    expect(result.outOfRootImports).toEqual(["N.Out"]);
    expect(result.dependencies).toEqual([]);
  });

  it("drops a target equal to the file itself only for an analyzer with resolvePaths", async () => {
    const withPaths = await resolveFileImports(multi({ "N.Self": [from] }), from, [imp("N.Self")], inside);
    expect(withPaths.dependencies).toEqual([]);
    const single: ILanguageAnalyzer = { parseImports: async () => [], resolvePath: async () => from };
    const kept = await resolveFileImports(single, from, [imp("./self")], inside);
    expect(kept.dependencies.map((d) => d.path)).toEqual([from]);
  });
});
