import { describe, expect, it } from "vitest";
import { defuseCommand, markdownLiteral } from "@/shared/markdownText";

describe("markdownLiteral", () => {
  it("shows link, image, mention, HTML and table syntax as typed, on one line", () => {
    const out = markdownLiteral("a|b [x](u) ![i](u) @bob <b>\nline\u001B");
    expect(out).toBe("a\\|b \\[x\\]\\(u\\) \\!\\[i\\]\\(u\\) @\u200Bbob \\<b\\> line ");
    expect(markdownLiteral(String.raw`a\b`)).toBe(String.raw`a\\b`);
    expect(markdownLiteral("`code`")).toBe("`code`");
  });
});

describe("defuseCommand", () => {
  it("breaks a leading :: (also after indentation) and leaves other lines alone", () => {
    expect(defuseCommand("::warning::x")).toBe(": :warning::x");
    expect(defuseCommand("  ::error::x")).toBe("  : :error::x");
    expect(defuseCommand("a ::b")).toBe("a ::b");
  });
});
