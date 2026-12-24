/// <reference types="node" />
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer } from "../../../src/analyzer/callgraph/CallGraphIndexer";
import { NO_DECORATORS } from "../../testUtils";
import { captureWarnings } from "../cache/logCapture";

const SQL_WASM_PATH = path.join(path.resolve(), "node_modules", "sql.js", "dist", "sql-wasm.wasm");

/** A cache file saved from an indexer after `change` ran on its database. */
async function savedCache(dir: string, change?: (indexer: CallGraphIndexer) => void): Promise<string> {
  const source = new CallGraphIndexer(SQL_WASM_PATH);
  await source.init();
  source.indexFile(
    [{ id: "/w/a.ts:f:1", name: "f", type: "function", lang: "typescript", path: "/w/a.ts", folder: "/w", startLine: 1, endLine: 2, startCol: 0, isExported: true }],
    [],
    "/w/a.ts",
    "typescript",
    1, NO_DECORATORS,
  );
  change?.(source);
  const dbPath = path.join(dir, `cache-${Math.random().toString(36).slice(2)}.db`);
  await source.saveToFile(dbPath);
  source.dispose();
  return dbPath;
}

/** Puts the last leaf of the schema table under `levels` pages that each name the next one `times` times. */
function nestSchema(file: Buffer, levels: number, times: number): Buffer {
  const pageSize = file.readUInt16BE(16);
  const inner = (child: number, header: number): Buffer => {
    const page = Buffer.alloc(pageSize);
    page[header] = 5;
    page.writeUInt16BE(times - 1, header + 3);
    page.writeUInt16BE(pageSize - 5 * (times - 1), header + 5);
    page.writeUInt32BE(child, header + 8);
    for (let i = 0; i < times - 1; i++) {
      const cell = pageSize - 5 * (i + 1);
      page.writeUInt32BE(child, cell);
      page[cell + 4] = 100;
      page.writeUInt16BE(cell, header + 12 + 2 * i);
    }
    return page;
  };
  expect(file[100]).toBe(5); // our schema takes two levels: every test that loads a cache covers them
  const added = Array.from({ length: levels - 1 }, (_, i) => file.length / pageSize + 1 + i);
  const chain = [file.readUInt32BE(108), ...added];
  const root = inner(chain[levels - 1], 100);
  file.copy(root, 0, 0, 100);
  root.writeUInt32BE(file.length / pageSize + added.length, 28);
  return Buffer.concat([root, file.subarray(pageSize), ...added.map((_, i) => inner(chain[i], 0))]);
}

function hasFts5(indexer: CallGraphIndexer): boolean {
  return indexer.getDb().exec("SELECT 1 FROM sqlite_master WHERE name = 'nodes_fts'").length > 0;
}

describe("CallGraphIndexer cache validation after load", () => {
  let dir: string;
  let fresh: CallGraphIndexer;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "gil-cgdb-check-"));
    fresh = new CallGraphIndexer(SQL_WASM_PATH);
  });

  afterEach(async () => {
    fresh.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("says why it rebuilds when the database is not a regular file, and stays quiet when it is missing", async () => {
    const dbPath = path.join(dir, "callgraph.db");
    await fs.mkdir(dbPath);
    let loaded: boolean | undefined;
    expect(await captureWarnings(async () => { loaded = await fresh.loadFromFile(dbPath); }))
      .toEqual(["Ignoring cache file callgraph.db (not a regular file, not read); it will be rebuilt"]);
    expect(loaded).toBe(false);
    expect(await captureWarnings(() => fresh.loadFromFile(path.join(dir, "missing.db")))).toEqual([]);
  });

  it("loads a cache written by the current schema and keeps its rows", async () => {
    const dbPath = await savedCache(dir);

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(true);
    expect(fresh.getDb().exec("SELECT count(*) FROM nodes")[0].values[0][0]).toBe(1);
  });

  it("loads a cache without the optional FTS5 objects", async () => {
    const dbPath = await savedCache(dir, (indexer) => {
      indexer.getDb().run("DROP TRIGGER IF EXISTS nodes_fts_ai; DROP TRIGGER IF EXISTS nodes_fts_ad; DROP TRIGGER IF EXISTS nodes_fts_au; DROP TABLE IF EXISTS nodes_fts;");
    });

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(true);
  });

  it("loads a cache with the FTS5 objects when the build provides them", async () => {
    const probe = new CallGraphIndexer(SQL_WASM_PATH);
    await probe.init();
    const available = hasFts5(probe);
    probe.dispose();
    const dbPath = await savedCache(dir);

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(true);
    expect(hasFts5(fresh)).toBe(available);
  });

  it.each([
    ["an extra trigger", "CREATE TRIGGER extra_trigger AFTER INSERT ON edges BEGIN DELETE FROM nodes; END;"],
    ["an extra view", "CREATE VIEW extra_view AS SELECT id FROM nodes;"],
    ["an extra table", "CREATE TABLE extra_table (x INTEGER);"],
    ["an extra index", "CREATE INDEX extra_index ON nodes(name);"],
    ["an altered table definition", "DROP TABLE edges; CREATE TABLE edges (source_id TEXT, target_id TEXT);"],
    ["a missing index", "DROP INDEX idx_nodes_type;"],
  ])("rebuilds instead of loading a cache with %s", async (_label, sql) => {
    const dbPath = await savedCache(dir, (indexer) => indexer.getDb().run(sql));

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
  });

  const EDGE = "INSERT INTO edges (source_id, target_id, type_relation, source_line, indexed_at) VALUES ('/w/a.ts:f:1', '/w/a.ts:f:1', 'CALLS', 3, 1);";

  it.each([
    ["text in the line of a call", `${EDGE} UPDATE edges SET source_line = 'not a line';`],
    ["a blob in the line of a call", `${EDGE} UPDATE edges SET source_line = x'00ff';`],
    ["text in the line of a symbol", "UPDATE nodes SET start_line = 'not a line';"],
    ["text in the last column of integers", "UPDATE nodes SET react_eligible = 'yes';"],
    ["a blob in a name", "UPDATE nodes SET name = x'00ff';"],
    ["text in the date of a file", "UPDATE file_index SET last_modified = 'yesterday';"],
  ])("rebuilds, and says why, instead of loading a cache with %s", async (_label, sql) => {
    const dbPath = await savedCache(dir, (indexer) => indexer.getDb().run(sql));

    let loaded: boolean | undefined;
    const warnings = await captureWarnings(async () => { loaded = await fresh.loadFromFile(dbPath); });
    expect(loaded).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("value of the wrong type")]);
  });

  /** Every branch of the page tree of `nodes` made to lead to its first page: small on disk, read again and again. */
  function repeatFirstPage(bytes: Buffer, root: number): void {
    const pageSize = bytes.readUInt16BE(16);
    const page = (root - 1) * pageSize;
    expect(bytes[page]).toBe(5); // an interior page of a table
    const cells = Array.from({ length: bytes.readUInt16BE(page + 3) }, (_, i) => page + bytes.readUInt16BE(page + 12 + 2 * i));
    const first = bytes.readUInt32BE(cells[0]);
    for (const cell of cells) bytes.writeUInt32BE(first, cell);
    bytes.writeUInt32BE(first, page + 8);
  }

  it("rebuilds, and says why, instead of reading a page tree that leads to the same page again", async () => {
    let root = 0;
    const dbPath = await savedCache(dir, (indexer) => {
      indexer.getDb().run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2000)
        INSERT INTO nodes (id, name, type, lang, path, folder, start_line, end_line, start_col, indexed_at)
        SELECT '/w/a.ts:g:' || i, 'g', 'function', 'typescript', '/w/a.ts', '/w', i, i, 0, 1 FROM n`);
      root = Number(indexer.getDb().exec("SELECT rootpage FROM sqlite_master WHERE name = 'nodes'")[0].values[0][0]);
    });
    const bytes = await fs.readFile(dbPath);
    repeatFirstPage(bytes, root);
    await fs.writeFile(dbPath, bytes);

    let loaded: boolean | undefined;
    const warnings = await captureWarnings(async () => { loaded = await fresh.loadFromFile(dbPath); });
    expect(loaded).toBe(false);
    expect(warnings).toEqual([expect.stringContaining("is damaged")]);
  });

  const edited = (edit: (file: Buffer) => void) => (file: Buffer): Buffer => { edit(file); return file; };
  it.each<[string, (file: Buffer) => Buffer, string?]>([
    ["names a page many times", (file) => nestSchema(file, 1, 200)],
    ["has several levels", (file) => nestSchema(file, 3, 20)],
    ["has a cell offset past its page", edited((file) => file.writeUInt16BE(file.readUInt16BE(112) + 4096, 112))],
    ["is cut in the middle of a row", (file) => file.subarray(0, (file.readUInt32BE(108) - 1) * 4096 + 100)],
    ["is read with another page size", edited((file) => file.writeUInt16BE(8192, 16))],
    ["is read with another text encoding", edited((file) => file.writeUInt32BE(2, 56))],
    ["names a statistics table", (file) => file, "ANALYZE"],
    ["names a table of another tool", (file) => file, "CREATE TABLE other (id INTEGER)"],
  ])("runs no query on a database whose schema table %s", async (_name, change, sql) => {
    const dbPath = await savedCache(dir, (indexer) => { if (sql) indexer.getDb().run(sql); });
    await fs.writeFile(dbPath, change(await fs.readFile(dbPath)));
    await fresh.init();
    const exec = vi.spyOn(Object.getPrototypeOf(fresh.getDb()) as { exec(sql: string): unknown }, "exec");
    try {
      await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
      expect(exec).not.toHaveBeenCalled();
    } finally {
      exec.mockRestore();
    }
  });

  it("queries no table before the schema is known to be ours", async () => {
    const dbPath = await savedCache(dir, (indexer) =>
      indexer.getDb().run("DROP TABLE metadata; CREATE VIEW metadata AS SELECT 'schema_version' AS key, 1 AS value;"));
    await fresh.init();
    const exec = vi.spyOn(Object.getPrototypeOf(fresh.getDb()) as { exec(sql: string): unknown }, "exec");
    try {
      await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
      expect(exec.mock.calls.filter(([sql]) => /from metadata/i.test(sql))).toEqual([]);
    } finally {
      exec.mockRestore();
    }
  });

  it("closes the database it refuses, also when reading it throws", async () => {
    await fresh.init();
    const close = vi.spyOn(Object.getPrototypeOf(fresh.getDb()) as { close(): void }, "close");
    try {
      const dbPath = path.join(dir, "callgraph.db");
      const file = await fs.readFile(await savedCache(dir));
      file.write("not a database");
      await fs.writeFile(dbPath, file);
      close.mockClear();
      await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
      expect(close).toHaveBeenCalledTimes(1);
      expect(close.mock.contexts[0]).not.toBe(fresh.getDb());
    } finally {
      close.mockRestore();
    }
  });

  it("loads the numbers an index holds: a fractional file date, a numeric text, an empty optional column", async () => {
    const dbPath = await savedCache(dir, (indexer) =>
      indexer.getDb().run(`${EDGE} UPDATE file_index SET last_modified = 1700000000123.75; UPDATE edges SET source_line = '12'; UPDATE nodes SET framework = NULL;`));

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(true);
    expect(fresh.getDb().exec("SELECT source_line FROM edges")[0].values).toEqual([[12]]);
  });

  it("rebuilds instead of loading a cache with only part of the FTS5 objects", async () => {
    const dbPath = await savedCache(dir, (indexer) => {
      if (!hasFts5(indexer)) {
        indexer.getDb().run("CREATE TABLE nodes_fts (name TEXT);");
        return;
      }
      indexer.getDb().run("DROP TRIGGER nodes_fts_au;");
    });

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
  });

  it("rebuilds instead of loading a truncated or unreadable file", async () => {
    const dbPath = await savedCache(dir);
    const bytes = await fs.readFile(dbPath);
    await fs.writeFile(dbPath, bytes.subarray(0, 100));

    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);

    await fs.writeFile(dbPath, "not a database");
    await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
  });
});
