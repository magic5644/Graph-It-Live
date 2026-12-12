import { mapWithConcurrency } from "../../shared/concurrency";
import { isPathWithinRootCanonical } from "../../shared/pathSecurity";
import { attributeUses } from "../languages/csharpSymbolEdges";
import {
  MAX_CSHARP_EDGES_PER_FILE, MAX_PARTS_PER_TYPE, MAX_REQUEST_RETAINED_CHARS, MAX_TARGET_FILES_PER_REQUEST, limitError,
} from "../languages/csharpLimits";
import { parseFullName, type FullName } from "../languages/csharpTypeIndex";
import type { LanguageService } from "../LanguageService";
import type { SymbolGraph } from "../cache/SymbolAnalysisCache";
import { SpiderError, SpiderErrorCode, normalizePath, type SymbolDependency, type SymbolInfo } from "../types";

const CONCURRENCY = 8;

/** What one target file declares, as the edges of a source file read it. */
interface TargetTypes {
  /** `scope\0key` of the type's full name -> the id of the type's symbol (the first of a file). */
  types: Map<string, string>;
  /** `type id\0member name` of every listed member. */
  members: Set<string>;
}

/**
 * What one request (a Symbol View incoming scan, one `getSymbolDependents`) shares across its `getSymbolGraph` calls: the
 * declarations of each target file are read once, at most `MAX_TARGET_FILES_PER_REQUEST` distinct files, and what is kept
 * of them stays under `MAX_REQUEST_RETAINED_CHARS`.
 */
export interface SymbolRequest {
  readonly targets: Map<string, Promise<TargetTypes>>;
  /** Characters kept so far across `targets`. */
  retained: number;
}

export const newSymbolRequest = (): SymbolRequest => ({ targets: new Map(), retained: 0 });

export interface CSharpSymbolDeps {
  readFile: (file: string) => Promise<string>;
  /** One worker parse (hash-cached): symbols and name uses of a file, no binding. */
  analyze: (key: string, content: string) => Promise<SymbolGraph>;
  /** The files a full name resolves to, as the source file sees it (every part of a `partial` type). */
  resolve: (fromFile: string, specifier: string) => Promise<string[]>;
  languageService: LanguageService;
  rootDir: () => string;
}

const typeKey = (scope: string, key: string): string => `${scope}\0${key}`;

/** The id of what a use names in one target file: the member the type declares, else the type; undefined when the file declares no such type. */
function symbolNamed(declared: TargetTypes | undefined, name: FullName, member: string): string | undefined {
  const id = declared?.types.get(typeKey(name.scope, name.key));
  if (!declared || id === undefined) return undefined;
  return member && declared.members.has(`${id}\0${member}`) ? `${id}.${member}` : id;
}

/** Records what a target file declares that `symbolNamed` needs; returns the characters it keeps. */
function keep(declared: TargetTypes, symbols: readonly SymbolInfo[]): number {
  let kept = 0;
  for (const symbol of symbols) {
    const name = symbol.fullName ? parseFullName(symbol.fullName) : null;
    if (name) {
      const id = typeKey(name.scope, name.key);
      if (declared.types.has(id)) continue;
      declared.types.set(id, symbol.id);
      kept += id.length + symbol.id.length;
    } else if (symbol.parentSymbolId) {
      const member = `${symbol.parentSymbolId}\0${symbol.name}`;
      if (!declared.members.has(member)) kept += member.length;
      declared.members.add(member);
    }
  }
  return kept;
}

/** The symbol graph of a `.cs` file: its symbols, and one edge per (symbol, type or member it uses) to the files declaring them. */
export class CSharpSymbolGraph {
  constructor(private readonly deps: CSharpSymbolDeps) {}

  async build(filePath: string, key: string, request: SymbolRequest): Promise<{ symbols: SymbolInfo[]; dependencies: SymbolDependency[] }> {
    const analyzed = await this.deps.analyze(key, await this.deps.readFile(filePath));
    this.assertListed(analyzed, key);
    const uses = (await this.deps.languageService.getAnalyzer(key).symbolUses?.(key)) ?? [];
    const placeholders = attributeUses(analyzed.symbols, uses, key);
    const modules = [...new Set(placeholders.map((placeholder) => placeholder.targetFilePath))];
    const filesOf = new Map<string, string[]>();
    const resolved = await mapWithConcurrency(modules, CONCURRENCY, (module) => this.deps.resolve(key, module));
    for (const [i, module] of modules.entries()) filesOf.set(module, this.partsOf(key, resolved[i]));
    const files = [...new Set([...filesOf.values()].flat())];
    const declared = new Map<string, TargetTypes>();
    const read = await mapWithConcurrency(files, CONCURRENCY, (file) => this.targetOf(file, key, request));
    for (const [i, file] of files.entries()) declared.set(file, read[i]);
    return { symbols: analyzed.symbols, dependencies: this.edges(key, placeholders, filesOf, declared) };
  }

  /** The files of a type's parts a source may point to: inside the root, not itself; over the parts cap is an error, never a partial edge set. */
  private partsOf(key: string, found: readonly string[]): string[] {
    if (found.length > MAX_PARTS_PER_TYPE) throw limitError("parts of one type", found.length, MAX_PARTS_PER_TYPE, key, this.deps.rootDir());
    const root = this.deps.rootDir();
    return found.map((file) => normalizePath(file)).filter((file) => file !== key && isPathWithinRootCanonical(file, root));
  }

  private edges(key: string, placeholders: readonly SymbolDependency[], filesOf: ReadonlyMap<string, string[]>, declared: ReadonlyMap<string, TargetTypes>): SymbolDependency[] {
    const edges = new Map<string, SymbolDependency>();
    for (const placeholder of placeholders) {
      const module = placeholder.targetFilePath;
      const name = parseFullName(module);
      if (!name) continue;
      const member = placeholder.targetSymbolId.slice(module.length + 1);
      for (const file of filesOf.get(module) ?? []) {
        const targetSymbolId = symbolNamed(declared.get(file), name, member);
        if (targetSymbolId === undefined) continue;
        const id = `${placeholder.sourceSymbolId}\0${targetSymbolId}\0${file}`;
        if (edges.has(id)) continue;
        // Counted while expanding: the walk stops at the cap, it never builds the whole list first.
        if (edges.size >= MAX_CSHARP_EDGES_PER_FILE) throw limitError("edges", edges.size + 1, MAX_CSHARP_EDGES_PER_FILE, key, this.deps.rootDir());
        edges.set(id, { ...placeholder, targetFilePath: file, targetSymbolId });
      }
    }
    return [...edges.values()];
  }

  /** Non-exported symbols the extractor could not list: the graph would be partial, so it is an error. */
  private assertListed(analyzed: SymbolGraph, file: string): void {
    if (!analyzed.overflow) return;
    const listed = analyzed.symbols.length;
    throw limitError("symbols listed", listed + analyzed.overflow, listed, file, this.deps.rootDir());
  }

  private targetOf(file: string, source: string, request: SymbolRequest): Promise<TargetTypes> {
    const known = request.targets.get(file);
    if (known !== undefined) return known;
    if (request.targets.size >= MAX_TARGET_FILES_PER_REQUEST) {
      throw limitError("target files read", request.targets.size + 1, MAX_TARGET_FILES_PER_REQUEST, source, this.deps.rootDir());
    }
    const target = this.readTarget(file, source, request);
    request.targets.set(file, target);
    return target;
  }

  private async readTarget(file: string, source: string, request: SymbolRequest): Promise<TargetTypes> {
    const declared: TargetTypes = { types: new Map(), members: new Set() };
    let content: string;
    try {
      content = await this.deps.readFile(file);
    } catch (error) {
      // A file deleted since the index was built declares nothing; any other failure is the caller's.
      if (SpiderError.fromError(error, file).code === SpiderErrorCode.FILE_NOT_FOUND) return declared;
      throw error;
    }
    const analyzed = await this.deps.analyze(file, content);
    this.assertListed(analyzed, file);
    const kept = keep(declared, analyzed.symbols);
    // Charged in one step (no await between the check and the update), so concurrent reads cannot overshoot together.
    if (request.retained + kept > MAX_REQUEST_RETAINED_CHARS) {
      throw limitError("characters kept from target files", request.retained + kept, MAX_REQUEST_RETAINED_CHARS, source, this.deps.rootDir());
    }
    request.retained += kept;
    return declared;
  }
}
