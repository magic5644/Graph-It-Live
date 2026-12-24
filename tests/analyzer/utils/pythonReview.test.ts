import { describe, expect, it } from "vitest";
import { readPythonUses } from "@/analyzer/utils/pythonReview";

describe("readPythonUses", () => {
  it.each([
    ["on one line", "from a import f as g; f(1)"],
    ["in parentheses", "from a import (\n  f as g,\n  h,\n)\nf(1)"],
    ["after a line continuation", "from a import h, \\\n  f as g\nf(1)"],
    ["after a Windows line continuation", "from a import h, \\\r\n  f as g\r\nf(1)"],
    ["as the last part of a dotted module", "import pkg.f as g\nf(1)"],
  ])("reads an import alias %s, and the code after the import", (_where, source) => {
    expect(readPythonUses(source).get("f")).toEqual({ args: 1, other: false, renamed: true });
  });

  it("does not take a plain import for a use, and reads an unclosed import as one line", () => {
    expect(readPythonUses("from a import f\n").has("f")).toBe(false);
    expect(readPythonUses("from a import (f\nprint(h").get("h")?.other).toBe(true);
  });

  it.each(['f"{f(1)}"', "f'''{f(1)}'''", 'rf"""\n{f(1)}\n"""'])("reads a call inside the f-string %s", (source) => {
    expect(readPythonUses(source).get("f")?.args).toBe(1);
  });

  // Quadratic patterns took minutes on each of these: the default timeout is the check.
  it.each([
    ["a long name in an import", `import ${"a".repeat(900_000)}`],
    ["a long run of quotes in an f-string", `f"""${"' ".repeat(3)}${"'".repeat(900_000)}x"""`],
    ["many unclosed imports", "import (\n".repeat(100_000)],
  ])("stays linear on %s", (_what, source) => {
    expect(readPythonUses(`${source}\n`)).toBeInstanceOf(Map);
  });
});
