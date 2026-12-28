import { afterEach, describe, expect, it } from "vitest";
import { Spider } from "@/analyzer/Spider";
import { createSpiderDependentsProvider } from "@/mcp/tools/impact";
import { repo, review, symbolNamed } from "./csharpReviewHarness";

const spiders: Spider[] = [];
afterEach(async () => {
  await Promise.all(spiders.splice(0).map((spider) => spider.dispose()));
});

const KEEP = "export function keep() {\n  return 1;\n}\n";

/** The review of a branch that removes `fmt`, imported by a Svelte file: real git diff, real index. */
async function removedFmt(script: string, markup: string) {
  const root = repo({
    "package.json": '{"name":"r","version":"1.0.0"}\n',
    "src/lib.ts": `export function fmt(a: string) {\n  return a.trim();\n}\n${KEEP}`,
    "src/U.svelte": `<script lang="ts">\n  import { fmt } from "./lib";\n${script}</script>\n${markup}\n`,
  }, { "src/lib.ts": KEEP });
  const spider = new Spider({ rootDir: root, extensionPath: process.cwd(), enableReverseIndex: true });
  spiders.push(spider);
  await spider.buildFullIndex();
  const result = await review(root, createSpiderDependentsProvider(spider, root, process.cwd()));
  const symbol = symbolNamed(result, "fmt");
  return { risk: symbol?.risk, unverified: symbol?.consumers.unverified.length };
}

describe("review of an export a Svelte file uses (#1022)", { timeout: 120_000 }, () => {
  it.each([
    ["script", '  fmt("a");\n', "<p>a</p>"],
    ["template expression", "", '<p>{fmt("a")}</p>'],
    ["use:", "", "<p use:fmt>a</p>"],
    ["transition:", "", "<p transition:fmt>a</p>"],
    ["in:", "", "<p in:fmt>a</p>"],
    ["out:", "", "<p out:fmt>a</p>"],
    ["animate:", "", "<p animate:fmt>a</p>"],
    ["namespace import", '  import * as ns from "./lib";\n', '<p>{ns.fmt("a")}</p>'],
  ])("rates its removal high: %s", async (_name, script, markup) => {
    expect(await removedFmt(script, markup)).toEqual({ risk: "high", unverified: 1 });
  });

  it("does not count a file that imports it without using it", async () => {
    expect(await removedFmt("", "<p>fmt</p>")).toEqual({ risk: "low", unverified: 0 });
  });
});
