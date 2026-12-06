# #886 C# file edges by declared type: implementation spec

Status: Julien round 1 BLOCK fixed by the orchestrator, round 2 PASS; awaiting GATE-5. Date: 2026-12-06. Milestone 1.27.0.
Inputs (binding): `docs/architecture/ADR-886-csharp-type-index.md` (D1-D10, round 3 overrides earlier text), `docs/specs/requirements/886-csharp-dependencies-by-type-stories.md` (S1-S23). This spec adds no decision. Every `file:line` below was read on 2026-12-06.

Owners: **lucas** = `src/analyzer/**`, `src/cli/**`, scripts, docs. **marco** = `src/mcp/**`. **kevin** = `src/extension/**`. No webview change, no `src/shared/types.ts` change (no new message). `graphit.architecture.json` unchanged.

Rules for every file below: no `vscode` import in analyzer or MCP; `normalizePath()` before any Set/Map key; no bare `.sort()` (always a comparator); no backtracking regex; S3776 <= 15; duplication < 3 %; touched files >= 80 % coverage.

## 1. Interfaces

### 1.1 `src/analyzer/languages/declarationIndex.ts` (new, language-neutral)

```ts
import type { FileReader } from "../FileReader";

export interface DeclarationSite { file: string; partial: boolean; attribute: boolean }

/** A fact every file sees (C#: a `global using`). `key` is a canonical string used to detect change. */
export interface WorkspaceFact {
  key: string;
  /** Alias name when the fact is `global using U = ...`: affectedBy adds it to `changed` when `identifiers` meet `changed` (ADR round 3, N1). */
  alias?: string;
  /** Simple identifiers of the alias target (`A`, `User` for `A.User`; `List`, `User` for `List<User>`). */
  identifiers: readonly string[];
}

export interface FileDeclarations<W extends WorkspaceFact> {
  hash: string;                                                    // sha256 of the content read through FileReader
  declares: ReadonlyArray<{ scope: string; key: string; partial: boolean; attribute: boolean }>;
  scopes: readonly string[];                                       // namespaces the file opens
  names: readonly string[];                                        // identifiers written + `FooAttribute` per `[Foo]` (`[A.Foo]` adds `A`, `Foo`, `FooAttribute`)
  workspaceWide: readonly W[];
}

/** Language side: pure, synchronous, called with a content string; interns through the callback. */
export interface DeclarationExtractor<W extends WorkspaceFact> {
  extract(content: string, intern: (text: string) => string): Omit<FileDeclarations<W>, "hash">;
}

export interface DeclarationIndexDeps<W extends WorkspaceFact> {
  root: string;
  extractor: DeclarationExtractor<W>;
  reader: Pick<FileReader, "readFile">;
  /** The parser's `ensureInitialized()`: awaited before the first scan (ADR D3). */
  prepare(): Promise<void>;
  /** `path.extname(name).toLowerCase() === ".cs"` for C#. */
  isSource(fileName: string): boolean;
}

export class DeclarationIndex<W extends WorkspaceFact> {
  constructor(deps: DeclarationIndexDeps<W>);
  ready(): Promise<void>;                                          // memoized; promise reset on failure
  lookup(scope: string, key: string): readonly DeclarationSite[];
  hasScope(scope: string): boolean;                                // namespace scopes only, reference-counted per prefix
  workspaceWide(): readonly W[];
  /** null when the path is not accepted (D7.6). Compares sha256, replaces the entry, records the whole-site diff. */
  factsFor(file: string, content: string): FileDeclarations<W> | null;
  affectedBy(file: string): Promise<string[]>;                     // D7 steps 1-7; never includes `file`
  readonly skippedFiles: number;                                   // scan failures, for the one warning
  /** Bumped on every entry replacement or removal; part of the unresolved-report cache key (decision 1). */
  readonly revision: number;
  intern(text: string): string;                                    // pool per index, `Buffer.from(text,"utf8").toString("utf8")`
}
```

- Keys: `key` = simple name + arity (`` Repo`1 ``); nested `scope` = enclosing full name with arity keys; global namespace = `""`.
- `affectedBy` result order: sorted by code-unit comparator (determinism for tests).
- `affectedBy` untrusted baseline (D7.7): first call after a scan returns every indexed file (minus `file`) and flips a flag; later calls trust the index.
- Accepted path (D7.6) is one private `accepts(file)`: `normalizePath`, inside root (relative neither empty, `..`-prefixed nor absolute), `isSource`, no segment with `shouldSkipDirectory(segment, true)` (`src/analyzer/SourceFileFilters.ts:23`), `createIgnoreMatcher(root)` (`:38`) does not ignore it. Matcher built with the index.

### 1.2 `src/analyzer/languages/csharpTypeIndex.ts` (new)

```ts
export interface CSharpGlobalUsing extends WorkspaceFact {
  kind: "namespace" | "static" | "alias";
  target: string;                                                  // dotted full name as written
}
export type CSharpIndex = DeclarationIndex<CSharpGlobalUsing>;

export const csharpExtractor: DeclarationExtractor<CSharpGlobalUsing>;   // descendantsOfType, no recursion
export function createCSharpIndex(deps: Omit<DeclarationIndexDeps<CSharpGlobalUsing>, "extractor">): CSharpIndex;

/** Binds every use of one tree to full type names (D5); iterative TreeCursor + explicit scope stack. */
export function bindUses(root: Node, filePath: string, index: CSharpIndex): Dependency[];  // module = full name or "A.U | B.U"; sorted by (line, column); one per full name

export interface FullName { scope: string; key: string }
export function parseFullName(specifier: string): FullName | null;       // null for a `" | "` specifier (D6)
export function sitesOfSpecifier(index: CSharpIndex, specifier: string): DeclarationSite[]; // partial-aware: all sites if every site partial, else [] when >1
```

`csharpSymbols.ts` exports `TYPE_DECLARATIONS` and `NAMESPACES` (now module-private at `:5` and `:15`); no behavior change there.

### 1.3 `src/analyzer/types.ts` (`ILanguageAnalyzer`, next to `resolvePath` at `:337`)

```ts
resolvePaths?(fromFile: string, moduleSpecifier: string): Promise<string[]>;
affectedBy?(filePath: string): Promise<string[]>;
ambiguityOf?(fromFile: string, moduleSpecifier: string): Promise<string[] | null>; // candidate files; null = not ambiguous; parses nothing
indexRevision?(): number; // DeclarationIndex.revision; 0 before the first scan
```

### 1.4 `src/analyzer/utils/resolveFileImports.ts`

```ts
export async function resolveTargets(
  analyzer: ILanguageAnalyzer,
  fromFile: string,
  specifier: string,
  isWithinWorkspace?: (p: string) => boolean,
): Promise<ImportResolution[]>;
```

- `resolvePaths` present: map each path through the boundary (`outsideRoot` when `!isWithinWorkspace`). Otherwise `[await (resolveImport ?? resolvePath-wrapped)]`. `[]` means unresolved.
- `resolveFileImports` (`:18`): one import yields N targets; dedup by normalized target (first use keeps `module` and `line`, `mergeImport` as today); a target equal to `normalizePath(filePath)` is dropped **only when the analyzer has `resolvePaths`** (AC1.4; leaves TS self-import behavior unchanged). Empty result: `unresolvedImports.add(imp.module)`. It passes its `isWithinWorkspace` callback as the 4th param.
- Switch `Spider.getReadOnlyDependencyGraph` (`Spider.ts:800`) and `SpiderSymbolService.resolvedImports` (`:1170`, `flatMap`) to `resolveTargets`. `sideEffectTargets` (`:1162`) returns an empty set when the source is `.cs`, before `parseImports`.
- `SpiderSymbolService.resolveDependencyTarget` (`:265`, callers `:198`, `:1027`) is reachable with a `.cs` source during a dead-code scan: switch it to `resolveTargets` and return `string[]`; the one-to-one rewrite at `:198` becomes one-to-N: one dependency per target, so a `partial` type marks every part used. Test: dead-code scan on `partial` keeps every part. `:975` (`resolveModuleSpecifierNow`) calls `resolvePath` only for Python and Rust: unreachable for `.cs`, kept, and listed as allowed in the guard test.

### 1.5 `Spider`, `SpiderIndexingService`, `ReverseIndex`

```ts
// Spider.ts: replaces reanalyzeUnresolvedImporters (:517), 2 callers + tests
reanalyzeDependentsOf(filePath: string, event: "create" | "change" | "delete"): Promise<string[]>; // files this call queued
reindexStaleFiles(staleFiles: string[], progressCallback?: IndexingProgressCallback, deletedFiles?: string[]): Promise<number>; // :761, forwards to SpiderIndexingService.reindexStaleFiles (:177)
```

- `pendingDependents: Set<string>` (normalized). `create`: add `getUnresolvedImportersOf(filePath)` (as today). Every event: add `analyzer.affectedBy?.(filePath)` of the file's analyzer (`languageService.getAnalyzer(filePath)`). `create` and `change` on a file whose analyzer has `affectedBy`: also add `filePath` itself, so the MCP watcher (whose `invalidateFile` removes the file's outgoing edges, `SpiderCacheCoordinator.ts:25-34`) is eager as ADR D7 requires; the extension's earlier `reanalyzeFile` makes the second analysis a hash hit.
- One drain at a time, shared promise: loop { snapshot = set; clear; `mapWithConcurrency(snapshot, indexingConcurrency ?? 8, f => reanalyzeFile(f).catch(log))` } until empty (`mapWithConcurrency` from `src/shared/concurrency.ts:6`). Callers get the current drain's promise; a drain never rejects.
- Cold worker build: `buildFullIndexInWorker` (`Spider.ts:746`) stores its promise in `coldBuild`. While pending, `reanalyzeDependentsOf` also adds `filePath`. The drain does `try { await coldBuild } catch { log }` before starting (round 3), so a failed or cancelled build still drains.
- `Spider.disposeResources` (`:421`): `LanguageService.releaseWorkspace(this.config.rootDir)` after `drainIndexingOperations()`. Parsers are shared per root, so a second live Spider on the same root (extension re-creation, BranchWatch) loses the index and rescans lazily: correct edges, one extra scan. The extension disposes the old Spider before creating the new one (state the order at the `setWorkspace` call site). Test: dispose Spider A, Spider B on the same root still gives the cold edges.
- `getReadOnlyDependencyGraph` (`:783`): its doc gains one sentence: it writes no Spider or reverse-index state, but `parseImports` refreshes the declaration index entry of each file it reads. Test: read-only call after an edit, the next `affectedBy` still returns the diff's users.
- `getUnresolvedImports` key (`:656`): `JSON.stringify([recorded, unindexed, indexedFiles, revisions])`, `revisions` = `indexRevision?.()` of each analyzer the language service has created, in a fixed language order. Test: an ambiguous candidate moves between two files of the same namespace, the next report shows the new `candidateFiles`.
- `SpiderIndexingService.reindexStaleFiles`: `deletedFiles` default `[]`. Before the `mapWithConcurrency` at `:196`, list = dedup(staleFiles + `affectedBy` of every stale and deleted file, minus deleted files that no longer exist). `setTotal` uses the final list. `affectedBy` is called through the analyzer of each file.
- `ReverseIndex.ts:35` `INDEX_VERSION` 9 to 10 (`:370` rejects the old version already).

### 1.6 Report (`src/analyzer/utils/unresolvedImports.ts`)

```ts
export interface UnresolvedImport {            // existing (:25), additive field
  ambiguous?: { name: string; line: number; candidates: string[]; candidateFiles: string[] }; // normalized files
}
export interface AmbiguousExample { file: string; specifier: string; name: string; line: number; candidates: string[] }
export interface UnresolvedImportsReport {     // existing (:118), additive
  ambiguousCount: number;                      // one per (file, specifier)
  ambiguousExamples: AmbiguousExample[];       // <= EXAMPLES (5), sorted by file then specifier
}
export const AMBIGUOUS_TYPES_NEXT: string;     // text of ADR D8
```

- `reportUnresolvedImports` (`:200`): `missing` filter also excludes `ambiguous`; `next` appends `AMBIGUOUS_TYPES_NEXT` when `ambiguousCount > 0`. `describeUnresolvedImports` (`:234`) adds one `parts` entry; `?? 0` / `?? []` for reports written before this change.
- `Spider.collectUnresolvedImports` (`Spider.ts:671`): before `localTargetOf`, `analyzer.ambiguityOf?.(sourcePath, specifier)`; non-null yields `UnresolvedImport { importer, specifier, ambiguous }` (no `reach`, no `locateUnfollowedImports`). Only the <= 5 chosen examples get `parseImports` again for `line`/`name` (`name` per ADR round 3; `Foo` for `FooAttribute` read from that re-parse).
- `DeadCodeScanner.withUnresolvedImports` (`:168`): also lowers one level, reason `unresolved-import-in-workspace`, when the file is in some `ambiguous.candidateFiles` (the existing `unresolvedImportsReaching` handles `reach` only).
- Rendering: `markdownCell` (`src/mcp/markdownViews.ts:74`) also `.replaceAll("<", String.raw`\<`).replaceAll(">", String.raw`\>`)`; `unresolvedImports()` (`:132`) adds the ambiguous count and a table (file, specifier, name, line, candidates). `cli/formatter.ts:559` `escapeMermaidLabel`: `<` to `#lt;` and `>` to `#gt;` **after** the length cut. `toolDescriptions.ts:150,151,333`: add `ambiguousCount`, `ambiguousExamples`, drop "C# namespaces" from the not-counted sentence, then `npm run sync:tool-descriptions`.

### 1.7 `CSharpParser` after rewrite

`parseImports` keeps its read + `ensureInitialized` + parse, awaits `index.ready()`, calls `index.factsFor(path, content)` (diff queued), then `bindUses`. `resolvePath` = first of `resolvePaths` or `null`, doc "use resolveTargets". `resolvePaths(from, spec)` = `sitesOfSpecifier` files (normalized). `ambiguityOf`, `affectedBy` delegate to the index. `localTargetOf` stays `null`. Deleted: `isFrameworkNamespace`, `resolveViaSuffix`, `resolveViaLastSegment`, `findFirstCsFile`, `findDirectory`, `isTraversableDir`, `isUnsafeSegment`. `.csproj`: `parseImports` returns `[]`, `factsFor` null. The index is a field created lazily in the parser.

## 2. File-by-file change list

| # | File | Change | Owner |
| --- | --- | --- | --- |
| 1 | `src/analyzer/languages/declarationIndex.ts` | New (1.1) | lucas |
| 2 | `src/analyzer/languages/csharpTypeIndex.ts` | New (1.2): extractor, global-using facts, binder (D5.1-D5.11), full-name parsing | lucas |
| 3 | `src/analyzer/languages/csharpSymbols.ts` | Export `TYPE_DECLARATIONS`, `NAMESPACES` | lucas |
| 4 | `src/analyzer/languages/CSharpParser.ts` | Rewrite (1.7) | lucas |
| 5 | `src/analyzer/types.ts` | 4 optional methods (1.3), incl. `indexRevision` | lucas |
| 6 | `src/analyzer/utils/resolveFileImports.ts` | `resolveTargets`, N targets, self drop (1.4); callers `IndexerWorker.ts:187`, `SpiderDependencyAnalyzer.ts:42`, `architectureReview.ts:201` need no edit | lucas |
| 7 | `src/analyzer/Spider.ts` | `reanalyzeDependentsOf`, drain, `coldBuild`, `reindexStaleFiles` param, `dispose` release, `getReadOnlyDependencyGraph` switch and doc, `collectUnresolvedImports` ambiguous route, report key revision (`:656`) | lucas |
| 8 | `src/analyzer/spider/SpiderIndexingService.ts` | `deletedFiles` + `affectedBy` merge in `reindexStaleFiles` | lucas |
| 9 | `src/analyzer/spider/SpiderSymbolService.ts` | `resolvedImports` and `resolveDependencyTarget` via `resolveTargets`; `sideEffectTargets` `.cs` guard; `:975` Python/Rust only, allowed by guard | lucas |
| 10 | `src/analyzer/utils/unresolvedImports.ts`, `src/analyzer/deadcode/DeadCodeScanner.ts` | 1.6 | lucas |
| 11 | `src/analyzer/ReverseIndex.ts` | `INDEX_VERSION = 10` | lucas |
| 12 | `src/analyzer/cache/IndexCache.ts:452` | `spider.reindexStaleFiles(validation.staleFiles, undefined, validation.missingFiles)` | lucas |
| 13 | `src/cli/formatter.ts` | `escapeMermaidLabel` escapes `<` `>` after cut; CLI `describeUnresolvedImports` output picks up the bucket (no command/option change) | lucas |
| 14 | `docs/CLI.md`, `docs/ai-integrations.md`, `CHANGELOG.md` | C# `module` format, ambiguous bucket, INDEX_VERSION rebuild notice (AC12.3) | lucas |
| 15 | `src/mcp/worker/fileWatcher.ts:315-345` | `add`/`change`/`unlink`: after existing invalidation, `workerState.spider.reanalyzeDependentsOf(filePath, kind).catch(log.warn)` (fire-and-forget, replaces the `add`-only block at `:326`) | marco |
| 16 | `src/mcp/markdownViews.ts`, `src/mcp/toolDescriptions.ts` | 1.6 rendering and descriptions; marco runs `npm run sync:tool-descriptions` and owns the generated diff (`LmToolsService.ts`, `package.json`); `-- --check` shows no diff at hand-back | marco |
| 17 | `src/extension/services/ExtensionEventHub.ts:210` | create/change: after `reanalyzeFile`, `await reanalyzeDependentsOf(filePath, eventType)`; delete: after `handleFileDeleted`, `await reanalyzeDependentsOf(filePath, "delete")`, then refresh | kevin |
| 18 | `src/extension/services/BackgroundIndexingManager.ts:315` | `reindexStaleFiles(staleFiles, undefined, missingFiles)` | kevin |
| 19 | `scripts/bench-e2e.mjs` (+ `.d.mts`, `scripts/bench-corpora.json` untouched) | New target `csharp-generated` (deterministic generator, `--files`, >= 3000 `.cs`, namespaces/usings/partials, one edit file) | lucas |

Note: the handoff mentions "ReverseIndex deletedFiles"; the ADR puts `deletedFiles` on `reindexStaleFiles`. This spec follows the ADR (row 8, 12, 18).

Test ownership: each test file and fixture belongs to the owner of the code it tests (`tests/analyzer/**`, fixtures, CLI tests: lucas; `tests/mcp/**`: marco; `tests/extension/**` and `tests/vscode-e2e/**`: kevin).

## 3. Story to test mapping

Convention: `it("AC<n.m> ...")`. Fixtures under `tests/analyzer/fixtures/csharp-types/<case>/` (real files, no mocks). Test files: **TI** = `tests/analyzer/languages/csharpTypeIndex.test.ts`, **DI** = `tests/analyzer/languages/declarationIndex.test.ts`, **CP** = `tests/analyzer/CSharpParser.test.ts` (extend), **SP** = `tests/analyzer/Spider.test.ts`, **UI** = `tests/analyzer/utils/unresolvedImports.test.ts`, **RF** = `tests/analyzer/utils/resolveFileImports.test.ts`.

| Story | Test file(s) | Fixture(s) / notes |
| --- | --- | --- |
| S1 AC1.1-1.7 | TI | `declared-target`, `partial`, `folder-agnostic`, `decl-kinds` |
| S2 AC2.1-2.6 | TI | `same-namespace`, `parent-namespace`, `using-in-namespace` (+ ADR `directive-levels`, `directive-context`) |
| S3 AC3.1-3.4 | TI | `namespace-forms`, `global-namespace` (exact AC3.4 files) |
| S4 AC4.1-4.9 | TI | `using`, `global-using`, `using-static`, `alias-namespace`, `alias-type`, `alias-generic`, `ext-methods`; ADR `ambiguous-static-nested`; AC4.2 incremental half in AC14.6 row |
| S5 AC5.1-5.5 | TI | `nested`, `generics`; plus `parseFullName` cases in TI (`MyApp.Repo<T>`, `Map<TKey,TValue>`, `Outer<T>.Inner<U>`, `User`, `" | "`) |
| S6 AC6.1-6.6 | TI | `attribute` (+ `attribute-levels`), `expressions`, `base-types`; `color-color`, `name-collision` for member exclusion |
| S7 AC7.1-7.4 | TI | `comments-strings`, `name-collision`, `if-else-duplicate` |
| S8 AC8.1-8.5 | TI | `namesake-order` |
| S9 AC9.1-9.6 | TI (ambiguous module string), UI (bucket, count, examples, `next`, schema pins old fields), SP (`localTargetOf` stays null, report via `collectUnresolvedImports`), `SpiderDeadCodeScan.test.ts` (candidates lowered) | `ambiguous` |
| S10 AC10.1-10.2 | TI | `external` |
| S11 AC11.1 / 11.2-11.3 | CP (symbol not exported/absent: `expect("isFrameworkNamespace" in parser)` false, source-scan `src/` has no match) / TI | `framework-prefix` |
| S12 AC12.1 / 12.2 / 12.3 | TI (`edge-label`) / CLI + MCP black-box tests, `tests/extension` label data / docs diff | `edge-label` |
| S13 AC13.1 / 13.2 / 13.3 | DI+TI (injected `C:\Repo\...` and `c:/` keys, runs on every OS) / DI (both event orders, `readdir` exact-case) / TI | `declared-target`, `rename`, `crlf-bom` |
| S14 AC14.1-14.9 | SP + DI (settled warm == cold after each case; unrelated files count 0 via `reanalyzeDependentsOf` return value; first change after scan = all files once) | `incremental`, `rename` |
| S14 AC14.10-14.11 | `tests/vscode-e2e/suite/` new `csharpDependencies.e2e.test.ts` (edit, rename, delete, create; file graph and Architecture view) | fixture copy of `incremental` under `tests/vscode-e2e/fixtures/` |
| S14 hooks | `tests/extension/ExtensionEventHub.test.ts`: `reanalyzeDependentsOf` called on create, change, delete (delete after `handleFileDeleted`) | |
| S15 AC15.1-15.2 | `tests/mcp/fileWatcher.test.ts` (hook on add/change/unlink, warning on rejection), MCP integration test through `analyze_dependencies`/`find_referencing_files`/`get_index_status` after events ; edit F to use X then `find_referencing_files(X)` lists F with no prior query of F | `incremental`, `rename`, `ambiguous` |
| S16 AC16.1-16.2 | CLI test: run, edit/rename/delete/create, run again equals `--reindex` | `incremental` |
| S16 AC16.3 / 16.5 | `tests/analyzer/ReverseIndex.test.ts` (version 9 file rejected, 10 accepted) / DI (no file written under `.graph-it/`; two `parse` calls per file cold via spy) | |
| S16 AC16.4 | CLI test with truncated `.graph-it/cache` files: exit 0, warning naming the cache | existing cache fixtures |
| S17 AC17.1-17.5 | CP: exact edge-set equality for the 8 rows incl. `module` and line, reverse edges, cycle | `tests/fixtures/csharp-project` |
| S18 AC18.1-18.6 | CLI tests on `.cs` target (unknown file, outside workspace, unknown option), `broken`, `no-declarations` | `broken` (syntax error, binary/unreadable file), `no-declarations` |
| S19 AC19.1-19.2 | MCP tool tests (`isError` messages copied from current behavior) | `broken` |
| S20 AC20.1-20.2 | e2e suite (skip + warning surface; outside-workspace state) | `broken` |
| S21 AC21.1 | TI parity test: `Spider`, `IndexerWorker` `analyzeFile`, `treeAnalyzer` copy give equal edges for every `csharp-types/*`; CLI and MCP equality in black-box | all |
| S21 AC21.2-21.3 | `tests/analyzer/BranchWatchAnalyzer.test.ts` (extend): base and head, both orders, pairs only; copy's index released | `review-pr-move` |
| S21 AC21.4 | TI | `cycle` |
| S22 AC22.1-22.4 | bench (section 5) | |
| S23 AC23.1-23.2 | black-box (section 5) | |

ADR test-matrix rows not tied to a story are also required: `DI`: one scan under concurrent callers; `ready()` awaits `prepare`; failure resets the promise; ignore rules; `Foo.CS`/`.csproj`; oversize and throwing extraction skipped, counted, one warning; hash refresh; interning heap test (200 files x 200 KB, retained growth < 10 MB, `--expose-gc`); 5 000-level nesting binds without `RangeError`; names diff; `class`->`partial class`; `MyApp.Feature` returns only `Feature` writers; `FooAttribute` declared reaches `[Foo]` writer; global alias N1 case (`U`/`L`); out-of-root, `.git/` and ignored `obj/X.GlobalUsings.g.cs` return `[]` with no `readdir`. `SP`: 10 concurrent events re-analyse each file once with <= `indexingConcurrency` in flight; edit during stubbed cold build ends equal to fresh analysis; cold build rejects then queued edit still re-analysed; `dispose` releases the root (`getAnalyzer` returns a new instance); an ambiguous candidate moving between two files of one namespace refreshes `candidateFiles` (report key revision); resolver-config re-index rescans; `getReadOnlyDependencyGraph` on `partial`. `RF`: N targets, dedup, boundary per path, self drop only with `resolvePaths`. Source-scan guard test `tests/analyzer/ResolvePathCallers.test.ts` (TypeScript compiler API, enclosing function name, planted caller fails). `SpiderSymbolService` test: `.cs` `sideEffectTargets` calls no `parseImports`. `SpiderIndexingService.test.ts`: `deletedFiles` merge. `markdownViews` test `MyApp.Repo<T> | A.U` renders `MyApp.Repo\<T\> \| A.U`; `formatter` test: 60-char label ending `<T>` never splits `#lt;`.

## 4. Required ADRs

None new. ADR-886 covers every decision. Addenda to record in the same ADR file only if the developer deviates (then Antoine validates): the self-edge drop living in `resolveFileImports` (1.4) is an implementation detail of ADR D6 ("dropped"), not a deviation.

## 5. Estimate and hand-back checks

**Estimate: XL.** Reason: a new generic index plus a Roslyn-order binder over ~25 node forms, three watcher paths with a coalesced drain, a report contract change across CLI, MCP, LM and extension, and 25+ fixture cases. Suggested commit order (one PR, one session per block): (1) index + binder + `resolvePaths`/`resolveTargets` + S1-S12, S17; (2) incremental: `affectedBy`, drain, watcher hooks, `deletedFiles`, S13-S16, S21; (3) report and rendering, S9, docs; (4) bench + black-box.

Per story size: S1-S8 L (binder), S9 M, S10-S12 S, S13 S, S14-S16 L, S17 S, S18-S20 S, S21 M, S22 M, S23 M.

The developer returns nothing to Paul/Julien until all of these pass and the output is pasted in the PR "User-facing check":

1. Unit tests with the code, success and failure per new function; `npx vitest run` on each file above; `npm run test:coverage` (touched files >= 80 %).
2. Incremental, edit/rename/delete/create of a `.cs` declaring a used type, settled edges equal to `graph-it ... --reindex` cold: (a) VS Code watcher (unit with `ExtensionEventHub` + e2e `npm run test:vscode` targeted suite); (b) MCP watcher (`analyze_dependencies`, `find_referencing_files` after each event); (c) warm CLI run between two commands. Include the case-only rename and a burst of 10 events.
3. Corrupt input: truncated `.graph-it/cache` reverse-index file (exit 0, warning names the cache); binary and syntax-error `.cs` (counted skipped, others graphed); a cache written with `INDEX_VERSION` 9 rebuilt.
4. A/B bench with `scripts/bench-e2e.mjs`, runs interleaved A,B,A,B, `main` vs branch, on every corpus in `scripts/bench-corpora.json` (`typescript`, `typescript-large`, `python`, `rust`, `go`, `java`, `csharp`, `vue`, `javascript-react`): C# cold time, warm run, first-change latency and peak RSS within 10 %; warm restore after one edited `.cs` (cold CLI, edit, warm run) on `csharp` and `csharp-generated`, timed: it re-resolves every C# file once (untrusted baseline, AC16) and must stay below the cold time; other languages within noise (use `scripts/bench-compare.mjs`). Plus the synthetic corpus: `node scripts/bench-e2e.mjs --corpus csharp-generated --files 3000`, extension-host path included. Baseline: regenerated by the developer on `main` (the session-local report is not durable). Over 10 %: record the decision (ADR D3 option C, persist, or accept) with numbers (AC22.4).
5. Black-box as a user, fresh clones (no `obj/`, no `bin/`, so no generated `*.GlobalUsings.g.cs`) of Serilog and `jasontaylordev/CleanArchitecture`, cold then warm: `graph-it deps`, `reverse-deps`, `architecture`, matrix; MCP `analyze_dependencies`, `find_referencing_files`, `get_index_status`; failure cases of S18-S19 (unknown file, outside workspace, bad option, broken `.cs`, `no-declarations`). Plus the maintainer's private multi-project C# workspace (handoff names it): fresh local clone, cold and warm, same commands, edges spot-checked against the source, edit/rename/delete of a declaring file; results stay local, the PR gives only counts and verdict, never names or code.
6. Visual outputs at >= 50 units: open the Architecture view and the matrix on a workspace with >= 50 units (CleanArchitecture plus the generated corpus); check labels containing `<T>` in Mermaid and Markdown tables.
7. `graph-it check-architecture`: 0 violations, 0 unmatched files, no config warnings. `npm run build`, `npm run lint`, `npm run check:types`, `npm run sync:tool-descriptions` clean (no diff left), `npm run package && npm run package:verify` (no `.map`, WASM present; no new dependency expected).
8. Local Sonar on every modified file: 0 issues, with a witness file proving the analysis ran (cold 0 is not proof); S3776 <= 15, duplication < 3 %.
9. `docs/CLI.md`, `docs/ai-integrations.md` updated (AC12.3); `CHANGELOG.md` states the one-time rebuild of every cache (INDEX_VERSION 10).

## 6. Open questions

1. **Report cache key.** Decided: decision 1 below (key at `Spider.ts:656`).
2. **Bench coverage.** The baseline `report.json` holds only `csharp`, `typescript`, `python`, `go`, `java`. `rust`, `typescript-large`, `vue`, `javascript-react` need a fresh `main` baseline before check 4. `bench-e2e.mjs` has a TS-only `generated` target (`:45`, `:392`) and no C# generator: row 20 adds one. Whether an extension-host first-change metric already exists in `tests/vscode-e2e/bench` was not verified.
3. **Stories open question 2** (AC18.1/AC19.1 "existing message" wording for `.cs`) is still open: the tests pin current behavior.
4. **Self edge.** The ADR says a use of the file's own types "is dropped" without saying where. This spec drops it in `resolveFileImports` and `getReadOnlyDependencyGraph` only for analyzers with `resolvePaths` (1.4). Confirm.

## Orchestrator decisions on open questions (before devil review)

1. `Spider.getUnresolvedImports` cache: add the C# index revision counter to the cache key. Stale `candidateFiles` is a limit fixable in this PR, so it is fixed here.
2. Bench baseline: before the A/B run, the developer re-runs `scripts/bench-e2e.mjs` on `main` for the corpora missing from the baseline (rust, typescript-large, vue, javascript-react) and for the new `csharp-generated` target. A/B covers every corpus in `bench-corpora.json`.
3. AC18.1 and AC19.1: keep the existing message; the tests pin the current wording.
4. Self-edge drop: inside `resolveFileImports`, only for analyzers that define `resolvePaths`. TS behaviour unchanged.
5. Revised after Julien: `create` and `change` queue the changed C# file itself in the drain (1.5), so the MCP watcher is eager as ADR D7 says. Test: edit F to use X, `find_referencing_files(X)` includes F with no prior query of F.
6. Every decision above appears in 1.1-1.5, the change list and section 3 tests.
