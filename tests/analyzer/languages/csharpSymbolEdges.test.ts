import { countBigWalks } from "../callgraph/bigWalkCounter";
import { describe, expect, it } from "vitest";
import { attributeUses } from "@/analyzer/languages/csharpSymbolEdges";
import type { SymbolInfo, SymbolUse } from "@/analyzer/types";

const F = "/ws/A.cs";
const sym = (name: string, startLine: number, endLine: number, parent?: string, line = startLine): SymbolInfo => ({
  name, kind: "Method", category: "function", isExported: true, line, startLine, endLine, id: parent ? `${parent}.${name}` : `${F}:${name}`,
  ...(parent ? { parentSymbolId: parent } : {}),
});
const use = (line: number, module: string, member?: string, column = 0): SymbolUse => ({ module, line, column, ...(member ? { member } : {}) });

describe("attributeUses (#912)", () => {
  const type = sym("A", 1, 20);
  const m1 = sym("M1", 3, 6, type.id);
  const m2 = sym("M2", 8, 12, type.id);
  const symbols = [type, m1, m2];

  it("attributes a use to the innermost symbol whose lines hold it", () => {
    const edges = attributeUses(symbols, [use(4, "N.User"), use(9, "N.Repo"), use(15, "N.Log")], F);
    expect(edges.map((e) => [e.sourceSymbolId, e.targetFilePath])).toEqual([
      [m1.id, "N.User"], [m2.id, "N.Repo"], [type.id, "N.Log"],
    ]);
  });

  it("attributes a use outside every symbol to the file scope", () => {
    const edges = attributeUses(symbols, [use(25, "N.User")], F);
    expect(edges[0].sourceSymbolId).toBe(`${F}:(file)`);
    expect(attributeUses([], [use(1, "N.User")], F)[0].sourceSymbolId).toBe(`${F}:(file)`);
  });

  it("gives members written on one line to their common parent type", () => {
    const one = sym("One", 5, 5, type.id);
    const two = sym("Two", 5, 5, type.id);
    const edges = attributeUses([type, one, two], [use(5, "N.User")], F);
    expect(edges[0].sourceSymbolId).toBe(type.id);
  });

  it("gives a use on a line held by an owner and its nested type to the owner", () => {
    const owner = sym("O", 2, 2);
    const nested = sym("Inner", 2, 2, owner.id);
    expect(attributeUses([owner, nested], [use(2, "N.User")], F)[0].sourceSymbolId).toBe(owner.id);
  });

  it("gives two top-level types on one line to the file scope", () => {
    expect(attributeUses([sym("X", 1, 1), sym("Y", 1, 1)], [use(1, "N.User")], F)[0].sourceSymbolId).toBe(`${F}:(file)`);
  });

  it("does not let a stale single-line sibling shadow a multi-line symbol that starts on the same line", () => {
    const field = sym("f", 5, 5, type.id);
    const method = sym("M", 5, 9, type.id);
    const edges = attributeUses([type, field, method], [use(7, "N.User")], F);
    expect(edges[0].sourceSymbolId).toBe(method.id);
  });

  it("keeps one edge per (source, full name, member) with the first use's line, a member distinct from the type", () => {
    const edges = attributeUses(symbols, [use(4, "N.User"), use(5, "N.User"), use(5, "N.User", "Create", 9), use(5, "N.User", "Create", 20)], F);
    expect(edges.map((e) => [e.targetSymbolId, e.line])).toEqual([["N.User:", 4], ["N.User:Create", 5]]);
  });

  it("leaves an ambiguous name out: no edge", () => {
    expect(attributeUses(symbols, [use(4, "A.U | B.U")], F)).toEqual([]);
  });

  it("works on uses given in any order, and without startLine (the name line)", () => {
    const plain: SymbolInfo = { ...sym("P", 3, 6), startLine: undefined, line: 3 };
    const edges = attributeUses([plain], [use(3, "N.B"), use(1, "N.A")], F);
    expect(edges.map((e) => [e.targetFilePath, e.sourceSymbolId])).toEqual([["N.A", `${F}:(file)`], ["N.B", plain.id]]);
  });

  it("stays linear on 20,000 symbols and 20,000 uses (sorted ranges, no scan per use)", () => {
    const many = Array.from({ length: 20_000 }, (_, i) => sym(`M${i}`, 2 * i + 2, 2 * i + 3, type.id));
    const uses = many.map((s, i) => use(2 * i + 2, `N.T${i % 50}`));
    // Work counter, not time: a scan of the symbols per use would walk a big array 20,000 times.
    const { result: edges, walks } = countBigWalks(1000, () => attributeUses([sym("A", 1, 50_000), ...many], uses, F));
    expect(edges).toHaveLength(20_000);
    expect(walks).toBeLessThan(50);
  });
});
