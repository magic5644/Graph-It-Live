import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexCache, restoreOrBuildIndex } from "@/analyzer/cache/IndexCache";
import { LanguageService } from "@/analyzer/LanguageService";
import { SourceFileCollector } from "@/analyzer/SourceFileCollector";
import type { Spider } from "@/analyzer/Spider";
import { SpiderBuilder } from "@/analyzer/SpiderBuilder";
import type { SerializedReverseIndex } from "@/analyzer/types";
import { normalizePath } from "@/shared/path";

const OPTIONS = { excludeNodeModules: true, ignoreTypeImports: false };
const ACME = "src/main/java/com/acme";
const TOOL = "package com.acme.lib;\npublic class Tool {}\n";
const APP = { [`app/${ACME}/App.java`]: "package com.acme;\nimport com.acme.lib.Tool;\nclass App {}\n" };
const X = "export const x = 1;\n";
const TS = { "x/index.ts": X, "use.ts": 'import { x } from "./x";\nexport { x };\n' };
const PY = { "pkg/__init__.py": "b = 1\n", "pkg/use.py": "from . import b\n" };
const GO = { "go.mod": "module example.com/other\n", "main.go": 'package main\nimport "example.com/app/z/util"\n', "z/util/m.go": "package util\n" };
const RUST = { "Cargo.toml": '[package]\nname = "app"\n', "src/main.rs": "mod a;\nmod b;\nfn main() {}\n", "src/a/mod.rs": "use crate::b::f;\n", "src/b.rs": "pub fn f() {}\n" };
const MOD = { ...GO, "go.mod": "module example.com/app\n", "a/util/m.go": "package util\n" };
const BIN = { "Cargo.toml": RUST["Cargo.toml"], "src/lib.rs": "pub mod b;\n", "src/b.rs": "pub fn f() {}\n", "src/bin/x.rs": "use app::b::f;\nfn main() { f(); }\n" };
const BIG = "// pad\n".repeat(200_000);
const GENERATED = { ".gitignore": "gen/\n", "use.ts": 'import { g } from "./gen/g";\nexport { g };\n' };
const ASSET = { "use.ts": 'import d from "./data.json";\nexport { d };\n' };
const NET = {
  "Core/Core.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
  "Core/Tool.cs": "namespace Core;\npublic class Tool {}\n",
};
const SLN = { "All.sln": 'Project("{F}") = "Core", "Core\\Core.csproj", "{1}"\nEndProject\n' };
const COMMON = { "build/Common.props": "<Project></Project>\n", "App/App.csproj": '<Project><Import Project="..\\build\\Common.props" /></Project>\n' };
const ODD = ["__proto__", "constructor", "a+b (c) [d]"];

type Files = Record<string, string | null>;
interface Case {
  name: string;
  files: Record<string, string>;
  /** File contents to write; null deletes the file. */
  edit: Files;
  /** Files read again, padding never among them; the count is what a too wide rule would raise. */
  read: number;
}

const BASE_URL: Files = { "tsconfig.json": '{"compilerOptions":{"baseUrl":"."}}', "main.ts": 'import { x } from "app/x";\nexport const m = x;\n' };
const DOT_ALIAS = {
  ".gitignore": ".gen/\n",
  "tsconfig.json": '{"compilerOptions":{"paths":{".gen/*":["./.gen/*"]}}}',
  "src/main.ts": 'import { x } from ".gen/g";\nexport const m = x;\n',
};
const CASES: Case[] = [
  { name: "a folder appears under the baseUrl", files: BASE_URL, edit: { "app/x.ts": X }, read: 2 },
  { name: "an ignored folder appears under the baseUrl", files: { ...BASE_URL, ".gitignore": "app/\n" }, edit: { "app/x.ts": X }, read: 1 },
  { name: "an ignored file appears under an alias that starts with a dot", files: DOT_ALIAS, edit: { ".gen/g.ts": X }, read: 1 },
  { name: "a TypeScript file takes over a folder", files: TS, edit: { "x.ts": X }, read: 2 },
  { name: "a TypeScript file gives way to a folder", files: { ...TS, "x.ts": X }, edit: { "x.ts": null }, read: 1 },
  { name: "an ignored file takes over a folder", files: { ...TS, ".gitignore": "x.ts\n" }, edit: { "x.ts": X }, read: 1 },
  { name: "an ignored file gives way to a folder", files: { ...TS, ".gitignore": "x.ts\n", "x.ts": X }, edit: { "x.ts": null }, read: 1 },
  { name: "a Python module takes over a package attribute", files: PY, edit: { "pkg/b.py": "c = 1\n" }, read: 2 },
  { name: "a Python module joins the package every import starts with", files: { ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`app/f${i}.py`, `from app.f${(i + 1) % 20} import a\na = 1\n`])), "main.py": "from app import new\n" }, edit: { "app/new.py": "c = 1\n" }, read: 2 },
  { name: "a Python package takes over an attribute of its parent", files: { "app/__init__.py": "x = 1\n", "main.py": "from app import x\n" }, edit: { "app/x/__init__.py": "a = 1\n" }, read: 2 },
  { name: "a solution file appears", files: NET, edit: SLN, read: 3 },
  { name: "a solution file is ignored", files: { ...NET, ...SLN }, edit: { ".gitignore": "*.sln\n" }, read: 0 },
  { name: "a solution file is no longer ignored", files: { ...NET, ...SLN, ".gitignore": "*.sln\n" }, edit: { ".gitignore": "\n" }, read: 3 },
  { name: "a project that imports a file of a build folder changes", files: { ...NET, ...COMMON }, edit: { "App/App.csproj": COMMON["App/App.csproj"].replace("<Import", '<PropertyGroup /><Import'), "Core/New.cs": "namespace Core;\n" }, read: 4 },
  { name: "a Python package gets its own module", files: { "app/b.py": "c = 1\n", "main.py": "from app import b\n" }, edit: { "app/__init__.py": "b = 1\n" }, read: 2 },
  { name: "a file appears in an ignored folder", files: GENERATED, edit: { "gen/g.ts": X }, read: 1 },
  { name: "a file leaves an ignored folder", files: { ...GENERATED, "gen/g.ts": X }, edit: { "gen/g.ts": null }, read: 1 },
  { name: "a Go package appears in an ignored folder", files: { "go.mod": MOD["go.mod"], "main.go": GO["main.go"], ".gitignore": "z/\n" }, edit: { "z/util/m.go": "package util\n" }, read: 1 },
  { name: "a Rust module appears in an ignored folder", files: { ...RUST, "src/b.rs": '#[path = "../gen/g.rs"]\nmod g;\npub fn f() {}\n', ".gitignore": "gen/\n" }, edit: { "gen/g.rs": "pub fn g() {}\n" }, read: 1 },
  { name: "an asset appears", files: ASSET, edit: { "data.json": "{}\n" }, read: 1 },
  { name: "an asset leaves", files: { ...ASSET, "data.json": "{}\n" }, edit: { "data.json": null }, read: 1 },
  { name: "a Go folder takes over another", files: GO, edit: { "a/util/m.go": "package util\n" }, read: 2 },
  { name: "a Java folder is ignored", files: { ...APP, [`lib/${ACME}/lib/Tool.java`]: TOOL, [`old/${ACME}/lib/Tool.java`]: TOOL }, edit: { ".gitignore": "lib/\n" }, read: 1 },
  { name: "a Java class takes over another", files: { ...APP, [`old/${ACME}/lib/Tool.java`]: TOOL }, edit: { [`lib/${ACME}/lib/Tool.java`]: TOOL }, read: 2 },
  { name: "a C# folder is ignored", files: { "lib/Tool.cs": "namespace Acme.Lib;\npublic class Tool {}\n", "app/App.cs": "using Acme.Lib;\nnamespace Acme.App;\npublic class App { Tool t; }\n" }, edit: { ".gitignore": "lib/\n" }, read: 1 },
  { name: "the C# file of a global using is ignored", files: { "lib/Tool.cs": "namespace Acme.Lib;\npublic class Tool {}\n", "app/App.cs": "namespace Acme.App;\npublic class App { Tool t; }\n", "app/Usings.cs": "global using Acme.Lib;\n" }, edit: { ".gitignore": "Usings.cs\n" }, read: 2 },
  { name: "a Rust file takes over a folder module", files: RUST, edit: { "src/a.rs": "pub fn g() {}\n" }, read: 2 },
  { name: "a crate gets a library root", files: RUST, edit: { "src/lib.rs": "pub mod b;\n" }, read: 3 },
  { name: "names odd in a path or an object", files: { ...Object.fromEntries(ODD.map((name) => [`${name}/index.ts`, X])), "use.ts": ODD.map((name, i) => `import { x as x${i} } from "./${name}";\n`).join("") }, edit: Object.fromEntries(ODD.map((name) => [`${name}.ts`, X])), read: 4 },
  { name: "several files move at once", files: { ...TS, ...PY, "gone.ts": X, "old.ts": 'import "./gone";\n' }, edit: { "x.ts": X, "pkg/b.py": "c = 1\n", "gone.ts": null, "gone/index.ts": X }, read: 6 },
  { name: "nothing moves", files: { ...TS, ".gitignore": "skip.ts\n", "skip.ts": X, "none.ts": 'import "./gone.json";\nimport "./gone";\nimport "react";\n' }, edit: {}, read: 0 },
];

describe("a saved index after files moved", () => {
  let root: string;
  const spiders: Spider[] = [];

  const write = (files: Files) => {
    for (const [file, text] of Object.entries(files)) {
      const target = path.join(root, file);
      if (text === null) { fs.rmSync(target); continue; }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, text);
    }
  };

  const index = async (cache: IndexCache | null) => {
    // Each command is a new process: no parser keeps the ignore rules or the project files of the one before.
    LanguageService.reset();
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    spiders.push(spider);
    const outcome = await restoreOrBuildIndex(spider, { cache, reverseIndexOptions: OPTIONS, buildFullIndex: () => spider.buildFullIndex() });
    return { outcome, answer: answerOf(spider) };
  };

  /** Edges, files and imports without a target, in an order of their own. */
  const answerOf = (spider: Spider) => {
    const { reverseMap, unresolvedImports, fileHashes } = JSON.parse(spider.getSerializedReverseIndex() ?? "") as SerializedReverseIndex;
    const local = (file: string) => path.posix.relative(normalizePath(root), file);
    return [
      ...Object.entries(reverseMap).flatMap(([target, entries]) => entries.map((entry) => `${local(entry.sourcePath)} -> ${local(target)}`)),
      ...Object.entries(unresolvedImports ?? {}).flatMap(([source, specifiers]) => specifiers.map((specifier) => `${local(source)} -x ${specifier}`)),
      ...Object.keys(fileHashes).map(local),
    ].sort((a, b) => a.localeCompare(b));
  };

  const savedIndex = () => path.join(root, ".graph-it/cache/reverse-index.json");

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-moved-")));
    write(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`pad/p${i}.ts`, `export const p${i} = ${i};\n`])));
  });

  afterEach(async () => {
    await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each(CASES)("answers like a new index when $name", async ({ files, edit, read }) => {
    write(files);
    const before = await index(await IndexCache.open(root));
    write(edit);

    const saved = await index(await IndexCache.open(root));
    const next = await index(await IndexCache.open(root));
    const fresh = await index(null);

    expect(saved.answer).toEqual(fresh.answer);
    expect(saved.outcome).toMatchObject({ fromCache: true, filesAnalyzed: read });
    expect(next.answer).toEqual(fresh.answer);
    expect(next.outcome).toMatchObject({ fromCache: true, filesAnalyzed: 0 });
    if (Object.keys(edit).length > 0) expect(fresh.answer).not.toEqual(before.answer);
  }, 60_000);

  it.each<Pick<Case, "name" | "files" | "edit">>([
    { name: "a module is renamed", files: MOD, edit: { "go.mod": GO["go.mod"] } },
    { name: "a module gets its name back", files: { ...MOD, "go.mod": GO["go.mod"] }, edit: { "go.mod": MOD["go.mod"] } },
    { name: "a module file is deleted", files: MOD, edit: { "go.mod": null } },
    { name: "a module file grows above the limit", files: MOD, edit: { "go.mod": BIG + MOD["go.mod"] } },
    { name: "a nested module file appears", files: MOD, edit: { "z/go.mod": "module example.com/z\n", "z/use.go": 'package z\nimport "example.com/z/util"\n' } },
    { name: "a crate is renamed", files: BIN, edit: { "Cargo.toml": '[package]\nname = "other"\n' } },
    { name: "a crate gets its name back", files: { ...BIN, "Cargo.toml": '[package]\nname = "other"\n' }, edit: { "Cargo.toml": BIN["Cargo.toml"] } },
    { name: "a crate names its library", files: BIN, edit: { "Cargo.toml": `${BIN["Cargo.toml"]}[lib]\nname = "other"\n` } },
    { name: "a crate file is deleted", files: BIN, edit: { "Cargo.toml": null } },
  ])("builds again when $name", async ({ files, edit }) => {
    write(files);
    const before = await index(await IndexCache.open(root));
    write(edit);

    const saved = await index(await IndexCache.open(root));
    const next = await index(await IndexCache.open(root));
    const fresh = await index(null);

    expect(saved.outcome).toMatchObject({ fromCache: false });
    expect(saved.answer).toEqual(fresh.answer);
    expect(next.answer).toEqual(fresh.answer);
    expect(next.outcome).toMatchObject({ fromCache: true, filesAnalyzed: 0 });
    expect(fresh.answer).not.toEqual(before.answer);
  }, 60_000);

  it.each([
    { name: "go.mod", files: MOD, edit: { "go.mod": `${MOD["go.mod"]}\ngo 1.22\n` }, read: 0 },
    { name: "Cargo.toml", files: BIN, edit: { "Cargo.toml": `${BIN["Cargo.toml"]}version = "0.2.0"\n` }, read: 1 },
  ])("keeps the index when $name changes and not its name", async ({ files, edit, read }) => {
    write(files);
    const before = await index(await IndexCache.open(root));
    write(edit);

    const saved = await index(await IndexCache.open(root));

    expect(saved.outcome).toMatchObject({ fromCache: true, filesAnalyzed: read });
    expect(saved.answer).toEqual(before.answer);
  }, 60_000);

  it("writes the index again when only the list of ignored files changed", async () => {
    write({ ...TS, ".gitignore": "alone.ts\n" });
    await index(await IndexCache.open(root));
    write({ "alone.ts": X });

    const { outcome } = await index(await IndexCache.open(root));

    expect(outcome).toMatchObject({ fromCache: true, filesAnalyzed: 0 });
    expect((JSON.parse(fs.readFileSync(savedIndex(), "utf8")) as { ignoredFiles?: string[] }).ignoredFiles).toEqual([normalizePath(path.join(root, "alone.ts"))]);
  }, 60_000);

  it("reads the importer again, not the file outside, when the saved specifier leaves the workspace", async () => {
    write(TS);
    await index(await IndexCache.open(root));
    const saved = JSON.parse(fs.readFileSync(savedIndex(), "utf8")) as SerializedReverseIndex;
    for (const entry of Object.values(saved.reverseMap).flat()) entry.module = "../outside/s";
    fs.writeFileSync(savedIndex(), JSON.stringify(saved));
    write({ "x.ts": X });

    const { answer } = await index(await IndexCache.open(root));

    expect(answer).toContain("use.ts -> x.ts");
  }, 60_000);

  it.each([["a path outside the workspace", "/etc/other.ts"], ["a number", 1]])("builds again when the saved list of ignored files holds %s", async (_, forged) => {
    write(TS);
    await index(await IndexCache.open(root));
    const saved = JSON.parse(fs.readFileSync(savedIndex(), "utf8")) as SerializedReverseIndex;
    fs.writeFileSync(savedIndex(), JSON.stringify({ ...saved, ignoredFiles: [forged] }));

    expect((await index(await IndexCache.open(root))).outcome).toMatchObject({ fromCache: false });
  }, 60_000);

  it("keeps the indexed files a partial list leaves out", async () => {
    write({ ...TS, ".gitignore": "" });
    const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
    spiders.push(spider);
    await spider.buildFullIndex();
    write({ ".gitignore": "x/\n" });
    const use = path.join(root, "use.ts");

    expect(await spider.validateReverseIndex(0.2, [use])).toMatchObject({ staleFiles: [], missingFiles: [] });
    expect((await spider.validateReverseIndex(0.2, [use], undefined, []))?.missingFiles).toEqual([normalizePath(path.join(root, "x/index.ts"))]);
  }, 60_000);

  describe("while a server is open", () => {
    const SILENT = /^gen\/|^z\/util|\.json$/;

    const open = async (files: Files) => {
      write(files);
      LanguageService.reset();
      const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
      spiders.push(spider);
      await spider.buildFullIndex();
      return spider;
    };
    /** Writes the files, and tells the ones a watcher sees: neither ignored folders nor assets. */
    const move = (spider: Spider, edit: Files) => {
      write(edit);
      for (const file of Object.keys(edit)) if (!SILENT.test(file)) spider.noteMovedFile(path.join(root, file));
    };

    it.each(CASES)("answers like a new index when $name", async ({ files, edit }) => {
      const spider = await open(files);
      move(spider, edit);

      await spider.reviewMovedFiles();
      const live = answerOf(spider);
      const walk = vi.spyOn(SourceFileCollector.prototype, "collectIndexedFiles");
      const again = await spider.reviewMovedFiles();
      const walks = walk.mock.calls.length;
      walk.mockRestore();

      expect(live).toEqual((await index(null)).answer);
      expect(again).toEqual({ reread: [], removed: [] });
      expect(walks).toBe(0);
    }, 60_000);

    it.each(CASES.filter(({ files, edit }) => ".gitignore" in edit || ".gitignore" in files))("answers like a new index when $name, then the ignore rules go", async ({ files, edit }) => {
      const spider = await open(files);
      move(spider, edit);
      await spider.reviewMovedFiles();
      move(spider, { ".gitignore": "" });
      await spider.reviewMovedFiles();

      expect(answerOf(spider)).toEqual((await index(null)).answer);
    }, 60_000);

    it("keeps an ignored C# file out when its event comes", async () => {
      const app = "using Acme.Lib;\nnamespace Acme.App;\npublic class Gen { Tool t; }\n";
      const spider = await open({ "lib/Tool.cs": "namespace Acme.Lib;\npublic class Tool {}\n", "app/Gen.cs": app, ".gitignore": "Gen.cs\n" });
      const before = answerOf(spider);
      write({ "app/Gen.cs": `${app}// edited\n` });

      await spider.reanalyzeDependentsOf(path.join(root, "app/Gen.cs"), "change");
      await spider.reanalyzeDependentsOf(path.join(root, "app/Gen.cs"), "create");
      await spider.reviewMovedFiles();

      expect(answerOf(spider)).toEqual(before);
    }, 60_000);

    it.each([20, 40])("follows %i files of one burst in one pass", async (count) => {
      const names = Array.from({ length: count }, (_, i) => i);
      const spider = await open(Object.fromEntries(names.map((i) => [`use/u${i}.ts`, `import "../m/f${i}";\n`])));
      const walk = vi.spyOn(SourceFileCollector.prototype, "collectIndexedFiles");
      move(spider, Object.fromEntries(names.map((i) => [`m/f${i}.ts`, X])));

      const [first, second] = await Promise.all([spider.reviewMovedFiles(), spider.reviewMovedFiles()]);
      const walks = walk.mock.calls.length;
      walk.mockRestore();

      expect(walks).toBe(1);
      expect(second).toBe(first);
      expect(first.reread).toHaveLength(2 * count);
      expect(answerOf(spider)).toEqual((await index(null)).answer);
    }, 60_000);

    it("reviews again after a failure, and is not settled until then", async () => {
      const spider = await open(TS);
      expect(await spider.isIndexSettled()).toBe(true);
      move(spider, { "x.ts": X });
      const walk = vi.spyOn(SourceFileCollector.prototype, "collectIndexedFiles").mockRejectedValueOnce(new Error("disk gone"));

      await expect(spider.reviewMovedFiles()).rejects.toThrow("disk gone");
      walk.mockRestore();
      expect(spider.hasMovedFiles).toBe(true);
      expect(await spider.isIndexSettled()).toBe(false);

      await spider.reviewMovedFiles();
      expect(answerOf(spider)).toContain("use.ts -> x.ts");
      expect(await spider.isIndexSettled()).toBe(true);
    }, 60_000);

    it("reviews again when the indexing was cancelled midway", async () => {
      const spider = await open(TS);
      move(spider, { "x.ts": X });
      const reindex = vi.spyOn(spider, "reindexStaleFiles").mockImplementationOnce(async () => { spider.cancelIndexing(); return 0; });

      await expect(spider.reviewMovedFiles()).rejects.toThrow("cancelled");
      reindex.mockRestore();
      await spider.reviewMovedFiles();
      expect(answerOf(spider)).toContain("use.ts -> x.ts");
    }, 60_000);

    it("is not settled when a config changed and nothing applied it", async () => {
      const spider = await open(MOD);
      write({ "go.mod": GO["go.mod"] });

      expect(await spider.isIndexSettled()).toBe(false);
    }, 60_000);

    it("is settled once a deleted config is followed", async () => {
      write({ "pkg/package.json": '{"name":"pkg"}', "pkg/i.ts": X });
      // Older than the index, as in a real project.
      fs.utimesSync(path.join(root, "pkg/package.json"), 1, 1);
      const spider = await open(TS);
      expect(await spider.isIndexSettled()).toBe(true);
      fs.rmSync(path.join(root, "pkg"), { recursive: true });
      spider.handleFileDeleted(path.join(root, "pkg/i.ts"));
      expect(await spider.isIndexSettled()).toBe(false);

      await spider.handleResolverConfigChange(path.join(root, "pkg/package.json"));
      expect(await spider.isIndexSettled()).toBe(true);
    }, 60_000);

    it.each(["never built", "cleared"])("leaves an index that was %s to its next build", async (state) => {
      write(TS);
      LanguageService.reset();
      const spider = new SpiderBuilder().withRootDir(root).withExtensionPath(process.cwd()).withReverseIndex(true).build();
      spiders.push(spider);
      if (state === "cleared") {
        await spider.buildFullIndex();
        spider.clearCache();
      }
      move(spider, { "x.ts": X });
      await spider.reanalyzeFile(path.join(root, "x.ts"));

      expect(await spider.reviewMovedFiles()).toEqual({ reread: [], removed: [] });
      expect(spider.getCacheStats().reverseIndexStats?.indexedFiles).toBe(1);
      expect(spider.hasMovedFiles).toBe(true);
      await spider.buildFullIndex();
      await spider.reviewMovedFiles();
      expect(answerOf(spider)).toEqual((await index(null)).answer);
      expect(spider.hasMovedFiles).toBe(false);
    }, 60_000);

    it("leaves the files noted while the index is being built", async () => {
      const spider = await open(TS);
      move(spider, { "x.ts": X });
      const build = spider.buildFullIndex();

      expect(await spider.reviewMovedFiles()).toEqual({ reread: [], removed: [] });
      expect(spider.hasMovedFiles).toBe(true);
      await build;
      await spider.reviewMovedFiles();
      expect(answerOf(spider)).toContain("use.ts -> x.ts");
    }, 60_000);
  });
});
