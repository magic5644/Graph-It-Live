/**
 * C# caps of the call graph extractor (sec127): the container of every definition (`nodes.owner`), refused with the
 * whole file over its chars or segments, never stored cut.
 */
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractionFailure } from "@/analyzer/callgraph/CallGraphIndexer";
import { assertContainerFits } from "@/analyzer/callgraph/extractLimits";
import { MAX_CSHARP_CONTAINER_CHARS, MAX_CSHARP_CONTAINER_SEGMENTS } from "@/analyzer/languages/csharpLimits";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";
import { createTreeSitterHarness } from "./treeSitterHarness";

type Harness = Awaited<ReturnType<typeof createTreeSitterHarness>>;

const dotted = (count: number) => Array.from({ length: count }, (_, i) => `S${i}`).join(".");

describe("C# extractor caps", () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-cs-extract-limits-"); }, 60_000);
  afterAll(async () => { await harness.dispose(); });

  const extract = (file: string, source: string) => harness.extractor.extractSource(path.join(harness.root, file), "csharp", source);
  const refusal = async (run: Promise<unknown>): Promise<string> => {
    const error = await run.then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(SpiderError);
    expect((error as SpiderError).code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    // The indexer records it under "files not indexed", never as an empty success.
    expect(extractionFailure(error)).toBe("limit exceeded");
    return (error as SpiderError).message;
  };
  const ownerOf = (nodes: { name: string; owner?: string }[], name: string) => nodes.find((node) => node.name === name)?.owner;

  describe("container (nodes.owner)", () => {
    it("stores a container of exactly the segment cap, namespaces and classes counted together", async () => {
      const namespace = dotted(MAX_CSHARP_CONTAINER_SEGMENTS - 2);
      const { nodes } = await extract("ok.cs", `namespace ${namespace} { class C0 { class C1 { void Run() { } } } }`);
      expect(ownerOf(nodes, "Run")).toBe(`${namespace}.C0.C1`);
      expect(ownerOf(nodes, "Run")?.split(".")).toHaveLength(MAX_CSHARP_CONTAINER_SEGMENTS);
    });

    it("refuses the file one segment past the cap, the segment reached through a nested class", async () => {
      const message = await refusal(extract("deep.cs", `namespace ${dotted(MAX_CSHARP_CONTAINER_SEGMENTS - 1)} { class C0 { class C1 { void Run() { } } } }`));
      expect(message).toBe(`Analysis limit exceeded: C# container (${MAX_CSHARP_CONTAINER_SEGMENTS + 1} > ${MAX_CSHARP_CONTAINER_SEGMENTS} segments) in deep.cs`);
    });

    it("refuses one dotted namespace of one segment past the cap", async () => {
      const message = await refusal(extract("dotted.cs", `namespace ${dotted(MAX_CSHARP_CONTAINER_SEGMENTS + 1)} { class C { } }`));
      expect(message).toContain(`C# container (${MAX_CSHARP_CONTAINER_SEGMENTS + 1} > ${MAX_CSHARP_CONTAINER_SEGMENTS} segments)`);
    });

    it("counts segments across nested namespace blocks too", async () => {
      const nested = (count: number) => `${Array.from({ length: count }, (_, i) => `namespace N${i} {`).join(" ")} class C { } ${"}".repeat(count)}`;
      const { nodes } = await extract("blocks.cs", nested(MAX_CSHARP_CONTAINER_SEGMENTS));
      expect(ownerOf(nodes, "C")?.split(".")).toHaveLength(MAX_CSHARP_CONTAINER_SEGMENTS);
      await refusal(extract("blocks-deep.cs", nested(MAX_CSHARP_CONTAINER_SEGMENTS + 1)));
    });

    it("stores a container of exactly the char cap and refuses one char more", async () => {
      const name = (chars: number) => `N${"x".repeat(chars - 1)}`;
      const { nodes } = await extract("long.cs", `namespace ${name(MAX_CSHARP_CONTAINER_CHARS)} { class C { } }`);
      expect(ownerOf(nodes, "C")).toHaveLength(MAX_CSHARP_CONTAINER_CHARS);
      const message = await refusal(extract("longer.cs", `namespace ${name(MAX_CSHARP_CONTAINER_CHARS + 1)} { class C { } }`));
      expect(message).toBe(`Analysis limit exceeded: C# container (${MAX_CSHARP_CONTAINER_CHARS + 1} > ${MAX_CSHARP_CONTAINER_CHARS} chars) in longer.cs`);
    });

    it("leaves other languages' owners alone", async () => {
      const { nodes } = await harness.extractor.extractSource(path.join(harness.root, "r.rs"), "rust", `impl ${"T".repeat(MAX_CSHARP_CONTAINER_CHARS + 5)} { fn f() {} }\n`);
      expect(ownerOf(nodes, "f")).toHaveLength(MAX_CSHARP_CONTAINER_CHARS + 5);
    });
  });

  describe("assertContainerFits", () => {
    it("refuses a `/` in a container, which no identifier holds", () => {
      expect(() => assertContainerFits("A/B", path.join(harness.root, "a.cs"), harness.root)).toThrow("Analysis limit exceeded: C# container separators (1 > 0) in a.cs");
      expect(() => assertContainerFits("A.B", path.join(harness.root, "a.cs"), harness.root)).not.toThrow();
    });
  });
});
