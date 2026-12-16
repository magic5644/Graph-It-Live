import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { readGlobalUsingsPrefix, scanGlobalUsings } from "@/analyzer/callgraph/csharpGlobalPrefix";
import { MAX_CSHARP_GLOBAL_PREFIX_BYTES } from "@/analyzer/languages/csharpLimits";
import type { Harness } from "./csharpAttributeHarness";
import { workspace } from "./csharpAttributeCheckHarness";
import { createTreeSitterHarness } from "./treeSitterHarness";

describe("scanGlobalUsings", () => {
  it("reads global usings, aliases and statics; plain usings and extern aliases are skipped", () => {
    const text = "﻿// head\n/* c */ extern alias X;\nusing System;\n#nullable enable\nglobal using Ns.A; global using static Ns.T;\nglobal /* c */ using B = global::Ns.Other;\nnamespace N {}\nglobal using Late;\n";
    expect(scanGlobalUsings(text, false)).toEqual({ usings: ["Ns.A"], aliases: [["B", "Ns.Other"]], statics: ["Ns.T"] });
  });

  it("a file with no global using gives empty facts, not unread", () => {
    expect(scanGlobalUsings("using System;\n[assembly: A]\nclass C {}", false)).toEqual({ usings: [], aliases: [] });
    expect(scanGlobalUsings("global::Ns.C x;", false)).toEqual({ usings: [], aliases: [] });
    expect(scanGlobalUsings("usingFoo();", false)).toEqual({ usings: [], aliases: [] });
  });

  it("stays unread on a conditional directive, a cut prefix, a missing semicolon or an oversized directive", () => {
    expect(scanGlobalUsings("#if X\nglobal using A;\n#endif\n", false).notRead).toBe("preprocessor conditional");
    expect(scanGlobalUsings("global using A;\n// tail", true).notRead).toBe("prefix");
    expect(scanGlobalUsings("global using A", true).notRead).toBe("prefix");
    expect(scanGlobalUsings(`global using ${"A".repeat(400)};`, false).notRead).toBe("using directive too long");
    expect(scanGlobalUsings("using A;\n".repeat(300), false).notRead).toBe("too many using directives");
  });

  it("a prefix that ends after the last using is read, even when the file goes on", () => {
    expect(scanGlobalUsings("global using A;\nclass C {", true)).toEqual({ usings: ["A"], aliases: [] });
  });
});

describe("readGlobalUsingsPrefix (bound)", () => {
  const dir = mkdtempSync(join(tmpdir(), "gil-prefix-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };

  it("reads a using inside the cap, leaves a using past the cap unread, however large the file", () => {
    const pad = (bytes: number) => `// ${"x".repeat(bytes)}\n`;
    const near = file("near.cs", `${pad(MAX_CSHARP_GLOBAL_PREFIX_BYTES - 1000)}global using A;\nclass C {}\n${pad(5_000_000)}`);
    const far = file("far.cs", `${pad(MAX_CSHARP_GLOBAL_PREFIX_BYTES + 1000)}global using A;\nclass C {}\n`);
    expect(readGlobalUsingsPrefix(near)).toEqual({ usings: ["A"], aliases: [] });
    expect(readGlobalUsingsPrefix(far)?.notRead).toBe("prefix");
  });

  it.skipIf(process.platform === "win32")("U2: a FIFO with no writer returns null without blocking the open", () => {
    const fifo = join(dir, "pipe.cs");
    execFileSync("mkfifo", [fifo]);
    expect(readGlobalUsingsPrefix(fifo)).toBeNull();
  });

  it("returns null for a file that cannot be read", () => {
    expect(readGlobalUsingsPrefix(join(dir, "missing.cs"))).toBeNull();
  });
});

describe("a not-indexed C# file still gives its global usings", () => {
  let harness: Harness;
  const open: CallGraphIndexer[] = [];
  beforeAll(async () => { harness = await createTreeSitterHarness("gil-gp-"); });
  afterAll(async () => { open.forEach((i) => i.dispose()); await harness.dispose(); });

  const files = { "a.cs": "public class C { [Foo] public void M() {} }\n" };
  async function withMarker(globalText: string, reason: "limit exceeded" | "read failed") {
    const ws = await workspace(harness, files, open);
    const path = `${ws.root}/g.cs`;
    writeFileSync(path, globalText);
    ws.indexer.markNotIndexed(path, "csharp", reason);
    ws.indexer.resolveExternalEdges();
    return ws;
  }

  it("rule G applies: the attribute resolves through the global using of an over-limit file", async () => {
    const { check } = await withMarker("global using Ns;\nclass Huge {}\n", "limit exceeded");
    expect(check({ require: "Foo" }).counts).toMatchObject({ satisfied: 1, missing: 0, incomplete: 0 });
  });

  it("a conditional in the head leaves the global usings unread: the row stays incomplete", async () => {
    const { check } = await withMarker("#if X\nglobal using Ns;\n#endif\n", "limit exceeded");
    expect(check({ require: "Foo" }).counts).toMatchObject({ satisfied: 0, incomplete: 1 });
  });

  it("another failure reason reads nothing", async () => {
    const { check } = await withMarker("global using Ns;\n", "read failed");
    expect(check({ require: "Foo" }).counts).toMatchObject({ satisfied: 0, incomplete: 1 });
  });
});
