# ADR-699: Unused exports for Go, Java and C#

Status: accepted (GATE-5, 2026-12-04). Date: 2026-12-04. Issue: #699. Stories: `docs/specs/requirements/699-dead-code-go-java-csharp-stories.md`.

## Context

The unused-export scan (`SpiderSymbolService.findUnusedSymbols`) reasons per file: the reverse index gives the files importing the target, their symbol analysis gives which exports they use. Go, Java and C# do not import files: a Go import names a package directory (today resolved to its first `.go` file), a C# `using` a namespace, a Java `import p.*` a package; same-package Go and Java files, and every C# file of a project, see each other without any import. Their reverse-index edges therefore say nothing about which file's exports are used.

## Decision

1. **One name-use analyzer** (`NameUseSymbolAnalyzer` in `src/analyzer/languages/`, one extractor per grammar: `goSymbols.ts`, `javaSymbols.ts`, `csharpSymbols.ts`) runs in the AST worker on the tree-sitter WASM grammars already shipped. It returns the exports (stories G1–G2, J1, C1, with `isDecorated`, `overrides`, `entryPoint`) and the names the file writes (`NameUses`: bare names, member names, supertypes, Go package clause and dot import), cached with the rest of the analysis (`SymbolAnalysisCache`, content-hash keyed). It returns no cross-file dependency. `getSymbolGraph` stays empty for these languages, so indexing, the symbol view, codemap and import-usage checks are unchanged; only the unused-export check (`SpiderNameUseScan`, behind `findUnusedSymbols`, `scanDeadCode` and `getExportedSymbols`) reads it. No new interface, no new layer.
2. **Use by name, scoped per language**: per scan, `SpiderNameUseScan` analyses every file of the target's language once and indexes the names they write (name → files); for Go, a package's importers come from the reverse index (an import resolves to one file of the package folder). `findUnusedSymbols` asks it whether a file that sees the export (Go: same package or an importer; Java, C#: any file of the language) writes the name in the form its kind requires (type name; member access `.name`, or bare in its own file or a subtype's; Go `pkg.Name` in an importer, bare in its package). Name-based on purpose: a collision can only hide a dead export; no type inference (a wrongly resolved call would report live code).
3. **Confidence** keeps the #690 model and reasons; two conventions are added: `convention:implements` (Java `@Override`, C# `override`, every Go method; a C# explicit interface implementation has no access modifier and is no export: their caller may be outside the workspace) and the existing `convention:decorated` extended to Java annotations and C# attributes, both capped at `medium`. Declared entry points (`declaredEntryPoints.ts`) gain the Go, Java and C# rows of #690 (stories G5, J5, C5) and the manifests `go.mod`, `pom.xml`, `build.gradle(.kts)`, `*.csproj`, `Directory.Build.props`, `module-info.java`, `META-INF/services/*`. Razor views (`.cshtml`, `.razor`) join the C# name index as readers: their identifiers are tokenised, not parsed.
4. **Cache**: the analyses go through the existing `SymbolAnalysisCache` (content-hash keyed, persisted), so a warm scan parses nothing; the name index lives for one scan only. `DeadCodeTextIndex` reads the manifests (`go.mod`, ...) and the Go package clause. No new persistent cache.

## Alternatives rejected

- **Reverse-index edges to every file of a package or namespace**: changes the file graph of every view and tool (edge counts, cycles, architecture units) and multiplies edges; the dead-code scan is the only consumer that needs package granularity.
- **Call-graph SQLite index**: resolves Go/Java/C# calls (#499, #507) but holds calls, not type uses, and `Spider` has no access to it in the CLI `check` path; joining the two layers is a larger change than the gain.
- **Per-import symbol resolution (`pkg.Name` → declaring file)**: needs every package's declarations before any importer is analysed, i.e. a second pass; the name test gives the same answer with one pass.

## Consequences

- Recall is lower than for TypeScript (a common member name written anywhere keeps an export alive); precision holds, which #699 requires.
- Libraries (gin, gson, serilog) declare most of their API: few items are listed, the `excluded` list (verbose) shows why.
- Other languages pay nothing: no extra parse; the name index is built only when a scanned file is Go, Java or C# (story N2, measured).
- An analysis failure of a Go, Java or C# file propagates: a scan counts the file in `skippedFiles` instead of reporting it clean (story F1).
