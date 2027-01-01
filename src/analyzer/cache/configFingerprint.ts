import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { RESOLVER_CONFIG_FILE_REGEX } from "../../shared/constants";
import { getLogger } from "../../shared/logger";
import { normalizePath } from "../../shared/path";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { readGoModuleName } from "../languages/GoParser";
import { libraryName } from "../languages/RustParser";
import { readManifest } from "../utils/currentFile";
import { parseTsConfig, resolveExtendsTargets } from "../utils/tsconfig";

const log = getLogger("configFingerprint");

/** The file that names a module or a crate, by the extension of the sources that read it. */
const MANIFESTS = { ".go": "go.mod", ".rs": "Cargo.toml" };

/**
 * Fingerprint resolver inputs, including configs inherited from outside the workspace.
 * Returns undefined (cache disabled, reason logged) for external sources or unreadable configs.
 */
export function configFingerprint(workspaceRoot: string, sourceFiles: readonly string[]): string | undefined {
  try {
    const contents = readConfigContents(findSourceDirectories(workspaceRoot, sourceFiles));
    for (const file of manifestFiles(workspaceRoot, sourceFiles)) {
      const name = manifestName(file, workspaceRoot);
      if (name !== null) contents.set(file, name);
    }
    return createHash("sha256").update(JSON.stringify([...contents].sort(([a], [b]) => a.localeCompare(b)))).digest("hex");
  } catch (error) {
    log.info(`Index cache disabled: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

/** Normalized paths of the resolver configs `sourceFiles` depend on. Throws for a source outside the workspace. */
export function resolverConfigFiles(workspaceRoot: string, sourceFiles: readonly string[]): string[] {
  return [...readConfigContents(findSourceDirectories(workspaceRoot, sourceFiles)).keys()];
}

export function isManifestName(baseName: string): boolean {
  return Object.values(MANIFESTS).includes(baseName);
}

/** Normalized paths of the `go.mod` and `Cargo.toml` files beside or above a source that reads them. */
export function manifestFiles(workspaceRoot: string, sourceFiles: readonly string[]): string[] {
  return Object.entries(MANIFESTS).flatMap(([extension, manifest]) => {
    const sources = sourceFiles.filter(file => file.endsWith(extension));
    if (sources.length === 0) return [];
    return [...findSourceDirectories(workspaceRoot, sources)].map(directory => normalizePath(path.join(directory, manifest))).filter(file => fs.existsSync(file));
  });
}

/** Whether `file` is a `go.mod` or `Cargo.toml`, there or not, beside or above a source that reads it. */
export function isManifestOf(file: string, sourceFiles: () => readonly string[]): boolean {
  const extension = Object.entries(MANIFESTS).find(([, manifest]) => manifest === path.basename(file))?.[0];
  if (!extension) return false;
  const directory = `${normalizePath(path.dirname(file))}/`;
  return sourceFiles().some(source => source.endsWith(extension) && normalizePath(source).startsWith(directory));
}

/**
 * The name imports use for the module of a `go.mod` or the crate of a `Cargo.toml`. A `Cargo.toml` without one still
 * marks the folder of a crate: its name is empty, and null when the file is missing.
 */
export function manifestName(file: string, workspaceRoot: string): string | null {
  if (path.basename(file) === MANIFESTS[".go"]) return readGoModuleName(file, workspaceRoot);
  return fs.existsSync(file) ? libraryName(readManifest(file, workspaceRoot)) ?? "" : null;
}

/**
 * Resolver configs the glob cannot match (an `extends` target named base.json) that sit inside the workspace.
 * Targets outside it are fingerprinted but never watched.
 */
export function extendsConfigFiles(workspaceRoot: string, configFiles: readonly string[]): string[] {
  return configFiles.filter(file => !RESOLVER_CONFIG_FILE_REGEX.test(file) && isPathWithinRootCanonical(file, workspaceRoot));
}

function findSourceDirectories(workspaceRoot: string, sourceFiles: readonly string[]): Set<string> {
  const directories = new Set<string>([normalizePath(workspaceRoot)]);
  for (const file of sourceFiles) {
    let directory = normalizePath(path.dirname(file));
    while (!directories.has(directory)) {
      if (!isPathWithinRootCanonical(directory, workspaceRoot)) {
        throw new Error(`source file outside the workspace: ${normalizePath(file)}`);
      }
      directories.add(directory);
      directory = normalizePath(path.dirname(directory));
    }
  }
  return directories;
}

function readConfigContents(directories: Set<string>): Map<string, string> {
  const pending = [...directories].flatMap(directory => [
    path.join(directory, "tsconfig.json"),
    path.join(directory, "package.json"),
  ]);
  const visited = new Set<string>();
  const contents = new Map<string, string>();
  for (let file = pending.shift(); file; file = pending.shift()) {
    const key = normalizePath(file);
    if (visited.has(key) || !fs.existsSync(file)) continue;
    visited.add(key);
    const content = readConfig(file);
    contents.set(key, content);
    // Inherited configs are hashed wherever they live; only their contents enter the digest.
    // Invalid JSONC is also fingerprinted; the resolver ignores it until repaired.
    pending.push(...resolveExtendsTargets(file, parseTsConfig(file, content)?.extends));
  }
  return contents;
}

function readConfig(file: string): string {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`cannot read resolver config ${normalizePath(file)}: ${reason}`, { cause: error });
  }
}
