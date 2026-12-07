# #886 C# file dependencies by declared type: user stories

Date: 2026-12-06 (round 2). Input: `docs/specs/brief.md` (GATE-0 approved), issue #886, `.claude/rules/user-contract.md`, `docs/architecture/ADR-886-csharp-type-index.md`.
Out of scope: `.csproj` boundaries (#887), C# symbols (#878), Go (#889), Java (#890), inherited members / nested types reached through base classes, extension-method receivers, bare member calls through a `global using static` declared in another file.

## Conventions

- **Actors**: Dev-CLI (`graph-it`), Agent-MCP (LLM client), Dev-VSCode (extension user).
- **Surfaces**: CLI `graph-it deps`/`reverse-deps` (file edges), MCP `analyze_dependencies`, `find_referencing_files`, `get_index_status`, VS Code file graph, Architecture view, matrix. Same edges on every surface (parity).
- **Fixtures**: unit cases live in `tests/analyzer/fixtures/csharp-types/<case>/` (new, one folder per case, real `.cs` files on disk, no mocks). Regression uses `tests/fixtures/csharp-project`. `tests/analyzer/fixtures/nameuse-csharp` is NOT reused (it belongs to #699).
- **Proof kinds**: `unit` (Vitest, real tree-sitter WASM), `cli`, `mcp`, `e2e` (VS Code), `bench`, `blackbox`.
- **Edge**: file A -> file B when A uses a type name that resolves to a type declared in B. `module` = full type name (`MyApp.Models.User`; generic: `MyApp.Repo<T>`), one edge per declaring file. Line = **first use** = lowest (line, column) of any use in A, alias and `using` lines included.
- **Declaration kinds indexed**: `class`, `interface`, `struct`, `enum`, `record`, `record struct`, `delegate`, nested types (indexed as `Outer.Inner`), `file`-scoped types (visible only inside their own file: never an edge target from another file).
- **Lookup order** (first step with a match wins; a step with two or more distinct candidates = ambiguous). Walk the namespace levels from the innermost enclosing namespace out to the global namespace. At each level N: (a) types declared in N (and nested types of the enclosing types first, at the innermost level); (b) aliases written in N's body; (c) `using` namespaces and `using static` nested types written in N's body: ONE step, so the same name from two of them is ambiguous (CS0104). At the global level, compilation-unit directives and every `global using` of the workspace come after the global-namespace types (AC3.4, Roslyn). A directive is bound from its own level outward, with the directives of outer levels in effect and only its own level's directives ignored (ADR D5.7).
- **Documented limits**: inherited members and nested types through base classes are not walked; extension methods (`using A.Ext;` + `x.Foo()` only) give no edge; a bare member call through a `global using static` declared in another file gives no edge; `.csproj` scope (#887); two projects declaring the same type in the same namespace are ambiguous until #887.

## Stories

### S1 Edge points to the declaring file and every declaration kind
As a developer, I want each C# edge to point to the file declaring the used type, so that the graph is not a guess from folder order.
- AC1.1 Given `UserController.cs` uses `User` declared in `Models/User.cs` and `Models/Product.cs` exists alphabetically first, Then the edge targets `Models/User.cs` and no edge targets `Models/Product.cs`. Fixture: `declared-target`.
- AC1.2 Given `partial class Order` in `Order.Part1.cs` and `Order.Part2.cs`, a file using `Order` has one edge to each part. Fixture: `partial`.
- AC1.3 A file using types declared in three folders and three namespaces has edges to all three files; folder layout (type in a folder not matching its namespace) changes nothing. Fixture: `folder-agnostic`.
- AC1.4 A file declaring and using only its own types has no self edge. Fixture: `declared-target`.
- AC1.5 Each of `class`, `interface`, `struct`, `enum`, `record`, `record struct`, `delegate` declared in its own file and used from another gives an edge (7 edges, one per file). A nested type is reachable as `Outer.Inner` (edge to `Outer`'s file, or the part declaring `Inner`). Fixture: `decl-kinds`.
- AC1.6 A `file class Helper` in `F1.cs` and a `Helper` used in `F2.cs`: no edge F2 -> F1; inside `F1.cs` the use resolves to its own file (no self edge). Fixture: `decl-kinds`.
- AC1.7 A file with only top-level statements (no type declaration) and a file with no declaration at all: no crash, they can be edge sources, never targets. Fixture: `decl-kinds`.
Clarity 9.

### S2 Same and parent namespace need no `using`; usings inside namespaces
As a developer, I want types of my namespace or a parent namespace, and usings written inside namespaces, to give the edges the compiler would resolve.
- AC2.1 `namespace A.B` in `X.cs` uses `Y` declared in `namespace A.B` in `Y.cs`: edge X -> Y. Fixture: `same-namespace`.
- AC2.2 `namespace A.B.C` uses `Z` declared in `namespace A`, no `using A;`: edge to `Z`'s file. Fixture: `parent-namespace`.
- AC2.3 `namespace A.B` uses `W` declared only in sibling `namespace A.C`, no `using`: no edge, no unresolved entry (external). Fixture: `parent-namespace`.
- AC2.4 `namespace A.B { using X.Y; class C { Q q; } }` with `Q` in `X.Y`: edge to `Q`'s file; the using binds at level `A.B`. The same `Q` used from a sibling `namespace A.D` in the same file (no using there): no edge. Fixture: `using-in-namespace`.
- AC2.5 Block-nested `namespace A { namespace B { ... } }` and dotted `namespace A.B { ... }` give identical edges for the same body (parent types visible in both). Fixture: `using-in-namespace`.
- AC2.6 A directive in a `namespace A.B { }` body and the same name declared in parent `A`: level `A.B` (b) loses to nothing nearer; parent `A` types are looked up after level `A.B` entirely (so the using wins over the parent type). Fixture: `using-in-namespace`.
Clarity 8.

### S3 Block, file-scoped and global namespaces
- AC3.1 A type under `namespace A { ... }` and another under `namespace A;`, used from a file in `namespace A`: both give edges. Fixture: `namespace-forms`.
- AC3.2 Two block namespaces in one file: each declared type indexed under its own namespace. Fixture: `namespace-forms`.
- AC3.3 A type declared in the global namespace is visible from every file without `using`. Fixture: `global-namespace`.
- AC3.4 Exact fixture `global-namespace`: `Global.cs` declares `class Dup {}` (no namespace); `Lib/NsDup.cs` declares `namespace Lib { class Dup {} }`; `Consumer1.cs` is `using Lib; class C1 { Dup d; }`; `Consumer2.cs` is `namespace App { using Lib; class C2 { Dup d; } }`. Then `Consumer1 -> Global.cs` only (C# spec, as Roslyn: at each namespace level a type declared in that namespace is found before that level's usings, so the global-namespace `Dup` wins over the compilation-unit `using Lib`; no ambiguity). `Consumer2 -> Lib/NsDup.cs` only (the using inside the namespace body binds at the inner level and wins).
Clarity 8.

### S4 `using`, `global using`, `using static`, aliases
As a developer, I want imports followed as C# does, so that edges match what compiles.
- AC4.1 `using A.B;` brings types of `A.B` into scope: edge for a used `User`. Fixture: `using`.
- AC4.2 `global using` (namespace), `global using X = A.B.T;` (alias) and `global using static A.U;` declared in `Globals.cs` apply to every `.cs` file of the workspace for name lookup. The directive-line edge (AC4.5, AC4.3) belongs to `Globals.cs` only. Any other file gets an edge only when it writes the alias name or a type the directive brings into scope (a type of the namespace, a nested type of `U`). Fixture: `global-using`. Incremental cases: AC14.6.
- AC4.3 `using static A.U;`: edge to `U`'s file at the directive line (the file names the type); nested types of `U` are usable bare (`Nested` resolves to `A.U.Nested`, edge to the file declaring it). Per-site member calls are not tracked: `global using static A.U;` declared in another file gives no edge from a file that only calls `U` members bare (documented limit). Fixture: `using-static`.
- AC4.4 `using Alias = A.B;` (namespace alias): `Alias.User` gives an edge to `User`'s file. `using Alias = A.Missing;` (namespace no file declares): no edge, no report. Fixture: `alias-namespace`.
- AC4.5 `using U = A.B.User;` (type alias): edge to `User`'s file at the alias line, even with no later use of `U` (the file names the type). A later use of `U` does not add a second edge. Fixture: `alias-type`.
- AC4.6 `using A.Missing;` for a namespace no workspace file declares: no edge, no unresolved report. Fixture: `using`.
- AC4.7 `using A.B;` with no type of `A.B` used in the file: no edge. Fixture: `using`.
- AC4.8 `using L = List<User>;` (constructed generic) and `using T = (User a, int b);` (tuple alias): edge to `User`'s file at the alias line; `List` stays external. Fixture: `alias-generic`.
- AC4.9 Extension methods: `using A.Ext;` where `A.Ext` declares only `static class Ext` with extension methods, and the file only calls `x.Foo()`: no edge (documented limit). Fixture: `ext-methods`. If the file also writes `Ext.Foo(x)` or `using static A.Ext;`, the edge exists.
Clarity 8.

### S5 Nested types, generics, arity
- AC5.1 `Outer.Inner` used: edge to the file declaring `Outer`; if `Inner` sits in another part of partial `Outer`, also to that part. Fixture: `nested`.
- AC5.2 `List<User>`: edge to `User`'s file, none for `List` (external). Fixture: `generics`.
- AC5.3 `Repo<T>` declared in `Repo.cs`, used as `Repo<User>`: edges to `Repo.cs` (`module` `MyApp.Repo<T>`) and `User.cs`. Class type parameter `T`, method type parameters (`void M<T>(T x)`) never resolve, even when a workspace type is named `T`. In `where T : User` the constraint `User` gives an edge. Fixture: `generics`.
- AC5.4 `Repo<T>` and non-generic `Repo` in two files: `Repo<int>` targets the generic one only; bare `Repo` targets the non-generic one only. Fixture: `generics`.
- AC5.5 Only `Repo<T>` declared: a bare `Repo` use gives no edge. `typeof(Repo<>)` and `typeof(Pair<,>)` give an edge to the generic of matching arity. Fixture: `generics`.
Clarity 8.

### S6 Kinds of use
As a developer, I want every syntactic use counted, so that no edge is missing.
- AC6.1 Attributes: `[Foo]` where only `FooAttribute` is declared: edge to its file; `[FooAttribute]` same. If both `Foo` and `FooAttribute` are declared, the attribute class `FooAttribute` wins for `[Foo]` (C# rule, CS1614 otherwise); if neither step is decisive (two `FooAttribute` candidates) it is ambiguous. Fixture: `attribute`.
- AC6.2 One fixture file `expressions` covers each of these node forms, one edge per distinct declaring file, first use = lowest (line, column): `typeof(User)`, `nameof(User)`, `x is User`, `x is not User`, `x is User u`, `case User u:`, `x as User`, `(User)x`, `default(User)`, `catch (UserException e)`, `foreach (User u in xs)`, `out User u`, `var (a, b) = ...` typed tuple elements `(User, int)`, arrays `User[]`, `new User[3]`, nullable `User?`, lambda parameter `(User u) => ...`, record and primary-constructor parameters `record R(User U)` / `class C(User u)`, `this` receiver `static void F(this User u)`, `[assembly: Foo]` and `[return: Foo]`, `event EventHandler<User> E`, delegate declaration `delegate User D(User u)`, operator `static User operator +(User a, User b)`. Fixture: `expressions`.
- AC6.3 `class A : Base, IFoo`: edges to `Base` and `IFoo` files. Fixture: `base-types`.
- AC6.4 `new User()`, target-typed `new()` with a declared type, parameter, return, field, property, local `var x = new User()`: edge to `User`. Fixture: `expressions`.
- AC6.5 Static member access `Helpers.Do()`: edge to `Helpers`. Fixture: `expressions`.
- AC6.6 Line of the edge = line of the lowest (line, column) use in the file, directives included; a `using U = A.User;` on line 3 beats a use on line 10. Fixture: `expressions`.
Clarity 8.

### S7 Comments, strings, inactive code, name collisions
- AC7.1 `User` written only in `// User`, `/* User */`, `/// <see cref="User"/>`, `"User"`, `@"User"`, `$"{x} User"` text parts, `$@"User"`, raw strings `"""User"""`, char `'U'`, inside `#if FALSE ... #endif` (inactive), `#pragma warning disable User`, `#region User`: no edge. Fixture: `comments-strings`.
- AC7.2 `$"{new User()}"`: the interpolated expression counts: edge. Same inside a verbatim-interpolated string. Fixture: `comments-strings`.
- AC7.3 Collisions, written exactly: field `User User;` with a `User` type declared elsewhere: edge by the type position; a local `var user = ...; user.Name` (lowercase local) gives no edge; "Color Color" (`Color Color; Color.Red`) gives one edge; a member named `User` used as `this.User` with no type use of the declared type: no edge; a bare identifier expression `User` with no type or static-member form (`x = User;` where `User` is a property): no edge. Fixture: `name-collision`.
- AC7.4 A type used in both active and inactive `#if` branches: only the active branch counts; a type declared twice in the same file (`#if A ... #else ... #endif`, same name) yields one edge, never an ambiguity, for users of it. Fixture: `if-else-duplicate`.
Clarity 8.

### S8 Namesakes resolved by lookup order
- AC8.1 `User` in `A.Models` and `A.Other`; file in `namespace A.Models` with a file-level `using A.Other;`: enclosing namespace wins, edge to `A.Models.User` only. Fixture: `namesake-order`.
- AC8.2 `User` in `A` (parent) and in `A.B.Models` imported by file-level `using`; file in `namespace A.B`: parent level wins before the file-level using (global level is later). Fixture: `namesake-order`.
- AC8.3 `User` in a `using`-imported namespace and as nested type in a `using static` target, both file-level: same step, ambiguous (no edge, reported). Fixture: `namesake-order`.
- AC8.4 Directive inside `namespace A.B { using Other; }` with `User` in `Other` and `User` in parent `A`: the using at level `A.B` wins over the parent type. Fixture: `namesake-order`.
- AC8.5 Qualified `A.Other.User` bypasses lookup; relative `Models.User` (inside `namespace A`, `Models` = `A.Models`) resolves its first segment by lookup order; `global::A.Other.User` resolves from the root. Each: edge to the right file. Fixture: `namesake-order`.
Clarity 8.

### S9 Ambiguous names: no edge, reported (additive bucket)
As an agent, I want ambiguity reported instead of guessed.
- AC9.1 `using A; using B;` both declare `User`; the file uses `User`: no edge to either. The unresolved-imports report gains an additive bucket: `ambiguousCount` (number of ambiguous uses, files with at least one) and `ambiguousExamples[]`, each `{ file, specifier, line, candidates[] }` (`specifier` = `A.User | B.User` (the recorded unresolved specifier, self-describing for warm restarts); `name` = `User` (written name); `candidates` = `["A.User", "B.User"]`; `line` = first use). Existing fields keep name, type and meaning (schema test pins them). Reported on the CLI unresolved report, MCP `get_index_status`, and every surface that shows the report. Fixture: `ambiguous`. `ambiguousCount` counts ambiguous uses: one per (file, specifier), so two files sharing one ambiguous name count 2.
- AC9.2 Same type name in the same namespace in two non-`partial` files: ambiguous, same treatment. Fixture: `ambiguous`.
- AC9.3 Two projects declaring the same type in the same namespace: ambiguous (documented limit until #887). Fixture: `ambiguous`.
- AC9.4 Adding a disambiguating `using User = A.User;` removes the entry and creates the edge. Fixture: `ambiguous`.
- AC9.5 `localTargetOf` stays null for C# (#774 local-target report unchanged). A C# file with an ambiguous name appears in `ambiguousExamples`; a file without one does not. The ambiguous use is recorded in `unresolvedImports` with specifier = candidates joined by ` | ` (`A.User | B.User`); no edge is emitted. Fixture: `ambiguous`.
- AC9.6 Identical type declared twice in one file under `#if`/`#else`: one edge, not ambiguous (see AC7.4).
Clarity 8.

### S10 External names silent
- AC10.1 `List`, `ILogger`, `Task`, any name no workspace file declares: no edge, no unresolved entry, on every surface. Fixture: `external`.
- AC10.2 A file with only external uses has zero deps and no unresolved entry. Fixture: `external`.
Clarity 9.

### S11 No framework list (Serilog)
- AC11.1 `isFrameworkNamespace` and its prefix list are absent from `src/`; a test asserts the symbol is not exported. Proof `unit` (`CSharpParser.test.ts`).
- AC11.2 A workspace whose own namespaces start with `Serilog`, `System`, `Microsoft`, `MediatR`, `AutoMapper`, `Newtonsoft`, `NUnit`, `Xunit`, `MSTest`, `FluentValidation`, with files that `using` them: edges to the declaring files. Fixture: `framework-prefix`.
- AC11.3 `using System.Linq;` with no `System.Linq` declared in the workspace: silent, no edge. Fixture: `framework-prefix`.
Clarity 9.

### S12 Edge label on every surface
- AC12.1 `module` = full type name, one edge per declaring file; two types of one file used in A give one edge with `module` and line of the first use. Fixture: `edge-label`.
- AC12.2 CLI `deps`/`reverse-deps` text and JSON, MCP `analyze_dependencies` and `find_referencing_files` show this `module` and line. Proof `cli`, `mcp`. (Amended 2026-12-07 by the human: the VS Code file graph has no edge label or tooltip for any language; that part moved to #892, milestone 1.28.0.)
- AC12.3 Docs `docs/CLI.md` and `docs/ai-integrations.md` describe the C# `module` format (full type name, generic with parameters) and the new ambiguous bucket. Proof: docs diff reviewed.
Clarity 8.

### S13 Windows paths and encodings
- AC13.1 Index keys and edge targets normalized (`normalizePath`): a unit test injects `C:\Repo\Models\User.cs`-style and mixed-case drive paths and gets the same edges as POSIX (runs on every OS). The suite also runs on the real `windows-latest` job of `.github/workflows/reusable-ci.yml` (unit matrix). Fixture: `declared-target`.
- AC13.2 A rename that changes only path case on a case-insensitive filesystem (macOS, Windows) leaves no stale index entry, whichever order the delete and create events arrive in (both orders tested). Fixture: `rename`.
- AC13.3 `.cs` files with CRLF line endings and a UTF-8 BOM give the same edges and the same first-use line numbers as LF without BOM. Fixture: `crlf-bom`.
Clarity 8.

### S14 Incremental: VS Code watcher
As a VS Code developer, I want edges to follow my edits without a rebuild.
- AC14.1 `A.cs` uses `User`; `User.cs` is edited to move `User` to another namespace imported by A: A's edge re-resolved (still to `User.cs`); if the namespace is no longer visible the edge disappears. Fixture: `incremental`.
- AC14.2 `User.cs` renamed (file only): A's edge follows to the new path. Type renamed: A's edge disappears and A has no unresolved entry (external). Events: change and delete tested explicitly. Fixture: `rename`.
- AC14.3 `User.cs` deleted: A's edge disappears; if a second declaration exists, the edge moves to it. Fixture: `incremental`.
- AC14.4 A new file declares `User` and A used `User` as external: A gains the edge. A second `User` visible at the same step: the edge is replaced by an ambiguous entry. Removing the namesake: the edge returns. Fixture: `incremental`.
- AC14.5 A type moves between files (delete in one, create in other), events in either order: settled edges equal the cold result. Fixture: `incremental`.
- AC14.6 A `global using` added or removed in another file changes the edges of files that depend on it. A partial part added or removed adds or removes the edge to that part. Fixture: `incremental`. A file reaching a type only through a `global using U = A.User;` alias declared in another file is re-resolved when `User` moves or is deleted (ADR round 3, N1).
- AC14.7 A folder move or a burst of events (many files at once) settles to the same edges as a cold index. Fixture: `incremental`.
- AC14.8 Invariant tested after every case above: settled warm result == cold `--reindex` result.
- AC14.9 Files that do not use the changed names are not re-resolved. Observable: a counter of re-resolved files exposed to the test (the test asserts the unrelated files' count is 0). Fixture: `incremental`. Asserted after the first change following the scan: that first change re-resolves every C# file once (untrusted baseline, ADR D7.7).
- AC14.10 E2E: edit, rename, delete, create in a real VS Code workspace updates the file graph. Proof `e2e`.
- AC14.11 E2E: the same sequence updates the Architecture view. Proof `e2e`.
Clarity 8.

### S15 Incremental: MCP watcher
- AC15.1 Same cases as AC14.1-14.8, observed through `analyze_dependencies` and `find_referencing_files` after the watcher event: create, change, delete and rename (name change and delete events explicit). Fixture: `incremental`, `rename`. Proof `mcp`.
- AC15.2 `get_index_status` unresolved entries (`ambiguousCount`, `ambiguousExamples`) update after the event: ambiguity appears and disappears. Fixture: `ambiguous`.
Clarity 8.

### S16 Incremental: CLI warm run and cache
- AC16.1 Given a warm cache, `User.cs` changed between two CLI runs (edit, rename, delete, create): the second run gives the same edges as a cold run (`--reindex`). Fixture: `incremental`. Proof `cli`.
- AC16.2 Real invariant: a file that used an external name is re-resolved on the next warm run once a declaration of that name appears (edge appears), equal to `--reindex`. Fixture: `incremental`.
- AC16.3 A cache written by 1.26.x (`INDEX_VERSION` 9) is discarded and rebuilt; `INDEX_VERSION` becomes 10. Proof `unit`.
- AC16.4 A corrupt or truncated cache file: the run rebuilds cold, exit 0, a warning names the cache; never a crash or empty success. Proof `cli`.
- AC16.5 No persisted type index file is written; each process builds it cold (two parses of a C# file cold, accepted, measured in S22). Proof `unit`.
Clarity 8.

### S17 Regression on `tests/fixtures/csharp-project`
Exact edge sets are asserted (equality, not "contains"), with `module` and first-use line. Files read on 2026-12-06. Lines are 1-based.

| Source | Edges (target `module` line) |
| --- | --- |
| `Program.cs` | `Services/UserService.cs` (`MyApp.Services.UserService` 12) |
| `Controllers/UserController.cs` | `Services/IUserService.cs` (`MyApp.Services.IUserService` 10), `Models/User.cs` (`MyApp.Models.User` 17) |
| `Services/IUserService.cs` | `Models/User.cs` (`MyApp.Models.User` 8) |
| `Services/UserService.cs` | `Services/IUserService.cs` (`MyApp.Services.IUserService` 8), `Infrastructure/Database.cs` (`MyApp.Infrastructure.Database` 10), `Models/User.cs` (`MyApp.Models.User` 17) |
| `Services/ProductService.cs` | `Infrastructure/Database.cs` (`MyApp.Infrastructure.Database` 9), `Models/Product.cs` (`MyApp.Models.Product` 16), `Models/User.cs` (`MyApp.Models.User` 26) |
| `Models/User.cs` | `Models/Product.cs` (`MyApp.Models.Order` 12) |
| `Models/Product.cs` | `Models/User.cs` (`MyApp.Models.User` 17) |
| `Infrastructure/Database.cs` | none (`T` is a method type parameter; `Console`, `DateTime`, `IList` external) |

- AC17.1 The table above holds on CLI, MCP and VS Code (parity).
- AC17.2 `Program.cs` has no edge to `Models/User.cs` or `Models/Product.cs` although it writes `using MyApp.Models;` (AC4.7).
- AC17.3 Reverse edges: `Models/User.cs` is used by `UserController`, `IUserService`, `UserService`, `ProductService`, `Models/Product.cs`; `Models/Product.cs` by `Models/User.cs` and `ProductService`.
- AC17.4 `Models/User.cs` <-> `Models/Product.cs` is a cycle (User uses Order, Order uses User) reported by cycle detection. Round 1 claimed no edge to `Models/Product.cs`: false, corrected.
- AC17.5 Files `Models/Product.cs` and `Services/ProductService.cs` are in scope of the exact-set test (round 1 omitted them).
Fixture: `tests/fixtures/csharp-project`. Clarity 10.

### S18 Failure cases, CLI (user-contract)
- AC18.1 Unknown file: `graph-it deps missing.cs` exits non-zero, the message names the path, no empty graph printed. Proof `cli`.
- AC18.2 File outside the workspace: exit non-zero, message says outside the workspace. Proof `cli`.
- AC18.3 Unknown option and invalid value: exit non-zero, message lists valid options (unchanged, one test on a `.cs` target). Proof `cli`.
- AC18.4 `.cs` file with a syntax error: tolerant parse, uses before and after the error still give edges. Fixture: `broken`. Proof `cli`, `unit`.
- AC18.5 Unreadable or binary `.cs` file: counted as skipped with a warning naming the file; other files still graphed; never a silent success with 0 edges. Fixture: `broken`. Proof `cli`.
- AC18.6 Workspace with `.cs` files none declaring a type: exit 0, empty edges, deliberate (nothing to resolve); the output states zero edges, not an error. Fixture: `no-declarations`. Proof `cli`.
Clarity 8.

### S19 Failure cases, MCP
- AC19.1 `analyze_dependencies` on an unknown file: `isError` with the existing "file not found" message of the tool; outside the workspace: `isError` with the existing message. Proof `mcp`.
- AC19.2 Unparsable file: tolerant parse as AC18.4; unreadable file: `isError` or a warning field naming it; never `success` with empty edges. Fixture: `broken`. Proof `mcp`.
Clarity 8.

### S20 Failure cases, VS Code
- AC20.1 Unparsable or unreadable `.cs` file: the file is skipped and the existing warning surface of the extension names it; other files still graphed. No new "once" semantics defined. Proof `e2e`.
- AC20.2 A file outside the workspace opened in the editor: the graph shows the existing "not in workspace" state, no stale C# edges. Proof `e2e`.
Clarity 7.

### S21 Same edges on every process
- AC21.1 Main thread (Spider), `IndexerWorker`, `treeAnalyzer` base and head trees (review-pr), CLI and MCP give identical edges for every `csharp-types/*` fixture. Proof `unit`, `cli`, `mcp`.
- AC21.2 review-pr: base tree resolved against base files, head tree against head files. A type moved between files, and a deleted file, show the edge change in the delta. Result is independent of the order in which base and head are processed (run both orders, equal). Fixture: `review-pr-move`.
- AC21.3 review-pr delta compares source + target pairs only (not `module`, not line): a changed first-use line or `module` alone is not a change. Fixture: `review-pr-move`.
- AC21.4 A cycle through two types in two files is detected. Fixture: `cycle`.
Clarity 8.

### S22 Performance
- AC22.1 `scripts/bench-e2e.mjs` A/B vs `main` on a Serilog clone: cold time and peak memory; numbers A and B pasted in the PR.
- AC22.2 A large synthetic C# corpus (>= 3000 files, generated by script, deterministic) measures cold index time, first-change latency (one `.cs` edit to updated edges) and peak memory, A/B.
- AC22.3 Threshold 10 % on cold time, first-change latency and peak memory. Runs interleaved (A, B, A, B); other languages within noise.
- AC22.4 If a metric exceeds 10 %, the decision (optimise, persist the index, or accept) is recorded in the PR with the numbers. Proof `bench`.
Clarity 8.

### S23 Black-box acceptance
- AC23.1 Fresh clones of Serilog and `jasontaylordev/CleanArchitecture` (global usings, multiple projects), cold then warm: `analyze_dependencies`, `find_referencing_files` (CLI and MCP), Architecture view and matrix; expected edges present (Serilog internal `using Serilog.*` edges; CleanArchitecture `global using` edges across projects). Outputs pasted in the PR "User-facing check". Proof `blackbox`.
- AC23.2 Failure cases of S18-S19 run by hand in the same session, outputs pasted.
Clarity 8.

## Mapping to issue #886 acceptance criteria

| # | Issue criterion | Stories | Pinned by fixture |
| --- | --- | --- | --- |
| 1 | Edge to the declaring file, all partial parts | S1 | `declared-target`, `partial`, `decl-kinds` |
| 2 | Same or parent namespace, no `using` | S2 | `same-namespace`, `parent-namespace`, `using-in-namespace` |
| 3 | `using`, `global using`, `using static`, aliases; both namespace forms | S3, S4 | `using`, `global-using`, `using-static`, `alias-namespace`, `alias-type`, `alias-generic`, `ext-methods`, `namespace-forms`, `global-namespace` |
| 4 | Nested, generics, attributes, typeof/nameof/is/as, bases, interfaces; comments and strings excluded | S5, S6, S7 | `nested`, `generics`, `attribute`, `expressions`, `base-types`, `comments-strings`, `name-collision`, `if-else-duplicate` |
| 5 | Namesakes by lookup order; ambiguous: no edge, reported | S8, S9 | `namesake-order`, `ambiguous` |
| 6 | `isFrameworkNamespace` removed; external by absence | S10, S11 | `external`, `framework-prefix` |
| 7 | Several folders and namespaces, folder layout irrelevant | S1 (AC1.3) | `folder-agnostic` |
| 8 | Incremental edit, rename, delete (watcher, CLI warm) | S14, S15, S16 | `incremental`, `rename` |
| 9 | Unit tests per case; regression on `csharp-project`; Windows paths | S17 (regression); S13 (paths) | fixtures above + `tests/fixtures/csharp-project`; Windows: injected-path unit test on every OS plus the `windows-latest` unit job of `reusable-ci.yml`, not all fixtures |
| 10 | Bench A/B | S22 | Serilog + synthetic corpus + `bench-e2e.mjs` |
| 11 | Black-box, failure cases | S18-S20, S23 | `broken`, `no-declarations` + public clones |

Brief-only additions: edge label (S12), unresolved ambiguous bucket (S9), cache version (S16), parity (S21), encodings (S13).

## Dependencies

- S1 is the base; S2-S8 extend lookup and need S1.
- S9 needs S8 (lookup order defines ambiguity). S10, S11 need S1.
- S12 needs S1 and S6; S12.3 needs S9 (docs for the bucket).
- S14-S16 need S1-S9 (re-resolution keyed by type name, not file name).
- S21 needs S1-S16. S22, S23 last (S22 before S23 so numbers are in the PR).
- Downstream: #887 narrows the index by project (AC4.2, AC9.3 revised there); #878 reuses the index.

## Round 2 changes (response to `.claude/aidd-state/886/romain-round1.md`)

Decisions applied: (1) per-site members dropped; (2) attribute-class wins rule; (3) additive `ambiguousCount`/`ambiguousExamples`, `localTargetOf` null; (4) directive scoping by namespace level; (5) generic label `MyApp.Repo<T>`, no base-class walking; (6) no persisted type index, `INDEX_VERSION` 9 to 10; (7) 10 % threshold + synthetic corpus >= 3k files; (8) CleanArchitecture as second public project; (9) unknown MCP file = `isError`; (10) review-pr delta on source+target pairs.

| Romain line | Resolved in |
| --- | --- |
| S1 decl kinds | AC1.5-AC1.7 |
| S2 using inside namespace, nested vs dotted | AC2.4-AC2.6, lookup order |
| S3.3 global vs using | AC3.4 (exact fixture) |
| S4.2 global alias/static, incremental link | AC4.2 + AC14.6 |
| S4.3 using static, ext methods, missing alias, generic alias, unused using | AC4.3, AC4.9, AC4.4, AC4.8, AC4.7 |
| S5 type params, arity, typeof(Repo<>) | AC5.3-AC5.5 |
| S6 node table, first use | AC6.2, AC6.6 |
| S7 string kinds, #if, collisions | AC7.1, AC7.3, AC7.4 |
| S8 usings inside namespace, using vs static, qualification | AC8.3-AC8.5 |
| S9 schema, #if duplicate | AC9.1, AC9.6 |
| S12 delta (VS Code label moved to #892) | AC12.2, AC21.3 |
| S13 windows job, CRLF/BOM, case rename order | AC13.1-AC13.3 |
| S14 all listed cases, invariant, counter, split | AC14.1-AC14.11 |
| S15 name change + delete events | AC15.1 |
| S16 corrupt cache, real invariant | AC16.2, AC16.4 |
| S17 exact sets | table in S17 (also corrects a false round 1 claim) |
| S18 split, 18.5 rewrite | AC18.4-AC18.6 |
| S19 isError, drop 19.3 | AC19.1; AC19.3 dropped |
| S20 "once" | dropped, AC20.1 |
| S21 base/head order, moved + deleted | AC21.2 |
| S22 10 %, interleaved, numbers in PR | AC22.1-AC22.4 |
| Cross: mapping row 9 | fixed; docs for module format | AC12.3 |

Out of scope (with reason):
- Per-site member tracking for `using static` (members called bare): needs semantic binding; edge goes to the directive line instead.
- Extension-method receivers: needs type inference of the receiver; documented limit, fixture `ext-methods`.
- Inherited members and nested types through base classes: needs a type hierarchy walk; documented limit.
- Bare member calls through a `global using static` in another file: same cause as the first item.
- Persisted type index: dropped by decision 6 (cold per process); revisited only by AC22.4.
- AC19.3 (index status before first C# resolution) and AC20 "once" warning: dropped, not defined exactly.
- Real `windows-latest` run of E2E: covered by existing `e2e-os.yml` manual dispatch, no new job; only the unit matrix is asserted.

## Open questions

1. AC9.5: resolved 2026-12-06 by the orchestrator: the recorded specifier is the ` | `-joined candidates (ADR D6/D8); the report example also carries the written name and `candidates[]`.
2. AC18.1/AC19.1: the "existing message" is pinned by a test copied from current behaviour; confirm no wording change is wanted for `.cs`.
3. AC3.4: resolved 2026-12-06 by the orchestrator: follow Roslyn (types declared in namespace N before N's usings, at every level).

