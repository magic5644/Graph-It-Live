import { describe, expect, expectTypeOf, it } from "vitest";
import type { BreakingChangeType } from "@/analyzer/SignatureAnalyzer";
import { isCSharpFile } from "@/analyzer/SignatureAnalyzer";
import type { BreakingChangeType as McpBreakingChangeType } from "@/mcp/types";
import { analyzer, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();



describe("routing and guards of the C# comparison", () => {
  it("isCSharpFile matches .cs and the .cs.old/.cs.new side names, never .csproj or .csx", () => {
    for (const name of ["A.cs", "dir/A.CS", "A.cs.old", "A.cs.new", "C:\\w\\A.cs"]) expect(isCSharpFile(name)).toBe(true);
    for (const name of ["A.csproj", "A.csx", "A.cshtml", "cs", "A.cs.bak", "A.ts"]) expect(isCSharpFile(name)).toBe(false);
  });

  it("extract* methods throw for a .cs file instead of parsing it as TypeScript", () => {
    const message = /^C# files are compared by analyzeBreakingChanges only: (extractSignatures|extractInterfaceMembers|extractTypeAliases) does not support \.cs$/;
    expect(() => analyzer.extractSignatures("A.cs", "class A {}")).toThrow(message);
    expect(() => analyzer.extractInterfaceMembers("A.cs", "interface I {}")).toThrow(message);
    expect(() => analyzer.extractTypeAliases("A.cs", "class A {}")).toThrow(message);
  });

  it("re-export resolution throws for a .cs file", () => {
    expect(() => analyzer.specifiersThatMayImport("A.cs", "class A {}")).toThrow(/Re-export resolution is not supported for C#/);
    expect(() => analyzer.compareMovedRemoval("A.cs", "class A {}", "A", { filePath: "B.cs", content: "class A {}", importedName: "A" } as never)).toThrow(/Re-export resolution is not supported for C#/);
  });

  it("exportedDeclarationNames lists the surface types, nested ones included", () => {
    const names = analyzer.exportedDeclarationNames("A.cs", "namespace N;\npublic class A { public class B {} internal class C {} }\ninternal class D {}\n");
    expect([...names].sort()).toEqual(["N.A", "N.A.B"]);
  });

  it("a symbolName above 500 characters is a limit error for C#", () => {
    expect(() => analyzer.analyzeBreakingChanges("A.cs", "class A {}", "class A {}", "x".repeat(501))).toThrow(/^C# analysis limit exceeded: symbolName length \(501 > 500\)/);
    expect(() => analyzer.analyzeBreakingChanges("A.cs", "public class A {}", "public class A {}", "x".repeat(500))).toThrow(/not found/);
  });

  // The ranking bound itself (candidates and lengths) is proved by work in SymbolLookupBounds.test.ts.
  it("a symbolName unknown to a file with thousands of long names is an error with no suggestion", () => {
    const members = Array.from({ length: 3_000 }, (_, i) => `public int ${"n".repeat(300)}${i};`).join("\n");
    const source = `public class C {\n${members}\n}`;
    expect(() => analyzer.analyzeBreakingChanges("A.cs", source, source, "q".repeat(500))).toThrow(/not found in oldContent or newContent\. No symbol with a similar name is declared in this file\./);
  });

  it("the two BreakingChangeType unions are equal", () => {
    expectTypeOf<BreakingChangeType>().toEqualTypeOf<McpBreakingChangeType>();
    const values: BreakingChangeType[] = ["parameter-modifier-changed", "modifier-changed"];
    expect(values).toHaveLength(2);
  });
});
