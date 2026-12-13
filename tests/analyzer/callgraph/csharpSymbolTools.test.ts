import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphEdge, CallGraphIndexer, CallGraphNode } from "@/analyzer/callgraph/CallGraphIndexer";
import {
  csharpFileCallFlow, csharpTypeDependents, csharpTypeKey, cyclicNodes, MAX_CALLFLOW_EDGES, MAX_CALLFLOW_NODES, MAX_CALL_GRAPH_ITEMS,
  pickCallGraphSymbol, readCsharpCallFlow, routeCsharpSymbol, shellQuote, shownText, walkCallGraph,
} from "@/analyzer/callgraph/csharpSymbolTools";
import { GraphExtractor, type ExtractionResult } from "@/analyzer/callgraph/GraphExtractor";
import { normalizePath } from "@/shared/path";
import { Spider } from "@/analyzer/Spider";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { removeCopies, tempFolder, writeFiles } from "../csharpHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

type Harness = Awaited<ReturnType<typeof createTreeSitterHarness>>;

const TYPES_SOURCE = [
  "namespace N {",
  "  public class Foo {",
  "    public Foo() {}",
  "    public Foo(int x) {}",
  "    public void Run() {}",
  "  }",
  "  public class Box<T> { public class Inner { public void M() {} } public void Put(T t) {} }",
  "  public interface IThing {}",
  "  public struct S {}",
  "  public enum E { A }",
  "  public delegate void D();",
  "  public record R(int X);",
  "  public class Host { public void Run() {} }",
  "  public class Dup {}",
  "}",
  "namespace M { public class Dup {} }",
  "",
].join("\n");

let harness: Harness;
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cs-tools-"); }, 60_000);
afterAll(async () => { await harness.dispose(); removeCopies(); });

const extractCs = (file: string, source: string): Promise<ExtractionResult> => harness.extractor.extractSource(path.join(harness.root, file), "csharp", source);
const lineOf = (source: string, text: string): number => source.split("\n").findIndex((line) => line.includes(text)) + 1;
const thrown = (run: () => unknown): SpiderError | null => {
  try { run(); } catch (error) { return error as SpiderError; }
  return null;
};
const mkNode = (file: string, name: string, row: number, type: CallGraphNode["type"] = "function"): CallGraphNode =>
  ({ id: `${file}:${name}:${row}`, name, type, lang: "csharp", path: file, folder: "", startLine: row, endLine: row, startCol: 0, isExported: false });

describe("shownText and shellQuote", () => {
  it("makes control and bidi characters visible and refuses a name over the cap", () => {
    expect(shownText("a\u001Bb")).toBe(String.raw`a\u{1B}b`);
    expect(shownText("a\u202Eb")).toContain(String.raw`\u{202E}`);
    expect(shownText("x".repeat(512))).toHaveLength(512);
    expect(thrown(() => shownText("x".repeat(513)))?.code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    expect(shownText("x".repeat(4096), 4096)).toHaveLength(4096);
  });

  it("quotes for a POSIX shell: a quote closes, escapes and reopens", () => {
    expect(shellQuote("src/a b;$(x).cs")).toBe("'src/a b;$(x).cs'");
    expect(shellQuote("it's")).toBe(String.raw`'it'\''s'`);
    expect(shellQuote("a\nb")).toBe(String.raw`'a\u{A}b'`);
  });
});

describe("routeCsharpSymbol", () => {
  let nodes: CallGraphNode[];
  beforeAll(async () => { nodes = (await extractCs("Types.cs", TYPES_SOURCE)).nodes; });
  const route = (symbolName: string, rest: { symbolId?: string; startLine?: number } = {}) => routeCsharpSymbol(nodes, { symbolName, ...rest });

  it.each(["Foo", "Box", "Inner", "IThing", "S", "E", "D", "R", "Host"])("routes the type %s to the symbol graph", (name) => {
    expect(route(name)).toBe("type");
  });

  it("routes a member and an unknown name to the call graph", () => {
    expect(route("Put")).toBe("member");
    expect(route("Missing")).toBe("member");
  });

  it("refuses a bare name shared by two types, and by a type and a member of another type", () => {
    const error = thrown(() => route("Dup"));
    expect(error?.code).toBe(SpiderErrorCode.AMBIGUOUS_REFERENCE);
    expect(error?.message).toContain("Pass symbolId or startLine");
    const run = nodes.find((node) => node.name === "Run" && node.owner?.endsWith("Host"))!;
    const withMember = [...nodes, { ...run, name: "Host", id: `${run.id}x`, owner: "N.Other" }];
    expect(thrown(() => routeCsharpSymbol(withMember, { symbolName: "Host" }))?.code).toBe(SpiderErrorCode.AMBIGUOUS_REFERENCE);
  });

  it("lets an exact selector decide: a constructor is a member, the class by symbolId or line a type", () => {
    const constructors = nodes.filter((node) => node.name === "Foo" && node.type === "function");
    expect(constructors).toHaveLength(2);
    expect(route("Foo", { symbolId: constructors[0].id })).toBe("member");
    expect(route("Foo", { startLine: constructors[1].startLine + 1 })).toBe("member");
    const cls = nodes.find((node) => node.name === "Foo" && node.type === "class")!;
    expect(route("Foo", { symbolId: cls.id })).toBe("type");
    expect(route("Dup", { startLine: lineOf(TYPES_SOURCE, "namespace M") })).toBe("type");
  });

  it("routes a selector that selects nothing to the call graph, which reports stale_selector or not_found", () => {
    expect(route("Foo", { symbolId: "/nowhere:Foo:1" })).toBe("member");
    expect(route("Foo", { startLine: 999 })).toBe("member");
  });

  it("routes a global-namespace class with a constructor as a type", async () => {
    const global = (await extractCs("Global.cs", "public class G { public G() {} }\n")).nodes;
    expect(routeCsharpSymbol(global, { symbolName: "G" })).toBe("type");
  });
});

describe("type route on the symbol graph", () => {
  let root: string;
  let spider: Spider;
  beforeAll(async () => {
    root = tempFolder();
    writeFiles(root, {
      "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
      "Types.cs": TYPES_SOURCE,
      "Use.cs": "using N;\nclass Use { void Go() { var b = new Box<int>(); var i = new Box<int>.Inner(); new Foo(); S s; R r; E e; D d; IThing t; } }\n",
      "Part1.cs": "partial class P { void A() {} }\n",
      "Part2.cs": "partial class P { void B() {} }\n",
      "UsesP.cs": "class UsesP { void Go() { new P(); } }\n",
    });
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
  }, 60_000);
  afterAll(async () => { await spider.dispose(); });

  const dependents = async (file: string, symbolName: string, rest: { symbolId?: string; startLine?: number } = {}) => {
    const abs = path.join(root, file);
    const nodes = (await harness.extractor.extractFile(abs, "csharp")).nodes;
    return csharpTypeDependents(spider, abs, root, nodes, { symbolName, ...rest });
  };
  const users = (result: Awaited<ReturnType<typeof dependents>>) => result.dependents.map((dependent) => path.basename(dependent.sourceSymbolId.slice(0, dependent.sourceSymbolId.lastIndexOf(":"))));

  it.each([["Box", "Box"], ["Inner", "Box.Inner"], ["Foo", "Foo"], ["S", "S"], ["R", "R"], ["E", "E"], ["D", "D"], ["IThing", "IThing"]])("keys the type %s as %s and lists its users", async (name, key) => {
    const result = await dependents("Types.cs", name);
    expect(result.key).toBe(key);
    expect(users(result)).toContain("Use.cs");
  });

  it("finds the users of a partial type from either part", async () => {
    for (const part of ["Part1.cs", "Part2.cs"]) expect(users(await dependents(part, "P"))).toContain("UsesP.cs");
  });

  it("selects one of two types of the same name by its line", async () => {
    expect((await dependents("Types.cs", "Dup", { startLine: lineOf(TYPES_SOURCE, "namespace M") })).key).toBe("Dup");
  });

  it("names the closest types when the symbol graph does not know the name, never an empty list", async () => {
    const abs = path.join(root, "Types.cs");
    const { symbols } = await spider.getSymbolGraph(abs);
    const nodes = (await harness.extractor.extractFile(abs, "csharp")).nodes;
    expect(thrown(() => csharpTypeKey(symbols, nodes, { symbolName: "Bxo" }, "Types.cs"))?.message).toMatch(/^Type 'Bxo' not found in Types\.cs\. Did you mean: Box/);
    expect(() => csharpTypeKey(symbols, nodes, { symbolName: "zzzzzz" }, "Types.cs")).toThrow("No symbol with a similar name");
  });
});

describe("getSymbolUsesBetween", () => {
  let root: string;
  let spider: Spider;
  beforeAll(async () => {
    root = tempFolder();
    writeFiles(root, {
      "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
      "Lib/Thing.cs": "namespace Lib { public class Thing { public static Thing Make() => new Thing(); public int Count => 1; } public class Other {} }\n",
      "Lib/Unused.cs": "namespace Lib { public class Unused {} }\n",
      "Uses.cs": "using Lib;\nclass Uses { void Go() { var t = Thing.Make(); var n = t.Count; } }\n",
      "UsingOnly.cs": "using Lib;\nclass UsingOnly { }\n",
    });
    spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    await spider.buildFullIndex();
  }, 60_000);
  afterAll(async () => { await spider.dispose(); });
  const uses = (source: string, target: string) => spider.getSymbolUsesBetween(path.join(root, source), path.join(root, target));

  it("lists the used symbols workspace-relative, distinct and sorted", async () => {
    const result = await uses("Uses.cs", "Lib/Thing.cs");
    expect(result.usedSymbolCount).toBe(result.usedSymbols.length);
    expect(result.usedSymbolCount).toBeGreaterThanOrEqual(1);
    expect(result.usedSymbols.every((id) => id.startsWith("Lib/Thing.cs:Thing"))).toBe(true);
    expect(result.usedSymbols.some((id) => id.includes(root))).toBe(false);
    expect([...result.usedSymbols].sort((a, b) => a.localeCompare(b))).toEqual(result.usedSymbols);
  });

  it("answers 0 for a using alone and for an unrelated pair", async () => {
    expect(await uses("UsingOnly.cs", "Lib/Thing.cs")).toEqual({ usedSymbols: [], usedSymbolCount: 0 });
    expect(await uses("Uses.cs", "Lib/Unused.cs")).toEqual({ usedSymbols: [], usedSymbolCount: 0 });
  });

  it("answers 0 for a target file that does not exist rather than failing", async () => {
    expect(await uses("Uses.cs", "Nope.cs")).toEqual({ usedSymbols: [], usedSymbolCount: 0 });
  });
});

describe("pickCallGraphSymbol and walkCallGraph", () => {
  let indexer: CallGraphIndexer;
  const ROOT = path.resolve("/ws");
  const FILE = normalizePath(path.join(ROOT, "src", "Logger.cs"));
  const node = (name: string, row: number, file = FILE) => mkNode(file, name, row);
  const edge = (from: CallGraphNode, to: CallGraphNode): CallGraphEdge => ({ sourceId: from.id, targetId: to.id, typeRelation: "CALLS", sourceLine: from.startLine });
  beforeAll(async () => { indexer = await harness.newIndexer(); });
  afterEach(() => indexer.invalidateFile(FILE));
  afterAll(() => indexer.dispose());

  it("picks the one declaration, by name, by startLine and by the shown (1-based, relative) symbolId", () => {
    indexer.indexFile([node("Write", 4), node("Write", 9), node("Run", 20)], [], FILE, "csharp", 1);
    const pick = (rest: object) => pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Write", ...rest });
    expect(pick({ symbolName: "Run" })).toMatchObject({ ok: true, symbol: { name: "Run", startLine: 21 } });
    expect(pick({ startLine: 10 })).toMatchObject({ ok: true, symbol: { startLine: 10 } });
    expect(pick({ symbolId: "src/Logger.cs:Write:5" })).toMatchObject({ ok: true, symbol: { startLine: 5 } });
  });

  it("names the closest symbol when the name is unknown", () => {
    indexer.indexFile([node("Write", 4)], [], FILE, "csharp", 1);
    expect(pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Wrte" }))
      .toMatchObject({ ok: false, code: "not_found", message: "Symbol 'Wrte' not found in src/Logger.cs. Did you mean: Write?" });
  });

  it("lists at most 20 candidate lines of an ambiguous name and counts the rest", () => {
    indexer.indexFile(Array.from({ length: 25 }, (_, i) => node("Write", i * 2)), [], FILE, "csharp", 1);
    const picked = pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Write" });
    if (picked.ok) throw new Error("expected a miss");
    expect(picked.code).toBe("ambiguous");
    expect(picked.candidates).toHaveLength(25);
    expect(picked.message).toMatch(/^Symbol 'Write' matches 25 declarations in src\/Logger\.cs \(lines 1, 3, 5, .*, 39, and 5 more\)\. Pass symbolId or startLine to choose one\.$/);
  });

  it("reports a stale symbolId cut to 128 characters, and a stale startLine", () => {
    indexer.indexFile([node("Write", 4)], [], FILE, "csharp", 1);
    const stale = pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Write", symbolId: `src/Logger.cs:Write:9${"9".repeat(300)}` });
    if (stale.ok) throw new Error("expected a miss");
    expect(stale.code).toBe("stale_selector");
    expect(stale.message).toMatch(/^symbolId '.{128}' no longer matches 'Write' in src\/Logger\.cs; re-run without symbolId to list declarations\.$/);
    expect(pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Write", startLine: 77 }))
      .toMatchObject({ ok: false, message: "startLine 77 no longer matches 'Write' in src/Logger.cs; re-run without symbolId to list declarations." });
  });

  it("never echoes control characters of a name", () => {
    indexer.indexFile([node("Write", 4)], [], FILE, "csharp", 1);
    const picked = pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "W\u001Brite" });
    if (picked.ok) throw new Error("expected a miss");
    expect(picked.message).toContain(String.raw`W\u{1B}rite`);
  });

  it("walks callers and callees with their hop, cut at the item bound with the offset to resume at", () => {
    const hub = node("Hub", 0);
    const callers = Array.from({ length: MAX_CALL_GRAPH_ITEMS + 50 }, (_, i) => node(`C${i}`, i + 1));
    indexer.indexFile([hub, ...callers], callers.map((caller) => edge(caller, hub)), FILE, "csharp", 1);
    const root = pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Hub" });
    if (!root.ok) throw new Error("expected a symbol");
    const walk = walkCallGraph(indexer.getDb(), root.symbol, "callers", 10);
    expect(walk).toMatchObject({ truncated: true, nextOffset: MAX_CALL_GRAPH_ITEMS, depthReached: false });
    expect(walk.relations).toHaveLength(MAX_CALL_GRAPH_ITEMS);
    expect(walk.relations[0].depth).toBe(1);
    expect(walkCallGraph(indexer.getDb(), root.symbol, "callees", 10)).toMatchObject({ relations: [], truncated: false });
  });

  it("cuts the answer where its text passes the output budget, and says where to resume", () => {
    const long = normalizePath(`${ROOT}/${"x".repeat(3500)}/Big.cs`);
    const hub = node("Hub", 0, long);
    const callers = Array.from({ length: 300 }, (_, i) => node(`C${i}`, i + 1, long));
    indexer.indexFile([hub, ...callers], callers.map((caller) => edge(caller, hub)), long, "csharp", 1);
    const walk = walkCallGraph(indexer.getDb(), { id: hub.id, name: "Hub", type: "function", lang: "csharp", filePath: long, startLine: 1, endLine: 1, isExported: false }, "callers", 1);
    expect(walk.truncated).toBe(true);
    expect(walk.nextOffset).toBe(walk.relations.length);
    expect(walk.relations.length).toBeGreaterThan(0);
    expect(walk.relations.length).toBeLessThan(300);
    indexer.invalidateFile(long);
  });

  it("refuses a row of a poisoned index whose name is over the cap", () => {
    const hub = node("Hub", 0);
    const bad = node("B".repeat(513), 1);
    indexer.indexFile([hub, bad], [edge(bad, hub)], FILE, "csharp", 1);
    const root = pickCallGraphSymbol(indexer.getDb(), ROOT, { filePath: FILE, symbolName: "Hub" });
    if (!root.ok) throw new Error("expected a symbol");
    expect(thrown(() => walkCallGraph(indexer.getDb(), root.symbol, "callers", 1))?.code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
  });
});

describe("csharpFileCallFlow", () => {
  const SOURCE = [
    "namespace N {",
    "  class Logger : Base {",
    "    public void Write(string s) { IsEnabled(); Write(s, 1); }",
    "    public void Write(string s, int level) { if (IsEnabled()) Write(s); }",
    "    bool IsEnabled() { return true; }",
    "    void Alone() { }",
    "    void SelfCall() { SelfCall(); }",
    "    void Ping() { Pong(); }",
    "    void Pong() { Ping(); Alone(); }",
    "  }",
    "  class Base { }",
    "}",
    "",
  ].join("\n");
  const file = (name: string) => path.join(harness.root, name);
  const empty = (nodes: CallGraphNode[], edges: CallGraphEdge[] = []): ExtractionResult => ({ nodes, edges, decorators: null });

  it("labels overloads with their line, keeps only intra-file calls and finds the cycles", async () => {
    const flow = csharpFileCallFlow(await extractCs("Logger.cs", SOURCE), file("Logger.cs"), harness.root);
    const pairs = flow.edges.map((e) => `${e.caller} -> ${e.callee}`);
    expect(pairs).toContain("Write:3 -> IsEnabled");
    expect(pairs).toContain("Write:4 -> IsEnabled");
    expect(pairs).toContain("Pong -> Alone");
    expect(pairs.every((pair) => !pair.includes("Base"))).toBe(true);
    expect(flow.edges.find((e) => e.caller === "Write:3" && e.callee === "IsEnabled")?.line).toBe(3);
    expect(flow.hasCycle).toBe(true);
    expect([...flow.cycleSymbols].sort()).toEqual(["Ping", "Pong", "SelfCall"]);
  });

  it("answers an empty flow without a cycle for a file without calls", async () => {
    expect(csharpFileCallFlow(await extractCs("Empty.cs", "class A { void M() {} }\n"), file("Empty.cs"), harness.root)).toEqual({ edges: [], hasCycle: false, cycleSymbols: [] });
  });

  it("throws past the node cap, naming the file relative", async () => {
    const extraction = await extractCs("Nodes.cs", `class A {${Array.from({ length: MAX_CALLFLOW_NODES + 1 }, (_, i) => `void M${i}(){}`).join("")}}`);
    expect(thrown(() => csharpFileCallFlow(extraction, file("Nodes.cs"), harness.root))?.message).toMatch(/^Analysis limit exceeded: call flow nodes \(\d+ > 5000\) in Nodes\.cs$/);
  }, 60_000);

  it("throws past the edge cap", async () => {
    const source = `class A {${Array.from({ length: 2900 }, (_, i) => `void T${i}(){}`).join("")}${Array.from({ length: 1700 }, (_, i) => `void C${i}(){ T${(3 * i) % 2900}(); T${(3 * i + 1) % 2900}(); T${(3 * i + 2) % 2900}(); }`).join("")}}`;
    const extraction = await extractCs("Edges.cs", source);
    expect(extraction.nodes.length).toBeLessThanOrEqual(MAX_CALLFLOW_NODES);
    expect(extraction.edges.length).toBeGreaterThan(MAX_CALLFLOW_EDGES);
    expect(thrown(() => csharpFileCallFlow(extraction, file("Edges.cs"), harness.root))?.message).toMatch(/call flow edges \(\d+ > 5000\)/);
  }, 60_000);

  it("refuses a name of 513 characters and an id of 4,097", () => {
    const long = file("Long.cs");
    expect(thrown(() => csharpFileCallFlow(empty([mkNode(long, "x".repeat(512), 0)]), long, harness.root))).toBeNull();
    expect(thrown(() => csharpFileCallFlow(empty([mkNode(long, "x".repeat(513), 0)]), long, harness.root))?.message).toMatch(/symbol name length \(513 > 512\) in Long\.cs/);
    expect(thrown(() => csharpFileCallFlow(empty([{ ...mkNode(long, "a", 0), id: "i".repeat(4097) }]), long, harness.root))?.message).toMatch(/symbol id length \(4097 > 4096\)/);
  });

  it("budgets the output: 1,000 edges of 512-character names pass, 5,000 do not", () => {
    const wide = file("Wide.cs");
    const nodes = Array.from({ length: 100 }, (_, i) => mkNode(wide, `${String(i).padStart(3, "0")}${"n".repeat(509)}`, i));
    const edgesOf = (count: number): CallGraphEdge[] => Array.from({ length: count }, (_, i) => ({ sourceId: nodes[i % 100].id, targetId: nodes[(i * 7 + 1 + Math.floor(i / 100)) % 100].id, typeRelation: "CALLS" as const, sourceLine: i }));
    expect(thrown(() => csharpFileCallFlow(empty(nodes, edgesOf(1000)), wide, harness.root))).toBeNull();
    expect(thrown(() => csharpFileCallFlow(empty(nodes, edgesOf(5000)), wide, harness.root))?.message).toMatch(/call flow output/);
  });

  it("makes control characters of a name visible", () => {
    const ctl = file("Ctl.cs");
    const [a, b] = [mkNode(ctl, "A\u001B", 0), mkNode(ctl, "B", 1)];
    const flow = csharpFileCallFlow(empty([a, b], [{ sourceId: a.id, targetId: b.id, typeRelation: "CALLS", sourceLine: 0 }]), ctl, harness.root);
    expect(flow.edges[0].caller).toBe(String.raw`A\u{1B}`);
  });

  it("ignores edges that are not calls or leave the file", () => {
    const kinds = file("Kinds.cs");
    const [a, b] = [mkNode(kinds, "A", 0, "class"), mkNode(kinds, "B", 1, "class")];
    const edges: CallGraphEdge[] = [
      { sourceId: a.id, targetId: b.id, typeRelation: "INHERITS", sourceLine: 0 },
      { sourceId: a.id, targetId: "@@external:x", typeRelation: "CALLS", sourceLine: 0 },
      { sourceId: a.id, targetId: "/other.cs:C:3", typeRelation: "CALLS", sourceLine: 0 },
    ];
    expect(csharpFileCallFlow(empty([a, b], edges), kinds, harness.root).edges).toEqual([]);
  });
});

describe("cyclicNodes", () => {
  it("finds a self call, a two-node cycle and leaves acyclic nodes out", () => {
    expect([...cyclicNodes(4, [[0], [2], [1], []])].sort()).toEqual([0, 1, 2]);
    expect(cyclicNodes(2, [[1], []]).size).toBe(0);
  });

  it("walks a 60,001-node ring and chain without overflowing the stack", () => {
    const count = 60_001;
    expect(cyclicNodes(count, Array.from({ length: count }, (_, i) => [(i + 1) % count])).size).toBe(count);
    expect(cyclicNodes(count, Array.from({ length: count }, (_, i) => (i + 1 < count ? [i + 1] : []))).size).toBe(0);
  });
});

describe("readCsharpCallFlow", () => {
  const write = (name: string, content: string | Buffer) => {
    const target = path.join(harness.root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };
  const failureOf = (run: Promise<unknown>) => run.then(() => null, (error: unknown) => error as SpiderError);

  it("reads once and returns the flow with the line count of that content", async () => {
    const flow = await readCsharpCallFlow(write("Flow.cs", "class A { void M() { N(); } void N() { } }\n\n"), harness.root, harness.extractor);
    expect(flow.edges).toEqual([{ caller: "M", callee: "N", line: 1 }]);
    expect(flow.lineCount).toBe(3);
  });

  it("treats a file named like a security message as any file, and says unreadable for a missing one without the raw error", async () => {
    expect((await readCsharpCallFlow(write("outside workspace.cs", "class A { void M() { } }\n"), harness.root, harness.extractor)).edges).toEqual([]);
    const failure = await failureOf(readCsharpCallFlow(path.join(harness.root, "outside workspace missing.cs"), harness.root, harness.extractor));
    expect(failure?.message).toBe("Call flow of outside workspace missing.cs could not be read: unreadable");
  });

  it("says too large for a file over 5 MiB, without reading it", async () => {
    const failure = await failureOf(readCsharpCallFlow(write("Huge.cs", Buffer.alloc(5 * 1024 * 1024 + 1, 0x20)), harness.root, harness.extractor));
    expect(failure?.message).toBe("Call flow of Huge.cs could not be read: too large");
    expect(failure?.code).toBe(SpiderErrorCode.FILE_TOO_LARGE);
  });

  it("keeps the sanitized message of a cap for a file over the extractor's source bound", async () => {
    const failure = await failureOf(readCsharpCallFlow(write("Big.cs", Buffer.alloc(2 * 1024 * 1024, 0x20)), harness.root, harness.extractor));
    expect(failure?.code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    expect(failure?.message).toBe("Analysis limit exceeded: file size (2097152 > 1048576 bytes) in Big.cs");
  });

  it.skipIf(process.platform === "win32")("says unreadable for a FIFO without opening it", async () => {
    const fifo = path.join(harness.root, "Pipe.cs");
    execFileSync("/usr/bin/mkfifo", [fifo]);
    expect((await failureOf(readCsharpCallFlow(fifo, harness.root, harness.extractor)))?.message).toBe("Call flow of Pipe.cs could not be read: unreadable");
  });

  it("says language unavailable, with no path, when the grammar cannot be loaded", async () => {
    const broken = new GraphExtractor({ extensionPath: path.join(harness.root, "nowhere"), workspaceRoot: harness.root });
    const failure = await failureOf(readCsharpCallFlow(write("NoGrammar.cs", "class A { }\n"), harness.root, broken));
    expect(failure?.message).toBe("Call flow of NoGrammar.cs could not be read: language unavailable");
  });

  it("says parse failed for a parse error code and never echoes the original message", async () => {
    const failing = { extractSource: () => Promise.reject(new SpiderError(`bad parse at ${harness.root}/Secret`, SpiderErrorCode.PARSE_ERROR)) };
    const failure = await failureOf(readCsharpCallFlow(write("Parse.cs", "class A { }\n"), harness.root, failing));
    expect(failure?.message).toBe("Call flow of Parse.cs could not be read: parse failed");
  });
});

describe("corrupt caches", () => {
  it("a truncated callgraph.db is rebuilt: the picker answers not_found on the fresh index, no crash", async () => {
    const dir = tempFolder();
    const dbPath = path.join(dir, "callgraph.db");
    const first = await harness.newIndexer();
    const file = path.join(harness.root, "Cache.cs").replaceAll("\\", "/");
    first.indexFile([mkNode(file, "Write", 1)], [], file, "csharp", 1);
    await first.saveToFile(dbPath);
    first.dispose();
    fs.writeFileSync(dbPath, fs.readFileSync(dbPath).subarray(0, 100));

    const reloaded = await harness.newIndexer();
    try {
      expect(await reloaded.loadFromFile(dbPath)).toBe(false);
      const picked = pickCallGraphSymbol(reloaded.getDb(), harness.root, { filePath: file, symbolName: "Write" });
      expect(picked).toMatchObject({ ok: false, code: "not_found" });
      if (picked.ok) throw new Error("expected a miss");
      expect(picked.message).not.toContain(harness.root);
    } finally {
      reloaded.dispose();
    }
  });

  it("a truncated symbols.cache is analyzed again: the symbol uses are still answered", async () => {
    const root = tempFolder();
    writeFiles(root, {
      "App.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>\n',
      "Lib/Thing.cs": "namespace Lib { public class Thing { public static Thing Make() => new Thing(); } }\n",
      "Uses.cs": "using Lib;\nclass Uses { void Go() { Thing.Make(); } }\n",
    });
    const cacheDir = path.join(root, ".graph-it", "cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "symbols.cache"), '{"schema":1,"vers');
    const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
    try {
      spider.useSymbolAnalysisCache(cacheDir);
      await spider.buildFullIndex();
      const result = await spider.getSymbolUsesBetween(path.join(root, "Uses.cs"), path.join(root, "Lib/Thing.cs"));
      expect(result.usedSymbolCount).toBeGreaterThanOrEqual(1);
    } finally {
      await spider.dispose();
    }
  }, 60_000);
});
