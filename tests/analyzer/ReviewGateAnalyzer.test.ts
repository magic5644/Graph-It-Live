import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import { SpiderError, SpiderErrorCode } from "../../src/analyzer/types";
import { ArchitectureReviewError, treeAnalyzer } from "../../src/analyzer/architecture/architectureReview";
import type { ArchitectureStructureDiff } from "../../src/shared/architecture-model";
import { addedFileCycles } from "../../src/analyzer/BranchWatchAnalyzer";
import { createSpiderDependentsProvider } from "../../src/mcp/tools/impact";
import { mapWithConcurrency } from "../../src/shared/concurrency";
import { mayBuildType, ReviewGateAnalyzer, renderReviewMarkdown, riskForScore, type SymbolDependentsProvider } from "../../src/analyzer/ReviewGateAnalyzer";
import { initPythonSignatures } from "@/analyzer/languages/pythonSignatureParser";

beforeAll(() => initPythonSignatures(process.cwd()), 60_000);

const temporaryDirectories: string[] = [];

async function createGitWorkspace(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "review-gate-"));
  temporaryDirectories.push(directory);
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: directory });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: directory });
  await fs.mkdir(path.join(directory, "src"));
  await fs.writeFile(path.join(directory, "src", "api.ts"), "export function greet(name: string): string { return name; }\n");
  execFileSync("git", ["add", "."], { cwd: directory });
  execFileSync("git", ["commit", "-m", "base"], { cwd: directory });
  await fs.writeFile(path.join(directory, "src", "api.ts"), "export function greet(name: string, formal: boolean): string { return name; }\n");
  return directory;
}

async function createGitWorkspaceWithDiff(oldContent: string, newContent: string, filename = "src/api.ts"): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "review-gate-"));
  temporaryDirectories.push(directory);
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: directory });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: directory });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: directory });
  await fs.mkdir(path.dirname(path.join(directory, filename)), { recursive: true });
  await fs.writeFile(path.join(directory, filename), oldContent);
  execFileSync("git", ["add", "."], { cwd: directory });
  execFileSync("git", ["commit", "-m", "base"], { cwd: directory });
  await fs.writeFile(path.join(directory, filename), newContent);
  return directory;
}

afterEach(async () => {
  // Retries: on Windows, removing a folder holding a symbolic link can briefly fail with EBUSY.
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
});

// Each test spawns several git processes; slow on Windows runners.
const GIT_TEST_TIMEOUT = 20_000;

describe("ReviewGateAnalyzer", { timeout: GIT_TEST_TIMEOUT }, () => {
  it("compares Git filenames containing spaces without quoting or splitting them", async () => {
    const workspace = await createGitWorkspace();
    const filename = "src/quoted space file.ts";
    await fs.writeFile(path.join(workspace, filename), "export function value(n: number) { return n; }\n");
    execFileSync("git", ["add", filename], { cwd: workspace });
    execFileSync("git", ["commit", "-m", "special path"], { cwd: workspace });
    await fs.writeFile(path.join(workspace, filename), "export function value(n: number, required: boolean) { return n; }\n");
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });
    expect(result.changedFiles).toContain(filename);
    expect(result.symbols.find(s => s.filePath === filename)?.name).toBe("value");
  });

  it("analyzeArchitecture returns the review and the structure, reading the rules files whatever the file count", async () => {
    const workspace = await createGitWorkspace();
    const reviewArchitecture = vi.fn().mockResolvedValue({ review: { verdict: "unchanged" }, structure: { verdict: "unchanged" }, limitations: ["l"] });
    const result = await new ReviewGateAnalyzer(workspace, { reviewArchitecture } as unknown as SymbolDependentsProvider).analyzeArchitecture({ baseRef: "main" });
    expect(result).toEqual({ baseRef: "main", headRef: "HEAD", architecture: { verdict: "unchanged" }, structure: { verdict: "unchanged" }, limitations: ["l"] });
    expect(reviewArchitecture).toHaveBeenCalledWith(["src/api.ts"], "main", "HEAD");
  });

  it("analyzeWithDelta returns the head unit edges beside the result; analyze() and analyzeArchitecture keep their keys (#843)", async () => {
    const workspace = await createGitWorkspace();
    const headUnitEdges = new Map([["a\0b", 2]]);
    const reviewArchitecture = vi.fn().mockResolvedValue({ review: { verdict: "unchanged", newErrors: 0 }, structure: { verdict: "unchanged" }, headUnitEdges, limitations: [] });
    const analyzer = new ReviewGateAnalyzer(workspace, { reviewArchitecture, getSymbolDependents: async () => [] } as unknown as SymbolDependentsProvider);
    const withDelta = await analyzer.analyzeWithDelta({ baseRef: "main" });
    expect(withDelta.headUnitEdges).toBe(headUnitEdges);
    const plain = await analyzer.analyze({ baseRef: "main" });
    expect(Object.keys(withDelta.result).sort((a, b) => a.localeCompare(b))).toEqual(Object.keys(plain).sort((a, b) => a.localeCompare(b)));
    expect(plain).not.toHaveProperty("headUnitEdges");
    expect(await analyzer.analyzeArchitecture({ baseRef: "main" })).toMatchObject({ headUnitEdges });
    expect((await new ReviewGateAnalyzer(workspace).analyzeWithDelta({ baseRef: "main" })).headUnitEdges).toBeUndefined();
  });

  it("analyzeArchitecture throws an invalid head rules file and validates both refs first", async () => {
    const workspace = await createGitWorkspace();
    const fatal = new ArchitectureReviewError("HEAD: invalid");
    const provider = { reviewArchitecture: vi.fn().mockResolvedValue({ limitations: [], fatal }) } as unknown as SymbolDependentsProvider;
    await expect(new ReviewGateAnalyzer(workspace, provider).analyzeArchitecture({ baseRef: "main" })).rejects.toBe(fatal);
    await expect(new ReviewGateAnalyzer(workspace, provider).analyzeArchitecture({ baseRef: "--output=x" })).rejects.toThrow();
    await expect(new ReviewGateAnalyzer(workspace, provider).analyzeArchitecture({ baseRef: "main", headRef: "missing" })).rejects.toThrow();
  });

  it("reports deterministic breaking-change risk for a Git diff", async () => {
    const workspace = await createGitWorkspace();
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.changedFiles).toEqual(["src/api.ts"]);
    expect(result.risk).toBe("high");
    expect(result.symbols[0]).toMatchObject({ name: "greet", risk: "high" });
    expect(result.symbols[0].evidence[0].kind).toBe("breaking-change");
  });

  it("reports Vue component files that may still pass a renamed prop", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      '<script setup lang="ts">defineProps<{ oldName: string }>();</script><template />\n',
      '<script setup lang="ts">defineProps<{ newName: string }>();</script><template />\n',
      "src/Child.vue",
    );
    const parent = path.join(workspace, "src", "Parent.vue");
    const provider = {
      parent,
      getSymbolDependents: async () => [],
      findReferencingFilesWithFallback() { return Promise.resolve([{ path: this.parent }]); },
    };
    const analyzer = new ReviewGateAnalyzer(workspace, provider);

    const result = await analyzer.analyze({ baseRef: "main" });
    const symbol = result.symbols.find(item => item.name === "Child.props");

    expect(symbol?.breakingChanges).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "member-renamed", symbolName: "Child.props.newName" }),
    ]));
    expect(symbol?.consumers.unverified).toEqual(["src/Parent.vue"]);
  });

  it("keeps a partial review with a limitation when a consumer is refused as nested too deep", async () => {
    const workspace = await createGitWorkspace();
    const refused = new SpiderError("TypeScript source nested too deep (more than 256 levels of brackets)", SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED);
    const provider = { getSymbolDependents: async () => { throw refused; } };

    const result = await new ReviewGateAnalyzer(workspace, provider).analyze({ baseRef: "main" });

    expect(result.symbols[0]).toMatchObject({ name: "greet", risk: "high" });
    expect(result.limitations.join("\n")).toMatch(/src\/api\.ts: consumers of 'greet' not listed \(TypeScript source nested too deep/);
  });

  it("names the refused consumer, workspace-relative and visible, in the limitation (sec127)", async () => {
    const workspace = await createGitWorkspace();
    const consumer = path.join(workspace, "src", "deep\u202E.ts");
    const refused = new SpiderError("TypeScript source nested too deep (more than 256 levels of brackets)", SpiderErrorCode.ANALYSIS_LIMIT_EXCEEDED, { filePath: consumer });
    const provider = { getSymbolDependents: async () => { throw refused; } };

    const result = await new ReviewGateAnalyzer(workspace, provider).analyze({ baseRef: "main" });

    const line = result.limitations.find((item) => item.includes("consumers of 'greet'"));
    expect(line).toContain(String.raw`(TypeScript source nested too deep (more than 256 levels of brackets), refused file src/deep\u{202E}.ts)`);
    expect(line).not.toContain(workspace);
  });

  it("rejects invalid limits and renders hostile values as safe Markdown", async () => {
    const workspace = await createGitWorkspace();
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main", maxFiles: 0 })).rejects.toThrow("maxFiles must be an integer of at least 1");
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main", maxFiles: 1.5 })).rejects.toThrow("maxFiles");
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main", maxDepth: 11 })).rejects.toThrow("maxDepth must be an integer between 1 and 10");
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "--output=pwned.txt" })).rejects.toThrow("baseRef");
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main", headRef: "-p" })).rejects.toThrow("headRef");
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "" })).rejects.toThrow("baseRef");
    const markdown = renderReviewMarkdown({
      cycles: [],
      baseRef: "main",
      headRef: "HEAD",
      changedFiles: ["src/<bad>|.ts"],
      // A PR author names folders: no link, image or @mention may come out of them.
      structure: {
        verdict: "changed", files: { before: 1, after: 1 }, renames: { mapped: 0, complete: true }, warnings: [],
        units: { items: [{ status: "ADDED", key: "[click](https://evil.example)", name: "x", fileCount: { after: 1 } }], edges: [], cycles: [], movedFiles: [], compared: { items: { before: 0, after: 1 }, edges: { before: 0, after: 0 }, unchangedItems: 0, unchangedEdges: 0 } },
        groups: { items: [{ status: "ADDED", key: "@victim/![img](x)", name: "x", fileCount: { after: 1 } }], edges: [], cycles: [], movedFiles: [], compared: { items: { before: 0, after: 1 }, edges: { before: 0, after: 0 }, unchangedItems: 0, unchangedEdges: 0 } },
      },
      symbols: [{
        name: "bad|<script>", filePath: "src/<bad>|.ts", score: 80, risk: "critical", breakingChanges: [], impactedSymbolCount: 0,
        // Consumer paths reach the Markdown too, so they must be escaped as well.
        consumers: { updated: [], covered: [], unverified: ["src/<evil>|.ts"] },
        cycleEvidence: [], unusedExportEvidence: false, testCandidates: [],
        scoreFactors: { breakingChanges: 0, unverifiedConsumers: 5, cycles: 0, unusedExport: 0, missingTestCandidate: 0, partialImpact: 0 }, evidence: [],
      }],
      score: 80,
      risk: "critical",
      isPartial: false,
      limitations: [],
    });
    expect(markdown).toContain("## Graph-It Review Gate: CRITICAL (80/100)");
    expect(markdown).not.toContain("<script>");
    expect(markdown).not.toContain("bad|<");
    expect(markdown).not.toContain("<evil>");
    expect(markdown).toContain(String.raw`\[click\]\(https://evil.example\)`);
    expect(markdown).toContain(String.raw`@​victim/\!\[img\]\(x\)`);
    expect(markdown).not.toMatch(/(?<!\\)\[click\]|@victim/);
  });

  it("renders the consumer buckets, not a raw dependent count", () => {
    const markdown = renderReviewMarkdown({
      cycles: [],
      baseRef: "main",
      headRef: "HEAD",
      changedFiles: ["src/api.ts"],
      symbols: [{
        name: "greet", filePath: "src/api.ts", score: 25, risk: "medium", breakingChanges: [], impactedSymbolCount: 42,
        consumers: { updated: ["src/a.ts"], covered: ["src/b.ts", "src/c.ts"], unverified: ["src/d.ts"] },
        cycleEvidence: [], unusedExportEvidence: false, testCandidates: [],
        scoreFactors: { breakingChanges: 25, unverifiedConsumers: 5, cycles: 0, unusedExport: 0, missingTestCandidate: 0, partialImpact: 0 }, evidence: [],
      }],
      score: 25,
      risk: "medium",
      isPartial: false,
      limitations: [],
    });

    expect(markdown).toContain("| Risk | Score | File | Symbol | Updated | Covered | Unverified |");
    expect(markdown).toContain("| medium | 25 | src/api.ts | greet | 1 | 2 | 1 |");
    expect(markdown).toContain("### Consumers to check");
    // A must-act change leaves every untouched consumer to check, the tested ones included.
    expect(markdown).toContain("- greet: src/b.ts, src/c.ts, src/d.ts");
    // The raw dependent count is context, not the headline the old table led with.
    expect(markdown).not.toContain("42");
  });

  it("omits the consumer section when no consumer is charged to the change", () => {
    const markdown = renderReviewMarkdown({
      cycles: [],
      baseRef: "main",
      headRef: "HEAD",
      changedFiles: ["src/api.ts"],
      symbols: [{
        name: "greet", filePath: "src/api.ts", score: 25, risk: "medium", breakingChanges: [], impactedSymbolCount: 3,
        consumers: { updated: [], covered: [], unverified: ["src/d.ts"] },
        cycleEvidence: [], unusedExportEvidence: false, testCandidates: [],
        scoreFactors: { breakingChanges: 25, unverifiedConsumers: 0, cycles: 0, unusedExport: 0, missingTestCandidate: 0, partialImpact: 0 }, evidence: [],
      }],
      score: 25,
      risk: "medium",
      isPartial: false,
      limitations: [],
    });

    expect(markdown).not.toContain("### Consumers to check");
    expect(markdown).not.toContain("### Return type changed");
  });

  // #530: a return-type-only change charges no consumer, but its untouched ones stay listed as potentially broken.
  const RETURN_TYPE_CHANGE = { type: "return-type-changed", symbolName: "f", description: "Return type changed", severity: "error" } as const;
  const PARAMETER_CHANGE = { type: "parameter-added-required", symbolName: "f", description: "Parameter added", severity: "error" } as const;
  it.each([
    ["lists covered and unverified consumers of a return-type-only change", [RETURN_TYPE_CHANGE], { updated: ["src/a.ts"], covered: ["src/b.ts"], unverified: ["src/c|d.ts"] }, 0, "- f: src/b.ts, src/c d.ts"],
    ["omits it when the diff updated every consumer", [RETURN_TYPE_CHANGE], { updated: ["src/a.ts"], covered: [], unverified: [] }, 0, undefined],
    ["leaves a mixed change to the charged section", [RETURN_TYPE_CHANGE, PARAMETER_CHANGE], { updated: [], covered: [], unverified: ["src/c.ts"] }, 5, undefined],
  ])("return-type consumer section: %s", (_label, breakingChanges, consumers, unverifiedConsumers, expectedLine) => {
    const markdown = renderReviewMarkdown({
      cycles: [], baseRef: "main", headRef: "HEAD", changedFiles: ["src/lib.ts"],
      symbols: [{
        name: "f", filePath: "src/lib.ts", score: 15, risk: "low", breakingChanges: [...breakingChanges], impactedSymbolCount: 2, consumers,
        cycleEvidence: [], unusedExportEvidence: false, testCandidates: [],
        scoreFactors: { breakingChanges: 5, unverifiedConsumers, cycles: 0, unusedExport: 0, missingTestCandidate: 10, partialImpact: 0 }, evidence: [],
      }],
      score: 15, risk: "low", isPartial: false, limitations: [],
    });

    if (expectedLine === undefined) {
      expect(markdown).not.toContain("### Return type changed: consumers to re-check");
      return;
    }
    expect(markdown).toContain("### Return type changed: consumers to re-check");
    expect(markdown).toContain("potentially, not provably, broken");
    expect(markdown).toContain(expectedLine);
    expect(markdown).not.toContain("### Consumers to check");
  });

  it("maps score thresholds predictably", () => {
    expect([riskForScore(0), riskForScore(20), riskForScore(50), riskForScore(80)]).toEqual(["low", "medium", "high", "critical"]);
  });

  it("supports explicit refs and marks bounded impact analysis as partial", async () => {
    const workspace = await createGitWorkspace();
    execFileSync("git", ["add", "."], { cwd: workspace });
    execFileSync("git", ["commit", "-m", "breaking"], { cwd: workspace });
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async () => [{ sourceSymbolId: `${path.join(workspace, "src", "consumer.ts")}:useGreeting` }],
    });
    const result = await analyzer.analyze({ baseRef: "HEAD~1", headRef: "HEAD", maxDepth: 1, maxFiles: 1 });

    expect(result.changedFiles).toEqual(["src/api.ts"]);
    expect(result.isPartial).toBe(true);
    expect(result.symbols[0].impactedSymbolCount).toBe(1);
    expect(result.symbols[0].evidence.some((e) => e.kind === "impact")).toBe(true);
  });

  it("lists more than 1 MiB of changed paths and analyses above the former 1,000-file cap (#670)", async () => {
    const workspace = await createGitWorkspace();
    // 12,000 paths of about 95 bytes: over the former 1 MiB git output buffer. Plain text keeps the review cheap.
    const directory = path.join(workspace, "notes", "a".repeat(60));
    await fs.mkdir(directory, { recursive: true });
    // Bounded writes: 12,000 opens at once hit EMFILE on macOS and Windows runners.
    await mapWithConcurrency(Array.from({ length: 12_000 }, (_unused, index) => index), 16, (index) => fs.writeFile(path.join(directory, `note-${String(index).padStart(6, "0")}.txt`), "x\n"));
    execFileSync("git", ["add", "."], { cwd: workspace, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "many files"], { cwd: workspace, stdio: "ignore" });

    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "HEAD~1", headRef: "HEAD", maxFiles: 1_500 });

    expect(result.changedFiles).toHaveLength(1_500);
    expect(result.limitations).toContain("Analysis limited to 1500 changed files.");
  }, 180_000);

  it("lists consumers of a non-breaking optional interface member to re-check, without charging them (#546)", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export interface Api { name: string; }\n",
      "export interface Api { name: string; label?: string; }\n",
    );
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async () => Array.from({ length: 107 }, (_, index) => ({
        sourceSymbolId: `${path.join(workspace, "src", `consumer${index}.ts`)}:useApi`,
      })),
    });

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.symbols[0]).toMatchObject({
      name: "Api",
      score: 5,
      risk: "low",
      impactedSymbolCount: 107,
      // No contract broken: consumers are to re-check, and a missing test is not a risk this diff creates.
      scoreFactors: { breakingChanges: 5, unverifiedConsumers: 0, cycles: 0, missingTestCandidate: 0 },
    });
    expect(result.symbols[0].consumers.unverified).toHaveLength(107);
    expect(result.symbols[0].evidence).toContainEqual({ kind: "consumers", detail: expect.stringContaining("the change is compatible, so these are to re-check, not to update") });
  });

  it("downgrades breaking-change weight when a dependents provider confirms zero live consumers", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string, formal: boolean): string { return name; }\n",
    );
    const analyzer = new ReviewGateAnalyzer(workspace, { getSymbolDependents: async () => [] });

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.symbols[0]).toMatchObject({
      name: "greet",
      score: 15,
      risk: "low",
      impactedSymbolCount: 0,
      scoreFactors: { breakingChanges: 5, unverifiedConsumers: 0, missingTestCandidate: 10 },
    });
  });

  it("keeps full breaking-change weight when no dependents provider is configured (unknown impact)", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string, formal: boolean): string { return name; }\n",
    );
    const analyzer = new ReviewGateAnalyzer(workspace);

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.symbols[0]).toMatchObject({
      name: "greet",
      score: 60,
      risk: "high",
      scoreFactors: { breakingChanges: 50, unverifiedConsumers: 0, missingTestCandidate: 10 },
    });
  });

  it("gives partial credit when a test directly depends on the changed symbol, even with real production dependents", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string, formal: boolean): string { return name; }\n",
    );
    const testConsumer = path.join(workspace, "tests", "consumer.test.ts");
    const prodConsumer = path.join(workspace, "src", "consumer.ts");
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async () => [
        { sourceSymbolId: `${testConsumer}:testsGreet` },
        { sourceSymbolId: `${prodConsumer}:useGreeting` },
      ],
    });

    const result = await analyzer.analyze({ baseRef: "main", maxDepth: 1 });

    expect(result.symbols[0]).toMatchObject({
      name: "greet",
      score: 30,
      risk: "medium",
      impactedSymbolCount: 2,
      // Only src/consumer.ts is unverified: the test consumer is coverage, not risk. Every call site
      // of a parameter change is a direct dependent, so the depth cut leaves no partial weight.
      scoreFactors: { breakingChanges: 25, unverifiedConsumers: 5, partialImpact: 0, missingTestCandidate: 0 },
    });
    expect(result.symbols[0].evidence).toEqual(expect.arrayContaining([
      { kind: "test-candidate", detail: "Symbol is directly depended on by an existing test — a real incompatibility would fail that test." },
    ]));
  });

  it("drops the breaking change to residual weight when every consumer is updated in the diff", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string, formal: boolean): string { return name; }\n",
    );
    const consumer = path.join(workspace, "src", "consumer.ts");
    await fs.writeFile(consumer, "export const useGreeting = 1;\n");
    execFileSync("git", ["add", "src/consumer.ts"], { cwd: workspace });
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async () => [{ sourceSymbolId: `${consumer}:useGreeting` }],
    });

    const result = await analyzer.analyze({ baseRef: "main", maxDepth: 1 });
    const greet = result.symbols.find((symbol) => symbol.name === "greet");

    // The only consumer is carried through in the same diff: nothing is left unchecked.
    expect(greet).toMatchObject({
      risk: "low",
      consumers: { updated: ["src/consumer.ts"], covered: [], unverified: [] },
      scoreFactors: { breakingChanges: 5, unverifiedConsumers: 0 },
    });
  });

  it("charges no consumer of a widened union that none handles exhaustively (#546)", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      'export type Message = { type: "init" };\n',
      'export type Message = { type: "init" } | { type: "cancel" };\n',
    );
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async () => Array.from({ length: 10 }, (_, index) => ({
        sourceSymbolId: `${path.join(workspace, "src", `consumer${index}.ts`)}:useMessage`,
      })),
    });

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.symbols[0]).toMatchObject({
      name: "Message",
      score: 5,
      risk: "low",
      impactedSymbolCount: 10,
      exhaustiveConsumers: [],
      // The consumer files are unreadable here, so none is flagged as exhaustive.
      scoreFactors: { breakingChanges: 5, unverifiedConsumers: 0, cycles: 0, missingTestCandidate: 0 },
    });
    expect(result.symbols[0].breakingChanges[0]).toMatchObject({ type: "member-added", severity: "warning" });
  });

  it("reports cycle, unused-export, and conventional test-candidate evidence", async () => {
    const workspace = await createGitWorkspace();
    await fs.mkdir(path.join(workspace, "tests", "src"), { recursive: true });
    await fs.writeFile(path.join(workspace, "tests", "src", "api.test.ts"), "export {}\n");
    const apiPath = path.join(workspace, "src", "api.ts");
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async () => [],
      getSymbolGraph: async () => ({
        symbols: [],
        dependencies: [
          { sourceSymbolId: `${apiPath}:greet`, targetSymbolId: `${apiPath}:helper`, targetFilePath: apiPath },
          { sourceSymbolId: `${apiPath}:helper`, targetSymbolId: `${apiPath}:greet`, targetFilePath: apiPath },
        ],
      }),
      findUnusedSymbols: async () => [{ name: "greet" } as never],
      findFileCycles: async () => ({ cycles: [], limitations: [] }),
    });

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.limitations).toEqual([]);
    expect(result.symbols[0]).toMatchObject({
      cycleEvidence: ["greet"],
      unusedExportEvidence: true,
      testCandidates: ["tests/src/api.test.ts"],
      scoreFactors: { cycles: 20, unusedExport: 10, missingTestCandidate: 0 },
    });
    expect(result.symbols[0].evidence.map((e) => e.kind)).toEqual(expect.arrayContaining(["cycle", "unused-export", "test-candidate"]));
  });

  it("marks unavailable optional evidence as a limitation instead of inventing results", async () => {
    const workspace = await createGitWorkspace();
    const result = await new ReviewGateAnalyzer(workspace, { getSymbolDependents: async () => [] }).analyze({ baseRef: "main" });

    expect(result.isPartial).toBe(true);
    expect(result.limitations).toEqual(expect.arrayContaining([
      "Cycle evidence unavailable: symbol graph provider is not configured.",
      "Unused-export evidence unavailable: unused-symbol provider is not configured.",
    ]));
  });

  it("credits an added file instead of reporting it as an analysis gap", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "src", "new.ts"), "export const value = 1;\n");
    await fs.mkdir(path.join(workspace, "tests"), { recursive: true });
    await fs.writeFile(path.join(workspace, "tests", "new.test.ts"), "export const checksValue = 1;\n");
    execFileSync("git", ["add", "src/new.ts", "tests/new.test.ts"], { cwd: workspace });
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    // A file that did not exist before has no prior contract to break.
    expect(result.limitations.some((item) => item.includes("new.ts"))).toBe(false);
    expect(result.symbols.some((symbol) => symbol.filePath === "src/new.ts")).toBe(false);
  });

  it("marks an unreadable changed file as a partial review", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string, formal: boolean): string { return name; }\n",
    );
    const analyzer = new ReviewGateAnalyzer(workspace);
    (analyzer as unknown as { readHeadContent: () => Promise<null> }).readHeadContent = async () => null;
    (analyzer as unknown as { gitShow: () => Promise<null> }).gitShow = async () => null;

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.isPartial).toBe(true);
    expect(result.limitations).toEqual(expect.arrayContaining([
      "Could not compare src/api.ts; file is unreadable at both refs.",
    ]));
  });

  it("skips changed files that are not source code without marking the review partial", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "notes.md"), "changed documentation\n");
    execFileSync("git", ["add", "notes.md"], { cwd: workspace });
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.changedFiles).toContain("notes.md");
    expect(result.limitations.join(" ")).not.toContain("notes.md");
  });

  it("marks changed source files without signature support as unsupported", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "src", "tool.go"), "package tool\n\nfunc Run() int { return 1 }\n");
    execFileSync("git", ["add", "src/tool.go"], { cwd: workspace });
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.isPartial).toBe(true);
    expect(result.limitations).toContain("Signature and symbol evidence unavailable for unsupported file type: src/tool.go.");
  });

  it("reports a changed .cs file as not compared, with no symbol and no dependents lookup, when the host gave no extension path (#920)", async () => {
    const workspace = await createGitWorkspaceWithDiff("public class A { }\n", "public class A { public int X; }\n", "src/A.cs");
    const getSymbolDependents = vi.fn(async () => []);
    const result = await new ReviewGateAnalyzer(workspace, { getSymbolDependents } as unknown as SymbolDependentsProvider).analyze({ baseRef: "main" });
    expect(getSymbolDependents).not.toHaveBeenCalled();
    expect(result.symbols).toEqual([]);
    expect(result.isPartial).toBe(true);
    expect(result.limitations.some((limitation) => limitation.startsWith("C# signature comparison unavailable:"))).toBe(true);
  });

  it("continues with an explicit limitation when signature analysis fails for one file", async () => {
    const workspace = await createGitWorkspace();
    const analyzer = new ReviewGateAnalyzer(workspace);
    const signatureAnalyzer = (analyzer as unknown as { signatures: { analyzeBreakingChanges: () => never } }).signatures;
    signatureAnalyzer.analyzeBreakingChanges = () => { throw new Error("parser failure"); };

    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.isPartial).toBe(true);
    expect(result.limitations).toEqual(expect.arrayContaining([
      "Signature evidence unavailable for src/api.ts: internal error (Error).",
    ]));
  });
});

describe("ReviewGateAnalyzer - test candidate discovery", () => {
  /**
   * Regression: candidates kept the "src/" segment, so the lookup searched
   * tests/src/<area>/ — a directory the mirrored layout never has. Every symbol
   * of every src/** file was therefore scored as untested.
   */
  it("finds a mirrored test under tests/<area>/ for a src/<area>/ file", async () => {
    const workspace = await createGitWorkspace();
    await fs.mkdir(path.join(workspace, "tests", "src"), { recursive: true });
    // The mirrored location the repository convention actually uses.
    await fs.writeFile(path.join(workspace, "tests", "api.test.ts"), "// covers src/api.ts\n");

    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0].testCandidates).toContain("tests/api.test.ts");
    expect(result.symbols[0].scoreFactors.missingTestCandidate).toBe(0);
  });

  it("still scores a symbol with no test file anywhere as untested", async () => {
    const workspace = await createGitWorkspace();

    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0].testCandidates).toEqual([]);
    expect(result.symbols[0].scoreFactors.missingTestCandidate).toBe(10);
  });

  it("lists test dependents in path order, whatever order their lookups finish in (#840)", async () => {
    const workspace = await createGitWorkspace();
    const tests = ["z", "m", "a"].map((name) => path.join(workspace, "tests", `${name}.test.ts`));
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: async (_file, symbol) => (symbol === "greet" ? tests.map((file) => ({ sourceSymbolId: `${file}:check` })) : []),
    });

    const { testCandidates } = (await analyzer.analyze({ baseRef: "main" })).symbols[0];

    expect(testCandidates).toHaveLength(3);
    expect(testCandidates).toEqual([...testCandidates].sort((left, right) => left.localeCompare(right)));
  });

  it("finds a test colocated next to the source file", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "src", "api.test.ts"), "// colocated\n");

    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0].testCandidates).toContain("src/api.test.ts");
  });
});

describe("ReviewGateAnalyzer - member-level impact", () => {
  // A new required parameter: every call site has to be edited, so the consumer
  // count genuinely matters here (unlike a return-type change, which leaves calls valid).
  const OLD_CLASS = "export class Service {\n  run(name: string): string { return name; }\n}\n";
  const NEW_CLASS = "export class Service {\n  run(name: string, formal: boolean): string { return name; }\n}\n";

  /**
   * Regression: the dependent index is keyed on exported symbols, not on class
   * members, so a member lookup returned 0 whether the member had no callers or
   * was simply not tracked. The analyzer read that as "confirmed zero impact"
   * and divided the breaking-change weight by ten.
   */
  it("falls back to the containing symbol and marks the count partial", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_CLASS, NEW_CLASS);
    const dependents = {
      getSymbolDependents: (_filePath: string, symbolName: string) =>
        Promise.resolve(
          symbolName === "Service"
            ? [{ sourceSymbolId: `${path.join(workspace, "src/consumer.ts")}:useService` }]
            : [],
        ),
    };

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name.endsWith("run"));
    expect(symbol?.impactedSymbolCount).toBe(1);
    // Not the 5-point "confirmed zero impact" weight.
    expect(symbol?.scoreFactors.breakingChanges).toBeGreaterThan(5);
    expect(symbol?.evidence.some((e) => e.kind === "partial" && e.detail.includes("per member"))).toBe(true);
  });

  /**
   * Regression (#266 review): every file that used the class was charged as a
   * consumer to update, although only files that name the member can call it.
   */
  it("keeps only the container's consumers that name the changed member", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_CLASS, NEW_CLASS);
    await fs.writeFile(path.join(workspace, "src", "caller.ts"), "export const useRun = (s: { run(n: string): string }) => s.run('a');\n");
    await fs.writeFile(path.join(workspace, "src", "holder.ts"), "export const keep = (s: unknown) => s;\n");
    await fs.mkdir(path.join(workspace, "tests"));
    await fs.writeFile(path.join(workspace, "tests", "holder.test.ts"), "import { keep } from '../src/holder';\n");
    const consumers = ["src/caller.ts", "src/holder.ts", "src/missing.ts", "tests/holder.test.ts"];
    const dependents = {
      getSymbolDependents: (_filePath: string, symbolName: string) => Promise.resolve(
        symbolName === "Service"
          ? consumers.map((file) => ({ sourceSymbolId: `${path.join(workspace, file)}:consumer` }))
          : [],
      ),
    };

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "Service.run");
    // missing.ts cannot be read, so it stays: unknown is not unaffected.
    expect(symbol?.consumers.unverified).toEqual(["src/caller.ts", "src/missing.ts"]);
    expect(symbol?.scoreFactors.unverifiedConsumers).toBe(10);
    expect(symbol?.evidence.some((e) => e.kind === "partial" && e.detail.includes("per member"))).toBe(true);
  });

  it("treats a member no consumer of the container names as having no impact", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_CLASS, NEW_CLASS);
    await fs.writeFile(path.join(workspace, "src", "holder.ts"), "export const runner = 1; // Service holder\n");
    const dependents = {
      getSymbolDependents: (_filePath: string, symbolName: string) => Promise.resolve(
        symbolName === "Service" ? [{ sourceSymbolId: `${path.join(workspace, "src/holder.ts")}:runner` }] : [],
      ),
    };

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "Service.run");
    expect(symbol?.impactedSymbolCount).toBe(0);
    expect(symbol?.consumers.unverified).toEqual([]);
    expect(symbol?.scoreFactors.breakingChanges).toBe(5);
  });

  it("keeps a genuine zero when the containing symbol has no dependents either", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_CLASS, NEW_CLASS);
    const dependents = { getSymbolDependents: () => Promise.resolve([]) };

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name.endsWith("run"));
    expect(symbol?.impactedSymbolCount).toBe(0);
    expect(symbol?.scoreFactors.breakingChanges).toBe(5);
  });
});

describe("mayBuildType", () => {
  const SHAPE = { required: ["a"], all: ["a", "b", "c"] };
  /** `invoke` and `pair` only type their result: their type parameters type no parameter. */
  const resultOnly = (callee: string, index: number) => (callee === "invoke" && index === 0) || (callee === "pair" && index === 1);

  it.each([
    ["an annotated variable", "const r: Result = { a: 1 };\n"],
    ["a return type", "export function f(): Promise<Result> { return g(); }\n"],
    ["an array annotation", "const rs: Result[] = [];\n"],
    ["`as`", "const r = {} as Result;\n"],
    ["`satisfies`", "const r = { a: 1 } satisfies Result;\n"],
    ["`implements`", "class R implements Result { a = 1; }\n"],
    ["an aliased import, whose alias is not followed", "import { Result as Out } from './api';\nconst r: Out = { a: 1 };\n"],
    ["a constructor's type argument", "const m = new Map<string, Result>();\nm.set('k', { a: 1 });\n"],
    ["a method's type argument", "store.put<Result>({ a: 1 });\n"],
    ["a hook's type argument", "const [r] = useState<Result>({ a: 1 });\n"],
    ["a call type argument the callee also takes as a parameter", "const s = pair<Result, string>({ a: 1 }, 'x');\n"],
    ["a non-call type argument", "let x: Array<Result>;\n"],
    ["a call type argument next to a function type", "const r = invoke<Result, (x: number) => void>(cb);\n"],
    ["a tuple element", "import { Key } from './key';\nconst row: [Key, Result, Extra] = [k, { a: 1 }, e];\n"],
    ["a type literal member list", "type Row = { first: Key, Result };\n"],
    ["a parameter with a default value", "export function f(r: Result = { a: 1 }) { return r; }\n"],
    ["a function type's parameter (whoever calls it builds the value)", "export function each(cb: (r: Result) => void) { cb({ a: 1 }); }\n"],
    ["a function type's parameter in a type argument", "const handlers: Array<(r: Result) => void> = [];\n"],
    ["an empty container written an object literal with set", "const m = new Map<string, Result>();\nm.set('k', { a: 1 });\n"],
    ["an empty container written an object literal with push", "const l = new Array<Result>();\nl.push({ a: 1 });\n"],
    ["an empty container written by index", "const m = new Map<string, Result>();\nm['k'] = { a: 1 };\n"],
    ["a container with entries", "const m = new Map<string, Result>([['k', { a: 1 }]]);\n"],
    ["a container with no variable", "export const make = () => new Map<string, Result>();\n"],
    ["a returned container with no clean empty container", "function f(): Map<string, Result> { return new Map(rows.map((r) => [r.k, { a: 1 }])); }\n"],
    // The literal guard: a literal writing the type's required members makes every naming-only form count.
    ["a write whose key holds a call", "const m = new Map<string, Result>();\nm.set(normalizePath(p), { a: 1 });\n"],
    ["a literal written through a variable", "const m = new Map<string, Result>();\nconst o = { a: 1 };\nm.set(k, o);\n"],
    ["a field of a type next to a literal of the type", "interface Ctx {\n  p: Result;\n}\nconst c: Ctx = { p: { a: 1 } };\n"],
    ["a field of an inline type annotation", "const c: {\n  p: Result;\n} = { p: { a: 1 } };\n"],
    ["a class field assigned later", "class K {\n  p: Result;\n  constructor() { this.p = { a: 1 }; }\n}\n"],
    ["a returned container next to an unrelated clean container", "const seen = new Map<string, Result>();\nseen.set('k', value);\nfunction f(): Map<string, Result> { return new Map(rows.map((r) => [r.k, { a: 1 }])); }\n"],
    ["a literal with a shorthand member", "const a = 1;\nconst r = { a };\nconst m = new Map<string, Result>();\nm.set('k', r);\n"],
    ["a literal with a quoted key", "const m = new Map<string, Result>();\nm.set('k', { 'a': 1 });\n"],
    ["a literal that spreads a value and writes a member", "const m = new Map<string, Result>();\nm.set('k', { ...base, b: 1 });\n"],
    ["a literal with a computed key", "const m = new Map<string, Result>();\nm.set('k', { [KEY]: 1 });\n"],
    ["a field with a default value", "class S { r: Result = { a: 1 }; }\n"],
    ["a field type in a function type", "interface S {\n  make: () => Result;\n}\n"],
  ])("counts %s as building the type", (_label, content) => {
    expect(mayBuildType(content, "Result", resultOnly, SHAPE)).toBe(true);
  });

  it.each([
    ["an import specifier", "import { type Other, Result } from './api';\n"],
    ["a specifier after a default import", "import Api, { Result } from './api';\n"],
    ["a type-only specifier", "import type { Result } from './api';\nexport { type Result } from './api';\n"],
    ["a multiline specifier list", "import {\n  Other,\n  Result,\n} from './api';\n"],
    ["the type argument of a call that only types its result", "const r = await invoke<Result>('tool', { a: 1 });\nconst s = pair<string, Result>(\n  'x');\n"],
    ["the result-only type argument of a call with nested ones", "const r = pair<Map<string, number>, Result>(m, { a: 1 });\nconst s = invoke<Result, Array<number>>([1]);\n"],
    ["a longer name sharing its prefix", "const r: ResultList = [];\nconst s: MyResult = {};\n"],
    ["a file that never writes the name", "const r = await scan(); r.a;\n"],
    // #776: a parameter receives the value; adding a required member breaks its builders, not its readers.
    ["a function parameter", "export function exploreUnits(units: Result, options = {}) { return units.a; }\n"],
    ["a multiline parameter list with a Pick", "export function unitMatrix(\n  first: string,\n  units: Pick<Result, \"a\" | \"b\">,\n): number { return 1; }\n"],
    ["an optional, rest or constructor parameter", "class S { constructor(private readonly r?: Result) {} m(...rs: Result[]) {} }\n"],
    ["an arrow function's parameter", "const f = (r: Result) => r.a;\nlist.map((r: Result, i: number) => r.a + i);\n"],
    ["a generic method's parameter", "class S { put<K>(key: K, r: Result): void {} }\n"],
    ["an interface field", "interface Holder {\n  readonly result?: Result;\n  other: Result[];\n}\n"],
    ["an empty container whose values come from elsewhere", "const found = new Map<string, Result>();\nfound.set('k', value);\nlist.push({ file: 'a' });\n"],
    ["a returned container next to such an empty container", "function f(): Map<string, Result> {\n  const found = new Map<string, Result>();\n  found.set('k', value);\n  return found;\n}\n"],
    ["a spread that copies a value of the type", "const m = new Map<string, Result>();\nm.set('k', { ...base });\nm.set('j', { ...base, extra: 1 });\n"],
    ["a destructuring that names the members", "const { a } = pick();\nconst m = new Map<string, Result>();\nm.set('k', value);\n"],
    ["an import list that names the members", "import { a } from './x';\nconst m = new Map<string, Result>();\nm.set('k', value);\n"],
    ["a call argument list", "const m = new Map<string, Result>();\nm.set(a, f(a, b));\n"],
    // architectureUnits-like: other literals write other keys, a field and a map only name the type.
    ["an architectureUnits-like file", [
      "interface Graph {\n  projects: Result[];\n}",
      "interface Assignment {\n  dotnet?: Graph;\n  readonly byUnit: Map<string, Result>;\n}",
      "function build(g: Graph): Map<string, Result> {",
      "  const found = new Map<string, Result>();",
      "  for (const { folder } of g.projects) found.set(folder, value);",
      "  return found;",
      "}",
      "export const unit = (name: string, folder: string) => ({ name, folder, files: [] });",
      "",
    ].join("\n")],
  ])("does not count %s", (_label, content) => {
    expect(mayBuildType(content, "Result", resultOnly, SHAPE)).toBe(false);
  });

  it("counts every naming-only form when no required member is known", () => {
    expect(mayBuildType("interface H {\n  r?: Result;\n}\n", "Result", resultOnly)).toBe(true);
    expect(mayBuildType("interface H {\n  r?: Result;\n}\n", "Result", resultOnly, { required: [], all: ["a"] })).toBe(true);
  });

  it("needs every required member in one literal, not spread over several", () => {
    const content = "interface H {\n  r?: Result;\n}\nconst x = { file: 1 };\nconst y = { name: 2 };\n";
    expect(mayBuildType(content, "Result", resultOnly, { required: ["file", "name"], all: ["file", "name"] })).toBe(false);
    expect(mayBuildType(`${content}const z = { file: 1, name: 2 };\n`, "Result", resultOnly, { required: ["file", "name"], all: ["file", "name"] })).toBe(true);
  });

  it("counts a call's type argument when nothing says the callee only types its result", () => {
    expect(mayBuildType("const r = await invoke<Result>('tool');\n", "Result")).toBe(true);
  });

  it("counts the file when one mention builds, whatever the others", () => {
    expect(mayBuildType("import { Result } from './api';\nconst r = invoke<Result>();\nconst s: Result = { a: 1 };\n", "Result", resultOnly)).toBe(true);
  });
});

describe("ReviewGateAnalyzer - member changes of a type only reach the files that use the member", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OLD_RESULT = "export interface Result {\n  total: number;\n}\nexport function scan(): Promise<Result> { return Promise.resolve({ total: 0 }); }\n";
  const REQUIRED_ADDED = OLD_RESULT.replace("  total: number;\n", "  total: number;\n  byLevel: Record<string, number>;\n");
  const write = async (workspace: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
      await fs.writeFile(path.join(workspace, file), content);
    }
  };
  /** `graph` maps a symbol to the files depending on it; each such file has a dependent of its own, so the depth-1 walk is partial. */
  const dependentsOf = (workspace: string, graph: Record<string, string[]>) => ({
    getSymbolDependents: (_filePath: string, symbolName: string) => Promise.resolve(
      symbolName === "consumer"
        ? [{ sourceSymbolId: `${path.join(workspace, "src/far.ts")}:far` }]
        : (graph[symbolName] ?? []).map((file) => ({ sourceSymbolId: `${path.join(workspace, file)}:consumer` })),
    ),
  });
  const review = async (workspace: string, graph: Record<string, string[]>) =>
    (await new ReviewGateAnalyzer(workspace, dependentsOf(workspace, graph) as never).analyze({ baseRef: "main" }))
      .symbols.find((s) => s.name === "Result");

  /** Regression (PR #700): retyping one member charged a file that only passes the type to a call. */
  it("charges only the files that name a retyped member", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_RESULT, OLD_RESULT.replace("total: number", "total: string"));
    await write(workspace, {
      "src/passes.ts": "import type { Result } from './api';\nexport const run = () => send<Result>({ count: 1 });\n",
      "src/reads.ts": "import type { Result } from './api';\nexport const first = (r: Result) => r.total;\n",
    });

    const symbol = await review(workspace, { Result: ["src/passes.ts", "src/reads.ts"] });

    expect(symbol?.breakingChanges.map((change) => change.type)).toEqual(["member-type-changed"]);
    expect(symbol?.consumers.unverified).toEqual(["src/reads.ts"]);
  });

  /** Regression (PR #700): a new required member of a result type scored "high" for files that only read it. */
  it("charges no reader for a new required member, and trusts the depth-1 cut", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_RESULT, REQUIRED_ADDED);
    await write(workspace, {
      "src/passes.ts": [
        "import { type Result } from './api';",
        "async function invoke<T>(name: string, params: unknown): Promise<T> { return send(name, params); }",
        "export const run = () => invoke<Result>('tool', { total: 1 });",
        "",
      ].join("\n"),
      "src/reads.ts": "export const total = (async () => (await scan()).total)();\n",
    });

    const symbol = await review(workspace, { Result: ["src/passes.ts"], scan: ["src/reads.ts"] });

    expect(symbol?.consumers.unverified).toEqual([]);
    expect(symbol?.scoreFactors).toMatchObject({ breakingChanges: 5, partialImpact: 0 });
    expect(symbol?.risk).toBe("low");
  });

  it.each([
    ["annotates a value", "import type { Result } from './api';\nexport const empty = (): Result => ({ total: 0 });\n"],
    ["fills a typed map", "import type { Result } from './api';\nconst m = new Map<string, Result>();\nm.set('a', { total: 0 });\n"],
    ["passes it to an imported generic", "import type { Result } from './api';\nimport { invoke } from './io';\nexport const r = invoke<Result>({ total: 0 });\n"],
    ["imports it under an alias", "import type { Out } from './barrel';\nexport const empty: Out = { total: 0 };\n"],
  ])("charges a file that %s for a new required member", async (_label, content) => {
    const workspace = await createGitWorkspaceWithDiff(OLD_RESULT, REQUIRED_ADDED);
    await write(workspace, { "src/builds.ts": content });

    const symbol = await review(workspace, { Result: ["src/builds.ts"] });

    expect(symbol?.consumers.unverified).toEqual(["src/builds.ts"]);
    expect(symbol?.scoreFactors.partialImpact).toBe(10);
  });

  it.each([
    ["an interface", "export interface Page { result: Result }\n"],
    ["a type alias", "export type Page = { result: Result };\n"],
  ])("keeps the depth-1 cut partial when %s of the file embeds the type: its builders sit further", async (_label, page) => {
    const workspace = await createGitWorkspaceWithDiff(OLD_RESULT + page, REQUIRED_ADDED + page);
    await write(workspace, { "src/reads.ts": "export const n = 1;\n" });

    const symbol = await review(workspace, { scan: ["src/reads.ts"] });

    expect(symbol?.consumers.unverified).toEqual([]);
    expect(symbol?.scoreFactors.breakingChanges).toBe(50);
  });

  it("keeps an unreadable consumer of a retyped member", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_RESULT, OLD_RESULT.replace("total: number", "total: string"));

    const symbol = await review(workspace, { Result: ["src/missing.ts"] });

    expect(symbol?.consumers.unverified).toEqual(["src/missing.ts"]);
  });
});

describe("ReviewGateAnalyzer - references that reach a changed signature", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OLD = "export function greet(name: string, formal = false): string { return name; }\n";
  const NEW = "export function greet(name: string): string { return name; }\n";

  /** Regression (PR #700): a file referencing a caller of the function was kept as if it could pass the removed argument. */
  it("keeps a direct reference, not a reference to a dependent of the symbol", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD, NEW);
    await fs.writeFile(path.join(workspace, "src", "direct.ts"), "export const handler = greet;\n");
    await fs.writeFile(path.join(workspace, "src", "wrapper.ts"), "export const hello = (n: string) => greet(n);\n");
    await fs.writeFile(path.join(workspace, "src", "far.ts"), "export const pick = hello;\n");
    const graph: Record<string, Array<{ sourceSymbolId: string; relation?: string; line?: number }>> = {
      greet: [
        { sourceSymbolId: `${path.join(workspace, "src/direct.ts")}:handler`, relation: "REFERENCES", line: 1 },
        { sourceSymbolId: `${path.join(workspace, "src/wrapper.ts")}:hello` },
      ],
      hello: [{ sourceSymbolId: `${path.join(workspace, "src/far.ts")}:pick`, relation: "REFERENCES", line: 1 }],
    };
    const dependents = {
      getSymbolDependents: (_filePath: string, symbolName: string) => Promise.resolve(graph[symbolName] ?? []),
    };

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main", depth: 3 });

    const symbol = result.symbols.find((s) => s.name === "greet");
    expect(symbol?.consumers.unverified).toEqual(["src/direct.ts"]);
  });
});

describe("ReviewGateAnalyzer - parameter changes reach the direct callers only", { timeout: GIT_TEST_TIMEOUT }, () => {
  const NEW_REQUIRED = [
    "export function greet(name: string): string { return name; }\n",
    "export function greet(name: string, formal: boolean): string { return name; }\n",
  ] as const;
  const RETURN_TYPE = [
    "export function greet(name: string): string { return name; }\n",
    "export function greet(name: string): number { return name.length; }\n",
  ] as const;

  /** greet <- caller.ts:hello <- far.ts:pick <- tests/far.test.ts; `holder` adds a direct reference to greet as a value. */
  const analyze = async ([before, after]: readonly [string, string], holder = false) => {
    const workspace = await createGitWorkspaceWithDiff(before, after);
    const at = (file: string, symbol: string, relation?: string) => ({ sourceSymbolId: `${path.join(workspace, file)}:${symbol}`, ...(relation ? { relation, line: 1 } : {}) });
    const graph: Record<string, object[]> = {
      greet: [at("src/caller.ts", "hello"), ...(holder ? [at("src/holder.ts", "alias", "REFERENCES")] : [])],
      hello: [at("src/far.ts", "pick")],
      pick: [at("tests/far.test.ts", "farTest")],
    };
    const dependents = { getSymbolDependents: (_filePath: string, symbolName: string) => Promise.resolve(graph[symbolName] ?? []) };
    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main", maxDepth: 3 });
    return result.symbols.find((symbol) => symbol.name === "greet")!;
  };

  it("charges the direct caller, not the callers of the caller, and keeps the tests past it as coverage", async () => {
    const symbol = await analyze(NEW_REQUIRED);
    expect(symbol.consumers).toEqual({ updated: [], covered: ["src/caller.ts"], unverified: [] });
    expect(symbol.scoreFactors).toMatchObject({ breakingChanges: 25, unverifiedConsumers: 5, partialImpact: 0 });
    expect(symbol.impactedSymbolCount).toBe(3);
  });

  it("keeps every dependent when a direct one holds the function as a value", async () => {
    const symbol = await analyze(NEW_REQUIRED, true);
    expect([...symbol.consumers.covered, ...symbol.consumers.unverified].sort()).toEqual(["src/caller.ts", "src/far.ts", "src/holder.ts"]);
  });

  it("keeps the transitive dependents of a change that is not a parameter change", async () => {
    const symbol = await analyze(RETURN_TYPE);
    expect([...symbol.consumers.covered, ...symbol.consumers.unverified].sort()).toEqual(["src/caller.ts", "src/far.ts"]);
  });
});

describe("ReviewGateAnalyzer - removed optional parameter", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OLD_CLASS = "export class Service {\n  constructor(path: string, config?: { size: number }) {}\n}\n";
  const NEW_CLASS = "export class Service {\n  constructor(path: string) {}\n}\n";

  const dependentsOf = (workspace: string, symbol: string, files: string[]) => ({
    getSymbolDependents: (_filePath: string, symbolName: string) => Promise.resolve(
      symbolName === symbol ? files.map((file) => ({ sourceSymbolId: `${path.join(workspace, file)}:consumer` })) : [],
    ),
  });

  const write = async (workspace: string, files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
      await fs.writeFile(path.join(workspace, file), content);
    }
  };

  /** Regression (#295): dropping an optional constructor parameter nobody passed scored "high". */
  it("charges only the consumers whose calls pass the removed argument", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_CLASS, NEW_CLASS);
    await write(workspace, {
      "src/omits.ts": "export const a = new Service(`(,)` + fn(1, [2, 3]) /* , ) */);\n",
      "src/passes.ts": "export const b = new Service('p', { size: 1 });\n",
      "src/sub.ts": "export class Sub extends Service { constructor() { super('p', { size: 2 }); } }\n",
    });
    const dependents = dependentsOf(workspace, "Service", ["src/omits.ts", "src/passes.ts", "src/sub.ts"]);

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "Service.constructor");
    expect(symbol?.breakingChanges[0]).toMatchObject({ type: "parameter-removed", breaksCallsWithArgs: 2 });
    expect(symbol?.consumers.unverified).toEqual(["src/passes.ts", "src/sub.ts"]);
  });

  it("scores the removal as residual when no call passes the argument", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_CLASS, NEW_CLASS);
    await write(workspace, {
      "src/omits.ts": "export const a = new Service('p');\n",
      "tests/omits.test.ts": "const s = new Service<string>(\"a, b)\");\n",
    });
    const dependents = dependentsOf(workspace, "Service", ["src/omits.ts", "tests/omits.test.ts"]);

    const result = await new ReviewGateAnalyzer(workspace, dependents as never).analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "Service.constructor");
    expect(symbol?.impactedSymbolCount).toBe(0);
    expect(symbol?.scoreFactors.breakingChanges).toBe(5);
    expect(symbol?.risk).toBe("low");
  });

  it("keeps a spread call, an unclosed call and an unreadable consumer", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string, formal = false): string { return name; }\n",
      "export function greet(name: string): string { return name; }\n",
    );
    await write(workspace, {
      "src/spread.ts": "export const a = greet(...args);\n",
      "src/unclosed.ts": "export const b = greet('a'",
      "src/omits.ts": "export const c = greet('a'); // greet\n",
    });
    const files = ["src/spread.ts", "src/unclosed.ts", "src/omits.ts", "src/missing.ts"];

    const result = await new ReviewGateAnalyzer(workspace, dependentsOf(workspace, "greet", files) as never)
      .analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "greet");
    expect(symbol?.consumers.unverified).toEqual(["src/missing.ts", "src/spread.ts", "src/unclosed.ts"]);
  });

  it("still charges every consumer when a required parameter is removed", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string, formal: boolean): string { return name; }\n",
      "export function greet(name: string): string { return name; }\n",
    );
    await write(workspace, { "src/one.ts": "greet('a', true);\n", "src/two.ts": "greet('a');\n" });

    const result = await new ReviewGateAnalyzer(workspace, dependentsOf(workspace, "greet", ["src/one.ts", "src/two.ts"]) as never)
      .analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "greet");
    expect(symbol?.breakingChanges[0].breaksCallsWithArgs).toBeUndefined();
    expect(symbol?.consumers.unverified).toEqual(["src/one.ts", "src/two.ts"]);
  });

  /** A constructor is called as `new Class(`; the word "constructor" does not name it. */
  it("finds the callers of a changed constructor by `new Class(`", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export class Service {\n  constructor(path: string) {}\n}\n",
      "export class Service {\n  constructor(path: string, size: number) {}\n}\n",
    );
    await write(workspace, {
      "src/caller.ts": "export const a = new Service('p');\n",
      "src/other.ts": "export class Other { constructor() {} } // Service\n",
    });

    const result = await new ReviewGateAnalyzer(workspace, dependentsOf(workspace, "Service", ["src/caller.ts", "src/other.ts"]) as never)
      .analyze({ baseRef: "main" });

    const symbol = result.symbols.find((s) => s.name === "Service.constructor");
    expect(symbol?.consumers.unverified).toEqual(["src/caller.ts"]);
  });
});

describe("ReviewGateAnalyzer - consumer standing", () => {
  const OLD_API = "export function greet(name: string): string { return name; }\n";
  const NEW_API = "export function greet(name: string, formal: boolean): string { return name; }\n";

  /**
   * The gate answers "did we update every consumer?". A widely used contract whose
   * consumers are all updated is a well-managed change, not a risky one — so the
   * score follows the untouched remainder, not the raw consumer count. A test on an
   * untouched consumer of a call-site-breaking change does not handle it: it only
   * makes the breakage fail later.
   */
  const analyzerWith = async (consumerFiles: string[], edges: Record<string, string[]> = {}) => {
    const workspace = await createGitWorkspaceWithDiff(OLD_API, NEW_API);
    const dependents = {
      getSymbolDependents: (filePath: string) => {
        const relative = filePath.slice(workspace.length + 1).replaceAll("\\", "/");
        const children = relative === "src/api.ts" ? consumerFiles : (edges[relative] ?? []);
        return Promise.resolve(
          children.map((file) => ({ sourceSymbolId: `${path.join(workspace, file)}:consumer` })),
        );
      },
    };
    return { workspace, analyzer: new ReviewGateAnalyzer(workspace, dependents as never) };
  };

  it("counts a consumer the diff does not touch and no test reaches as unverified", async () => {
    const { analyzer } = await analyzerWith(["src/consumer.ts"]);

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers).toEqual({ updated: [], covered: [], unverified: ["src/consumer.ts"] });
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(5);
  });

  it("treats a consumer the diff already updates as handled", async () => {
    const { workspace, analyzer } = await analyzerWith(["src/consumer.ts"]);
    // The author updated the consumer in the same change set. It has to be tracked:
    // git diff reports added and modified files, never untracked ones.
    await fs.writeFile(path.join(workspace, "src", "consumer.ts"), "export const consumer = 1;\n");
    execFileSync("git", ["add", "src/consumer.ts"], { cwd: workspace });

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols
      .filter((candidate) => candidate.filePath === "src/api.ts");

    expect(symbol.consumers.updated).toEqual(["src/consumer.ts"]);
    expect(symbol.consumers.unverified).toEqual([]);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(0);
  });

  it("still charges an untouched consumer of a call-site-breaking change when a test reaches it", async () => {
    const { analyzer } = await analyzerWith(
      ["src/consumer.ts"],
      { "src/consumer.ts": ["tests/consumer.test.ts"] },
    );

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    // The test status is kept as evidence, but the consumer still has to be edited.
    expect(symbol.consumers.covered).toEqual(["src/consumer.ts"]);
    expect(symbol.consumers.unverified).toEqual([]);
    expect(symbol.scoreFactors.breakingChanges).toBe(25);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(5);
  });

  it("rates a new required parameter high when no tested consumer is updated (#261)", async () => {
    const six = Array.from({ length: 6 }, (_, i) => `src/c${i + 1}.ts`);
    const edges = Object.fromEntries(six.map((file, i) => [file, [`src/c${i + 1}.test.ts`]]));
    const { analyzer } = await analyzerWith(six, edges);

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;
    const consumerEvidence = symbol.evidence.find((e) => e.kind === "consumers");

    expect(symbol.consumers.covered).toEqual(six);
    expect(symbol.scoreFactors).toMatchObject({ breakingChanges: 25, unverifiedConsumers: 30 });
    expect(symbol.score).toBe(55);
    expect(symbol.risk).toBe("high");
    expect(consumerEvidence?.detail).toBe(
      "6 consumer file(s): 0 updated in this diff, 6 must be updated (6 with tests that will fail, 0 unverified).",
    );
  });

  it("gives the residual weight once the diff updates every consumer", async () => {
    const { workspace, analyzer } = await analyzerWith(["src/a.ts", "src/b.ts"], {
      "src/a.ts": ["tests/a.test.ts"],
      "src/b.ts": ["tests/b.test.ts"],
    });
    for (const file of ["a", "b"]) {
      await fs.writeFile(path.join(workspace, "src", `${file}.ts`), "export const updated = 1;\n");
    }
    execFileSync("git", ["add", "src"], { cwd: workspace });

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.filePath === "src/api.ts")!;

    expect(symbol.consumers.updated).toEqual(["src/a.ts", "src/b.ts"]);
    expect(symbol.scoreFactors).toMatchObject({ breakingChanges: 5, unverifiedConsumers: 0 });
    expect(symbol.risk).toBe("low");
  });

  it("does not give the residual weight when only part of the consumers is updated", async () => {
    const files = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"];
    const edges = Object.fromEntries(files.map((file) => [file, [file.replace("src/", "tests/").replace(".ts", ".test.ts")]]));
    const { workspace, analyzer } = await analyzerWith(files, edges);
    for (const file of files.slice(0, 3)) await fs.writeFile(path.join(workspace, file), "export const updated = 1;\n");
    execFileSync("git", ["add", "src"], { cwd: workspace });

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.filePath === "src/api.ts")!;

    expect(symbol.consumers.updated).toEqual(files.slice(0, 3));
    expect(symbol.consumers.covered).toEqual(files.slice(3));
    expect(symbol.scoreFactors).toMatchObject({ breakingChanges: 25, unverifiedConsumers: 15 });
    expect(symbol.risk).toBe("medium");
  });

  /**
   * "Updated" is file-level: a consumer edited for an unrelated reason counts as
   * updated even if its call to the changed symbol is still broken. This pins the
   * documented heuristic; verifying call arity is a separate enhancement.
   */
  it("counts a consumer changed for an unrelated reason as updated (file-level heuristic)", async () => {
    const { workspace, analyzer } = await analyzerWith(["src/consumer.ts"]);
    await fs.writeFile(path.join(workspace, "src", "consumer.ts"), "// unrelated edit\ngreet(\"x\");\n");
    execFileSync("git", ["add", "src/consumer.ts"], { cwd: workspace });

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.filePath === "src/api.ts")!;

    expect(symbol.consumers.updated).toEqual(["src/consumer.ts"]);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(0);
  });

  /**
   * The symbol traversal only records coverage for consumers it reached before
   * its depth limit. `findReferencingFiles` answers the same question from the
   * reverse index, so a consumer with a test of its own is recognised wherever
   * the walk happened to stop.
   */
  const analyzerWithReverseIndex = async (
    consumerFiles: string[],
    referencing: Record<string, string[]>,
  ) => {
    const workspace = await createGitWorkspaceWithDiff(OLD_API, NEW_API);
    const relative = (filePath: string) =>
      filePath.slice(workspace.length + 1).replaceAll("\\", "/");
    const dependents = {
      getSymbolDependents: (filePath: string) => Promise.resolve(
        relative(filePath) === "src/api.ts"
          ? consumerFiles.map(file => ({ sourceSymbolId: `${path.join(workspace, file)}:consumer` }))
          : [],
      ),
      findReferencingFiles: (filePath: string) => Promise.resolve(
        (referencing[relative(filePath)] ?? []).map(file => ({ path: path.join(workspace, file) })),
      ),
    };
    return new ReviewGateAnalyzer(workspace, dependents as never);
  };

  it("recognises a consumer its own test references, beyond the traversal depth", async () => {
    const analyzer = await analyzerWithReverseIndex(
      ["src/consumer.ts"],
      { "src/consumer.ts": ["tests/consumer.test.ts"] },
    );

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers.covered).toEqual(["src/consumer.ts"]);
    expect(symbol.consumers.unverified).toEqual([]);
  });

  it("follows the reverse index through an intermediate file to reach the test", async () => {
    const analyzer = await analyzerWithReverseIndex(["src/consumer.ts"], {
      "src/consumer.ts": ["src/middle.ts"],
      "src/middle.ts": ["tests/middle.test.ts"],
    });

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers.covered).toEqual(["src/consumer.ts"]);
  });

  it("still reports a consumer no test references at all", async () => {
    const analyzer = await analyzerWithReverseIndex(
      ["src/consumer.ts"],
      { "src/consumer.ts": ["src/other.ts"] },
    );

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers.unverified).toEqual(["src/consumer.ts"]);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(5);
  });

  it("does not loop forever on a reference cycle", async () => {
    const analyzer = await analyzerWithReverseIndex(["src/consumer.ts"], {
      "src/consumer.ts": ["src/a.ts"],
      "src/a.ts": ["src/consumer.ts"],
    });

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers.unverified).toEqual(["src/consumer.ts"]);
  });

  it("treats a failing reverse-index lookup as no coverage rather than crashing", async () => {
    const workspace = await createGitWorkspaceWithDiff(OLD_API, NEW_API);
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: (filePath: string) => Promise.resolve(
        filePath.endsWith("api.ts")
          ? [{ sourceSymbolId: `${path.join(workspace, "src/consumer.ts")}:consumer` }]
          : [],
      ),
      findReferencingFiles: () => Promise.reject(new Error("index unavailable")),
    } as never);

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers.unverified).toEqual(["src/consumer.ts"]);
  });

  it("reports the consumers a call-site-breaking change leaves to update, with their test status", async () => {
    const { analyzer } = await analyzerWith(
      ["src/consumer.ts", "src/other.ts"],
      { "src/consumer.ts": ["tests/consumer.test.ts"] },
    );

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;
    const consumerEvidence = symbol.evidence.find((e) => e.kind === "consumers");

    expect(consumerEvidence?.detail).toContain("2 consumer file(s)");
    expect(consumerEvidence?.detail).toContain("0 updated in this diff");
    expect(consumerEvidence?.detail).toContain("2 must be updated (1 with tests that will fail, 1 unverified: src/other.ts)");
    expect(consumerEvidence?.detail).not.toContain("0 unverified");
  });
});

describe("ReviewGateAnalyzer - does the change require consumers to act?", () => {
  const withDependent = (workspace: string) => ({
    getSymbolDependents: (filePath: string) =>
      Promise.resolve(
        filePath.endsWith("api.ts")
          ? [{ sourceSymbolId: `${path.join(workspace, "src/consumer.ts")}:useApi` }]
          : [],
      ),
  });

  it("counts unverified consumers when a parameter changed — every call site must be edited", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string, formal: boolean): string { return name; }\n",
    );
    const analyzer = new ReviewGateAnalyzer(workspace, withDependent(workspace) as never);

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    expect(symbol.consumers.unverified).toEqual(["src/consumer.ts"]);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(5);
  });

  it("does not count them when only the return type changed — the calls stay valid", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function greet(name: string): string { return name; }\n",
      "export function greet(name: string): Promise<string> { return Promise.resolve(name); }\n",
    );
    const analyzer = new ReviewGateAnalyzer(workspace, withDependent(workspace) as never);

    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;

    // Still listed, still evidenced — just not charged to the author as unhandled work.
    expect(symbol.consumers.unverified).toEqual(["src/consumer.ts"]);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(0);
    expect(symbol.evidence.some((e) => e.kind === "consumers" && e.detail.includes("return-type compatibility is not checked"))).toBe(true);
  });

  // #530: number -> string breaks `f(1) * 2` but not `f(1) ? 1 : 0`; the gate checks neither.
  it("neither claims a return-type change needs no call-site update nor that its consumers are proven broken", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function f(a: number): number { return a + 1; }\n",
      "export function f(a: number): string { return String(a + 1); }\n",
      "src/lib.ts",
    );
    await fs.writeFile(path.join(workspace, "src/arithmetic.ts"), "import { f } from './lib';\nexport function u1(): number { return f(1) * 2; }\n");
    await fs.writeFile(path.join(workspace, "src/truthiness.ts"), "import { f } from './lib';\nexport function u2(): number { const x = f(1); return x ? 1 : 0; }\n");
    const analyzer = new ReviewGateAnalyzer(workspace, {
      getSymbolDependents: (filePath: string) => Promise.resolve(filePath.endsWith("lib.ts")
        ? [{ sourceSymbolId: `${path.join(workspace, "src/arithmetic.ts")}:u1` }, { sourceSymbolId: `${path.join(workspace, "src/truthiness.ts")}:u2` }]
        : []),
    } as never);

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.filePath === "src/lib.ts");

    expect(symbol?.breakingChanges.map((change) => change.type)).toEqual(["return-type-changed"]);
    expect(symbol?.consumers.unverified).toEqual(["src/arithmetic.ts", "src/truthiness.ts"]);
    const consumers = symbol?.evidence.find((e) => e.kind === "consumers")?.detail ?? "";
    expect(consumers).toContain("potentially, not provably, broken");
    expect(consumers).not.toContain("requires no call-site update");
    expect(consumers).not.toContain("must be updated");
  });
});

describe("ReviewGateAnalyzer - tested consumers of a change that keeps call sites valid", () => {
  const consumersWithTests = (workspace: string) => ({
    getSymbolDependents: (filePath: string) => {
      const relative = filePath.slice(workspace.length + 1).replaceAll("\\", "/");
      if (relative === "src/api.ts") return Promise.resolve([{ sourceSymbolId: `${path.join(workspace, "src/consumer.ts")}:use` }]);
      if (relative === "src/consumer.ts") return Promise.resolve([{ sourceSymbolId: `${path.join(workspace, "tests/consumer.test.ts")}:(file)` }]);
      return Promise.resolve([]);
    },
  });

  it.each([
    ["return type changed", "export function greet(name: string): Promise<string> { return Promise.resolve(name); }\n"],
    ["optional parameter added", "export function greet(name: string, formal?: boolean): string { return name; }\n"],
  ])("stays low when the %s and the untouched consumer is tested", async (_label, newApi) => {
    const workspace = await createGitWorkspaceWithDiff("export function greet(name: string): string { return name; }\n", newApi);
    const analyzer = new ReviewGateAnalyzer(workspace, consumersWithTests(workspace) as never);

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.filePath === "src/api.ts");

    expect(symbol).toBeDefined();
    expect(symbol!.risk).toBe("low");
    expect(symbol!.scoreFactors.unverifiedConsumers).toBe(0);
  });
});

describe("ReviewGateAnalyzer - residual weight", () => {
  const RETURN_TYPE_ONLY = [
    "export function greet(name: string): string { return name; }\n",
    "export function greet(name: string): Promise<string> { return Promise.resolve(name); }\n",
  ] as const;
  const PARAMETER_CHANGE = [
    "export function greet(name: string): string { return name; }\n",
    "export function greet(name: string, formal: boolean): string { return name; }\n",
  ] as const;

  const manyConsumers = (workspace: string) => ({
    getSymbolDependents: (filePath: string) =>
      Promise.resolve(
        filePath.endsWith("api.ts")
          ? Array.from({ length: 8 }, (_, i) => ({
              sourceSymbolId: `${path.join(workspace, `src/consumer${i}.ts`)}:use`,
            }))
          : [],
      ),
  });

  it("keeps a return-type-only change visible but low", async () => {
    const workspace = await createGitWorkspaceWithDiff(...RETURN_TYPE_ONLY);
    const analyzer = new ReviewGateAnalyzer(workspace, manyConsumers(workspace) as never);

    const [symbol] = (await analyzer.analyze({ baseRef: "main", maxDepth: 1 })).symbols;

    // Residual, not zero: the symbol must still appear in the report.
    expect(symbol.scoreFactors.breakingChanges).toBe(5);
    expect(symbol.scoreFactors.partialImpact).toBe(0);
    expect(symbol.risk).toBe("low");
    expect(symbol.score).toBeGreaterThan(0);
  });

  it("keeps full weight when call sites do have to change", async () => {
    const workspace = await createGitWorkspaceWithDiff(...PARAMETER_CHANGE);
    const analyzer = new ReviewGateAnalyzer(workspace, manyConsumers(workspace) as never);

    const [symbol] = (await analyzer.analyze({ baseRef: "main", maxDepth: 1 })).symbols;

    expect(symbol.scoreFactors.breakingChanges).toBe(50);
    expect(symbol.scoreFactors.unverifiedConsumers).toBe(40);
    // Every call site is a direct dependent: the walk past them cannot hide one, so no partial weight.
    expect(symbol.scoreFactors.partialImpact).toBe(0);
    expect(symbol.risk).toBe("critical");
  });
});

describe("ReviewGateAnalyzer - interface consumed through its factory", () => {
  const OLD_STATE = [
    "export interface SessionState { root: string; lastResult?: unknown; lastCommandLine?: string; recentFiles: string[]; tipCounter: number; }",
    "export function createSessionState(root: string): SessionState { return { root, recentFiles: [], tipCounter: 0 }; }",
    "",
  ].join("\n");
  const NEW_STATE = [
    "export interface SessionState { root: string; }",
    "export function createSessionState(root: string): SessionState { return { root }; }",
    "",
  ].join("\n");

  /**
   * Shape of PR #212: the only production consumer types its state as
   * `ReturnType<typeof createSessionState>`, so the dependent index links it to
   * the factory, never to the interface. Only the test names the interface.
   */
  const analyzerFor = async (options: { updateConsumer: boolean }) => {
    const workspace = await createGitWorkspaceWithDiff(OLD_STATE, NEW_STATE, "src/sessionState.ts");
    // The REPL reads a member the diff removes from the state.
    await fs.writeFile(path.join(workspace, "src", "repl.ts"), "export const repl = (s: ReturnType<typeof createSessionState>) => s.recentFiles;\n");
    execFileSync("git", ["add", "src/repl.ts"], { cwd: workspace });
    execFileSync("git", ["commit", "-m", "consumer"], { cwd: workspace });
    if (options.updateConsumer) {
      await fs.writeFile(path.join(workspace, "src", "repl.ts"), "export const repl = (s: ReturnType<typeof createSessionState>) => s.root;\n");
    }
    const at = (file: string, symbol: string) => ({ sourceSymbolId: `${path.join(workspace, file)}:${symbol}` });
    const dependents = {
      getSymbolDependents: (_filePath: string, symbolName: string) => {
        if (symbolName === "SessionState") return Promise.resolve([at("tests/repl.test.ts", "(file)")]);
        if (symbolName === "createSessionState") return Promise.resolve([at("src/repl.ts", "run"), at("src/repl.ts", "help")]);
        return Promise.resolve([]);
      },
    };
    return new ReviewGateAnalyzer(workspace, dependents as never);
  };

  it("credits a consumer reached through the factory and updated in the diff", async () => {
    const analyzer = await analyzerFor({ updateConsumer: true });

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.name === "SessionState")!;

    expect(symbol.breakingChanges.filter((change) => change.severity === "error")).toHaveLength(4);
    expect(symbol.consumers).toEqual({ updated: ["src/repl.ts"], covered: [], unverified: [] });
    expect(symbol.scoreFactors.breakingChanges).toBe(5);
    expect(symbol.risk).toBe("low");
  });

  it("reports a factory consumer the diff does not touch as unverified", async () => {
    const analyzer = await analyzerFor({ updateConsumer: false });

    const symbol = (await analyzer.analyze({ baseRef: "main" })).symbols.find((s) => s.name === "SessionState")!;

    expect(symbol.consumers.unverified).toEqual(["src/repl.ts"]);
    // Scored once for the symbol, not once per removed member.
    expect(symbol.scoreFactors.breakingChanges).toBe(25);
    expect(symbol.risk).not.toBe("critical");
  });
});

/** Regression (#363): a function moved behind a re-export was reported as removed, raising the risk to high. */
describe("ReviewGateAnalyzer - re-exported declaration", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OLD_HELPERS = "export function check(target: string): boolean { return target.length > 0; }\n";
  const MOVED = "export function check(target: string): boolean { return target.length > 0; }\n";

  async function moveCheck(newHelpers: string, moved?: string): Promise<string> {
    const workspace = await createGitWorkspaceWithDiff(OLD_HELPERS, newHelpers, "src/mcp/helpers.ts");
    if (moved !== undefined) {
      await fs.mkdir(path.join(workspace, "src", "shared"), { recursive: true });
      await fs.writeFile(path.join(workspace, "src", "shared", "security.ts"), moved);
    }
    return workspace;
  }

  it.each([
    ['import { check } from "../shared/security";\nexport { check };\n'],
    ['export { check } from "../shared/security.js";\n'],
  ])("scores a moved but still exported function low: %s", async (newHelpers) => {
    const workspace = await moveCheck(newHelpers, MOVED);
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols).toEqual([]);
    expect(result.risk).toBe("low");
    expect(result.limitations.filter((limitation) => limitation.includes("Re-export"))).toEqual([]);
  });

  it("follows a tsconfig path alias found from the changed file", async () => {
    const workspace = await moveCheck('export { check } from "@/shared/security";\n', MOVED);
    await fs.writeFile(
      path.join(workspace, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }),
    );
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols).toEqual([]);
  });

  it("reports a parameter change made while moving the function", async () => {
    const workspace = await moveCheck(
      'export * from "../shared/security";\n',
      "export function check(target: string, root: string): boolean { return target.startsWith(root); }\n",
    );
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0].breakingChanges[0]).toMatchObject({ type: "parameter-added-required", symbolName: "check" });
  });

  it("keeps the removal and lists a limitation when the re-export target is missing", async () => {
    const workspace = await moveCheck('export { check } from "../shared/security";\n');
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0].breakingChanges[0]).toMatchObject({ type: "member-removed", symbolName: "check" });
    expect(result.limitations).toContain(
      "src/mcp/helpers.ts: Re-export of 'check' from '../shared/security' could not be resolved; its removal is unverified.",
    );
  });

  it("loads an unresolvable export * once for every removal behind it", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export function check(a: string): string { return a; }\nexport function scan(a: string): string { return a; }\n",
      'export * from "../shared/missing";\n',
      "src/mcp/helpers.ts",
    );
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols.map((symbol) => symbol.name).sort()).toEqual(["check", "scan"]);
    expect(result.limitations.filter((limitation) => limitation.includes("Re-exports"))).toEqual([
      "src/mcp/helpers.ts: Re-exports from '../shared/missing' could not be resolved; removals behind them are unverified.",
    ]);
  });

  it("reads the re-export target at the head ref, not the working tree", async () => {
    const workspace = await moveCheck('export * from "../shared/security";\n', MOVED);
    execFileSync("git", ["add", "."], { cwd: workspace });
    execFileSync("git", ["commit", "-m", "move"], { cwd: workspace });
    await fs.writeFile(path.join(workspace, "src", "shared", "security.ts"), "export const unrelated = 1;\n");

    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main~1", headRef: "main" });

    expect(result.symbols).toEqual([]);
  });

  it("does not follow a re-export outside the workspace", async () => {
    const workspace = await moveCheck('export * from "../../../outside";\n');
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0].breakingChanges[0].type).toBe("member-removed");
  });
});

/** Commits `base`; applies `head` (null deletes) and stages it, or commits it on branch `b1` when `commit` is set. */
async function workspaceWith(base: Record<string, string>, head: Record<string, string | null>, commit = false): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "review-gate-diff-"));
  temporaryDirectories.push(directory);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory });
  const write = async (files: Record<string, string | null>) => {
    for (const [file, content] of Object.entries(files)) {
      const target = path.join(directory, file);
      if (content === null) await fs.rm(target);
      else {
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, content);
      }
    }
  };
  git("init", "--initial-branch=main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await write(base);
  git("add", ".");
  git("commit", "-m", "base");
  if (commit) git("checkout", "-b", "b1");
  await write(head);
  git("add", "-A");
  if (commit) git("commit", "-m", "head");
  return directory;
}

/** Reference index with no symbol dependents: `referrers` reference every file. */
function referenceIndex(referrers: string[] = []) {
  return {
    getSymbolDependents: async () => [],
    findReferencingFiles: async () => referrers.map((file) => ({ path: file })),
    findFileCycles: async () => ({ cycles: [], limitations: [] }),
  };
}

/** Regression (#444): a symbol moved to another file of the same diff was scored as a breaking removal. */
describe("ReviewGateAnalyzer - symbol moved between changed files", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OLD_API = [
    "export interface Shape { size: number }",
    'export type Kind = "a" | "b";',
    "export class Box { constructor(size: number) {} area(): number { return 1; } }",
    "export function make(kind: Kind): Shape { return { size: kind.length }; }",
    "",
  ].join("\n");
  const NEW_API = 'import type { Kind, Shape } from "./model";\nexport function make(kind: Kind): Shape { return { size: kind.length }; }\n';
  const MODEL = [
    "export interface Shape { size: number }",
    'export type Kind = "a" | "b";',
    "export class Box { constructor(size: number) {} area(): number { return 1; } }",
    "",
  ].join("\n");

  const symbol = (result: Awaited<ReturnType<ReviewGateAnalyzer["analyze"]>>, name: string) =>
    result.symbols.find((candidate) => candidate.name === name);

  it("reports a pure move as a low-risk move, not a removal", async () => {
    const workspace = await workspaceWith(
      { "src/api.ts": OLD_API, "src/use.ts": 'import type { Shape } from "./api";\nexport const s: Shape = { size: 1 };\n' },
      { "src/api.ts": NEW_API, "src/model.ts": MODEL, "src/use.ts": 'import type { Shape } from "./model";\nexport const s: Shape = { size: 1 };\n' },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.risk).toBe("low");
    expect(result.symbols.map((candidate) => candidate.name).sort()).toEqual(["Box.area", "Box.constructor", "Kind", "Shape"]);
    for (const moved of result.symbols) {
      expect(moved).toMatchObject({ filePath: "src/api.ts", score: 5, risk: "low" });
      expect(moved.breakingChanges).toEqual([
        { type: "symbol-moved", symbolName: moved.name, severity: "warning", newValue: "src/model.ts", description: `'${moved.name}' moved to src/model.ts` },
      ]);
      expect(moved.evidence[0]).toEqual({ kind: "moved", detail: `'${moved.name}' moved to src/model.ts` });
    }
    expect(renderReviewMarkdown(result)).toContain("### Moved symbols\n- 'Box.area' moved to src/model.ts");
  });

  it("reports the differences between the old and the new declaration of a moved symbol", async () => {
    const workspace = await workspaceWith(
      { "src/api.ts": "export function make(kind: string): number { return kind.length; }\nexport const other = 1;\n" },
      { "src/api.ts": "export const other = 1;\n", "src/model.ts": "export function make(kind: string, size: number): number { return size; }\n" },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(symbol(result, "make")?.breakingChanges.map((change) => change.type)).toEqual(["parameter-added-required", "symbol-moved"]);
  });

  it("keeps a move breaking while a file still imports the name from the old path", async () => {
    const workspace = await workspaceWith(
      { "src/api.ts": OLD_API, "src/use.ts": 'import type { Kind, Shape } from "./api";\nexport const s: Shape = { size: 1 };\nexport const k: Kind = "a";\n' },
      { "src/api.ts": NEW_API, "src/model.ts": MODEL, "src/use.ts": 'import type { Shape } from "./api";\nimport type { Kind } from "./model";\nexport const s: Shape = { size: 1 };\nexport const k: Kind = "a";\n' },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    const shape = symbol(result, "Shape");
    expect(shape?.breakingChanges.map((change) => change.type)).toEqual(["member-removed", "symbol-moved"]);
    expect(shape?.breakingChanges[1].description).toBe("'Shape' moved to src/model.ts, but 1 file(s) may still reach it through the old module: src/use.ts");
    expect(shape?.consumers).toEqual({ updated: [], covered: [], unverified: ["src/use.ts"] });
    expect(shape?.risk).toBe("high");
    expect(symbol(result, "Kind")?.risk).toBe("low");
  });

  it("finds an unchanged importer through the reference index, with Windows separators", async () => {
    const legacy = 'import type { Shape } from "./api";\nexport const s: Shape = { size: 1 };\n';
    const workspace = await workspaceWith(
      { "src/api.ts": OLD_API, "src/legacy.ts": legacy },
      { "src/api.ts": NEW_API, "src/model.ts": MODEL },
    );
    const windowsPath = path.join(workspace, "src", "legacy.ts").replaceAll("/", "\\");
    const provider = {
      getSymbolDependents: async () => [],
      findReferencingFiles: async (file: string) => (file.endsWith("src/api.ts") ? [{ path: windowsPath }] : []),
    };
    const result = await new ReviewGateAnalyzer(workspace, provider).analyze({ baseRef: "main" });

    expect(symbol(result, "Shape")?.consumers.unverified).toEqual(["src/legacy.ts"]);
    expect(symbol(result, "Kind")?.breakingChanges.map((change) => change.type)).toEqual(["symbol-moved"]);
  });

  it("keeps a plain removal, or a name redeclared with another kind, as a removal", async () => {
    const workspace = await workspaceWith(
      { "src/api.ts": OLD_API },
      { "src/api.ts": NEW_API.replace('import type { Kind, Shape } from "./model";', 'type Kind = string; interface Shape { size: number }'), "src/model.ts": "export const Shape = 1;\n" },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(symbol(result, "Shape")?.breakingChanges).toEqual([
      expect.objectContaining({ type: "member-removed", description: "Interface 'Shape' was removed" }),
    ]);
    expect(result.symbols.flatMap((candidate) => candidate.breakingChanges).some((change) => change.type === "symbol-moved")).toBe(false);
  });

  it("reports a file renamed with git mv as a move of its symbols", async () => {
    const workspace = await workspaceWith({ "src/api.ts": OLD_API }, {});
    execFileSync("git", ["mv", "src/api.ts", "src/model.ts"], { cwd: workspace });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.changedFiles).toEqual(["src/api.ts", "src/model.ts"]);
    expect(result.risk).toBe("low");
    expect(result.symbols.length).toBeGreaterThan(0);
    for (const moved of result.symbols) expect(moved.breakingChanges.map((change) => change.type)).toEqual(["symbol-moved"]);
  });
});

describe("ReviewGateAnalyzer - symbol moved with another type kind", { timeout: GIT_TEST_TIMEOUT }, () => {
  async function moveInfo(oldDeclaration: string, newDeclaration: string) {
    const workspace = await createGitWorkspaceWithDiff(`${oldDeclaration}export const keep = 1;\n`, "export const keep = 1;\n", "src/api.ts");
    await fs.writeFile(path.join(workspace, "src", "model.ts"), newDeclaration);
    execFileSync("git", ["add", "-A"], { cwd: workspace });
    return new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });
  }

  it.each([
    ["export type Info = { size: number };\n", "export interface Info { size: number }\n", "'Info' changed from a type alias to an interface"],
    ["export interface Info { size: number }\n", "export type Info = { size: number };\n", "'Info' changed from an interface to a type alias"],
    [
      "function info() { return { size: 1 }; }\nexport type Info = ReturnType<typeof info>;\n",
      "export interface Info { size: number }\n",
      "'Info' changed from an inferred type alias to an interface; the inferred shape is not compared",
    ],
  ])("reports a same-shape move from %s to %s as a low-risk warning", async (oldDeclaration, newDeclaration, description) => {
    const result = await moveInfo(oldDeclaration, newDeclaration);

    expect(result.risk).toBe("low");
    expect(result.symbols[0].breakingChanges).toEqual([
      expect.objectContaining({ type: "type-alias-changed", severity: "warning", description }),
      expect.objectContaining({ type: "symbol-moved", newValue: "src/model.ts" }),
    ]);
  });

  it("keeps the members an interface loses when it becomes a type alias", async () => {
    const result = await moveInfo("export interface Info { a: number; b: string }\n", "export type Info = { a: number };\n");

    expect(result.symbols[0].breakingChanges.map((change) => [change.type, change.severity])).toEqual([
      ["member-removed", "error"], ["type-alias-changed", "warning"], ["symbol-moved", "warning"],
    ]);
  });

  it.each([
    ["export interface Info { a: number }\n", "export type Info = { a: number } | null;\n", "'Info' changed from an interface to a type alias whose members cannot be compared"],
    ["export type Info = Base & { a: number };\ntype Base = { b: number };\n", "export interface Info { a: number }\n", "'Info' changed from a type alias to an interface whose members cannot be compared"],
  ])("keeps a kind change whose members cannot be compared breaking: %s", async (oldDeclaration, newDeclaration, description) => {
    const result = await moveInfo(oldDeclaration, newDeclaration);

    expect(result.symbols[0].breakingChanges[0]).toMatchObject({ type: "type-alias-changed", severity: "error", description });
  });
});

/** #444 review: a move is reported only when it is proven; anything else keeps the removal. */
describe("ReviewGateAnalyzer - unproven moves stay removals", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OLD_API = "export interface Shape { size: number }\nexport const keep = 1;\n";
  const MODEL = "export interface Shape { size: number }\n";

  async function moveShape(extra: Record<string, string> = {}, staged: Record<string, string> = {}): Promise<string> {
    const workspace = await createGitWorkspaceWithDiff(OLD_API, "export const keep = 1;\n", "src/api.ts");
    for (const [file, content] of Object.entries(extra)) await fs.writeFile(path.join(workspace, file), content);
    if (Object.keys(extra).length > 0) {
      // Into the base commit, so the referrers stay unchanged by the reviewed diff.
      execFileSync("git", ["add", "--", ...Object.keys(extra)], { cwd: workspace });
      execFileSync("git", ["commit", "--amend", "--no-edit", "--", ...Object.keys(extra)], { cwd: workspace });
    }
    for (const [file, content] of Object.entries({ "src/model.ts": MODEL, ...staged })) {
      await fs.writeFile(path.join(workspace, file), content);
    }
    execFileSync("git", ["add", "-A"], { cwd: workspace });
    return workspace;
  }

  const shapeChanges = (result: Awaited<ReturnType<ReviewGateAnalyzer["analyze"]>>) =>
    result.symbols.find((candidate) => candidate.name === "Shape")?.breakingChanges.map((change) => change.type);

  it.each([
    ["default import", 'import api from "./api";\nexport const a = api;\n'],
    ["namespace import", 'import * as api from "./api";\nexport const s: api.Shape = { size: 1 };\n'],
    ["export * barrel", 'export * from "./api";\n'],
    ["export { Shape } barrel", 'export { Shape } from "./api";\n'],
    ["dynamic import", 'export const load = () => import("./api");\n'],
    ["require", 'export const api = require("./api");\n'],
    ["import type", 'export type Api = typeof import("./api");\n'],
    ["import = require", 'import api = require("./api");\nexport { api };\n'],
  ])("keeps the removal breaking for a file reaching the old module through a %s", async (_form, consumer) => {
    const workspace = await moveShape({ "src/use.ts": consumer });
    const index = referenceIndex([path.join(workspace, "src", "use.ts")]);
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });

    expect(shapeChanges(result)).toEqual(["member-removed", "symbol-moved"]);
    expect(result.symbols.find((candidate) => candidate.name === "Shape")?.consumers.unverified).toEqual(["src/use.ts"]);
  });

  it("ignores a file importing other names from the old module", async () => {
    const workspace = await moveShape({ "src/use.ts": 'import { keep } from "./api";\nexport const k = keep;\n' });
    const index = referenceIndex([path.join(workspace, "src", "use.ts")]);
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });

    expect(shapeChanges(result)).toEqual(["symbol-moved"]);
  });

  it("keeps the removal when two changed files newly export the name", async () => {
    const workspace = await moveShape({}, { "src/other.ts": MODEL });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(shapeChanges(result)).toEqual(["member-removed"]);
    expect(result.limitations).toContain(
      "src/api.ts: 'Shape' is newly exported by src/model.ts, src/other.ts; its removal is kept because the move target is ambiguous.",
    );
  });

  it("keeps the removal when no reference index can list the importers", async () => {
    const workspace = await moveShape();
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(shapeChanges(result)).toEqual(["member-removed"]);
    expect(result.limitations).toContain(
      "src/api.ts: 'Shape' looks moved, but its removal is kept because files importing the old module could not be listed (no reference index is configured).",
    );
  });

  it("keeps the removal when the reference index fails", async () => {
    const workspace = await moveShape();
    const index = { getSymbolDependents: async () => [], findReferencingFiles: async () => { throw new Error("boom"); } };
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });

    expect(shapeChanges(result)).toEqual(["member-removed"]);
    expect(result.limitations.some((limitation) => limitation.includes("(reference index failed)"))).toBe(true);
  });
});

describe("ReviewGateAnalyzer - type impact without a dependents provider", { timeout: GIT_TEST_TIMEOUT }, () => {
  it("reports a changed type returned by a factory instead of throwing", async () => {
    const workspace = await createGitWorkspaceWithDiff(
      "export interface Shape { a: number; b: number }\nexport function make(): Shape { return { a: 1, b: 2 }; }\n",
      "export interface Shape { a: number }\nexport function make(): Shape { return { a: 1 }; }\n",
    );
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });

    expect(result.symbols[0]).toMatchObject({ name: "Shape", impactedSymbolCount: 0 });
    expect(result.symbols[0].breakingChanges[0].type).toBe("member-removed");
  });
});

/** Regression (#516): a deleted or moved file was ignored, so importers of the old path went unreported. */
describe("ReviewGateAnalyzer - deleted and renamed files", { timeout: GIT_TEST_TIMEOUT }, () => {
  const LIB = "export function lib(a: number): number { return a + 1; }\n";
  const USER = 'import { lib } from "./lib";\nexport function user1(): number { return lib(1) * 2; }\n';

  const lib = (result: Awaited<ReturnType<ReviewGateAnalyzer["analyze"]>>) => result.symbols.find((symbol) => symbol.name === "lib");

  it("reports a deleted module's export as removed and its importer as unverified", async () => {
    const workspace = await workspaceWith({ "src/lib.ts": LIB, "src/user1.ts": USER }, { "src/lib.ts": null });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.changedFiles).toEqual(["src/lib.ts"]);
    expect(lib(result)).toMatchObject({ filePath: "src/lib.ts", risk: "high" });
    expect(lib(result)?.breakingChanges.map((change) => change.type)).toEqual(["member-removed"]);
    expect(lib(result)?.consumers.unverified).toEqual(["src/user1.ts"]);
    expect(result.risk).toBe("high");
  });

  it("reports the same removal when the head is a committed ref", async () => {
    const workspace = await workspaceWith({ "src/lib.ts": LIB, "src/user1.ts": USER }, { "src/lib.ts": null }, true);
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main", headRef: "b1" });

    expect(lib(result)?.consumers.unverified).toEqual(["src/user1.ts"]);
    expect(result.risk).toBe("high");
  });

  it("lists a deleted module nobody imports as a low-risk removal", async () => {
    const workspace = await workspaceWith({ "src/lib.ts": LIB, "src/user1.ts": "export const one = 1;\n" }, { "src/lib.ts": null });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(lib(result)).toMatchObject({ risk: "low", consumers: { updated: [], covered: [], unverified: [] } });
    expect(lib(result)?.breakingChanges).toHaveLength(1);
    expect(result.limitations).toEqual([]);
  });

  it("matches an importer through an alias, a file extension or a nested folder", async () => {
    const workspace = await workspaceWith(
      { "src/lib.ts": LIB, "src/a.ts": 'import { lib } from "@/lib";\nlib(1);\n', "src/deep/b.ts": 'import { lib } from "../lib.js";\nlib(1);\n', "src/c.ts": 'import { lib } from "./other";\nlib(1);\n' },
      { "src/lib.ts": null },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(lib(result)?.consumers.unverified).toEqual(["src/a.ts", "src/deep/b.ts"]);
  });

  it("keeps a pure rename low-risk once the importer follows it", async () => {
    const workspace = await workspaceWith(
      { "src/lib.ts": LIB, "src/user1.ts": USER },
      { "src/lib.ts": null, "src/lib_new.ts": LIB, "src/user1.ts": USER.replace("./lib", "./lib_new") },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect([...result.changedFiles].sort()).toEqual(["src/lib.ts", "src/lib_new.ts", "src/user1.ts"]);
    expect(lib(result)).toMatchObject({ risk: "low", score: 5 });
    expect(lib(result)?.breakingChanges[0]).toMatchObject({ type: "symbol-moved", newValue: "src/lib_new.ts" });
    expect(result.risk).toBe("low");
  });

  it.each([
    ["a rename", { "src/lib_new.ts": LIB }],
    ["a rename followed by an edit", { "src/lib_new.ts": `${LIB}export const extra = 1;\n` }],
    ["a move to another directory", { "src/core/lib.ts": LIB }],
    ["a rename too different for Git to follow", { "src/lib_new.ts": "export function lib(a: number): number {\n  return a + 1;\n}\n// unrelated\n".repeat(1) }],
  ])("flags %s that leaves the importer on the old path", async (_name, added) => {
    const workspace = await workspaceWith({ "src/lib.ts": LIB, "src/user1.ts": USER }, { "src/lib.ts": null, ...added });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(lib(result)?.consumers.unverified).toEqual(["src/user1.ts"]);
    expect(lib(result)?.breakingChanges.map((change) => change.type)).toEqual(["member-removed", "symbol-moved"]);
    expect(result.risk).toBe("high");
  });

  it("accepts a move to another directory once the importer imports the new path", async () => {
    const workspace = await workspaceWith(
      { "src/lib.ts": LIB, "src/user1.ts": USER },
      { "src/lib.ts": null, "src/core/lib.ts": LIB, "src/user1.ts": USER.replace("./lib", "./core/lib") },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(lib(result)).toMatchObject({ risk: "low", breakingChanges: [{ type: "symbol-moved", newValue: "src/core/lib.ts" }] });
  });

  it("treats a case-only rename like a move", async () => {
    const workspace = await workspaceWith(
      { "src/Lib.ts": LIB, "src/user1.ts": USER.replace("./lib", "./Lib") },
      { "src/Lib.ts": null, "src/lib.ts": LIB, "src/user1.ts": USER },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.risk).toBe("low");
    // A case-sensitive filesystem sees a move; a case-insensitive one reads the new name through the old, so nothing changed.
    for (const symbol of result.symbols) expect(symbol.breakingChanges.map((change) => change.type)).toEqual(["symbol-moved"]);
    expect(lib(result)?.consumers.unverified ?? []).toEqual([]);
  });

  it("does not flag a module rewritten with the same exports", async () => {
    const workspace = await workspaceWith({ "src/lib.ts": LIB, "src/user1.ts": USER }, { "src/lib.ts": `${LIB}\n` });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.symbols).toEqual([]);
    expect(result.risk).toBe("low");
  });

  it.each([
    ["a declaration file, whose name carries `.d`", "src/types.d.ts", "export interface Shape { size: number }\n", 'import type { Shape } from "./types";\nexport const s: Shape = { size: 1 };\n', "Shape"],
    ["a bare package named like the module, failing closed", "src/react.ts", "export function x(): number { return 1; }\n", 'import { x } from "react";\nx();\n', "x"],
  ])("keeps the importer of a deleted module that is %s", async (_name, deleted, source, importer, exported) => {
    const workspace = await workspaceWith({ [deleted]: source, "src/use.ts": importer }, { [deleted]: null });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.symbols.find((symbol) => symbol.name === exported)?.consumers.unverified).toEqual(["src/use.ts"]);
  });

  it("searches the importers of a deleted module once, however many names it exports", async () => {
    const names = ["a", "b", "c", "d"];
    const workspace = await workspaceWith(
      { "src/lib.ts": names.map((name) => `export function ${name}(): number { return 1; }\n`).join(""), "src/use.ts": 'import { a, b, c, d } from "./lib";\nconsole.log(a, b, c, d);\n' },
      { "src/lib.ts": null },
    );
    const analyzer = new ReviewGateAnalyzer(workspace, referenceIndex());
    const search = vi.spyOn(analyzer as unknown as { searchImporters: () => Promise<string[]> }, "searchImporters");
    const result = await analyzer.analyze({ baseRef: "main" });

    expect(search).toHaveBeenCalledTimes(1);
    expect(result.symbols.map((symbol) => symbol.consumers.unverified)).toEqual(names.map(() => ["src/use.ts"]));
  });

  it("ignores a deleted test file nobody imports", async () => {
    const workspace = await workspaceWith(
      { "src/lib.ts": LIB, "tests/lib.test.ts": 'import { lib } from "../src/lib";\nlib(1);\n' },
      { "tests/lib.test.ts": null },
    );
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.symbols).toEqual([]);
    expect(result.limitations).toEqual([]);
  });

  it("reports a deleted barrel that files still import", async () => {
    const barrel = 'export * from "./a";\n';
    const files = { "src/utils/index.ts": barrel, "src/utils/a.ts": "export const a = 1;\n", "src/user.ts": 'import { a } from "./utils";\nconsole.log(a);\n', "src/other.ts": 'import { a } from "./utils/index";\nconsole.log(a);\n' };
    const workspace = await workspaceWith(files, { "src/utils/index.ts": null });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.symbols).toHaveLength(1);
    expect(result.symbols[0]).toMatchObject({ name: "(module)", filePath: "src/utils/index.ts", risk: "high" });
    expect(result.symbols[0].consumers.unverified).toEqual(["src/other.ts", "src/user.ts"]);
  });

  it("reports nothing for a deleted barrel no file imports", async () => {
    const workspace = await workspaceWith({ "src/utils/index.ts": 'export * from "./a";\n', "src/utils/a.ts": "export const a = 1;\n" }, { "src/utils/index.ts": null });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result.symbols).toEqual([]);
    expect(result.limitations).toEqual([]);
  });

  it("neither reports a limitation nor a breaking change for a deleted document", async () => {
    const workspace = await workspaceWith({ "README.md": "# Title\n", "src/lib.ts": LIB }, { "README.md": null });
    const result = await new ReviewGateAnalyzer(workspace, referenceIndex()).analyze({ baseRef: "main" });

    expect(result).toMatchObject({ changedFiles: ["README.md"], symbols: [], isPartial: false, limitations: [] });
  });

  it("reports a limitation instead of silence when the importers of a deleted module cannot be listed", async () => {
    const workspace = await workspaceWith({ "src/lib.ts": LIB, "src/user1.ts": USER }, { "src/lib.ts": null });
    const analyzer = new ReviewGateAnalyzer(workspace, referenceIndex());
    (analyzer as unknown as { grepImporters: () => Promise<string> }).grepImporters = async () => "git grep failed: boom";
    const result = await analyzer.analyze({ baseRef: "main" });

    expect(result.isPartial).toBe(true);
    expect(result.limitations).toEqual(["src/lib.ts: module deleted, but files still importing it could not be listed (git grep failed: boom)."]);
    expect(lib(result)?.risk).toBe("low");
  });
});

/** Regression (#517): an export that leaves the module's export set while its declaration stays was scored `risk low`. */
describe("ReviewGateAnalyzer - dropped export", { timeout: GIT_TEST_TIMEOUT }, () => {
  const USER = 'import { lib } from "./lib";\nexport const used = lib;\n';

  const analyze = async (oldLib: string, newLib: string, importers: string[]) => {
    const workspace = await workspaceWith({ "src/lib.ts": oldLib, "src/user1.ts": USER }, { "src/lib.ts": newLib });
    const dependents = importers.map((file) => ({ sourceSymbolId: `${path.join(workspace, file)}:used` }));
    return new ReviewGateAnalyzer(workspace, { ...referenceIndex(), getSymbolDependents: async () => dependents }).analyze({ baseRef: "main" });
  };

  it.each([
    ["the export keyword", "export function lib(): number { return 1; }\n", "function lib(): number { return 1; }\n", "lib"],
    ["the export keyword of a const", "export const lib = 1;\n", "const lib = 1;\n", "lib"],
    ["the export keyword of a class", "export class lib {}\n", "class lib {}\n", "lib"],
    ["the export keyword of an enum", "export enum lib { A }\n", "enum lib { A }\n", "lib"],
    ["an export list entry", "function lib(): number { return 1; }\nexport { lib };\n", "function lib(): number { return 1; }\n", "lib"],
    ["an export alias renamed", "const a = 1;\nexport { a as lib };\n", "const a = 1;\nexport { a as other };\n", "lib"],
    ["an export alias removed", "const a = 1;\nexport { a as lib };\n", "const a = 1;\n", "lib"],
    ["a default export turned named", "export default function lib(): number { return 1; }\n", "export function lib(): number { return 1; }\n", "default"],
    ["a named export turned default", "export function lib(): number { return 1; }\n", "export default function lib(): number { return 1; }\n", "lib"],
    ["an export =", "const a = 1;\nexport = a;\n", "const a = 1;\n", "export="],
    ["an export * from a barrel", 'export * from "./a";\n', 'export * from "./b";\n', "* from './a'"],
    ["a re-export from a barrel", 'export { lib } from "./a";\nexport { b } from "./b";\n', 'export { b } from "./b";\n', "lib"],
  ])("reports %s as a high-risk removal with its importer", async (_name, oldLib, newLib, name) => {
    const result = await analyze(oldLib, newLib, ["src/user1.ts"]);
    const symbol = result.symbols.find((candidate) => candidate.name === name);

    expect(symbol?.breakingChanges.map((change) => change.type)).toEqual(["member-removed"]);
    expect([...(symbol?.consumers.unverified ?? []), ...(symbol?.consumers.updated ?? [])]).toEqual(["src/user1.ts"]);
    expect(result.risk).toBe("high");
  });

  it("reports a dropped export nobody imports as a low-risk removal", async () => {
    const result = await analyze("export function lib(): number { return 1; }\n", "function lib(): number { return 1; }\n", []);
    const symbol = result.symbols.find((candidate) => candidate.name === "lib");

    expect(symbol).toMatchObject({ risk: "low", consumers: { updated: [], covered: [], unverified: [] } });
    expect(symbol?.breakingChanges).toHaveLength(1);
  });
});

/** Regression (#518): an import cycle the diff creates was reported nowhere unless a changed symbol sat in a symbol-level cycle. */
describe("ReviewGateAnalyzer - import cycles added by the diff", { timeout: GIT_TEST_TIMEOUT }, () => {
  const P = "export function p(): number { return 1; }\n";
  const Q = 'import { p } from "./cyc_p";\nexport function q(): number { return p(); }\n';
  const P_CYCLE = `import { q } from "./cyc_q";\nexport const back = q;\n${P}`;
  const P_TYPE_CYCLE = `import type { q } from "./cyc_q";\nexport type Back = typeof q;\n${P}`;
  const P_DYNAMIC_CYCLE = `export const back = () => import("./cyc_q");\n${P}`;
  const lines = (...rows: string[]) => `${rows.join("\n")}\n`;
  /** Index that answers every evidence query, so the only limitations are the file-cycle ones. */
  const completeIndex = () => ({ ...referenceIndex(), getSymbolGraph: async () => ({ symbols: [], dependencies: [] }), findUnusedSymbols: async () => [] });

  /** The provider of review-pr: the head graph from the workspace imports, the base graph from a copy of the base ref. */
  const cycleIndex = (workspace: string, extensionPath?: string) =>
    createSpiderDependentsProvider({ ...completeIndex(), analyze: treeAnalyzer(workspace, extensionPath) } as never, workspace, extensionPath);

  async function review(base: Record<string, string>, head: Record<string, string | null>, options: { extensionPath?: string; provider?: boolean; headRef?: string } = {}) {
    const workspace = await workspaceWith(base, head, options.headRef !== undefined);
    const index = options.provider === false ? { ...completeIndex(), findFileCycles: undefined } : cycleIndex(workspace, options.extensionPath);
    return new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main", headRef: options.headRef });
  }

  it.each([
    ["two files", { "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_CYCLE }, ["src/cyc_p.ts", "src/cyc_q.ts"]],
    ["two files through a type-only import", { "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_TYPE_CYCLE }, ["src/cyc_p.ts", "src/cyc_q.ts"]],
    ["two files through a dynamic import()", { "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_DYNAMIC_CYCLE }, ["src/cyc_p.ts", "src/cyc_q.ts"]],
    ["three files", {
      "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n', "src/b.ts": 'import { c } from "./c";\nexport const b = c;\n', "src/c.ts": "export const c = 1;\n",
    }, { "src/c.ts": 'import { a } from "./a";\nexport const c = a;\n' }, ["src/a.ts", "src/b.ts", "src/c.ts"]],
    ["a file importing itself", { "src/a.ts": "export const a = 1;\n" }, { "src/a.ts": 'import { a } from "./a";\nexport const b = a;\n' }, ["src/a.ts"]],
    ["two files through a barrel index.ts", {
      "src/lib/index.ts": 'export * from "./a";\n', "src/lib/a.ts": "export const a = 1;\n", "src/lib/b.ts": 'import { a } from "./index";\nexport const b = a;\n',
    }, { "src/lib/a.ts": 'import { b } from "./b";\nexport const a = b;\n' }, ["src/lib/a.ts", "src/lib/b.ts", "src/lib/index.ts"]],
    ["a new file closing the cycle", {
      "src/a.ts": 'import { b } from "./b";\nexport const a = b;\n', "src/b.ts": "export const b = 1;\n",
    }, { "src/b.ts": 'import { c } from "./c";\nexport const b = c;\n', "src/c.ts": 'import { a } from "./a";\nexport const c = a;\n' }, ["src/a.ts", "src/b.ts", "src/c.ts"]],
  ])("reports a cycle between %s", async (_name, base, head, files) => {
    const result = await review(base, head);

    expect(result.cycles).toEqual([expect.objectContaining({ classification: "introduced", files })]);
    expect(result.isPartial).toBe(false);
  });

  it.each([
    ["a cycle the diff touches without changing it", { "src/cyc_p.ts": P_CYCLE, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": `${P_CYCLE}// touched\n`, "src/cyc_q.ts": `${Q}// touched\n` }],
    ["a cycle the diff removes", { "src/cyc_p.ts": P_CYCLE, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P }],
    ["a cycle broken by a deleted file", { "src/cyc_p.ts": P_CYCLE, "src/cyc_q.ts": Q }, { "src/cyc_q.ts": null }],
    ["an import that closes no cycle", { "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_q.ts": `${Q}// touched\n` }],
  ])("reports no cycle for %s", async (_name, base, head) => {
    const result = await review(base, head);

    expect(result.cycles).toEqual([]);
    expect(result.isPartial).toBe(false);
  });

  it("scores the changed symbols of a file in the new cycle, with the removed parameter of the issue's third variant", async () => {
    const result = await review({ "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, {
      "src/cyc_p.ts": 'import { q } from "./cyc_q";\nexport const back = q;\nexport function p(x: number): number { return x; }\n',
    });
    const symbol = result.symbols.find((candidate) => candidate.name === "p");

    expect(result.cycles).toHaveLength(1);
    expect(symbol?.scoreFactors.cycles).toBeGreaterThan(0);
    expect(symbol?.cycleEvidence).toEqual(["p"]);
    expect(symbol?.evidence.map((item) => item.kind)).toContain("cycle");
  });

  it("reports an aggravated cycle when the diff pulls another file into an existing one", async () => {
    const result = await review({ "src/cyc_p.ts": P_CYCLE, "src/cyc_q.ts": Q, "src/r.ts": 'import { back } from "./cyc_p";\nexport const r = back;\n' }, {
      "src/cyc_p.ts": `import { r } from "./r";\nexport const viaR = r;\n${P_CYCLE}`,
    });

    expect(result.cycles).toEqual([expect.objectContaining({ classification: "aggravated", files: ["src/cyc_p.ts", "src/cyc_q.ts", "src/r.ts"] })]);
  });

  it("states that cycle evidence is unavailable instead of reporting no cycle when no provider reads the base", async () => {
    const result = await review({ "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_CYCLE }, { provider: false });

    expect(result.cycles).toEqual([]);
    expect(result.isPartial).toBe(true);
    expect(result.limitations).toContain("Import-cycle evidence unavailable: file-cycle provider is not configured.");
  });

  it("states that cycle evidence is unavailable when the base cannot be read", async () => {
    const workspace = await workspaceWith({ "src/cyc_p.ts": P }, { "src/cyc_p.ts": P_CYCLE });
    const failing = { ...completeIndex(), findFileCycles: async () => { throw new Error("boom"); } };
    const result = await new ReviewGateAnalyzer(workspace, failing).analyze({ baseRef: "main" });

    expect(result.cycles).toEqual([]);
    expect(result.limitations).toEqual(["Import-cycle evidence unavailable: the dependency graph could not be compared with the base ref."]);
  });

  it("reports a limitation of the trees both checks read once, and keeps each check's own", async () => {
    const workspace = await workspaceWith({ "src/cyc_p.ts": P }, { "src/cyc_p.ts": P_CYCLE });
    await fs.writeFile(path.join(workspace, "graphit.architecture.json"), "{}");
    const shared = "Import graph at main: 1 file(s) could not be analyzed.";
    const result = await new ReviewGateAnalyzer(workspace, {
      ...completeIndex(),
      findFileCycles: async () => ({ cycles: [], limitations: [shared] }),
      reviewArchitecture: async () => ({ limitations: [shared, "Architecture only."] }),
    }).analyze({ baseRef: "main" });

    expect(result.limitations).toEqual([shared, "Architecture only."]);
  });

  it("does not look for cycles when the caller reports them itself", async () => {
    const workspace = await workspaceWith({ "src/cyc_p.ts": P }, { "src/cyc_p.ts": P_CYCLE });
    const findFileCycles = vi.fn();
    const result = await new ReviewGateAnalyzer(workspace, { ...completeIndex(), findFileCycles }).analyze({ baseRef: "main", fileCycles: false });

    expect(findFileCycles).not.toHaveBeenCalled();
    expect(result.limitations).toEqual([]);
  });

  it("reads the cycles of an explicit head ref from its commit, not from the checked-out tree", async () => {
    const result = await review({ "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_CYCLE }, { headRef: "b1" });
    expect(result.cycles).toEqual([expect.objectContaining({ classification: "introduced", files: ["src/cyc_p.ts", "src/cyc_q.ts"] })]);
    expect(result.isPartial).toBe(false);

    // The cycle is committed on b1 only: back on main, the working tree has none, yet b1 still reports it.
    const workspace = await workspaceWith({ "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_CYCLE }, true);
    execFileSync("git", ["checkout", "main"], { cwd: workspace, stdio: "ignore" });
    const fromMain = await new ReviewGateAnalyzer(workspace, cycleIndex(workspace)).analyze({ baseRef: "main", headRef: "b1" });
    expect(fromMain.cycles).toEqual([expect.objectContaining({ files: ["src/cyc_p.ts", "src/cyc_q.ts"], changedFiles: ["src/cyc_p.ts"] })]);
  });

  it("finds a cycle that spans more than 200 files without any file budget, and the review is complete (#603)", { timeout: 120_000 }, async () => {
    const count = 250;
    const name = (index: number) => `src/chain/f${String(index).padStart(3, "0")}.ts`;
    const link = (index: number) => `import { v${index + 1} } from "./f${String(index + 1).padStart(3, "0")}";\nexport const v${index} = v${index + 1};\n`;
    const base = Object.fromEntries(Array.from({ length: count }, (_, index) => [name(index), index === count - 1 ? `export const v${index} = 1;\n` : link(index)]));
    const result = await review(base, { [name(count - 1)]: `import { v0 } from "./f000";\nexport const v${count - 1} = v0;\n` });

    expect(result.cycles).toHaveLength(1);
    expect(result.cycles[0]).toMatchObject({ classification: "introduced", changedFiles: [name(count - 1)] });
    expect(result.cycles[0].files).toHaveLength(count);
    expect(result.limitations).toEqual([]);
    expect(result.isPartial).toBe(false);
  });

  it("classifies by the whole graphs: changed-file paths with Windows separators, untouched cycles left out", () => {
    const edge = (source: string, target: string) => ({ source, target });
    const base = [edge("src/a.ts", "src/b.ts"), edge("src/b.ts", "src/a.ts"), edge("src/x.ts", "src/y.ts"), edge("src/y.ts", "src/x.ts")];
    const head = [...base, edge("src/b.ts", "src/c.ts"), edge("src/c.ts", "src/a.ts"), edge("src/p.ts", "src/q.ts"), edge("src/q.ts", "src/p.ts")];

    expect(addedFileCycles(head, base, [String.raw`src\c.ts`, "src/q.ts", "src/x.ts"])).toEqual([
      { classification: "aggravated", files: ["src/a.ts", "src/b.ts", "src/c.ts"], changedFiles: ["src/c.ts"] },
      { classification: "introduced", files: ["src/p.ts", "src/q.ts"], changedFiles: ["src/q.ts"] },
    ]);
    expect(addedFileCycles(head, base, [])).toEqual([]);
    // A Rust `mod` pair closes no cycle, even with a use edge of the same pair.
    const mod = [edge("src/lib.rs", "src/m.rs"), { ...edge("src/lib.rs", "src/m.rs"), relationType: "containment" }, edge("src/m.rs", "src/lib.rs")];
    expect(addedFileCycles(mod, [], ["src/m.rs"])).toEqual([]);
  });

  it("reports the cycles in the markdown rendering", async () => {
    const result = await review({ "src/cyc_p.ts": P, "src/cyc_q.ts": Q }, { "src/cyc_p.ts": P_CYCLE });

    expect(renderReviewMarkdown(result)).toContain("### Import cycles\n- introduced: src/cyc_p.ts <-> src/cyc_q.ts");
    expect(renderReviewMarkdown({ ...result, cycles: [] })).not.toContain("Import cycles");
  });

  it.each([
    ["Go", { "go.mod": "module example.com/m\n\ngo 1.21\n", "a/a.go": "package a\n\nfunc A() int { return 1 }\n", "b/b.go": 'package b\n\nimport "example.com/m/a"\n\nfunc B() int { return a.A() }\n' },
      { "a/a.go": 'package a\n\nimport "example.com/m/b"\n\nfunc A() int { return 1 }\n\nvar _ = b.B\n' }, ["a/a.go", "b/b.go"]],
    ["Java", { "com/x/A.java": "package com.x;\n\npublic class A { }\n", "com/x/b/B.java": "package com.x.b;\n\nimport com.x.A;\n\npublic class B { A a; }\n" },
      { "com/x/A.java": "package com.x;\n\nimport com.x.b.B;\n\npublic class A { B b; }\n" }, ["com/x/A.java", "com/x/b/B.java"]],
    ["C#", { "A/Alpha.cs": "namespace X.A;\n\npublic class Alpha { }\n", "B/Beta.cs": "using X.A;\n\nnamespace X.B;\n\npublic class Beta { Alpha a; }\n" },
      { "A/Alpha.cs": "using X.B;\n\nnamespace X.A;\n\npublic class Alpha { Beta b; }\n" }, ["A/Alpha.cs", "B/Beta.cs"]],
  ])("reports a %s cycle from the whole graphs (#603)", async (_language, base, head, files) => {
    const result = await review(base, head, { extensionPath: process.cwd() });

    expect(result.cycles).toEqual([{ classification: "introduced", files, changedFiles: [files[0]] }]);
  });

  it("reports a Python cycle created by a relative import", async () => {
    const result = await review(
      { "pkg/__init__.py": "", "pkg/a.py": lines("def a(): return 1"), "pkg/b.py": lines("from .a import a", "def b(): return a()") },
      { "pkg/a.py": lines("from .b import b", "def a(): return 1") },
      { extensionPath: process.cwd() },
    );

    expect(result.cycles).toEqual([expect.objectContaining({ classification: "introduced", files: ["pkg/a.py", "pkg/b.py"] })]);
  });
});

/**
 * Reference index over a real workspace: `referrers` maps a workspace-relative file to the files referencing it,
 * returned as absolute paths with Windows separators; `dependents` maps `file:symbol` to dependent symbol ids.
 */
function importIndex(workspace: string, referrers: Record<string, string[]>, dependents: Record<string, string[]> = {}) {
  const absolute = (file: string) => path.join(workspace, file).replaceAll("/", "\\");
  const relative = (file: string) => path.relative(workspace, file).replaceAll("\\", "/");
  return {
    getSymbolDependents: async (file: string, symbol: string) =>
      (dependents[`${relative(file)}:${symbol}`] ?? []).map((id) => ({ sourceSymbolId: path.join(workspace, id) })),
    findReferencingFiles: async (file: string) => (referrers[relative(file)] ?? []).map((referrer) => ({ path: absolute(referrer) })),
    findFileCycles: async () => ({ cycles: [], limitations: [] }),
  };
}

/** Regression (#524): consumers that import a removed name without calling it, and Python modules, were missed. */
describe("ReviewGateAnalyzer - importers of a removed name (#524)", { timeout: GIT_TEST_TIMEOUT }, () => {
  const symbolNamed = (result: Awaited<ReturnType<ReviewGateAnalyzer["analyze"]>>, name: string) =>
    result.symbols.find((candidate) => candidate.name === name);

  it("lists a TS file that imports a renamed function without calling it", async () => {
    const workspace = await workspaceWith(
      {
        "src/lib.ts": "export function fn(a: number): number { return a + 1; }\n",
        "src/user1.ts": 'import { fn } from "./lib";\nexport function u1() { return fn(1) * 2; }\n',
        "src/user2.ts": 'import { fn } from "./lib";\nexport function u2() { return 3; }\n',
      },
      { "src/lib.ts": "export function fnRenamed(a: number): number { return a + 1; }\n" },
      true,
    );
    const index = importIndex(workspace, { "src/lib.ts": ["src/user1.ts", "src/user2.ts"] }, { "src/lib.ts:fn": ["src/user1.ts:u1"] });
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main", headRef: "b1" });

    expect(symbolNamed(result, "fn")?.consumers).toEqual({ updated: [], covered: [], unverified: ["src/user1.ts", "src/user2.ts"] });
  });

  it("lists aliased, type-only and barrel importers, but not an importer the diff already updated", async () => {
    const workspace = await workspaceWith(
      {
        "src/lib.ts": "export interface Shape { size: number }\nexport function fn(): number { return 1; }\n",
        "src/alias.ts": 'import { fn as run } from "./lib";\nexport const r = 1;\n',
        "src/types.ts": 'import type { Shape } from "./lib";\nexport type S = Shape;\n',
        "src/index.ts": 'export * from "./lib";\n',
        "src/app.ts": 'import { fn, type Shape } from "./index";\nexport type A = Shape;\n',
        "src/fixed.ts": 'import { fn } from "./lib";\nexport const f = fn;\n',
      },
      { "src/lib.ts": "export const unrelated = 1;\n", "src/fixed.ts": "export const f = 1;\n" },
    );
    const index = importIndex(workspace, {
      "src/lib.ts": ["src/alias.ts", "src/types.ts", "src/index.ts"],
      "src/index.ts": ["src/app.ts"],
    });
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });

    expect(symbolNamed(result, "fn")?.consumers.unverified).toEqual(["src/alias.ts", "src/app.ts"]);
    expect(symbolNamed(result, "Shape")?.consumers.unverified).toEqual(["src/app.ts", "src/types.ts"]);
    expect(result.limitations.join(" ")).not.toContain("importing");
  });

  it("keeps the removal and reports the gap when importers cannot be listed", async () => {
    const workspace = await workspaceWith(
      { "src/lib.ts": "export function fn(): number { return 1; }\n" },
      { "src/lib.ts": "export const other = 1;\n" },
    );
    const index = { getSymbolDependents: async () => [], findReferencingFiles: async () => { throw new Error("index down"); } };
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });

    expect(symbolNamed(result, "fn")?.breakingChanges.map((change) => change.type)).toEqual(["member-removed"]);
    expect(result.limitations).toContain("src/lib.ts: files importing 'fn' could not all be listed (reference index failed); its consumers may be incomplete.");
  });

  const PY_BASE = {
    "pkg/__init__.py": "from .lib import pfn\n",
    "pkg/lib.py": "def pfn(a):\n    return a + 1\n",
    "pkg/user1.py": "from .lib import pfn\n\ndef u1():\n    return pfn(1) * 2\n",
    "pkg/alias.py": "from .lib import pfn as p\n",
    "app.py": "from pkg import pfn\n",
    "mod.py": "import pkg.lib as m\nm.pfn(1)\n",
  };
  const PY_REFERRERS = {
    "pkg/lib.py": ["pkg/__init__.py", "pkg/user1.py", "pkg/alias.py", "mod.py"],
    "pkg/__init__.py": ["app.py"],
  };

  it("reports a renamed Python function and every file importing it, directly, aliased or through the package", async () => {
    const workspace = await workspaceWith(PY_BASE, { "pkg/lib.py": "def pfn_renamed(a):\n    return a + 1\n" }, true);
    const result = await new ReviewGateAnalyzer(workspace, importIndex(workspace, PY_REFERRERS)).analyze({ baseRef: "main", headRef: "b1" });

    const pfn = symbolNamed(result, "pfn");
    expect(pfn?.breakingChanges).toEqual([expect.objectContaining({ type: "member-removed", description: "Function 'pfn' was removed" })]);
    expect(pfn?.consumers.unverified).toEqual(["app.py", "mod.py", "pkg/__init__.py", "pkg/alias.py", "pkg/user1.py"]);
    expect(result.risk).not.toBe("low");
  });

  it("reports a required parameter added to a Python function, with its calling consumer", async () => {
    const workspace = await workspaceWith(PY_BASE, { "pkg/lib.py": "def pfn(a, b):\n    return a + b\n" }, true);
    const index = importIndex(workspace, PY_REFERRERS, { "pkg/lib.py:pfn": ["pkg/user1.py:u1"] });
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main", headRef: "b1" });

    const pfn = symbolNamed(result, "pfn");
    expect(pfn?.breakingChanges.map((change) => change.type)).toEqual(["parameter-added-required"]);
    expect(pfn?.consumers.unverified).toEqual(["pkg/user1.py"]);
    expect(pfn?.risk).toBe("high");
  });

  it("lists the files still importing a deleted Python module, by relative or absolute name", async () => {
    const workspace = await workspaceWith(
      {
        "pkg/__init__.py": "",
        "pkg/lib.py": "def pfn(a):\n    return a\n",
        "pkg/rel.py": "from .lib import pfn\n",
        "pkg/sub/up.py": "from ..lib import pfn\n",
        "pkg/sibling.py": "from . import lib\n",
        "top.py": "from pkg.lib import pfn\n",
        "other.py": "from pkg.library import pfn\n",
        "app/main.py": "import lib\nimport json\n",
      },
      { "pkg/lib.py": null },
    );
    const result = await new ReviewGateAnalyzer(workspace, importIndex(workspace, {})).analyze({ baseRef: "main" });

    expect(symbolNamed(result, "pfn")?.consumers.unverified).toEqual(["pkg/rel.py", "pkg/sibling.py", "pkg/sub/up.py", "top.py"]);
  });

  it("does not take an absolute import of the same name elsewhere for an importer of a deleted Python module", async () => {
    const workspace = await workspaceWith(
      { "lib/json.py": "def dumps(a):\n    return a\n", "app/main.py": "import json\n", "lib/user.py": "import json\njson.dumps(1)\n" },
      { "lib/json.py": null },
    );
    const result = await new ReviewGateAnalyzer(workspace, importIndex(workspace, {})).analyze({ baseRef: "main" });

    // `lib/user.py` resolves `import json` from its own folder first, as the index does; `app/main.py` cannot reach it.
    expect(symbolNamed(result, "dumps")?.consumers.unverified).toEqual(["lib/user.py"]);
  });

  it("recognizes pytest files as tests and as test candidates", async () => {
    const workspace = await workspaceWith(
      {
        "pkg/lib.py": "def pfn(a):\n    return a\n",
        "pkg/test_lib.py": "from .lib import pfn\n",
        "pkg/user1.py": "from .lib import pfn\n\ndef u1():\n    return pfn(1)\n",
        "pkg/user1_test.py": "from .user1 import u1\n",
      },
      { "pkg/lib.py": "def pfn(a, b):\n    return a\n" },
    );
    const index = importIndex(workspace, { "pkg/user1.py": ["pkg/user1_test.py"] }, { "pkg/lib.py:pfn": ["pkg/user1.py:u1", "pkg/test_lib.py:(file)"] });
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });

    const pfn = symbolNamed(result, "pfn");
    expect(pfn?.testCandidates).toEqual(expect.arrayContaining(["pkg/test_lib.py"]));
    expect(pfn?.consumers.covered).toEqual(["pkg/user1.py"]);
  });
});

/** Regression (#546): a compatible contract change reported no consumer, no test and no exhaustive use. */
describe("ReviewGateAnalyzer - compatible contract changes (#546)", { timeout: GIT_TEST_TIMEOUT }, () => {
  const LANG_BASE = {
    "src/lang.ts": 'export type Lang = "a" | "b";\n',
    "src/use.ts": 'import type { Lang } from "./lang";\nexport const names: Record<Lang, string> = { a: "A", b: "B" };\n',
    "tests/use.test.ts": 'import { names } from "../src/use";\nexport const first = names.a;\n',
  };
  const LANG_INDEX = {
    referrers: { "src/lang.ts": ["src/use.ts"], "src/use.ts": ["tests/use.test.ts"] },
    dependents: { "src/lang.ts:Lang": ["src/use.ts:names"], "src/use.ts:names": ["tests/use.test.ts:first"] },
  };

  it("lists the consumers and tests of a widened union and flags the exhaustive one", async () => {
    const workspace = await workspaceWith(LANG_BASE, { "src/lang.ts": 'export type Lang = "a" | "b" | "c";\n' });
    const index = importIndex(workspace, LANG_INDEX.referrers, LANG_INDEX.dependents);
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });
    const lang = result.symbols.find((symbol) => symbol.name === "Lang");

    expect(lang).toMatchObject({
      impactedSymbolCount: 2,
      consumers: { updated: [], covered: ["src/use.ts"], unverified: [] },
      exhaustiveConsumers: ["src/use.ts"],
      testCandidates: ["tests/use.test.ts"],
      // Residual weight for the change, plus the exhaustive consumer this diff leaves untouched.
      scoreFactors: { breakingChanges: 5, unverifiedConsumers: 5, missingTestCandidate: 0 },
      score: 10,
    });
    expect(lang?.breakingChanges).toEqual([expect.objectContaining({ type: "member-added", severity: "warning" })]);
    expect(lang?.evidence.map((item) => item.detail)).toEqual(expect.arrayContaining([
      expect.stringContaining("1 consumer file(s): 0 updated in this diff, 1 covered by tests, 0 neither; the change is compatible"),
      "1 file(s) may handle every member (switch, Record, mapped type) and likely stop compiling: src/use.ts.",
    ]));
    const markdown = renderReviewMarkdown(result);
    expect(markdown).toContain("### Consumers to check\n- Lang: src/use.ts");
    expect(markdown).toContain("### Compatible change: consumers to re-check\n- Lang: src/use.ts");
  });

  it("charges no exhaustive consumer the diff already updates", async () => {
    const workspace = await workspaceWith(LANG_BASE, {
      "src/lang.ts": 'export type Lang = "a" | "b" | "c";\n',
      "src/use.ts": 'import type { Lang } from "./lang";\nexport const names: Record<Lang, string> = { a: "A", b: "B", c: "C" };\n',
    });
    const index = importIndex(workspace, LANG_INDEX.referrers, LANG_INDEX.dependents);
    const lang = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols.find((symbol) => symbol.name === "Lang");
    expect(lang).toMatchObject({ consumers: { updated: ["src/use.ts"] }, exhaustiveConsumers: ["src/use.ts"], scoreFactors: { breakingChanges: 0, unverifiedConsumers: 0 }, score: 0 });
  });

  it.each([
    ["Record", 'export const n: Record<Lang, number> = { a: 1, b: 2 };', true],
    ["satisfies Record", 'export const n = { a: 1, b: 2 } satisfies Record<Lang, number>;', true],
    ["a namespace-qualified Record", 'import * as t from "./lang";\nexport const n: Partial<Record<t.Lang, number>> = {};', true],
    ["a mapped type", 'export type M = { [K in Lang]: number };', true],
    ["a mapped type with an as clause", 'export type M = { [K in Lang as `x_${K}`]: K };', true],
    ["a switch in a file naming the type", 'export function f(l: Lang): number {\n  switch (l) { case "a": return 1; case "b": return 2; }\n}', true],
    ["Record written in a comment", '// Record<Lang, number>\nexport const x: Lang = "a";', false],
    ["Record written in a string", 'export const s = "Record<Lang, number>";\nexport const x: Lang = "a";', false],
    ["a plain use", 'export function f(l: Lang): Lang { return l; }', false],
    ["a switch in a file not naming the type", 'import { n } from "./other";\nexport function f() { switch (n) { default: return n; } }', false],
    ["a longer name sharing the prefix", 'export const n: Record<Language, number> = {};\nexport type Language = string;', false],
  ])("flags %s as exhaustive: %s", async (_case, consumer, exhaustive) => {
    const workspace = await workspaceWith(
      // A consumer reached through another one need not import the type: such a case writes its own imports.
      { "src/lang.ts": 'export type Lang = "a" | "b";\n', "src/use.ts": consumer.startsWith("import") ? consumer : `import type { Lang } from "./lang";\n${consumer}\n` },
      { "src/lang.ts": 'export type Lang = "a" | "b" | "c";\n' },
    );
    const index = importIndex(workspace, {}, { "src/lang.ts:Lang": ["src/use.ts:n"] });
    const [lang] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(lang.exhaustiveConsumers).toEqual(exhaustive ? ["src/use.ts"] : []);
  });

  it("flags a switch over an enum that gained a member", async () => {
    const workspace = await workspaceWith(
      {
        "src/color.ts": "export enum Color { Red, Green }\n",
        "src/paint.ts": 'import { Color } from "./color";\nexport function hex(c: Color): string {\n  switch (c) { case Color.Red: return "f00"; case Color.Green: return "0f0"; }\n}\n',
      },
      { "src/color.ts": "export enum Color { Red, Green, Blue }\n" },
    );
    const index = importIndex(workspace, {}, { "src/color.ts:Color": ["src/paint.ts:hex"] });
    const [color] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(color).toMatchObject({ name: "Color", exhaustiveConsumers: ["src/paint.ts"], consumers: { unverified: ["src/paint.ts"] }, score: 10 });
  });

  // #958: `Dependency.type` gained "project" | "contains". Every read of the member a scan cannot prove safe is unverified (theo):
  // only builders (a key written, a member assigned) and passers stay out.
  it.each([
    ["a switch on the member", 'export function f(d: Dep): number {\n  switch (d.kind) { case "a": return 1; case "b": return 2; }\n}', true],
    ["a switch on the member with single-quoted cases", "export function f(d: Dep): number {\n  switch (d.kind) { case 'a': return 1; default: return 0; }\n}", true],
    ["a switch on another object's member of that name (cannot be told apart)", 'export function f(d: Dep, m: { kind: "init" }) {\n  switch (m.kind) { case "init": return d; }\n}', true],
    ["a Record keyed by the member", 'export const n: Record<Dep["kind"], number> = { a: 1, b: 2 };', true],
    ["a Record keyed by a union of keys holding the member", 'export const n: Record<Dep["kind" | "other"], number> = { a: 1 };', true],
    ["satisfies a Record keyed by the member", "export const n = { a: 1, b: 2 } satisfies Record<Dep['kind'], number>;", true],
    ["a mapped type over the member", 'export type M = { [K in Dep["kind"]]: number };', true],
    ["a narrower assignment", 'export function f(d: Dep) { const k: "a" | "b" = d.kind; return k; }', true],
    ["a narrower parameter", 'declare function g(k: "a" | "b"): void;\nexport function f(d: Dep) { g(d.kind); }', true],
    ["an if-chain with assertNever", 'declare function assertNever(x: never): never;\nexport function f(d: Dep) { if (d.kind === "a") return 1; if (d.kind === "b") return 2; return assertNever(d.kind); }', true],
    ["a destructured switch", "export function f(d: Dep) { const { kind } = d; switch (kind) { default: return 1; } }", true],
    ["a destructured parameter", "export function f({ kind }: Dep) { return kind; }", true],
    ["a key access", 'export function f(d: Dep) { switch (d["kind"]) { default: return 1; } }', true],
    ["a getter's switch", "const getKind = (d: Dep) => d.kind;\nexport function f(d: Dep) { switch (getKind(d)) { default: return 1; } }", true],
    ["constant cases", 'const A = "a";\nexport function f(d: Dep) { switch (d.kind) { case A: return 1; default: return 0; } }', true],
    ["an optional read", "export function f(d?: Dep) { return d?.kind; }", true],
    ["a ternary read", "export function f(d: Dep, c: boolean) { return c ? d.kind : null; }", true],
    ["a member compared", 'export function f(d: Dep) { return d.kind == "a"; }', true],
    ["a renamed destructuring read", "export function f(d: Dep) { const { kind: k } = d; return k; }", true],
    ["a renamed destructured parameter", "export const f = ({ kind: k }: Dep) => k;", true],
    ["a renamed destructured parameter with a default", "export function f({ other = 1, kind: k = 'a' }: Dep & { other?: number }) { return k; }", true],
    ["a renamed destructured parameter before another parameter", "export const f = ({ kind: k }: Dep, i: number) => k + i;", true],
    ["a renamed destructured parameter of an untyped callback", "export const f = (ds: Dep[]) => ds.map(({ kind: k }, i) => k + i);", true],
    ["a renamed destructuring in a for-of loop", "export function f(ds: Dep[]) { for (const { kind: k } of ds) return k; }", true],
    ["a value passed to a call before another argument", 'declare function g(x: Dep, n: number): void;\nconst k = "a";\ng({ kind: k }, 1);', false],
    ["a value built for the type", 'export const d: Dep = { kind: "a" };', false],
    ["a value built with a variable as the member", 'const k = "a";\nexport const d: Dep = { kind: k };', false],
    ["a value passed to a call with a variable as the member", 'declare function g(x: Dep): void;\nconst k = "a";\ng({ kind: k });', false],
    ["a member assigned", 'export function f(d: Dep) { d.kind = "a"; return d; }', false],
    ["a type literal declaring the key", 'export interface Row { kind?: string; dep: Dep }', false],
    ["a value passed on", "export function f(d: Dep): Dep[] { return [d]; }", false],
    ["a Record keyed by the type itself", "export const n: Record<Dep, number> = new Map() as never;", false],
    ["a switch on another member", "export function f(d: Dep, o: { other: string }) { switch (o.other) { default: return d; } }", false],
    ["the member name only in a comment or a string", 'export function f(d: Dep) { /* d.kind */ return ["kind", d]; }', false],
    ["a member read in a file that receives the type by inference without naming it", 'import { g } from "./other";\nexport function f() { switch (g().kind) { default: return 1; } }', false],
  ])("flags %s as exhaustive for a member whose literals widen: %s", async (_case, consumer, exhaustive) => {
    const workspace = await workspaceWith(
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b"; }\n', "src/use.ts": consumer.startsWith("import") ? consumer : `import type { Dep } from "./dep";\n${consumer}\n` },
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b" | "c"; }\n' },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/use.ts:n"] });
    const [dep] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(dep.breakingChanges).toEqual([expect.objectContaining({ type: "member-added", symbolName: "Dep.kind", severity: "warning" })]);
    expect(dep.exhaustiveConsumers).toEqual(exhaustive ? ["src/use.ts"] : []);
    // No consumer must act on a compatible change: only an untouched reader of the member weighs, 1 (human decision, #958).
    expect(dep.scoreFactors).toMatchObject({ breakingChanges: 5, unverifiedConsumers: exhaustive ? 1 : 0 });
  });

  it("weighs each untouched reader of a widened member 1: 12 readers stay below high (#958)", async () => {
    const names = Array.from({ length: 12 }, (_value, index) => `src/use${index}.ts`);
    const before = { "src/dep.ts": 'export interface Dep { kind: "a" | "b"; }\n' };
    const readers = Object.fromEntries(names.map((name) => [name, 'import type { Dep } from "./dep";\nexport const f = (d: Dep) => d.kind === "a";\n']));
    const workspace = await workspaceWith({ ...before, ...readers }, { "src/dep.ts": 'export interface Dep { kind: "a" | "b" | "c"; }\n' });
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": names.map((name) => `${name}:f`) });
    const [dep] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(dep.exhaustiveConsumers).toHaveLength(12);
    expect(dep.scoreFactors).toMatchObject({ breakingChanges: 5, unverifiedConsumers: 12 });
    expect(dep.score).toBe(17);
    expect(dep.risk).not.toBe("high");
  });

  it("scans every widened member: two members, each with its own reader file, are both counted and named", async () => {
    const dep = (kind: string, type: string) => `export interface Dep { kind: ${kind}; type: ${type}; }\n`;
    const workspace = await workspaceWith(
      {
        "src/dep.ts": dep('"a" | "b"', '"x" | "y"'),
        "src/useKind.ts": 'import type { Dep } from "./dep";\nexport const k = (d: Dep) => d.kind === "a";\n',
        "src/useType.ts": 'import type { Dep } from "./dep";\nexport const t = (d: Dep) => d.type === "x";\n',
        "src/other.ts": 'import type { Dep } from "./dep";\nexport const o = (d: Dep) => [d];\n',
      },
      { "src/dep.ts": dep('"a" | "b" | "c"', '"x" | "y" | "z"') },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/useKind.ts:k", "src/useType.ts:t", "src/other.ts:o"] });
    const [symbol] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(symbol.breakingChanges.filter((change) => change.type === "member-added")).toHaveLength(2);
    expect(symbol.exhaustiveConsumers).toEqual(["src/useKind.ts", "src/useType.ts"]);
    expect(symbol.scoreFactors).toMatchObject({ unverifiedConsumers: 2 });
    expect(symbol.evidence.map((item) => item.detail).join("\n")).toContain("read 'kind', 'type' (switch");
  });

  it("weighs 5 per reader when a whole-type widening (no member) comes with a member widening (#546)", async () => {
    const workspace = await workspaceWith(
      {
        "src/dep.ts": 'export interface Dep { kind: "a" | "b"; }\n',
        "src/use.ts": 'import type { Dep } from "./dep";\nexport const k = (d: Dep) => d.kind === "a";\n',
      },
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b" | "c"; }\n' },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/use.ts:k"] });
    const analyzer = new ReviewGateAnalyzer(workspace, index);
    // No real diff names a member and a whole type for one symbol: add the whole-type change to the member one.
    const signatures = (analyzer as unknown as { signatures: { analyzeBreakingChanges: (...args: unknown[]) => Array<{ breakingChanges: unknown[] }> } }).signatures;
    const real = signatures.analyzeBreakingChanges.bind(signatures);
    signatures.analyzeBreakingChanges = (...args) => real(...args).map((comparison) => ({
      ...comparison,
      breakingChanges: [{ type: "member-added", symbolName: "Dep", description: "Dep gained a member", severity: "warning" }, ...comparison.breakingChanges],
    }));
    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;
    expect(symbol.breakingChanges.map((change) => change.symbolName)).toEqual(["Dep", "Dep.kind"]);
    expect(symbol.exhaustiveConsumers).toEqual(["src/use.ts"]);
    expect(symbol.scoreFactors).toMatchObject({ unverifiedConsumers: 5 });
  });

  // nathan #958: one scan of every consumer per widened member (members x bytes: 148 s at 20,000 x 100 x 100 KB).
  it("scans each consumer once for every widened member: the work does not grow with the member count", async () => {
    const readers = Array.from({ length: 6 }, (_value, index) => `src/use${index}.ts`);
    const work = async (count: number) => {
      const members = Array.from({ length: count }, (_value, index) => `m${index}`);
      const dep = (values: string) => `export interface Dep { ${members.map((member) => `${member}: ${values};`).join(" ")} }\n`;
      const reader = 'import type { Dep } from "./dep";\nexport const f = (d: Dep) => d.m0 === "a";\n';
      const workspace = await workspaceWith(
        { "src/dep.ts": dep('"a" | "b"'), ...Object.fromEntries(readers.map((name) => [name, reader])) },
        { "src/dep.ts": dep('"a" | "b" | "c"') },
      );
      const index = importIndex(workspace, {}, { "src/dep.ts:Dep": readers.map((name) => `${name}:f`) });
      const scans = vi.spyOn(String.prototype, "matchAll");
      try {
        const [symbol] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
        expect(symbol.exhaustiveConsumers).toEqual(readers);
        expect(symbol.scoreFactors).toMatchObject({ unverifiedConsumers: 6 });
        return scans.mock.calls.length;
      } finally {
        scans.mockRestore();
      }
    };
    // 89c7a110 ran one member scan per member and reader: 30 members more added 180 scans.
    expect(await work(40)).toBe(await work(10));
  }, 60_000);

  it("keys the exhaustive-consumer memo by a digest, never the consumer list (6,000 members x 1,000 consumers held 3.7 GB)", async () => {
    const readers = Array.from({ length: 200 }, (_value, index) => `src/a-consumer-with-a-rather-long-file-name-${index}.ts`);
    const reader = 'import type { Dep } from "./dep";\nexport const f = (d: Dep) => d.kind === "a";\n';
    const workspace = await workspaceWith(
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b"; }\n', ...Object.fromEntries(readers.map((name) => [name, reader])) },
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b" | "c"; }\n' },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": readers.map((name) => `${name}:f`) });
    const sets = vi.spyOn(Map.prototype, "set");
    try {
      const [symbol] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
      expect(symbol.exhaustiveConsumers).toHaveLength(200);
      const memoKeys = sets.mock.calls.map(([key]) => key).filter((key): key is string => typeof key === "string" && key.startsWith("Dep\0"));
      expect(memoKeys).toHaveLength(1);
      expect(memoKeys[0]).toMatch(/^Dep\0[0-9a-f]{64}$/);
    } finally {
      sets.mockRestore();
    }
  }, 60_000);

  it("lists the readers of a widened member in code-unit order: an upper-case path before a lower-case one", async () => {
    const reader = 'import type { Dep } from "./dep";\nexport const f = (d: Dep) => d.kind === "a";\n';
    const workspace = await workspaceWith(
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b"; }\n', "src/b.ts": reader, "src/C.ts": reader, "src/a.ts": reader },
      { "src/dep.ts": 'export interface Dep { kind: "a" | "b" | "c"; }\n' },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/b.ts:f", "src/a.ts:f", "src/C.ts:f"] });
    const [symbol] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    // localeCompare puts src/a.ts first.
    expect(symbol.exhaustiveConsumers).toEqual(["src/C.ts", "src/a.ts", "src/b.ts"]);
    expect(symbol.consumers.unverified).toEqual(["src/C.ts", "src/a.ts", "src/b.ts"]);
  });

  it("orders symbols tied on score and file by name in code-unit order: an upper-case name before a lower-case one", async () => {
    const workspace = await workspaceWith(
      { "src/dep.ts": 'export interface alpha { kind: "a"; }\nexport interface Beta { kind: "a"; }\n' },
      { "src/dep.ts": 'export interface alpha { kind: "a" | "b"; }\nexport interface Beta { kind: "a" | "b"; }\n' },
    );
    const { symbols } = await new ReviewGateAnalyzer(workspace, importIndex(workspace, {})).analyze({ baseRef: "main" });
    expect(symbols[0].score).toBe(symbols[1].score);
    // localeCompare puts alpha first.
    expect(symbols.map((symbol) => symbol.name)).toEqual(["Beta", "alpha"]);
  });

  it("counts a file naming the type as a reader of a widened quoted-key member it cannot tokenize", async () => {
    const workspace = await workspaceWith(
      {
        "src/dep.ts": 'export interface Dep { "my-kind": "a" | "b"; }\n',
        "src/use.ts": 'import type { Dep } from "./dep";\nexport const f = (d: Dep) => [d];\n',
        "src/other.ts": 'export const g = (d: { x: 1 }) => d.x;\n',
      },
      { "src/dep.ts": 'export interface Dep { "my-kind": "a" | "b" | "c"; }\n' },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/use.ts:f", "src/other.ts:g"] });
    const [symbol] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(symbol.breakingChanges).toEqual([expect.objectContaining({ type: "member-added", symbolName: 'Dep."my-kind"' })]);
    expect(symbol.exhaustiveConsumers).toEqual(["src/use.ts"]);
    expect(symbol.scoreFactors).toMatchObject({ unverifiedConsumers: 1 });
  });

  it("keeps 5 per untouched consumer that handles every value of a widened union (#546)", async () => {
    const names = Array.from({ length: 3 }, (_value, index) => `src/use${index}.ts`);
    const readers = Object.fromEntries(names.map((name) => [name, 'import type { Lang } from "./lang";\nexport const n: Record<Lang, number> = { a: 1, b: 2 };\n']));
    const workspace = await workspaceWith({ "src/lang.ts": 'export type Lang = "a" | "b";\n', ...readers }, { "src/lang.ts": 'export type Lang = "a" | "b" | "c";\n' });
    const index = importIndex(workspace, {}, { "src/lang.ts:Lang": names.map((name) => `${name}:n`) });
    const [lang] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(lang.scoreFactors).toMatchObject({ unverifiedConsumers: 15 });
  });

  const widenType = async (consumer: string) => {
    const workspace = await workspaceWith(
      { "src/dep.ts": 'export interface Dep { type: "a" | "b"; }\n', "src/use.ts": `import type { Dep } from "./dep";\n${consumer}\n` },
      { "src/dep.ts": 'export interface Dep { type: "a" | "b" | "c"; }\n' },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/use.ts:n"] });
    return (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols[0];
  };

  it("a member named `type`: the keyword (alias, import type, inline type) is no read; a read is, with its own evidence line", async () => {
    const keywords = 'import type { X } from "./x";\nimport { type Y } from "./y";\nexport type Alias = Dep | X | Y;\nexport const d: Dep = { type: "a" };';
    expect((await widenType(keywords)).exhaustiveConsumers).toEqual([]);
    const read = await widenType(`${keywords}\nexport const t = d.type;`);
    expect(read.exhaustiveConsumers).toEqual(["src/use.ts"]);
    expect(read.evidence.map((item) => item.detail)).toContain("1 file(s) read 'type' (switch, if-chain, narrower type, Record): unverified, may stop compiling: src/use.ts. Only files naming the type are counted: a file that receives it by inference, or only under another name (a barrel's export { T as U }, a default import), is not checked, and an imported alias is checked for member reads only, not in a Record, switch or indexed access.");
  });

  // nathan #958: an unclosed `Dep["` before any `]` rescanned the rest of the file per occurrence (quadratic).
  // nathan #958: the case labels were one alternation over every old value, run per `case` (values x cases).
  it("scans case lines against a 20,000-literal member without a pattern that grows with the literals", async () => {
    const literals = Array.from({ length: 20_000 }, (_, index) => `"v${index}"`).join(" | ");
    const workspace = await workspaceWith(
      {
        "src/dep.ts": `export interface Dep { kind: ${literals}; }\n`,
        "src/use.ts": `import type { Dep } from "./dep";\nexport function f(d: Dep) {\n  switch (d.kind) {\n${Array.from({ length: 200 }, (_, index) => `    case "w${index}":`).join("\n")}\n    default: return 0;\n  }\n}\n`,
      },
      { "src/dep.ts": `export interface Dep { kind: ${literals} | "v20000"; }\n` },
    );
    const index = importIndex(workspace, {}, { "src/dep.ts:Dep": ["src/use.ts:n"] });
    // Work counter, not time: one alternation over every old value, run per `case`, made it values x cases. No pattern may carry the values.
    let longest = 0;
    const Real = RegExp;
    vi.stubGlobal("RegExp", new Proxy(Real, { construct: (target, args: [string | RegExp, string?]) => { longest = Math.max(longest, String(args[0]).length); return Reflect.construct(target, args); } }));
    try {
      const [dep] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
      expect(dep.exhaustiveConsumers).toEqual(["src/use.ts"]);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(longest).toBeGreaterThan(0);
    expect(longest).toBeLessThan(2_000);
  }, 180_000);

  it("scans a consumer with 60,000 `Record<Dep['a',` lines without a closing bracket in bounded time", async () => {
    const consumer = Array.from({ length: 60_000 }, () => 'type R = Record<Dep["a", 1>;').join("\n");
    const started = performance.now();
    const symbol = await widenType(consumer);
    const elapsed = performance.now() - started;
    expect(symbol.exhaustiveConsumers).toEqual([]);
    // A pathological-input guard, not a ratio: the linear scan takes about a second, the unbounded form (every `[` rescanning to the end of the file) minutes.
    expect(elapsed).toBeLessThan(30_000);
  }, 300_000);

  it.each([
    ["TypeScript", "src/api.ts", "export function f(a: number): number { return a; }\n", "export function f(a: number, b?: number): number { return a; }\n", "src/use.ts"],
    ["Python", "pkg/api.py", "def f(a):\n    return a\n", "def f(a, b=None):\n    return a\n", "pkg/use.py"],
  ])("lists the consumers of an optional %s parameter to re-check, charging none", async (_language, file, before, after, consumer) => {
    const workspace = await workspaceWith({ [file]: before, [consumer]: "" }, { [file]: after });
    const index = importIndex(workspace, {}, { [`${file}:f`]: [`${consumer}:g`] });
    const [symbol] = (await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" })).symbols;
    expect(symbol).toMatchObject({
      name: "f", breakingChanges: [], consumers: { unverified: [consumer] },
      scoreFactors: { breakingChanges: 5, unverifiedConsumers: 0, missingTestCandidate: 0 }, score: 5,
    });
    expect(symbol.exhaustiveConsumers).toBeUndefined();
  });

  it("walks a pure move's dependents once, at its new file", async () => {
    const workspace = await workspaceWith(
      { "src/a.ts": "export function fn(n: number): number { return n; }\n", "src/use.ts": 'import { fn } from "./a";\nexport const r = fn(1);\n' },
      { "src/a.ts": "export const keep = 1;\n", "src/b.ts": "export function fn(n: number): number { return n; }\n", "src/use.ts": 'import { fn } from "./b";\nexport const r = fn(1);\n' },
    );
    const index = importIndex(workspace, { "src/a.ts": [] }, { "src/b.ts:fn": ["src/use.ts:r"] });
    const walked: string[] = [];
    const getSymbolDependents = index.getSymbolDependents;
    index.getSymbolDependents = async (file: string, symbol: string) => {
      walked.push(`${path.relative(workspace, file).replaceAll("\\", "/")}:${symbol}`);
      return getSymbolDependents(file, symbol);
    };
    const result = await new ReviewGateAnalyzer(workspace, index).analyze({ baseRef: "main" });
    expect(walked.filter((entry) => entry.endsWith(":fn"))).toEqual(["src/b.ts:fn"]);
    expect(result.symbols).toEqual([expect.objectContaining({
      name: "fn", consumers: { updated: ["src/use.ts"], covered: [], unverified: [] }, score: 5,
    })]);
    expect(result.symbols[0].exhaustiveConsumers).toBeUndefined();
  });

  it.each([
    ["with a dependency index", true, "No test file named after src/api.ts, no test depends on 'f' within the walked depth; manual test selection is required."],
    ["without one", false, "No test file named after src/api.ts, test dependents unknown (no dependency index); manual test selection is required."],
  ])("names the test lookups that found nothing, %s", async (_case, provider, detail) => {
    const workspace = await createGitWorkspaceWithDiff("export function f(a: number) { return a; }\n", "export function f(a: string) { return a; }\n");
    const analyzer = new ReviewGateAnalyzer(workspace, provider ? importIndex(workspace, {}) : undefined);
    const [symbol] = (await analyzer.analyze({ baseRef: "main" })).symbols;
    expect(symbol.evidence).toContainEqual({ kind: "test-candidate", detail });
  });
});

/** Regression (#546): an unreadable or oversized file was read as absent, so as added or deleted. */
describe("ReviewGateAnalyzer - unreadable changed files (#546)", { timeout: GIT_TEST_TIMEOUT }, () => {
  const OVERSIZED = `export const big = 1;\n${"// pad\n".repeat(320_000)}`;

  it.each(["base", "head"])("waits for the other read before returning when the %s read fails", async (failedRef) => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const pending = new Promise<string>((resolve) => {
        setTimeout(() => { events.push("read finished"); resolve("export const value = 1;"); }, 10);
      });
      const analyzer = new ReviewGateAnalyzer(os.tmpdir());
      const reads = analyzer as unknown as {
        assertCommit: () => Promise<void>;
        getChangedFiles: () => Promise<string[]>;
        gitShow: () => Promise<string | null>;
        readHeadContent: () => Promise<string | null>;
      };
      vi.spyOn(reads, "assertCommit").mockResolvedValue();
      vi.spyOn(reads, "getChangedFiles").mockResolvedValue(["odd.ts"]);
      vi.spyOn(reads, "gitShow").mockImplementation(() => failedRef === "base" ? Promise.reject(new SpiderError("File is binary.", SpiderErrorCode.PARSE_ERROR)) : pending);
      vi.spyOn(reads, "readHeadContent").mockImplementation(() => failedRef === "head" ? Promise.reject(new SpiderError("File is binary.", SpiderErrorCode.PARSE_ERROR)) : pending);
      const review = analyzer.analyze({ baseRef: "main", fileCycles: false }).then((result) => {
        events.push("review returned");
        return result;
      });

      await vi.runAllTimersAsync();
      const result = await review;
      expect(events).toEqual(["read finished", "review returned"]);
      expect(result.isPartial).toBe(true);
      expect(result.limitations).toContain("Could not compare odd.ts; File is binary.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("names an unknown ref, and a workspace that is not a Git repository, instead of git's raw output", async () => {
    const workspace = await workspaceWith({ "src/api.ts": "export const a = 1;\n" }, { "src/api.ts": "export const a = 2;\n" });
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "nope" }))
      .rejects.toThrow('Unknown Git ref "nope": pass a branch, tag or commit of this repository.');
    await expect(new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main", headRef: "missing-head" }))
      .rejects.toThrow('Unknown Git ref "missing-head"');
    const notARepo = await fs.mkdtemp(path.join(os.tmpdir(), "review-no-git-"));
    await expect(new ReviewGateAnalyzer(notARepo).analyze({ baseRef: "main" }))
      .rejects.toThrow("The workspace is not a Git repository: the review compares two Git refs.");
  });

  it.each([
    ["binary at the head", { "src/odd.ts": "export const odd = 1;\n" }, { "src/odd.ts": "export const odd = 1;\0\n" }, "File is binary."],
    ["oversized at the head", { "src/odd.ts": "export const odd = 1;\n" }, { "src/odd.ts": OVERSIZED }, "File exceeds the 2 MiB size limit."],
    ["oversized at the base", { "src/odd.ts": OVERSIZED }, { "src/odd.ts": "export const odd = 1;\n" }, "File exceeds the 2 MiB size limit."],
  ])("marks a file %s partial and reviews the others", async (_case, base, head, reason) => {
    const workspace = await workspaceWith(
      { ...base, "src/api.ts": "export function f(a: number) { return a; }\n" },
      { ...head, "src/api.ts": "export function f(a: string) { return a; }\n" },
    );
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });
    expect(result.isPartial).toBe(true);
    expect(result.limitations).toContain(`Could not compare src/odd.ts; ${reason}`);
    expect(result.symbols.map((symbol) => `${symbol.filePath}:${symbol.name}`)).toEqual(["src/api.ts:f"]);
  });

  it("reads oversized committed refs as unreadable too, not as absent", async () => {
    const workspace = await workspaceWith({ "src/odd.ts": "export const odd = 1;\n" }, { "src/odd.ts": OVERSIZED }, true);
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main", headRef: "b1" });
    expect(result.limitations).toContain("Could not compare src/odd.ts; File exceeds the 2 MiB size limit.");
  });

  it("does not follow a symbolic link out of the workspace", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "review-gate-outside-"));
    temporaryDirectories.push(outside);
    await fs.writeFile(path.join(outside, "secret.ts"), "export const secret = 1;\n");
    const workspace = await workspaceWith({ "src/link.ts": "export const link = 1;\n" }, {});
    await fs.rm(path.join(workspace, "src", "link.ts"));
    try {
      await fs.symlink(path.join(outside, "secret.ts"), path.join(workspace, "src", "link.ts"));
    } catch {
      return; // Creating a symbolic link needs a privilege Windows runners may lack.
    }
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });
    expect(result.limitations).toContain("Could not compare src/link.ts; File is a symbolic link or resolves outside the workspace.");
    expect(result.symbols).toEqual([]);
  });

  it("still reviews a deleted file as a deletion", async () => {
    const workspace = await workspaceWith({ "src/old.ts": "export function gone() {}\n" }, { "src/old.ts": null });
    const result = await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });
    expect(result.symbols.map((symbol) => symbol.name)).toEqual(["gone"]);
    expect(result.limitations.join(" ")).not.toContain("Could not compare");
  });
});

describe("ReviewGateAnalyzer architecture rules", { timeout: GIT_TEST_TIMEOUT }, () => {
  const degraded = {
    verdict: "degraded" as const, configFile: "graphit.architecture.json", newErrors: 1,
    rules: [{ name: "r", kind: "forbid" as const, severity: "error" as const, newViolations: [{ source: "src/a.ts", target: "src/b.ts", line: 2, from: "a", to: "b", accepted: false }], resolvedViolations: [], unchanged: 0 }],
    unitCycles: { newViolations: [], resolvedViolations: [], unchanged: 0 },
  };
  const provider = (reviewArchitecture: NonNullable<SymbolDependentsProvider["reviewArchitecture"]>): SymbolDependentsProvider =>
    ({ getSymbolDependents: async () => [], reviewArchitecture });

  it("reads the structure without a config at the head or in the diff, and reports no architecture review", async () => {
    const workspace = await createGitWorkspace();
    const structure = { verdict: "unchanged", warnings: [] } as unknown as ArchitectureStructureDiff;
    const reviewArchitecture = vi.fn().mockResolvedValue({ structure, limitations: [] });
    const result = await new ReviewGateAnalyzer(workspace, provider(reviewArchitecture)).analyze({ baseRef: "main" });
    expect(reviewArchitecture).toHaveBeenCalledWith(["src/api.ts"], "main", "HEAD");
    expect(result).not.toHaveProperty("architecture");
    expect(result.structure).toBe(structure);
    // Informational: neither the score nor the markdown (unchanged, no warning) moves.
    expect(result.score).toBe((await new ReviewGateAnalyzer(workspace, provider(vi.fn().mockResolvedValue({ limitations: [] }))).analyze({ baseRef: "main" })).score);
    expect(renderReviewMarkdown(result)).not.toContain("Architecture structure");
  });

  it("stops the review on an invalid rules file at the head, and keeps any other read error a limitation", async () => {
    const workspace = await createGitWorkspace();
    const invalid = vi.fn().mockRejectedValue(new ArchitectureReviewError("HEAD: graphit.architecture.json: $: not valid JSON"));
    await expect(new ReviewGateAnalyzer(workspace, provider(invalid)).analyze({ baseRef: "main" })).rejects.toThrow("HEAD: graphit.architecture.json: $: not valid JSON");
    const other = vi.fn().mockRejectedValue(new Error("boom"));
    const result = await new ReviewGateAnalyzer(workspace, provider(other)).analyze({ baseRef: "main" });
    expect(result.limitations).toContain("Architecture rules unavailable: internal error (Error)");
    expect(result).not.toHaveProperty("structure");
  });

  it("raises the risk on a new error violation and renders the architecture section", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "graphit.architecture.json"), "{}");
    const reviewArchitecture = vi.fn().mockResolvedValue({ review: degraded, limitations: ["partial rules"] });
    const result = await new ReviewGateAnalyzer(workspace, provider(reviewArchitecture)).analyze({ baseRef: "main" });
    expect(reviewArchitecture).toHaveBeenCalledWith(["src/api.ts"], "main", "HEAD");
    expect(result.architecture).toEqual(degraded);
    expect(result.score).toBeGreaterThanOrEqual(50);
    expect(result.risk).toBe("high");
    expect(result.limitations).toContain("partial rules");
    const markdown = renderReviewMarkdown(result);
    expect(markdown).toContain("### Architecture rules: DEGRADED");
    expect(markdown).toContain("- r: src/a.ts:2 -> src/b.ts (a -> b)");
  });

  it("keeps the score of a review whose new violations are only warnings or accepted", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "graphit.architecture.json"), "{}");
    const reviewArchitecture = vi.fn().mockResolvedValue({ review: { ...degraded, newErrors: 0 }, limitations: [] });
    const withRules = await new ReviewGateAnalyzer(workspace, provider(reviewArchitecture)).analyze({ baseRef: "main" });
    const without = await new ReviewGateAnalyzer(workspace, { getSymbolDependents: async () => [] }).analyze({ baseRef: "main" });
    expect(withRules.score).toBe(without.score);
  });

  it("checks the rules of a diff that deletes the config, and reports a failed check as a limitation", async () => {
    const workspace = await createGitWorkspace();
    await fs.writeFile(path.join(workspace, "graphit.architecture.json"), "{}");
    execFileSync("git", ["add", "."], { cwd: workspace });
    execFileSync("git", ["commit", "-m", "rules"], { cwd: workspace });
    await fs.rm(path.join(workspace, "graphit.architecture.json"));
    const reviewArchitecture = vi.fn().mockRejectedValue(new Error("main: broken"));
    const result = await new ReviewGateAnalyzer(workspace, provider(reviewArchitecture)).analyze({ baseRef: "HEAD" });
    expect(reviewArchitecture).toHaveBeenCalledWith(["graphit.architecture.json"], "HEAD", "HEAD");
    expect(result.limitations).toContain("Architecture rules unavailable: internal error (Error)");
    expect(result.isPartial).toBe(true);
  });
});

describe("ReviewGateAnalyzer repeated reviews (#605)", { timeout: GIT_TEST_TIMEOUT }, () => {
  it("compares a file again only when one of its two contents changes, and never shares its result", async () => {
    const workspace = await createGitWorkspace();
    const { SignatureAnalyzer } = await import("../../src/analyzer/SignatureAnalyzer");
    const compare = vi.spyOn(SignatureAnalyzer.prototype, "analyzeBreakingChanges");
    try {
      const cache = new Map();
      const first = await new ReviewGateAnalyzer(workspace, undefined, cache).analyze({ baseRef: "main" });
      first.symbols[0].breakingChanges.length = 0;
      const second = await new ReviewGateAnalyzer(workspace, undefined, cache).analyze({ baseRef: "main" });
      expect(compare).toHaveBeenCalledTimes(1);
      expect(second.symbols.map((symbol) => `${symbol.name}:${symbol.breakingChanges.length}`)).toEqual(["greet:1"]);

      await fs.writeFile(path.join(workspace, "src", "api.ts"), "export function greet(): string { return ''; }\n");
      const edited = await new ReviewGateAnalyzer(workspace, undefined, cache).analyze({ baseRef: "main" });
      expect(compare).toHaveBeenCalledTimes(2);
      expect(edited.symbols[0].breakingChanges.map((change) => change.type)).toContain("parameter-removed");
      expect(cache.size).toBe(2);

      // Without a cache, every review compares again.
      await new ReviewGateAnalyzer(workspace).analyze({ baseRef: "main" });
      expect(compare).toHaveBeenCalledTimes(3);
    } finally { compare.mockRestore(); }
  });

  it("keys a comparison on the normalized path and caches no failed comparison", async () => {
    const workspace = await createGitWorkspace();
    const { SignatureAnalyzer } = await import("../../src/analyzer/SignatureAnalyzer");
    const cache = new Map();
    const analyzer = new ReviewGateAnalyzer(workspace, undefined, cache) as unknown as {
      breakingChanges(file: string, oldContent: string, newContent: string): unknown[];
    };
    const compare = vi.spyOn(SignatureAnalyzer.prototype, "analyzeBreakingChanges");
    try {
      analyzer.breakingChanges(String.raw`C:\repo\src\a.ts`, "export const a = 1;", "export const a = 2;");
      analyzer.breakingChanges("c:/repo/src/a.ts", "export const a = 1;", "export const a = 2;");
      expect(compare).toHaveBeenCalledTimes(1);
      expect(cache.size).toBe(1);

      compare.mockImplementationOnce(() => { throw new Error("parser failed"); });
      expect(() => analyzer.breakingChanges("c:/repo/src/b.ts", "export const b = 1;", "export const b = 2;")).toThrow("parser failed");
      expect(cache.size).toBe(1);
    } finally { compare.mockRestore(); }
  });

  it("drops the least recently used comparison past the cache size", async () => {
    const workspace = await createGitWorkspace();
    // Two Branch Watch reviews at its 2,000-file setting maximum.
    const cache = new Map(Array.from({ length: 4000 }, (_unused, index) => [`stale-${index}`, []]));
    await new ReviewGateAnalyzer(workspace, undefined, cache).analyze({ baseRef: "main" });
    expect(cache.size).toBe(4000);
    expect(cache.has("stale-0")).toBe(false);
    expect(cache.has("stale-1")).toBe(true);
  });

  it("reads no consumer evidence for a file whose signatures did not change", async () => {
    const workspace = await createGitWorkspaceWithDiff("export const value = 1;\n", "// comment\nexport const value = 1;\n");
    const dependents = { getSymbolDependents: vi.fn(async () => []), getSymbolGraph: vi.fn(), findUnusedSymbols: vi.fn() };
    const { SignatureAnalyzer } = await import("../../src/analyzer/SignatureAnalyzer");
    const headExports = vi.spyOn(SignatureAnalyzer.prototype, "exportedDeclarationNames");
    const result = await new ReviewGateAnalyzer(workspace, dependents as unknown as SymbolDependentsProvider).analyze({ baseRef: "main" }).finally(() => headExports.mockRestore());
    // Neither the move targets nor the head exports are parsed without a removal.
    expect(headExports).not.toHaveBeenCalled();
    expect(result.symbols).toEqual([]);
    expect(result.limitations.filter((limitation) => /evidence unavailable for|Unused-export|Cycle evidence/.test(limitation))).toEqual([]);
    expect(dependents.getSymbolGraph).not.toHaveBeenCalled();
    expect(dependents.findUnusedSymbols).not.toHaveBeenCalled();
  });
});
