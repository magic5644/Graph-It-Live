/**
 * The imports of a review without parsing the whole repository twice (#1032): the head reads them from the index,
 * and a base file the diff leaves alone keeps those of the head, unless they can resolve to something else.
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

import { existsSync, readFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { RESOLVER_CONFIG_FILE_REGEX } from "../../shared/constants";
import { normalizePath } from "../../shared/path";
import { extendsConfigFiles, resolverConfigFiles } from "../cache/configFingerprint";
import { Language } from "../language";
import { LanguageService } from "../LanguageService";
import { IGNORE_FILES } from "../SourceFileFilters";
import type { Dependency } from "../types";
import { parseTsConfig } from "../utils/tsconfig";
import { isUnsettled } from "../utils/unsettledResults";
import type { AnalyzeFile } from "./ArchitectureGraphBuilder";

/** Imports per source file read at the head, sources and targets workspace-relative. */
export type HeadImports = Map<string, Dependency[]>;

/** One file of `git diff --name-status` from the base to the head, workspace-relative. */
export interface ReviewChange {
  path: string;
  kind: "added" | "modified" | "deleted" | "untracked" | "type-changed";
}

const relativeTo = (root: string, file: string) => normalizePath(path.relative(root, normalizePath(file)));
const leavesRoot = (relative: string) => relative.split("/")[0] === ".." || path.isAbsolute(relative);

/** `analyzeFile`, keeping its answers in `imports`. A result the index does not hold (a file too large to analyze) is left out: the base reports it itself. */
export function recordImports(root: string, analyzeFile: AnalyzeFile, imports: HeadImports): AnalyzeFile {
  return async (filePath) => {
    const dependencies = await analyzeFile(filePath);
    const file = relativeTo(root, filePath);
    if (isUnsettled(dependencies)) imports.delete(file);
    else imports.set(file, dependencies.map((dependency) => ({ ...dependency, path: relativeTo(root, dependency.path) })));
    return dependencies;
  };
}

/** Whether a file exists, looked up once per file. */
function presence(): (file: string) => Promise<boolean> {
  const known = new Map<string, Promise<boolean>>();
  return (file) => {
    let pending = known.get(file);
    if (!pending) {
      pending = fs.access(file).then(() => true, () => false);
      known.set(file, pending);
    }
    return pending;
  };
}

/** The imports a saved index holds for the working tree. */
export interface IndexedImports {
  read: AnalyzeFile;
  /** The files, normalized, with an import the index has no target for, and that names a file of the workspace or one of `moves` (workspace-relative). */
  unresolved(moves: readonly string[]): Promise<ReadonlySet<string>>;
}

/** The names in a path or an import specifier: `./lib/x`, `com.acme.Tool`, `crate::a`. */
const namesIn = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}_$-]+/gu) ?? [];

/**
 * Imports of a working-tree file: those of `index`, or what `parse` reads when they may have moved unseen. The index
 * follows a change of the file, a target that comes or goes among its own files, and the TypeScript configs. It misses
 * the other manifests, the files it leaves out (ignored, assets), and a file or folder that takes over an import another
 * one answered: that import then has a name of its path, or none (`from . import b`).
 */
export async function readFromIndex(index: IndexedImports, parse: AnalyzeFile, changes: readonly ReviewChange[]): Promise<AnalyzeFile> {
  const moves = changes.filter(({ kind }) => kind !== "modified").map(({ path: file }) => file);
  const moved = new Set(changes.flatMap(({ path: file }) => configuresUnseen(file)));
  // `crate::` starts at lib.rs, else at main.rs.
  if (moves.some((file) => ["lib.rs", "main.rs"].includes(path.posix.basename(file)))) moved.add(Language.Rust);
  const movedNames = new Set(moves.flatMap((file) => namesIn(path.posix.join(path.posix.dirname(file), path.posix.parse(file).name))));
  const unresolved = await index.unresolved(moves);
  const exists = presence();
  const isCurrent = async ({ module, path: target }: Dependency) => {
    const names = namesIn(module);
    return (moves.length === 0 || (names.length > 0 && !names.some((name) => movedNames.has(name)))) && exists(target);
  };
  return async (filePath) => {
    if (moved.has(LanguageService.detectLanguage(filePath)) || unresolved.has(normalizePath(filePath))) return parse(filePath);
    const dependencies = await index.read(filePath);
    return (await Promise.all(dependencies.map(isCurrent))).every(Boolean) ? dependencies : parse(filePath);
  };
}

/** The languages whose resolution reads `file` itself, a file no saved index follows. */
function configuresUnseen(file: string): Language[] {
  const name = path.posix.basename(file);
  if (name === "Cargo.toml") return [Language.Rust];
  if (name === "go.mod") return [Language.Go];
  // Both look a type up in the files of the workspace, which the root ignore files filter.
  return IGNORE_FILES.includes(file) ? [Language.CSharp, Language.Java] : [];
}

/** The languages whose resolution reads `file` itself, not only whether it exists. */
function configures(file: string): Language[] {
  if (RESOLVER_CONFIG_FILE_REGEX.test(file)) return [Language.TypeScript];
  const unseen = configuresUnseen(file);
  if (unseen.length > 0) return unseen;
  // A C# name binds to a type declared in any file of a project.
  return LanguageService.detectLanguage(file) === Language.CSharp ? [Language.CSharp] : [];
}

/**
 * Whether the TypeScript aliases of the workspace come from a config that is not one of `baseConfigs`, those the base copy
 * reads: it lies above the workspace, or is reached through node_modules. A changed alias would pass for an unchanged one.
 */
function readsOtherAliases(workspaceRoot: string, files: readonly string[], baseConfigs: ReadonlySet<string>): boolean {
  try {
    return resolverConfigFiles(workspaceRoot, files.map((file) => path.join(workspaceRoot, file))).some((config) => {
      if (baseConfigs.has(relativeTo(workspaceRoot, config))) return false;
      const options = parseTsConfig(config, readFileSync(config, "utf-8"))?.compilerOptions;
      return options?.paths !== undefined || options?.baseUrl !== undefined;
    });
  } catch {
    return true; // A config that cannot be read: parse, as without reuse.
  }
}

/**
 * The languages whose unchanged files may have resolved to something else in the base copy at `root`. Resolvers take
 * the first candidate that exists: an import an added file wins has a target missing at the base, and is parsed again
 * for that reason. A folder can also hide the one a search by folder name finds, and leave no target at all: added, it
 * does so at the head; deleted with its last file, at the base.
 */
function movedLanguages(root: string, changes: readonly ReviewChange[], extendedConfigs: ReadonlySet<string>): Set<Language> {
  const moved = new Set<Language>();
  for (const { path: file, kind } of changes) {
    for (const language of extendedConfigs.has(file) ? [Language.TypeScript] : configures(file)) moved.add(language);
    // The base file may be what an import resolved to; a rename is a deletion and an addition.
    if (kind === "deleted" || kind === "type-changed") moved.add(LanguageService.detectLanguage(file)).add(Language.Go).add(Language.TypeScript);
    else if (kind !== "modified" && !existsSync(path.join(root, path.dirname(file)))) moved.add(Language.Go).add(Language.TypeScript);
  }
  return moved;
}

/**
 * Imports of a file of the base copy at `root`: those of `head` when the file, the targets and the resolution
 * inputs are the same on both sides, else what `parse` reads. `workspaceRoot` is the head when it is the working tree;
 * a head read from a copy lacks the same files as the base.
 */
export function reuseHeadImports(root: string, parse: AnalyzeFile, head: HeadImports, changes: readonly ReviewChange[], workspaceRoot?: string): AnalyzeFile {
  const changed = new Set(changes.map((change) => change.path));
  const files = [...head.keys()];
  const configs = resolverConfigFiles(root, files.map((file) => path.join(root, file)));
  const moved = movedLanguages(root, changes, new Set(extendsConfigFiles(root, configs).map((file) => relativeTo(root, file))));
  if (workspaceRoot !== undefined && readsOtherAliases(workspaceRoot, files, new Set(configs.map((config) => relativeTo(root, config))))) moved.add(Language.TypeScript);
  const exists = presence();
  const isPresent = async (target: string) => !leavesRoot(target) && exists(path.join(root, target));
  return async (filePath) => {
    const file = relativeTo(root, filePath);
    const dependencies = changed.has(file) || moved.has(LanguageService.detectLanguage(file)) ? undefined : head.get(file);
    if (!dependencies || !(await Promise.all(dependencies.map((dependency) => isPresent(dependency.path)))).every(Boolean)) return parse(filePath);
    return dependencies.map((dependency) => ({ ...dependency, path: normalizePath(path.join(root, dependency.path)) }));
  };
}
