import { describe, expect, it } from "vitest";
import { argumentCounts, callPattern, limitationReason } from "@/analyzer/ReviewGateAnalyzer";
import { closestDecorators } from "@/analyzer/callgraph/decoratorQuery";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";

const countAt = (text: string, needle = "foo(") => argumentCounts(text).get(text.indexOf(needle) + needle.length - 1);
const matches = (symbol: string, text: string) => new RegExp(callPattern(symbol)).test(text);

/** Characters scanned by one argumentCounts pass: it calls `startsWith("...")` once per character inside a call. */
const scannedChars = (text: string): number => {
  const original = String.prototype.startsWith;
  let calls = 0;
  String.prototype.startsWith = function (this: string, ...args: Parameters<string["startsWith"]>) {
    calls++;
    return original.apply(this, args);
  };
  try {
    argumentCounts(text);
  } finally {
    String.prototype.startsWith = original;
  }
  return calls;
};

/** The scan the review ran per call before the single pass: the oracle for the recorded counts. */
function formerCount(text: string, start: number): number {
  const skip = (index: number): number => {
    const quote = text[index];
    if (quote === '"' || quote === "'" || quote === "`") {
      let end = index + 1;
      while (end < text.length && text[end] !== quote) end += text[end] === "\\" ? 2 : 1;
      return end + 1;
    }
    let close: string;
    if (text.startsWith("//", index)) close = "\n";
    else if (text.startsWith("/*", index)) close = "*/";
    else return index;
    const end = text.indexOf(close, index + 2);
    return end === -1 ? text.length : end + close.length;
  };
  let depth = 0;
  let commas = 0;
  let empty = true;
  let index = start;
  while (index < text.length) {
    const skipped = skip(index);
    if (skipped !== index) {
      empty = false;
      index = skipped;
      continue;
    }
    const char = text[index];
    if (depth === 0) {
      if (")]}".includes(char)) return commas + Number(!empty);
      if (text.startsWith("...", index)) return Infinity;
      if (char === ",") commas++;
    }
    depth += Number("([{".includes(char)) - Number(")]}".includes(char));
    empty &&= /\s/.test(char);
    index++;
  }
  return Infinity;
}

describe("callPattern", () => {
  it.each(["foo(", "foo (", "foo <T>(", "foo<T> (", "foo<A<B>>\n(", "foo\n<T>\n("])("accepts %j", (text) => {
    expect(matches("foo", ` ${text}1)`)).toBe(true);
  });

  it.each(["foo", "foo<", "foo<a>", "foo< b", "xfoo(", "$foo("])("rejects %j", (text) => {
    expect(matches("foo", ` ${text}`)).toBe(false);
  });

  it("refuses type arguments over 512 chars", () => {
    expect(matches("foo", `foo<${"a".repeat(512)}>(`)).toBe(true);
    expect(matches("foo", `foo<${"a".repeat(513)}>(`)).toBe(false);
  });

  it("matches a constructor by new and super", () => {
    expect(matches("Service.constructor", "new Service<T>(1)")).toBe(true);
    expect(matches("Service.constructor", "super (1)")).toBe(true);
  });

  it("keeps one unbounded whitespace run before the bounded type arguments, never two adjacent ones", () => {
    // Two `\s*` around an optional group backtrack quadratically on long spaces; regex work cannot be counted from
    // JS, so the shape is pinned here and the time is measured by the rp-spaces and rp-lt complexity probe shapes.
    const tail = String.raw`\s*(?:<[^()]{0,512}>\s*)?\(`;
    expect(callPattern("foo").endsWith(tail)).toBe(true);
    expect(callPattern("Service.constructor").endsWith(tail)).toBe(true);
    expect(matches("foo", ` foo${" ".repeat(10_000)}x`)).toBe(false);
    expect(matches("foo", " foo<".repeat(10_000))).toBe(false);
  });
});

describe("argumentCounts", () => {
  it("counts top-level commas, empty calls and nested brackets", () => {
    expect(countAt("foo()")).toBe(0);
    expect(countAt("foo( )")).toBe(0);
    expect(countAt("foo(1)")).toBe(1);
    expect(countAt("foo(1, [2, 3], {a: bar(4, 5)})")).toBe(3);
    expect(countAt("foo(1,)")).toBe(2); // a trailing comma over-counts: the call is kept
  });

  it("skips commas and brackets inside strings and comments", () => {
    expect(countAt("foo(`(,)` + 'a,)' /* , ) */)")).toBe(1);
    expect(countAt("foo(1, // ,\n 2)")).toBe(2);
  });

  it("counts a spread as Infinity, only at the call's own level", () => {
    expect(countAt("foo(...args)")).toBe(Infinity);
    expect(countAt("foo(1, bar(...args))")).toBe(2);
  });

  it("leaves an unclosed or literal-hidden paren out: the reader reads it as Infinity", () => {
    expect(countAt("foo(1, 2")).toBeUndefined();
    expect(argumentCounts("'foo(1)'").size).toBe(0);
  });

  it("pairs every paren of a nested chain once, in one pass", () => {
    const text = "foo(".repeat(50) + "1" + ")".repeat(50);
    const counts = argumentCounts(text);
    expect(counts.size).toBe(50);
    expect([...counts.values()].every((count) => count === 1)).toBe(true);
  });

  it("closes with any bracket (untyped): a mismatch only changes counts", () => {
    expect(countAt("foo(1, 2]")).toBe(2);
  });

  it("agrees with the former per-call scan on mixed input", () => {
    const pieces = ["foo(", "(", ")", "[", "]", "{", "}", ",", "...", " ", "1", "'a,)'", "/* ) */", "// (\n", "`,`"];
    let seed = 7;
    const pick = () => pieces[(seed = (seed * 1103515245 + 12345) % 2147483648) % pieces.length];
    for (let round = 0; round < 300; round++) {
      const text = Array.from({ length: 30 }, pick).join("");
      for (const [open, count] of argumentCounts(text)) expect(count).toBe(formerCount(text, open + 1));
    }
  });

  it("scans each character once on deeply nested calls (work count, linear in the nesting)", () => {
    const nested = (n: number) => "foo(".repeat(n) + "1" + ")".repeat(n);
    const small = scannedChars(nested(10_000));
    expect(small).toBeGreaterThan(0);
    expect(scannedChars(nested(20_000))).toBeLessThanOrEqual(2 * small + 8);
  });
});

describe("limitationReason", () => {
  it("shows a SpiderError message made visible and capped at 200 chars", () => {
    const error = new SpiderError("bad\u001B[31m" + "x".repeat(300), SpiderErrorCode.PARSE_ERROR);
    const reason = limitationReason(error);
    expect(reason).toContain(String.raw`\u{1B}`);
    expect(reason).not.toContain("\u001B");
    expect(reason.length).toBeLessThanOrEqual(200);
  });

  it("names an errno code, never the message or the path", () => {
    const error = Object.assign(new Error("EACCES: permission denied, open '/secret/file'"), { code: "EACCES" });
    expect(limitationReason(error)).toBe("read failed (EACCES)");
  });

  it("names only the class of an internal error", () => {
    expect(limitationReason(new TypeError("at /home/user/x.ts"))).toBe("internal error (TypeError)");
    expect(limitationReason(Object.assign(new Error("m"), { name: "bad name\n" }))).toBe("internal error (Error)");
    expect(limitationReason("a string")).toBe("internal error (Error)");
    expect(limitationReason(null)).toBe("internal error (Error)");
  });
});

describe("closestDecorators", () => {
  const rows = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `Name${i}`, spelled: `Name${i}` }) as never);

  it("suggests a close name within the candidate cap", () => {
    expect(closestDecorators(rows(5), "Name1x")).toContain("Closest names found");
  });

  it("past 2000 names says so, never that no name is close", () => {
    const hint = closestDecorators(rows(2001), "Name1x");
    expect(hint).toContain("Too many decorator names");
    expect(hint).not.toContain("No close name found");
  });

  it("says no close name for a few names that are far", () => {
    expect(closestDecorators(rows(3), "Unrelated")).toBe(" No close name found.");
  });
});
