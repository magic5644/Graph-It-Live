/**
 * Text and markdown views of `graph-it architecture --level units | --folder | --from/--to | --matrix | --coupling`:
 * the tables a human reads, where json/toon carry the full data.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import type { CliOutputFormat } from "../formatter";
import { unitMatrix } from "../../analyzer/architecture/architectureMatrix.js";
import { visibleText } from "../../analyzer/utils/skippedFiles.js";
import { evidenceCell, linksCell, markdownCell, pairsCell, rulesCell } from "../../mcp/markdownViews.js";
import { defuseCommand } from "../../shared/markdownText.js";
import { DOTNET_REFERENCES_CAP, type ArchitectureCoupling, type DotnetProjectInfo, type ArchitectureMatrix, type ArchitectureUnit, type ArchitectureUnits, type CommunityGroupAggregation, type ProjectFileWarning } from "../../shared/architecture-model.js";

type Cell = string | number | null;

export interface ViewTable {
  title: string;
  headers: string[];
  rows: Cell[][];
}

export interface ArchitectureView {
  title: string;
  notes: string[];
  tables: ViewTable[];
}

/** Control and format characters written visibly: a newline then `::error::` must not start a CI command. */
const text = (value: Cell): string => (value === null ? "" : visibleText(String(value)));

function renderTextTable({ title, headers, rows }: ViewTable): string[] {
  if (rows.length === 0) return [`${title}: none`];
  // reduce, not Math.max(...rows): a matrix may have more cells than a call takes arguments.
  const widths = headers.map((header, column) => rows.reduce((width, row) => Math.max(width, text(row[column]).length), header.length));
  const line = (cells: Cell[]) => defuseCommand(cells.map((cell, column) => text(cell).padEnd(widths[column])).join("  ").trimEnd());
  return [`${title}:`, `  ${line(headers)}`, ...rows.map((row) => `  ${line(row)}`)];
}

function renderMarkdownTable({ title, headers, rows }: ViewTable): string[] {
  if (rows.length === 0) return [`### ${title}`, "", "_None._"];
  const line = (cells: Cell[]) => `| ${cells.map((cell) => markdownCell(text(cell))).join(" | ")} |`;
  return [`### ${title}`, "", line(headers), line(headers.map(() => "---")), ...rows.map(line)];
}

export function renderArchitectureView(view: ArchitectureView, format: "text" | "markdown"): string {
  if (format === "markdown") {
    const sections = view.tables.map((table) => renderMarkdownTable(table).join("\n"));
    return [`## ${view.title}`, "", ...view.notes.flatMap((note) => [note, ""]), sections.join("\n\n")].join("\n");
  }
  return [view.title, ...view.notes.map((note) => `  ${note}`), "", ...view.tables.flatMap((table) => [...renderTextTable(table), ""])]
    .join("\n")
    .trimEnd();
}

/** One row per .NET project file the reader skipped or only partly read: never swallowed (#894). */
export function projectWarningsTable(warnings: readonly ProjectFileWarning[]): ViewTable {
  return { title: "Project file warnings", headers: ["File", "Problem"], rows: warnings.map((warning) => [warning.file, warning.reason]) };
}

function exampleOf({ source, target, line }: { source: string; target: string; line?: number }): string {
  return line === undefined ? `${source} -> ${target}` : `${source} -> ${target}:${line}`;
}

/** At most `cap` rows, then one "… N more" row; json and toon stay complete. */
function cappedRows(rows: Cell[][], width: number, cap = DOTNET_REFERENCES_CAP): Cell[][] {
  if (rows.length <= cap) return rows;
  return [...rows.slice(0, cap), [`… ${rows.length - cap} more`, ...Array.from({ length: width - 1 }, () => "")]];
}

/** Package rows of the CLI text and markdown tables; `--format json` lists every one (#896). */
export const DOTNET_PACKAGE_ROWS = 200;
const BUILD_PROPS_NOTE = "Build props above the workspace root are not read.";

const conditionally = (candidates: readonly string[] | undefined): string => (candidates === undefined ? "-" : `conditionally: ${candidates.join(", ")}`);

const frameworksCell = (project: DotnetProjectInfo): string =>
  project.targetFrameworks.length > 0 ? project.targetFrameworks.join(";") : conditionally(project.conditionalValues?.targetFrameworks);

const optionalCell = (project: DotnetProjectInfo, property: "outputType" | "rootNamespace" | "assemblyName"): string =>
  project[property] ?? conditionally(project.conditionalValues?.[property]);

const inheritedCell = (project: DotnetProjectInfo): string => {
  const inherited: Record<string, string> = project.inheritedFrom ?? {};
  return Object.keys(inherited).map((property) => `${property}: ${inherited[property]}`).join("; ") || "-";
};

function versionCell(version: string | undefined, conditional: boolean | undefined): string {
  if (version === undefined) return "-";
  return conditional ? `${version} (conditional)` : version;
}

/** One row per distinct reason (a shared props gives the same one to every project): how many projects, the first three; json lists them all. */
function incompleteRows(projects: readonly DotnetProjectInfo[]): Cell[][] {
  const byReason = new Map<string, string[]>();
  for (const project of projects) for (const reason of project.partial ?? []) byReason.set(reason, [...(byReason.get(reason) ?? []), project.file]);
  return [...byReason].map(([reason, files]): Cell[] => [reason, files.length, files.slice(0, 3).join(", ")]);
}

/** .NET projects, their NuGet packages and the projects whose facts may be incomplete; nothing without a project (#896). */
function dotnetProjectTables(projects: readonly DotnetProjectInfo[] | undefined): ViewTable[] {
  if (projects === undefined || projects.length === 0) return [];
  const packages = projects.flatMap((project) => project.packages.map((pkg): Cell[] => [project.file, pkg.id, versionCell(pkg.version, pkg.conditional), pkg.source, pkg.declaredIn]));
  const partial = incompleteRows(projects);
  return [
    {
      title: ".NET projects",
      headers: ["Project", "Frameworks", "Output type", "Root namespace", "Assembly", "Packages", "Inherited from"],
      rows: projects.map((project) => [
        project.file, frameworksCell(project), optionalCell(project, "outputType"), optionalCell(project, "rootNamespace"), optionalCell(project, "assemblyName"),
        project.packagesTotal ?? project.packages.length, inheritedCell(project),
      ]),
    },
    { title: "NuGet packages", headers: ["Project", "Package", "Version", "Source", "Declared in"], rows: cappedRows(packages, 5, DOTNET_PACKAGE_ROWS) },
    ...(partial.length === 0 ? [] : [{ title: "Incomplete project facts", headers: ["Why", "Projects", "First"], rows: partial }]),
  ];
}

function dotnetProjectNotes(projects: readonly DotnetProjectInfo[] | undefined): string[] {
  if (projects === undefined || projects.length === 0) return [];
  const conditional = projects.some((project) => project.conditionalValues !== undefined || project.packages.some((pkg) => pkg.conditional));
  const packageRows = projects.reduce((sum, project) => sum + project.packages.length, 0);
  return [
    BUILD_PROPS_NOTE,
    ...(conditional ? ["Conditions are never evaluated: conditional packages show (conditional), conditional property values show conditionally: <candidates>."] : []),
    ...(packageRows > DOTNET_PACKAGE_ROWS || projects.some((project) => project.packagesTotal !== undefined) ? ["--format json lists every package."] : []),
  ];
}

function dotnetReferenceTables(findings: ArchitectureUnits["dotnetReferences"]): ViewTable[] {
  if (findings === undefined) return [];
  const tables: ViewTable[] = [];
  if (findings.undeclared.length > 0) {
    tables.push({
      title: "Undeclared project dependencies",
      headers: ["From", "To", "File pairs", "Confidence", "Declared in", "Example"],
      rows: cappedRows(findings.undeclared.map((item) => [item.sourceProject, item.targetProject, item.fileEdgeCount, item.confidence, item.declaredIn, exampleOf(item.example)]), 6),
    });
  }
  if (findings.unused.length > 0) {
    tables.push({ title: "Unused project references (low confidence)", headers: ["From", "To", "Declared in"], rows: cappedRows(findings.unused.map((item) => [item.sourceProject, item.targetProject, item.declaredIn]), 3) });
  }
  return tables;
}

/**
 * toon writes a nested object array as one JSON blob per cell: lists the packages as their own flat
 * section, one row per (project, package), beside the projects without them. json keeps the nesting.
 */
export function toonDotnet<T extends { dotnetProjects?: DotnetProjectInfo[] }>(units: T, format: CliOutputFormat): T | (Omit<T, "dotnetProjects"> & { dotnetProjects: object[]; dotnetPackages: object[] }) {
  if (format !== "toon" || units.dotnetProjects === undefined) return units;
  const dotnetPackages = units.dotnetProjects.flatMap(({ file, packages }) => packages.map((pkg) => ({ project: file, ...pkg })));
  return { ...units, dotnetProjects: units.dotnetProjects.map(({ packages: _packages, ...project }) => project), dotnetPackages };
}

type UnitsLike = Pick<ArchitectureUnits, "units" | "unitEdges" | "layerCount" | "cycles" | "upwardEdges" | "unitsFrom" | "configFile" | "configWarnings" | "rules" | "projectWarnings" | "dotnetReferences" | "dotnetProjects">;

export function unitsView(units: UnitsLike): ArchitectureView {
  // The key is what --from/--to/--focus take; the Name column (package, artifact or module name) shows only when one differs (#774).
  const named = units.units.some((unit) => unit.name !== unit.key);
  const ruled = units.rules !== undefined;
  const unitRules = ruled && units.units.some((unit) => unit.rules !== undefined && unit.rules.length > 0);
  // .NET columns only when the data has them: a workspace with no project file prints what it always did.
  const grouped = units.units.some((unit) => unit.group !== undefined);
  const withOrigin = units.unitEdges.some((edge) => edge.origin !== undefined);
  const withUndeclared = units.unitEdges.some((edge) => edge.undeclaredFileEdgeCount !== undefined);
  const unitRow = (unit: ArchitectureUnit): Cell[] => [
    unit.key, ...(named ? [unit.name] : []), ...(grouped ? [unit.group ?? "-"] : []), unit.layer, unit.role, evidenceCell(unit), unit.fileCount, ...(unitRules ? [rulesCell(unit.rules)] : []),
  ];
  const fromElements = units.unitsFrom === "elements";
  const between = fromElements ? "declared elements" : "detected projects";
  const cycles = unitMatrix(units).cycles.map((cycle) => [cycle.members.join(", ")]);
  return {
    title: fromElements ? `Units: declared elements of ${units.configFile ?? "graphit.architecture.json"}` : "Units: detected projects",
    notes: [
      `${units.units.length} unit(s) in ${units.layerCount} layer(s), 0 = depends on no other unit; ${units.cycles} cycle(s), ${units.upwardEdges} upward edge(s).`,
      "Evidence: declared (roles in the config), else the first evidence of the inferred role (--format json lists every one).",
      "Next: graph-it architecture --level units --from <unit> --to <unit> lists the file pairs of an edge; add --matrix for the matrix.",
      ...dotnetProjectNotes(units.dotnetProjects),
    ],
    tables: [
      ...(units.configWarnings === undefined ? [] : [{ title: "Config warnings", headers: ["Warning"], rows: units.configWarnings.map((warning) => [warning]) }]),
      ...(units.projectWarnings === undefined ? [] : [projectWarningsTable(units.projectWarnings)]),
      {
        title: "Units",
        headers: ["Unit", ...(named ? ["Name"] : []), ...(grouped ? ["Group"] : []), "Layer", "Role", "Evidence", "Files", ...(unitRules ? ["Rules"] : [])],
        rows: units.units.map(unitRow),
      },
      {
        title: "Unit edges",
        headers: ["From", "To", "File pairs", "Kind", ...(withOrigin ? ["Origin"] : []), ...(withUndeclared ? ["Undeclared"] : []), ...(ruled ? ["Rules"] : [])],
        rows: units.unitEdges.map((edge) => [
          edge.from, edge.to, edge.fileEdgeCount, edge.kind, ...(withOrigin ? [edge.origin ?? "observed"] : []), ...(withUndeclared ? [edge.undeclaredFileEdgeCount ?? 0] : []), ...(ruled ? [rulesCell(edge.rules)] : []),
        ]),
      },
      ...dotnetReferenceTables(units.dotnetReferences),
      ...dotnetProjectTables(units.dotnetProjects),
      { title: `Cycles between ${between}`, headers: ["Units"], rows: cycles },
      ...(units.rules === undefined ? [] : [{
        title: "Rules",
        headers: ["Rule", "Kind", "Severity", "Violations", "New"],
        rows: units.rules.map((rule) => [rule.name, rule.kind, rule.severity, rule.violations, rule.newViolations]),
      }]),
    ],
  };
}

export function folderView(folder: string, nestedGroups: number[], groups: CommunityGroupAggregation): ArchitectureView {
  const keyOf = new Map(groups.groups.map((group) => [group.id, group.key]));
  const key = (id: number) => keyOf.get(id) ?? "(unassigned)";
  const nested = nestedGroups.map(key);
  return {
    title: `Folder ${folder}`,
    notes: [
      `${groups.groups.length} group(s), ${groups.totals.files} file(s), ${groups.totals.interGroupEdges} file pair(s) between groups.`,
      ...(nested.length > 0 ? [`Groups with sub-folders: ${nested.join(", ")} (graph-it architecture --folder <key> opens one).`] : []),
    ],
    tables: [
      { title: "Groups", headers: ["Group", "Files", "Internal pairs"], rows: groups.groups.map((group) => [group.key, group.fileCount, group.internalEdgeCount]) },
      {
        title: "Group edges",
        headers: ["From", "To", "File pairs"],
        rows: groups.groupEdges.map((edge) => [key(edge.from), key(edge.to), edge.fileEdgeCount]),
      },
    ],
  };
}

interface EvidenceLike {
  from: { key: string };
  to: { key: string };
  kind?: string;
  origin?: string;
  declaredIn?: string;
  note?: string;
  pairs: Array<{ source: string; target: string }>;
}

export function evidenceView(evidence: EvidenceLike): ArchitectureView {
  const summary = evidence.kind === undefined ? "No file of the first unit imports the second." : `${evidence.pairs.length} file pair(s), kind ${evidence.kind}.`;
  const declared = evidence.origin === undefined ? [] : [`Origin: ${evidence.origin}, declared in ${evidence.declaredIn ?? "an unknown project"}.`];
  return {
    title: `Unit edge ${evidence.from.key} → ${evidence.to.key}`,
    notes: [summary, ...declared, ...(evidence.note === undefined ? [] : [evidence.note])],
    tables: [{ title: "File pairs", headers: ["Source", "Target"], rows: evidence.pairs.map((pair) => [pair.source, pair.target]) }],
  };
}

export function matrixView(level: string, matrix: ArchitectureMatrix): ArchitectureView {
  const label = (row: number) => matrix.rows[row].label;
  const cells = matrix.cells.filter((cell) => cell.row !== cell.column);
  const withOrigin = cells.some((cell) => cell.origin !== undefined);
  return {
    title: `Dependency matrix (${level})`,
    notes: [
      `${matrix.rows.length} row(s), ${cells.length} non-zero cell(s). A cell counts the file pairs where the row imports the column; an upward cell belongs to a cycle.`,
      // Members are row keys; the unassigned group's key is "", its label is not.
      ...matrix.cycles.map((cycle, index) => `Cycle ${index + 1}: ${matrix.rows.slice(cycle.firstRow, cycle.lastRow + 1).map((row) => row.label).join(", ")}.`),
      "Ce = outgoing pairs, Ca = incoming pairs, I = Ce / (Ca + Ce). The whole grid: --format csv.",
    ],
    tables: [
      {
        title: "Rows",
        headers: ["Row", "Ce", "Ca", "I"],
        rows: matrix.rows.map((row) => [row.label, row.outgoingPairs, row.incomingPairs, row.instability]),
      },
      {
        title: "Cells",
        headers: ["Row", "Column", "File pairs", "Upward", ...(withOrigin ? ["Origin"] : [])],
        rows: cells.map((cell) => [label(cell.row), label(cell.column), cell.fileEdgeCount, cell.upward ? "yes" : "", ...(withOrigin ? [cell.origin ?? "observed"] : [])]),
      },
    ],
  };
}

/** Rows per coupling table in text and markdown: the heaviest first, json and toon list every one. */
export const COUPLING_ROWS = 50;

export function couplingView(level: string, coupling: ArchitectureCoupling): ArchitectureView {
  const { coupledPairs, bridgingFiles, formulas } = coupling;
  const cut = coupledPairs.length > COUPLING_ROWS || bridgingFiles.length > COUPLING_ROWS;
  const shown = (total: number) => Math.min(total, COUPLING_ROWS);
  const next = level === "units"
    ? "Next: graph-it architecture --level units --from <a> --to <b> lists every file pair of one direction."
    : "Next: --format json lists up to 3 evidence pairs per item; the MCP tool explore_architecture with from and to lists every file pair of an edge.";
  return {
    title: `Coupling (${level})`,
    notes: [
      `${coupledPairs.length} coupled pair(s), ${bridgingFiles.length} bridging file(s).`,
      ...(cut
        ? [`Showing the first ${shown(coupledPairs.length)} pair(s) and ${shown(bridgingFiles.length)} file(s); --format json or toon lists them all.`]
        : []),
      formulas.coupledPair,
      formulas.bridgingFile,
      next,
    ],
    tables: [
      {
        title: "Most coupled pairs",
        headers: ["A", "B", "A → B", "B → A", "File pairs", "Mutual", "Evidence"],
        rows: coupledPairs.slice(0, COUPLING_ROWS).map((pair) => [pair.aLabel, pair.bLabel, pair.aToB, pair.bToA, pair.fileEdgeCount, pair.mutual ? "yes" : "", pairsCell(pair.evidence)]),
      },
      {
        title: "Bridging files",
        headers: ["File", "Group", "Groups", "File pairs", "Links"],
        rows: bridgingFiles.slice(0, COUPLING_ROWS).map((file) => [file.file, file.groupLabel, file.groupCount, file.fileEdgeCount, linksCell(file.links)]),
      },
    ],
  };
}
