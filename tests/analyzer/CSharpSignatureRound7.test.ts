import { describe, expect, it } from "vitest";
import { breaking, compare, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const shell = (member: string): string => `namespace N;\npublic class C { ${member} }`;
const constChange = (type: string, before: string, after: string) => breaking(shell(`public const ${type} A = ${before};`), shell(`public const ${type} A = ${after};`));

describe("a float or double constant compares by the value it stores", () => {
  it.each([
    ["double", "1", "1.0"], ["double", "1", "1d"], ["double", "0x10", "16.0"], ["double", "1e2", "100"], ["double", "1e-0", "1"],
    ["float", "1f", "1"], ["double", "0b101", "5"], ["double", "+1", "1"], ["double", "1_0", "10.0"],
    ["float", "1.00000001f", "1.0f"], ["float", "0.1f", "0.10000000149011612f"], ["float", "16777216f", "16777217f"], ["float", "1e3f", "1000.0"],
  ])("%s %s = %s", (type, before, after) => {
    expect(constChange(type, before, after)).toEqual([]);
  });

  it.each([
    ["double", "1", "2.0"], ["double", "0.1", "0.2"], ["float", "0.1", "0.1000001"], ["double", "0.1f", "0.1"], ["double", "1", "-1"],
  ])("%s %s differs from %s", (type, before, after) => {
    expect(constChange(type, before, after)).toHaveLength(1);
  });

  it("other types are unchanged: decimal keeps its scale, an int is not a real", () => {
    expect(constChange("decimal", "1m", "1.0m")).toHaveLength(1);
    expect(constChange("long", "1", "2")).toHaveLength(1);
    expect(constChange("long", "1", "0x1")).toEqual([]);
  });

  it("an expression keeps the text comparison", () => {
    expect(constChange("double", "1 + 1", "2")).toHaveLength(1);
  });
});

describe("redundant parentheses around a numeric literal", () => {
  it("(-1) = -1 and (1) = 1, shown without them", () => {
    expect(constChange("int", "-1", "(-1)")).toEqual([]);
    expect(constChange("int", "1", "(1)")).toEqual([]);
    expect(constChange("int", "((1))", "1")).toEqual([]);
    const [change] = constChange("int", "(-1)", "2");
    expect(change.description).toContain("const value changed -1 -> 2");
    expect(change.description).not.toContain("(");
  });

  it("any other parenthesised expression keeps its text", () => {
    expect(constChange("int", "(1 + 2)", "3")).toHaveLength(1);
    expect(constChange("int", "(A)", "1")).toHaveLength(1);
  });
});

describe("an abstract member that was already not implementable outside the assembly", () => {
  const abstractClass = (members: string): string => `namespace N;\npublic abstract class C { ${members} }`;

  it("adding another internal abstract member is no error", () => {
    expect(breaking(abstractClass("internal abstract void X();"), abstractClass("internal abstract void X(); internal abstract void Y();"))).toEqual([]);
  });

  it("adding a public abstract member is no error either", () => {
    expect(breaking(abstractClass("internal abstract void X();"), abstractClass("internal abstract void X(); public abstract void Y();"))).toEqual([]);
  });

  it("the first internal abstract member is still an error, so is a second one added with it", () => {
    expect(breaking(abstractClass("public abstract void X();"), abstractClass("public abstract void X(); internal abstract void Y();"))).toHaveLength(1);
    expect(breaking(abstractClass(""), abstractClass("internal abstract void X(); internal abstract void Y();"))).toHaveLength(2);
  });

  it("a plain abstract member is still an error when nothing blocked derived types", () => {
    expect(breaking(abstractClass("public abstract void X();"), abstractClass("public abstract void X(); public abstract void Y();"))).toHaveLength(1);
  });
});

describe("only the types in scope shadow an imported base", () => {
  const unrelated = (base: string): string => `using S;\nnamespace N;\npublic class C : ${base} {}\npublic class X { public class B {} }`;
  const enclosing = (base: string): string => `using S;\nnamespace N;\npublic class X { public class B {} public class C : ${base} {} }`;

  it("a nested type of an unrelated type does not block pairing", () => {
    expect(breaking(unrelated("B"), unrelated("S.B"))).toEqual([]);
  });

  it("a nested type of an enclosing type does shadow the import", () => {
    expect(breaking(enclosing("B"), enclosing("S.B"))).toHaveLength(1);
  });

  it("a top-level type still shadows it", () => {
    const top = (base: string): string => `using S;\nnamespace N;\npublic class C : ${base} {}\npublic class B {}`;
    expect(breaking(top("B"), top("S.B"))).toHaveLength(1);
  });

  it("compare still runs on both sides", () => {
    expect(compare(unrelated("B"), unrelated("B"))).toBeDefined();
  });
});
