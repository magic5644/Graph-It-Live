import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallGraphIndexer, type CallGraphEdge, type CallGraphNode } from "@/analyzer/callgraph/CallGraphIndexer";
import { nearestCandidatePicker, type PathCandidate } from "@/analyzer/callgraph/nearestCandidate";
import { QUALIFIED_PREFIX, qualifiedCandidates, type QualifiedMember, type QualifiedType } from "@/analyzer/callgraph/qualifiedCalls";
import { normalizePath } from "@/shared/path";
import { NO_DECORATORS } from "../../testUtils";

/** The linear pick the trie replaces, kept as the parity reference. */
function referencePick<T extends PathCandidate>(sourcePath: string, candidates: T[]): T {
  const shared = (a: string, b: string) => {
    const dirA = a.split("/").slice(0, -1);
    const dirB = b.split("/").slice(0, -1);
    let count = 0;
    while (count < Math.min(dirA.length, dirB.length) && dirA[count] === dirB[count]) count++;
    return count;
  };
  let best = candidates[0];
  let bestSim = shared(sourcePath, best.path);
  for (const c of candidates.slice(1)) {
    const sim = shared(sourcePath, c.path);
    if (sim > bestSim || (sim === bestSim && (c.isExported > best.isExported || (c.isExported === best.isExported && c.id < best.id)))) {
      best = c;
      bestSim = sim;
    }
  }
  return best;
}

/** Seeded generator so a parity failure is reproducible. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

describe("nearestCandidatePicker", () => {
  const candidate = (id: string, file: string, isExported = 0): PathCandidate => ({ id, path: file, isExported });

  it("returns the only candidate of a list of one", () => {
    const only = candidate("a:1", "/w/a.ts");
    expect(nearestCandidatePicker([only])("/elsewhere/x.ts")).toBe(only);
  });

  it("prefers the deepest shared directory, then exported, then the lowest id as a string", () => {
    const pick = nearestCandidatePicker([candidate("a:9", "/w/x/a.ts"), candidate("a:10", "/w/x/b.ts"), candidate("near", "/w/y/z/c.ts")]);
    expect(pick("/w/y/z/caller.ts").id).toBe("near");
    // "a:10" sorts before "a:9" as a string, as the stored ids do.
    expect(pick("/w/x/caller.ts").id).toBe("a:10");
    const exported = nearestCandidatePicker([candidate("a:1", "/w/x/a.ts"), candidate("b:2", "/w/x/b.ts", 1)]);
    expect(exported("/w/x/caller.ts").id).toBe("b:2");
    expect(exported("/other/caller.ts").id).toBe("b:2");
  });

  it("keeps directories named like Object prototype keys apart", () => {
    const pick = nearestCandidatePicker([candidate("proto", "/w/__proto__/a.ts"), candidate("ctor", "/w/constructor/b.ts")]);
    expect(pick("/w/__proto__/caller.ts").id).toBe("proto");
    expect(pick("/w/constructor/caller.ts").id).toBe("ctor");
    expect(pick("/w/toString/caller.ts").id).toBe("ctor");
  });

  it("matches the linear pick on 1,000 random path sets, Windows drive paths included", () => {
    const next = random(42);
    const segment = () => ["a", "b", "c", "c:", "C:"][Math.floor(next() * 5)];
    const file = () => `${Array.from({ length: 1 + Math.floor(next() * 4) }, segment).join("/")}/f.ts`;
    for (let set = 0; set < 1000; set++) {
      const candidates = Array.from({ length: 1 + Math.floor(next() * 8) }, (_, i) =>
        candidate(`${file()}:n:${Math.floor(next() * 20)}${i}`, next() < 0.5 ? file() : `/${file()}`, next() < 0.5 ? 1 : 0));
      const pick = nearestCandidatePicker(candidates);
      for (let probe = 0; probe < 4; probe++) {
        const source = next() < 0.5 ? file() : `/${file()}`;
        expect(pick(source)).toBe(referencePick(source, candidates));
      }
    }
  });

  it("reads each candidate path once, however many stubs pick (work count)", () => {
    let reads = 0;
    const n = 2000;
    const candidates = Array.from({ length: n }, (_, i): PathCandidate => {
      const file = `/w/p${i}/run.ts`;
      return { id: `${file}:run:1`, isExported: 1, get path() { reads++; return file; } };
    });
    const pick = nearestCandidatePicker(candidates);
    for (let i = 0; i < n; i++) expect(pick(`/w/p${i}/caller.ts`)).toBe(candidates[i]);
    expect(reads).toBe(n);
  });
});

describe("qualifiedCandidates bounds", () => {
  const member = (over: Partial<QualifiedMember>): QualifiedMember =>
    ({ id: "id", path: "/w/a.cs", folder: "", startLine: 1, endLine: 2, isExported: 1, owner: "", ...over });
  const target = (mode: string, key: string, name: string, owners?: string[]) =>
    `${QUALIFIED_PREFIX}${JSON.stringify(owners ? [mode, key, name, owners] : [mode, key, name])}`;
  const ids = (found: readonly QualifiedMember[]) => found.map(c => c.id);

  it("walks each declaring span when the candidates outnumber the types, in candidate order", () => {
    const members = [
      member({ id: "late", startLine: 8, endLine: 9 }),
      member({ id: "outside", startLine: 20, endLine: 21 }),
      member({ id: "early", startLine: 2, endLine: 3 }),
      member({ id: "inner", startLine: 5, endLine: 5 }),
      member({ id: "otherFile", path: "/w/b.cs", startLine: 2, endLine: 3 }),
    ];
    // An outer and a nested type of the same name merge into one span; a later type on the boundary line overlaps it.
    const types: QualifiedType[] = [
      { path: "/w/a.cs", startLine: 1, endLine: 10, owner: "" },
      { path: "/w/a.cs", startLine: 4, endLine: 6, owner: "" },
    ];
    expect(ids(qualifiedCandidates(target("type", "T", "f"), () => members, () => types))).toEqual(["late", "early", "inner"]);
  });

  it("refuses a member that straddles two types of the same file", () => {
    const members = [member({ id: "straddles", startLine: 4, endLine: 12 }), member({ id: "a", startLine: 2, endLine: 3 }), member({ id: "b", startLine: 13, endLine: 14 })];
    const types: QualifiedType[] = [{ path: "/w/a.cs", startLine: 1, endLine: 10, owner: "" }, { path: "/w/a.cs", startLine: 10, endLine: 20, owner: "" }];
    expect(ids(qualifiedCandidates(target("type", "T", "f"), () => members, () => types))).toEqual(["a", "b"]);
    expect(ids(qualifiedCandidates(target("type", "T", "f"), () => members.slice(0, 1), () => types))).toEqual([]);
  });

  it("gives no candidate when no owner scope declares the type", () => {
    const types: QualifiedType[] = [{ path: "/w/a.cs", startLine: 0, endLine: 9, owner: "N" }];
    expect(qualifiedCandidates(target("type", "T", "f", ["Other"]), () => [member({})], () => types)).toEqual([]);
    expect(ids(qualifiedCandidates(target("type", "T", "f", ["Other", "N"]), () => [member({})], () => types))).toEqual(["id"]);
  });

  it("counts a Rust owner listed twice once", () => {
    const members = [member({ id: "twice", path: "/w/src/x.rs", owner: "key,key" })];
    expect(ids(qualifiedCandidates(target("module", "key", "f"), () => members, () => []))).toEqual(["twice"]);
  });

  it("reads each member and type once for n targets on n homonyms (work count)", () => {
    const n = 2000;
    let reads = 0;
    const counted = <T extends object>(value: T, key: keyof T): T => {
      const stored = value[key];
      return Object.defineProperty(value, key, { get() { reads++; return stored; } });
    };
    // Fan-out: n types T{i}, each declaring Create(); the stub T{i}.Create sees all n Create members.
    const creates = Array.from({ length: n }, (_, i) => counted(member({ id: `c${i}`, path: `/w/u${i}.cs` }), "path"));
    for (let i = 0; i < n; i++) {
      const types: QualifiedType[] = [{ path: `/w/u${i}.cs`, startLine: 0, endLine: 5, owner: "" }];
      expect(ids(qualifiedCandidates(target("type", `T${i}`, "Create", [""]), () => creates, () => types))).toEqual([`c${i}`]);
    }
    expect(reads).toBeLessThanOrEqual(4 * n);
    // Homonyms: n types named T in namespaces N{i}; the stub T.F{i} with owners [N{i}].
    reads = 0;
    const homonyms = Array.from({ length: n }, (_, i): QualifiedType => counted({ path: `/w/u${i}.cs`, startLine: 0, endLine: 5, owner: `N${i}` }, "owner"));
    for (let i = 0; i < n; i++) {
      const own = [member({ id: `f${i}`, path: `/w/u${i}.cs` })];
      expect(ids(qualifiedCandidates(target("type", "T", `F${i}`, [`N${i}`]), () => own, () => homonyms))).toEqual([`f${i}`]);
    }
    expect(reads).toBeLessThanOrEqual(4 * n);
    // Go: n package calls into n folders over one member list.
    reads = 0;
    const runs = Array.from({ length: n }, (_, i) => counted(member({ id: `g${i}`, folder: `p${i}` }), "folder"));
    for (let i = 0; i < n; i++) expect(ids(qualifiedCandidates(target("folder", `p${i}`, "Run"), () => runs, () => []))).toEqual([`g${i}`]);
    expect(reads).toBeLessThanOrEqual(4 * n);
  });
});

describe("CallGraphIndexer qualified resolution reads", () => {
  const SQL_WASM_PATH = path.join(path.resolve(), "node_modules", "sql.js", "dist", "sql-wasm.wasm");
  let indexer: CallGraphIndexer;

  beforeEach(async () => {
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
  });

  afterEach(() => indexer.dispose());

  const node = (file: string, name: string, type: CallGraphNode["type"], startLine: number, endLine: number, owner?: string): CallGraphNode => ({
    id: `${file}:${name}:${startLine}`, name, type, lang: "csharp", path: file, folder: "/w", startLine, endLine, startCol: 0, isExported: true, owner,
  });

  /** n units declaring T{i}.Create() and n callers of T{i}.Create(); returns the caller -> target pairs after resolution. */
  function resolveFanOut(n: number): Map<string, string> {
    for (let i = 0; i < n; i++) {
      const unit = normalizePath(`/w/u${i}.cs`);
      indexer.indexFile([node(unit, `T${i}`, "class", 1, 3), node(unit, "Create", "method", 2, 2, `T${i}`)], [], unit, "csharp", 1, NO_DECORATORS);
      const peer = normalizePath(`/w/p${i}.cs`);
      const caller = node(peer, "M", "method", 2, 2, `C${i}`);
      const edge: CallGraphEdge = { sourceId: caller.id, targetId: `${QUALIFIED_PREFIX}${JSON.stringify(["type", `T${i}`, "Create", [""]])}`, typeRelation: "CALLS", sourceLine: 2 };
      indexer.indexFile([node(peer, `C${i}`, "class", 1, 3), caller], [edge], peer, "csharp", 1, NO_DECORATORS);
    }
    const db = indexer.getDb();
    const original = db.prepare.bind(db);
    // Each prepared or re-bound SELECT runs a query over `nodes` (`nodes.name` has no index): one per type name is quadratic.
    const prepare = vi.spyOn(db, "prepare").mockImplementation((sql, params) => {
      const stmt = original(sql, params);
      if (!/^\s*SELECT/i.test(sql)) return stmt;
      queries++;
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (values) => { queries++; return bind(values); };
      return stmt;
    });
    queries = 0;
    indexer.resolveExternalEdges();
    prepare.mockRestore();
    counts.push(queries);
    const rows = indexer.getDb().exec("SELECT source_id, target_id FROM edges WHERE type_relation = 'CALLS'")[0]?.values ?? [];
    return new Map(rows.map(([source, targetId]) => [String(source), String(targetId)]));
  }
  const counts: number[] = [];
  let queries = 0;

  it("resolves each caller to its own type's member with a query count independent of the target count (work count)", async () => {
    const small = resolveFanOut(5);
    for (let i = 0; i < 5; i++) expect(small.get(`${normalizePath(`/w/p${i}.cs`)}:M:2`)).toBe(`${normalizePath(`/w/u${i}.cs`)}:Create:2`);
    indexer.dispose();
    indexer = new CallGraphIndexer(SQL_WASM_PATH);
    await indexer.init();
    const large = resolveFanOut(200);
    expect(large.get(`${normalizePath("/w/p199.cs")}:M:2`)).toBe(`${normalizePath("/w/u199.cs")}:Create:2`);
    expect(counts[1]).toBe(counts[0]);
  });
});
