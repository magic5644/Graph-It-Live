/**
 * CLI Command: check-architecture
 *
 * Checks the workspace imports against the rules of graphit.architecture.json, exiting with 1
 * when an error-severity violation is not in the baseline, so it can gate CI.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import { createHash } from "node:crypto";
import { buildArchitectureGraph } from "../../analyzer/architecture/ArchitectureGraphBuilder.js";
import {
  acceptAllViolations,
  ARCHITECTURE_BASELINE_FILE,
  checkWorkspaceArchitecture,
  formatBaseline,
  MAX_BASELINE_BYTES,
  parseBaseline,
  readWorkspaceFile,
  type ArchitectureViolation,
  type WorkspaceArchitectureCheck,
} from "../../analyzer/architecture/architectureRules.js";
import { getDotnetGraph } from "../../analyzer/architecture/dotnetProjects.js";
import { loadWorkspaceUnits } from "../../analyzer/architecture/workspaceUnits.js";
import { workerState } from "../../mcp/shared/state";
import { UNUSED_REFERENCE_NOTE } from "../../shared/architecture-model";
import type { ArchitectureRuleSummary, DotnetReferenceFindings, ProjectFileWarning, UndeclaredReference, UnusedReference } from "../../shared/architecture-model";
import { CliError, ExitCode } from "../errors";
import type { CliOutputFormat } from "../formatter";
import { formatOutput } from "../formatter";
import { readStringOption } from "../options";
import type { CliRuntime } from "../runtime";
import { writeWorkspaceFile } from "../workspaceFiles";
import { renderCheckArchitectureMarkdown, renderCheckArchitectureText } from "./checkArchitectureReport";

/** `<flag> <workspace file>`, or undefined when the flag is absent. */
const readFile = (args: string[], flag: string) => readStringOption(args, flag, "a file of the workspace");

/** The report in the requested format: text and markdown read as a report, the others carry every field. */
function renderCheck(check: WorkspaceArchitectureCheck & { projectWarnings?: ProjectFileWarning[]; dotnetReferences?: DotnetReferenceFindings }, format: CliOutputFormat, verbose: boolean): string {
  if (format === "sarif") return toSarif(check);
  if (format === "text") return renderCheckArchitectureText(check, verbose);
  if (format === "markdown") return renderCheckArchitectureMarkdown(check, verbose);
  return formatOutput(check, format, "check-architecture");
}

const SARIF_LEVEL = { error: "error", warning: "warning", off: "none" } as const;

/** One violation on the importing line; the fingerprint keeps an alert stable when lines move. */
function sarifResult(violation: ArchitectureViolation, ruleIndex: number, reason: string | undefined) {
  return {
    ruleId: violation.rule,
    ruleIndex,
    level: violation.severity,
    message: { text: `${violation.from} imports ${violation.to} (${violation.target}): rule "${violation.rule}"${reason ? ". " + reason : ""}` },
    locations: [{
      physicalLocation: {
        artifactLocation: { uri: violation.source, uriBaseId: "%SRCROOT%" },
        region: { startLine: violation.line ?? 1 },
      },
    }],
    partialFingerprints: {
      architectureViolation: createHash("sha256").update(`${violation.rule}\0${violation.source}\0${violation.target}`).digest("hex"),
    },
  };
}

/** What a SARIF report lists: the rules and the violations of one check. */
type SarifCheck = Pick<WorkspaceArchitectureCheck, "configFile"> & {
  rules: readonly Pick<ArchitectureRuleSummary, "name" | "kind" | "severity" | "reason">[];
  violations: readonly ArchitectureViolation[];
  projectWarnings?: readonly { file: string; reason: string }[];
  dotnetReferences?: DotnetReferenceFindings;
};

const UNDECLARED_RULE = "graph-it/csharp-undeclared-dependency";
const UNUSED_RULE = "graph-it/csharp-unused-project-reference";

/** One undeclared project reference, on the first file pair that proves it (no region when the line is unknown). */
function undeclaredResult(finding: UndeclaredReference) {
  const { source, target, line } = finding.example;
  return {
    ruleId: UNDECLARED_RULE,
    level: "warning",
    message: { text: `${finding.sourceProject} uses ${finding.targetProject} (${plural(finding.fileEdgeCount, "file pair")}, e.g. ${source} -> ${target}) but declares no ProjectReference to it in ${finding.declaredIn} (${finding.confidence} confidence)` },
    locations: [{
      physicalLocation: {
        artifactLocation: { uri: relativeUri(source), uriBaseId: "%SRCROOT%" },
        ...(line === undefined ? {} : { region: { startLine: line } }),
      },
    }],
    partialFingerprints: { architectureViolation: createHash("sha256").update(`${UNDECLARED_RULE}\0${finding.sourceProject}\0${finding.targetProject}`).digest("hex") },
  };
}

/** A declared reference nothing needs: low confidence, so a note on the project file that declares it. */
function unusedResult(finding: UnusedReference) {
  return {
    ruleId: UNUSED_RULE,
    level: "note",
    message: { text: `${finding.sourceProject} references ${finding.targetProject} but no file seems to use it (low confidence)` },
    locations: [{ physicalLocation: { artifactLocation: { uri: relativeUri(finding.declaredIn), uriBaseId: "%SRCROOT%" } } }],
    partialFingerprints: { architectureViolation: createHash("sha256").update(`${UNUSED_RULE}\0${finding.sourceProject}\0${finding.targetProject}`).digest("hex") },
  };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * SARIF 2.1.0 for GitHub code scanning: one result per new violation (baseline ones are
 * accepted), located on the importing line. `tool` names the command that checked.
 */
export function toSarif(check: SarifCheck, tool = "graph-it check-architecture"): string {
  const ruleIndex = new Map(check.rules.map((rule, index) => [rule.name, index]));
  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: tool,
          informationUri: "https://github.com/magic5644/Graph-It-Live",
          rules: [
            ...check.rules.map((rule) => ({
              id: rule.name,
              shortDescription: { text: `${rule.kind} rule "${rule.name}" of ${check.configFile}` },
              ...(rule.reason ? { fullDescription: { text: rule.reason } } : {}),
              defaultConfiguration: { level: SARIF_LEVEL[rule.severity] },
            })),
            ...(check.dotnetReferences?.undeclared.length ? [{
              id: UNDECLARED_RULE,
              shortDescription: { text: "A C# project uses another project it does not reference" },
              defaultConfiguration: { level: "warning" },
            }] : []),
            ...(check.dotnetReferences?.unused.length ? [{
              id: UNUSED_RULE,
              shortDescription: { text: "A C# project references another project no file seems to use" },
              fullDescription: { text: UNUSED_REFERENCE_NOTE },
              defaultConfiguration: { level: "note" },
            }] : []),
          ],
        },
      },
      results: [
        ...check.violations.filter((violation) => violation.new).map((violation) => {
          const index = ruleIndex.get(violation.rule)!;
          return sarifResult(violation, index, check.rules[index].reason);
        }),
        ...(check.dotnetReferences?.undeclared ?? []).map(undeclaredResult),
        ...(check.dotnetReferences?.unused ?? []).map(unusedResult),
      ],
      // Skipped project files are tool notifications, not rule results: code scanning lists them apart.
      ...(check.projectWarnings === undefined ? {} : {
        invocations: [{
          executionSuccessful: true,
          toolExecutionNotifications: check.projectWarnings.map((warning) => ({
            level: "warning",
            message: { text: `${warning.file}: ${warning.reason}` },
            locations: [{ physicalLocation: { artifactLocation: { uri: relativeUri(warning.file) } } }],
          })),
        }],
      }),
    }],
  };
  return JSON.stringify(sarif, null, 2);
}

/** A workspace-relative SARIF uri: encoded, and `./`-prefixed when a colon in the first segment would read as a scheme. */
export function relativeUri(file: string): string {
  const encoded = encodeURI(file).replaceAll("#", "%23").replaceAll("?", "%3F");
  return /^[^/]*:/.test(encoded) ? `./${encoded}` : encoded;
}

/**
 * The .NET findings: project files the reader skipped, references the units cannot draw, undeclared and unused project
 * references. Only a workspace holding a .sln/.slnx/.csproj pays for the unit build (the shared project model answers the
 * guard without a second parse), with the rules' config so elements-mode warnings match graph-it architecture.
 * It also throws (DotnetSolutionError, exit 1) when none of the project files can be drawn: never an empty success.
 */
async function dotnetFindingsOf(graph: Parameters<typeof loadWorkspaceUnits>[0], workspaceRoot: string, options: { config?: string; baseline?: string }) {
  if (!getDotnetGraph(workspaceRoot).found) return {};
  const { units } = await loadWorkspaceUnits(graph, workspaceRoot, options);
  return {
    ...(units.projectWarnings === undefined ? {} : { projectWarnings: units.projectWarnings }),
    ...(units.dotnetReferences === undefined ? {} : { dotnetReferences: units.dotnetReferences }),
  };
}

export async function run(args: string[], runtime: CliRuntime, format: CliOutputFormat): Promise<string> {
  const config = readFile(args, "--config");
  const baseline = readFile(args, "--baseline");
  const updateBaseline = args.includes("--update-baseline");
  const verbose = args.includes("--verbose");
  if (format === "csv") {
    throw new CliError('Format "csv" is only produced by graph-it architecture --matrix.', ExitCode.UNSUPPORTED_FORMAT);
  }

  await runtime.ensureIndexed();
  const { workspaceRoot } = runtime;
  const graph = await runtime.progress.phase("Analyzing architecture", (onProgress) =>
    buildArchitectureGraph(workspaceRoot, (filePath) => workerState.getSpider().analyzeFromIndex(filePath), {
      indexedAt: runtime.loadState()?.lastScanTimestamp,
      onProgress,
    }));

  if (updateBaseline) {
    const check = await checkWorkspaceArchitecture(graph, workspaceRoot, { config, baseline: false });
    const file = baseline ?? ARCHITECTURE_BASELINE_FILE;
    const previousText = await readWorkspaceFile(workspaceRoot, file, MAX_BASELINE_BYTES);
    const previous = previousText === undefined ? [] : parseBaseline(previousText, file);
    await writeWorkspaceFile(workspaceRoot, file, formatBaseline(acceptAllViolations(check, previous)));
    if (format === "text" || format === "markdown") {
      return `Baseline ${file} written: ${check.violations.length} violation(s) accepted.`;
    }
    return formatOutput({ baselineFile: file, violations: check.violations.length, rules: check.rules.map(({ name, violations }) => ({ name, violations })) }, format === "sarif" ? "json" : format, "check-architecture");
  }

  const check = { ...await checkWorkspaceArchitecture(graph, workspaceRoot, { config, baseline }), ...await dotnetFindingsOf(graph, workspaceRoot, { config, baseline }) };
  const output = renderCheck(check, format, verbose);
  if (!check.passed) {
    throw new CliError(
      `${check.totals.newErrors} error violation(s) of the architecture rules not in the baseline`,
      ExitCode.GENERAL_ERROR,
      output,
    );
  }
  return output;
}
