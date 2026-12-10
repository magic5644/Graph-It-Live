/**
 * CLI Command: cycles
 *
 * Lists confirmed dependency cycles that include a target file.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import * as path from 'node:path';
import { normalizePath } from '../../shared/path.js';
import { sanitizeText } from '../../analyzer/diagram/architectureDiagram';
import { workerState } from '../../mcp/shared/state';
import { scopeWarnings } from '../../mcp/shared/helpers';
import { executeCrawlDependencyGraph } from '../../mcp/tools';
import { type UnownedReason, MAX_OWNERS_PER_FILE, MAX_SCOPED_CYCLES, countScopes } from '../../shared/cycleUtils';
import { CliError, ExitCode } from '../errors';
import type { CliOutputFormat } from '../formatter';
import { formatOutput } from '../formatter';
import type { CliRuntime } from '../runtime';
import { parseTargetRef } from '../symbols';

export async function run(
  args: string[],
  runtime: CliRuntime,
  format: CliOutputFormat,
): Promise<string> {
  if (args.length < 1) {
    throw new CliError(
      'Usage: graph-it cycles <file>',
      ExitCode.GENERAL_ERROR,
    );
  }

  await runtime.ensureIndexed();

  const targetFile = parseTargetRef(args[0], runtime.workspaceRoot).filePath;
  const graph = await executeCrawlDependencyGraph({
    entryFile: targetFile,
    maxDepth: 50,
  });

  // Compare normalized forms on both sides: on Windows a raw path and a normalized one differ in separators and drive case.
  const entry = normalizePath(targetFile);
  const keep = (index: number) => graph.circularDependencies[index].some((node) => normalizePath(node) === entry);
  const indices = graph.circularDependencies.flatMap((_, index) => (keep(index) ? [index] : []));
  // Exact even when the crawl lists a bounded number of cycles: the crawl counts them on the raw edges (containment excluded).
  const cycleCount = graph.cyclesTruncated ? (graph.entryCycleCount ?? indices.length) : indices.length;
  const confirmed = indices.map((index) => ({ cycle: graph.circularDependencies[index], kind: graph.cycleKinds[index] }));

  const base = {
    filePath: targetFile,
    relativePath: normalizePath(path.relative(runtime.workspaceRoot, targetFile)),
    cycleCount,
    typeOnlyCycleCount: confirmed.filter(({ kind }) => kind === 'type-only').length,
    confirmedCycles: confirmed.map(({ cycle }) =>
      cycle.map((absPath) => normalizePath(path.relative(runtime.workspaceRoot, absPath))),
    ),
    // Same order as confirmedCycles: `type-only` when every import closing the cycle is type-only (#745).
    cycleKinds: confirmed.map(({ kind }) => kind),
  };
  const truncated = graph.cyclesTruncated ? { cyclesTruncated: true as const } : {};
  const scopes = pickScopes(graph, indices);
  if (scopes) warnUnreadableProjects();
  const result = { ...base, ...truncated, ...scopes };
  if (scopes && format === 'text') return scopedText(result as ScopedResult);

  return formatOutput(result, format, 'cycles');
}

type Scope = 'intra-project' | 'cross-project' | 'unowned';

interface ScopedResult {
  relativePath: string;
  cycleCount: number;
  confirmedCycles: string[][];
  cycleKinds: string[];
  cycleScopes: (Scope | null)[];
  cycleProjects: (string[] | null)[];
  cycleUnownedFiles: (string[] | null)[];
  cycleUnownedReasons: (UnownedReason[] | null)[];
  cycleProjectsTruncated: boolean[];
  intraProjectCycleCount: number;
  crossProjectCycleCount: number;
  cyclesTruncated?: true;
  cycleScopesTruncated?: true;
}

const clean = (names: (string[] | null)[]) => names.map((list) => (list === null ? null : list.map((name) => sanitizeText(name))));

/** Scope fields of the cycles through the target (graph arrays are index-aligned with the cycles); undefined when the workspace has none. */
function pickScopes(graph: Awaited<ReturnType<typeof executeCrawlDependencyGraph>>, indices: number[]) {
  const { cycleScopes } = graph;
  if (!cycleScopes) return undefined;
  const at = <T>(list: T[] | undefined, fallback: T) => indices.map((index) => list?.[index] ?? fallback);
  const scopes = at<Scope | null>(cycleScopes, null);
  const counts = countScopes(scopes);
  return {
    cycleScopes: scopes,
    cycleProjects: clean(at<string[] | null>(graph.cycleProjects, null)),
    cycleUnownedFiles: clean(at<string[] | null>(graph.cycleUnownedFiles, null)),
    cycleUnownedReasons: at<UnownedReason[] | null>(graph.cycleUnownedReasons, null),
    cycleProjectsTruncated: at(graph.cycleProjectsTruncated, false),
    // Over the listed cycles through this file, not the whole crawl.
    intraProjectCycleCount: counts.intra,
    crossProjectCycleCount: counts.cross,
    ...(graph.cycleScopesTruncated ? { cycleScopesTruncated: true as const } : {}),
  };
}

const TEXT_LISTED_NAMES = 5;

const plural = (count: number) => `${count} ${count === 1 ? 'cycle' : 'cycles'}`;

/** One stderr line per .csproj the reader skipped: those files own nothing, so a cycle can read "unowned" because of them. */
function warnUnreadableProjects(): void {
  // Same bounded list as MCP `cycleScopeWarnings`: sanitized, capped, then one `+N more` line.
  for (const line of scopeWarnings(workerState.spider?.getUnreadableProjects() ?? [])) process.stderr.write(`warning: ${line}\n`);
}

const UNOWNED_WORDING: Record<UnownedReason, string> = {
  'no-csproj': 'no .csproj',
  'unreadable-csproj': 'no readable .csproj (one above it was skipped, see warnings)',
  'too-many-owners': `more than ${MAX_OWNERS_PER_FILE} owning projects`,
};

function summaryLine({ cycleCount, cycleScopes, intraProjectCycleCount: intra, crossProjectCycleCount: cross }: ScopedResult): string {
  if (intra === 0 && cross === 0) return plural(cycleCount);
  const intraPart = `${intra} intra-project (legal in C#)`;
  // Never "0 cycles" when only intra-project ones exist.
  if (cross === 0) return `0 cross-project cycles, ${intraPart}`;
  // json counts unowned cycles as cross-project; the text names them apart so the summary matches the lines.
  const unowned = cycleScopes.filter((scope) => scope === 'unowned').length;
  const parts = [
    intra > 0 ? intraPart : '',
    cross > unowned ? `${cross - unowned} cross-project` : '',
    unowned > 0 ? `${unowned} owner unknown` : '',
  ].filter((part) => part !== '');
  return `${plural(cycleCount)}: ${parts.join(', ')}`;
}

/** First names, then `+N more` (or `+more` when the list was already cut upstream). */
function namesText(names: string[], cutUpstream: boolean): string {
  const shown = names.slice(0, TEXT_LISTED_NAMES);
  if (names.length > TEXT_LISTED_NAMES) shown.push(`+${names.length - TEXT_LISTED_NAMES} more`);
  else if (cutUpstream) shown.push('+more');
  return shown.join(', ');
}

function scopeTag(result: ScopedResult, index: number): string {
  const kind = result.cycleKinds[index];
  const scope = result.cycleScopes[index];
  const projects = result.cycleProjects[index] ?? [];
  const list = namesText(projects, result.cycleProjectsTruncated[index]);
  switch (scope) {
    case 'intra-project': return `[${kind}, intra-project: ${list}]`;
    case 'cross-project': return `[${kind}, cross-project: ${list}]`;
    case 'unowned': {
      const reasons = result.cycleUnownedReasons?.[index] ?? [];
      const files = (result.cycleUnownedFiles[index] ?? []).map((file, at) => `${file} (${UNOWNED_WORDING[reasons[at] ?? 'no-csproj']})`);
      return `[${kind}, owner unknown: ${namesText(files, false)}]`;
    }
    default: return `[${kind}]`;
  }
}

function scopedText(result: ScopedResult): string {
  const lines = [`${result.relativePath}: ${summaryLine(result)}`];
  result.confirmedCycles.forEach((cycle, index) => lines.push(`${cycle.map((file) => sanitizeText(file)).join(' -> ')}  ${scopeTag(result, index)}`));
  if (result.cyclesTruncated) lines.push('Note: bounded cycle listing, more cycles exist than are listed.');
  if (result.cycleScopesTruncated) lines.push(`Note: scope computed for the first ${MAX_SCOPED_CYCLES} cycles.`);
  const scored = result.intraProjectCycleCount + result.crossProjectCycleCount;
  // Cycles with no .cs file have no scope by design; only a bounded listing or scoring leaves scored ones out.
  if ((result.cyclesTruncated || result.cycleScopesTruncated) && scored < result.cycleCount) lines.push(`Note: the scope counts cover ${scored} of ${result.cycleCount} cycles.`);
  return lines.join('\n');
}
