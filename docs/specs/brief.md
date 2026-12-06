# Brief — #886 C# file dependencies by declared type (GATE-0)

Issue: [#886](https://github.com/magic5644/Graph-It-Live/issues/886), milestone 1.27.0, branch `fix/886-csharp-dependencies-by-type`.
Milestone order: #886 → #887 (.NET solutions and projects) → #878 (C# symbols, reuses this index) → #879 → #880 → release 1.27.0.

## Problem

`CSharpParser.resolvePath()` turns `using A.B;` into a folder and links the file to the first `.cs` file of that folder in alphabetical order. Black-box run with v1.26.3 on `tests/fixtures/csharp-project`: `Controllers/UserController.cs` links to `Models/Product.cs`, not `Models/User.cs`. Types of the same or a parent namespace give no edge. `isFrameworkNamespace()` drops `System`, `Microsoft`, `Serilog` and 7 other prefixes, so in the Serilog repository its own `using Serilog.*` give no edge.

## Graph-It evidence (before any change)

| Item | Callers / readers | Impact |
| --- | --- | --- |
| `CSharpParser` (export) | `src/analyzer/LanguageService.ts`, `tests/analyzer/CSharpParser.test.ts` | One instance per `LanguageService`: main thread (Spider), `IndexerWorker` (worker thread), `treeAnalyzer` (review-pr base and head trees), CLI and MCP each build their own. |
| `CSharpParser.resolvePath` | Call graph: test only (calls go through `ILanguageAnalyzer`). Interface call sites: `utils/resolveFileImports.ts:32` (used by `spider/SpiderDependencyAnalyzer.ts:42`, `IndexerWorker.ts:187`, `architecture/architectureReview.ts:200`), `Spider.ts:800`, `spider/SpiderSymbolService.ts:268,1170` | Every file edge: file graph, Architecture view, matrix, diagrams, cycles, review-pr delta, reverse index. |
| `CSharpParser.localTargetOf` | `ILanguageAnalyzer` optional method, unresolved-import report (#774) | Returns null today: C# never appears in the unresolved report. |
| Reverse index | `ReverseIndex.addDependencies` stores deps, `unresolvedImports`, file hash; persisted with `INDEX_VERSION = 9` | Edges of an unchanged file stay cached by hash: a change in another file's declared types does not reach them today. |
| Re-resolution on change | `ReverseIndex.getUnresolvedImportersOf` (file stem + folder name), called by `Spider.reanalyzeUnresolvedImporters` from `ExtensionEventHub.ts:210` and `mcp/worker/fileWatcher.ts:328` (create only), and by `ReverseIndex.addUnindexedFiles` (CLI warm run) | Keyed by file name: a C# type name is not a file name, so a new, renamed or deleted type would not re-resolve its users. |
| Reusable bricks | `languages/csharpSymbols.ts` (declared types, `partial`, `using static`, `global using static`, name uses, `[Foo]` → `FooAttribute`); `callgraph/qualifiedCalls.ts` `csharpContainer`, `csharpUsingAliases` (enclosing namespaces, alias lookup through parents) | Extraction exists; no workspace index of declared types by namespace exists. |

## Same defect in other languages (checked, not fixed here)

- **Go**: same defect. `GoParser.findFirstGoFile` links an import to the first `.go` file of the package folder: `go-project/server/handler.go` uses `models.User`, edge goes to `models/product.go`.
- **Java**: no folder → first file mapping; a class import resolves to its file. Missing edges: a wildcard import `a.b.*` (`classSegments` returns null) and a class of the same package give no edge.
- Proposal: open one issue each in 1.28.0 with these findings; both reuse the index designed here.

## Scope

- C# file edges come from the types a file uses, resolved against a workspace index of declared types per namespace, in C# lookup order: enclosing namespace and its parents, `using` and `global using` (any file of the workspace), `using static`, aliases. All `partial` parts are targets.
- Uses read from the syntax tree: type positions, generics, nested types, attributes (`[Foo]` → `FooAttribute`), `typeof`, `nameof`, `is`/`as`, base types and interfaces, `new`, static member access. Comments and strings never count.
- A name two candidate namespaces declare at the same lookup step is ambiguous: no edge, reported as unresolved. A name no workspace file declares is external: no edge, not reported.
- `isFrameworkNamespace()`, its prefix list and folder resolution are deleted.
- Incremental: an edit, rename or delete of a declaring file re-resolves the files that use its old or new type names (VS Code watcher, MCP watcher, CLI warm run).
- Index shape reusable by Go (package → identifiers) and Java (package → classes) without implementing them.

## Actors

Developers and AI agents using the CLI (`graph-it`), the MCP server and the VS Code extension on C# code.

## Technical constraints

- `src/analyzer/**` stays Node-only; `graphit.architecture.json` at 0 violations, 0 unmatched files.
- Every surface builds its own `LanguageService`; the index must work in the worker thread, the main thread and the review-pr tree copies.
- Paths normalized before Map keys; Windows paths covered by tests.
- Cold C# index time and memory measured A/B with `scripts/bench-e2e.mjs`; other languages within noise.

## Out of scope

- Project boundaries (`.csproj`, `ProjectReference`, `PackageReference`): #887. Here the index spans the whole workspace, so two projects declaring the same type in the same namespace make the name ambiguous.
- C# symbol analysis (#878), signatures (#879), attributes (#880).
- Go and Java fixes (1.28.0).

## Acceptance signal

The 11 acceptance criteria of #886, each pinned by a unit test on disk fixtures under `tests/analyzer/fixtures/`, plus the black-box runs (fresh Serilog clone and one other public C# project, cold and warm, CLI and MCP, Architecture view and matrix opened) pasted in the PR.

## Questions for GATE-0

1. **Edge label**: each C# edge shows the used type's full name as its `module` (`MyApp.Models.User`), one edge per declaring file, line of the first use. OK?
2. **Unresolved report**: only ambiguous names appear in `get_index_status` unresolved imports; external names (`List`, `ILogger`) stay silent. OK?
3. **Persistence**: no new persisted index in this change: each process builds the type index from disk on first C# resolution; the reverse-index version is bumped so 1.26.x caches re-index. Persist the index only if the warm-CLI bench shows a regression. OK?
4. **Go and Java issues**: open both in 1.28.0 with the findings above?
