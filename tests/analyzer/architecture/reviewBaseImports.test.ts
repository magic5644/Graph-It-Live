import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReviewChange } from "@/analyzer/architecture/reviewBaseImports";
import { recordImports, reuseHeadImports, type HeadImports } from "@/analyzer/architecture/reviewBaseImports";
import { readReviewTrees, type ArchitectureReviewHost } from "@/analyzer/architecture/architectureReview";
import { BranchWatchAnalyzer } from "@/analyzer/BranchWatchAnalyzer";
import { IndexCache, restoreOrBuildIndex } from "@/analyzer/cache/IndexCache";
import { CSharpParser } from "@/analyzer/languages/CSharpParser";
import { GoParser } from "@/analyzer/languages/GoParser";
import { JavaParser } from "@/analyzer/languages/JavaParser";
import { PythonParser } from "@/analyzer/languages/PythonParser";
import { RustParser } from "@/analyzer/languages/RustParser";
import { Parser } from "@/analyzer/Parser";
import { ReviewGateAnalyzer } from "@/analyzer/ReviewGateAnalyzer";
import type { Spider } from "@/analyzer/Spider";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import type { Dependency } from "@/analyzer/types";
import { markUnsettled } from "@/analyzer/utils/unsettledResults";
import { createSpiderDependentsProvider, indexedImports } from "@/mcp/tools/impact";
import { normalizePath } from "@/shared/path";
import { createGitWorkspace, git, removeGitWorkspaces, reviewHost, writeFiles } from "./gitWorkspace";

afterEach(removeGitWorkspaces);

const CARGO = '[package]\nname = "app"\n';
const PYTHON = { "pkg/__init__.py": "", "pkg/a.py": "from pkg import b\n", "pkg/b.py": "X = 1\n", "main.py": "from pkg.a import X\nimport tools\n" };
const RUST = { "Cargo.toml": CARGO, "src/main.rs": "mod a;\nmod b;\nfn main() {}\n", "src/a.rs": "use crate::b::f;\n", "src/b.rs": "pub fn f() {}\n" };
const GO = { "go.mod": "module example.com/app\n", "main.go": 'package main\nimport "example.com/app/z/util"\n', "z/util/m.go": "package util\n", "z/util/n.go": "package util\n" };
const GO_NO_MODULE = { "main.go": 'package main\nimport "example.com/lib/util"\n', "z/util/m.go": "package util\n" };
const JAVA = {
  "app/src/main/java/com/acme/App.java": "package com.acme;\nimport com.acme.lib.Tool;\nclass App {}\n",
  "lib/src/main/java/com/acme/lib/Tool.java": "package com.acme.lib;\npublic class Tool {}\n",
  "old/src/main/java/com/acme/lib/Tool.java": "package com.acme.lib;\npublic class Tool {}\n",
};
const CSHARP = {
  "App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
  "App/Program.cs": "using App.Lib;\nnamespace App;\nclass Program { Tool tool; }\n",
  "App/Tool.cs": "namespace App.Lib;\npublic class Tool {}\n",
};
const TS = {
  "tsconfig.json": '{ "extends": "./base.json" }\n',
  "base.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["lib/*"] } } }\n',
  "app.ts": 'import { a } from "@lib/a";\nimport { b } from "./lib/b";\nimport data from "./data.json";\nexport { a, b, data };\n',
  "lib/a.ts": "export const a = 1;\n", "lib/b.ts": "export const b = 1;\n", "alt/a.ts": "export const a = 2;\n", "data.json": "{}\n",
};

/** [case, base files, edit (null deletes)]: each edit may change what the files it leaves alone resolve to. */
const CASES: [string, Record<string, string>, Record<string, string | null>][] = [
  ["Python: a changed file", PYTHON, { "pkg/a.py": "import main\n" }],
  ["Python: an added module an unchanged import now finds", PYTHON, { "tools.py": "Y = 1\n" }],
  ["Python: an added __init__.py", { ...PYTHON, "ns/c.py": "", "use.py": "from ns import c\n" }, { "ns/__init__.py": "" }],
  ["Python: a package added over a module", { ...PYTHON, "tools.py": "" }, { "tools/__init__.py": "" }],
  ["Python: an added module nearer than the one found", { ...PYTHON, "src/tools.py": "" }, { "tools.py": "" }],
  ["Python: an added submodule named like a value of its package", { "pkg/__init__.py": "b = 1\n", "pkg/a.py": "from . import b\n", "main.py": "from pkg import b\n" }, { "pkg/b.py": "" }],
  ["Python: a deleted target", { ...PYTHON, "tools.py": "", "src/tools.py": "" }, { "tools.py": null }],
  ["Python: a renamed target", { ...PYTHON, "tools.py": "" }, { "tools.py": null, "helpers.py": "" }],
  ["Rust: a changed file", RUST, { "src/b.rs": "use crate::a;\npub fn f() {}\n" }],
  ["Rust: an added lib.rs beside main.rs", { ...RUST, "src/c.rs": "use crate::f;\n" }, { "src/lib.rs": "pub mod b;\npub fn f() {}\n" }],
  ["Rust: a deleted module", { ...RUST, "src/b/mod.rs": "pub fn f() {}\n" }, { "src/b.rs": null }],
  ["Rust: a changed crate name", { ...RUST, "src/lib.rs": "pub mod b;\n", "tests/t.rs": "use app::b::f;\n" }, { "Cargo.toml": '[package]\nname = "other"\n' }],
  ["Go: an added file that sorts first in a package", GO, { "z/util/a.go": "package util\n" }],
  ["Go: a deleted first file of a package", GO, { "z/util/m.go": null }],
  ["Go: a renamed module, its package found by folder name instead", { ...GO, "a/util/m.go": "package util\n" }, { "go.mod": "module example.com/other\n" }],
  ["Go: an added folder without a source that hides a package", GO_NO_MODULE, { "util/README.md": "# util\n" }],
  ["Go: a deleted folder without a source that hid a package", { ...GO_NO_MODULE, ...PYTHON, "a/util/README.md": "# util\n" }, { "a/util/README.md": null }],
  ["Java: an added class nearer than the one found", JAVA, { "app/src/main/java/com/acme/lib/Tool.java": "package com.acme.lib;\npublic class Tool {}\n" }],
  ["Java: a class added to a package imported whole", { ...JAVA, "app/src/main/java/com/acme/All.java": "package com.acme;\nimport com.acme.lib.*;\nclass All { Tool tool; Extra extra; }\n" }, { "lib/src/main/java/com/acme/lib/Extra.java": "package com.acme.lib;\npublic class Extra {}\n" }],
  ["Java: a deleted class another module declares", JAVA, { "lib/src/main/java/com/acme/lib/Tool.java": null }],
  ["Java: a changed ignore file", JAVA, { ".gitignore": "lib/\n" }],
  ["C#: a type moved to another file", CSHARP, { "App/Tool.cs": "namespace App.Lib;\n", "App/Moved.cs": "namespace App.Lib;\npublic class Tool {}\n" }],
  ["C#: a namespace moved between two files of both sides", { ...CSHARP, "App/Other.cs": "namespace App.Other;\npublic class Other {}\n" },
    { "App/Tool.cs": "namespace App.Other;\npublic class Tool {}\n", "App/Other.cs": "namespace App.Lib;\npublic class Other {}\n" }],
  ["C#: a changed project file", CSHARP, { "App/App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><Compile Remove="Tool.cs" /></ItemGroup></Project>\n' }],
  ["TypeScript: a changed file", TS, { "lib/b.ts": 'export { a as b } from "./a";\n' }],
  ["TypeScript: an added file a longer candidate list finds first", { ...TS, "lib/b.ts": "", "lib/b/index.ts": "" }, { "lib/b.tsx": "" }],
  ["TypeScript: a file added in front of a folder index", { ...TS, "use.ts": 'import { x } from "./x";\nexport { x };\n', "x/index.ts": "export const x = 1;\n" }, { "x.ts": "export const x = 2;\n" }],
  ["TypeScript: a changed alias in an extended config with another name", TS, { "base.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["alt/*"] } } }\n' }],
  ["TypeScript: a changed tsconfig", TS, { "tsconfig.json": "{}\n" }],
  ["TypeScript: a deleted asset", TS, { "data.json": null }],
  ["TypeScript: a deleted ignored asset", { ...TS, ".gitignore": "gen/\n", "use.ts": 'import data from "./gen/data.json";\nexport { data };\n', "gen/data.json": "{}\n" }, { "gen/data.json": null }],
  ["TypeScript: a deleted target of another language", { ...TS, "main.ts": 'import "./tools/run.py";\n', "tools/run.py": "" }, { "tools/run.py": null }],
  ["TypeScript: a renamed target", TS, { "lib/b.ts": null, "lib/c.ts": "export const b = 1;\n" }],
  ["TypeScript: an ignored target the base commit does not hold", { ...TS, ".gitignore": "gen/\n", "use.ts": 'import { g } from "./gen/g";\nexport { g };\n' }, { "gen/g.ts": "export const g = 1;\n" }],
  ["TypeScript: a deleted ignored target, another file takes the import", { ...TS, ".gitignore": "x.ts\n", "use.ts": 'import { x } from "./x";\nexport { x };\n', "x.ts": "export const x = 1;\n", "x/index.ts": "export const x = 2;\n" }, { "x.ts": null }],
  ["Vue and Svelte: a renamed component", { "App.vue": '<script>\nimport B from "./B.svelte";\n</script>\n', "B.svelte": "<script></script>\n" }, { "B.svelte": null, "C.svelte": "<script></script>\n" }],
];

const aliasTo = (folder: string): string => JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@lib/*": [`${folder}/*`] } } });
const ALIASED = { "app/a.ts": 'import "@lib/b";\n', "app/lib/b.ts": "", "app/alt/b.ts": "", "app/c.ts": "" };

/** Workspaces (the folder `app`) whose aliases come from a config the base copy cannot read. */
const OUTER_CONFIGS: [string, Record<string, string>, Record<string, string>][] = [
  ["above the workspace, changed", { ...ALIASED, "app/tsconfig.json": '{ "extends": "../base.json" }\n', "base.json": aliasTo("app/lib") }, { "base.json": aliasTo("app/alt") }],
  ["above the workspace, unchanged", { ...ALIASED, "app/tsconfig.json": '{ "extends": "../base.json" }\n', "base.json": aliasTo("app/lib") }, { "app/c.ts": "export {};\n" }],
  ["of an installed package", { ...ALIASED, ".gitignore": "node_modules\n", "app/tsconfig.json": '{ "extends": "cfg/base.json" }\n', "app/node_modules/cfg/base.json": aliasTo("../../lib") }, { "app/c.ts": "export {};\n" }],
  ["of a workspace package linked in node_modules, changed", { ...ALIASED, ".gitignore": "node_modules\n", "app/tsconfig.json": '{ "extends": "cfg/base.json" }\n', "app/cfg/base.json": aliasTo("../lib") }, { "app/cfg/base.json": aliasTo("../alt") }],
];

// The repository root holds the WASM parsers of the languages other than TypeScript.
const parsingHost = (root: string): ArchitectureReviewHost => reviewHost(root, process.cwd());

function reusingHost(root: string): ArchitectureReviewHost {
  const branch = new BranchWatchAnalyzer(root);
  return { ...parsingHost(root), changes: (from, to) => branch.changes(from, to) };
}

const PARSERS = [Parser, PythonParser, RustParser, GoParser, JavaParser, CSharpParser];

/** Runs a review and lists the files whose imports it parses, relative to the tree (workspace or base copy) that holds them. */
async function parsesOf(root: string, review: () => Promise<unknown>): Promise<{ workspace: string[]; copy: string[] }> {
  const spies = PARSERS.map((parser) => vi.spyOn(parser.prototype, "parseImports"));
  try {
    await review();
    const files = spies.flatMap((spy) => spy.mock.calls.map(([file]) => normalizePath(file)));
    const workspace = `${normalizePath(root)}/`;
    const inWorkspace = files.filter((file) => file.startsWith(workspace));
    const inCopy = files.filter((file) => !file.startsWith(workspace));
    return {
      workspace: inWorkspace.map((file) => file.slice(workspace.length)).sort(),
      copy: inCopy.map((file) => file.replace(/^.*?\/graph-it-[^/]*\//, "")).sort(),
    };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

// Spawns git and parses both trees; slow on Windows runners.
describe("readReviewTrees with the imports of the head reused", { timeout: 60_000 }, () => {
  const trees = (host: ArchitectureReviewHost, headRef: string) => readReviewTrees(host, "main", headRef);

  it.each(CASES)("gives the trees a full parse gives: %s", async (_name, base, edit) => {
    const root = createGitWorkspace(base);
    writeFiles(root, edit);
    const parsed = await trees(parsingHost(root), "HEAD");
    expect(parsed.base.imports?.length).toBeGreaterThan(0);
    expect(await trees(reusingHost(root), "HEAD")).toEqual(parsed);

    git(root, "checkout", "-b", "feature");
    git(root, "add", ".");
    git(root, "commit", "--allow-empty", "-m", "edit");
    expect(await trees(reusingHost(root), "feature")).toEqual(await trees(parsingHost(root), "feature"));
  });

  /** Enough files left alone for the edit to stay below the share of stale files that rebuilds a saved index. */
  const UNTOUCHED = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`untouched/f${i}.ts`, "export {};\n"]));

  /** Runs `use` with a spider whose index was restored from the saved one and brought up to date, or built when there is none. */
  async function withSavedIndex<T>(root: string, use: (spider: Spider, fromCache: boolean) => Promise<T>): Promise<T> {
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    try {
      const { fromCache } = await restoreOrBuildIndex(spider, {
        cache: await IndexCache.open(root),
        reverseIndexOptions: { excludeNodeModules: true, ignoreTypeImports: false },
        buildFullIndex: () => spider.buildFullIndex(),
      });
      return await use(spider, fromCache);
    } finally {
      await spider.dispose();
    }
  }

  it.each(CASES)("gives the trees a full parse gives from an index saved before the edit: %s", async (_name, base, edit) => {
    const root = createGitWorkspace({ ...base, ...UNTOUCHED });
    await withSavedIndex(root, async (_spider, fromCache) => expect(fromCache).toBe(false));
    writeFiles(root, edit);
    await withSavedIndex(root, async (spider, fromCache) => {
      // A changed TypeScript config or a renamed Go module or Rust crate discards the saved index.
      expect(fromCache).toBe(!Object.keys(edit).some((file) => ["base.json", "tsconfig.json", "go.mod", "Cargo.toml"].includes(path.basename(file))));
      const host = { ...reusingHost(root), analyzeFile: (file: string) => spider.analyze(file), index: indexedImports(spider, root) };
      expect(await trees(host, "HEAD")).toEqual(await trees(parsingHost(root), "HEAD"));
    });
  });

  it.each(OUTER_CONFIGS)("gives the trees a full parse gives with the aliases of a config %s", async (name, base, edit) => {
    const repository = createGitWorkspace(base);
    const root = path.join(repository, "app");
    if (name.includes("linked")) {
      fs.mkdirSync(path.join(root, "node_modules"));
      fs.symlinkSync(path.join(root, "cfg"), path.join(root, "node_modules/cfg"), "junction");
    }
    writeFiles(repository, edit);
    const parsed = await trees(parsingHost(root), "HEAD");
    expect(parsed.head.imports).toHaveLength(1);
    expect(await trees(reusingHost(root), "HEAD")).toEqual(parsed);
  });

  it.each<[string, string, string[]]>([
    ["reuses the imports when a config above the workspace sets no alias", '{ "compilerOptions": { "strict": true } }', ["c.ts"]],
    ["parses TypeScript again when a config above the workspace cannot be read", "", ["a.ts", "alt/b.ts", "c.ts", "lib/b.ts"]],
  ])("%s", async (_name, config, expected) => {
    // Without content, base.json is a folder: reading it fails on every platform.
    const repository = createGitWorkspace({ ...ALIASED, "app/tsconfig.json": '{ "extends": "../base.json" }\n', [config ? "base.json" : "base.json/keep"]: config });
    writeFiles(repository, { "app/c.ts": "export {};\n" });
    const root = path.join(repository, "app");
    expect((await parsesOf(root, () => trees(reusingHost(root), "HEAD"))).copy).toEqual(expected);
  });

  it("parses in the base copy only the changed file", async () => {
    const root = createGitWorkspace({ ...PYTHON, ...RUST, ...GO, ...JAVA, ...CSHARP, ...TS });
    writeFiles(root, { "pkg/b.py": "X = 2\n" });
    expect((await parsesOf(root, () => trees(reusingHost(root), "HEAD"))).copy).toEqual(["pkg/b.py"]);
  });

  it("parses only the changed file of a workspace that is a subfolder of its repository", async () => {
    const repository = createGitWorkspace(Object.fromEntries(Object.entries(PYTHON).map(([file, text]) => [`app/${file}`, text])));
    const root = path.join(repository, "app");
    writeFiles(root, { "pkg/b.py": "X = 2\n" });
    expect((await parsesOf(root, () => trees(reusingHost(root), "HEAD"))).copy).toEqual(["pkg/b.py"]);
  });

  it("parses every base file when Git cannot list the changes", async () => {
    const root = createGitWorkspace(PYTHON);
    const failing = { ...parsingHost(root), changes: () => Promise.reject(new Error("no list")) };
    expect((await parsesOf(root, () => trees(failing, "HEAD"))).copy).toEqual(Object.keys(PYTHON).sort());
  });

  it("parses again only the language whose manifest changed", async () => {
    const root = createGitWorkspace({ ...PYTHON, ...RUST });
    writeFiles(root, { "Cargo.toml": '[package]\nname = "other"\n' });
    expect((await parsesOf(root, () => trees(reusingHost(root), "HEAD"))).copy).toEqual(["Cargo.toml", "src/a.rs", "src/b.rs", "src/main.rs"]);
  });

  it("runs a review from a restored index with one parse: the changed file, in the base copy (#1032)", async () => {
    const root = createGitWorkspace({ ...PYTHON, ...RUST, ...GO, ...JAVA, ...CSHARP, ...TS });
    writeFiles(root, { "pkg/b.py": "X = 2\n" });
    const spider = () => new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    const indexer = spider();
    const restored = spider();
    try {
      await indexer.buildFullIndex();
      expect(restored.enableReverseIndex(indexer.getSerializedReverseIndex() ?? undefined)).toBe(true);
      const provider = createSpiderDependentsProvider(restored, root, process.cwd());
      const parses = await parsesOf(root, async () => {
        expect(await provider.findFileCycles?.(["pkg/b.py"], "main", "HEAD")).toEqual({ cycles: [], limitations: [] });
        await provider.reviewArchitecture?.(["pkg/b.py"], "main", "HEAD");
      });
      expect(parses).toEqual({ workspace: [], copy: ["pkg/b.py"] });
    } finally {
      await Promise.all([indexer.dispose(), restored.dispose()]);
    }
  });

  const PYTHON_API = (parameters: string): string => `class Service:\n    def init(${parameters}):\n        return 1\n`;
  const PYTHON_CALLER = "from api import Service\n\ndef run():\n    return Service().init()\n";
  const TS_CALLER = 'import { init } from "./api";\nexport const run = () => init();\n';
  // The server learns of a file a moment after it is written: the review must not miss it meanwhile (#1037).
  it.each<[string, Record<string, string>, Record<string, string>, string]>([
    ["a Python caller just written", { "api.py": PYTHON_API("self") }, { "api.py": PYTHON_API("self, force"), "caller.py": PYTHON_CALLER }, "caller.py"],
    ["a Python file that just became a caller", { "api.py": PYTHON_API("self"), "caller.py": "" }, { "api.py": PYTHON_API("self, force"), "caller.py": PYTHON_CALLER }, "caller.py"],
    ["a TypeScript caller just written", { "api.ts": "export function init() {}\n" }, { "api.ts": "export function init(force: boolean) {}\n", "caller.ts": TS_CALLER }, "caller.ts"],
  ])("lists %s before any event tells the open index", async (_name, base, edit, caller) => {
    const root = createGitWorkspace({ ...base, ...UNTOUCHED });
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    try {
      await spider.buildFullIndex();
      writeFiles(root, edit);
      const read = spider.analyzeFromIndex.bind(spider);
      // Slow enough for the callers to be looked up first if the review does not wait.
      vi.spyOn(spider, "analyzeFromIndex").mockImplementation(async (file) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return read(file);
      });

      const review = await new ReviewGateAnalyzer(root, createSpiderDependentsProvider(spider, root, process.cwd()), new Map(), process.cwd()).analyze({ baseRef: "main" });

      const { updated, covered, unverified } = review.symbols.find(({ name }) => name.endsWith("init"))!.consumers;
      expect(JSON.stringify([updated, covered, unverified])).toContain(caller);
    } finally {
      vi.restoreAllMocks();
      await spider.dispose();
    }
  });

  it("parses every base file for a workspace without an index, whose files too large to analyze read as empty", async () => {
    const root = createGitWorkspace(PYTHON);
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).build();
    try {
      const provider = createSpiderDependentsProvider(spider, root, process.cwd());
      expect((await parsesOf(root, async () => provider.findFileCycles?.(["main.py"], "main", "HEAD"))).copy).toEqual(Object.keys(PYTHON).sort());
    } finally {
      await spider.dispose();
    }
  });
});

describe("reuseHeadImports", () => {
  const dependency = (target: string): Dependency => ({ path: target, type: "import", line: 1, module: target });
  const NO_CHANGES: ReviewChange[] = [];

  /** The files `parse` gets for `file` of a base copy that holds `files`, given what the head read for it. */
  async function parsedFor(file: string, read: (root: string) => Dependency[], changes = NO_CHANGES): Promise<string[]> {
    const root = createGitWorkspace({ "a.py": "", "b.py": "" });
    const head: HeadImports = new Map();
    await recordImports(root, async () => read(root), head)(path.join(root, file));
    const parsed: string[] = [];
    const parse = async (filePath: string) => {
      parsed.push(path.basename(filePath));
      return [];
    };
    await reuseHeadImports(root, parse, head, changes)(path.join(root, file));
    return parsed;
  }

  it.each<[string, (root: string) => Dependency[], ReviewChange[], string[]]>([
    ["reuses a file whose targets exist at the base", (root) => [dependency(path.join(root, "b.py"))], NO_CHANGES, []],
    ["parses a changed file", (root) => [dependency(path.join(root, "b.py"))], [{ path: "a.py", kind: "modified" }], ["a.py"]],
    ["parses a file with a target the base does not hold", (root) => [dependency(path.join(root, "c.py"))], NO_CHANGES, ["a.py"]],
    ["parses a file with a target outside the workspace, even one that exists", (root) => [dependency(path.dirname(root))], NO_CHANGES, ["a.py"]],
    ["parses a file the index did not answer for", (root) => markUnsettled([dependency(path.join(root, "b.py"))]), NO_CHANGES, ["a.py"]],
  ])("%s", async (_name, read, changes, expected) => {
    expect(await parsedFor("a.py", read, changes)).toEqual(expected);
  });

  it("parses a file the head could not read", async () => {
    const root = createGitWorkspace({ "a.py": "" });
    const head: HeadImports = new Map();
    await expect(recordImports(root, () => Promise.reject(new Error("too large")), head)(path.join(root, "a.py"))).rejects.toThrow("too large");
    expect(head.size).toBe(0);
  });
});
