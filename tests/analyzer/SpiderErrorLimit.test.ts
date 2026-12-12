import { describe, expect, it } from "vitest";
import { limitError } from "@/analyzer/languages/csharpLimits";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";

describe("ANALYSIS_LIMIT_EXCEEDED (#912)", () => {
  const error = new SpiderError("C# analysis limit exceeded: parse timeout syntax (3 > 2) in a.cs", SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);

  it("is never recoverable and shows its own message", () => {
    expect(error.isRecoverable()).toBe(false);
    expect(error.toUserMessage()).toBe(error.message);
  });

  it("keeps its code when classified again, whatever the message says (parse, syntax, timeout, too large)", () => {
    expect(SpiderError.fromError(error, "/ws/a.cs")).toBe(error);
    expect(SpiderError.fromError(error).code).toBe(SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
  });

  it("names the file relative to the root, or by its base name without one, never absolute", () => {
    expect(limitError("edges", 3, 2, "/ws/src/a.cs", "/ws").message).toBe("C# analysis limit exceeded: edges (3 > 2) in src/a.cs");
    expect(limitError("edges", 3, 2, "/ws/src/a.cs", undefined).message).toBe("C# analysis limit exceeded: edges (3 > 2) in a.cs");
    expect(limitError("edges", 3, 2, "/elsewhere/a.cs", "/ws").message).toBe("C# analysis limit exceeded: edges (3 > 2) in [external:a.cs]");
  });

  it("writes control and bidirectional characters of the path visibly", () => {
    expect(limitError("edges", 3, 2, "/ws/\u202Ea\nb.cs", "/ws").message).toBe(String.raw`C# analysis limit exceeded: edges (3 > 2) in \u{202E}a\u{A}b.cs`);
  });
});
