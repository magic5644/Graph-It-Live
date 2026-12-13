# ADR-886: C# file edges from a workspace index of declared types

Status: proposed, round 2 (GATE-4, 2026-12-06). Date: 2026-12-06. Issue: #886 (1.27.0). Brief: `docs/specs/brief.md` (GATE-0 approved). Stories: `docs/specs/requirements/886-csharp-dependencies-by-type-stories.md`. Review: `.claude/aidd-state/886/marine-round1.md`. Reused by #878 (C# symbols), #889 (Go), #890 (Java).

## Context

`CSharpParser` emits one dependency per `using` directive and `resolvePath()` maps the namespace to a folder, then to the first `.cs` file of that folder. The edge is a guess. Types of the enclosing or a parent namespace give no edge. `isFrameworkNamespace()` drops 10 prefixes, so Serilog's own `using Serilog.*` give no edge.

A C# name binds to a type through a lookup that reads the whole workspace: the namespaces every file declares, the `global using` of any file, and the `partial` parts in any file. A file's edges therefore change when another file changes. Today the reverse index caches a file's edges by the file's own `mtime`/size, and re-resolution after a change is keyed by file name (`ReverseIndex.getUnresolvedImportersOf`).

Constraints taken from the code (checked 2026-12-06):

- `LanguageService` caches one `CSharpParser` per `(rootDir, extensionPath)` in a static map, so one parser exists per JS realm (thread). `LanguageService.releaseWorkspace(root)` drops every parser of a root. Its only callers are `BranchWatchAnalyzer.ts:608` (tree copy) and `Spider.ts:565` (`reindexForResolverConfigs`). `Spider.dispose` does not call it today. `treeAnalyzer(this.root)` (review-pr head on the working tree) gets the main thread's parser.
- `ILanguageAnalyzer.resolvePath(fromFile, specifier)` returns one path. Its file-edge call sites are `utils/resolveFileImports.ts:33` (`resolveFileImports`), `Spider.ts:800` (`getReadOnlyDependencyGraph`) and `spider/SpiderSymbolService.ts:1170` (`resolvedImports`, used by `sideEffectTargets` and the deletable-test check at `:1424`). `SpiderSymbolService.ts:268` (`resolveDependencyTarget`) resolves symbol-graph dependencies, and that graph is empty for C# (ADR-699). `SpiderSymbolService.ts:975` (`resolveModuleSpecifierNow`) calls the analyzer for Python and Rust only and sends C# to the TS `PathResolver`.
- Re-resolution paths: `ExtensionEventHub.ts:210` and `mcp/worker/fileWatcher.ts:328` call `Spider.reanalyzeUnresolvedImporters`, on create only. It runs `Promise.all` over every importer, unbounded (`Spider.ts:517`). `FileChangeScheduler` debounces per file, so events of different files run concurrently. The MCP call is fire-and-forget. Warm runs (`IndexCache.reindexChanged` for the CLI and MCP, `BackgroundIndexingManager` for the extension) call `handleFileDeleted` for each missing file, then `reindexStaleFiles(staleFiles)`.
- `SpiderWorkerManager.importWorkerResult` (`:109-120`) writes every file of the worker's cold build into the reverse index in one loop, after the build ends. A main-thread re-analysis made during the build is overwritten.
- Watchers filter differently from the indexer. The MCP watcher applies `IGNORED_DIRECTORIES` and `createIgnoreMatcher`, not `shouldSkipDirectory`. The extension watcher (`SourceFileWatcher.ts`) applies a 7-name directory list only. A git-ignored `obj/*.GlobalUsings.g.cs` therefore reaches `ExtensionEventHub`, while `SourceFileCollector` never indexes it.
- `markdownCell` already applies `markdownText` first (`markdownViews.ts:74-76`). Neither escapes `<` or `>`. `cli/formatter.ts` `escapeMermaidLabel` keeps `<` and `>`; `wiki/DiagramBuilder.ts` `mermaidLabel` drops them.
- `graphit.architecture.json` has one `analyzer` element (`src/analyzer/`) that may import only `shared`. New files in `src/analyzer/languages/` stay compliant, and no config change is needed.

## Decisions

### D1. The index lives in `src/analyzer/languages/declarationIndex.ts` (language-neutral lifecycle). C# extraction and binding live in `csharpTypeIndex.ts`.

| Option | For | Against |
| --- | --- | --- |
| A. Private maps inside `CSharpParser` | Smallest diff today | #889 and #890 copy the scan, refresh, diff and invalidation logic. That logic is the hard part. |
| **B. Generic `DeclarationIndex<W>` (file lifecycle, scope → key → sites, affected files), plus a C# extractor and binder** | Go and Java add only an extractor and a binder. Incremental rules are tested once. | One new generic class |
| C. Index in the call-graph SQLite DB | Already persisted | `Spider` has no access to it in the CLI `check` path (ADR-699). It is a separate pipeline, and GATE-0 refused new persistence. |

The shape is the contract that #878, #889 and #890 rely on:

```ts
interface DeclarationSite { file: string; partial: boolean; attribute: boolean }
interface FileDeclarations<W> {
  hash: string;                                   // sha256 of the content read through FileReader
  declares: Array<{ scope: string; key: string; partial: boolean; attribute: boolean }>;
  scopes: readonly string[];                      // namespaces (C#), packages (Go, Java) the file opens
  names: readonly string[];                       // every simple identifier the file writes, plus `FooAttribute` for each `[Foo]`
  workspaceWide: readonly W[];                    // facts every file sees: C# global usings; [] elsewhere
}
class DeclarationIndex<W> {
  ready(): Promise<void>;                         // D3
  lookup(scope: string, key: string): readonly DeclarationSite[];
  hasScope(scope: string): boolean;               // a namespace is known when any file opens it or a child of it
  workspaceWide(): readonly W[];
  factsFor(file: string, content: string): FileDeclarations<W> | null;  // null when the path is not accepted (D7.6)
  affectedBy(file: string): Promise<string[]>;    // D7
}
```

- No `uses` field: the scan keeps no binding payload (D3 option A).
- `key` is the simple name plus the generic arity (`Repo`1`). For a nested type, `scope` is the enclosing type's full name with arity keys (`MyApp.Outer`1`). The global namespace is `""`.
- `hasScope` counts namespace scopes only (`scopes` and their prefixes), never type scopes. It is a reference count per prefix.
- `attribute` is true when the name ends with `Attribute` or the first base-list entry ends with `Attribute`. The base list is not walked further (documented limit, D5.10).
- No per-site member list: an expression-position member check reads the current file's tree only (D5.1).
- Every string the index keeps (`scope`, `key`, `names`, `workspaceWide`) is interned (D3).

### D2. One index per parser instance: one per thread per root, built lazily, released with the root

| Option | For | Against |
| --- | --- | --- |
| **A. Field of the cached `CSharpParser` (per realm, per `(root, extensionPath)`)** | No new ownership. The main thread, `treeAnalyzer(root)` and BranchWatch head share one index. A tree copy gets its own index from its own root, released by `releaseWorkspace`. | The extension's `IndexerWorker` and main thread each scan once (the worker's index dies with the worker). |
| B. Module-level registry keyed by root | One place | Duplicates `LanguageService`'s cache. Workers still need their own (separate realm). |
| C. Worker builds, main thread receives a transfer | One scan in the extension | New worker message, a clone of every file's facts, and an order race with watcher events. Not justified before measuring (AC22). |

- **Release**: `Spider.disposeResources` calls `LanguageService.releaseWorkspace(this.config.rootDir)` after `drainIndexingOperations`. A disposed workspace (folder removed, MCP worker restart in the same realm) then frees its index. A later Spider on the same root rebuilds the index lazily.
- **Resolver-config change**: `reindexForResolverConfigs` (`Spider.ts:565`) already releases every parser of the root, the C# parser included. The next C# resolution rescans. That run re-indexes every indexed file anyway, so the rescan adds one parse per C# file and the untrusted baseline (D7.4) adds no file. Documented, not changed.
- Every surface builds its own `LanguageService`, so the brief's process parity follows by construction (AC21.1).

### D3. Build: one lazy scan of `.cs` files, two parses per file when cold

- **Trigger**: the first `parseImports`, `resolvePaths`, `ambiguityOf` or `affectedBy` awaits one memoized `ready()` promise. `ready()` first awaits the parser's `ensureInitialized()` (WASM and language), then scans. The promise resets on failure, as `ensureInitialized` does. No C# file means no scan, so other languages pay nothing.
- **File list**: `new SourceFileCollector({ excludeNodeModules: true }).collectFiles(root, isCSharpSource)`. This is the existing walker with the same ignore rules as indexing (`.gitignore`, `.graphitignore`, `shouldSkipDirectory`). `isCSharpSource(name)` is `path.extname(name).toLowerCase() === ".cs"`, the predicate `detectLanguage` applies (so `Foo.CS` is included and `.csproj` is not). A type declared only in an excluded file is external.
- **Read and extract**: through the parser's `FileReader` (same size limits as `parseImports`), with `mapWithConcurrency`. Extraction uses `descendantsOfType` over namespace, type, `using` and identifier nodes: no recursion in JS. The tree is deleted right after extraction.
- **Failure isolation**: the per-file callback catches. A file the reader rejects, or whose extraction throws, is left out of the index and counted (`skippedFiles`). The scan logs one warning with the count and the first path. `mapWithConcurrency` stops on the first rejection, so the catch is required. The skipped file's own `parseImports` fails through the existing path and is counted as skipped there, so the failure is never silent (AC18.4).
- **Parse reuse (options)**:
  - **A (chosen)**: the scan extracts declarations, scopes, names and global usings only. `parseImports` parses again to bind. Two parses per file when cold (AC16.5). Steady memory = declarations + `names`.
  - B: keep every file's uses for the whole process. One parse, but memory grows with every identifier of the workspace.
  - C: extract uses in the scan and keep them until `parseImports` consumes them once. One parse, but a payload with a lifetime in the contract, and a re-resolution parses again anyway. Taken only if AC22 shows cold time over the 10 % threshold.
- **String interning**: a web-tree-sitter `node.text` is a slice of the whole source string, and V8 keeps the parent alive through the slice (measured: 50 MB kept against 1 MB). `DeclarationIndex.intern(text)` returns the pooled copy, created once with `Buffer.from(text, "utf8").toString("utf8")`. The pool is a `Map` per index, released with the index.
- **Binding walk** (`parseImports`): an iterative `TreeCursor` loop with an explicit scope stack, so deep nesting cannot overflow the JS stack.
- **Freshness**: `factsFor(file, content)` compares the sha256 of the content `parseImports` already read with the stored hash. A mismatch means a new extraction and an entry replacement, and the declaration diff is queued (D7). `.csproj` (mapped to C# by `detectLanguage`) returns no facts and no dependency until #887.

### D4. N declaring files pass through one optional method and one helper

| Option | For | Against |
| --- | --- | --- |
| **A. Optional `resolvePaths?(fromFile, specifier): Promise<string[]>` plus `resolveTargets(analyzer, fromFile, specifier)` in `utils/resolveFileImports.ts`** | Other analyzers unchanged. The file-edge call sites switch to the helper. | `resolvePath()` stays on C# and returns the first file only. A forgotten call site would drop parts silently: the guard below catches it. |
| B. `resolvePath()` returns `string[]` for every analyzer | Type-checked everywhere | Six analyzers, `PathResolver`, Python's internal calls and their tests change for one language |
| C. C# `parseImports` returns pre-resolved targets in `Dependency.path` | No resolve step | `Dependency.path` changes meaning per language. Every call site still has to branch. |

- **Helper**: `resolveTargets` returns `analyzer.resolvePaths` when it exists. Otherwise it returns the existing `resolveImport` or `resolvePath`, wrapped in an array. `resolveFileImports` applies `isWithinWorkspace` to each path (`applyBoundary`) and dedups by target path.
- **Call-site switches**: `Spider.getReadOnlyDependencyGraph` (`Spider.ts:800`) and `SpiderSymbolService.resolvedImports` (`:1170`, `flatMap`) move to `resolveTargets`.
- **Side-effect imports**: `SpiderSymbolService.sideEffectTargets` (`:1162`) returns an empty set for a C# source before `parseImports`. C# emits no `side-effect` dependency, and the call would otherwise trigger the scan and a parse.
- **C# `resolvePath`**: documented as "first declaring file; use `resolveTargets`".
- **Guard**: a source-scan test lists every `.resolvePath(` call in `src/` with its enclosing function name, read with the TypeScript compiler API (not line numbers). Allowed: any function in `src/analyzer/languages/**` and `PathResolver.ts`, `resolveFileImports.ts#resolveTargets`, `SpiderSymbolService.ts#resolveDependencyTarget` (symbol graph, #878 must switch it) and `SpiderSymbolService.ts#resolveModuleSpecifierNow` (Python and Rust only). Any other caller fails the test.

### D5. C# binding order (in `parseImports`), resolution by full name (in `resolvePaths`)

`parseImports` holds the tree, so it binds each use in its context to a full type name. `resolvePaths(fromFile, fullName)` is a context-free lookup in the index (D6). Binding of one use, name `I` with arity `K`:

1. **Contextual exclusions**:
   - Type parameters of the enclosing types and methods never bind (AC5.3).
   - In **expression position**, the following bind first and give no edge: a local, a parameter, a pattern or `foreach`/`catch` designation of the enclosing member, then a member of the enclosing types **declared in the current file** (fields, properties, methods, events of every part of the type that this file writes). This applies to an identifier, the head of a member-access chain, or a `nameof` argument (AC7.3, "Color Color"). Members of parts in other files are not read.
   - **Type position** skips this step: a `type` field, a type argument, a base list, the `new`/`typeof`/`default`/cast/`is`/`as` operand, an attribute name, a `catch` type, a `using` target. Node names are probed in implementation, and fixtures pin the rule.
2. **Enclosing types, innermost outward**: the nested types of each type (`lookup(typeFullName, key)`).
3. **Each enclosing namespace level `N`, innermost outward, ending with the global namespace**:
   1. Namespace `N.I` exists (`hasScope`, `K = 0`): the name is a namespace. This only matters as the head of a qualified name.
   2. A type `N.I` with arity `K` is declared: bind. Types of `N` come before the directives of `N` (Roslyn order, AC3.4).
   3. A `using` alias `I` attached to level `N` binds to its namespace or type.
   4. The candidates = the types `I`/`K` in the namespaces imported by the `using` directives attached to level `N`, plus the nested types `I`/`K` of the `using static` targets attached to level `N`. Both kinds are one step: two or more distinct full names make the use **ambiguous** (C# CS0104), whatever their kind. One full name binds.
4. **Directive attachment levels**:
   - `namespace A { using X; namespace B { } }`: `X` attaches to level `A`. It is in effect for bodies of `A` and `A.B` at the `A` step.
   - `namespace A.B { using X; }` (dotted): `X` attaches to level `A.B` only, as if written in `namespace A { namespace B { using X; } }`. At the `A` step it is not in effect.
   - File-scoped `namespace A.B;`: directives written after it attach to `A.B`. Directives written before it attach to the compilation unit.
   - Compilation-unit directives of the file, and every `global using` / `global using static` / global alias of the workspace (`workspaceWide`), attach to the global level.
5. **Qualified names**: the head binds by steps 1–3. Each next segment binds in the scope reached: a namespace scope or a type's nested types. Every **type** segment of the chain is a use, so `Outer.Inner` uses both `Outer` and `Inner` (AC5.1). `Helpers.Do()` uses `Helpers` (AC6.5). Namespace segments are never uses.
6. **`global::A.B.T`** starts at the global namespace and skips aliases and usings. **`X::A.T`** binds `X` as a namespace alias, then descends.
7. **`using` targets**: a directive attached to level `L` binds its target by step 3, starting at level `L` and going outward. Steps 3.3 and 3.4 are skipped at level `L` only: the directives of the same level do not see each other, as in C#, so alias chains cannot loop. Directives of outer levels and of the compilation unit stay in effect. Example: `using MyApp.Models; namespace MyApp.Web { using U = User; }` binds `U` to `MyApp.Models.User` through the compilation-unit directive. A compilation-unit directive skips the global level's directives, so it binds against declared namespaces and types only.
   - `using static T` and `using U = T` (with `T` a type) count as a use of `T` at the directive's line (AC4.3, AC4.5). `using A.B;` alone gives no edge.
   - A bare member call (`Do()`) is never bound to a `using static` target. A local `using static A.U;` already gives the edge at its line. A `global using static` declared in another file gives no edge to a file that only calls `U` members bare (documented limit, AC4.3).
8. **Attributes**: `[Foo]` looks up `FooAttribute` and `Foo` at each step. If both are found at the same step, the one with `attribute = true` wins. If both or neither have it, the use is ambiguous (C# CS1614, AC6.1). `[FooAttribute]` looks up that name only.
9. **Duplicate full name**: several sites, not all `partial` (two projects, or a duplicate file), make `resolvePaths` return `[]`. The use is ambiguous (AC9.2, AC9.3 until #887). When every site is `partial`, all files are targets.
10. **Not found anywhere**: external. No dependency is emitted and nothing is reported (AC10).
11. **Known limits**:
    - Members and nested types inherited from base types are not walked, so a type named like an inherited member can give an extra edge. `attribute` reads the first base-list entry only.
    - Members of `partial` parts in other files are not seen by step 1.
    - Bare member calls through a `global using static` in another file give no edge (7).
    - `extern alias` is ignored.
    - Global usings generated under a git-ignored `obj/` (SDK implicit usings, `<Using Include>`) are not read until #887.
    - The contextual keywords `var`, `dynamic`, `nameof` never bind.

Comments and strings are not identifier nodes, so they never count. Interpolation holes are expressions, so they do count (AC7.1, AC7.2).

### D6. What `parseImports` emits, and how `resolvePaths` reads it

- **Bound use**: one `Dependency` per full type name, with `type: "import"`, `line` = first use, and `module` = full name. Generic types carry their declared parameter names (`MyApp.Repo<T>`, `MyApp.Map<TKey,TValue>`, no space): C# requires the same names on every `partial` part. Nested types are dotted (`MyApp.Outer<T>.Inner<U>`).
- **Full-name parsing** (`resolvePaths`): a specifier containing `" | "` returns `[]` (ambiguous). Otherwise it is split on `.` outside `<…>`. Each segment `Name<A,B>` becomes the arity key `Name`2`, and a segment without `<…>` stays as written. The last key is `key` and the others, joined by `.`, are `scope`. `MyApp.Repo<T>` gives `("MyApp", "Repo`1")`; `MyApp.Outer<T>.Inner<U>` gives `("MyApp.Outer`1", "Inner`1")`; `User` gives `("", "User")`.
- **Order and merge**: dependencies are sorted by line, then by target path, in the analysis and in a restored index alike, so a warm run lists same-line targets like `--reindex`. `resolveFileImports` dedups by target path, so a target file keeps the module and line of its first use (AC12.1). A use of the file's own types resolves to the file itself and is dropped (AC1.4).
- **Ambiguous use**: `module` = the sorted candidate full names joined by `" | "` (`A.Models.User | A.Other.User`). A duplicate full name has a single entry. `resolvePaths` returns `[]` for it, so `resolveFileImports` records it in `unresolvedImports`. The specifier is self-describing for reports and for re-resolution after a warm start (AC9.5).
- **Rendering**: `markdownCell` also escapes `<` as `\<` and `>` as `\>`, so `MyApp.Repo<T>` is not read as an HTML tag in a table. `escapeMermaidLabel` maps `<` to `#lt;` and `>` to `#gt;` after its length cut, so an entity is never split. `DiagramBuilder.mermaidLabel` already drops both. TOON quotes commas.
- **External uses**: never emitted.

### D7. Incremental: re-resolution keyed by declared names, one coalesced drain for every path

New optional `ILanguageAnalyzer.affectedBy?(filePath): Promise<string[]>`: "files whose edges may change because `filePath` was created, changed or deleted, beyond its importers". C# delegates to `DeclarationIndex.affectedBy`:

1. **Refresh the entry**. If the path is not accepted (6), return `[]` without any read. If the exact-case file name is absent from `readdir(dirname)`, the entry is removed. A plain `stat` succeeds case-insensitively on macOS and Windows, which would keep both keys after a case-only rename (AC13.2). Otherwise `factsFor` re-reads the file.
2. **Diff whole sites**, recorded by every entry replacement (`factsFor`, removal) and drained here, including those `parseImports` recorded first. For each `(scope, key)` in the old or new entry, the file's site is compared whole: presence, `partial` and `attribute`. A change adds the key's simple name to `changed`. `class User` becoming `partial class User` turns a duplicate into parts, so files writing `User` re-resolve.
3. **Namespace flips**: `hasScope` is read for every prefix of the old and new `scopes` of the file, before and after the replacement. Only a prefix whose `hasScope` value flipped adds its **last segment** to `changed`. Creating the first file of `MyApp.Feature` adds `Feature` only, not `MyApp`, so files that write `MyApp` alone are not re-resolved.
4. **Attribute names**: `names` holds `FooAttribute` for each `[Foo]` written (`[A.Foo]` adds `A`, `Foo` and `FooAttribute`). Declaring or deleting `FooAttribute` therefore reaches files that write `[Foo]`.
5. **Result**: `allFiles` = the file's `workspaceWide` facts changed. Return `allFiles ? every indexed file : files whose names ∩ changed ≠ ∅`, excluding `filePath`. The caller re-analyses `filePath` itself.
6. **Accepted paths (watcher parity)**: `factsFor` and `affectedBy` first `normalizePath` the path, then accept it only when it is inside the root (relative path neither empty, `..`-prefixed nor absolute), passes `isCSharpSource`, no directory segment matches `shouldSkipDirectory(segment, true)`, and `createIgnoreMatcher(root)` does not ignore it. These are the rules `SourceFileCollector` applied to the scan. The matcher is built with the index, so an ignore-file edit takes effect at the next scan. A rejected path never enters the index: an `obj/X.GlobalUsings.g.cs` sent by the extension watcher is still analysed for its own edges, but adds no global using.
7. **Untrusted baseline**: on the first `affectedBy` after a scan, the scan may have read the changed file's new content, so its old declarations are unknown. It returns every indexed file once and then trusts the index. The coalesced drain (below) turns this into one re-resolution of each C# file, whatever the number of concurrent events (GATE-0 Q2).

**Callers: one coalesced drain in `Spider`.** `Spider.reanalyzeUnresolvedImporters(created)` becomes `Spider.reanalyzeDependentsOf(filePath, event)`:

- It adds to one `pendingDependents: Set<string>`: on `create`, the existing `getUnresolvedImportersOf` files, as today; on every event, `affectedBy(filePath)`. TS files keep today's create-only behaviour, since their analyzer has no `affectedBy`.
- One drain runs at a time. It takes a snapshot of the set, clears it, and re-analyses the snapshot with `mapWithConcurrency(snapshot, indexingConcurrency, reanalyzeFile)`, each call catching and logging its own failure. It loops until the set is empty. Every caller gets the current drain's promise. This replaces the unbounded `Promise.all` at `Spider.ts:517`.
- **Cold worker build**: `buildFullIndexInWorker` stores its promise. While it is pending, `reanalyzeDependentsOf` also adds `filePath` to the set, and the drain awaits the build (and `importWorkerResult`) before it starts. An edit made during the cold build is re-analysed after the worker snapshot is written, never before.
- **Extension**: `ExtensionEventHub` awaits it on create, change and delete, after `reanalyzeFile` / `handleFileDeleted`, then refreshes the view.
- **MCP**: `mcp/worker/fileWatcher` calls it on add, change and unlink, eagerly (a hash-cached reverse-index entry would otherwise serve stale edges). It stays fire-and-forget with a logged warning, as today; the drain bounds the work.
- **Warm start**: `reindexStaleFiles(staleFiles, progressCallback?, deletedFiles = [])` appends `affectedBy` of stale and deleted files, deduped, before re-analysing with its existing concurrency. `IndexCache.reindexChanged` and `BackgroundIndexingManager` pass their `missingFiles`.

Options rejected:

| Option | Why rejected |
| --- | --- |
| Re-resolve every C# file on any declaration change | Simplest, but violates AC14.9 |
| Name lookup through the reverse index (edges into the file + unresolved specifiers) | Misses an external name that becomes declared: those users recorded nothing |
| Persist each file's declarations in the reverse index | GATE-0 answer 3: no new persistence unless AC22 exceeds 10 % on the warm CLI |
| One drain per event (today's shape) | N concurrent events of an untrusted baseline re-resolve the workspace N times, unbounded |

**`INDEX_VERSION` 9 → 10** in `ReverseIndex.ts`. A persisted 1.26.x index holds folder-guessed C# edges and is rebuilt once, for every language (no per-language invalidation exists). CLI caches already drop on `ANALYZER_VERSION`. No new cache file is written (AC16.3, AC16.5).

### D8. Reporting: ambiguous names get their own bucket, external names stay silent

| Option | Why |
| --- | --- |
| Put them in `count` through `localTargetOf` | Rejected. `count` means "names a missing file" and its `next` says to run codegen. A candidate file exists and is indexed, so `sameCaseFileOf` would also classify it as `notAnalyzed`. |
| **Additive `ambiguousCount` + `ambiguousExamples` (`file`, `specifier`, `name`, `line`, `candidates`) and `AMBIGUOUS_TYPES_NEXT`** | Chosen. No existing field changes meaning. |

- **Analyzer side**: `CSharpParser.localTargetOf` keeps returning `null`. New optional `ILanguageAnalyzer.ambiguityOf?(fromFile, specifier): Promise<string[] | null>` returns the candidate files, or `null` when the specifier is not ambiguous. It parses nothing: it splits the self-describing specifier on `" | "`, reads each full name as in D6, and maps it to its sites' files with `lookup`. A single full name is ambiguous only when its sites are several and not all `partial`.
- **Line**: only the at most 5 (`EXAMPLES`) chosen examples get a line. `Spider` calls `parseImports(file)` again for those files and takes the `line` of the first dependency whose `module` equals the specifier. No other file is parsed for the report.
- **Spider**: `Spider.collectUnresolvedImports` routes these entries apart from `localTargetOf`.
- **Next text**: "The workspace declares this type name in several namespaces the file imports, or in several projects: no edge is drawn. Qualify the name or add a using alias."
- **Dead code**: `withUnresolvedImports` also lowers the confidence of a file listed in the candidates, with reason `unresolved-import-in-workspace`. An ambiguous use must not make its candidates look dead.
- **Contract updates**: `toolDescriptions.ts` (`get_index_status` MCP + LM, the UNRESOLVED IMPORTS block, where the sentence "C# namespaces … are not counted" changes) and `markdownViews.ts`. This follows `.claude/rules/user-contract.md`.

### D9. Security and paths

- **Paths inside the root**: scan paths come from `SourceFileCollector`, which joins entries under `root` and never follows symlinked directories or files (`Dirent` reports them as symlinks). Watcher and MCP paths pass D7.6 (normalized, inside the root, not ignored) before any `readdir` or `factsFor`. `resolveFileImports` still applies `isWithinWorkspace` to each target. Index keys and site files are `normalizePath`d (Windows separators and drive case).
- **Bounded input**: content goes through `FileReader` (size limit), and tree-sitter is bounded. The binding walk is iterative (D3). Binding loops are bounded by the written segments: no base-type walk, and directives of one level do not see each other.
- **Untrusted text**: specifiers come from identifiers, so they contain no newline. Report tables render them through `markdownCell` (control characters, then `\`, `|`, `<`, `>`, D6). Mermaid labels go through `escapeMermaidLabel` or `mermaidLabel`.
- **Case-only renames**: see D7 step 1.
- **Lifetime**: memory is bounded by the workspace's C# declarations and names, interned. Tree copies and disposed Spiders release their index through `releaseWorkspace` (D2).

### D10. Go (#889) and Java (#890)

Each adds an extractor and a binder over `DeclarationIndex`, and inherits D3, D4 and D7 unchanged:

- **Go**: scope = import path (`go.mod` module + folder), key = identifier, uses = `pkg.Name` selectors and same-package bare names, `workspaceWide = []`. `GoParser.findFirstGoFile` is deleted. One edge per declaring file.
- **Java**: scope = package, key = class (with nesting as in C#). Uses bind through the same package, single-type imports, then wildcard imports.

## Interface contracts changed

| Contract | Change |
| --- | --- |
| `ILanguageAnalyzer` (`src/analyzer/types.ts`) | Adds optional `resolvePaths?`, `affectedBy?` and `ambiguityOf?` (returns candidate files). Existing members unchanged. |
| `DeclarationIndex<W>` / `FileDeclarations<W>` (new) | As in D1: no `uses`, no per-site `members` |
| `utils/resolveFileImports.ts` | New export `resolveTargets()`. `resolveFileImports` maps one import to N targets. |
| `Spider` | `reanalyzeUnresolvedImporters(created)` becomes `reanalyzeDependentsOf(filePath, event)` (coalesced bounded drain), with its two callers and tests. `reindexStaleFiles` gains `deletedFiles`. `dispose` releases the root's parsers. |
| `UnresolvedImportsReport` (MCP `get_index_status`, LM tool, CLI) | Additive `ambiguousCount` and `ambiguousExamples` |
| C# `Dependency.module` | A full type name (`MyApp.Repo<T>`), or ambiguous candidates joined by `" \| "`. It is no longer a `using` namespace. |
| `markdownCell`, `escapeMermaidLabel` | Also escape `<` and `>` |
| `ReverseIndex` `INDEX_VERSION` | 10 |
| Deleted | `CSharpParser.isFrameworkNamespace`, `resolveViaSuffix`, `resolveViaLastSegment`, `findFirstCsFile`, `findDirectory`, `isTraversableDir`, `isUnsafeSegment` |

## Impact per layer

- **analyzer**:
  - New `languages/declarationIndex.ts` and `languages/csharpTypeIndex.ts`.
  - `CSharpParser` rewritten around them.
  - `csharpSymbols.ts` exports `TYPE_DECLARATIONS` and `NAMESPACES` for reuse.
  - `qualifiedCalls.ts` is untouched: its file-wide alias map is coarser than D5 and serves the call graph. #878 may converge it.
  - `types.ts`, `resolveFileImports.ts`, `Spider.ts`, `SpiderIndexingService.ts`, `SpiderSymbolService.ts`, `unresolvedImports.ts`, `deadcode/DeadCodeScanner.ts` and `ReverseIndex.ts` change as described above.
  - `cache/IndexCache.ts` passes `missingFiles`.
- **mcp**: `worker/fileWatcher.ts` (hook on add, change and unlink), `toolDescriptions.ts`, `markdownViews.ts` (`markdownCell`). No new tool.
- **cli**: renders the new report fields through the shared views. `formatter.ts` `escapeMermaidLabel` escapes `<` and `>`. No command or option change.
- **extension**: `ExtensionEventHub.ts` (hook on every event kind) and `BackgroundIndexingManager.ts` (pass `missingFiles`). `SourceFileWatcher` is unchanged: the index filters (D7.6). No new setting, command or message, so `src/shared/types.ts` is unchanged.
- **webview**: none. The graph, Architecture view and matrix read file edges as before.
- **`graphit.architecture.json`**: unchanged. New files sit in `src/analyzer/` and import only `analyzer` and `shared`.

## Test matrix

| Decision | Tests (new unless marked) |
| --- | --- |
| D1, D3 | `tests/analyzer/languages/declarationIndex.test.ts`: one scan under concurrent callers; `ready()` awaits `ensureInitialized` (scan on a parser never initialized); failure resets the promise; ignore rules honoured; `Foo.CS` included, `.csproj` excluded; oversize file and a throwing extraction both skipped and counted, others indexed, one warning; hash refresh; two parses per file when cold (spy); Windows-style root keys; interning (below); a 5 000-level nested expression binds without `RangeError` |
| D3 interning | Same file: 200 synthetic files of 200 KB, mostly comments, one type each. After a forced GC (`v8.setFlagsFromString("--expose-gc")` + `vm.runInNewContext("gc")`), retained heap growth stays under 10 MB, against about 40 MB without interning. Equal names share one pooled string. |
| D2 | Parity test: `Spider`, `IndexerWorker` `analyzeFile`, and `treeAnalyzer` on a copy of `csharp-types/*` give the same edges (AC21.1). `BranchWatchAnalyzer` releases the copy's index. `Spider.test.ts`: after `dispose`, `LanguageService.getAnalyzer("x.cs", root)` is a new instance; after a resolver-config re-index, the next C# resolution scans again. |
| D4 | `tests/analyzer/utils/resolveFileImports.test.ts` (extend): N targets, dedup by path, boundary per path. `Spider.test.ts`: `getReadOnlyDependencyGraph` on `partial`. `SpiderDeadCodeScan.test.ts`: deletable test with a partial target. `SpiderSymbolService` test: `sideEffectTargets` on a `.cs` source calls no `parseImports`. Source-scan test of `.resolvePath(` callers by enclosing function name, with a planted caller that fails it. |
| D5 | `tests/analyzer/languages/csharpTypeIndex.test.ts` on `tests/analyzer/fixtures/csharp-types/<case>/`, one case per story fixture (S1–S12), plus `directive-levels` (dotted vs nested `namespace`, file-scoped with directives before and after), `directive-context` (`using MyApp.Models; namespace MyApp.Web { using U = User; }` binds `MyApp.Models.User`), `ambiguous-static-nested` (a `using` namespace type and a `using static` nested type of the same name: ambiguous), `color-color` (member of a part in this file wins; of a part in another file does not). |
| D6 | Full-name parsing: `MyApp.Repo<T>`, `MyApp.Map<TKey,TValue>`, `MyApp.Outer<T>.Inner<U>`, `User`, a `" \| "` specifier. `CSharpParser.test.ts` (extend): no `isFrameworkNamespace`, `.csproj` gives `[]`, regression on `tests/fixtures/csharp-project` with exact edge sets (S17). `markdownViews` test: `MyApp.Repo<T> \| A.U` renders as `MyApp.Repo\<T\> \| A.U`. `formatter` test: a 60-character label ending in `<T>` never splits `#lt;`. |
| D7 | `declarationIndex.test.ts`: names diff; `class User` → `partial class User` re-resolves `User` writers (whole-site diff); creating the first `MyApp.Feature` file returns only files writing `Feature` (count asserted); declaring `FooAttribute` returns a file writing only `[Foo]`; global-using change gives all files; exact-case delete; untrusted baseline gives all files once; an out-of-root, a `.git/`-segment and a git-ignored `obj/X.GlobalUsings.g.cs` path return `[]` with no `readdir` and leave `workspaceWide` unchanged; affected count (AC14.9). `Spider.test.ts`: 10 concurrent change events under an untrusted baseline re-analyse each file once, with at most `indexingConcurrency` in flight; an edit during a stubbed cold worker build ends with the edges of a fresh analysis, for the edited file and its dependents. `tests/extension/ExtensionEventHub.test.ts` and `tests/mcp/fileWatcher.test.ts`: hook on create, change and delete. `tests/analyzer/spider/SpiderIndexingService.test.ts`: `deletedFiles`. `tests/analyzer/ReverseIndex.test.ts`: version 10 rejects 9. CLI warm equals `--reindex` (AC16.1, AC16.2). E2E for AC14.6. |
| D8 | `tests/analyzer/utils/unresolvedImports.test.ts` (extend): ambiguous bucket, `next`, examples with line and candidates. `ambiguityOf` parses nothing (spy); the report parses at most 5 files for lines. `SpiderDeadCodeScan.test.ts`: candidates lowered. MCP `get_index_status` test, and markdown with the pipe separator escaped. |
| D9 | Symlinked directory under the root is not scanned. Path variants (`C:\` vs `c:/`) map to one entry. Windows paths (AC13.1) on the 3-OS CI. Case-only rename (AC13.2). |
| Perf (AC22) | `scripts/bench-e2e.mjs` A/B against `main`, runs interleaved: Serilog clone (AC22.1) and a deterministic synthetic corpus of at least 3 000 `.cs` files generated by a script (AC22.2). Measured: cold index time, first-change latency (one `.cs` edit to updated edges, untrusted baseline included) and peak memory, on the extension host path and the warm CLI. Threshold 10 % (AC22.3). |

## Risks and mitigation

| Risk | Mitigation |
| --- | --- |
| First C# change of a session re-resolves every C# file, and the main-thread scan parses every C# file in the extension host | One coalesced bounded drain (D7). Measured on the synthetic corpus (AC22.2). Over 10 %: build the main-thread index right after the background index completes, or D2 option C. |
| Two parses per C# file when cold | Accepted (AC16.5). Over 10 % cold time: D3 option C. |
| Warm CLI parses every C# file on each run with a C# change (no persisted index) | Persist `FileDeclarations` only if AC22 exceeds 10 % on the warm CLI (GATE-0 answer 3) |
| Retained source text through tree-sitter string slices | Interning (D3), pinned by the heap test |
| Whole-workspace scope makes cross-project namesakes ambiguous (missing edges, `ambiguousCount` noise) until #887 | Documented in `next`. #887 narrows the scope per project. Candidates are kept out of high-confidence dead-file results (D8). |
| Name-based binding without semantic info (inherited members, members of parts in other files) | Rules D5.1 and D5.7. Limits listed in D5.11 and pinned by fixtures. A wrong edge always points to a real same-named type. |
| A future call site uses `resolvePath` on C# and silently gets one part | Source-scan guard by function name (D4). #878 must switch `resolveDependencyTarget`. |
| Main thread and worker each hold an index during the extension's cold build | Worker index is freed when the worker terminates. Peak memory measured (AC22). |
| A second Spider on the same root, disposed while the first lives, releases the shared parser | Correct but costly: the live Spider rescans once (untrusted baseline). No such pair exists today (`SpiderBuilder` callers: extension container, CLI runtime, MCP worker). |
| `INDEX_VERSION` bump re-indexes every language once after upgrade | Expected and announced in the CHANGELOG |

## Story amendments

Applied by the requirements analyst in the stories' round 2: AC6.1 (attribute class wins, else ambiguous), AC9.5 (`ambiguousCount` bucket, `localTargetOf` stays `null`), AC4.3 (edge at the `using static` line; no per-site member binding; `global using static` bare calls are a limit), AC16.5 (two parses cold). Nothing further is requested.

## Round 2 changes

Response to `.claude/aidd-state/886/marine-round1.md`.

| Item | Change | Test |
| --- | --- | --- |
| D1 | `uses?` removed from the contract; `members` removed from sites; `names` holds `FooAttribute` for each `[Foo]` | D7 `FooAttribute` case |
| D2 | `Spider.dispose` calls `releaseWorkspace`; the false claim about existing callers is corrected; rescan on resolver-config change documented; AC22.2 synthetic corpus with first-change latency and peak memory on the extension host | D2 dispose and rescan cases; Perf row |
| D3 | Option A (two parses cold), option C kept as the AC22 fallback | Two-parses spy |
| D3 | String interning | Heap test |
| D3 | Per-file failure isolation (skip, count, one warning) | Throwing-extraction case |
| D3 | Iterative extraction (`descendantsOfType`) and binding walk (`TreeCursor`) | 5 000-level nesting case |
| D3 | `ready()` awaits `ensureInitialized`; `isCSharpSource` = `detectLanguage`'s `.cs` predicate | Uninitialized-parser and `Foo.CS` cases |
| D4 | Guard by enclosing function name; `sideEffectTargets` skips C# | Planted-caller and no-`parseImports` cases |
| D5 | Directive attachment levels (dotted, nested, file-scoped, compilation unit) | `directive-levels` |
| D5 | Rule 6 corrected: a directive binds with outer levels' and the compilation unit's directives in effect, its own level's ignored | `directive-context` |
| D5 | `using` namespace types and `using static` nested types in one step (CS0104) | `ambiguous-static-nested` |
| D5 | Rule 3.5 removed; members of the current file's parts only | `color-color`, `using-static` |
| D6 | Full-name parsing to arity keys; `<`/`>` escaped in markdown and Mermaid | D6 parsing, `markdownViews` and `formatter` cases |
| D7 | Whole-site diff (presence, `partial`, `attribute`) | `class` → `partial class` case |
| D7 | Namespace flips add the last segment of flipped prefixes only | `MyApp.Feature` count case |
| D7 | One pending set, one bounded drain (`mapWithConcurrency`, `indexingConcurrency`) | 10 concurrent events case |
| D7 | Edits during a cold worker build queued until after `importWorkerResult` | Edit-during-cold-build case |
| D7 | Accepted paths match the scan's rules (root, `.cs`, `shouldSkipDirectory`, `createIgnoreMatcher`) | `obj/`, `.git/` and out-of-root cases |
| D8 | Bucket kept; `ambiguityOf` reads the specifier and the index only; lines for the 5 examples only | No-parse spy, at most 5 parses |
| D9 | Normalized, in-root check before `readdir` / `factsFor`; `markdownCell` (which applies `markdownText` first) plus `<`/`>` | Path-variant and out-of-root cases |

## Consequences

- C# edges follow C# lookup. Folder layout and namespace prefixes no longer matter, and Serilog-style self namespaces give edges.
- `module` of a C# edge is a type, not a namespace. Tools that print `module` show `MyApp.Models.User`.
- Watcher-driven re-resolution is bounded by `indexingConcurrency` for every language, and an edit during the extension's cold build is no longer overwritten by the worker snapshot.
- Go and Java fix their package edges by adding an extractor and a binder, not a pipeline.

## Round 3 changes (orchestrator, after devil round 2, 2026-12-06)

Devil round 2 verified every round-1 fix and raised one blocker (N1) plus wording conflicts. The gate's round bound was reached, so the orchestrator applied these fixes directly. Each one overrides any earlier text in this ADR.

| Item | Change | Test |
| --- | --- | --- |
| D7, N1 | `affectedBy` expands `changed` before matching `names`: for every type alias in the workspace-wide facts (`global using U = A.User;`, `global using L = List<User>;`) whose target identifiers meet `changed`, the alias name (`U`, `L`) is added to `changed`. Global aliases do not see each other, so one pass is enough. | `declarationIndex.test.ts`: `G.cs` holds `global using U = A.User;`, `F.cs` writes only `U`; move `User` to namespace `B`, then delete `User.cs`: F is re-resolved each time and the warm edges equal a cold run. |
| D7, drain | The drain awaits the pending cold build inside a `try`/`catch`: a cancelled or failed build still drains the queue, and no caller rejects. | `Spider` test: the cold build rejects, then the queued edit is still re-analysed. |
| D8 | `ambiguousExamples[]` items are `{ file, specifier, name, line, candidates }`. `name` is the written name, computed from the specifier: the last segment of a candidate with its `<…>` stripped, and `Foo` for `FooAttribute` when the source wrote `[Foo]` (read from the re-parse that computes `line`). `ambiguousCount` counts ambiguous uses: one per (file, specifier). | `unresolvedImports.test.ts` example row; count with two files sharing one ambiguous name = 2. |
| D5.8 | Known limit added to D5.11: `Foo` and `FooAttribute` are looked up per step, while Roslyn looks each one up fully and then keeps the viable attribute type. A non-attribute `Foo` at an inner level wins over `FooAttribute` at an outer level, which gives an edge to that real namesake. | Fixture `attribute`, case `attribute-levels`, pinning the documented edge. |
| Story numbers | Every re-resolution-count reference reads AC14.9 (AC14.5 is "type moves between files"). | — |


## Addendum A1: persisted declaration index (2026-12-06, after the A/B bench)

Trigger, recorded per GATE-0 question 3 and AC22.4: `scripts/bench-e2e.mjs`, 5 interleaved runs, `main` against the branch.
- `csharp` (Serilog v4.2.0, 281 files): `scan.cold` 703 to 1408 ms (+100 %), `scan.warm` 505 to 864 ms (+71 %), `scan.afterEdit` 517 to 1430 ms (+177 %), RSS +6 to +16 %.
- `csharp-generated` (3063 files): cold −37 %, warm −1 %, `scan.afterEdit` 541 to 2020 ms (+273 %), so above the cold time; RSS up to +28 %.
- Every other corpus is within ±4 %.

The warm and first-change regressions come from the lazy index (D3): a warm process rebuilds the whole declaration index, which costs two parses per `.cs` file, as soon as it needs one name, and the untrusted baseline (D7.7) re-resolves every C# file on the first change. A warm run that redoes the full work is a defect (`user-contract.md`).

Decision (replaces D3 "no persisted index" and D7.7):
1. The per-file `FileDeclarations` (hash, declares, scopes, names, workspaceWide) are persisted under `.graph-it/cache/` next to the reverse index. The write is atomic, and the reverse index version is folded into the guard. A corrupt, truncated or version-mismatched file is ignored, with the D7/AC16.4 warning, and the index is rebuilt.
2. On restore, entries are loaded without parsing. Only files whose hash changed or that are missing are re-extracted. The restored entries are a trusted baseline: no "first change re-resolves everything" step remains. The diff against the restored entry drives `affectedBy` as in D7 steps 1–6.
3. A warm run with no change parses no `.cs` file for the index.
4. One file per workspace, keyed like the reverse index. Language-neutral (`DeclarationIndex<W>` serializes `W` as JSON), so Go and Java reuse it.
5. Acceptance: `scan.warm` and `init.warm` within 10 % of `main`, `scan.afterEdit` within 10 % of `main` on both C# corpora, and `scan.cold` stays below `main` on `csharp-generated`. On Serilog, `scan.cold` grows because resolution is now correct (two parses per file). That cost is accepted if it stays below +100 %, and the number is reported in the PR.

### A1 follow-up (2026-12-06, after the second A/B)

Measured with A1 (two interleaved runs): Serilog `scan.warm` +10 %, `scan.afterEdit` +14 %, `init.warm` +5 %, `scan.cold` +102 %; csharp-generated `scan.cold` −39 %, `scan.warm` +6 %, `scan.afterEdit` +18 %, `init.warm` +21 %. The remaining warm cost is reading and hashing every `.cs` file (20–60 ms).
- Each entry also stores `mtime` and `size`. When both match the file on disk, the entry is reused without a read, the same staleness rule as `ReverseIndex.isFileStale` (an edit keeping both is a known limit shared with the reverse index). The hash stays the guard once a file is read.
- The VS Code extension restores and saves `declarations.json` through the same `IndexCache` path as the CLI and MCP (`BackgroundIndexingManager`).
- The acceptance of point 5 is unchanged. Whatever remains above it after this follow-up is reported to the human with the numbers.

### A2: one parse per file when cold, cheaper path work (2026-12-07, override round)

Causes measured after A1 follow-up: cold = two parses per `.cs` (declaration scan, then binding); warm = path helpers in the report walk (`relativeToRoot`, `normalizePath`, `path.relative` per edge end) on the larger, correct C# edge set, and per-entry `path.join` + `path.relative` when restoring `declarations.json`.
- Cold: the declaration extractor may hand its tree to the parser (`keep`). `CSharpParser` holds it by source text until `parseImports` binds that file, so each file is parsed once per cold build (and once after an edit). Budget 4 000 000 characters of source (oldest tree deleted first, WASM memory bounded); a file past the budget, or a restored (warm) index, parses at bind time as before. `LanguageService.releaseWorkspace` frees the rest. Interning is unchanged: no tree-sitter text is kept in the index.
- Warm: `buildArchitectureGraph` memoizes the relative path per build (`relativeByPath`, scoped to the accumulator); `cascadeFiles` memoizes its test-file verdict per run; `isFrameworkRoute` computes the relative path only for folders that have a framework; `DeclarationIndex` slices the root off entry keys instead of `path.relative` when serializing, and joins plain relative paths by concatenation when restoring (a path with `.`/`..` segments or odd characters still goes through `path.join` and the in-root check).

Measured, CLI p50, 2 interleaved runs each, `main` against the branch (3000-file generated corpus, Serilog v4.2.0):

| Metric | csharp main | csharp branch | csharp-generated main | csharp-generated branch |
| --- | --- | --- | --- | --- |
| scan.cold | 698 / 681 ms | 1212 / 1213 ms (+69 %) | 3183 / 3154 ms | 1825 / 1864 ms (-41 %) |
| scan.warm | 504 / 482 ms | 538 / 542 ms (+8 %) | 531 / 526 ms | 544 / 548 ms (+3 %) |
| scan.afterEdit | 524 / 500 ms | 574 / 573 ms (+10 %) | 549 / 545 ms | 589 / 600 ms (+9 %) |
| init.warm | 468 / 457 ms | 504 / 515 ms (+10 %) | 1069 / 1068 ms | 1143 / 1143 ms (+7 %) |
| init.cold | 1013 / 984 ms | 1616 / 1634 ms (+61 %) | 4339 / 4293 ms | 2880 / 2914 ms (-33 %) |

Before A2 (previous round): Serilog cold +116 %, warm +17 %, afterEdit +21 %, init.warm +24 %; generated warm +12-15 %, afterEdit +18-22 %, init.warm +21-31 %. Acceptance of A1 point 5 is met. Remaining warm cost is the larger C# edge set (about 35 ms Serilog, 75 ms generated), which is the correct result, not repeated work.

## Addendum #894: .NET project graph (2026-12-07, part 1 of #887)
Reader `src/analyzer/architecture/dotnetProjects.ts`, units in `architectureUnits.ts` and `workspaceUnits.ts`. Spec: `.claude/aidd-state/887/spec-894.md`.
1. **Computed per build, from text, never cached.** `declaredStructure` calls `readDotnetGraph(root)` once per build and passes the `DotnetGraph` to `assignUnits`, `elementAssignment` and `buildArchitectureUnits`. No XML parser, no dependency, nothing expanded, MSBuild never run. Nothing is persisted, so no cache or index version changes.
2. **One unit per folder.** `DotnetProject.folder` is the unit; its name stays `manifestName` (the `.csproj` stem; `<AssemblyName>` not read). Two `.csproj` in one folder: one unit with the folder key, and `warnSharedFolders` warns on every file after the first.
3. **Effective unit: `UnitAssignment.projectUnits`** (project folder to unit key, `mapProjects`). Same rule as files: deepest unit folder, else top-level folder, else `ROOT_UNIT`. Projects below a `TEST_FOLDERS` segment fold into the unit around them. A project with no analysed file is still a unit when it is a unit by itself. With `unitsFrom: "elements"`, `elementProjectUnits` maps a project to the element holding most of its files (ties by code unit); a project with no file in an element has no entry.
4. **Declared edges.** `declaredPairs` maps each `DotnetRef` to a unit pair. Same-unit references are dropped silently. A reference with an unmapped end is counted in one `projectWarnings` entry ("N project reference(s) not drawn"). A declared pair missing from `pairs` is inserted with all three counts at 0, so layers, cycles and `unitEdges` read one map.
5. **`origin`** (`UnitEdgeOrigin`, `src/shared/architecture-model.ts`): omitted = observed; `"declared"` when `fileEdgeCount` is 0, `"both"` otherwise. `declaredIn` = first referencing `.csproj` by code unit.
6. **`cycleKind`**: any pair in the cycle with `fileEdgeCount === 0` returns `"runtime"` before the type-only and lazy checks (0 === 0 would read type-only).
7. **`revision`** gains `[declaredEdges, projectWarnings]` only when a workspace has declared edges or project warnings; every other revision, and every golden, is unchanged.
8. **Errors.** Per-file failures (unreadable, malformed, empty solution, missing project, reference outside the root) are `projectWarnings`, never a failing exit. `assertDrawable` throws `DotnetSolutionError` only when project files exist, no project is readable and no source file is analysed.
### Threat note (CWE-22, CWE-400, CWE-59)
- Every read goes through `readProjectText`: `isPathWithinRootCanonical` (realpath) first, then `lstat` regular file (symbolic link refused), then size <= `MAX_FILE_BYTES` (2 MiB).
- The walk follows no symbolic link and skips `node_modules`, `bin`, `obj` and `.git`, not `IGNORED_DIRECTORIES` (`build`, `out` are real project folders). It warns once per skipped link.
- `resolveInclude` refuses NUL, absolute (`/`, `\`, UNC, drive letter in both slash forms) and `..`-escaping paths ("leaves the workspace"). `$(`, `@(`, `%(`, `*`, `?` give an "unresolved MSBuild property or wildcard" warning, and nothing is expanded.
- Caps, each reported by a warning when hit: `MAX_PROJECT_FILES` 2000, `MAX_DIRECTORIES` 20 000, `MAX_REFS_PER_PROJECT` 1000 (and `MAX_REFS_TOTAL` 20 000 in all), `MAX_XML_DEPTH` 200. No entity expansion (no XML parser). `maskXml` blanks comments and CDATA, also for `deadcode/declaredEntryPoints.ts`.
### Limits that remain
- **#895**: C# resolution is still workspace-wide. Cross-project namesakes stay ambiguous (D5.9, risk table). The fix needs a file-to-project mapping, and maybe one unit per `.csproj` instead of per folder (shortcut in item 2). Global usings under `obj/` and `<Using Include>` items (D5.11) are still not read. Undeclared and unused references are not reported.
- **#896**: `PackageReference`, `Directory.Build.props` and `Directory.Packages.props` are not read. `$(Prop)` in an `Include` is never evaluated, so those references stay warnings.
- `.csproj` files still give no file facts or dependency (D3 "Freshness"). Only `.csproj` projects are read; `.fsproj` and `.vbproj` are not.

## Addendum #898: C# files to projects, per-project resolution, undeclared and unused references (2026-12-08, part 2 of #887)
Issue #898 (was #895, split into #898 then #899 for cycles). Lifts the "until #887" limits of D3 Freshness (`.csproj` gives no facts), D5.9 (duplicate full name across projects) and the risk-table row on cross-project namesakes. Baseline on `main` b24cca68: Serilog `ambiguousCount` 151 / 805 files, every example a cross-project namesake; CleanArchitecture 0 / 164.

1. **File to project owners, one pure module `src/analyzer/architecture/dotnetFileOwners.ts`.** `readDotnetGraph` also returns per project `compile: { defaults: boolean; items: { op: "include" | "remove"; pattern: string; exclude?: string[] }[] }`, read by the same masked scan as `ProjectReference`. `ownersOf(file)` returns the sorted set of owning project folders (the #894 identity: one unit per folder, `DotnetRef` is folder-based, so two `.csproj` in one folder own together):
   - SDK-style only: `defaults` starts on only when the project names an SDK (`<Project Sdk=`, `<Sdk Name=`, or `<Import` with `Sdk=`). A legacy project (no SDK) has no default glob and owns only its `Include`s, each file listed literally.
   - Default glob: the closest project folder at or above the file, when its `defaults` is on, the file is not under its `bin/` or `obj/`, and no later `Remove` of that project matches it. Then items apply in document order (MSBuild evaluates the SDK glob first).
   - A nested project folder stops the outer default glob. MSBuild's outer `**/*.cs` would also claim it; real SDK repos `Remove` it or fail with duplicate types, so closest-wins matches what builds.
   - `EnableDefaultCompileItems` or `EnableDefaultItems` literally `false` (case-insensitive) turns `defaults` off; the files of that folder are then owned only through `Include`, never passed to an outer project.
   - `Include` (minus its `Exclude`) adds the project as an owner, also for a linked file outside the project folder (`..\Shared\X.cs`). A linked file has no single owner: owners = every includer plus its default-glob owner, as MSBuild compiles it in each. The file's unit in the view stays the #894 folder rule, unchanged; owners only drive scope (3) and findings (4). **Deviation from AC1** (one project per file): a linked file has several owners; the human decides at GATE-5.
   - `Update` is ignored (no membership change). `Condition` is never evaluated: a conditioned `Include` counts, a conditioned `Remove` or `EnableDefault*` is ignored (maximal configuration: a larger owner set can hide an undeclared reference, never invent one).
   - Windows: `\` becomes `/`, paths go through `normalizePath`, and matching is case-insensitive (the #894 `byLower` rule).
   - Globs (`*`, `?`, `**`, `;`-separated) are matched against the indexed `.cs` paths only, never expanded on disk. Matching is segment-wise with the iterative two-pointer wildcard algorithm (at the segment level for `**`, inside a segment for `*`/`?`): O(pattern x path) worst case, no regex, no backtracking. A literal `Include`/`Remove` (no wildcard) is a lookup in a `Map` keyed by the normalized lowercase path, O(1); only wildcard patterns are matched, each only on files under its literal directory prefix. `ownersOf` is memoized per file and cleared on a project-model change.
   - Rejected: a precomputed file list per project (needs the file list at read time and a rebuild on every `.cs` create); "explicit include wins over the default glob" (differs from MSBuild for a linked file inside another project folder); full MSBuild evaluation (`Condition`, properties, imports: out of the text-only reader of #894).
2. **A file no project owns.** In a workspace where `readDotnetGraph(root).found` is false nothing changes and nothing is reported (no project model). In a .NET workspace, a file with no owner (no `.csproj` above, `Remove`d, or defaults off and not included) keeps today's workspace-wide scope and is reported, never silently:
   - `get_index_status` (MCP, LM tool, CLI views): additive `filesOutsideProjectsCount` and `filesOutsideProjectsExamples` (at most 5, `{ file, reason }`, reason one of "below no .csproj", "removed by X.csproj", "default items off in X.csproj"). Both `mcp` and `lm` texts of `get_index_status` in `toolDescriptions.ts` name them, and `npm run sync:tool-descriptions` rewrites the LM `modelDescription` in `package.json` (`--check` fails on drift).
   - `check-architecture`, `architecture` and the Architecture view: one `projectWarnings` entry ("N C# file(s) belong to no project, resolved against the whole workspace"), the existing #894 channel, no new UI.
   - D8 dead code: a file with no owner is never high-confidence dead (new `DeadCodeReason` `outside-any-project` in `deadCodeConfidence.ts`, named in the dead-code `toolDescriptions.ts` texts and `docs/CLI.md`): a `Remove`d file is often kept for another build. `DeadCodeScanner` reads owners from the parser model through `spider` (`LanguageService`), never from a second `readDotnetGraph`.
   - Rejected: no edges for it (loses true edges); scope = its folder's nearest project (invents an owner MSBuild does not use).
3. **Resolution scope per file: owners plus the transitive `ProjectReference` closure.** SDK-style projects flow `ProjectReference` transitively by default (`DisableTransitiveProjectReferences` false), so A -> B -> C makes C's types visible in A. The closure is a traversal with a visited set: textual `ProjectReference` cycles (A -> B -> A, which MSBuild rejects) end it. `DisableTransitiveProjectReferences`, `PrivateAssets` and `ReferenceOutputAssembly="false"` are not read: the closure over-approximates, which can hide an undeclared reference. The reverse error exists too: a `ProjectReference` the reader does not see (in `Directory.Build.props`/`.targets`, #896) makes the scope too small, so a real reference reads undeclared; (4) lowers that confidence to `medium` (listed limit). A shared file's scope is the union of its owners' closures.
   - Binding (`csharpBinder.ts`): pass 1 runs the D5 order with `lookup` filtered to sites whose file owners meet the scope (filter in the C# layer; `DeclarationIndex` stays language-neutral and unchanged). A use unbound by pass 1 runs pass 2 with today's workspace-wide rules, only when its key is declared somewhere outside the scope (a per-key site count, so external BCL names skip pass 2). A pass-2 binding emits the normal edge; it becomes an undeclared finding in (4). An ambiguous pass 1 stays ambiguous, no fallback.
   - `resolvePaths(fromFile, …)` and `ambiguityOf(fromFile, …)` now read `fromFile`: sites in scope first, all sites when none is in scope, then the D5.9 duplicate rule on that set. Serilog's `Some` in three test projects binds to the one in scope.
   - `hasScope` (namespace existence) stays workspace-wide: namespaces merge across assemblies and only qualified-name heads read it (listed limit).
   - Effect: `ambiguousCount` drops to in-scope CS0104 cases only. Proof: Serilog before/after (every baseline example gone), CleanArchitecture 0 -> 0 with correct findings, warm == `--reindex`.
   - D8 unchanged: ambiguous candidates stay out of high-confidence dead files; a namesake now bound in scope gets a real edge, so it is no longer a dead candidate.
   - Rejected: scope = direct references only (marks every SDK-transitive use undeclared, false positives on CleanArchitecture-style layering); out-of-scope name = unresolved (drops the edge AC1 must report).
4. **Undeclared and unused references: a pure finding pass, not rule violations.** `dotnetReferenceFindings(fileEdges, owners, graph)` in `src/analyzer/architecture/dotnetReferences.ts`, called by `declaredStructure` (one call site for CLI, MCP, view: parity by construction, ADR-776):
   - **Undeclared**: a file edge whose target's owners are all outside the closure of a source owner, per source owner. Aggregated per project pair: file-pair count, first example `{ source, target, line }`, `declaredIn` = source `.csproj`. Confidence `high`, or `medium` when a `Directory.Build.props`/`.targets` sits in the source project's folder ancestry, its `.csproj` has an `<Import`, or one of its references was refused or unresolved (these can add references the reader does not see, #896). Edges to or from unowned files are never findings.
   - **Unused**: a direct declared reference A -> B where no file owned by A has an edge to a file owned by B, and every project of closure(B) that A's files use is also reached through A's other direct references or their closures. So A -> B -> C with A using only C keeps A -> B (it is A's only path to C), and A -> B plus A -> C with A using only C flags A -> B. Always `low` (DI, reflection, XAML, analyzers, `ReferenceOutputAssembly="false"`).
   - Surfaces: additive `ArchitectureUnits.dotnetReferences?: { undeclared[]; unused[] }` and `ArchitectureUnitEdge.undeclaredFileEdgeCount?` (shared `architecture-model.ts`); `UnitEdgeOrigin` is reused unchanged (an undeclared pair is "observed" or "both" in elements mode). `revision` gains `dotnetReferences` only when present (#894 item 7: goldens unchanged). `check-architecture` prints two sections and SARIF results (`warning` for high/medium, `note` for low); MCP architecture tools return the fields (`toolDescriptions.ts` updated, no new tool); the view shows the count on the edge and a findings list (layout: Camille).
   - Exit code: no finding of any confidence fails `check-architecture` in #898; `passed` is unchanged.
   - Rejected: implicit rule violations (baseline and SARIF for free, but a rule absent from the config confuses `rules`, `off` and the baseline key, and an unused reference is not a file pair); a new `UnitEdgeOrigin` value (breaks exhaustive switches in the webview for a count that fits an optional field).
5. **Invalidation.** `.csproj` is already indexed and watched (`CSHARP_EXTENSIONS`, `WATCH_GLOB`), so every path reaches `CSharpParser.affectedBy`. It now accepts an in-root, not-ignored `.csproj` (D7.6 rules otherwise): it updates the project model (6) and returns the union of the indexed `.cs` files whose scope fingerprint (sorted owners + closure) changed and `writersOf` the names declared in files whose owners changed (their declarations moved in or out of other files' scopes). It then bumps `indexRevision` (unresolved-report cache key).
   - Unknown baseline: `restoreDeclarations` sets a one-shot flag, since restored edges were bound with a project model this process never saw. The first `.csproj` `affectedBy` returns every indexed `.cs` file and clears it. After that, a `.csproj` whose `mtime`/`size` equal the model's stamps returns `[]`. The `.csproj` branch also reads and clears the declaration index's `untrusted` flag (D7.7) itself, because `accepts()` returns `[]` for a non-`.cs` path before that flag is read: when `declarations.json` is unusable but the reverse index is restored (`IndexCache` restores them separately), the first `.csproj` `affectedBy` still returns every indexed `.cs` file. `buildFromScratch` clears both flags, since its edges are bound with the current model. Rejected: persisting the project model in `declarations.json` (new format and guard for a rare event).
   - VS Code (`ExtensionEventHub`), MCP (`fileWatcher`) and warm CLI/extension (`reindexStaleFiles` with `deletedFiles`) already call `reanalyzeDependentsOf`/`affectedBy`: no caller change. `.sln`/`.slnx` change grouping only, not scope.
   - `INDEX_VERSION` 10 -> 11: persisted edges were bound workspace-wide. `declarations.json` content is unchanged, but its guard folds the reverse-index version, so it is rebuilt once too. Test: after each `.csproj` edit kind (add/remove reference, `Compile Remove`, defaults off, project deleted), warm edges == `--reindex`.
6. **Performance.** Requirement: one project model per root per thread (module state: the extension host and each worker hold their own copy, kept in agreement by the per-build re-stat), shared by `CSharpParser` and `declaredStructure` (today `workspaceUnits.ts` and `checkArchitecture.ts` each call `readDotnetGraph`), held with the parser and dropped by `LanguageService.releaseWorkspace`. One `readDotnetGraph` walk builds it. An event on a `.csproj` re-parses only that file (create adds it, delete removes it); no event triggers a walk. `declaredStructure` re-stats the known project and solution files per build and re-parses the changed ones, no walk. Other cost: memoized `ownersOf` (O(1) literal, else O(depth + wildcard patterns) per file), a scope filter per `lookup`, pass 2 only for names declared out of scope. Measured with `scripts/bench-e2e.mjs`, interleaved A/B against `main`, on `csharp`, `csharp-generated` (one root `.csproj`: overhead, not narrowing), a `csharp-generated` variant split into 10 chained projects, and a 10 000-file synthetic variant with legacy projects listing every file as a literal `Compile Include`. Rule: over +10 % on a corpus of 3 000 files or more blocks the PR until mitigated.
7. **Security (CWE-22/23/59, CWE-400).** `Compile` items do not use the shared `UNRESOLVED` test (`[*?]` refusal, kept unchanged for `ProjectReference` in `resolveReference`); they use their own test without `[*?]`. The raw text (`\` turned into `/`) is split into segments before any normalization, because `path.posix.normalize` erases a `**/..` pair; a `..` segment after the first wildcard segment is refused there. Only the literal prefix then goes through `resolveInclude`: NUL, absolute (`/`, `\`, UNC, drive letter in both slash forms) and `..`-escaping paths are refused. The escape check runs on the normalized literal prefix (segments before the first wildcard). Refusals are reported with a `projectWarnings` entry naming the `.csproj` ("compile item leaves the workspace"); an inside `..\` (linked file) is allowed. `$(`, `@(`, `%(` give the "unresolved MSBuild property" warning and the item is skipped (a skipped `Remove` keeps the file owned). Nothing is read or `stat`ed for a pattern: matching uses the indexed list, which `SourceFileCollector` builds without following symbolic links, so a symlinked path never matches. A literal `Include` matching no indexed file gets a warning ("matches no analysed file"). Compile-item caps (#898 review, CWE-400), each reported by one warning for the surplus: 20 000 items per project and 100 000 in all, 200 wildcard items per project and 2 000 in all (matching costs items x indexed files; literals are a map lookup), 1 000 `;` parts per `Include` or `Exclude` value, 10 warnings per project then one count line; an item equal to the one before it is dropped. `Exclude` is one shared array per tag. `Exclude` patterns have their own budgets, charged before resolving: 2 000 per project and 20 000 in all for the parts read per tag (a tag past it is dropped, one warning counts the tags), and 2 000 per project, 4 000 in all for the parts carried by kept items (an item past it is dropped and counted with the compile items; 12 nested projects over 3 600 files match in about 0.4 s). Wildcard matching is bounded by depth and by work (round 4): `*` runs inside a segment and `**` runs between segments are collapsed to one when the pattern is resolved (`**/***.cs` reads `**/*.cs`, so the repeats are dropped as equal items); a wildcard pattern (Include or Exclude) past 32 segments after its wildcard, or with a wildcard segment over 64 characters, is skipped with a warning; a file path over 128 segments matches no wildcard item (one warning per scan). `createFileOwners` counts the real work, per file: every loop step of the two matchers (wildcard items and their carried `Exclude` patterns) is charged to the file being decided. A file that spends `MATCH_STEPS_PER_FILE` (20 000; 180 realistic globs reaching one file cost about 5 000) is decided without any wildcard item (default ownership stays, literal items still apply) and counted in ONE warning naming the first project whose item drained it. The cap is per file, so the total is files x cap whatever the order files are decided in (about 70 us a file at worst): the units path and the parser path, which indexes no file list up front, give the same owners. Wildcard items are indexed by literal folder prefix (segments before the first `*`/`?`); a file meets only the items whose prefix is one of its ancestor folders (one map lookup per ancestor, ancestors built in one pass); items with no prefix (`..\**`, `**/x`) meet every file. Measured: 60 projects x 3 normal globs lose no item at 20 000 files (0.04 s) or 100 000 files (0.18 s); 2 000 match-anywhere items trip every file, 1.4 s per 20 000 files, 7 s per 100 000. A closest-project lookup visits only the folder depths holding a project (it was one string join per path segment). Findings index projects by folder once per graph (no scan of every project per pair). A rooted pattern (`/`, `\`, UNC, drive letter) is refused on the raw text, before the split. The unused-reference pass is skipped above 5 000 project-to-project references (`MAX_UNUSED_REFS`, a project warning says so). Patterns over 1 024 characters are skipped with a warning; texts through `shown`.

Impact per layer: **analyzer** `dotnetProjects.ts` (compile items, props/import flags), new `dotnetFileOwners.ts` and `dotnetReferences.ts`, `CSharpParser.ts`, `csharpBinder.ts`, `unresolvedImports.ts`, `deadcode/DeadCodeScanner.ts` and `deadCodeConfidence.ts`, `LanguageService.ts` (model ownership), `workspaceUnits.ts`, `architectureMatrix.ts`, `ReverseIndex.ts`. `languages/CSharpParser.ts` importing `architecture/` is a new folder-level direction (no file cycle; same `analyzer` element, `graphit.architecture.json` unchanged). **shared** `architecture-model.ts` (additive). **mcp** `toolDescriptions.ts`, `markdownViews.ts`. **cli** `checkArchitecture*.ts` (shared model, no own `readDotnetGraph`), `architectureTables.ts`. **package.json** LM `modelDescription` by `sync:tool-descriptions`; **docs** `docs/CLI.md`. **extension** none. **webview** Architecture view edge count and findings list (no new message: the fields ride `ArchitectureUnits`).

Limits that remain: `obj/` global usings and `<Using Include>` (D5.11) are still not read, so a file relying on SDK implicit usings binds BCL names as before and a project type reached only through such a using stays external; `Directory.Build.props`/`.targets`, `PackageReference` (#896); transitive-flow switches and references the reader does not see (3); `hasScope` workspace-wide; a `.sln`/`.slnx` created while a watcher runs is seen at the next walk (restart or `--reindex`); `.fsproj`/`.vbproj`; cycles of undeclared edges (#899).

Questions for GATE-5:
- AC1 deviation: a linked file has several owners (1), not one project.
- Undeclared and unused findings never fail `check-architecture` in #898 (4): accept, or gate on `high`?
- Re-resolve cost after a `.csproj` edit: every file whose scope changed plus the writers of moved names (5); a root `.csproj` edit can re-bind most of the workspace.
- `DisableTransitiveProjectReferences`, `PrivateAssets` and `ReferenceOutputAssembly="false"` stay unread (3).
- Bench: the 10-project and 10 000-file legacy variants (6) are added to `scripts/bench-e2e.mjs` in this PR.

## Addendum #896: NuGet packages, central package management and build props (2026-12-11, part 3 of #887)

Context: #896 lists the NuGet packages of each project, resolves central package management (CPM) and reads the properties inherited from `Directory.Build.props` and `Directory.Packages.props`. Decisions the implementation depends on:

1. **MSBuild is never run and `project.assets.json` is never read.** Facts come from text at build time (`dotnetBuildProps.ts`, over the `dotnetXml.ts` scanner and the one bounded reader `readProjectText`) and are never cached: no `INDEX_VERSION` bump, warm equals cold by construction.
2. **Condition policy.** Conditions are never evaluated. Conditional items are listed with `conditional: true` (union, flagged; an unconditional entry of the same id wins the flag). A conditional property assignment is not applied: the candidates are printed (`conditionalValues`) with a `partial` note. A CPM switch set only under a condition resolves as ON, every package flagged `conditional`.
3. **Import position is ignored** (the parent applies first; a `partial` guard names a file with an import after a property). `Directory.Build.targets`, `Directory.Solution.props`, `.rsp` and `DirectoryBuildPropsPath` are not read; props above the workspace root are never read or `stat`ed (fixed note).
4. **No namespace-to-package mapping** (#903): `csharpBinder` is unchanged.
5. **Substitution bag** = properties assigned in the chain plus two reserved names (`MSBuildProjectName`, `MSBuildThisFileDirectory`, workspace-relative). Environment variables, property functions and absolute directories are never expanded; no property reaches a filesystem path except the literal import idiom.
6. **Model.** Additive optional `ArchitectureUnits.dotnetProjects?: DotnetProjectInfo[]` in `shared/architecture-model.ts`, stripped from the webview post in `viewUnitLevel`. Additive MCP, CLI and codemap fields are not a contract break.
7. **Props watcher.** Own watcher, events not enqueued in `FileChangeScheduler`, `obj`/`bin`/`node_modules`/`.git` ignored on the workspace-relative path, filtered by the read set of `DotnetGraph`.

Work bounds (CWE-400, counters, never timers): import depth 10, 20 imports per file, one visited set per project traversal keyed on the normalized relative path, 50 distinct props files per project, 2000 distinct props paths per run, 5000 produced items and 2000 property assignments per file, values 1024 characters cut during expansion, ids and versions 100, 500 packages per project and 10 000 rows per run, and one run-wide evaluation budget of 5 000 000 units (human decision, 2026-12-11). Every file goes through `readProjectText` (CWE-22, symlinks refused); an absent file is reported as the structured code `missing`, never matched on message text.

## Addendum #913: C# symbol-level tools route by symbol kind (2026-12-13, part 2 of #878)

Context: #912 gave C# a symbol graph (types and members, edges at type level or `Type.Member`, never member to member). #913 makes the symbol-level tools answer on `.cs` files. A measurement on a public C# project (about 800 files) decided the data source of each tool: the symbol graph finds about seven times more files using a type than the call graph's type-use edges, and it has no member-to-member edge, while the call graph has the method callers.

1. **Route by symbol kind, selector first.** `routeCsharpSymbol` reads the nodes of one single-file extraction (no workspace index, no symbol graph). A `symbolId` or `startLine` picks the node, and its kind decides. A name alone routes to `type` when the only candidates are one type and its constructors, to `member` when no candidate is a type, and is an `AMBIGUOUS_REFERENCE` error otherwise. Routing through the symbol graph was rejected: it costs a full symbol analysis of the file per call.
2. **A type answers from the symbol graph, a member from the call graph.** `get_impact_analysis` and `get_symbol_dependents` of a type use `getSymbolDependents` with the symbol graph's own key (`Outer.Inner` for a nested type, the bare name for a generic one); transitive impact of a type is an error. `trace_function_execution`, impact and dependents of a member, and `get_symbol_callers` walk the call graph with the same BFS as `query_call_graph`, moved to `src/analyzer/callgraph/CallGraphRelations.ts`, so a resolved symbol gets the same callers and callees. Answers carry `dataSource`.
3. **Intra-file call flow comes from one bounded single-file extraction.** `generate_codemap` `callFlow` and `analyze_file_logic` read the file once (size bound before parse) and keep the `CALLS` edges between the file's own members. The symbol graph keeps no member-to-member edge: the #912 decision stands.
4. **`verify_dependency_usage` answers from binder-proven uses.** `getSymbolUsesBetween` lists the target's symbols that the source's symbol graph uses. A `using` directive alone is not a use.
5. **Bounded walks and readable pages.** The walk stops at a relation cap inside the BFS and the SQL query, and returns `truncated`, `nextOffset` and a shell-quoted `query_call_graph` command for the next page. The extractor does bounded work per file for every language (source size, syntax-tree depth and capture count), and a refused file is named in `get_index_status`.

Limits that remain: calls whose receiver needs type inference (fluent chains) are not resolved; calls between overloads of one file give no intra-file edge; overloads share one node in the symbol graph.
