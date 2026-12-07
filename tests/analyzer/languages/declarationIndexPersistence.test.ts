import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileReader } from "@/analyzer/FileReader";
import {
  DECLARATIONS_SCHEMA, DeclarationIndex, type DeclarationExtractor, type FileDeclarations, type WorkspaceFact,
} from "@/analyzer/languages/declarationIndex";
import { normalizePath } from "@/shared/path";

/** `decl <key>` declares a type, `name <id>` writes an identifier; one entry per line. */
const lines = (): DeclarationExtractor<WorkspaceFact> & { extract: ReturnType<typeof vi.fn> } => ({
  extract: vi.fn((content: string, intern: (text: string) => string) => {
    const declares: FileDeclarations<WorkspaceFact>["declares"][number][] = [];
    const names: string[] = [];
    for (const line of content.split("\n")) {
      const [word, value] = line.trim().split(/\s+/);
      if (word === "decl") declares.push({ scope: "", key: intern(value), partial: false, attribute: false, display: intern(value) });
      if (word === "name") names.push(intern(value));
    }
    return { declares, scopes: [], names, workspaceWide: [] };
  }),
});

describe("DeclarationIndex persistence (#886 A1)", () => {
  let root = "";
  const write = (name: string, content: string) => fs.writeFileSync(path.join(root, name), content);
  const file = (name: string) => normalizePath(path.join(root, name));
  const prepare = vi.fn(() => Promise.resolve());
  const make = (extractor = lines(), reader = new FileReader()) => ({
    extractor,
    index: new DeclarationIndex<WorkspaceFact>({
      root, extractor, reader, prepare, isSource: (name) => name.endsWith(".cs"),
    }),
  });
  /** A first run that scans and persists. */
  const persisted = async (): Promise<string> => {
    const { index } = make();
    await index.ready();
    return index.serialize() as string;
  };

  beforeEach(() => {
    prepare.mockClear();
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-decl-persist-")));
    write("A.cs", "decl A\nname B\n");
    write("B.cs", "decl B\n");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("serializes nothing before the first scan", () => {
    expect(make().index.serialize()).toBeNull();
  });

  it("restores without extracting when no file changed, and has nothing new to persist", async () => {
    const data = await persisted();
    const { index, extractor } = make();

    expect(index.restore(data)).toBe(true);
    await index.ready();

    expect(extractor.extract).not.toHaveBeenCalled();
    expect(index.lookup("", "A").map((site) => site.file)).toEqual([file("A.cs")]);
    expect(index.serialize()).toBeNull();
  });

  it("loads the grammar only when a file must be extracted", async () => {
    const data = await persisted();
    prepare.mockClear();
    const unchanged = make();
    unchanged.index.restore(data);
    await unchanged.index.ready();
    await unchanged.index.affectedBy(file("B.cs"));
    expect(prepare).not.toHaveBeenCalled();

    write("B.cs", "decl B2\n");
    const changed = make();
    changed.index.restore(data);
    await changed.index.ready();
    expect(prepare).toHaveBeenCalled();
  });

  it("loads the grammar before re-reading a file edited after the scan", async () => {
    const data = await persisted();
    const { index } = make();
    index.restore(data);
    await index.ready();
    prepare.mockClear();
    write("B.cs", "decl B3\n");

    await index.affectedBy(file("B.cs"));

    expect(prepare).toHaveBeenCalled();
    expect(index.lookup("", "B3")).toHaveLength(1);
  });

  it("keeps the restored entries as a trusted baseline: the first affectedBy is not 'everyone'", async () => {
    const data = await persisted();
    const { index } = make();
    index.restore(data);
    await index.ready();

    expect(await index.affectedBy(file("B.cs"))).toEqual([]);
  });

  it("re-extracts only the changed file and lets its diff drive affectedBy", async () => {
    const data = await persisted();
    write("B.cs", "decl B2\n");
    const { index, extractor } = make();
    index.restore(data);
    await index.ready();

    expect(extractor.extract).toHaveBeenCalledTimes(1);
    expect(index.serialize()).not.toBeNull();
    // A.cs writes `B`, which B.cs no longer declares.
    expect(await index.affectedBy(file("B.cs"))).toEqual([file("A.cs")]);
  });

  it("extracts a file missing from the payload and reports its writers", async () => {
    const data = await persisted();
    write("C.cs", "decl B\n");
    const { index, extractor } = make();
    index.restore(data);
    await index.ready();

    expect(extractor.extract).toHaveBeenCalledTimes(1);
    expect(index.lookup("", "B").map((site) => site.file)).toEqual([file("B.cs"), file("C.cs")]);
    expect(await index.affectedBy(file("C.cs"))).toEqual([file("A.cs")]);
  });

  it("drops a deleted file and reports the files that wrote its names", async () => {
    const data = await persisted();
    fs.rmSync(path.join(root, "B.cs"));
    const { index } = make();
    index.restore(data);
    await index.ready();

    expect(index.lookup("", "B")).toEqual([]);
    expect(await index.affectedBy(file("B.cs"))).toEqual([file("A.cs")]);
  });

  it.each([
    ["truncated", (data: string) => data.slice(0, 20)],
    ["not an object", () => "[]"],
    ["another schema", (data: string) => data.replace(`"schema":${DECLARATIONS_SCHEMA}`, '"schema":999')],
    ["a malformed entry", () => JSON.stringify({ schema: DECLARATIONS_SCHEMA, entries: [["A.cs", { hash: 1 }]] })],
    ["an entry outside the root", () => JSON.stringify({ schema: DECLARATIONS_SCHEMA, entries: [["../x.cs", { hash: "h", declares: [], scopes: [], names: [], workspaceWide: [] }]] })],
    ["an entry climbing out through a subfolder", () => JSON.stringify({ schema: DECLARATIONS_SCHEMA, entries: [["sub/../../x.cs", { hash: "h", declares: [], scopes: [], names: [], workspaceWide: [] }]] })],
  ])("ignores a payload that is %s and scans from scratch", async (_label, damage) => {
    const data = await persisted();
    const { index, extractor } = make();

    expect(index.restore(damage(data))).toBe(false);
    await index.ready();

    expect(extractor.extract).toHaveBeenCalledTimes(2);
    expect(index.lookup("", "A")).toHaveLength(1);
  });

  it("round-trips an entry in a subfolder with its relative path", async () => {
    fs.mkdirSync(path.join(root, "sub", "deep"), { recursive: true });
    write("sub/deep/C.cs", "decl C\n");
    const data = await persisted();
    expect(JSON.parse(data).entries.map(([relative]: [string]) => relative)).toContain("sub/deep/C.cs");
    const { index, extractor } = make();
    expect(index.restore(data)).toBe(true);
    await index.ready();
    expect(extractor.extract).not.toHaveBeenCalled();
    expect(index.lookup("", "C").map((site) => site.file)).toEqual([file("sub/deep/C.cs")]);
  });

  it("ignores a payload once the scan has run", async () => {
    const data = await persisted();
    const { index } = make();
    await index.ready();

    expect(index.restore(data)).toBe(true);
    expect(index.lookup("", "A")).toHaveLength(1);
  });

  it("round-trips the entries: a second serialize after a restore plus edit holds the new facts", async () => {
    const data = await persisted();
    write("A.cs", "decl A3\n");
    const { index } = make();
    index.restore(data);
    await index.ready();
    const again = make();
    again.index.restore(index.serialize() as string);
    await again.index.ready();

    expect(again.extractor.extract).not.toHaveBeenCalled();
    expect(again.index.lookup("", "A3")).toHaveLength(1);
    expect(again.index.lookup("", "A")).toEqual([]);
  });

  describe("mtime and size stamp", () => {
    const reading = () => {
      const reader = new FileReader();
      const spy = vi.spyOn(reader, "readFile");
      return { reader, spy };
    };
    const restored = async (data: string) => {
      const { reader, spy } = reading();
      const made = make(lines(), reader);
      made.index.restore(data);
      await made.index.ready();
      return { ...made, spy };
    };

    it("persists mtime and size per entry", async () => {
      const entries = (JSON.parse(await persisted()) as { entries: Array<[string, { mtime: number; size: number }]> }).entries;
      expect(entries.map(([, e]) => e.size)).toEqual([fs.statSync(path.join(root, "A.cs")).size, fs.statSync(path.join(root, "B.cs")).size]);
      expect(entries[0][1].mtime).toBe(fs.statSync(path.join(root, "A.cs")).mtimeMs);
    });

    it("reads no file when mtime and size match", async () => {
      const { spy, extractor, index } = await restored(await persisted());
      expect(spy).not.toHaveBeenCalled();
      expect(extractor.extract).not.toHaveBeenCalled();
      expect(index.serialize()).toBeNull();
    });

    it("reads and re-extracts a file whose size changed", async () => {
      const data = await persisted();
      write("B.cs", "decl B2\n");
      const { spy, extractor } = await restored(data);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(extractor.extract).toHaveBeenCalledTimes(1);
    });

    it("reads a file whose mtime changed, keeps its facts on a matching hash and refreshes the stamp", async () => {
      const data = await persisted();
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(path.join(root, "B.cs"), later, later);
      const touched = await restored(data);
      expect(touched.spy).toHaveBeenCalledTimes(1);
      expect(touched.extractor.extract).not.toHaveBeenCalled();
      const again = await restored(touched.index.serialize() as string);
      expect(again.spy).not.toHaveBeenCalled();
    });

    it("reads an entry persisted without a stamp", async () => {
      const payload = JSON.parse(await persisted()) as { entries: Array<[string, Record<string, unknown>]> };
      for (const [, entry] of payload.entries) { delete entry.mtime; delete entry.size; }
      const { spy, extractor } = await restored(JSON.stringify(payload));
      expect(spy).toHaveBeenCalledTimes(2);
      expect(extractor.extract).not.toHaveBeenCalled();
    });

    it("ignores a schema 1 payload and scans from scratch", async () => {
      const data = (await persisted()).replace(`"schema":${DECLARATIONS_SCHEMA}`, '"schema":1');
      const { index, extractor } = make();
      expect(index.restore(data)).toBe(false);
      await index.ready();
      expect(extractor.extract).toHaveBeenCalledTimes(2);
    });

    it("rejects a non-numeric stamp", async () => {
      const payload = JSON.parse(await persisted()) as { entries: Array<[string, Record<string, unknown>]> };
      payload.entries[0][1].mtime = "x";
      expect(make().index.restore(JSON.stringify(payload))).toBe(false);
    });
  });
});
