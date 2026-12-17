import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import type { CheckDecoratorsResult } from "@/analyzer/callgraph/decoratorCheck";
import type { Harness } from "./csharpAttributeHarness";
import { workspace } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

// Counts every scope lookup the extractor makes: a per-using walk costs one per namespace level (work, not time: testing.md).
const scopeWalks = vi.hoisted(() => ({ count: 0 }));
vi.mock("@/analyzer/callgraph/scopeIndex", async (original) => {
  const actual = await original<typeof import("@/analyzer/callgraph/scopeIndex")>();
  return { ...actual, nearestScope: (...args: Parameters<typeof actual.nearestScope>) => { scopeWalks.count++; return actual.nearestScope(...args); } };
});

let harness: Harness;
const open: CallGraphIndexer[] = [];
beforeAll(async () => { harness = await createTreeSitterHarness("gil-cul-"); });
afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });
const run = (files: Record<string, string>) => workspace(harness, files, open);

/** D is judged exactly one way: missing, incomplete with its reason, or (in neither list) satisfied. */
const verdict = (r: CheckDecoratorsResult, name = "D") => {
  if (r.missing.some((d) => d.name === name)) return "missing";
  const row = r.incomplete.find((d) => d.name === name);
  return row ? `incomplete:${row.reason}` : "satisfied";
};

// #925 U1 (`Authorize` is a listed inherited attribute: a certain workspace base makes D satisfied): a `using` in a namespace body is read before the outer namespace levels.
const OUTER = "namespace Outer { [Authorize] public class Base {} }\n";

describe("namespace-body usings shadow outer levels (#925 U1)", () => {
  it("U1-a: using Ext in Outer.In shadows Outer.Base; Ext outside the workspace: D is incomplete, never satisfied", async () => {
    const { check } = await run({ "a.cs": `${OUTER}namespace Outer.In { using Ext; public class D : Base {} }\n` });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).toBe("incomplete:base-class");
  });

  it("U1-b: Ext.Base in the workspace without the attribute: D is not satisfied", async () => {
    const { check } = await run({ "a.cs": `${OUTER}namespace Ext { public class Base {} }\nnamespace Outer.In { using Ext; public class D : Base {} }\n` });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).not.toBe("satisfied");
  });

  it("U1-c: a Base declared at the level of the using wins over it: D stays satisfied", async () => {
    const { check } = await run({ "a.cs": "namespace Outer { using Ext; [Authorize] public class Base {} public class D : Base {} }\n" });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).toBe("satisfied");
    expect(result.limitations?.length ?? 0).toBe(0);
  });

  it("U1-d: file-scoped namespace with a using after it shadows the outer level", async () => {
    const { check } = await run({ "b.cs": OUTER, "a.cs": "namespace Outer.In;\nusing Ext;\npublic class D : Base {}\n" });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).toBe("incomplete:base-class");
  });

  it("U1-e: a compilation-unit using (before the namespace) does not shadow: the outer Base is found first and D is satisfied", async () => {
    const { check } = await run({ "a.cs": `${OUTER}using Ext;\nnamespace Outer.In { public class D : Base {} }\n` });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).toBe("satisfied");
    expect(result.limitations?.length ?? 0).toBe(0);
  });

  it("U1-f: an alias using in the namespace body shadows too", async () => {
    const { check } = await run({ "a.cs": `${OUTER}namespace Outer.In { using Base = Ext.Thing; public class D : Base {} }\n` });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).not.toBe("satisfied");
  });

  it("U1-g: a using in a sibling namespace does not shadow", async () => {
    const { check } = await run({ "a.cs": `${OUTER}namespace Outer.A { using Ext; public class X {} }\nnamespace Outer.In { public class D : Base {} }\n` });
    const result = check({ require: "Authorize", target: "class" });
    expect(verdict(result)).toBe("satisfied");
    expect(result.limitations?.length ?? 0).toBe(0);
  });

  it("U1-j: past 256 using directives a file's usings are not walked: an outer-level base is never certain", async () => {
    // Compilation-unit usings alone leave D satisfied (U1-e); 257 of them skip the per-using walk and fail closed.
    const usings = Array.from({ length: 257 }, (_, i) => `using N${i};`).join("\n");
    const { check } = await run({ "o.cs": OUTER, "a.cs": `${usings}\nnamespace Outer.In { public class D : Base {} }\n` });
    expect(verdict(check({ require: "Authorize", target: "class" }))).toBe("incomplete:base-class");
    const { check: under } = await run({ "o.cs": OUTER, "a.cs": `${usings.split("\n").slice(1).join("\n")}\nnamespace Outer.In { public class D : Base {} }\n` });
    expect(verdict(under({ require: "Authorize", target: "class" }))).toBe("satisfied");
  });

  it("U1-k: 20,000 usings add no scope walks at namespace depth 64 over depth 8 (work count; the uncapped per-using walk added one per level per using)", async () => {
    const file = (depth: number) => `${Array.from({ length: depth }, (_, i) => `namespace N${i} {`).join("")}\n${"using A;\n".repeat(20_000)}public class D : Base {}\n${"}".repeat(depth)}\n`;
    const walks = async (depth: number) => {
      scopeWalks.count = 0;
      await run({ "a.cs": file(depth) });
      return scopeWalks.count;
    };
    // 64 is the container segment cap: a deeper file is refused by the extractor, so it measures nothing here.
    const shallow = await walks(8);
    const deep = await walks(64);
    expect(shallow).toBeGreaterThan(0); // positive control: the counter sees the real code
    expect(deep - shallow).toBeLessThan(500); // the declarations' own walks grow with depth; 20,000 usings x 56 levels would be ~1.1M
  }, 120_000);

  // A partial class keeps the deepest body-using namespace of any part, whichever part is read first.
  it.each([
    ["the first part", { "a.cs": "namespace Outer.In { using Ext; public partial class D : Base {} }\n", "z.cs": "namespace Outer.In { public partial class D {} }\n" }],
    ["the last part", { "a.cs": "namespace Outer.In { public partial class D : Base {} }\n", "z.cs": "namespace Outer.In { using Ext; public partial class D {} }\n" }],
  ])("U1-i: a body using on %s of a partial class shadows the outer Base: D is not satisfied", async (_where, files) => {
    const { check } = await run({ "o.cs": OUTER, ...files });
    expect(verdict(check({ require: "Authorize", target: "class" }))).not.toBe("satisfied");
  });
});
