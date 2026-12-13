import { describe, expect, it } from "vitest";
import { blankConditionals } from "@/analyzer/languages/csharpConditional";

/** Which of the lines `a`, `b` stay after blanking `#if <condition> / a / #else / b / #endif`. */
const kept = (condition: string): string => {
  const out = blankConditionals(`#if ${condition}\na\n#else\nb\n#endif\n`);
  return (out?.text ?? "").split("\n").filter((line) => line.trim() !== "").join("");
};

describe("blankConditionals", () => {
  it("returns null for a text without a conditional directive", () => {
    expect(blankConditionals("#region R\nclass A {}\n#endregion\n")).toBeNull();
  });

  it.each([
    ["true", "a"], ["false", "b"], ["DEBUG", "b"], ["!DEBUG", "a"], ["!!DEBUG", "b"], ["(true)", "a"],
    ["true && DEBUG", "b"], ["true || DEBUG", "a"], ["DEBUG || (true && !X)", "a"],
    ["true == true", "a"], ["DEBUG == false", "a"], ["true != false", "a"], ["true != true", "b"],
    ["true // comment", "a"], ["NET6_0_OR_GREATER && !NETSTANDARD", "b"],
  ])("#if %s keeps %s", (condition, branch) => {
    expect(kept(condition)).toBe(branch);
  });

  it("keeps offsets and line numbers: only non-newline characters become spaces, CRLF included", () => {
    const text = "class A\r\n#if X\r\n  : IFoo\r\n#endif\r\n{ }\r\n";
    const out = blankConditionals(text);
    expect(out?.text).toHaveLength(text.length);
    expect(out?.text.split("\r\n")).toEqual(["class A", "     ", "        ", "      ", "{ }", ""]);
    expect(out?.inactive).toBe(1);
  });

  it("counts inactive branches, takes the first true elif and never two branches", () => {
    const out = blankConditionals("#if A\n1\n#elif true\n2\n#elif true\n3\n#else\n4\n#endif\n");
    expect(out?.text.split("\n").map((line) => line.trim()).filter(Boolean)).toEqual(["2"]);
    expect(out?.inactive).toBe(3);
  });

  it("a branch nested in an inactive one stays inactive even if its own condition is true", () => {
    const out = blankConditionals("#if A\n#if true\nx\n#endif\n#else\ny\n#endif\n");
    expect(out?.text.split("\n").map((line) => line.trim()).filter(Boolean)).toEqual(["y"]);
  });

  it("an unbalanced #else or #endif does not throw and changes nothing", () => {
    expect(blankConditionals("#else\nx\n#endif\n#endif\ny\n")?.text.split("\n").map((line) => line.trim()).filter(Boolean)).toEqual(["x", "y"]);
  });

  it("indented and spaced directives are read, a `#if` inside a word is not", () => {
    expect(blankConditionals("  #  if A\nx\n  # endif\n")?.inactive).toBe(1);
    expect(blankConditionals("var s = \"#if A\";\n")).toBeNull();
  });
});
