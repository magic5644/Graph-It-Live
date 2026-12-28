import path from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("keeps the TypeScript compiler out of the MCP server, which only starts the worker that analyzes", async () => {
  const { metafile } = await build({
    entryPoints: [path.resolve("src/mcp/mcpServer.ts")],
    bundle: true, write: false, metafile: true, platform: "node", format: "esm", logLevel: "silent",
  });
  const inputs = Object.keys(metafile.inputs);
  expect(inputs).toContain("src/analyzer/utils/SymbolLookup.ts");
  expect(inputs.filter((input) => /node_modules\/(?:ts-morph|typescript)\//.test(input))).toEqual([]);
}, 60_000);
