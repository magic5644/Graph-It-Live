import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer, type CallGraphEdge, type CallGraphNode } from "@/analyzer/callgraph/CallGraphIndexer";
import { bfsRelations, nearestCallers, shiftIdLine, shownRelation, toIndexedSymbolId } from "@/analyzer/callgraph/CallGraphRelations";
import { normalizePath } from "@/shared/path";
import { SQL_WASM_PATH } from "./treeSitterHarness";

const FILE = "/w/Graph.cs";
const node = (name: string, row: number): CallGraphNode => ({
  id: `${FILE}:${name}:${row}`, name, type: "function", lang: "csharp", path: FILE, folder: "", startLine: row, endLine: row, startCol: 0, isExported: false,
});
const edge = (from: CallGraphNode, to: CallGraphNode, typeRelation: CallGraphEdge["typeRelation"] = "CALLS"): CallGraphEdge =>
  ({ sourceId: from.id, targetId: to.id, typeRelation, sourceLine: from.startLine });

describe("bfsRelations", () => {
  let indexer: CallGraphIndexer;
  beforeEach(async () => {
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
  });
  afterEach(() => indexer.dispose());

  /** hub <- c0000 .. c(n-1), and each caller has one caller of its own (depth 2). */
  function hub(callers: number) {
    const root = node("Hub", 0);
    const direct = Array.from({ length: callers }, (_, i) => node(`C${String(i).padStart(5, "0")}`, i + 1));
    const outer = direct.map((caller, i) => node(`D${String(i).padStart(5, "0")}`, callers + i + 1));
    indexer.indexFile([root, ...direct, ...outer], [...direct.map((caller) => edge(caller, root)), ...direct.map((caller, i) => edge(outer[i], caller))], FILE, "csharp", 1);
    return root;
  }

  it("walks nearest hop first and numbers the hops", () => {
    const root = hub(3);
    const walk = bfsRelations(indexer.getDb(), root.id, "callers", 2, null);
    expect(walk.relations.map(({ sourceName, depth }) => [sourceName, depth])).toEqual([["C00000", 1], ["C00001", 1], ["C00002", 1], ["D00000", 2], ["D00001", 2], ["D00002", 2]]);
    expect(walk).toMatchObject({ truncated: false, depthReached: false });
  });

  it("without a limit returns everything, a hub of 10,000 callers included", () => {
    const root = hub(10_000);
    expect(bfsRelations(indexer.getDb(), root.id, "callers", 1, null).relations).toHaveLength(10_000);
  });

  it("with a limit reads at most limit + 1 rows of a hub of 10,000 callers and returns a prefix of the full walk", () => {
    const root = hub(10_000);
    const db = indexer.getDb();
    const full = bfsRelations(db, root.id, "callers", 10, null).relations;
    const exec = vi.spyOn(db, "exec");
    const walk = bfsRelations(db, root.id, "callers", 10, null, 1000);
    const rows = exec.mock.results.reduce((sum, { value }) => sum + ((value as Array<{ values: unknown[] }>)[0]?.values.length ?? 0), 0);
    exec.mockRestore();
    expect(walk.truncated).toBe(true);
    expect(walk.relations).toEqual(full.slice(0, 1000));
    expect(rows).toBeLessThanOrEqual(1001);
  });

  it("is not truncated when the walk holds exactly `limit` relations", () => {
    const root = hub(5);
    expect(bfsRelations(indexer.getDb(), root.id, "callers", 1, null, 5)).toMatchObject({ truncated: false });
    const over = bfsRelations(indexer.getDb(), root.id, "callers", 1, null, 4);
    expect(over.truncated).toBe(true);
    expect(over.relations).toHaveLength(4);
  });

  it("with limit 0 returns nothing and says it is truncated when a relation exists", () => {
    const root = hub(2);
    expect(bfsRelations(indexer.getDb(), root.id, "callers", 2, null, 0)).toMatchObject({ relations: [], truncated: true });
  });

  describe("nearestCallers", () => {
    /** Every caller of `callers` calls every root; Outer calls the first caller. */
    function shared(roots: number, callers: number) {
      const targets = Array.from({ length: roots }, (_, i) => node(`R${i}`, i));
      const direct = Array.from({ length: callers }, (_, i) => node(`C${i}`, roots + i));
      const outer = node("Outer", roots + callers);
      indexer.indexFile([...targets, ...direct, outer], [...direct.flatMap((caller) => targets.map((target) => edge(caller, target))), edge(outer, direct[0])], FILE, "csharp", 1);
      return targets.map((target) => target.id);
    }

    it("returns each caller once at its smallest depth, in one query per hop", () => {
      const roots = shared(50, 3);
      const exec = vi.spyOn(indexer.getDb(), "exec");
      const walk = nearestCallers(indexer.getDb(), roots, 2, ["CALLS"], 4);
      expect(exec).toHaveBeenCalledTimes(2);
      exec.mockRestore();
      expect(walk.relations.map(({ sourceName, depth }) => [sourceName, depth])).toEqual([["C0", 1], ["C1", 1], ["C2", 1], ["Outer", 2]]);
      expect(walk.truncated).toBe(false);
    });

    it("says it is cut past the limit, and keeps the nearest callers", () => {
      const walk = nearestCallers(indexer.getDb(), shared(5, 3), 2, ["CALLS"], 3);
      expect(walk.relations.map(({ depth }) => depth)).toEqual([1, 1, 1]);
      expect(walk.truncated).toBe(true);
    });

    it("ends on a cycle, and returns nothing without roots or for another relation", () => {
      const [a, b] = [node("A", 0), node("B", 1)];
      indexer.indexFile([a, b], [edge(a, b), edge(b, a)], FILE, "csharp", 1);
      const db = indexer.getDb();
      expect(nearestCallers(db, [a.id], 100, ["CALLS"], 10)).toMatchObject({ relations: [{ sourceName: "B", depth: 1 }], truncated: false });
      expect(nearestCallers(db, [], 100, ["CALLS"], 10).relations).toEqual([]);
      expect(nearestCallers(db, [a.id], 100, ["INHERITS"], 10).relations).toEqual([]);
    });
  });

  describe("depthReached", () => {
    it("is true when a node of the last hop still has a caller, false when the chain ends, false when depth is not reached", () => {
      const root = hub(1);
      const db = indexer.getDb();
      expect(bfsRelations(db, root.id, "callers", 1, null, 100).depthReached).toBe(true); // D00000 calls C00000
      expect(bfsRelations(db, root.id, "callers", 2, null, 100).depthReached).toBe(false); // D00000 has no caller
      expect(bfsRelations(db, root.id, "callers", 10, null, 100).depthReached).toBe(false); // the walk ended before depth 10
    });

    it("honours the relation filter of the probe", () => {
      const [a, b, c] = [node("A", 0), node("B", 1), node("C", 2)];
      indexer.indexFile([a, b, c], [edge(b, a), edge(c, b, "USES")], FILE, "csharp", 1);
      expect(bfsRelations(indexer.getDb(), a.id, "callers", 1, ["CALLS"], 10).depthReached).toBe(false);
      expect(bfsRelations(indexer.getDb(), a.id, "callers", 1, null, 10).depthReached).toBe(true);
    });

    it("is not probed without a limit", () => {
      const root = hub(1);
      expect(bfsRelations(indexer.getDb(), root.id, "callers", 1, null).depthReached).toBe(false);
    });

    it("works for callees", () => {
      const [a, b, c] = [node("A", 0), node("B", 1), node("C", 2)];
      indexer.indexFile([a, b, c], [edge(a, b), edge(b, c)], FILE, "csharp", 1);
      expect(bfsRelations(indexer.getDb(), a.id, "callees", 1, null, 10).depthReached).toBe(true);
      expect(bfsRelations(indexer.getDb(), a.id, "callees", 2, null, 10).depthReached).toBe(false);
    });
  });

  it("skips unresolved external stubs and does not loop on a cycle", () => {
    const [a, b] = [node("A", 0), node("B", 1)];
    indexer.indexFile([a, b], [edge(a, b), edge(b, a), { sourceId: a.id, targetId: "@@external:x", typeRelation: "CALLS", sourceLine: 0 }], FILE, "csharp", 1);
    const walk = bfsRelations(indexer.getDb(), a.id, "callees", 10, null);
    expect(walk.relations.map(({ targetName }) => targetName)).toEqual(["B", "A"]);
  });
});

describe("id conventions", () => {
  it("shifts the trailing row only", () => {
    expect(shiftIdLine("/w/a:b:12", 1)).toBe("/w/a:b:13");
    expect(shiftIdLine("/w/a:b:12", -1)).toBe("/w/a:b:11");
    expect(shiftIdLine("no-row", 1)).toBe("no-row");
  });

  it("maps a shown relative id back to the stored absolute one, only for the requested file", () => {
    const root = path.resolve("/w");
    const file = path.join(root, "src", "A.cs");
    expect(toIndexedSymbolId("src/A.cs:Run:5", file, root)).toBe(`${normalizePath(file)}:Run:4`);
    expect(toIndexedSymbolId("src/B.cs:Run:5", file, root)).toBe("src/B.cs:Run:4");
    expect(toIndexedSymbolId(undefined, file, root)).toBeUndefined();
  });

  it("shows a relation without its depth and with 1-based ids", () => {
    const shown = shownRelation({ sourceId: "/a:x:1", sourceName: "x", sourceFile: "/a", targetId: "/a:y:2", targetName: "y", targetFile: "/a", relation: "CALLS", sourceLine: 2, isCyclic: false, depth: 3 });
    expect(shown).not.toHaveProperty("depth");
    expect([shown.sourceId, shown.targetId]).toEqual(["/a:x:2", "/a:y:3"]);
  });
});
