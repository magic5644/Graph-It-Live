/** A running `graph-it serve` keeps the callers of a file through a sequence of edits (#986). */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeSession, startMcpSession } from "../../scripts/mcpSession.mts";

const REPO_ROOT = path.resolve(__dirname, "../..");
const DIST_ENTRY = path.join(REPO_ROOT, "dist/graph-it.js");
const distExists = fs.existsSync(DIST_ENTRY) && fs.existsSync(path.join(REPO_ROOT, "dist/mcpServer.mjs"));
const TIMEOUT_MS = 240_000;
const WAIT = { timeout: 30_000, interval: 200 };
/** Enough unrelated files to stay under the 20 % share that rebuilds the call graph from scratch and hides the defect. */
const UNRELATED_FILES = 30;

interface Project {
  target: string;
  source: string;
  comment: string;
  /** Path and source of the caller file `name`, holding one caller per function name. */
  caller: (name: string, functions: string[]) => [file: string, source: string];
  extra?: Record<string, string>;
}

const PROJECTS: Record<string, Project> = {
  typescript: {
    target: "src/service.ts",
    source: "export class Service {\n  init(): void {}\n}\n",
    comment: "//",
    caller: (name, functions) => [`src/${name}.ts`, 'import { Service } from "./service";\n'
      + functions.map((fn) => `export function ${fn}(): void { const s = new Service(); s.init(); }\n`).join("")],
  },
  python: {
    target: "service.py",
    source: "def init():\n    return 1\n",
    comment: "#",
    caller: (name, functions) => [`${name}.py`, "from service import init\n" + functions.map((fn) => `\ndef ${fn}():\n    return init()\n`).join("")],
  },
  go: {
    target: "service/service.go",
    source: "package service\n\nfunc Init() int { return 1 }\n",
    comment: "//",
    caller: (name, functions) => [`${name}/${name}.go`, `package ${name}\n\nimport "example.com/p/service"\n\n`
      + functions.map((fn) => `func ${fn}() int { return service.Init() }\n`).join("")],
    extra: { "go.mod": "module example.com/p\n\ngo 1.22\n" },
  },
  java: {
    target: "src/main/java/app/core/Service.java",
    source: "package app.core;\npublic class Service {\n  public static void init() {}\n}\n",
    comment: "//",
    caller: (name, functions) => [`src/main/java/app/${name}/Main.java`, `package app.${name};\nimport app.core.Service;\npublic class Main {\n`
      + functions.map((fn) => `  public void ${fn}() { Service.init(); }\n`).join("") + "}\n"],
  },
  rust: {
    target: "src/service.rs",
    source: "pub fn init() -> i32 { 1 }\n",
    comment: "//",
    caller: (name, functions) => [`src/${name}.rs`, "use crate::service::init;\n" + functions.map((fn) => `pub fn ${fn}() -> i32 { init() }\n`).join("")],
    extra: { "Cargo.toml": '[package]\nname = "p"\nversion = "0.1.0"\nedition = "2021"\n', "src/lib.rs": "pub mod service;\npub mod first;\npub mod second;\n" },
  },
  csharp: {
    target: "Core/Service.cs",
    source: "namespace App.Core;\npublic class Service {\n  public static void Init() {}\n}\n",
    comment: "//",
    caller: (name, functions) => [`Use/${name}.cs`, `using App.Core;\nnamespace App.Use;\npublic class ${name} {\n`
      + functions.map((fn) => `  public void ${fn}() { Service.Init(); }\n`).join("") + "}\n"],
    extra: { "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n' },
  },
};

describe.skipIf(!distExists)("MCP server through a sequence of edits (#986, E2E)", { timeout: TIMEOUT_MS }, () => {
  let root = "";
  let session: Awaited<ReturnType<typeof startMcpSession>> | undefined;

  const write = (file: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  };
  const call = async (tool: string, args: Record<string, unknown>) => {
    const result = await session!.callTool(`graphitlive_${tool}`, { ...args, response_format: "json" });
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text).data;
  };

  afterEach(async () => {
    if (session) await closeSession(session.child);
    session = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it.each(Object.entries(PROJECTS))("keeps every caller in %s", async (_language, project) => {
    const { target, source, comment, caller, extra = {} } = project;
    const symbolName = /\binit\b/i.exec(source)![0];
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-mcp-edits-")));
    const files = { "package.json": '{ "name": "edits" }\n', ...extra, [target]: source };
    for (const [file, content] of Object.entries(files)) write(file, content);
    for (let i = 0; i < UNRELATED_FILES; i++) write(`pad/f${i}.ts`, `export const v${i} = 0;\n`);
    write(...caller("first", ["a", "b"]));
    session = await startMcpSession(DIST_ENTRY, root, root);

    const graph = () => call("query_call_graph", { filePath: target, symbolName, direction: "callers", depth: 1 });
    const names = (data: { callers: Array<{ sourceName: string; relation: string }> }) =>
      [...new Set(data.callers.filter((edge) => edge.relation === "CALLS").map((edge) => edge.sourceName))].sort((a, b) => a.localeCompare(b));
    const callersBecome = (expected: string[]) => vi.waitFor(async () => expect(names(await graph())).toEqual(expected), WAIT);
    const importersBecome = (expected: string[]) => vi.waitFor(async () => {
      const { referencingFiles } = await call("find_referencing_files", { targetPath: target });
      const paths = referencingFiles.map((file: { path: string }) => file.path);
      expect(paths).toEqual(expect.arrayContaining(expected));
      expect(paths.filter((file: string) => /first|second/.test(file))).toHaveLength(expected.length);
    }, WAIT);
    const firstLine = (await graph()).symbol.startLine as number;
    let shift = 0;
    /** The callers seen by the first answer that knows the target moved: a later answer could only hide a loss. */
    const editTarget = async (): Promise<string[]> => {
      shift++;
      write(target, `${comment} moved\n`.repeat(shift) + source);
      return vi.waitFor(async () => {
        const data = await graph();
        expect(data.symbol.startLine).toBe(firstLine + shift);
        return names(data);
      }, WAIT);
    };
    const [first] = caller("first", []);
    const [second] = caller("second", []);

    await callersBecome(["a", "b"]);

    // The caller is edited twice, then the target.
    // Written again until seen: the server answers before its watcher is ready.
    await vi.waitFor(async () => {
      write(...caller("first", ["a", "b", "c"]));
      await vi.waitFor(async () => expect(names(await graph())).toEqual(["a", "b", "c"]), { timeout: 5_000, interval: 200 });
    }, { timeout: 60_000, interval: 200 });
    await importersBecome([first]);
    write(...caller("first", ["a", "b", "c", "d"]));
    await callersBecome(["a", "b", "c", "d"]);
    await importersBecome([first]);
    expect(await editTarget()).toEqual(["a", "b", "c", "d"]);

    // A caller is created and another edited, then the target.
    write(...caller("second", ["e"]));
    write(...caller("first", ["a", "b"]));
    await callersBecome(["a", "b", "e"]);
    await importersBecome([first, second]);
    expect(await editTarget()).toEqual(["a", "b", "e"]);

    // A caller is deleted, then the target edited.
    fs.rmSync(path.join(root, second));
    await callersBecome(["a", "b"]);
    await importersBecome([first]);
    expect(await editTarget()).toEqual(["a", "b"]);

    // The target symbol is renamed, then its caller follows.
    const renamed = `${symbolName}2`;
    const rename = (text: string) => text.replaceAll(new RegExp(String.raw`\b${symbolName}\b`, "g"), renamed);
    write(target, rename(source));
    const [file, content] = caller("first", ["a", "b"]);
    write(file, rename(content));
    await vi.waitFor(async () => {
      const data = await call("query_call_graph", { filePath: target, symbolName: renamed, direction: "callers", depth: 1 });
      expect(names(data)).toEqual(["a", "b"]);
    }, WAIT);
    await importersBecome([first]);
  }, TIMEOUT_MS);

  it("answers like a rebuilt index once every kind of watched file was edited", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-mcp-edits-")));
    write("package.json", '{ "name": "edits", "dependencies": { "nuxt": "3" } }\n');
    write(".gitignore", "/components.d.ts\ngen/\n");
    write("lib/useA.ts", "export function useA() { return 1; }\n");
    for (let i = 0; i < UNRELATED_FILES; i++) write(`pad/f${i}.ts`, `export const v${i} = 0;\n`);
    const importer = (file: string, comment = "") =>
      write(file, `export { useA } from "${path.posix.relative(path.posix.dirname(file), "lib/useA")}";\n${comment}`.replace('"lib', '"./lib'));
    // The watcher sees the first three, which a full index leaves out.
    const watchedOnly = [".nuxt/imports.d.ts", ".storybook/preview.ts", "components.d.ts"];
    const unseen = ["gen/g.ts", "tests/fixtures/f.ts", "out-x/o.ts"];
    const indexed = ["auto-imports.d.ts", "src/u.ts"];
    const kinds = [...watchedOnly, ...unseen, ...indexed];
    for (const file of kinds) importer(file);
    session = await startMcpSession(DIST_ENTRY, root, root);

    const importers = async (): Promise<string[]> => {
      const { referencingFiles } = await call("find_referencing_files", { targetPath: "lib/useA.ts" });
      return referencingFiles.map((file: { path: string }) => file.path).sort((a: string, b: string) => a.localeCompare(b));
    };
    const importersBecome = (expected: string[], wait = WAIT) => vi.waitFor(async () => expect(await importers()).toEqual(expected), wait);
    await importersBecome(indexed);

    // Written again until seen: the server answers before its watcher is ready.
    await vi.waitFor(async () => {
      importer("src/v1.ts", `// ${Date.now()}\n`);
      await importersBecome([...indexed, "src/v1.ts"], { timeout: 5_000, interval: 200 });
    }, { timeout: 60_000, interval: 200 });
    for (const file of kinds) importer(file, "// again\n");
    // Each file created after the edits, once seen, shows that the edits before it were handled.
    importer("src/v2.ts");
    await vi.waitFor(async () => expect(await importers()).toContain("src/v2.ts"), WAIT);
    importer("src/v3.ts");
    await vi.waitFor(async () => expect(await importers()).toContain("src/v3.ts"), WAIT);

    const expected = [...indexed, "src/v1.ts", "src/v2.ts", "src/v3.ts"];
    await importersBecome(expected);
    await call("rebuild_index", {});
    await importersBecome(expected);
  }, TIMEOUT_MS);
});
