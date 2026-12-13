import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { normalizePath } from "@/shared/path";
import { createTreeSitterHarness } from "./treeSitterHarness";
import { ENCLOSING_CORPUS } from "./enclosingCorpus";

type Harness = Awaited<ReturnType<typeof createTreeSitterHarness>>;
const GOLDEN = path.resolve("tests/analyzer/callgraph/__fixtures__/extraction-golden.json");

describe("enclosing definition (differential)", () => {
  let harness: Harness;
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-enclosing-"); });
  afterAll(async () => { await harness.dispose(); });

  it("extracts every grammar's corpus exactly as the ancestor walk did", async () => {
    const actual: Record<string, unknown> = {};
    for (const [name, { file, lang, source }] of Object.entries(ENCLOSING_CORPUS)) {
      const abs = path.join(harness.root, file);
      const result = await harness.extractor.extractSource(abs, lang, source);
      actual[name] = JSON.parse(JSON.stringify(result).replaceAll(normalizePath(harness.root), "<root>"));
    }
    if (process.env.WRITE_GOLDEN) writeFileSync(GOLDEN, JSON.stringify(actual, null, 1));
    expect(actual).toEqual(JSON.parse(readFileSync(GOLDEN, "utf8")));
  });
});
