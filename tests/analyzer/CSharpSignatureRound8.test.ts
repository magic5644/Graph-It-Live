import { describe, expect, it } from "vitest";
import { countBigWalks } from "./callgraph/bigWalkCounter";
import { breaking, compare, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const shell = (member: string): string => `namespace N;\npublic class C { ${member} }`;
const constChange = (type: string, before: string, after: string) => breaking(shell(`public const ${type} A = ${before};`), shell(`public const ${type} A = ${after};`));
const abstractClass = (members: string): string => `namespace N;\npublic abstract class C { ${members} }`;

describe("an abstract member added to a class no outside type could derive from before", () => {
  it("is no error when the same edit removes the member that blocked derived types", () => {
    expect(breaking(abstractClass("internal abstract void A();"), abstractClass("public abstract void B();"))).toEqual([]);
    expect(breaking(abstractClass("internal abstract void A(); public abstract void P();"), abstractClass("public abstract void P(); public abstract void B();"))).toEqual([]);
  });

  it("is no error when the old constructors were closed to outside derived types", () => {
    const closed = "internal C() {}";
    expect(breaking(abstractClass(closed), abstractClass("public C() {} internal abstract void B();")).filter((c) => c.type === "member-added")).toEqual([]);
  });

  it("still breaks a class that was derivable before", () => {
    expect(breaking(abstractClass(""), abstractClass("public abstract void B();"))).toHaveLength(1);
    expect(breaking(abstractClass(""), abstractClass("internal abstract void B();"))).toHaveLength(1);
  });
});

describe("a nested type inherited from a base class of the file shadows an imported base", () => {
  const inherited = (base: string): string =>
    `namespace N;\npublic class B { public class List<T> {} }\npublic class D : B { public class F : ${base} {} }`;

  it("keeps the base change: List<int> inside D is B.List<T>", () => {
    expect(breaking(inherited("System.Collections.Generic.List<int>"), `using System.Collections.Generic;\n${inherited("List<int>")}`)).toHaveLength(1);
  });

  it("does not block a name no base class of the file declares", () => {
    const plain = (base: string, usings = ""): string => `${usings}namespace N;\npublic class B { public class Other {} }\npublic class D : B { public class F : ${base} {} }`;
    expect(breaking(plain("System.Collections.Generic.List<int>"), plain("List<int>", "using System.Collections.Generic;\n"))).toEqual([]);
  });
});

describe("the scope lookup copies nothing per type", () => {
  const siblings = (count: number, base: string): string =>
    `using S;\nnamespace N;\npublic class O { ${Array.from({ length: count }, (_, i) => `public class T${i} : ${base} {}`).join(" ")} }`;

  it("pairs every sibling's base through the import", () => {
    expect(compare(siblings(50, "B"), siblings(50, "S.B"))).toEqual([]);
  });

  // Copying the visible names per type made 4x the nested siblings cost 16x; walking sets built once per file keeps it linear.
  it("grows linearly with nested siblings", () => {
    const small = siblings(2000, "B");
    const large = siblings(8000, "B");
    // Work counter, not time: a per-type copy walks a set of every nested sibling once per pair (thousands of walks).
    const walks = (source: string): number => countBigWalks(1000, () => compare(source, source)).walks;
    expect(walks(large)).toBeLessThan(50);
    expect(walks(small)).toBeLessThan(50);
  }, 120_000);
});

describe("const zero keeps its sign", () => {
  it("-0.0 and 0.0 store different doubles", () => {
    expect(constChange("double", "-0.0", "0.0")).toHaveLength(1);
    expect(constChange("float", "0f", "-0f")).toHaveLength(1);
  });

  it("an integer zero has no sign", () => {
    expect(constChange("int", "-0", "0")).toEqual([]);
    expect(constChange("double", "0", "0.0")).toEqual([]);
  });
});
