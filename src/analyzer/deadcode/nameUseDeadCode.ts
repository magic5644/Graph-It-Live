/**
 * Unused exports of Go, Java and C# files from the names other files write (ADR-699): these languages import packages
 * or namespaces, not files, so the reverse index cannot tell which file's export an importer uses. An export is used
 * when a file that sees it writes its name in the form its kind requires. Name-based on purpose: a name collision can
 * only keep a dead export alive, never report a live one. Pure functions over the analyses the caller gathered.
 */
import path from "node:path";
import type { NameUses, SymbolInfo } from "../types";

/** One analysed file of the language, as the scan reads it. */
export interface NameUseFile {
  /** Absolute, normalized */
  file: string;
  test: boolean;
  uses: NameUses;
  bare: ReadonlySet<string>;
  members: ReadonlySet<string>;
}

/** Every file of one language, by package folder and by the names it writes. */
export interface NameUseIndex {
  byFolder: ReadonlyMap<string, readonly NameUseFile[]>;
  bareWriters: ReadonlyMap<string, readonly NameUseFile[]>;
  memberWriters: ReadonlyMap<string, readonly NameUseFile[]>;
  /** The files whose types extend or implement a type, by its simple name */
  subtypeFiles: ReadonlyMap<string, readonly NameUseFile[]>;
  /** Types every file reads the members of bare (C# `global using static`) */
  globalSupertypes: ReadonlySet<string>;
  /** A type and its subtypes, transitively, computed once per scan and type */
  families: Map<string, ReadonlySet<string>>;
}

/** Who writes an export's name: production files, test files. */
export interface NameUsers {
  production: boolean;
  test: boolean;
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function buildNameUseIndex(entries: ReadonlyArray<{ file: string; test: boolean; uses: NameUses }>): NameUseIndex {
  const byFolder = new Map<string, NameUseFile[]>();
  const bareWriters = new Map<string, NameUseFile[]>();
  const memberWriters = new Map<string, NameUseFile[]>();
  const subtypeFiles = new Map<string, NameUseFile[]>();
  const globalSupertypes = new Set<string>();
  for (const { file, test, uses } of entries) {
    const entry: NameUseFile = { file, test, uses, bare: new Set(uses.bare), members: new Set(uses.members) };
    push(byFolder, path.posix.dirname(file), entry);
    for (const name of entry.bare) push(bareWriters, name, entry);
    for (const name of entry.members) push(memberWriters, name, entry);
    for (const name of new Set(uses.supertypes)) push(subtypeFiles, name, entry);
    for (const name of uses.globalSupertypes ?? []) globalSupertypes.add(name);
  }
  return { byFolder, bareWriters, memberWriters, subtypeFiles, globalSupertypes, families: new Map() };
}

/**
 * A type and every type declared in a file that extends it, directly or through another subtype (`C extends B extends A`).
 * A file's supertypes are not tied to one of its types, so every type of a subtype's file joins: it only keeps exports alive.
 */
function family(owner: string, index: NameUseIndex): ReadonlySet<string> {
  const cached = index.families.get(owner);
  if (cached) return cached;
  const types = new Set([owner]);
  const queue = [owner];
  for (let type = queue.pop(); type !== undefined; type = queue.pop()) {
    for (const entry of index.subtypeFiles.get(type) ?? []) {
      for (const subtype of entry.uses.types ?? []) {
        if (types.has(subtype)) continue;
        types.add(subtype);
        queue.push(subtype);
      }
    }
  }
  index.families.set(owner, types);
  return types;
}

function users(files: Iterable<NameUseFile>, keep: (entry: NameUseFile) => boolean): NameUsers {
  const result: NameUsers = { production: false, test: false };
  for (const entry of files) {
    if (!keep(entry)) continue;
    if (!entry.test) return { production: true, test: result.test };
    result.test = true;
  }
  return result;
}

/**
 * Story G3: a function, type, variable or constant is used bare by its package (or as `pkg.Name` by an external test
 * package in its folder), as `pkg.Name` by a file importing its package, bare by an importer with a dot import; a
 * method as `.Name` anywhere: it is called on a value, whose package the caller need not import.
 */
export function goNameUsers(symbol: SymbolInfo, target: string, index: NameUseIndex, importers: ReadonlySet<string>): NameUsers {
  const name = symbol.name;
  const others = (entry: NameUseFile) => entry.file !== target;
  if (symbol.parentSymbolId) return users(index.memberWriters.get(name) ?? [], others);
  const siblings = index.byFolder.get(path.posix.dirname(target)) ?? [];
  const bySiblings = users(siblings, (entry) => others(entry) && (entry.bare.has(name) || entry.members.has(name)));
  if (bySiblings.production) return bySiblings;
  const byImporters = users(
    [...(index.memberWriters.get(name) ?? []), ...(index.bareWriters.get(name) ?? []).filter((entry) => entry.uses.dotImport)],
    (entry) => importers.has(entry.file),
  );
  return { production: byImporters.production, test: bySiblings.test || byImporters.test };
}

/** The simple name of the type that declares a member: `Inner` for `<file>:Outer.Inner`. */
export function ownerName(parentSymbolId: string): string {
  return parentSymbolId.slice(parentSymbolId.lastIndexOf(":") + 1).split(".").at(-1) ?? "";
}

/** The top-level type a Java or C# export belongs to: `Outer` for `<file>:Outer.Inner.m`. */
export function topLevelName(symbol: SymbolInfo, target: string): string {
  return symbol.id.slice(target.length + 1).split(".")[0];
}

/**
 * Stories J2, C2: a type is used when another file writes its name, bare or qualified; a method, field, property or
 * event when another file writes `.name` (Java `T::name`), or writes it bare in a type that extends or implements its
 * owner, directly or through another subtype (or reads it through a static import, C# `global using static` included,
 * or is another part of a C# `partial` owner).
 */
export function typeMemberUsers(symbol: SymbolInfo, target: string, index: NameUseIndex): NameUsers {
  const name = symbol.name;
  const others = (entry: NameUseFile) => entry.file !== target;
  if (symbol.category === "class" || symbol.category === "interface" || !symbol.parentSymbolId) {
    return users([...(index.bareWriters.get(name) ?? []), ...(index.memberWriters.get(name) ?? [])], others);
  }
  const types = family(ownerName(symbol.parentSymbolId), index);
  const everyFile = [...types].some((type) => index.globalSupertypes.has(type));
  const readsBare = (entry: NameUseFile) => everyFile || entry.uses.supertypes.some((type) => types.has(type));
  return users([...(index.memberWriters.get(name) ?? []), ...(index.bareWriters.get(name) ?? []).filter(readsBare)], others);
}

/** The other files that write `name`, bare or as a member, workspace-relative order left to the caller. */
export function writersOf(name: string, target: string, index: NameUseIndex): string[] {
  const files = new Set([...(index.bareWriters.get(name) ?? []), ...(index.memberWriters.get(name) ?? [])].map((entry) => entry.file));
  files.delete(target);
  return [...files];
}

/** The name is written again in its own file (`named-in-own-file`): dropping the export may be the fix. */
export function namedInOwnFile(symbol: SymbolInfo, own: NameUses): boolean {
  return own.bare.includes(symbol.name) || own.members.includes(symbol.name);
}
