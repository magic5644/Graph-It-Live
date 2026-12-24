import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isPathWithinRoot,
  isPathWithinRootCanonical,
  toWorkspaceRelativePath,
  validateFileExists,
  validateWorkspacePath,
} from "../../src/shared/pathSecurity";

const temporaryPaths: string[] = [];

afterEach(() => {
  for (const temporaryPath of temporaryPaths.splice(0)) {
    fs.rmSync(temporaryPath, { recursive: true, force: true });
  }
});

describe("pathSecurity", () => {
  it("accepts root descendants and rejects sibling prefixes", () => {
    expect(isPathWithinRoot("/project/src/file.ts", "/project")).toBe(true);
    expect(isPathWithinRoot("/project-other/file.ts", "/project")).toBe(false);
  });

  it("contains every path of a filesystem or drive root, and takes a root with a trailing slash", () => {
    const root = path.parse(process.cwd()).root;
    for (const contains of [isPathWithinRoot, isPathWithinRootCanonical]) {
      expect(contains(process.cwd(), root)).toBe(true);
      expect(contains(root, root)).toBe(true);
      expect(contains(path.join(process.cwd(), "src"), `${process.cwd()}/`)).toBe(true);
      expect(contains(`${process.cwd()}-other/x.ts`, `${process.cwd()}/`)).toBe(false);
    }
  });

  it("rejects an existing symbolic link that escapes the workspace", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-root-"));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-outside-"));
    temporaryPaths.push(root, outside);
    const outsideFile = path.join(outside, "secret.ts");
    const linkedFile = path.join(root, "linked.ts");
    fs.writeFileSync(outsideFile, "secret");
    fs.symlinkSync(outsideFile, linkedFile);

    expect(isPathWithinRootCanonical(linkedFile, root)).toBe(false);
    expect(() => validateWorkspacePath(linkedFile, root)).toThrow("symbolic link");
  });

  it("validates a future path through its nearest existing parent", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-root-"));
    temporaryPaths.push(root);

    expect(() =>
      validateWorkspacePath(path.join(root, "future", "file.ts"), root),
    ).not.toThrow();
  });

  it("returns relative paths internally and redacts external paths", () => {
    expect(toWorkspaceRelativePath("/project/src/file.ts", "/project")).toBe(
      "src/file.ts",
    );
    expect(toWorkspaceRelativePath("/private/secret.ts", "/project")).toBe(
      "[external:secret.ts]",
    );
  });

  it("reads the first segment: a name starting with two dots stays inside", () => {
    const root = path.resolve("/project");
    expect(toWorkspaceRelativePath(path.join(root, "..a.ts"), root)).toBe("..a.ts");
    expect(toWorkspaceRelativePath(path.join(root, "src", "..b", "c.ts"), root)).toBe("src/..b/c.ts");
    expect(toWorkspaceRelativePath(path.resolve(root, "..", "x.ts"), root)).toBe("[external:x.ts]");
    expect(toWorkspaceRelativePath(path.dirname(root), root)).toMatch(/^\[external:/);
  });

  it("keeps paths relative under a filesystem root (C:\\ on Windows)", () => {
    const root = path.parse(process.cwd()).root;
    expect(toWorkspaceRelativePath(path.join(root, "src", "a.ts"), root)).toBe("src/a.ts");
    expect(toWorkspaceRelativePath(path.join(root, "..a.ts"), root)).toBe("..a.ts");
  });

  it("accepts an existing file and rejects a missing path or a directory", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-root-"));
    temporaryPaths.push(root);
    const file = path.join(root, "file.ts");
    const missing = path.join(root, "missing.ts");
    fs.writeFileSync(file, "");

    await expect(validateFileExists(file)).resolves.toBeUndefined();
    await expect(validateFileExists(missing)).rejects.toThrow(`File not found: ${missing}`);
    await expect(validateFileExists(root)).rejects.toThrow(`Path is not a file: ${root}`);
  });
});
