/**
 * The file-to-file view of the .NET project model (#958): what each project-family file links to and the notes a reader
 * needs beside it. Pure: no file system, every input comes from one `DotnetGraph`.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import type { ProjectNotes } from "../types";
import { byCodeUnit, printable, shown, type ProjectLink } from "./dotnetXml";
import type { DotnetGraph } from "./dotnetProjects";

export interface FileLinks {
  /** Links held by the file, sorted by target (code unit) then kind; compiled `.cs` are not here (CSharpProjects.compileTable). */
  linksOf(file: string): readonly ProjectLink[];
  notesOf(file: string): ProjectNotes;
  /** One comparable string of the file's links and notes: a change means its dependents must be re-read. */
  signature(file: string): string;
  /** Every project-family file the model knows, workspace-relative. */
  files(): readonly string[];
}

const UNIMPORTED = /\.(?:props|targets|projitems|shproj)$/i;
const PROJITEMS = /\.projitems$/i;
const TARGETS = /(?:^|\/)Directory\.Build\.targets$/i;
const NOTHING: readonly ProjectLink[] = [];

/** Explicit and unconditional first: the one link kept for a pair. */
const rank = (link: ProjectLink) => (link.implicit ? 2 : 0) + (link.conditional ? 1 : 0);

/** One link per (from, to) pair, case-insensitive: the best-ranked one. */
function onePerPair(links: readonly ProjectLink[]): Iterable<ProjectLink> {
  const pairs = new Map<string, ProjectLink>();
  for (const link of links) {
    const key = `${link.from.toLowerCase()}\0${link.to.toLowerCase()}`;
    const held = pairs.get(key);
    if (held === undefined || rank(link) < rank(held)) pairs.set(key, link);
  }
  return pairs.values();
}

/** Model warnings split into per-file lists and the run-wide ones (file "."). */
function splitWarnings(warnings: DotnetGraph["warnings"]): { own: Map<string, string[]>; runWide: string[] } {
  const own = new Map<string, string[]>();
  const runWide: string[] = [];
  for (const warning of warnings) {
    if (warning.file === ".") runWide.push(warning.reason);
    else if (own.has(warning.file)) own.get(warning.file)!.push(warning.reason);
    else own.set(warning.file, [warning.reason]);
  }
  return { own, runWide };
}

/** The info lines one held link adds to its file's notes. */
function linkInfo(link: ProjectLink): string[] {
  const info: string[] = [];
  if (link.implicit) info.push(`implicit: ${printable(link.to)}`);
  if (link.implicit && TARGETS.test(link.to)) info.push("Directory.Build.targets above (not read)");
  if (link.conditional) info.push(`conditional import (not evaluated): ${printable(link.to)}`);
  return info;
}

export function createFileLinks(graph: DotnetGraph): FileLinks {
  const byFrom = new Map<string, ProjectLink[]>();
  const incoming = new Set<string>();
  const names = new Map<string, string>();
  const name = (file: string) => {
    if (!names.has(file.toLowerCase())) names.set(file.toLowerCase(), file);
  };
  for (const link of onePerPair(graph.links ?? [])) {
    const from = link.from.toLowerCase();
    const list = byFrom.get(from);
    if (list === undefined) byFrom.set(from, [link]);
    else list.push(link);
    name(link.from);
    if (!link.missing) {
      incoming.add(link.to.toLowerCase());
      if (graph.known?.has(link.to.toLowerCase())) name(link.to);
    }
  }
  for (const list of byFrom.values()) list.sort((left, right) => byCodeUnit(left.to, right.to) || byCodeUnit(left.kind, right.kind));
  for (const project of graph.projects) name(project.file);
  for (const item of graph.shared ?? []) name(item.file);
  for (const file of graph.linkNotes?.keys() ?? []) name(file);

  const { own, runWide } = splitWarnings(graph.warnings);
  const incomplete = new Set(graph.projects.filter((project) => project.incomplete).map((project) => project.file.toLowerCase()));

  const linksOf = (file: string) => byFrom.get(file.toLowerCase()) ?? NOTHING;
  const notesOf = (file: string): ProjectNotes => {
    const lower = file.toLowerCase();
    const extra = graph.linkNotes?.get(names.get(lower) ?? file);
    // `cleaned` keys warnings by `shown(file)`.
    const problems = [...(own.get(shown(file)) ?? []), ...runWide, ...(extra?.problems ?? [])];
    // Only when the 500-warning cut dropped the project's own reason: a missing reference already says why.
    if (incomplete.has(lower) && !own.has(shown(file))) problems.push("project links incomplete (run limit); see graph-it summary");
    const info = linksOf(file).flatMap(linkInfo);
    if (UNIMPORTED.test(file) && !incoming.has(lower)) info.push("imported by no project or solution");
    if (PROJITEMS.test(file)) info.push("its files are listed under each importing project");
    info.push(...(extra?.info ?? []));
    return { problems, info };
  };
  return {
    linksOf,
    notesOf,
    signature: (file) => JSON.stringify([linksOf(file), notesOf(file)]),
    files: () => [...names.values()].toSorted(byCodeUnit),
  };
}
