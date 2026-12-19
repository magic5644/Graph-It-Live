# #958 .NET project files in the file views (spec r1, pending devil review)

Follows #957. Layers: shared (constants, one pure predicate), analyzer (model, parser, Spider, ReverseIndex, collector), MCP/CLI/LM (same executors), extension (VS Code graph, one warning, watchers), webview (no component change). Devs: Lucas (analyzer, shared, MCP/CLI), Emma (extension, E2E, docs). Reviews: nathan (untrusted XML, paths, caps), marine/antoine (ADR). Spec pending devil review (julien, marine); nothing here is validated yet. Anchors are symbols, not line numbers: re-grep before editing.

## 1. AC map

- A1 `.sln`/`.slnx` open: lists every project it names (`.csproj`, `.shproj`); solution folders are not nodes; other project types (`.fsproj`, `.vbproj`) are counted in a note, never dropped silently.
- A2 `.csproj` open: `ProjectReference` targets, explicit `Import` of `.props`/`.targets`/`.projitems`, implicit `Directory.Build.props`, `Directory.Build.targets`, `Directory.Packages.props`, compiled `.cs` (owner mapping, indexed files only).
- A3 Reverse: `.csproj`/`.props`/`.projitems`/`.shproj` get their solutions, projects and importers; a `.cs` gets its owning `.csproj`(s).
- A4 Missing, unreadable, malformed, unresolvable or capped input is visible on every surface; no silent truncation, no empty success.
- A5 CLI = MCP = VS Code: same lists and counts (parity test).
- A6 No regression: dead code, cycles, impact, architecture (nodes, edges, units, `unmatchedFiles`), review gate, summary counts of code edges byte-identical to `main`; only indexed-file totals rise (project-family files, D4(a), changelog).
- A7 Docs (`docs/features.md`, `docs/architecture-view.md`, README one line), complexity probe, changelog line for the changed `find_referencing_files` output.

## 2. Decisions (with the code that forces them)

D1. Edges enter through the existing pipeline. `SpiderDependencyAnalyzer.analyze` calls `analyzer.parseImports`, then `resolveFileImports` (which resolves every `Dependency.module` through `analyzer.resolvePaths`), then `dependencyCache` and `ReverseIndexManager.addDependencies`. `CSharpParser.parseImports` returns `[]` for a non-`.cs` today (`withBoundTree` guard `isCSharpSource`). New: for a project-family file (`isProjectFamilyFile`: `.csproj` plus the six) it awaits `index.ready()` then returns one `Dependency` per `FileLinks.linksOf(file)` (`module` = workspace-relative `/` path, `line` 1, `type` "project" or "contains"). `resolvePaths(fromFile, spec)` branches on `fromFile`: project-family goes to `CSharpProjects.resolveLink` (known project-family file or indexed `.cs`, nothing else; never stats), `.cs` keeps type-name resolution. `ambiguityOf`, `symbolUses`, `withBoundTree` return null/[] for project-family. A `missing` link resolves to `[]` and lands in the existing unresolved-imports record (`get_unresolved_imports`, `summary`); `resolveFileImports` keeps its `self` skip. `get_unresolved_imports` reads targets through `analyzer.localTargetOf(source, specifier, reads)` (`Spider.collectUnresolvedImports`), and `CSharpParser.localTargetOf()` returns null today (#774): add a branch for project-family sources only that returns the intended absolute path of a `missing` link (same path as the link, so the row matches it); `.cs` sources keep null (julien r2). These rows must carry no `reach`: `locateUnfollowedImports` (`utils/unresolvedImports.ts`) would give a `missing` target inside the importer's project folder (a `.sln`/`.csproj` folder is its own project folder, `PROJECT_MARKERS`) a reach, and `DeadCodeScanner.withUnresolvedImports` would lower dead `.cs` confidence below it (A6). Fix: add `.csproj .sln .slnx .props .targets .projitems .shproj` to `NON_CODE_EXTENSIONS` there, so the row is listed with no reach (julien r3). Test `CSharpProjectLinks > localTargetOf > missing link path, .cs null`; `McpProjectLinks > get_unresolved_imports lists the 3 QuikGraph.Samples rows`.

D2. Two extension lists, so code consumers cannot change (julien BLOCK 3, Q1). `SUPPORTED_FILE_EXTENSIONS` and `isSupportedSourceFile` stay as today (code, `.csproj` included) and keep feeding `ArchitectureGraphBuilder`, `DeadCodeTextIndex.collect`, `PathResolver` extension probing, `ReviewCache`, `SpiderSymbolService` scope scans, `ReferencingFilesFinder`, call-graph collectors: A6 holds by construction, `unmatchedFiles` stays 0. New in `shared/constants.ts`: `DOTNET_PROJECT_FILE_EXTENSIONS`, `INDEXED_FILE_EXTENSIONS` (= code + six), `VIEWABLE_SOURCE_EXTENSIONS` and `VIEWABLE_SOURCE_FILE_REGEX` (= `SUPPORTED_SOURCE_EXTENSIONS` + six; `SUPPORTED_SOURCE_FILE_REGEX` is unchanged because `ReviewGateAnalyzer` uses it), `isProjectFamilyFile`. New in `SourceFileFilters`: `isIndexedFile(name)`; in `SourceFileCollector`: `collectIndexedFiles(root)` = `collectFiles(root, isIndexedFile)` minus project-family files whose path under the root has a segment in `DOTNET_SKIPPED_DIRECTORIES` (`node_modules`, `bin`, `obj`, `.git`; new pure `inDotnetSkippedDirectory(relativePath)` in `workspaceBoundary.ts`). The indexed list is used ONLY by: `SpiderIndexingService.buildFullIndex`, `IndexerWorker` walk (`walkSourceFilesAsync`, same skipped-directory rule), `IndexCache.open` and `cli/runtime` `collectSourceFiles` (warm validation must list project-family files, the CLI has no watcher), MCP `fileWatcher` `WATCHED_EXTENSIONS`, `SourceFileWatcher` + `WATCH_GLOB` (add the six; its `isIgnored` also drops project-family files under the skipped directories, relative to the workspace folder). The viewable regex replaces `SUPPORTED_SOURCE_FILE_REGEX` in `GraphProvider`, `ExtensionEventHub`, `MessageDispatcher` (node click); package.json editor-title `when` and `tests/extension/packageContract.test.ts` follow `VIEWABLE_SOURCE_EXTENSIONS`; `EXTENSION_COLORS` gets the six (csharp colour). `LanguageService.detectLanguage` maps the six to `Language.CSharp` (never to symbol analysis: `SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS`, `DEAD_CODE_EXTENSIONS`, `LANGUAGE_BY_EXTENSION` for call graphs stay as is, `CallGraphViewService` null-language rule extends from `.csproj` to the six). `PROJECT_MARKERS` csharp already lists `*.sln`, `*.slnx`: no change, a test pins it. A changed project-family file now counts as supported in `BranchWatchAnalyzer` and `GraphProvider` validation exactly as a changed `.csproj` does today (test). `.props`/`.targets`/`.projitems`/`.shproj`/`.sln` stay architecture non-nodes. Q1: a project-family file nobody imports is a node with a note `imported by no project or solution` (props, targets, projitems, shproj only).

D3. Two `DependencyType` members: `"project"` (ProjectReference, Import, shared, implicit) and `"contains"` (solution lists a project, project compiles a `.cs`); ONE `contains` for both (julien Q3), the kind lives on `ProjectLink`, a test pins that a solution containing a project that references back makes no cycle. `fileEdge` (`SpiderGraphCrawler.ts`) maps `"contains"` to `relationType: "containment"`; `"project"` stays a dependency edge (a ProjectReference or Import cycle is a real cycle). `ImportType` is a plain alias of `DependencyType` in `mcp/types.ts` (no Zod enum): the new values arrive with it; golden JSON tests pin the exact output.

D4. Read boundary by storage, not by filters (julien BLOCK 1 and 2). One place decides, with the exact signatures of section 3:
(a) `ReverseIndex.addDependencies` routes each dependency by `isProjectLink(dep)` into SEPARATE maps `projectReverse` (target to source to entry) and `projectForward`; `reverseMap`/`forwardMap` hold code edges only, exactly as today. `getReferencingFiles`, `getCallerCount` (still `sourceMap.size`, O(1)), `getFreshDependencies` and every caller of them (about 15: `SpiderSymbolService` x11, `SpiderNameUseScan`, `GraphContextRetriever`, `SpiderBuilder`, `LmToolsService`, `SymbolViewService`, `ReviewGateAnalyzer`, `Spider.getIndexedReferencingFiles`) are unchanged by construction: no audit per caller. `removeDependenciesFromSource` clears both pairs; lazy empty-map cleanup stays. `fileHashes`/unresolved/out-of-root records are shared (a project-family file is indexed like any file). `getIndexedFiles()` (`fileHashes` keys) is NOT unchanged: it now lists project-family files (julien r1 N2). Its consumers: `Spider.reindexStaleFiles` (re-analyses them: intended), `resolverConfigFiles` and `filesOutsideProjects` (must keep ignoring them: both filter by name or `.cs`, a test pins it), the unresolved-report key (project-family missing targets join it: intended, D1). Counts that rise and get a changelog line: indexed-file totals of `scan`, `summary` and the status bar; on QuikGraph +the project-family files indexed (measured at hand-back, stated in the DoD). Edge, architecture, dead-code and cycle outputs stay byte-identical.
(b) `SpiderDependencyAnalyzer.analyze(file, options?: { projectLinks?: boolean })`: the cache holds everything (worker results included, `SpiderWorkerManager` sets it); default returns `codeOnly(deps)` (same array when it holds no project link); `Spider.analyze` and `analyzeFromIndex` keep their signatures and default. This is the only reader of `dependencyCache.get`.
(c) New opt-in readers (the whole list): `Spider.getProjectLinks(file)`, `Spider.findProjectLinksTo(target)`, `Spider.getProjectLinkCount(target)`, `crawl`/`crawlFrom` option `projectLinks`, `LanguageService.projectNotes(file)`. Callers that pass the opt-in: MCP `analyze_dependencies`, `find_referencing_files` (`executeFindReferencingFiles`), `crawl_dependency_graph` (`crawlDependencyGraph`); LM twins (`LmToolsService` references, analyze and crawl twins); VS Code `GraphViewService` crawl, `NodeInteractionService` expand (`crawlFrom`), Find References (`findReferencingFiles` site), `parentCounts` (`GraphViewService`, `NodeInteractionService`): `getCallerCount + (isProjectFamilyFile(node) ? getProjectLinkCount(node) : 0)`, so a `.cs` node badge stays code-only (the owning project is one Find References away). Every other Spider method is default. An invariants test enumerates the public Spider read methods on a fixture with a `.csproj` and asserts none returns `isProjectLink` (julien BLOCK 1).
(d) Crawl: a `contains` target is drawn but not expanded (a leaf: no `analyze` of up to 200k `.cs`); `project` targets are followed. One crawl charges the nodes it adds through project links to `MAX_PROJECT_CRAWL_NODES = 5000`; past it the crawl stops adding them and returns `notes: ["crawl stopped at 5000 files reached through project links (limit); open one project for the rest"]`. `onlyUsed` never verifies or drops a `project`/`contains` edge (kept, like an unverifiable one); test.
(e) Q2 no empty success: `findProjectLinksTo` returns `{ links, notes, complete }`; `complete` is false when the reverse index is disabled (`graph-it-live.enableBackgroundIndexing` off in VS Code) or `hasEntries()` is false. CLI and MCP index on demand (every command restores and re-analyses), so they are complete; when incomplete the executor adds the note `project links not listed: the reverse index is off (setting graph-it-live.enableBackgroundIndexing) or not built; run graph-it scan` and Find References shows the same text as its warning. The fallback scan (`getFallbackReferencingFiles`) never finds project links; the note is why. Test with the index disabled.

D5. Model gives files, not folders. `DotnetRef` is folder-keyed and deduped per folder pair, `solutionProjects` keeps the first solution only (`listed`, unchanged: it feeds units), `run.imports` is dropped after `build`. New optional `DotnetGraph.links?: readonly ProjectLink[]` and `known?: ReadonlySet<string>` (lower-case workspace-relative project-family files read) filled at the existing resolution points, no second resolution: `solutionProjects` (links for every solution, deduped per solution and target; a listed project file that exists but is unreadable or malformed — in `failed` — still gets its `contains` link, and the solution gets the note `N listed projects unreadable: <first names>` (julien r1 N1: the `.sln` view never shows 14 of 15 silently); a listed file that does not exist gives a `missing` link as for references), `resolveReference` (reference link; `missing` link only when `missingReason` fires, the target is not in `failed`, and the intended path passes the length rule of section 5), `sharedEdges` (importer to `.projitems`, kind shared; plus a `.shproj` to `.projitems` link per checked `.projitems` whose folder is a listed shared project's folder), `importsOf` in `dotnetBuildProps` (`run.imports` targets: props/targets/csproj imports, `conditional` kept, `skip` and `warning` results give no link), `orderOf` (implicit `from === ""` chain: the nearest `Directory.Build.props`; `Directory.Packages.props` likewise; `Directory.Build.targets` through `nearest(run, "Directory.Build.targets", folder)` as an implicit link, file not read, existing note `Directory.Build.targets above (not read)`). Dedup: one link per (from, to); explicit beats implicit. `$(Prop)` not resolvable, wildcard, absolute, escaping-root and symlink targets: no link, the existing warning becomes the note (A4). Optional fields: old literals and goldens stay valid.

D6. Compiled `.cs`. `FileOwners.ownersOf` returns folders; add `projectFilesOf(file): readonly string[]` (sorted code-unit `.csproj` files, from `owning()`, same memo). `CSharpProjects.compileTable()` builds ONE table per (model identity, `DeclarationIndex.membershipRevision`): `indexedFiles()` is called once (it sorts), `projectFilesOf` once per indexed `.cs`, `MAX_COMPILE_LINKS_TOTAL` is charged while recording (section 5). `membershipRevision` is new: it increments only when `entries.set` adds a NEW key or `entries.delete` removes one (not `revision`, which moves on every declaration change). The table's `FileOwners` is created with the indexed list so its `warnings` (compile items matching no analysed file) become per-project notes. Only indexed in-root `.cs` files can be listed (ignore rules apply): the docs and the CLI help say `compiled files = analysed .cs files`.

D7. Disclosure. (a) Missing in-root target: unresolved-imports report (existing code); counts of `get_unresolved_imports`/`summary` change only in workspaces with dangling project-family targets (changelog). (b) Everything else the model warns about: `FileLinks.notesOf(file): { problems: string[]; info: string[] }`. `problems` = the file's own warnings (compare `shown(file)`, the key `cleaned` writes), every `"."` warning (run-wide cuts and the `N more project file warnings not shown (limit 500)` line `cleaned` appends), `project links incomplete (run limit); see graph-it summary` when the project has `incomplete`. `info` = implicit links (`implicit: <path>`), conditional imports, `Directory.Build.targets above (not read)`, the Q1 note, `projitems` fixed line `its files are listed under each importing project`, other-project-type counts. Output: `AnalyzeDependenciesResult.notes?`, `FindReferencingFilesResult.notes?`, `CrawlDependencyGraphResult.notes?` (additive, project-family and project-link results only, at most 20 lines then `+N more`), same text in CLI `tool`. Every note passes `shown`/`printable`; the identity key (`module`, `path`) is never passed through `shown`. (c) VS Code: no webview change (`ShowGraphMessage` has no notice channel): when the root is project-family and `problems` is non-empty or a cap hit, `GraphViewService` shows ONE `showWarningMessage` per (root, model revision) with the count, the first problem, and the command with the path single-quoted (`'` escaped as `'\''`) through `shown`, or the command without a path plus the file name on its own line. (d) Output cap: forward `contains` links of one file are returned sorted by path, at most `MAX_PROJECT_LINKS_SHOWN = 1000`; the note says `N compiled files not listed (limit 1000); find_referencing_files on a .cs still returns its project`. The cap sits in `Spider.getProjectLinks`, so all surfaces agree. QuikGraph max is 265.

D8. Invalidation (julien BLOCK 4, nathan MEDIUM 3). `ILanguageAnalyzer.affectedBy?(filePath, event?: "create" | "change" | "delete")`; `LanguageService.affectedBy`, `Spider.queueDependentsOf` (it already receives the event), the wrapper closures in `Spider` and `SpiderBuilder`, and `SpiderIndexingService.withAffectedFiles` pass it: `withAffectedFiles` passes `"delete"` for `deletedFiles` and `undefined` for `staleFiles` (create-or-change, as the warm CLI run cannot tell). `CSharpParser.affectedBy`: (i) project-family file (`.csproj` and the six): reload the model (`CSharpProjects.reload`, widened as below), then return every project-family file whose `FileLinks.signature` changed between the old and the new model (compare per file, union of both key sets), plus today's `.cs` scope result for `.csproj`/props; (ii) `.cs` with `create`, `delete` or `undefined`: the `projectFilesOf` projects (owners come from the path string, a deleted path still maps); a `change` event adds nothing. `CSharpProjects.knows(file)` becomes `graph.known.has(lower(rel))`; `reload` takes `getDotnetGraph` when the model knows the file and `rebuildDotnetGraph` ONLY on: `create` of a name the walk collects (`.sln`, `.slnx`, `.csproj`, `.shproj`, `Directory.Build.props`, `Directory.Build.targets`, `Directory.Packages.props`), or a created file that is the `to` of a `missing` link; any other event for an unknown file returns `[]` (so 20 `obj/x.nuget.g.props` events cost 0 rebuilds). Reverse index `INDEX_VERSION` 11 to 12: cached `.csproj` entries have 0 edges and are mtime-fresh, they would never be re-read.

D9. Webview: no component change. `GraphEdge.relationType: "containment"` is already drawn (`graph-types.ts`); node colour comes from `EXTENSION_COLORS`. E2E reads nodes through `graph-it-live.fileGraphNodeMetadata`, edges and notes through ONE new context key `graph-it-live.fileGraphEdges` (E2E-only, registered beside `fileGraphCycles` in `CommandRegistrationService`, no new command, no webview ack).

D10. `analyze_dependencies` on a `.sln` fails today with "Unsupported language" (`LanguageService`); after D2 it works. CLI help and MCP descriptions list `.sln .slnx` and project-family files (`npm run sync:tool-descriptions`). Tools that cannot use project-family files (`generate_codemap`, `analyze_file_logic`, `query_call_graph`, symbol tools) keep their existing unsupported/empty-state message; matrix test.

D11. Same-round fix, existing unreleased code (nathan HIGH, neutral wording): bounded solution-folder labels. `parseSln` `groupOf` joins the folder chain per entry (each entry nested at depth 200 under 4 KB folder names allocates about 800 KB and is kept in `entries`/`listed`). Fix: memo the label per folder GUID (`Map<guid, string>`), built parent-first, cut at `MAX_SHOWN` (200) characters with an ellipsis while building; an entry points at the shared string (O(1) per entry). `MAX_XML_DEPTH` stays the chain bound.

## 3. Interfaces

```ts
// shared/constants.ts (pure, no I/O)
export const DOTNET_PROJECT_FILE_EXTENSIONS = ['.sln', '.slnx', '.props', '.targets', '.projitems', '.shproj'] as const;
export const INDEXED_FILE_EXTENSIONS = [...SUPPORTED_FILE_EXTENSIONS, ...DOTNET_PROJECT_FILE_EXTENSIONS] as const;
export const VIEWABLE_SOURCE_EXTENSIONS = [...SUPPORTED_SOURCE_EXTENSIONS, 'sln', 'slnx', 'props', 'targets', 'projitems', 'shproj'] as const;
export const VIEWABLE_SOURCE_FILE_REGEX: RegExp;
export const isProjectFamilyFile = (file: string): boolean => /* .csproj or one of the six, case-insensitive */;
export const MAX_PROJECT_LINKS_SHOWN = 1000;
export const MAX_PROJECT_CRAWL_NODES = 5000;

// analyzer/types.ts
export type DependencyType = "import" | "require" | "export" | "dynamic" | "side-effect" | "mod" | "project" | "contains";
export const isProjectLink = (dep: Pick<Dependency, "type">): boolean => dep.type === "project" || dep.type === "contains";
export interface ProjectNotes { problems: string[]; info: string[] }
export interface ProjectLinksResult { links: Dependency[]; notes: ProjectNotes; complete: boolean }
interface ILanguageAnalyzer { affectedBy?(filePath: string, event?: "create" | "change" | "delete"): Promise<string[]> }

// analyzer/architecture/dotnetProjects.ts (additive)
export type ProjectLinkKind = "solution" | "reference" | "import" | "shared" | "compile";
export interface ProjectLink {
  from: string;            // workspace-relative project-family file
  to: string;              // workspace-relative target; the intended path when missing (<= MAX_LINK_PATH_CHARS)
  kind: ProjectLinkKind;
  implicit?: true;         // Directory.Build.props|targets, Directory.Packages.props
  missing?: true;          // inside the root, not found
  conditional?: true;      // Import with a Condition (read, not evaluated)
}
interface DotnetGraph { links?: readonly ProjectLink[]; known?: ReadonlySet<string>; }
export const MAX_SOLUTION_ENTRIES = 1000;            // contains links stored per solution; resolution uncapped as main
export const MAX_SOLUTION_ENTRIES_TOTAL = 20_000;    // contains links run-wide, its own counter, never refBudget
export const MAX_COMPILE_LINKS_TOTAL = 200_000;     // compiled .cs links recorded run-wide, charged while recording
export const MAX_PROJECT_LINK_ENTRIES = 500_000;    // project-link entries accepted from a restored cache
export const MAX_LINK_PATH_CHARS = 1024;

// analyzer/architecture/dotnetFileOwners.ts
interface FileOwners { projectFilesOf(file: string): readonly string[]; }

// analyzer/architecture/dotnetProjectLinks.ts (new, pure, no fs)
export interface FileLinks {
  linksOf(file: string): readonly ProjectLink[];     // sorted by to (code unit), then kind; compile links excluded (table)
  notesOf(file: string): ProjectNotes;
  signature(file: string): string;
  files(): readonly string[];                        // every project-family file the model knows
}
export function createFileLinks(graph: DotnetGraph): FileLinks;

// analyzer/languages/csharpProjectScope.ts (CSharpProjects)
linksFor(file: string, indexedCs: readonly string[]): { links: readonly ProjectLink[]; notes: ProjectNotes };
compileTable(index: { indexedFiles(): string[]; membershipRevision: number }): ReadonlyMap<string, readonly string[]>;
resolveLink(fromFile: string, specifier: string): string | null;   // known project-family file or indexed .cs only

// analyzer/ReverseIndex.ts (INDEX_VERSION 12; SerializedReverseIndex gains optional projectReverseMap)
getProjectLinksTo(target: string): Dependency[];
getProjectLinkCount(target: string): number;       // O(1): projectReverse size
getProjectLinksFrom(source: string): Dependency[]; // fresh only, like getFreshDependencies

// analyzer/Spider.ts + SpiderDependencyAnalyzer
analyze(file: string, options?: { projectLinks?: boolean }): Promise<Dependency[]>;   // SpiderDependencyAnalyzer only; Spider.analyze unchanged
getProjectLinks(file: string): Promise<ProjectLinksResult>;      // forward, project-family files; capped + notes
findProjectLinksTo(target: string): ProjectLinksResult;          // reverse, project links only
getProjectLinkCount(target: string): number;
crawl(start: string, options?: { maxDepth?: number; signal?: AbortSignal; projectLinks?: boolean }): Promise<{ nodes: string[]; edges: GraphEdge[]; nodeLabels?: Record<string, string>; notes?: string[] }>;

// mcp/types.ts (additive)
interface AnalyzeDependenciesResult { notes?: string[] }
interface FindReferencingFilesResult { notes?: string[]; /** `.cs` target only: its owning `.csproj` files, workspace-relative; counts stay code-only (Q4). */ owningProjects?: string[] }
interface CrawlDependencyGraphResult { notes?: string[] }
```
`Dependency.path` absolute normalized. `line` is 1 (the model keeps no lines; shortcut, upgrade when the XML scan exposes offsets). Implicit/conditional/missing flags reach surfaces as notes only (no new `Dependency` field, nothing extra to serialize). `ReverseIndexEntry` project entries use the same shape; `deserialize` validates them (section 5).

## 4. Data flow

Cold: `IndexerWorker` walks with `isIndexedFile` and the skipped-directory rule, calls `parseImports` per project-family file on the worker's own model (registry is per thread: `getDotnetGraph`; workers already build it for `.cs`, so no new model per worker: A/B proves it), and its own declaration index (`index.ready()` first, `indexedFiles()` once per table). Warm: reverse index restore; files mtime-fresh are skipped (hence the version bump); offline `.cs` add/delete reaches `withAffectedFiles` (stale list, `undefined` event; deleted list, `"delete"`) which queues the owning `.csproj` (D8). `parseImports` of a project-family file reads the held model (`CSharpProjects.ensure()`), never `getDotnetGraph` per call (it re-stats every stamped file). Query: MCP `analyze_dependencies` goes `spider.getProjectLinks(file)`; `find_referencing_files` merges `findReferencingFilesThroughBarrels` with `findProjectLinksTo` (sorted by `relativePath`, code unit); VS Code crawl passes `projectLinks`. Watchers: both call `spider.reanalyzeDependentsOf(file, event)` into `queueDependentsOf` and `affectedBy`; the MCP `fileWatcher` invalidates lazily then queues dependents, the extension (`ExtensionEventHub`) eagerly: both end in the same `queueDependentsOf`. A created target of a `missing` link re-resolves through `getUnresolvedImportersOf` (existing).

## 5. Untrusted input: one bound per input class (nathan)

| Input class | Bound (scope, unit) | Test |
| --- | --- | --- |
| `.sln`/`.slnx` text | `MAX_FILE_BYTES` 2 MiB per file, `MAX_SOLUTION_FILES` 500 per run | existing |
| Solution entries | resolution stays exactly as main (every entry resolved, linear, bounded by `MAX_FILE_BYTES` per file and `MAX_TOTAL_BYTES`; `listed`, units and groups unchanged, nathan r1). The new caps bound only the NEW outputs: `MAX_SOLUTION_ENTRIES` 1000 `contains` links and per-solution warnings stored per solution, `MAX_SOLUTION_ENTRIES_TOTAL` 20,000 links run-wide, own counter; past either, no more links are stored and the solution note says `N listed projects not linked (limit)`; `refBudget` untouched | `dotnetProjectLinks.test.ts > solution > 1500 projects: units identical to main, 1000 links, note names 500`; `> 21 solutions x 1000 entries: every ProjectReference still read, units identical to main, solution notes name the cut` |
| Solution-folder labels | memo per folder GUID, cut at `MAX_SHOWN` (200) while building; `MAX_XML_DEPTH` chain | `> sln folders > 2 MiB, 200 nested 4 KB folders, 6000 entries: under 1 s, RSS under 150 MB, label ends with the ellipsis` |
| Other project types in a solution | one note per solution with counts per extension (`.fsproj`, `.vbproj`, other), never a warning per entry | `> sln > fsproj and vbproj entries are counted in one note` |
| `ProjectReference` | unchanged `MAX_REFS_PER_PROJECT`, `MAX_REFS_TOTAL`; a link only for a read reference; a cut sets `project.incomplete` and the note | `> reference > run-wide cap` |
| `Import` chain | `MAX_IMPORTS_PER_FILE` 20, `MAX_IMPORT_DEPTH` 10, `MAX_PROPS_PER_PROJECT` 50, `MAX_PROPS_PER_RUN` 2000, `MAX_PROJITEMS_FILES` 2000; links come from reads that passed these | `> import > chain deeper than 10 gives links up to the cut and a note` |
| Path text of a link | `resolveInclude` (refuses NUL, absolute, drive, `..` escape), `readProjectText` canonical root check and lstat; a `missing` link only when the resolved path is at most `MAX_LINK_PATH_CHARS` (1024) chars and `MAX_PATH_SEGMENTS` segments, else note only; `resolveLink` answers known files or indexed `.cs`, never stats | `> path > escape, absolute, symlink, NUL give no link and a note`; `> missing > 100k-char Include: no link, one note`; `parseImports` of a symlinked `x.props` pointing outside opens nothing (fs spy) |
| Compiled `.cs` table | work: once per (model, membership revision), `indexedFiles()` once, `projectFilesOf` once per file (`MATCH_STEPS_PER_FILE`, `MAX_PATH_SEGMENTS`); size: `MAX_COMPILE_LINKS_TOTAL` 200,000 charged WHILE recording (stop recording past it, mark the remaining projects `compiled files not listed (run limit)`); shown: `MAX_PROJECT_LINKS_SHOWN` | `> compile > run cap notes every omitted project`; probe shapes of section 9 |
| Notes | 20 lines then `+N more`; run-wide `"."` warnings reach every project-family file; `cleaned` 500 warnings gives the `N more` line | `> notes > 2001 .projitems: the importer past the cap has the note`; `> 600 warnings: file 550 has the incomplete note` |
| Watcher events | project-family files under `DOTNET_SKIPPED_DIRECTORIES` are not indexed or watched; unknown-file events rebuild only for walk names or a `missing` target | `> watch > 20 obj/x.nuget.g.props events: 0 rebuildDotnetGraph calls, obj files are not nodes` |
| Cached reverse index | `deserialize`: `projectReverseMap` optional; entries need `type` in `project`/`contains`, string `sourcePath`, finite `line` at least 1, `module` at most 4096 chars, at most `MAX_PROJECT_LINK_ENTRIES` 500,000 in all; a `project`/`contains` entry found in the code `reverseMap` returns null too (a forged cache never crosses the D4 storage split, nathan r1); anything else returns null (rebuild) and logs | `ReverseIndex.test.ts > corrupt project section > truncated, wrong type, non-array, over cap`; `> project type inside the code map: null, rebuild` |
| Malformed XML / binary | existing `maskXml`, `scanXml` depth `MAX_XML_DEPTH`; a read failure is a note and no link | `> malformed > note, no throw` |
| Hostile names (control chars, U+202E, U+200D, 10k chars) | `shown`/`printable` on notes; `module`/`path` identity never through `shown`; escaped at render; CLI text/json/markdown/toon, MCP, VS Code warning, workspace-relative | black-box (section 11) |

## 6. Surfaces

MCP/CLI: `analyze_dependencies` (+`notes`), `find_referencing_files` (+`notes`; on a project-family target `referencingFiles`/`referencingFileCount` hold its project links (no code importers, never an empty success); on a `.cs` they stay code-only and the owning projects go to the additive `owningProjects?: string[]` field, so 0 importers still reads as unused (julien + nathan r1, Q4); changelog line), `crawl_dependency_graph` (+`notes`), `get_unresolved_imports`; CLI `tool` runs the same executors. VS Code: file graph for the active `.sln`/`.csproj`, node click on project-family files, Find References, parent counts, one warning. New failure texts follow user-contract: one line, what was received, next step, workspace-relative paths.

## 7. Split and estimate

One PR, three commits (analyzer+shared, MCP/CLI/LM, extension+E2E+docs); the boundary of D4 makes the analyzer commit inert for every existing surface, so a split would be safe but doubles review and CI. Estimate: XL (r0 said L). Reason: storage split plus a new invalidation path with a warm-restore case, reverse-index version bump and corrupt-cache validation, collector/watcher/extension-list changes, same-round fix of unreleased code, probe extension, three surfaces and an E2E suite with a visual check. Open question Q5 asks the human whether to split at the commit seam.

## 8. Required ADRs

ADR-886 addendum #958 (Antoine): project links as `Dependency.type`, separate reverse-index storage and default-drop in `analyze`, two extension lists (code vs indexed), `INDEX_VERSION` bump, `affectedBy` event parameter and `membershipRevision`. Marine challenges the opt-in list.

## 9. Definition of Done

Fresh QuikGraph clone at 9cd6b49, measured on `main` 418c4d1c with the CLI and a probe of the owner mapping (the probe is a proxy: the true values must be re-measured in the PR). Baseline: 639 files indexed, 3644 file edges (1637 intra-unit, 2007 inter-unit), 16 units, cold `scan` 5.9 s (3 runs), warm 0.66 s; `QuikGraph.Graphviz.csproj` 0 dependencies; the `.sln` fails "Unsupported language".
- `QuikGraph.sln`: 15 `contains` links (12 `.csproj` and 3 `.shproj`), 3 solution folders (Misc, Libs, Tests) not nodes, 0 missing, 0 problems. `src/Tmp/QuickGraphFS/QuickGraphFS.sln`: 0 links and one note `1 .fsproj entry not listed`.
- `QuikGraph.Graphviz.csproj`: 1 `project` link to `src/QuikGraph/QuikGraph.csproj`; 1 implicit import `src/Directory.Build.props` (the nearest; no `Directory.Build.targets`, no `Directory.Packages.props` in the clone); 0 explicit imports; 56 `contains` (51 own + 5 of `QuikGraph.CommonInternals.projitems` imported by `src/Directory.Build.props`), equal to the owner mapping (not to the unit's 52 files); 0 problems.
- `QuikGraph.csproj`: 265 `contains` (260 + the same 5); `src/Tmp/QuikGraph.Samples/QuikGraph.Samples.csproj`: 3 `missing` links (two `QuickGraph` typos and a wrong relative depth, all inside the root), 3 problems; they appear in `get_unresolved_imports`.
- `src/Directory.Build.props`: forward 2 (root `Directory.Build.props` by the `GetPathOfFileAbove` idiom, `QuikGraph.CommonInternals.projitems`); reverse 7 (the `.csproj` under `src/`, implicit). Root `Directory.Build.props`: reverse 2 (`src/` and `tests/` props), forward 1 (`build/BuildSetup.props`).
- Reverse: `QuikGraph.csproj` returns `QuikGraph.sln` plus 5 `.csproj` (Graphviz, MSAGL, Petri, Serialization, Tests) = 6 (Samples names it with a wrong relative depth: a `missing` link, so no reverse row); `QuikGraph.CommonInternals.projitems` returns 5 importers (`src/Directory.Build.props`, the `.shproj`, `QuikGraph.Data.Tests`, `QuikGraph.Graphviz.Tests`, `QuikGraph.MSAGL.Tests`); a `.cs` of `QuikGraph.Graphviz` returns exactly `QuikGraph.Graphviz.csproj`; `DisposableHelpers.cs` (shared) returns every owner (15 files in the three shared projects have more than one owner).
- `QuikGraph.CommonInternals.shproj` shows its system imports (`$(MSBuildExtensionsPath...)`) as problems, not links.
- CLI = MCP = VS Code context key: identical sets (parity test) on the fixture and on this corpus.
- 0 regression against `main` on QuikGraph and the `typescript` corpus: `check-architecture` (0 violations, 0 unmatched), `architecture --level units` byte-identical (639 nodes, 3644 edges, 16 units), cycles, dead-code, `review-pr`, impact, `get_unresolved_imports` code rows plus the 3 QuikGraph.Samples project rows; indexed-file total 639 -> 650 (+11 project-family files indexed: 2 `.sln`, 3 `.props`, 3 `.projitems`, 3 `.shproj`; the 3 `build/*.props` sit in a skipped directory as on main; `.csproj` already counted), measured at hand-back 1. A/B `scripts/bench-e2e.mjs --corpus typescript,csharp,generated`: code-edge counts identical; QuikGraph cold `scan` at most 6.5 s (+10 %), warm at most 0.76 s (+15 %); `typescript` within noise (10 %).
- Complexity (julien BLOCK 7): new template `scripts/complexity/dotnet.json` plus a probe command `project-links` (`tool analyze_dependencies --filePath <entry>`) in `scripts/complexity-probe.mjs`; the workspace is generated with `generateCsharpCorpus(root, files, { projects })` exported by `scripts/bench-e2e.mjs`. Shapes at N and 2N: `files` (`.cs` count, one project), `projects` (P projects, `.sln` entries), `one-folder` (P projects in one folder x F files), `warm-burst` (1000 `.cs` content edits, then every `.csproj` re-parsed). Run `node scripts/complexity-probe.mjs --language dotnet --max-ratio 2.0` (and the default 2.2 that `aidd:prepush` uses): work and CPU ratio at most 2.0, wall clock and RSS reported.
- Never traded: path security (CWE-22, CWE-400), no silent truncation, code-consumer regressions (dead code, cycles, impact, architecture), touched-file coverage 80%, 0 new Sonar issue.

## 10. Tests

- tests/shared/constants.test.ts > project family > `SUPPORTED_FILE_EXTENSIONS` unchanged, `INDEXED_FILE_EXTENSIONS`, viewable regex, watch glob, colours, `isProjectFamilyFile` (A1, D2)
- tests/extension/packageContract.test.ts > editor-title when matches `VIEWABLE_SOURCE_EXTENSIONS`, call-graph languages exclude the six (D2)
- tests/analyzer/SourceFileCollector.test.ts > collectIndexedFiles > skipped directories drop project-family files only, `collectAllSourceFiles` unchanged (D2, A6)
- tests/analyzer/architecture/dotnetProjectLinks.test.ts > solution > lists projects and shproj, slnx, two solutions, first-wins only for units (A1)
- same > sln caps > 1001 entries; 21 solutions x 1000; fsproj/vbproj note; folder labels bounded (D11, section 5)
- same > reference / import / shared / implicit > each kind, conditional, missing, malformed target, `$(Prop)` and wildcard no link (A2, A4)
- same > notes > own, run-wide, 500 cut, incomplete project (D7)
- same > determinism > order stable, one link per pair, explicit beats implicit (D5)
- same > solution > malformed and unreadable listed `.csproj`: `contains` link kept, solution note `N listed projects unreadable`; listed file absent: `missing` link (julien r1 N1)
- tests/analyzer/Spider.test.ts > getIndexedFiles > project-family files listed; `resolverConfigFiles` and `filesOutsideProjects` ignore them (julien r1 N2); `resolverConfigFiles` filters nothing itself (`configFingerprint.ts` takes the folder of every indexed file), so the `Spider` call sites pass `getIndexedFiles()` without `isProjectFamilyFile` files (julien r2)
- same > solution > unreadable listed `.csproj` with other casing in the `.sln`: link uses the on-disk path from `found.projects`; `missing` solution links count in `MAX_SOLUTION_ENTRIES`; unreadable note cut at 5 names through `shown` (nathan r2 LOW)
- tests/analyzer/CSharpProjectLinks.test.ts > localTargetOf > missing project link returns its intended path, `.cs` source null (D1)
- tests/mcp/McpProjectLinks.test.ts > get_unresolved_imports lists the 3 QuikGraph.Samples-shaped rows, no reach (D1)
- tests/analyzer/deadcode/DeadCodeProjectLinks.test.ts > `.sln` listing a missing project inside its own folder leaves dead-file confidence and reasons unchanged (A6, julien r3)
- tests/mcp/findReferencingFiles.test.ts > `owningProjects` capped at `MAX_PROJECT_LINKS_SHOWN` with a note on the cut (nathan r2 LOW)
- tests/mcp/findReferencingFiles.test.ts > `.cs` target: `referencingFileCount` code-only, `owningProjects` lists the `.csproj`; `.csproj` target: project links in `referencingFiles` (Q4)
- tests/analyzer/architecture/dotnetFileOwners.test.ts > projectFilesOf > two projects in one folder, Remove, nested, shared project (D6)
- tests/analyzer/CSharpProjectLinks.test.ts > parseImports project-family > types, line 1, no tree-sitter init, `resolvePaths` path vs type name, symlink opens nothing (D1)
- same > compileTable > membership revision not declaration revision, 1000 content edits build the table once, run cap marks projects (D6)
- same > affectedBy > csproj, props, sln, projitems edit, `.cs` create, delete, undefined event, change adds nothing, obj props events 0 rebuilds, created target of a missing link (D8)
- tests/analyzer/ReverseIndex.test.ts > project maps > split, `getCallerCount` unchanged and O(1), remove clears both, serialize round trip, INDEX_VERSION 12 refuses 11, corrupt project section (D4, D8)
- tests/analyzer/SpiderProjectLinks.test.ts > read boundary > invariants over every public Spider read method, default drops, opt-in keeps, `analyzeFromIndex` default, cache holds both (D4, A6)
- tests/analyzer/SpiderProjectLinks.test.ts > crawl > contains leaf, project followed, 5000 cap note, `onlyUsed` keeps project edges, index disabled gives the note (D4)
- tests/analyzer/DeadCodeProjectLinks.test.ts > dead file stays dead with an owning csproj; cycles, impact, architecture unmatched 0 and unit counts unchanged (A6)
- tests/analyzer/WarmRestoreProjectLinks.test.ts > offline `.cs` add and delete between two runs updates the `.csproj` contains list (D8)
- tests/mcp/McpProjectLinks.test.ts > analyze_dependencies, find_referencing_files (golden JSON for `type`), crawl on fixture, notes, cap line, `.sln` no longer errors, other tools' unsupported message, path outside workspace (A1-A4, D10)
- tests/cli/cliContract rows > `tool analyze_dependencies` on `.sln`, `.csproj`, missing file, outside path, unknown option, hostile names (A5)
- tests/mcp/McpToolDescriptions.test.ts > sync check passes (D10)
- tests/integration/ProjectLinksParity.test.ts > CLI = MCP = extension service result on the fixture (A5)
- tests/extension/GraphViewServiceProjectLinks.test.ts > one warning per (root, revision), quoted command, parent counts only for project-family nodes (D4, D7)
- tests/scripts/complexityProbe.test.ts > dotnet template shapes load, command `project-links` argv (A7)
- tests/dotnet-links/ (outside the E2E workspace tests/fixtures, so its malformed `.csproj` and 4 units never change the shared views) > neutral solution, projects, `Directory.Build.props`, shared project, `Compile Remove`, malformed XML, missing reference
- tests/vscode-e2e/suite/projectLinks.test.ts > open `.sln` draws its projects; open `.csproj` draws references, imports, `.cs`; add and delete a `.cs`; malformed `.csproj` shows one warning; edges through `graph-it-live.fileGraphEdges` (A1-A4)
- tests/vscode-e2e/suite/architectureDotnet.test.ts > unchanged units (A6)

## 11. Hand-back checks

Tests above green and touched files at 80%; black-box matrix (CLI, MCP, VS Code) x file types (`.sln .slnx .csproj .props .targets .projitems .shproj .cs`) x {valid, missing, malformed, outside workspace, over cap, index off} on the fixture and the fresh QuikGraph clone (numbers of section 9; the clone is never edited), hostile names (U+202E, U+200D, shell metacharacters) on text, json, markdown, toon, MCP and the VS Code warning; A/B `scripts/bench-e2e.mjs` on `typescript`, `csharp`, `generated` (thresholds of section 9); complexity probe of section 9; corrupt cache input (truncated and version-11 `reverse-index`, wrong-typed project entries); visual: open the `.sln` and `QuikGraph.csproj` graphs in VS Code at about 265 nodes and look (labelled, containment edges distinguishable, theme light and dark); `npm run build`, lint, check:types, `graph-it check-architecture` (0 violations, 0 unmatched), `sync:tool-descriptions --check`, `npm run package:verify`; Sonar on every modified file; the D4 invariants test output pasted in the PR.

## Open questions (human)

Q4 (r2 default, both reviewers): `.cs` target keeps `referencingFiles`/`referencingFileCount` code-only and adds `owningProjects?: string[]`; a project-family target lists its project links in `referencingFiles`. Alternative rejected: merging makes every C# file non-zero (`check-dependencies`, LM tool, markdown `Importers` read 0 as unused).
Q5 (r2 default, both reviewers): one PR, three commits; split at the seam only if implement round 2 still blocks (commit 1 `Refs #958`, commit 2 `Closes #958`).

## Changes in r1

| Review item | Section |
| --- | --- |
| julien BLOCK 1 read-boundary choke points | D4 (a)(b)(c), tests `SpiderProjectLinks` invariants |
| julien BLOCK 2 `getCallerCount` O(1) | D4 (a), `ReverseIndex.test` |
| julien BLOCK 3 new extensions reach code consumers; Q1 | D2, A6, tests collector/constants/dead-code |
| julien BLOCK 4 offline `.cs` add/delete, `affectedBy` event | D8, `WarmRestoreProjectLinks` |
| julien BLOCK 5 solution entry cap and `refBudget` | section 5 rows 2-3, D11 |
| julien BLOCK 6 DoD numbers | section 9 (measured) |
| julien BLOCK 7 probe ratio and script | section 9 complexity, tests `complexityProbe` |
| julien notes (fsproj, not-indexed `.cs`, `$(Prop)`, golden, corrupt cache, worker cost, A/B, estimate) | D5, D6, D7, section 5, section 4, section 9, section 7 |
| julien Q2 empty success, Q3 one `contains` | D4 (e), D3 |
| nathan HIGH `groupOf` | D11, section 5 |
| nathan MEDIUM budget, notes, obj/bin watchers, compile table | section 5, D7, D2, D8, D6 |
| nathan LOW missing path length, shell quote, escape/symlink conditions | section 5, D7 (c), section 11 |
| nathan PASS note: crawl node cap | D4 (d) |

## Changes in r2 (main conversation)

| Review item | Where |
| --- | --- |
| julien r1 N1 listed unreadable `.csproj` | D5, section 10 |
| julien r1 N2 `getIndexedFiles` counts | D4(a), A6, section 9, section 10 |
| nathan r1 MEDIUM caps on resolution | section 3, section 5 |
| nathan r1 LOW project types in code map | section 5 |
| Q4, Q5 defaults | section 6, open questions |
| julien r2 BLOCK `localTargetOf` null | D1, section 9, section 10 |
| julien r2 notes (`resolverConfigFiles` call sites, consts, indexed total) | section 3, section 9, section 10 |
| nathan r2 LOW (casing, solution `missing` count, note cut, `owningProjects` cap) | section 10 |
| julien r3 BLOCK `reach` of missing project rows (human option B: no re-review) | D1, section 10 |
