# #699 Unused exports for Go, Java and C#: user stories

Date: 2026-12-04. Input: issue #699, `.claude/rules/user-contract.md`, the #690 confidence model (`deadCodeConfidence.ts`).
One PR, three commits in order: Go (G), Java (J), C# (C); shared failure stories (F) and non-regression (N) apply to each.

## Conventions

- **Surfaces**: `graph-it check` (workspace and one file), MCP `graphitlive_scan_dead_code` and `graphitlive_find_unused_symbols`, the VS Code dead-code view and LM tool. Same items on every surface (parity).
- **Proof kinds**: `unit` (Vitest, real tree-sitter WASM), `cli` (CLI contract test), `mcp` (MCP tool test), `e2e` (VS Code E2E), `bench` (`scripts/bench-e2e.mjs --no-vscode`, interleaved vs `main`), `blackbox` (fresh clone of a public repository, cold and warm, pasted in the PR *User-facing check*), `hand` (every `high` item of the corpus checked by hand, none live).
- **Use detection** (the three languages, validated at the gate): an export is used when a file that can see it writes its name in code (comments and strings masked), outside its own declaration, **in the form its kind requires**: a Java/C# type, its name anywhere; a Java/C# member, a member access `.name` (or Java `::name`) in any file, or a bare `name` in a file declaring a subtype of its type, directly or through another subtype (`extends T`, `implements T`, `: T`), reading it through a static import (C# `global using static` from any file), or declaring another `partial` part; a bare `name` in its own file only demotes it to `medium` (`named-in-own-file`); a Go export, `pkg.Name` in a file importing its package, or a bare `Name` in a file of the same package. "Can see" per language below. Name-based on purpose: a name collision hides a dead export (recall loss) but never reports a live one (precision first); no type inference.
- **Confidence** (unchanged #690 model): `high` = its package or type is referenced, nothing that sees it writes the name, no other evidence; `medium` = `test-only-use`, `convention:decorated`, `convention:implements`, `convention:test-file`, `convention:generated`; `low` = `no-importer` (nothing references the package or type: entry point by convention, review only). Declared entry points are never listed (`excluded` with `verbose`, with their reason).

## G. Go (package granularity)

| # | Criterion | Proof |
|---|---|---|
| G1 | Exports = top-level `func`, `type`, `var`, `const` whose name starts with an upper-case letter (Unicode `Lu`), each name of a grouped or multi-name declaration (`var A, B = …`, `const ( … )`) separately. Lower-case names, `_` and struct fields are never exports. | unit |
| G2 | An exported method (`func (r *T) Name()`) is an export with `parentSymbolId` = its type, never above `medium` (`convention:implements`): Go interfaces are satisfied implicitly, including by stdlib ones (`String`, `Error`, `ServeHTTP`). | unit |
| G3 | "Sees" = the other files of the same package directory (same `package` clause, `_test.go` external `package x_test` included) and the files that import the package (import path resolved to the directory via `go.mod`). A use is the bare name in the same package, `alias.Name` / `pkg.Name` (the import's name or alias) in an importer, a bare name in an importer with a dot import (`import . "x"`). | unit |
| G4 | Granularity is the package: a name declared in `a.go` and used only in `b.go` of the same package is used; a file other than the first of its package (today the reverse-index target of an import) gets `high`, not `low`, when its package is imported. | unit |
| G5 | Declared as used (#690 row): `func main` of `package main`, every `func init`, `Test*`/`Benchmark*`/`Example*`/`Fuzz*` of a `_test.go`; the exports of every package of a module that is not `main` and not under an `internal/` folder (public API consumed outside the workspace): `declared:go.mod#module`. | unit |
| G6 | Only `_test.go` files write the name: `medium` `test-only-use`. An export of a `_test.go` file: `medium` `convention:test-file`. A file starting with `// Code generated … DO NOT EDIT.`: `medium` `convention:generated`. | unit |
| G7 | A Go package nobody imports and no sibling uses: `low` `no-importer`. | unit |

## J. Java

| # | Criterion | Proof |
|---|---|---|
| J1 | Exports = `public` top-level and nested types (class, interface, enum, record, `@interface`), `public` methods and `public` fields of a type; interface members are public by default; enum constants and constructors are not exports (a constructor is used through its type name). | unit |
| J2 | "Sees" = every `.java` file of the workspace (package-private visibility is not an export; a `public` name is reachable from any package through an import or a fully qualified name). A local variable or parameter named like a member does not count (member form only). | unit |
| J3 | A method with `@Override` is never above `medium` (`convention:implements`): its caller may live outside the workspace (`compareTo` called by a sort). `@Override` is optional in Java: an implementation without it is a plain method. | unit |
| J4 | A type or member carrying an annotation, or a member of an annotated type, is never above `medium` (`convention:decorated`): frameworks (Spring, JUnit, JAX-RS, Jackson…) call it by reflection. Read from source until #866 provides the inventory. | unit |
| J5 | Declared as used: `public static void main(String[] …)` (and `String...`), the classes named in `META-INF/services/*`, the types of the packages a `module-info.java` `exports`; every export of a Maven or Gradle module that publishes a library (`pom.xml` `distributionManagement` in it or a workspace parent, Gradle `maven-publish` or `java-library`): `declared:<build file>#…`. | unit |
| J6 | Files under `src/test/` or named `*Test.java` / `*Tests.java` / `*IT.java`: tests (`test-only-use`, `convention:test-file`), as #690 does for other languages. | unit |

## C. C#

| # | Criterion | Proof |
|---|---|---|
| C1 | Exports = `public` types (class, struct, interface, enum, record, delegate) and `public` methods, properties, fields, events of a type; interface members are public by default. `internal`, `private`, `protected` are not exports. `.csproj` files are never analysed for symbols. | unit |
| C2 | "Sees" = every `.cs` file of the workspace. A `partial` type declared in several files is one name: a use anywhere counts for each part. | unit |
| C3 | An `override` method is never above `medium` (`convention:implements`). An explicit interface implementation (`void IFoo.Bar()`) has no access modifier and is no export. | unit |
| C4 | A member or type carrying an attribute (`[Fact]`, `[HttpGet]`, `[JsonProperty]`…), or a member of an attributed type: never above `medium` (`convention:decorated`). | unit |
| C5 | Declared as used: `static Main` and a file with top-level statements, every `.cs` file of a library published as a NuGet package (package metadata in its `.csproj` or a `Directory.Build.props` above it: `PackageId`, `PackageTags`, `PackageProjectUrl`, `PackageLicense*`, `PackageReadmeFile`, `PackageIcon`, `IsPackable` or `GeneratePackageOnBuild` `true`; not `OutputType` `Exe`/`WinExe`, not `IsPackable` `false`): `declared:<csproj>#package`. An SDK project packs by default, so `PackageId` alone misses libraries such as Serilog's. | unit |
| C6 | Files under a `*.Tests` / `*.Test` / `*.UnitTests` / `*.IntegrationTests` folder: tests. A test project (`.csproj` referencing xunit, NUnit, MSTest or `IsTestProject`) is excluded whole (`convention:test-project`). Razor `.cshtml` / `.razor` files read the names they write. | unit |

## F. Failure and edge cases (each language)

| # | Criterion | Proof |
|---|---|---|
| F1 | A file the parser cannot read (WASM missing, read error) is counted in `skippedFiles` with a warning; the scan goes on; never reported as "no dead code". A syntax error is parsed tolerantly: the exports before and after the error are still listed. | unit, cli |
| F2 | `find_unused_symbols` / `graph-it check <file>` on an unsupported extension (`.kt`, `.csproj`) is an error listing the supported extensions (now with `.go`, `.java`, `.cs`), exit 1 on the CLI, `isError` on MCP. | cli, mcp |
| F3 | A workspace or scope with no analysable file: `scannedFiles: 0` and a line saying no supported source file was found (no empty success). | cli, mcp |
| F4 | Windows paths: package directories and `META-INF/services` paths normalized (`normalizePath`) before any Set/Map; tests run on the 3-OS CI. | unit, ci |

## N. Non-regression and performance

| # | Criterion | Proof |
|---|---|---|
| N1 | TS, JS, Vue, Svelte, Python, Rust scan results identical to `main` on their corpora (diff of JSON output). | bench |
| N2 | Time and memory on the TS, Python, Rust, Vue corpora within 2 % of `main` (interleaved runs); Go, Java, C# text facts computed only for `.go`, `.java`, `.cs` files. | bench |
| N3 | Every `high` item of gin, gson and serilog (`scripts/bench-corpora.json`) checked by hand: none live. | hand |
| N4 | `graph-it check-architecture`: 0 violations, 0 unmatched files; touched files ≥ 80 % coverage; Sonar 0 issue. | ci |

## Out of scope

- Package-private (Java) and `internal` (C#) items: not exports, as Rust `pub(crate)` is not.
- Reflection by string (`Class.forName("…")`, `Type.GetType("…")`), DI containers configured in XML/JSON: covered only when the type carries an annotation or attribute (J4, C4).
- Kotlin, Scala, F#, VB.NET.
