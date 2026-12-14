import { describe, expect, it } from "vitest";
import { OutputBudget } from "@/analyzer/languages/csharpLimits";
import { readCSharpApi } from "@/analyzer/utils/csharpSignatures";
import { compare, useCSharpGrammar } from "./csharpSignatureHarness";

useCSharpGrammar();

const failure = (run: () => unknown): Error => {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure");
};
const ZWJ = String.raw`\u{200D}`;

describe("namespace names are bounded, visible and charged (12.7)", () => {
  it("a zero-width joiner in a block namespace shows as an escape in the key", () => {
    const [type] = readCSharpApi("namespace A\u200DB { public class C {} }", "A.cs").types;
    expect(type.key).toBe(`A${ZWJ}B.C`);
    expect(type.display).toBe(`A${ZWJ}B.C`);
  });

  it("the same in a file-scoped namespace and in a dotted one", () => {
    expect(readCSharpApi("namespace A\u200DB;\npublic class C {}", "A.cs").types[0].key).toBe(`A${ZWJ}B.C`);
    expect(readCSharpApi("namespace X.A\u200DB { public class C {} }", "A.cs").types[0].key).toBe(`X.A${ZWJ}B.C`);
  });

  it("a namespace name over 4096 characters is a limit error, block or file-scoped", () => {
    const name = "n".repeat(4097);
    expect(failure(() => readCSharpApi(`namespace ${name} { public class C {} }`, "A.cs")).message).toContain("name length (4097 > 4096)");
    expect(failure(() => readCSharpApi(`namespace ${name};\npublic class C {}`, "A.cs")).message).toContain("name length (4097 > 4096)");
  });

  it("a namespace name is charged on the output budget", () => {
    const budget = new OutputBudget("A.cs", undefined);
    const charged: string[] = [];
    const charge = budget.charge.bind(budget);
    budget.charge = (text: string) => (charged.push(text), charge(text));
    readCSharpApi("namespace Alpha.Beta { public class C {} }", "A.cs", undefined, "new", budget);
    expect(charged).toContain("Alpha.Beta");
  });
});

describe("control and format characters never reach an output text raw (12.7)", () => {
  it("in a member name", () => {
    const member = readCSharpApi("public class C { public int F\u200DG; }", "A.cs").types[0].members.find((m) => m.kind === "field");
    expect(member?.name).toBe(`F${ZWJ}G`);
  });

  it("in a type text", () => {
    const member = readCSharpApi("public class C { public A\u200DB F; }", "A.cs").types[0].members.find((m) => m.kind === "field");
    expect(member?.returnType).toBe(`A${ZWJ}B`);
  });

  it("in the name of a partial type and in the note that names it", () => {
    const api = readCSharpApi("public partial class P\u200DQ {}", "A.cs");
    expect(api.types[0].key).toBe(`P${ZWJ}Q`);
    expect(compare("public partial class P\u200DQ {}", "public partial class P\u200DQ {}")[0].nonBreakingChanges).toEqual([`Not compared: partial type P${ZWJ}Q may have parts in other files`]);
  });

  it("in an enum initializer", () => {
    const member = readCSharpApi("public enum E { A = \"x\u200Dy\" }", "A.cs").types[0].members[0];
    expect(member.enumValue).toBe(`"x${ZWJ}y"`);
  });

  it("in a const initializer", () => {
    const member = readCSharpApi("public class C { public const string K = \"x\u200Dy\"; }", "A.cs").types[0].members.find((m) => m.kind === "field");
    expect(member?.constValue).toContain(`x${ZWJ}y`);
  });

  it("in a base type, a using alias target and a bidi override", () => {
    expect(readCSharpApi("public class C : A\u200DB {}", "A.cs").types[0].bases).toEqual([`A${ZWJ}B`]);
    const aliased = readCSharpApi("using S = A\u200DB;\npublic class C { public S F; }", "A.cs").types[0].members.find((m) => m.kind === "field");
    expect(aliased?.returnType).toBe(`A${ZWJ}B`);
    const bidi = readCSharpApi("public enum E { A = \"x\u202Ey\" }", "A.cs").types[0].members[0].enumValue;
    expect(bidi).toBe(String.raw`"x\u{202E}y"`);
  });
});

describe("a `#if` condition is bounded in depth", () => {
  const depth = (count: number, open = "(", close = ")") => `${open.repeat(count)}A${close.repeat(count)}`;
  /** A directive that does not split a header: only the tree-based reading of the condition runs. */
  const clean = (condition: string) => `#if ${condition}\npublic class A {}\n#endif\npublic class B {}\n`;
  /** A directive that splits a header: the file is refused first, then the text-based retry reads the condition. */
  const split = (condition: string) => `#if ${condition}\npublic class A\n#else\npublic class D\n#endif\n{ }\n`;

  it.each([["tree", clean], ["retry", split]] as const)("%s path: 128 levels pass, 129 are a limit error naming the file", (_name, source) => {
    expect(() => readCSharpApi(source(depth(128)), "src/A.cs", "/ws")).not.toThrow();
    const error = failure(() => readCSharpApi(source(depth(129)), "/ws/src/A.cs", "/ws"));
    expect(error.message).toBe("C# analysis limit exceeded: directive nesting (129 > 128) in src/A.cs");
  });

  it.each([["tree", clean], ["retry", split]] as const)("%s path: 50_000 parentheses or negations are a limit error, not a RangeError", (_name, source) => {
    for (const condition of [depth(50_000), "!".repeat(50_000) + "A"]) {
      const error = failure(() => compare(source(condition), "public class B {}"));
      expect(error).not.toBeInstanceOf(RangeError);
      expect(error.message).toMatch(/^C# analysis limit exceeded: (directive nesting|parse time)/);
    }
  });

  it("a long chain of `||` is a limit error on the tree path, a plain result on the retry path", () => {
    const chain = Array.from({ length: 300 }, () => "A").join(" || ");
    expect(failure(() => compare(clean(chain), "public class B {}")).message).toContain("directive nesting");
    expect(compare(split(chain), split(chain))).toEqual([expect.objectContaining({ hasBreakingChanges: false })]);
  });
});

describe("notes and the retry of a refused file draw on the output budget", () => {
  function spied(): { budget: OutputBudget; charged: string[] } {
    const budget = new OutputBudget("A.cs", undefined);
    const charged: string[] = [];
    const charge = budget.charge.bind(budget);
    budget.charge = (text: string) => (charged.push(text), charge(text));
    return { budget, charged };
  }

  it("the notes of #if regions and syntax errors are charged", () => {
    const { budget, charged } = spied();
    const source = "namespace N;\n#if A\npublic class X {}\n#endif\npublic partial class P { void M() { int x = ; } }";
    const { notes } = readCSharpApi(source, "A.cs", undefined, "new", budget);
    expect(notes).toHaveLength(2);
    for (const note of notes) expect(charged).toContain(note);
  });

  it("what the second parse of a refused file reads is charged too", () => {
    const { budget, charged } = spied();
    const source = "namespace N;\n#if A\npublic class X\n#else\npublic class Y\n#endif\n{ public int F; }\n";
    const api = readCSharpApi(source, "A.cs", undefined, "new", budget);
    expect(api.types.map((type) => type.key)).toEqual(["N.Y"]);
    expect(charged).toEqual(expect.arrayContaining(["N.Y", api.notes[0]]));
    expect(api.notes[0]).toContain("conditional-compilation (#if) region(s)");
  });
});
