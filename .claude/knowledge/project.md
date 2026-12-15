# Graph-It-Live pitfalls

## Analyzer

- Probe grammar behavior with the shipped wasm (`node_modules/tree-sitter-c-sharp`, see `esbuild.js`), never `tree-sitter-wasms`: versions differ and error rates change several-fold.
- `MAX_EXTRACT_CAPTURES` counts query captures and refuses the whole file; collect per-node data for non-call-graph tables with a post-capture `descendantsOfType` walk, not new `.scm` captures.
- `assertSourceSize` (1 MiB) in `extractSource` fires before any feature-level size bound, which can make a spec'd bound dead code.
- `GraphExtractor.extractFile` is the cheap single-file extraction for per-file tools but reads without a size cap; call `extractSource` with already-bounded content.
- Reuse existing stat-first readers (`readCacheFile` in `src/analyzer/cache/cacheRead.ts`, `readWorkspaceText`); their errors embed absolute paths, so map codes to fixed messages.
- `WasmParserFactory` init errors embed the absolute wasm path: wrap them in a fixed message with the factory error as `cause`.
- `AstWorker` falls back to `process.cwd()` when `extensionPath` is missing, and the AST worker and `SignatureAnalyzer` get no `rootDir`: test "missing X" errors against that fallback; messages stay basename-only.
- `BreakingChangeType` exists in `SignatureAnalyzer.ts` and `src/mcp/types.ts`: change both with a parity test; `ts-morph` parses `.cs` as TypeScript silently, so non-C# methods need an explicit throw for `.cs`.
- `SUPPORTED_SYMBOL_ANALYSIS_EXTENSIONS` flips `isAstUnsupportedFile` and `isUsageUnverifiable`; `CSHARP_EXTENSIONS` contains `.csproj`, so never spread it into a symbol or analysis list.
- `Spider.invalidateFile` drops the file's own outgoing edges until re-analysed: re-analyse the file itself or `find_referencing_files` diverges from `--reindex`; `LanguageService.releaseWorkspace(root)` drops every parser of that root for all Spiders, so test with a second live Spider.
- `UnresolvedImport` has five callers: add optional fields, never a parallel array; `getUnresolvedImports` caches on `[recorded, unindexed, indexedFiles]`, so fields from another source need their own key part.
- `jsonToToon` encodes one array: encode composite payloads as separate blocks plus a meta line, and flatten nested row arrays (`encodeToonSections` writes them as one JSON cell).

## C#

- Grammar 0.24 has no `record_struct_declaration` (`record struct` is a `record_declaration` with an anonymous `struct` child); class primary-constructor bases are a flat `base_list`, record ones `primary_constructor_base_type`; a local class in a method body is a syntax error.
- `csharp.scm` captures INHERITS only for identifier and qualified bases: generic and primary-constructor bases give no edge, so an absent edge never means missing.
- File edges are binder-proven type uses: `using` alone gives 0 dependencies, and removing a type removes its consumers' edge, so removals need a text route (`git grep -w` at head) reported as partial.
- The symbol graph has no member-to-member edges: route members to the call graph and types to `getSymbolDependents` using `symbolId` or `startLine`, not the name alone; comparison names are `Ns.Type[.Member]`, symbol-graph names are namespace-less, constructors are `.ctor`.
- Members used without their name (Deconstruct, GetEnumerator, Dispose, GetAwaiter, Add, ToString, operators, indexers, constructors, positional record properties) must skip text narrowing.
- Attribute names: strip balanced `<...>` before splitting on `.`; handle `::` and verbatim `@X` (a different type from `XAttribute`); alias rows must match both alias and target name.
- Framework attributes resolve with global reason NULL and inherited ones need assembly metadata: report `incomplete`, never `missing` or `satisfied`; for partial types a single part found is unread.
- "Not compared:" lines in `nonBreakingChanges` carry per-file caveats, emitted per file side: consumers aggregate them and the review gate must forward them to `limitations`.
- `partial` impact weighs 50 + 10 on any error break: use it only for failure, cap or overflow, and catch `ANALYSIS_LIMIT_EXCEEDED` (over 1000 referrers) per symbol.
- `isTestFilePath` feeds `hasTestCoverage`: over-detection hides risk, so use case-sensitive suffix rules.
- `inactiveRanges` ignores `#define` and `#undef`, and class nodes in inactive branches are still extracted.
- `nodes.owner` is `csharpContainer`: whitespace stripped, comments kept; fix the producer instead of normalizing afterwards.
- The grammar accepts zero-width joiner in identifiers; `git grep -w` and ASCII `\b` miss such names and `global using` aliases.
- Watcher globs for `*.props` and `*.targets` also match `obj/` and `bin/`: exclude `SKIPPED_DIRECTORIES`; aggregate warnings per project to stay under `MAX_WARNINGS` (500); conditional MSBuild properties need candidate values.
- `CSharpProjects.ownersOf` returns `[]` for no model, no owner and files outside the root: use `ensure().found` for "no .NET project".

## CLI and MCP contract

- `classifyError` (`src/cli/errors.ts`) sniffs message substrings (`outside workspace`, `Workspace not`, `not initialized`, `no rootDir`) and treats only AMBIGUOUS_REFERENCE specially: new wording must avoid them, and a new error code exits 1 unless stated.
- MCP path params are validated centrally (`PATH_PARAMS` in `src/mcp/types.ts`) and SDK `inputSchema` limits must match the worker schemas so oversize input is rejected before IPC.
- `query_call_graph` returns ambiguity as a result while trace and impact throw; pagination hints carry `--direction` and `--depth`, and a BFS cap replaces the exact total with `nextOffset`.
- `shownRelation` spreads relation objects: a new optional field leaks into released output without an exact-JSON golden test.
- `get_index_status` spans `Spider.getIndexStatus`, `GetIndexStatusResult` and its consumers (LM tools, `summary.ts`, `tool.ts`, `markdownViews.ts`): update all.
- `redactAbsolutePaths` and LM redaction rewrite absolute-looking source values: exempt source-text fields and add a CLI/MCP/LM parity test.
- `set_workspace` has no root allowlist and shares a serialization lock with `rebuild_index` and `invalidate_files`; `serveStdio(() => server)` reuses one server across protocol eras.
- A new CLI flag used by the Review Gate action needs an opt-in input because an older pinned CLI fails on unknown options; `--no-cache` and `GRAPH_IT_NO_CACHE=1` are CLI-only.

## Paths and Windows

- Use the shared `isPathWithinRootCanonical` (`src/shared/pathSecurity.ts`), not the copy in `src/mcp/types.ts`.
- Print output paths with `toWorkspaceRelativePath` (`[external:x]`), tested by first path segment, never `startsWith("..")`.
- Project-file path specs must refuse absolute and drive-letter paths explicitly (backslash-to-slash makes `C:\x` look relative) and canonical-check before reading.

## Performance and caches

- sql.js 3.54 (no `ANALYZE`) ignores a partial index when a plain index covers a WHERE column: spell `INDEXED BY` with the predicate and add an `EXPLAIN QUERY PLAN` unit test; `nodes` has no index on `name` and `path GLOB ?` may scan.
- `resolveExternalEdges` runs on every save in the extension host (sync sql.js): gate it with dirty state, wrap its top in an outer try/catch, and store "base outside workspace" at index time because it deletes unresolved `@@external` stubs.
- A dirty-state resolver must fire on marker-row changes (`markNotIndexed`, `invalidateFile`, `indexFile` over a marker); a DB-side resolver may read only persisted comment-free columns, never display columns or ones it rewrites.
- `SYMBOL_CACHE_SCHEMA` is global: bump it only when the entry format changes, and measure the first run on a non-target corpus; the worker bundle hash already drops caches on any worker change.
- `getSymbolDependents` reads the file-level reverse index then `getSymbolGraph` per referencing file; Symbol View loops sequentially: cap before that fan-out.
- `ReviewGateAnalyzer.getChangedFiles` caps by design and the review default `maxFiles` is 200: pass `Number.POSITIVE_INFINITY` or raise `--maxFiles` for whole-corpus proofs; `ReviewCache` keys need a part for every new input.
- `BranchWatchAnalyzer.git()` returns stdout only (4 MiB, 10 s): needing stderr or larger limits means refactoring it; git rename detection limits need a real-git integration test.

## Extension and webview

- Module state is per thread (extension host, `IndexerWorker`, MCP worker): name the thread that produces each derived fact.
- `ArchitectureViewService` exists only with a workspace and Spider; views that must work on a single file live in a separate service.
- `markStale` drops non-create events for files not in `graph.files`, and `SourceFileWatcher` feeds the re-index scheduler: a non-source watcher needs the `isConfigFile` bypass and its own callback; the MCP watcher invalidates lazily while `ExtensionEventHub` re-analyses eagerly.
- `viewUnitLevel` (`architectureView.ts`) is the single choke point keeping `ArchitectureUnits` fields out of the webview post.
- Never inject analyzer SVG with `innerHTML` (its `<style>` leaks globally): use `<img data:>` plus overlays.
