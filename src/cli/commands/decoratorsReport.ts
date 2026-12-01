/**
 * Text report of graph-it decorators: grouped by file, one line per application, a summary before the rows
 * and the truncation line after them. Every string read from a source file sits in a code span.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import type { DecoratorApplicationView, FileList, FindDecoratorsResult } from "../../analyzer/callgraph/decoratorQuery";

/**
 * A code span for the terminal: the value is already escaped (invisible characters as \u{XXXX}), so only a
 * backtick could end the span early. No markdown escaping: a backslash in source text stays one backslash.
 */
function code(value: string): string {
  return `\`${value.replaceAll("`", "'")}\``;
}

/** Arguments longer than this are shortened in text only (JSON keeps up to 500 characters each). */
const TEXT_ARGUMENTS = 80;

function count(value: number, one: string, many = `${one}s`): string {
  return `${value.toLocaleString("en-US")} ${value === 1 ? one : many}`;
}

function shortened(value: string): string {
  return value.length > TEXT_ARGUMENTS ? `${value.slice(0, TEXT_ARGUMENTS - 1)}…` : value;
}

/** What a row leaves out: arguments past the 20 read, or a value cut at a limit. */
function limitNote(view: DecoratorApplicationView): string {
  if (view.argumentsTruncated && view.argumentCount !== undefined) {
    return ` (+${view.argumentCount - view.arguments.length} arguments not read)`;
  }
  return view.capped ? " (values cut at a limit)" : "";
}

function applicationLine(view: DecoratorApplicationView): string {
  const args = view.call ? `(${shortened(view.arguments.map((argument) => argument.text).join(", "))})` : "";
  const declaration = view.declaration === null ? "" : ` ${code(view.declaration)}`;
  const { identity } = view;
  const reason = identity.reason === null ? "" : ": " + code(identity.reason);
  let origin = "";
  if (identity.module !== null) origin = ` from ${code(identity.module)}`;
  else if (identity.kind !== "imported") origin = ` (${identity.kind}${reason})`;
  const location = `${view.decoratorLocation.line}:${view.decoratorLocation.column}`;
  const decorator = code("@" + identity.spelledAs + args);
  return `  ${location.padEnd(8)} ${decorator}${limitNote(view)}  -> ${view.target}${declaration}${origin}`;
}

function fileListLine(label: string, list: FileList): string[] {
  if (list.count === 0) return [];
  const shown = list.first.map((entry) => `${code(entry.path)} (${code(entry.reason)})`).join(", ");
  const more = list.count > list.first.length ? `, and ${list.count - list.first.length} more` : "";
  return [`${label}: ${list.count}: ${shown}${more}`];
}

function summaryLines(result: FindDecoratorsResult): string[] {
  const { unsupported, skippedFiles } = result;
  const unsupportedTotal = unsupported.property + unsupported.accessor + unsupported.parameter + unsupported.other;
  const skipped = skippedFiles.byExtension.map((entry) => `${entry.extension} ${entry.count}`).join(", ");
  return [
    `${count(result.total, "decorator application")} on classes and methods (${count(result.returned, "row")} below).`,
    `Not listed: ${count(unsupportedTotal, "decorator")} on other targets (property ${unsupported.property}, accessor ${unsupported.accessor}, parameter ${unsupported.parameter}, other ${unsupported.other}).`,
    ...fileListLine("Incomplete files", result.incompleteFiles),
    ...fileListLine("Files not indexed", result.notIndexedFiles),
    ...(skippedFiles.count === 0 ? [] : [`Files of other languages, not read for decorators: ${skippedFiles.count} (${skipped}).`]),
  ];
}

/** Applications grouped by file in result order (file, line, column). */
function groupedRows(applications: DecoratorApplicationView[]): string[] {
  const lines: string[] = [];
  let file: string | null = null;
  for (const view of applications) {
    if (view.file !== file) {
      file = view.file;
      lines.push("", code(file));
    }
    lines.push(applicationLine(view));
  }
  return lines;
}

export function renderDecoratorsText(result: FindDecoratorsResult): string {
  const lines = [...summaryLines(result), ...groupedRows(result.applications)];
  if (result.nextOffset !== null) {
    lines.push("", `Showing ${result.returned.toLocaleString("en-US")} of ${count(result.total, "application")}. Next: --offset ${result.nextOffset} (or --scope / --decorator to narrow).`);
  }
  return lines.join("\n");
}
