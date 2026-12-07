import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/shared/pathSecurity", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/shared/pathSecurity")>();
  return {
    ...original,
    isPathWithinRootCanonical: (file: string, root: string) => {
      if (file.endsWith("A.csproj")) throw new Error(`boom ${file}`);
      return original.isPathWithinRootCanonical(file, root);
    },
  };
});

import { readDotnetGraph } from "@/analyzer/architecture/dotnetProjects";

let root: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-dotnet-canon-")));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("readDotnetGraph: a failing canonical check", () => {
  it("warns for that file only, with a fixed text, and keeps the other projects", () => {
    fs.mkdirSync(path.join(root, "A"));
    fs.mkdirSync(path.join(root, "B"));
    fs.writeFileSync(path.join(root, "A/A.csproj"), "<Project/>");
    fs.writeFileSync(path.join(root, "B/B.csproj"), '<Project><ProjectReference Include="../A/A.csproj" /></Project>');
    const graph = readDotnetGraph(root);
    expect(graph.projects.map((project) => project.name)).toEqual(["B"]);
    expect(graph.warnings[0]).toEqual({ file: "A/A.csproj", reason: "cannot read file; the project is skipped. Check the file exists and is readable." });
    expect(JSON.stringify(graph)).not.toContain("boom");
  });

  it("warns with a fixed text when the check of a missing reference target throws", () => {
    fs.mkdirSync(path.join(root, "B"));
    fs.writeFileSync(path.join(root, "B/B.csproj"), '<Project><ProjectReference Include="../Z/A.csproj" /></Project>');
    const graph = readDotnetGraph(root);
    expect(graph.projects).toHaveLength(1);
    expect(graph.warnings).toEqual([{ file: "B/B.csproj", reason: "referenced project ../Z/A.csproj cannot be checked; no edge drawn. Check the path is readable." }]);
    expect(JSON.stringify(graph)).not.toContain("boom");
  });
});
