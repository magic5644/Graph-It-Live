import { describe, expect, it } from "vitest";
import { MAX_CSHARP_BASES_PER_TYPE, MAX_CSHARP_BASE_PAIRS, MAX_CSHARP_IMPORTS } from "@/analyzer/languages/csharpLimits";
import { readCSharpApi } from "@/analyzer/utils/csharpSignatures";
import { scopeParamNames } from "@/analyzer/utils/csharpApiModel";
import { breaking, compare, infos, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const LIMIT = /^C# analysis limit exceeded: /;
const failure = (run: () => unknown): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
};
const range = (count: number, make: (index: number) => string): string[] => Array.from({ length: count }, (_, index) => make(index));
const usings = (count: number): string => range(count, (i) => `using U${i};`).join("\n");
/** Best of three, in ms: a ratio of two of these compares work, not machine speed. */
const bestOf3 = (run: () => unknown): number => {
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 3; i++) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
};

describe("base pairing is bounded", () => {
  const bases = (count: number, qualify: boolean): string => range(count, (i) => `${qualify ? "S." : ""}B${i}`).join(", ");
  const types = (count: number, count64: number, qualify: boolean): string =>
    range(count, (i) => `public class T${i} : ${bases(count64, qualify)} {}`).join("\n");

  it("pairs a simple base with its qualified form through an import", () => {
    const old = "using S;\nnamespace N;\npublic class C : B {}";
    expect(breaking(old, "namespace N;\npublic class C : S.B {}")).toEqual([]);
  });

  it("a type of the file named like the base shadows the import, a namesake of another arity does not", () => {
    const old = "using S;\nnamespace N;\npublic class C : B {}\npublic class B {}";
    expect(breaking(old, old.replace(": B", ": S.B"))).toHaveLength(1);
    const other = "using S;\nnamespace N;\npublic class C : B {}\npublic class B<T> {}";
    expect(breaking(other, other.replace(": B", ": S.B"))).toEqual([]);
  });

  it("more than 64 bases after merging partial parts is a limit error", () => {
    const parts = (n: number): string => range(n, (i) => `public partial class P : ${range(MAX_CSHARP_BASES_PER_TYPE, (j) => `I${i}x${j}`).join(", ")} {}`).join("\n");
    expect(readCSharpApi(parts(1), "A.cs").types).toHaveLength(1);
    expect(failure(() => compare(parts(2), parts(2))).message).toMatch(new RegExp(`${LIMIT.source}bases per type \\(128 > 64\\)`));
  });

  it("the import count is capped", () => {
    expect(readCSharpApi(`${usings(MAX_CSHARP_IMPORTS)}\nclass C {}`, "A.cs").imports).toHaveLength(MAX_CSHARP_IMPORTS);
    expect(failure(() => readCSharpApi(`${usings(MAX_CSHARP_IMPORTS + 1)}\nclass C {}`, "A.cs")).message).toMatch(/using directives \(2001 > 2000\)/);
  });

  it("the cost of 64 bases does not grow with the imports", () => {
    const source = (count: number, qualify: boolean): string => `${usings(count)}\nnamespace N;\npublic class C : ${bases(64, qualify)} {}`;
    const few = bestOf3(() => compare(source(1, false), source(1, true)));
    const many = bestOf3(() => compare(source(MAX_CSHARP_IMPORTS, false), source(MAX_CSHARP_IMPORTS, true)));
    expect(many / Math.max(few, 1)).toBeLessThan(25);
  });

  it("past the file's pair budget nothing is paired: removals and additions stay, none is lost", () => {
    const count = Math.floor(MAX_CSHARP_BASE_PAIRS / (64 * 64)) + 4;
    const old = `using S;\nnamespace N;\n${types(count, 64, false)}`;
    const now = `namespace N;\n${types(count, 64, true)}`;
    const removals = breaking(old, now).filter((change) => change.type === "member-removed");
    // The first types are paired (no change); the last 4 report every base as removed.
    expect(removals).toHaveLength(4 * 64);
    expect(removals.every((change) => change.severity === "error")).toBe(true);
  });
});

describe("type parameter names are not copied per type", () => {
  const generics = (depth: number, params: number, siblings: number): string => {
    const names = range(params, (i) => `A${i}`).join(", ");
    const open = range(depth, () => `public class a<${names}> {`).join("\n");
    return `namespace N;\n${open}\n${range(siblings, (i) => `public class S${i} {}`).join("\n")}\n${"}".repeat(depth)}`;
  };

  it("a sibling keeps only its own names; the names in scope are resolved on demand", () => {
    const api = readCSharpApi(generics(3, 2, 1), "A.cs");
    const sibling = api.types.find((type) => type.key.endsWith(".S0"));
    expect(sibling?.paramNames).toEqual([]);
    expect(scopeParamNames(sibling!)).toEqual(["A0", "A1", "A0", "A1", "A0", "A1"]);
  });

  it("a 227 KB file of 120 nested generic types and 9000 siblings holds no per-type list", () => {
    const source = generics(120, 60, 9000);
    expect(source.length).toBeLessThan(1_048_576);
    const api = readCSharpApi(source, "A.cs");
    expect(api.types).toHaveLength(9120);
    expect(api.types.reduce((total, type) => total + type.paramNames.length, 0)).toBe(120 * 60);
  }, 30_000);

  it("a removed base of a nested type is still shown by the name in scope", () => {
    const old = "namespace N;\npublic class O<T> { public class I : L<T> {} }\npublic class L<U> {}";
    const now = "namespace N;\npublic class O<T> { public class I {} }\npublic class L<U> {}";
    expect(breaking(old, now).map((change) => change.description)).toEqual(["Type N.O.I no longer derives from or implements L<T>"]);
  });
});

describe("a type that is not generic does not shadow its generic namesake (and the reverse)", () => {
  it("`X<T>` declared does not hide the import of `X`", () => {
    const old = "using S;\nnamespace N;\npublic class C : X {}\npublic class X<T> {}";
    expect(breaking(old, old.replace(": X", ": S.X"))).toEqual([]);
  });
  it("`X` declared does not hide the import of `X<int>`", () => {
    const old = "using S;\nnamespace N;\npublic class C : X<int> {}\npublic class X {}";
    expect(breaking(old, old.replace(": X<int>", ": S.X<int>"))).toEqual([]);
  });
});

describe("the partial note", () => {
  it("is not given for a type that is no longer partial", () => {
    expect(infos("namespace N;\npublic partial class P { public int A; }", "namespace N;\npublic class P { public int A; }").filter((line) => line.includes("partial type"))).toEqual([]);
  });
  it("is given for a type that stays partial, or is removed, or becomes partial", () => {
    const partial = "namespace N;\npublic partial class P { public int A; }";
    expect(infos(partial, partial).some((line) => line.includes("partial type N.P may have parts"))).toBe(true);
    expect(infos(partial, "namespace N;\npublic class Q {}").some((line) => line.includes("partial type N.P"))).toBe(true);
    expect(infos("namespace N;\npublic class P { public int A; }", partial).some((line) => line.includes("partial type N.P"))).toBe(true);
  });
});

describe("const values", () => {
  const field = (value: string): string => `namespace N;\npublic class C { public const double K = ${value}; }`;
  const same = (a: string, b: string): void => expect(breaking(field(a), field(b))).toEqual([]);

  it("char literals compare by value", () => {
    same("'a'", "'\\x61'");
    same("'a'", "'\\u0061'");
    expect(breaking(field("'a'"), field("'b'"))).toHaveLength(1);
  });
  it("real literals compare by suffix-normalised value", () => {
    same("1f", "1.0f");
    same("1F", "1.0f");
    same("1d", "1.0");
    same("1_0.5", "10.50");
    same("1e1", "10.0");
  });
  it("different types or values stay different", () => {
    expect(breaking(field("1.1f"), field("1.1d"))).toHaveLength(1);
    expect(breaking(field("1.5f"), field("1.25f"))).toHaveLength(1);
    expect(breaking(field("1m"), field("1.0m"))).toHaveLength(1);
  });
  it("a signed literal is shown without a space", () => {
    expect(breaking(field("-1"), field("-2"))[0].description).toContain("-1 -> -2");
    expect(breaking(field("-1.5"), field("2.5"))[0].description).toContain("-1.5 -> 2.5");
  });
});
