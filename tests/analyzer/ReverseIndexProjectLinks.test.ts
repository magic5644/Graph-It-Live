import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_PROJECT_LINK_ENTRIES, ReverseIndex } from "@/analyzer/ReverseIndex";
import type { Dependency, FileHash, ReverseIndexEntry, SerializedReverseIndex } from "@/analyzer/types";
import { normalizePath } from "@/shared/path";

// #958 D4: project links live in their own maps; every code reader stays as it was.
const root = "/ws";
const hash = { mtime: 1, size: 1 };
const code: Dependency = { path: "/ws/src/b.cs", type: "import", line: 3, module: "N.B" };
const contains: Dependency = { path: "/ws/src/a.cs", type: "contains", line: 1, module: "src/a.cs" };
const project: Dependency = { path: "/ws/lib/Lib.csproj", type: "project", line: 1, module: "lib/Lib.csproj" };

function filled(): ReverseIndex {
  const index = new ReverseIndex(root);
  index.addDependencies("/ws/src/a.cs", [code], hash);
  index.addDependencies("/ws/src/App.csproj", [contains, project], hash);
  index.addDependencies("/ws/Shop.sln", [{ path: "/ws/src/App.csproj", type: "contains", line: 1, module: "src/App.csproj" }], hash);
  return index;
}

describe("project maps", () => {
  it("splits project links from code edges", () => {
    const index = filled();
    expect(index.getReferencingFiles("/ws/src/a.cs")).toEqual([]);
    expect(index.getReferencingFiles("/ws/src/b.cs").map((dep) => dep.path)).toEqual(["/ws/src/a.cs"]);
    expect(index.getProjectLinksTo("/ws/src/a.cs")).toEqual([{ path: "/ws/src/App.csproj", type: "contains", line: 1, module: "src/a.cs" }]);
    expect(index.getProjectLinksTo("/ws/src/App.csproj").map((dep) => dep.path)).toEqual(["/ws/Shop.sln"]);
    expect(index.getProjectLinksTo("/ws/src/b.cs")).toEqual([]);
  });

  it("keeps getCallerCount code-only and O(1); getProjectLinkCount counts project links", () => {
    const index = filled();
    expect(index.getCallerCount("/ws/src/a.cs")).toBe(0);
    expect(index.getCallerCount("/ws/src/b.cs")).toBe(1);
    expect(index.getProjectLinkCount("/ws/src/a.cs")).toBe(1);
    expect(index.getProjectLinkCount("/ws/nowhere.cs")).toBe(0);
  });

  it("returns fresh links from a source only through the opt-in reader", async () => {
    const index = new ReverseIndex(root);
    index.addDependencies(__filename, [contains, code]);
    const stat = await ReverseIndex.getFileHashFromDisk(__filename);
    index.updateFileHash(__filename, stat!);
    expect((await index.getFreshDependencies(__filename))?.map((dep) => dep.type)).toEqual(["import"]);
    expect((await index.getProjectLinksFrom(__filename))?.map((dep) => dep.type)).toEqual(["contains"]);
    expect(await index.getProjectLinksFrom("/ws/never.csproj")).toBeUndefined();
  });

  it("removeDependenciesFromSource clears both maps, empty maps cleaned lazily", () => {
    const index = filled();
    index.removeDependenciesFromSource("/ws/src/App.csproj");
    expect(index.getProjectLinkCount("/ws/src/a.cs")).toBe(0);
    expect(index.getProjectLinksTo("/ws/src/a.cs")).toEqual([]);
    expect(index.getProjectLinksTo("/ws/src/a.cs")).toEqual([]);
  });

  it("round-trips through serialize; a code-only index writes no project section", () => {
    const index = filled();
    const data = index.serialize();
    expect(data.version).toBe(12);
    expect(Object.keys(data.projectReverseMap ?? {}).sort()).toEqual(["/ws/lib/Lib.csproj", "/ws/src/App.csproj", "/ws/src/a.cs"]);
    expect(Object.values(data.reverseMap).flat().every((entry) => entry.type === "import")).toBe(true);
    const back = ReverseIndex.deserialize(JSON.parse(JSON.stringify(data)) as SerializedReverseIndex, root)!;
    expect(back.getProjectLinksTo("/ws/src/a.cs")).toEqual(index.getProjectLinksTo("/ws/src/a.cs"));
    expect(back.getReferencingFiles("/ws/src/b.cs")).toEqual(index.getReferencingFiles("/ws/src/b.cs"));
    const plain = new ReverseIndex(root);
    plain.addDependencies("/ws/a.ts", [{ path: "/ws/b.ts", type: "import", line: 1, module: "./b" }]);
    expect("projectReverseMap" in plain.serialize()).toBe(false);
  });

  it("refuses a version-11 cache: its .csproj entries have no links and look fresh", () => {
    const data = { ...filled().serialize(), version: 11 };
    expect(ReverseIndex.deserialize(data, root)).toBeNull();
  });

  it("re-reads the solutions and projects naming a deleted file", async () => {
    const index = filled();
    index.updateFileHash("/ws/src/App.csproj", hash);
    const result = await index.validateIndex(1, undefined, ["/ws/src/App.csproj"]);
    expect(result.missingFiles).toEqual(["/ws/src/App.csproj"]);
    expect(result.staleFiles).toContain("/ws/Shop.sln");
  });
});

describe("corrupt project section", () => {
  const base = () => filled().serialize();
  const entry = (over: Partial<Record<keyof ReverseIndexEntry, unknown>> = {}) => ({ sourcePath: "/ws/x.csproj", type: "contains", line: 1, module: "x.cs", ...over });
  const withSection = (section: unknown) => ({ ...base(), projectReverseMap: section }) as SerializedReverseIndex;

  it.each([
    ["non-object section", "nope"],
    ["array section", [entry()]],
    ["non-array entries", { "/ws/x.cs": entry() }],
    ["null entry", { "/ws/x.cs": [null] }],
    ["wrong type", { "/ws/x.cs": [entry({ type: "import" })] }],
    ["non-string source", { "/ws/x.cs": [entry({ sourcePath: 7 })] }],
    ["line 0", { "/ws/x.cs": [entry({ line: 0 })] }],
    ["infinite line", { "/ws/x.cs": [entry({ line: Number.POSITIVE_INFINITY })] }],
    ["module over 4096 characters", { "/ws/x.cs": [entry({ module: "m".repeat(4097) })] }],
  ])("%s: null, rebuild", (_name, section) => {
    expect(ReverseIndex.deserialize(withSection(section), root)).toBeNull();
  });

  it(`over ${MAX_PROJECT_LINK_ENTRIES} entries: null`, () => {
    const many = Array.from({ length: MAX_PROJECT_LINK_ENTRIES + 1 }, () => entry());
    expect(ReverseIndex.deserialize(withSection({ "/ws/x.cs": many }), root)).toBeNull();
  });

  it.each<[string, (data: SerializedReverseIndex) => void]>([
    ["a text line", (data) => { data.reverseMap["/ws/a.ts"] = [entry({ type: "import", line: "9" }) as ReverseIndexEntry]; }],
    ["an unknown type", (data) => { data.reverseMap["/ws/a.ts"] = [entry({ type: "x".repeat(9) }) as ReverseIndexEntry]; }],
    ["a module over 4096 characters", (data) => { data.reverseMap["/ws/a.ts"] = [entry({ type: "import", module: "m".repeat(4097) }) as ReverseIndexEntry]; }],
    ["a type-only flag that is a text", (data) => { data.reverseMap["/ws/a.ts"] = [entry({ type: "import", typeOnly: "yes" }) as ReverseIndexEntry]; }],
    ["a null entry", (data) => { data.reverseMap["/ws/a.ts"] = [null as unknown as ReverseIndexEntry]; }],
    ["entries that are no list", (data) => { data.reverseMap["/ws/a.ts"] = {} as ReverseIndexEntry[]; }],
    ["dropped targets that are no list", (data) => { data.droppedTargets = "x" as unknown as string[]; }],
    ["a dropped target outside the workspace", (data) => { data.droppedTargets = ["/elsewhere/x.ts"]; }],
    ["a dropped target that is no text", (data) => { data.droppedTargets = [7 as unknown as string]; }],
    ["skipped files that are no list", (data) => { data.skippedFiles = {} as unknown as string[]; }],
    ["a skipped file outside the workspace", (data) => { data.skippedFiles = ["/ws/../elsewhere/x.ts"]; }],
    ["a skipped file that is no text", (data) => { data.skippedFiles = [null as unknown as string]; }],
    ["a file hash without a size", (data) => { data.fileHashes["/ws/a.ts"] = { mtime: 1 } as FileHash; }],
  ])("code edges with %s: null, rebuild", (_name, edit) => {
    const data = base();
    expect(ReverseIndex.deserialize(data, root)).not.toBeNull();
    edit(data);
    expect(ReverseIndex.deserialize(data, root)).toBeNull();
  });

  it.each([
    ["outside the workspace", "/elsewhere/x.ts"],
    ["in a sibling folder with the same prefix", "/ws-other/x.ts"],
    ["that leaves the workspace", "/ws/../elsewhere/x.ts"],
    ["that is relative", "x.ts"],
    ["with a parent segment", "/ws/src/../x.ts"],
    ["with a NUL", "/ws/x\0.ts"],
    ["over 4096 characters", `/ws/${"x".repeat(4097)}.ts`],
  ])("a path %s: null when loaded, never written", (_name, badPath) => {
    const good = entry({ type: "import", sourcePath: "/ws/b.ts" }) as ReverseIndexEntry;
    const bad = { ...good, sourcePath: badPath };
    const link = entry({ sourcePath: badPath }) as ReverseIndexEntry;
    const edits: Partial<SerializedReverseIndex>[] = [
      { reverseMap: { "/ws/a.ts": [good, bad] } }, { reverseMap: { [badPath]: [good] } }, { fileHashes: { [badPath]: hash } },
      { projectReverseMap: { "/ws/P.csproj": [link] } }, { projectReverseMap: { [badPath]: [entry() as ReverseIndexEntry] } },
    ];
    for (const edit of edits) expect(ReverseIndex.deserialize({ ...base(), ...edit }, root)).toBeNull();

    const index = new ReverseIndex(root);
    index.addDependencies("/ws/b.ts", [{ path: "/ws/a.ts", type: "import", line: 1, module: "./a" }], hash);
    index.addDependencies(badPath, [{ path: "/ws/a.ts", type: "import", line: 1, module: "./a" }], hash);
    for (const file of ["/ws/big.ts", badPath]) index.addSkippedFile(file);
    const written = index.serialize();
    expect(written.reverseMap["/ws/a.ts"].map((e) => e.sourcePath)).toEqual(["/ws/b.ts"]);
    expect(Object.keys(written.fileHashes)).toEqual(["/ws/b.ts"]);
    expect(written.skippedFiles).toEqual(["/ws/big.ts"]);
    expect(ReverseIndex.deserialize(written, root)).not.toBeNull();
  });

  it("drops a path that leaves the workspace through a link, and keeps the rest of the index", async () => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "reverse-links-")));
    try {
      const ws = path.join(dir, "ws");
      const at = (file: string): string => normalizePath(path.join(ws, file));
      for (const folder of ["ws/src", "lib"]) {
        await fs.mkdir(path.join(dir, folder), { recursive: true });
        await fs.writeFile(path.join(dir, folder, "x.ts"), "");
      }
      await fs.symlink(path.join(dir, "lib"), path.join(ws, "out"), "junction");
      await fs.symlink(path.join(ws, "src"), path.join(ws, "in"), "junction");
      const dropped = ["out/x.ts"];
      if (process.platform !== "win32") { // a file link needs a privilege on Windows
        await fs.symlink(path.join(dir, "lib/x.ts"), path.join(ws, "link.ts"));
        dropped.push("link.ts");
      }
      const kept = ["in/x.ts", "src/deleted.ts", "src/x.ts/deleted.ts"].map(at);

      const index = new ReverseIndex(ws);
      for (const file of [...kept, ...dropped.map(at)]) {
        index.addDependencies(file, [at("src/x.ts"), at("out/x.ts")].map((target) => ({ path: target, type: "import", line: 1, module: "./x" })), hash, ["lib"]);
      }
      const loaded = ReverseIndex.deserialize(index.serialize(), ws)?.serialize();
      expect(loaded?.reverseMap[at("src/x.ts")].map((e) => e.sourcePath)).toEqual(kept);
      expect(Object.keys(loaded?.reverseMap ?? {})).toEqual([at("src/x.ts")]);
      expect(Object.keys(loaded?.fileHashes ?? {})).toEqual(kept);
      // Each one lost its edge to out/x.ts: none may look fresh.
      expect(Object.values(loaded?.fileHashes ?? {}).every((loadedHash) => loadedHash.mtime === -1)).toBe(true);

      expect(loaded?.droppedTargets).toEqual([at("out/x.ts")]);

      const projects = new ReverseIndex(ws);
      for (const [name, target] of [["Lost", "out/x.ts"], ["Same", "src/x.ts"]]) projects.addDependencies(at(`${name}.csproj`), [{ path: at(target), type: "contains", line: 1, module: target }], hash);
      const reloaded = ReverseIndex.deserialize(projects.serialize(), ws)?.serialize();
      expect(reloaded?.fileHashes).toEqual({ [at("Lost.csproj")]: { mtime: -1, size: -1 }, [at("Same.csproj")]: hash });
      expect(Object.keys(loaded?.outOfRootImports ?? {})).toEqual(kept);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps the edges of a workspace that is a filesystem or drive root", () => {
    const top = path.parse(process.cwd()).root;
    const [a, b] = ["a.ts", "b.ts"].map((file) => normalizePath(path.join(top, "src", file)));
    const index = new ReverseIndex(top);
    index.addDependencies(b, [{ path: a, type: "import", line: 1, module: "./a" }], hash);
    expect(ReverseIndex.deserialize(index.serialize(), top)?.getReferencingFiles(a).map((dep) => dep.path)).toEqual([b]);
  });

  it.runIf(process.platform === "win32")("a rooted path without a drive: null when loaded in a workspace on a drive", () => {
    const data = new ReverseIndex(String.raw`C:\ws`).serialize();
    const load = (file: string) => ReverseIndex.deserialize({ ...data, fileHashes: { [file]: hash } }, String.raw`C:\ws`);
    expect(load("c:/ws/x.ts")).not.toBeNull();
    expect(load("/ws/x.ts")).toBeNull();
  });

  it("a path that is not normalized: null when loaded", () => {
    for (const badPath of ["/ws/..\\x.ts", "/ws/src\\x.ts", "/ws//x.ts"]) {
      const bad = entry({ type: "import", sourcePath: badPath }) as ReverseIndexEntry;
      expect(ReverseIndex.deserialize({ ...base(), reverseMap: { "/ws/a.ts": [bad] } }, root)).toBeNull();
      expect(ReverseIndex.deserialize({ ...base(), fileHashes: { [badPath]: hash } }, root)).toBeNull();
    }
  });

  it("drops the skipped imports of a path outside the workspace, and a specifier over 4096 characters", () => {
    const data = { ...base(), outOfRootImports: { "/ws/a.ts": ["lib", "l".repeat(4097)], "/elsewhere/x.ts": ["lib"] } };
    expect(ReverseIndex.deserialize(data, root)?.serialize().outOfRootImports).toEqual({ "/ws/a.ts": ["lib"] });
  });

  it("truncated JSON never reaches deserialize as a section; an absent section is fine", () => {
    const text = JSON.stringify(base());
    expect(() => JSON.parse(text.slice(0, text.length / 2))).toThrow();
    const { projectReverseMap: _dropped, ...rest } = base();
    expect(ReverseIndex.deserialize(rest, root)).not.toBeNull();
  });

  it("a project type inside the code map: null, rebuild (a forged cache never crosses the split)", () => {
    const data = base();
    data.reverseMap["/ws/src/a.cs"] = [{ sourcePath: "/ws/src/App.csproj", type: "contains", line: 1, module: "src/a.cs" }];
    expect(ReverseIndex.deserialize(data, root)).toBeNull();
  });
});
