import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readReviewTrees, readTreeImports, treeAnalyzer } from "@/analyzer/architecture/architectureReview";
import { BranchWatchAnalyzer } from "@/analyzer/BranchWatchAnalyzer";
import { describeSkippedFiles } from "@/analyzer/utils/skippedFiles";
import { fixturePath, removeCopies, repositoryOfTrees } from "./csharpHarness";

/** review-pr on C# (#886 S21): each tree is resolved against its own files, the delta is a set of file pairs. */
const BASE = fixturePath("review-pr-move/base");
const HEAD = fixturePath("review-pr-move/head");
const EXPECTED_BASE = ["Services/Lines.cs -> Models/Stable.cs", "Services/Svc.cs -> Models/User.cs", "Services/UsesGone.cs -> Models/Gone.cs"];
const EXPECTED_HEAD = ["Services/Lines.cs -> Models/Stable.cs", "Services/Svc.cs -> People/User.cs"];

const pairs = (edges: Array<{ source: string; target: string }>) => edges.map((edge) => `${edge.source} -> ${edge.target}`).sort((a, b) => a.localeCompare(b));
const sideOf = async (root: string) => pairs((await readTreeImports(root, "tree", treeAnalyzer(root, process.cwd()), [])).imports);

afterEach(removeCopies);

describe("review-pr C# trees", { timeout: 60_000 }, () => {
  it("names a consumer refused by the C# caps and why, workspace-relative, instead of a bare count", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "graph-it-cs-refused-"));
    try {
      fs.writeFileSync(path.join(root, "App.csproj"), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n');
      fs.writeFileSync(path.join(root, "Thing.cs"), "namespace Lib { public class Thing { public static int Make() => 1; } }\n");
      const usings = Array.from({ length: 300 }, (_, i) => `using N${i};`).join("\n");
      fs.writeFileSync(path.join(root, "Use.cs"), `${usings}\nnamespace App { public class Use { public int Go() => Lib.Thing.Make(); } }\n`);
      const limitations: string[] = [];
      await readTreeImports(root, "HEAD", treeAnalyzer(root, process.cwd()), limitations);
      expect(limitations).toEqual([`Import graph at HEAD: ${describeSkippedFiles([{ file: "Use.cs", reason: "limit exceeded" }])}`]);
      expect(limitations.join("\n")).not.toContain(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("AC21.2 resolves the base tree against the base files and the head tree against the head files", async () => {
    expect(await sideOf(BASE)).toEqual(EXPECTED_BASE);
    expect(await sideOf(HEAD)).toEqual(EXPECTED_HEAD);
  });

  it("AC21.2 gives the same result whichever tree is processed first", async () => {
    const headFirst = [await sideOf(HEAD), await sideOf(BASE)];
    const baseFirst = [await sideOf(BASE), await sideOf(HEAD)];
    expect(headFirst).toEqual([EXPECTED_HEAD, EXPECTED_BASE]);
    expect(baseFirst).toEqual([EXPECTED_BASE, EXPECTED_HEAD]);
  });

  it("AC21.2 shows a moved type and a deleted declaring file in the delta read from Git", async () => {
    const root = repositoryOfTrees(BASE, HEAD);
    const branch = new BranchWatchAnalyzer(root);
    const trees = await readReviewTrees({
      workspaceRoot: root,
      analyzeFile: treeAnalyzer(root, process.cwd()),
      extensionPath: process.cwd(),
      withRefTree: (ref, read) => branch.withRefTree(ref, read),
      mergeBase: (base, head) => branch.mergeBase(base, head),
      renames: (from, to) => branch.renames(from, to),
    }, "main", "HEAD");
    const base = new Set(pairs(trees.base.imports ?? []));
    const head = new Set(pairs(trees.head.imports ?? []));
    const removed = [...base].filter((pair) => !head.has(pair)).sort((a, b) => a.localeCompare(b));
    const added = [...head].filter((pair) => !base.has(pair));
    expect(removed).toEqual(["Services/Svc.cs -> Models/User.cs", "Services/UsesGone.cs -> Models/Gone.cs"]);
    expect(added).toEqual(["Services/Svc.cs -> People/User.cs"]);
  });

  it("AC21.3 does not count a changed first-use line or module as a change: only source and target pairs differ", async () => {
    const dependencyOf = async (root: string) => {
      const file = path.join(root, "Services/Lines.cs");
      return (await treeAnalyzer(root, process.cwd())(file)).map((dep) => ({ module: dep.module, line: dep.line, target: path.relative(root, dep.path).replaceAll("\\", "/") }));
    };
    const [before] = await dependencyOf(BASE);
    const [after] = await dependencyOf(HEAD);
    // The module and the line did change ...
    expect(before).toMatchObject({ module: "App.Models.Stable", line: 3 });
    expect(after).toMatchObject({ module: "App.Core.Stable", line: 6 });
    // ... and the pair did not: Lines.cs -> Models/Stable.cs is on both sides, so it is neither removed nor added.
    expect(EXPECTED_BASE).toContain("Services/Lines.cs -> Models/Stable.cs");
    expect(await sideOf(HEAD)).toContain("Services/Lines.cs -> Models/Stable.cs");
  });
});
