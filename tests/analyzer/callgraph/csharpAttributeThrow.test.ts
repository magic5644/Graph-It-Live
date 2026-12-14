import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/analyzer/callgraph/csharpAttributeResolve", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/analyzer/callgraph/csharpAttributeResolve")>()),
  resolveCsharpAttributeIdentitiesInDb: () => { throw new Error("boom"); },
}));

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { createTreeSitterHarness } from "./treeSitterHarness";

let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
beforeAll(async () => { harness = await createTreeSitterHarness("gil-csthrow-"); });
afterAll(async () => { await harness.dispose(); });

describe("a throwing identity pass", () => {
  it("returns null, leaves the state at all, and still resolves call edges and cycles", async () => {
    const indexer: CallGraphIndexer = await harness.newIndexer();
    try {
      await harness.indexInto(indexer, {
        "a.ts": 'import { g } from "./b";\nexport function f() { g(); }\n',
        "b.ts": 'import { f } from "./a";\nexport function g() { f(); }\n',
        "c.cs": "[Foo] class C {}\n",
      });
      expect(indexer.resolveCsharpAttributeIdentities()).toBeNull();
      const db = indexer.getDb();
      expect(db.exec("SELECT value FROM metadata WHERE key = 'csharp_resolve'")[0].values[0][0]).toBe('{"all":true,"pending":[]}');
      expect(db.exec("SELECT COUNT(*) FROM edges WHERE type_relation = 'CALLS' AND target_id LIKE '@@%'")[0].values[0][0]).toBe(0);
      expect(db.exec("SELECT COUNT(*) FROM edges WHERE type_relation = 'CALLS' AND is_cyclic = 1")[0].values[0][0]).toBe(2);
    } finally {
      indexer.dispose();
    }
  });
});
