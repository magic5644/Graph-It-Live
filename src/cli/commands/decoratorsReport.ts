/**
 * Text report of graph-it decorators: grouped by file, one line per application, a summary before the rows
 * and the truncation line after them. Every string read from a source file sits in a code span.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import type { CheckDecoratorsResult, CheckedDeclaration, IncompleteDeclaration } from "../../analyzer/callgraph/decoratorCheck";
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

/** C# targets that need a word; the others print as stored (class, method, field, event, assembly, module). */
const TARGET_WORDS: Readonly<Record<string, string>> = { return: "return value" };

/** A named C# argument reads `name = value` (`name: value` for a constructor parameter, as in MCP); positional and TS arguments are the text alone. */
function argumentText(argument: DecoratorApplicationView["arguments"][number]): string {
  if (argument.name === undefined) return argument.text;
  const sign = argument.nameKind === "parameter" ? ":" : " =";
  return `${argument.name}${sign} ${argument.text}`;
}

function applicationLine(view: DecoratorApplicationView): string {
  const args = view.call ? `(${shortened(view.arguments.map(argumentText).join(", "))})` : "";
  const declaration = view.declaration === null ? "" : ` ${code(view.declaration)}`;
  const { identity } = view;
  const reason = identity.reason === null ? "" : ": " + code(identity.reason);
  let origin = "";
  if (identity.module !== null) origin = ` from ${code(identity.module)}`;
  else if (identity.kind !== "imported") origin = ` (${identity.kind}${reason})`;
  if (identity.resolvedType !== undefined) origin += ` as ${code(identity.resolvedType)}`;
  // An imported C# row can carry a caveat ("project scope not checked"): never leave it out of the text.
  if (identity.kind === "imported" && identity.reason !== null) origin += ` (${code(identity.reason)})`;
  const location = `${view.decoratorLocation.line}:${view.decoratorLocation.column}`;
  const decorator = code("@" + identity.spelledAs + args);
  return `  ${location.padEnd(8)} ${decorator}${limitNote(view)}  -> ${TARGET_WORDS[view.target] ?? view.target}${declaration}${origin}`;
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
    `${count(result.total, "decorator application")} (${count(result.returned, "row")} below): TS/JS on classes and methods, C# attributes on every target.`,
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

// ---------------------------------------------------------------------------
// Check mode (#868)
// ---------------------------------------------------------------------------

function qualifiedName(entry: CheckedDeclaration): string {
  return entry.className === null ? entry.name : `${entry.className}.${entry.name}`;
}

function declarationLine(entry: CheckedDeclaration | IncompleteDeclaration): string {
  const name = qualifiedName(entry);
  const decorators = "reason" in entry ? entry.decorators.map((value) => code("@" + value)).join(", ") : "";
  const via = "via" in entry && entry.via !== undefined ? `, via ${code(entry.via)}` : "";
  const detail = decorators === "" ? "" : `: ${decorators}`;
  const reason = "reason" in entry ? `  (${entry.reason}${detail}${via})` : "";
  const location = `${entry.line}:${entry.column}`;
  return `  ${location.padEnd(8)} ${entry.target} ${code(name)}${reason}`;
}

/** Declarations grouped by file in result order. */
function groupedDeclarations(heading: string, entries: (CheckedDeclaration | IncompleteDeclaration)[]): string[] {
  if (entries.length === 0) return [];
  const lines = ["", heading];
  let file: string | null = null;
  for (const entry of entries) {
    if (entry.file !== file) {
      file = entry.file;
      lines.push(code(file));
    }
    lines.push(declarationLine(entry));
  }
  return lines;
}

/**
 * Text report of the check: verdict and counts, the lists that explain a pass (incomplete files, satisfied by
 * class, unused exclusions), the missing then incomplete declarations, and always the "could not be checked" line.
 */
export function renderCheckText(result: CheckDecoratorsResult): string {
  const { counts, incompleteFiles, satisfiedByClass, skippedFiles } = result;
  const skipped = skippedFiles.byExtension.map((entry) => `${entry.extension} ${entry.count}`).join(", ");
  const files = incompleteFiles.first.map((entry) => `${code(entry.path)} (${entry.reason}: ${code(entry.detail)})`).join(", ");
  const filesMore = incompleteFiles.count > incompleteFiles.first.length ? `, and ${incompleteFiles.count - incompleteFiles.first.length} more` : "";
  const byClass = satisfiedByClass.first.map((entry) => `${code(entry.file)}:${entry.line} ${code(qualifiedName(entry))}`).join(", ");
  const byClassMore = satisfiedByClass.count > satisfiedByClass.first.length ? `, and ${satisfiedByClass.count - satisfiedByClass.first.length} more` : "";
  const lines = [
    `${result.status.toUpperCase()}: ${count(counts.missing, "declaration")} missing the decorator, ${counts.checked.toLocaleString("en-US")} checked (satisfied ${counts.satisfied}, satisfied by class ${counts.satisfiedByClass}, incomplete ${counts.incomplete}).`,
    result.csharp ? "Declared members; C# base classes are read inside the workspace only." : "Declared members only, no inheritance.",
    ...(incompleteFiles.count === 0 ? [] : [`Files not checked: ${incompleteFiles.count}: ${files}${filesMore}`]),
    ...(satisfiedByClass.count === 0 ? [] : [`Satisfied by class: ${satisfiedByClass.count}: ${byClass}${byClassMore}`]),
    ...(result.unusedExclusions.length === 0 ? [] : [`Exclusions that matched nothing: ${result.unusedExclusions.map(code).join(", ")}`]),
    ...(skippedFiles.count === 0 ? [] : [`Files of other languages, not checked: ${skippedFiles.count} (${skipped}).`]),
    ...groupedDeclarations(`Missing (${counts.missing}):`, result.missing),
    ...groupedDeclarations(`Incomplete (${counts.incomplete}):`, result.incomplete),
    ...(result.limitations === undefined || result.limitations.length === 0 ? [] : ["", ...result.limitations.map((line) => `Limitation: ${line}`)]),
  ];
  if (result.nextOffset !== null) {
    lines.push("", `Showing ${result.returned.toLocaleString("en-US")} of ${count(result.total, "listed declaration")}. Next: --offset ${result.nextOffset} (or --scope to narrow).`);
  }
  lines.push("", `${count(counts.incomplete, "declaration")} and ${count(incompleteFiles.count, "file")} could not be checked (see incomplete).`);
  return lines.join("\n");
}
