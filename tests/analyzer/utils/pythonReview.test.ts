import { beforeAll, describe, expect, it, vi } from "vitest";
import { initPythonSignatures, MAX_PYTHON_SOURCE_CHARS } from "@/analyzer/languages/pythonSignatureParser";
import { functionCalls, mayUseMember, readPythonUses } from "@/analyzer/utils/pythonReview";

beforeAll(() => initPythonSignatures(process.cwd()), 60_000);

const uses = (source: string) => readPythonUses(source);
const names = (source: string) => uses(source).names;
const init = (minArgs: number) => ({ name: "__init__", constructs: "S", minArgs });

describe("readPythonUses (#984)", () => {
  it.each([
    ["from a import f as g", { renamed: true, other: false, args: -1 }],
    ["from a import (\n  f,\n)", undefined],
    ["f(1, (2, 3), x[0, 1])", { renamed: false, other: false, args: 3 }],
    ["f(x for x in y)", { renamed: false, other: false, args: 1 }],
    ["f(a=1)", { renamed: false, other: false, args: Infinity }],
    ["def f(): pass", { renamed: false, other: false, args: -1 }],
    ["def g(x: f): pass", { renamed: false, other: false, args: -1 }],
    ["map(f, xs)", { renamed: false, other: true, args: -1 }],
  ])("reads `%s`", (source, expected) => {
    const use = names(source).get("f");
    expect(use && { renamed: use.renamed, other: use.other, args: use.args }).toEqual(expected);
  });

  // Rows 52 and 53: the call that breaks sits after text a hand-written scanner misread.
  const BROKEN = "f(1, 2)";
  it.each([
    ["an apostrophe in an f-string", `x = f"it's {${BROKEN}}"`],
    ["a quote in an f-string", `x = f'say "{${BROKEN}}"'`],
    ["a triple f-string", `x = f"""Don't: {${BROKEN}}"""`],
    ["a nested same quote", `x = f"{d["#"]}"; ${BROKEN}`],
    ["a nested triple quote", `x = f"{d["""k"""]}"\n${BROKEN}`],
    ["a template string", `x = t"{${BROKEN}}"`],
    ["a raw template string", `x = rt"{${BROKEN}}"`],
    ["a lone CR after a comment", `# c\r${BROKEN}`],
    ["a backslash in an import comment", `import os  # C:\\dir\\\n${BROKEN}`],
    ["a CRLF continuation", `x = "a\\\r\nb"; ${BROKEN}`],
    ["a full-width quote", `x = "\uFF02"\n${BROKEN}`],
    ["a full-width name", `\uFF46(1, 2)`],
  ])("never calls a consumer safe past %s", (_case, later) => {
    expect(functionCalls(uses(`f(1)\n${later}\n`), "f", 2)).not.toBe("safe");
    const built = later.replace("f(1, 2)", "S(1, 2)").replace("\uFF46(1, 2)", "S(1, 2)");
    expect(mayUseMember(uses(`S(1)\n${built}\n`), init(2))).toBe(true);
  });

  it.each([
    ["a syntax error", "f(\"{f(1, 2)\"\ndef (:\n", "it has a syntax error"],
    ["an unclosed import", "from a import (f\nprint(h\n", "it has a syntax error"],
    ["a source over the size cap", `f(1)\n${"#".repeat(MAX_PYTHON_SOURCE_CHARS)}`, "longer than"],
  ])("lists a consumer with %s", (_case, source, why) => {
    const read = uses(source);
    expect(read.unread).toContain(why);
    expect(functionCalls(read, "f", 2)).not.toBe("safe");
    expect(mayUseMember(read, { name: "m" })).toBe(true);
  });

  it("lists a consumer cut by the time limit", () => {
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => (now += 10_000));
    const read = uses("f(1)\n".repeat(20_000));
    clock.mockRestore();
    expect(read.unread).toContain("took more than");
    expect(functionCalls(read, "f", 2)).toBe("unclear");
  });

  it.each(["map(S, xs)", "cls = S\ncls(1)"])("lists a class passed as a value for __init__: `%s`", (source) => {
    expect(mayUseMember(uses(source), init(1))).toBe(true);
  });

  // Row 55: NFKC sorts combining marks in quadratic time.
  const MARKS = "a" + "\u0301".repeat(250_000) + "\u0316".repeat(250_000);
  it.each([
    ["a call", `${MARKS}(1)`],
    ["a superclass list", `class C(${MARKS}): pass`],
    ["a parameter name", `def g(${MARKS}): pass`],
  ])("refuses 500,000 combining marks in %s without normalizing them", (_case, source) => {
    const normalize = vi.spyOn(String.prototype, "normalize");
    const read = uses(source);
    const long = normalize.mock.contexts.filter((value) => String(value).length > 1000);
    normalize.mockRestore();
    expect(read.unread).toContain("combining marks");
    expect(long).toEqual([]);
  });

  it.each([
    ["unclosed imports", "from a (".repeat(100_000)],
    ["quotes", '"'.repeat(900_000)],
    ["brackets", "f(".repeat(400_000)],
  ])("ends on a large file of %s", (_case, source) => {
    expect(uses(source).names).toBeInstanceOf(Map);
  }, 120_000);
});
