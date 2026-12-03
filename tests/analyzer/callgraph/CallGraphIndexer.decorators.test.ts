/// <reference types="node" />
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CallGraphIndexer, type CallGraphNode } from "@/analyzer/callgraph/CallGraphIndexer";
import type { DecoratorApplicationRow, DecoratorTarget, FileDecorators } from "@/analyzer/callgraph/decoratorTypes";

const SQL_WASM_PATH = path.join(path.resolve(), "node_modules", "sql.js", "dist", "sql-wasm.wasm");
const FILE_A = "/workspace/src/a.ts";
const FILE_B = "/workspace/src/b.ts";

function node(file: string, name: string): CallGraphNode {
  return { id: `${file}:${name}:1`, name, type: "class", lang: "typescript", path: file, folder: "/workspace/src", startLine: 1, endLine: 2, startCol: 0, isExported: true };
}

function row(ordinal: number, spelled: string, target: DecoratorTarget = "class"): DecoratorApplicationRow {
  return {
    ordinal, target, declaration: "A", className: null, isStatic: false, visibility: null, spelled, isCall: true,
    identity: { kind: "imported", name: spelled, module: "@nestjs/common", moduleIsPackage: true, importedFrom: "@nestjs/common", specifier: "@nestjs/common", via: [], reason: null },
    arguments: [{ status: "resolved", value: "x", text: '"x"' }], decoratorLine: 1, decoratorCol: 1, declarationLine: 2, declarationCol: 7,
  };
}

function decorators(...rows: DecoratorApplicationRow[]): FileDecorators {
  return { applications: rows, members: [], parseError: null };
}

describe("CallGraphIndexer decorator rows and per-file atomicity", () => {
  let indexer: CallGraphIndexer;

  beforeEach(async () => {
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
  });

  afterEach(() => indexer.dispose());

  const spelled = (file: string) =>
    (indexer.getDb().exec("SELECT spelled FROM decorator_applications WHERE path = ? ORDER BY ordinal", [file])[0]?.values ?? []).map(([value]) => value);
  const nodeNames = (file: string) =>
    (indexer.getDb().exec("SELECT name FROM nodes WHERE path = ? ORDER BY name", [file])[0]?.values ?? []).map(([value]) => value);

  it("stores every field of a decorator row and the file's parse error", () => {
    const capped: DecoratorApplicationRow = { ...row(0, "Get", "method"), argumentsTruncated: true, argumentCount: 25, capped: true, identity: { ...row(0, "Get").identity, via: ["/workspace/src/index.ts"] } };
    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 1, { applications: [capped], members: [], parseError: "syntax error at line 3" });
    const db = indexer.getDb();

    expect(db.exec("SELECT target, spelled, is_call, identity_kind, identity_module, module_is_package, via, arguments, argument_count, capped, decorator_line, declaration_col FROM decorator_applications")[0].values).toEqual([
      ["method", "Get", 1, "imported", "@nestjs/common", 1, '["/workspace/src/index.ts"]', '[{"status":"resolved","value":"x","text":"\\"x\\""}]', 25, 1, 1, 7],
    ]);
    expect(db.exec("SELECT parse_error, index_error FROM file_index WHERE path = ?", [FILE_A])[0].values).toEqual([["syntax error at line 3", null]]);
  });

  it("replaces the rows of the edited file only (A9.3) and drops them with the file (A9.4)", () => {
    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 1, decorators(row(0, "One"), row(1, "Two")));
    indexer.indexFile([node(FILE_B, "B")], [], FILE_B, "typescript", 1, decorators(row(0, "Other")));

    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 2, decorators(row(0, "Three")));
    expect(spelled(FILE_A)).toEqual(["Three"]);
    expect(spelled(FILE_B)).toEqual(["Other"]);

    indexer.invalidateFile(FILE_A);
    expect(spelled(FILE_A)).toEqual([]);
    expect(spelled(FILE_B)).toEqual(["Other"]);
  });

  it("writes no decorator row and no parse error for a language without decorators", () => {
    indexer.indexFile([node("/workspace/a.py", "A")], [], "/workspace/a.py", "python", 1, null);

    expect(indexer.getDb().exec("SELECT COUNT(*) FROM decorator_applications")[0].values[0][0]).toBe(0);
    expect(indexer.getDb().exec("SELECT parse_error FROM file_index")[0].values).toEqual([[null]]);
  });

  it.each([
    ["inside a batch", true],
    ["in its own transaction", false],
  ])("restores the file's previous rows when its decorator insert fails %s", (_label, batch) => {
    indexer.indexFile([node(FILE_A, "Old")], [], FILE_A, "typescript", 1, decorators(row(0, "Kept")));
    const invalid = { ...row(0, "Bad"), target: "nonsense" as DecoratorTarget };

    if (batch) indexer.beginBatch();
    indexer.indexFile([node(FILE_B, "B")], [], FILE_B, "typescript", 1, decorators(row(0, "Written")));
    expect(() => indexer.indexFile([node(FILE_A, "New")], [], FILE_A, "typescript", 2, decorators(row(0, "First"), invalid))).toThrow();
    if (batch) indexer.commitBatch();

    expect(nodeNames(FILE_A)).toEqual(["Old"]);
    expect(spelled(FILE_A)).toEqual(["Kept"]);
    expect(indexer.getFileRecord(FILE_A)?.lastModified).toBe(1);
    expect(spelled(FILE_B)).toEqual(["Written"]);
  });

  it("keeps a failed file's previous rows through a batch that commits later files", () => {
    indexer.indexFile([node(FILE_A, "Old")], [], FILE_A, "typescript", 1, decorators(row(0, "Kept")));
    indexer.beginBatch();
    expect(() => indexer.indexFile([node(FILE_A, "New")], [], FILE_A, "typescript", 2, decorators(row(0, "Dup"), row(0, "Dup")))).toThrow();
    indexer.indexFile([node(FILE_B, "B")], [], FILE_B, "typescript", 1, decorators());
    indexer.commitBatch();

    expect(nodeNames(FILE_A)).toEqual(["Old"]);
    expect(nodeNames(FILE_B)).toEqual(["B"]);
  });

  it("marks a file not indexed: rows removed, a retried marker kept out of files and counts", () => {
    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 5, decorators(row(0, "Gone")));
    indexer.indexFile([node(FILE_B, "B")], [], FILE_B, "typescript", 5, decorators());

    indexer.markNotIndexed(FILE_A, "typescript", "parse failed");

    expect(nodeNames(FILE_A)).toEqual([]);
    expect(spelled(FILE_A)).toEqual([]);
    expect(indexer.getFileRecord(FILE_A)?.lastModified).toBe(-1);
    expect(indexer.getNotIndexedFiles()).toEqual([{ path: FILE_A, lang: "typescript", reason: "parse failed" }]);
    expect(indexer.getIndexSnapshot().files.map((file) => file.path)).toEqual([FILE_B]);
    expect(indexer.getCounts().files).toBe(1);
  });

  it("stores the class members of a file and drops them with it (#868)", () => {
    const members = [
      { ordinal: 0, kind: "class" as const, name: "A", className: null, visibility: null, line: 1, col: 14, classLine: null, classCol: null },
      { ordinal: 1, kind: "method" as const, name: "#run", className: "A", visibility: "#" as const, line: 2, col: 3, classLine: 1, classCol: 14 },
    ];
    const memberRows = (file: string) => indexer.getDb().exec("SELECT kind, name, class_name, visibility, line, col, class_line, class_col FROM class_members WHERE path = ? ORDER BY ordinal", [file])[0]?.values ?? [];
    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 5, { ...decorators(), members });

    expect(memberRows(FILE_A)).toEqual([["class", "A", null, null, 1, 14, null, null], ["method", "#run", "A", "#", 2, 3, 1, 14]]);

    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 6, decorators());
    expect(memberRows(FILE_A)).toEqual([]);

    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 7, { ...decorators(), members });
    indexer.markNotIndexed(FILE_A, "typescript", "parse failed");
    expect(memberRows(FILE_A)).toEqual([]);
  });

  it("clears the marker when the file indexes again", () => {
    indexer.markNotIndexed(FILE_A, "typescript", "read failed");
    indexer.indexFile([node(FILE_A, "A")], [], FILE_A, "typescript", 7, decorators());

    expect(indexer.getNotIndexedFiles()).toEqual([]);
    expect(indexer.getIndexSnapshot().files.map((file) => file.path)).toEqual([FILE_A]);
  });

  it("rejects a cache saved at schema 21 so it is rebuilt (A9.1)", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gil-cgdb-21-"));
    try {
      const dbPath = path.join(dir, "callgraph.db");
      indexer.getDb().run("UPDATE metadata SET value = '21' WHERE key = 'schema_version'");
      await indexer.saveToFile(dbPath);
      const fresh = new CallGraphIndexer(SQL_WASM_PATH);

      await expect(fresh.loadFromFile(dbPath)).resolves.toBe(false);
      fresh.dispose();
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
