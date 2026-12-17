import { describe, expect, it } from "vitest";
import { bracketDepth } from "@/analyzer/utils/bracketDepth";

describe("bracketDepth", () => {
  it("counts the deepest nesting of ( [ {", () => {
    expect(bracketDepth("f(a[0], { b: (1) })", 256)).toBe(3);
    expect(bracketDepth("", 256)).toBe(0);
  });

  it("stops at cap + 1", () => {
    expect(bracketDepth("(".repeat(300), 256)).toBe(257);
    expect(bracketDepth("(".repeat(256), 256)).toBe(256);
    expect(bracketDepth("(".repeat(257), 256)).toBe(257);
  });

  it("ignores brackets in strings and comments, and unmatched closers", () => {
    expect(bracketDepth(`"((((" + '[[[[' + \`{{{{\` // ((((\n/* ((( */ )))) f(1)`, 256)).toBe(1);
    expect(bracketDepth(`"a\\"(((" f(1)`, 256)).toBe(1);
    expect(bracketDepth("'open ((((\nf(1)", 256)).toBe(1);
    expect(bracketDepth("a / b /* never closed ((((", 256)).toBe(0);
    expect(bracketDepth("// no newline ((((", 256)).toBe(0);
    expect(bracketDepth("`never closed (((", 256)).toBe(0);
  });
});
