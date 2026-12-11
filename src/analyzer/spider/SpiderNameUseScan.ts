import path from 'node:path';
import { mapWithConcurrency } from '../../shared/concurrency';
import { getLogger } from '../../shared/logger';
import { getRelativePath } from '../../shared/path';
import type { FileReader } from '../FileReader';
import { SourceFileCollector } from '../SourceFileCollector';
import type { Dependency, NameUses, SpiderConfig, SymbolDependency, SymbolInfo } from '../types';
import { normalizePath } from '../types';
import { classifyUnused, isGeneratedFile, isTestFile, type ExcludedExport, type UnusedSymbol } from '../deadcode/deadCodeConfidence';
import { declaredReason, type DeclaredEntryPoints } from '../deadcode/declaredEntryPoints';
import { buildNameUseIndex, goNameUsers, namedInOwnFile, topLevelName, typeMemberUsers, writersOf, type NameUseIndex, type NameUsers } from '../deadcode/nameUseDeadCode';

const log = getLogger('SpiderNameUseScan');

/** Files whose unused exports the scan reads by name (ADR-699). */
/**
 * The symbol as the unused-export check always reported it: the fields the C# symbol graph added (`startLine`, `partial`,
 * `fullName`, #912) are for the graph, so the check's output does not move.
 */
export function withoutGraphFields(symbol: SymbolInfo): SymbolInfo {
  const { startLine: _startLine, partial: _partial, fullName: _fullName, ...legacy } = symbol;
  return legacy;
}

export const NAME_USE_FILE = /\.(?:go|java|cs)$/i;
const GO_FILE = /\.go$/i;
/**
 * Markup that names a language's code: C# Razor views and components, XAML bindings and `x:Class`, Web Forms pages;
 * Java Spring, MyBatis and `web.xml` configurations (fully qualified class names), JSP pages and tags.
 */
const MARKUP_READERS: Readonly<Record<string, RegExp>> = {
  '.cs': /\.(?:cshtml|razor|xaml|axaml|aspx|ascx)$/i,
  '.java': /\.(?:xml|jsp|jspx|tag)$/i,
};
const IDENTIFIER = /[A-Za-z_]\w*/g;

const READ_CONCURRENCY = 8;

type Graph = { symbols: SymbolInfo[]; dependencies: SymbolDependency[]; nameUses?: NameUses };

/** Shared by the targets of one scan: each language's files analysed once, each Go package's importers looked up once. */
export interface NameUseContext {
  /** Each file read and analysed once per scan, whether as a target or for the index */
  analyses?: Map<string, Promise<{ generated: boolean; graph: Graph }>>;
  indexes?: Map<string, Promise<NameUseIndex>>;
  importers?: Map<string, Promise<string[]>>;
}

export interface NameUseDeps {
  analyze: (file: string, content: string) => Promise<Graph>;
  fileReader: FileReader;
  findReferencingFiles: (file: string) => Promise<Dependency[]>;
  getConfig: () => SpiderConfig;
}

/**
 * Unused exports of a Go, Java or C# file (ADR-699, stories G1–G7, J1–J6, C1–C6): its exports against the names the files that see them write.
 * Declared entry points and runtime conventions go to `excluded` with their reason.
 */
export class SpiderNameUseScan {
  constructor(private readonly deps: NameUseDeps) {}

  async findUnused(target: string, context: NameUseContext, entryPoints: DeclaredEntryPoints, excluded?: ExcludedExport[]): Promise<UnusedSymbol[]> {
    const { generated, graph } = await this.analysis(target, context);
    const own = graph.nameUses;
    const exported = graph.symbols.filter((symbol) => symbol.isExported);
    if (!own || exported.length === 0) return [];

    const index = await this.languageIndex(path.extname(target).toLowerCase(), context);
    const testFile = isTestFile(this.relative(target));
    const scope = GO_FILE.test(target)
      ? await this.goScope(target, own, index, context)
      : { usersOf: (symbol: SymbolInfo) => typeMemberUsers(symbol, target, index), importersOf: (symbol: SymbolInfo) => writersOf(topLevelName(symbol, target), target, index) };

    const unused: Array<{ symbol: SymbolInfo; users: NameUsers }> = [];
    for (const symbol of exported) {
      const reason = symbol.entryPoint ?? declaredReason(entryPoints, target, symbol.name) ?? (testFile && symbol.isDecorated && symbol.category === 'function' ? 'convention:test-function' : undefined);
      if (reason) {
        excluded?.push({ filePath: target, name: symbol.name, kind: symbol.kind, line: symbol.line, reason });
        continue;
      }
      const users = scope.usersOf(symbol);
      if (!users.production && !(testFile && users.test)) unused.push({ symbol, users });
    }
    // A member of an unused type goes with it: only the type is listed.
    const unusedIds = new Set(unused.map(({ symbol }) => symbol.id));
    return unused
      .filter(({ symbol }) => !symbol.parentSymbolId || !unusedIds.has(symbol.parentSymbolId))
      .map(({ symbol, users }) => ({
        ...withoutGraphFields(symbol),
        ...classifyUnused({
          importers: scope.importersOf(symbol).map((file) => this.relative(file)).sort((a, b) => a.localeCompare(b)),
          testOnlyUse: users.test,
          testFile,
          decorated: symbol.isDecorated,
          implements: symbol.overrides,
          namedInOwnFile: namedInOwnFile(symbol, own),
          generated,
          dynamicLoads: [],
        }),
      }));
  }

  /** Go (story G3): who sees an export is its package and the files importing it; `package main` runs, its files are its importers. */
  private async goScope(target: string, own: NameUses, index: NameUseIndex, context: NameUseContext) {
    const folder = path.posix.dirname(target);
    const importerPaths = await this.packageImporters(folder, index, context);
    const importerSet = new Set(importerPaths);
    const importers = own.packageName === 'main'
      ? (index.byFolder.get(folder) ?? []).filter((entry) => entry.file !== target).map((entry) => entry.file)
      : importerPaths;
    return { usersOf: (symbol: SymbolInfo) => goNameUsers(symbol, target, index, importerSet), importersOf: () => importers };
  }

  /** Every workspace file with `extension`, analysed once per scan; an unreadable file is left out with a warning. */
  private languageIndex(extension: string, context: NameUseContext): Promise<NameUseIndex> {
    context.indexes ??= new Map();
    let index = context.indexes.get(extension);
    if (!index) {
      index = this.readLanguageFiles(extension, context).then(buildNameUseIndex);
      context.indexes.set(extension, index);
    }
    return index;
  }

  /** Kept per scan without the file text: a large workspace's sources would stay in memory. */
  private analysis(file: string, context: NameUseContext): Promise<{ generated: boolean; graph: Graph }> {
    context.analyses ??= new Map();
    let analysis = context.analyses.get(file);
    if (!analysis) {
      analysis = this.deps.fileReader.readFile(file).then(async (content) => ({ generated: isGeneratedFile(content), graph: await this.deps.analyze(file, content) }));
      context.analyses.set(file, analysis);
    }
    return analysis;
  }

  private async readLanguageFiles(extension: string, context: NameUseContext): Promise<Array<{ file: string; test: boolean; uses: NameUses }>> {
    const { rootDir, excludeNodeModules } = this.deps.getConfig();
    const collector = new SourceFileCollector({ excludeNodeModules: excludeNodeModules ?? true });
    const markup = MARKUP_READERS[extension];
    const isMarkup = (name: string) => markup?.test(name) === true;
    const paths = (await collector.collectFiles(rootDir, (name) => name.toLowerCase().endsWith(extension) || isMarkup(name))).map(normalizePath);
    const files = await mapWithConcurrency(paths, READ_CONCURRENCY, async (file) => {
      try {
        const uses = isMarkup(file) ? await this.markupNames(file) : (await this.analysis(file, context)).graph.nameUses;
        return uses ? { file, test: isTestFile(this.relative(file)), uses } : undefined;
      } catch (error) {
        log.warn('Dead-code scan: cannot read the names of', file, error instanceof Error ? error.message : String(error));
        return undefined;
      }
    });
    return files.filter((entry) => entry !== undefined);
  }

  /**
   * Every identifier of a markup file, as a bare name and a member: `@Model.Title`, `<Counter />`, `{Binding Title}`,
   * `class="com.acme.Foo"`.
   * shortcut: markup words count too, which can only keep an export alive; parse the markup if one hides a dead export.
   */
  private async markupNames(file: string): Promise<NameUses> {
    const names = [...new Set((await this.deps.fileReader.readFile(file)).match(IDENTIFIER) ?? [])];
    return { bare: names, members: names, supertypes: [] };
  }

  /** The files outside `folder` that import its Go package (the reverse index links an import to one of its files). */
  private packageImporters(folder: string, index: NameUseIndex, context: NameUseContext): Promise<string[]> {
    context.importers ??= new Map();
    let importers = context.importers.get(folder);
    if (!importers) {
      const own = index.byFolder.get(folder) ?? [];
      importers = Promise.all(own.map((entry) => this.deps.findReferencingFiles(entry.file))).then((lists) =>
        [...new Set(lists.flat().map((dep) => normalizePath(dep.path)))]
          .filter((file) => path.posix.dirname(file) !== folder)
          .sort((a, b) => a.localeCompare(b)));
      context.importers.set(folder, importers);
    }
    return importers;
  }

  private relative(file: string): string {
    return getRelativePath(file, this.deps.getConfig().rootDir);
  }
}
