import { describe, it, expect } from "vitest";
import { ExitCode, CliError, classifyError } from "@/cli/errors";
import { SpiderError, SpiderErrorCode } from "@/analyzer/types";

describe("CliError", () => {
  it("creates error with correct exit code", () => {
    const err = new CliError("test message", ExitCode.GENERAL_ERROR);
    expect(err.message).toBe("test message");
    expect(err.exitCode).toBe(1);
    expect(err.name).toBe("CliError");
    expect(err).toBeInstanceOf(Error);
  });

  it("has correct exit codes", () => {
    expect(ExitCode.SUCCESS).toBe(0);
    expect(ExitCode.GENERAL_ERROR).toBe(1);
    expect(ExitCode.AMBIGUOUS_SYMBOL).toBe(2);
    expect(ExitCode.WORKSPACE_NOT_FOUND).toBe(3);
    expect(ExitCode.UNSUPPORTED_FORMAT).toBe(4);
    expect(ExitCode.SECURITY_VIOLATION).toBe(5);
  });
});

describe("classifyError", () => {
  it("returns CliError fields directly", () => {
    const err = new CliError("cli error", ExitCode.WORKSPACE_NOT_FOUND);
    const result = classifyError(err);
    expect(result.message).toBe("cli error");
    expect(result.exitCode).toBe(ExitCode.WORKSPACE_NOT_FOUND);
  });

  it.each([
    "Path traversal detected",
    "path is outside workspace",
    "The call graph index references a path outside the workspace: run rebuild_index",
    "File path escapes workspace through a symbolic link: linked",
  ])("classifies %s as security violation", (message) => {
    expect(classifyError(new Error(message)).exitCode).toBe(ExitCode.SECURITY_VIOLATION);
  });

  it("classifies not initialized as workspace not found", () => {
    const result = classifyError(new Error("Worker not initialized"));
    expect(result.exitCode).toBe(ExitCode.WORKSPACE_NOT_FOUND);
  });

  it("classifies unknown errors as general error", () => {
    const result = classifyError(new Error("something random"));
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(result.message).toBe("something random");
  });

  it("handles non-Error values", () => {
    const result = classifyError("plain string error");
    expect(result.exitCode).toBe(ExitCode.GENERAL_ERROR);
    expect(result.message).toBe("plain string error");
  });
  it("maps an ambiguous reference to exit 2 before the message sniffing (#868)", () => {
    const error = new SpiderError('Decorator "Auth" is exported by 2 modules in scope: outside workspace/a.ts, src/b.ts. Next: add --requireModule <module>.', SpiderErrorCode.AMBIGUOUS_REFERENCE);

    expect(classifyError(error)).toEqual({ message: error.message, exitCode: ExitCode.AMBIGUOUS_SYMBOL });
    expect(classifyError(new SpiderError("x", SpiderErrorCode.TIMEOUT)).exitCode).toBe(ExitCode.GENERAL_ERROR);
  });
  it("maps a C# limit error to exit 1 whatever its path says (#912)", () => {
    for (const shown of ["outside workspace/A.cs", String.raw`a\u{A}b/Path traversal.cs`, "not initialized/B.cs"]) {
      const error = new SpiderError(`C# analysis limit exceeded: symbols (10001 > 10000) in ${shown}`, SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
      expect(classifyError(error)).toEqual({ message: error.message, exitCode: ExitCode.GENERAL_ERROR });
    }
    expect(classifyError(new Error("C# analysis limit exceeded: x in outside workspace/A.cs")).exitCode).toBe(ExitCode.SECURITY_VIOLATION);
  });
  it("maps a skipped file to exit 1 even when its name reads as a path violation, and only a real skip error (#960 A13)", () => {
    const skip = new SpiderError("Cannot analyse dependencies: outside workspace.cs is too large to analyse.", SpiderErrorCode.FILE_TOO_LARGE);
    expect(classifyError(skip)).toEqual({ message: skip.message, exitCode: ExitCode.GENERAL_ERROR });
    expect(classifyError(new SpiderError("Read of outside workspace.cs timed out", SpiderErrorCode.TIMEOUT)).exitCode).toBe(ExitCode.GENERAL_ERROR);
    // Opposite: a code guessed from a message, or a plain Error naming a timeout folder, is no skip.
    expect(classifyError(new Error("File path is outside workspace: /ws/timeout/a.cs")).exitCode).toBe(ExitCode.SECURITY_VIOLATION);
    expect(classifyError(new SpiderError("File path is outside the workspace: /ws/a.cs", SpiderErrorCode.PERMISSION_DENIED)).exitCode).toBe(ExitCode.SECURITY_VIOLATION);
  });
});
