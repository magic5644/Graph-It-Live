/**
 * Human reports of `graph-it check-architecture`: `text` for a terminal, `markdown` for a PR
 * comment. Pure functions of the check result; json, toon and sarif are rendered elsewhere.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 * NO import * as vscode from 'vscode' allowed!
 */

import type { WorkspaceArchitectureCheck } from "../../analyzer/architecture/architectureRules.js";
import { UNUSED_REFERENCE_NOTE, type DotnetReferenceFindings, type ProjectFileWarning, type UndeclaredReference, type UnusedReference } from "../../shared/architecture-model.js";
import { visibleText } from "../../analyzer/utils/skippedFiles.js";
import { DOTNET_REFERENCES_CAP } from "../../mcp/tools/architecture.js";
import { defuseCommand, markdownLiteral } from "../../shared/markdownText.js";
import { normalizePath } from "../../shared/path.js";

/** The check, with the .NET project files the reader skipped (#894): never part of the verdict, always printed. */
type Check = WorkspaceArchitectureCheck & { projectWarnings?: ProjectFileWarning[]; dotnetReferences?: DotnetReferenceFindings };

/** A file (with its import line and target) or a free sentence of the config. */
type Item = { file: string; line?: number; target?: string; rule?: string; typeOnlyCycle?: boolean } | { text: string } | { warning: ProjectFileWarning } | { undeclared: UndeclaredReference } | { unused: UnusedReference };

interface Group {
  /** Rule name: a markdown code span, so config text never renders as markdown. */
  heading?: string;
  severity?: string;
  note?: string;
  items: Item[];
}

interface Section {
  title: string;
  note?: string;
  groups: Group[];
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const status = (check: Check) => (check.passed ? "PASSED" : "FAILED");

function verdict(check: Check): string {
  const baseline = check.baselineFile === undefined ? "no baseline" : `baseline ${check.baselineFile}`;
  return `${plural(check.totals.newErrors, "new error violation")} (config ${check.configFile}, ${baseline})`;
}

function projectWarningCount({ projectWarnings }: Check): string {
  return projectWarnings === undefined || projectWarnings.length === 0 ? "" : `, ${plural(projectWarnings.length, "project file warning")}`;
}

function dotnetCount({ dotnetReferences }: Check): string {
  if (dotnetReferences === undefined) return "";
  return `, ${dotnetReferences.undeclared.length} undeclared, ${dotnetReferences.unused.length} unused`;
}

function summary(check: Check): string[] {
  const { totals } = check;
  const accepted = totals.violations - totals.newViolations;
  const lines = [
    `${plural(totals.files, "file")}, ${totals.unmatchedFiles} unmatched; ${plural(totals.violations, "violation")} (${totals.newViolations} new, ${accepted} accepted): ${plural(totals.errors, "error")}, ${plural(totals.warnings, "warning")}; ${totals.resolved} resolved${projectWarningCount(check)}${dotnetCount(check)}`,
  ];
  // A partial graph may hide violations: the verdict alone would overstate it.
  if (check.context.truncated || check.context.failedFiles > 0) {
    lines.push(`Partial analysis: ${check.context.truncated ? "file limit reached, " : ""}${plural(check.context.failedFiles, "file")} failed to parse`);
  }
  return lines;
}

/** One group per rule with matching violations, in config order. */
function violationGroups(check: Check, isNew: boolean): Group[] {
  return check.rules.flatMap((rule) => {
    const items = check.violations
      .filter((violation) => violation.rule === rule.name && violation.new === isNew)
      .map(({ source, line, target, cycle }) => ({ file: source, line, target, typeOnlyCycle: cycle === "type-only" }));
    return items.length === 0 ? [] : [{ heading: rule.name, severity: rule.severity, note: rule.reason, items }];
  });
}

function acceptedSection(check: Check, verbose: boolean): Section[] {
  const accepted = check.totals.violations - check.totals.newViolations;
  if (accepted === 0) return [];
  const note = `${plural(accepted, "violation")} in the baseline${verbose ? "." : " (--verbose lists them)."}`;
  return [{ title: "Accepted violations", note, groups: verbose ? violationGroups(check, false) : [] }];
}

/** A section listing items, left out when there is none. */
function listSection(title: string, note: string, items: Item[]): Section[] {
  return items.length === 0 ? [] : [{ title, note, groups: [{ items }] }];
}

/** At most DOTNET_REFERENCES_CAP findings, then a "… N more" line (json and toon stay complete). */
function cappedItems(items: Item[]): Item[] {
  if (items.length <= DOTNET_REFERENCES_CAP) return items;
  return [...items.slice(0, DOTNET_REFERENCES_CAP), { text: `… ${items.length - DOTNET_REFERENCES_CAP} more` }];
}

function contextSection(check: Check): Section {
  const items = Object.entries(check.context)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({ text: `${key}: ${String(value)}` }));
  return { title: "Context", groups: [{ items }] };
}

function sections(check: Check, verbose: boolean): Section[] {
  const newGroups = violationGroups(check, true);
  return [
    ...(newGroups.length === 0 ? [] : [{ title: "New violations", groups: newGroups }]),
    ...acceptedSection(check, verbose),
    ...listSection("Resolved violations", "In the baseline but no longer found: run --update-baseline to drop them.",
      check.resolved.map(({ rule, source, target }) => ({ file: source, target, rule }))),
    ...listSection("Unmatched files", "No element selects them: no rule checks them.", check.unmatchedFiles.map((file) => ({ file }))),
    ...listSection("Config warnings", "", check.configWarnings.map((text) => ({ text }))),
    ...listSection("Project file warnings", "Skipped or partly read: warnings never fail the check.",
      (check.projectWarnings ?? []).map((warning) => ({ warning }))),
    ...listSection("Undeclared dependencies", "A project uses another project it does not reference: add the ProjectReference, or stop using it. Never fails the check.",
      cappedItems((check.dotnetReferences?.undeclared ?? []).map((undeclared) => ({ undeclared })))),
    ...listSection("Unused project references", UNUSED_REFERENCE_NOTE,
      cappedItems((check.dotnetReferences?.unused ?? []).map((unused) => ({ unused })))),
    ...(verbose ? [contextSection(check)] : []),
  ];
}

/** One line of config or file text: a line break would end the list item, table row or indent. */
const oneLine = (value: string) => value.replaceAll(/[\r\n]+/g, " ");

const RULE_COLUMNS = ["Rule", "Kind", "Severity", "Violations", "New"];

function ruleRows(check: Check): string[][] {
  return check.rules.map((rule) => [rule.name, rule.kind, rule.severity, String(rule.violations), String(rule.newViolations)]);
}

/** `A -> B: N file pair(s), e.g. src -> dst:line, declared in X.csproj (confidence)`. */
function undeclaredText(finding: UndeclaredReference, path: (value: string) => string): string {
  const { source, target, line } = finding.example;
  const targetAt = line === undefined ? normalizePath(target) : `${normalizePath(target)}:${line}`;
  const example = `${path(normalizePath(source))} → ${path(targetAt)}`;
  return `${path(finding.sourceProject)} → ${path(finding.targetProject)}: ${plural(finding.fileEdgeCount, "file pair")}, e.g. ${example}; add a ProjectReference in ${path(finding.declaredIn)} (${finding.confidence} confidence)`;
}

/** `file:line → target (rule)`, each path through `path` (plain, or a markdown code span). */
function itemText(item: Item, render: (value: string) => string): string {
  // Names come from project files: control characters (ESC, newline) are written visibly, never printed.
  const path = (value: string) => render(visibleText(value));
  if ("warning" in item) return `${path(item.warning.file)}: ${visibleText(item.warning.reason)}`;
  if ("text" in item) return visibleText(item.text);
  if ("undeclared" in item) return undeclaredText(item.undeclared, path);
  if ("unused" in item) return `${path(item.unused.sourceProject)} → ${path(item.unused.targetProject)}: declared in ${path(item.unused.declaredIn)} (${item.unused.confidence} confidence)`;
  const location = path(item.line === undefined ? normalizePath(item.file) : `${normalizePath(item.file)}:${item.line}`);
  const target = item.target === undefined ? "" : ` → ${path(normalizePath(item.target))}`;
  const rule = item.rule === undefined ? "" : ` (${path(item.rule)})`;
  return `${location}${target}${rule}${item.typeOnlyCycle ? " (type-only cycle)" : ""}`;
}

function textTable(rows: string[][]): string[] {
  const all = [RULE_COLUMNS, ...rows];
  const widths = RULE_COLUMNS.map((_, column) => Math.max(...all.map((row) => row[column].length)));
  return all.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd()}`);
}

function textSection(section: Section): string[] {
  const lines = ["", section.title];
  if (section.note) lines.push(`  ${section.note}`);
  for (const group of section.groups) {
    const indent = group.heading === undefined ? "  " : "    ";
    const note = group.note ? `: ${oneLine(group.note)}` : "";
    if (group.heading !== undefined) lines.push(`  ${oneLine(group.heading)} (${group.severity})${note}`);
    lines.push(...group.items.map((item) => defuseCommand(`${indent}${itemText(item, (value) => value)}`)));
  }
  return lines;
}

/** Plain-text report: verdict, rules table, then the violations to act on. */
export function renderCheckArchitectureText(check: Check, verbose = false): string {
  const rows = ruleRows(check);
  return [
    `${status(check)}: ${verdict(check)}`,
    ...summary(check),
    "",
    "Rules",
    ...(rows.length === 0 ? ["  No rules."] : textTable(rows)),
    ...sections(check, verbose).flatMap(textSection),
  ].join("\n");
}

/** Table cell: `|` would split it into two columns. */
const cell = (value: string) => oneLine(value).replaceAll("|", String.raw`\|`);

/** Code span, fenced by one backtick more than the longest run the text holds. */
function code(value: string): string {
  const text = oneLine(value);
  const fence = "`".repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  return fence.length === 1 ? `${fence}${text}${fence}` : `${fence} ${text} ${fence}`;
}

function markdownItem(item: Item): string {
  if ("warning" in item) return `${code(item.warning.file)}: ${markdownLiteral(item.warning.reason)}`;
  return "text" in item ? oneLine(item.text) : itemText(item, code);
}

function markdownSection(section: Section): string[] {
  const lines = ["", `### ${section.title}`];
  if (section.note) lines.push("", oneLine(section.note));
  for (const group of section.groups) {
    if (group.heading !== undefined) lines.push("", `#### ${code(group.heading)} (${group.severity})`);
    if (group.note) lines.push("", oneLine(group.note));
    lines.push("", ...group.items.map((item) => `- ${markdownItem(item)}`));
  }
  return lines;
}

/** GitHub-flavored markdown report for a PR comment: same content as text, no diagram. */
export function renderCheckArchitectureMarkdown(check: Check, verbose = false): string {
  const rows = ruleRows(check);
  return [
    `## Architecture check: ${status(check)}`,
    "",
    `${oneLine(verdict(check))}.`,
    "",
    ...summary(check).map((line) => `${line}.`),
    "",
    ...(rows.length === 0
      ? ["No rules."]
      : [
        `| ${RULE_COLUMNS.join(" | ")} |`,
        "| --- | --- | --- | ---: | ---: |",
        ...rows.map(([name, ...counts]) => `| ${[code(name), ...counts].map(cell).join(" | ")} |`),
      ]),
    ...sections(check, verbose).flatMap(markdownSection),
  ].join("\n");
}
