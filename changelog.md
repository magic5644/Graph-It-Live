# Changelog

## v1.27.2

Patch release: several cases where an export or a method that is used was reported with no user are now correct.

**Upgrading.** The first run rebuilds the call graph once (call-graph schema 26).

### Fixed

- `review-pr` and impact analysis: an export used only in the markup of a Svelte file (`{fmt(x)}`, `use:action`, `transition:fade`, `<Component />`) now counts as used (#1022). Before, `graph-it review-pr --base main` rated its removal low; it now rates it high and names the Svelte file. The call graph still has no link from Svelte markup.
- Call graph, impact analysis and callers (CLI, MCP, VS Code): a method called on a field of the object (`this.service.go()`, `self.service.go()`) is now linked to the class written as the type of the field, in TypeScript, Python, Rust and C# (#988). Several of these calls were missing, or linked by name to a method of another class. Only a plain type name is followed: not a type that is inferred (`this.service = new Service()`), nullable (`Service | null`, `Optional[Service]`), quoted, qualified (`ns.Service`) or wrapped (`Box<Service>`). When the type is not followed, or its class is not found, a method name declared only once in the file can still be linked by name. In C#, a nullable field (`Service? _service`) is followed.
- Call graph, impact analysis and callers (CLI, MCP, VS Code), in C#: calls written `service?.Go()`, `service!.Go()` or `service.Go<T>()`, and calls on a property, are now linked like `service.Go()` on a field (#1026). Before, impact analysis could answer "Changes should be safe" for a method called only this way.
- Call graph, impact analysis and callers (CLI, MCP, VS Code), in C# and Java: a field, property, parameter or local variable that is assigned later, such as `_service = service;` in a constructor, keeps its declared type (#1026). Before, the calls made on it were missing from the callers.
- MCP and VS Code: while a file that was just edited is read again, the files it imports keep it in their list of users. Before, a question asked at that moment could answer that no file uses them; the next answer was right again.

## v1.27.1

Patch release: several answers that wrongly said "no caller" or "safe to change" are now correct, or say what they could not check.

**Upgrading.** Dependents, trace and impact now fail on a symbol name the file does not write (#995): a script that read an empty answer must handle the error.

### Fixed

- Impact analysis (MCP, CLI, VS Code tool): a method called on an instance now lists its callers in TypeScript, JavaScript, Python, Go, Java and Rust; before, `get_impact_analysis` could answer "Changes should be safe" for a method that has callers. A name that several classes declare is now an ambiguity error (#975).
- `review-pr` and `analyze_breaking_changes` report a changed or removed method of a Python class, with the files that use it; before, they reported nothing. What cannot be compared is listed as "Not compared", and the review is then partial (#984).
- VS Code tool `get_symbol_callers`: a name that several types declare, an unknown name or a file that is not indexed is now an error that says what to do; before, the tool answered for the first match, or with an empty list. `Class.method` is accepted (#985).
- VS Code: the language model tools keep the calls between an edited file and the other files after a save; since 1.27.0 they could be lost until the index was rebuilt (#987).
- A damaged index file in `.graph-it` is now detected when it is loaded, and the index is rebuilt.
- Python: when `review-pr` finds no user of a removed or changed symbol, the answer now says that a use through a package `__init__.py` or a module attribute may be missed; an unused-export check that lists a Python symbol says the same of a module attribute (#1002).
- Large Python and Rust projects: indexing and `review-pr` use less memory and no longer skip readable files.
- MCP server: the callers and importers of a file stay complete after one of its callers was edited; before, `query_call_graph`, `find_referencing_files` and `get_impact_analysis` could answer 0 until `rebuild_index` (#986).
- `review-pr` in a workspace that is a subfolder of the Git repository now finds the consumers of a changed symbol, and leaves out changes outside that folder; before, a breaking removal was rated low (#1010).
- TypeScript and JavaScript: an import from `"."` or `".."` is now linked to the `index` file of the folder; before, dependencies, referencing files and callers missed it (#998).
- MCP server: `query_call_graph` no longer slows down sharply after many files behind one barrel changed (#997).
- Dependents, trace and impact (VS Code, MCP, CLI): a symbol the file does not write is now an error with the closest names, also for Go, Java, GraphQL and empty files; a name written there that cannot be checked is answered with a note that names `query_call_graph`, and each folder of a multi-folder workspace gets its own call graph links (#995).

### Changed

- Impact analysis is slower on large TypeScript projects: 1.26 s instead of 0.80 s for a CLI call with a warm index on 2,047 files. Other commands stay within about 15 % of 1.27.0 on that project, and within a few percent on the Rust and Python projects measured.
- Dependencies: minor and patch updates, among them `vis-network` 10.3.18 (exported HTML graph pages). `npm audit`: 0 vulnerabilities (PR #1020).

## v1.27.0

Minor release for .NET and for decorators. C# reaches every analysis (file edges by declared type, Symbol View, symbol tools, `review-pr` signatures, attributes, dead code); `.sln` and `.csproj` files become units, edges and views; `graph-it decorators` lists decorators and checks that one is present.

[![Architecture view of a demo .NET solution: six projects in layers, the legend grouped by solution folder; a thick yellow edge marked undeclared shows Shop.Worker using Shop.Infrastructure without a ProjectReference, a dotted edge marked ref shows a reference no code uses](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/dotnet-architecture-units.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/dotnet-architecture-units.png)

*Architecture view of a .NET solution (**Switch to Architecture View**): the yellow edge is a project used without a `ProjectReference`, the dotted one a reference no code uses.*

**Upgrading.** The first run rebuilds the `.graph-it` cache once (reverse index version 12, call-graph schema 25). `analyze_dependencies` now fails on a skipped file: see *Changed*.

### Changed

- **Breaking: `analyze_dependencies` fails on a skipped file** (#960). MCP, the VS Code tool, `graph-it check-dependencies <file>` and `graph-it tool analyze_dependencies` return an error (CLI exit 1) for a file over 5 MiB or whose read timed out, instead of an empty dependency list. Project files over 2 MiB stay a note. Scripts that read an empty list as "no imports" must handle the error.
- **Skip reason `timed out`** (#960), was `unreadable`, in index status and skipped-file notes. Crawls (`crawl_dependency_graph`, root graph) list skipped files in `notes` instead of dropping them.
- **.NET UX in VS Code** (#960). A `.csproj` with more than 30 compiled files is grouped by folder (toggle "Show all N files" / "Group by folder"); project-link problems raise one toast with "Show all problems"; a too-large or timed-out file shows a sticky "skipped" card; List and Symbol views refuse `.csproj`/`.sln` with a "Show File View" button.
- **Call-flow failure is an error for every language** (#913). `generate_codemap` no longer returns an empty `callFlow` when the file's call flow cannot be read; it names the file and the reason. A source file over 5 MiB is refused with its size, and a deep call chain no longer exhausts the stack.
- **`get_symbol_dependents` takes `symbolId` and `startLine`** (#913), like the other symbol tools, to choose one of several same-name symbols.
- **`get_index_status` lists call-graph files not indexed** (#913) under `callGraph.notIndexed` (`count`, up to 50 `files` with `file` and `reason`).
- **C# file edges come from the types a file uses** (#886). A workspace declaration index resolves each type name in Roslyn order; the edge `module` is the full type name and there is one edge per declaring file (all `partial` parts). A `using` with no used type gives no edge. The `isFrameworkNamespace` prefix list is gone: your own `Serilog.*` namespaces now link. Editing, renaming or deleting a declaring file re-resolves its users in VS Code, the MCP watcher and the warm CLI.
- **C# declarations are cached** (#886). `.graph-it/cache/declarations.json` keeps what each `.cs` file declares and writes: a warm run (CLI, MCP, VS Code) parses no unchanged file for the type index, re-extracts only changed files, and the first change after a warm start re-resolves only the files that use the names it touched. A truncated file is rebuilt with the usual cache warning.
- **`review-pr` tells compatible widenings from breaking changes** (#894, #958). A member that gains values, or a member or `Readonly` parameter type that only gains optional properties, is a compatible change; consumers that must handle every value are still flagged.
- **`graph-it query` extracts keywords with Claude Haiku 5.5** (PR #908, #871) when `ANTHROPIC_API_KEY` is set, with a guaranteed reply shape.
- **Dependencies** (PR #966): minor and patch updates, among them `@modelcontextprotocol/server` 2.6.0, `cytoscape` 3.35.1, `vis-network` 10.3.1 and `@vue/compiler-dom` 3.5.48. `npm audit`: 0 vulnerabilities.
- Markdown tables escape `<` and `>` (C# generics).
- **Cache files are read through link-safe, bounded reads.** A file that is not a regular file (a link, a pipe, a directory) or is above its cap is not read; the index is rebuilt and the file is named with the reason (CLI, MCP `get_index_status`, VS Code log).
- **C# 12 syntax parses** (#886). The C# grammar is `tree-sitter-c-sharp` 0.24 (was 0.20): class primary constructors (`class R(Db db, IOptions<Opts> o)`) and tuple aliases give edges, and a type is never declared from the recovery of a syntax error. Other languages keep `tree-sitter-wasms`. A declaration or use inside a syntax error gives no edge.

### Added

- **`.sln` and `.csproj` in the file views** (#958). Open a `.sln`, `.slnx` or `.csproj` and run *Show Dependency Graph*: a solution shows its projects; a project shows its references, its imports (`.props`, `.targets`, `.projitems`, implicit `Directory.*` files included) and the `.cs` files it compiles, each expandable. Find References on a `.cs` lists its owning project. A missing target is reported, never dropped. MCP `analyze_dependencies` and `find_referencing_files` answer on these files too.

  ![File graph of Catalog.csproj: its 189 compiled files grouped into 10 folders, each a dashed box with its file count](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/dotnet-folder-groups.png)

- **Decorator inventory for TypeScript and JavaScript** (#867). `graph-it decorators`, MCP `find_decorators` and the VS Code tool list the decorators on classes and methods, each with the module that declares it (behind aliases, namespace imports and barrels) and its arguments as written.
- **Missing-decorator check** (#868). It exits 1 when an eligible class or method lacks the decorator, so it can gate CI:
  ```bash
  graph-it decorators --require UseGuards --scope "src/**/*.controller.ts" --target method --inClassDecorator Controller
  ```
- **Unused exports in Go, Java and C#** (#699). `graph-it check`, MCP `find_unused_symbols` and `scan_dead_code` and the VS Code tools read these languages by name, with the usual confidence and reasons. A name collision can only keep a dead export, never report a live one.
- **C# Symbol View and symbol graph** (#912). The Symbol View and `get_symbol_graph` list the types and members of a `.cs` file, nested types and `partial` parts included, with their dependencies on types of other files.
- **.NET test projects and shared projects are units** (#957). A test project listed in a solution, and a `.shproj` with its `.projitems`, are units of their own; importing a shared project is a declared edge.
- **`graph-it tool --args-file <path>`** reads the JSON arguments from a file inside the workspace. CLI output shows workspace-relative paths in every format (PR #950).
- **Task routing for MCP clients** (#845). The MCP server sends, in its `instructions` field, when to query the graph and when to read a file directly.
- **`graph-it decorators --require` checks C# classes and methods** (#925, also MCP `find_decorators` `require` and the VS Code tool). A scope holding `.cs` files is no longer refused. An attribute counts on the declaration or any part of a partial class. Through a base class in the workspace, only `ApiController`, `Authorize`, `AllowAnonymous`, `Route`, `Produces`, `ProducesResponseType` and `ProducesErrorResponseType` count; any other inherited attribute, or a guessed, ambiguous or unlisted external base, is `incomplete` (`base-class`, with `via`), as are `partial-part-unread` and `assembly-attribute`. `--require` takes a prefix wildcard with `*` as the last character (`Http*`, TS/JS too); `--inClassDecorator` takes one name; `--publicOnly` also leaves out non-public C# classes. Framework attributes are matched by name: add `--requireModule <path>` to gate on a workspace attribute. A result with only `incomplete` entries exits 0: a gate that must not be bypassed also fails on `counts.incomplete > 0`, `incompleteFiles.count > 0` or a `limitations` entry. New `limitations` field in the JSON result.
- **`find_decorators`, `graph-it decorators` and the VS Code tool list C# attributes** (#924). Every attribute of a `.cs` file is listed with its target (class, method, property, accessor, field, event, parameter, return, assembly, module, or `other` for type parameters and misplaced targets) with named arguments, `resolvedType` and an identity (`global`, `imported`, `local`, `unresolved` with a reason), `using static` included; `Authorize` and `AuthorizeAttribute` are one name. Limits: attributes in inactive `#if` branches are not listed (the file is flagged only when it has `#define`); a `#if` inside one attribute list is a syntax error (first attribute only, file in `incompleteFiles`); project scope is not checked; generic arity is ignored; `extern alias`, Razor and XAML are not read. Details: [docs/decorators.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/decorators.md).
- **`review-pr`, MCP `review_pr`, the VS Code review tool and Branch Watch compare C# signatures** (#920). `.cs` joins the reviewed languages. Member consumers are listed by type use, removed-type consumers come from a text search ("may reference"). Partial types, `#if` regions and syntax errors are reported per kind, a 30 s deadline applies, and a partial review can keep the risk low, so gates read `isPartial`. Limits: no C# move detection (a moved type reads as removal plus a limitation), the text search misses global using aliases, `\uXXXX`, UTF-16 and `.razor`/`.cshtml`/`.xaml`. Branch Watch no longer says "signature comparison unavailable" for `.cs`. See [docs/CLI.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/CLI.md#review-pr).
- **`analyze_breaking_changes` compares C# public APIs** (#919). MCP, `graph-it tool analyze_breaking_changes` and the VS Code tool report removed or renamed types and members, signature, modifier, accessibility, constraint, base list, enum and `const` changes, abstract members added to derivable classes, and nullable changes. Refusals (content above 1 MiB, undeclarable syntax, limits) are errors with exit code 1. For every language, an omitted `newContent` is read from disk with a bounded read (robustness). See [docs/CLI.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/CLI.md).
- **C# symbol tools** (#913). `trace_function_execution`, `get_impact_analysis`, `verify_dependency_usage` and `generate_codemap` (`callFlow`) accept `.cs` files in the CLI, MCP and VS Code, as do the VS Code tools `get_symbol_callers`, `get_symbol_dependents` and `analyze_file_logic`. Members answer from the call graph, types from the symbol graph (`dataSource`); `symbolId` or `startLine` choose one overload; a result past 1000 relations sets `truncated`, `nextOffset` and `nextPageCommand`; `verify_dependency_usage` lists `usedSymbols`. Limits: calls inside fluent chains are not resolved, calls between overloads of one file give no intra-file edge, overloads are one node in the Symbol View, and a constructor on the line of its class merges with it. See [docs/features.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/features.md).
- **.NET packages and project properties** (#896). `graph-it architecture --level units` adds the tables **.NET projects** (target frameworks, output type, root namespace, assembly name, packages, inherited-from file) and **NuGet packages** (version and source: `inline`, `central`, `override`, `global`), and groups the projects with possibly incomplete facts by reason; `json` lists every package, `toon` has a flat `dotnetPackages` section. MCP `explore_architecture` (level `units`) returns `dotnetProjects` with capped lists and a pointer to the full CLI output, and `generate_codemap` on a `.cs` file returns its owning `projects` and packages. Values come from the `.csproj` and the `Directory.Build.props` and `Directory.Packages.props` it inherits, with central package management, `VersionOverride` and `GlobalPackageReference`. The VS Code Architecture view refreshes when a props file changes. Limits: MSBuild conditions are never evaluated (conditional values are flagged), `Directory.Build.targets` and props above the workspace root are not read, computed imports are followed only for `$(MSBuildThisFileDirectory)`, `$(MSBuildProjectDirectory)`, `$(MSBuildProjectName)` and the `GetPathOfFileAbove` idiom, the evaluation is bounded for the run, and there is no namespace-to-package mapping (#903).
- **C# cycles inside one project told apart from cross-project cycles** (#899). `graph-it cycles` and MCP `crawl_dependency_graph` give each cycle a scope (`intra-project`, legal in C#; `cross-project`; `unowned`) and its projects; the file graph keeps cross-project cycles red and draws intra-project ones dotted grey with setting `graph-it-live.showIntraProjectCycles` (default off). Cycle listing is now bounded (`cyclesTruncated`, `cycleCount` stays exact, also for `graph-it cycles`; MCP adds `entryCycleCount`, the exact cycles through the entry file). An unowned file says why (`cycleUnownedReasons`: no `.csproj`, unreadable `.csproj`, more than 32 owners) and each unreadable `.csproj` is warned on stderr. Workspaces without a .NET project: output unchanged.
- **Empty or foreign `.csproj` skipped with a warning** (#899). A `.csproj` that is empty, plain text or whose root element is not `<Project>` is no longer read as a project without references: it is skipped and named in the warnings, like a malformed one.
- **C# files belong to projects; undeclared and unused project references are reported** (#898). Type names resolve per project, so namesakes in separate projects stop being ambiguous. `check-architecture` and `architecture --level units` list the projects that use another project without a `ProjectReference` and the references nothing uses (low confidence), in text, markdown, JSON, toon (`dotnetReferences`) and SARIF (`graph-it/csharp-undeclared-dependency`); an `Undeclared` column marks the unit edges. C# files owned by no project are a warning, never `high` in dead code (`outside-any-project`). Findings never change the exit code.
- **.NET projects are units** (#894). `.sln`, `.slnx` and `.csproj` files are read as text (nothing runs): one unit per project, solution folders as groups, `ProjectReference` as declared edges apart from observed ones (`origin`, dotted `ref` edge, matrix `ref` cell), and project file warnings in the view, `architecture`, `check-architecture` (JSON, toon, SARIF) and `explore_architecture`. See [docs/architecture-view.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/architecture-view.md#net-solutions-and-projects).
- **Ambiguous C# type names are reported**: no edge, and `get_index_status` returns `ambiguousCount` and `ambiguousExamples` (`file`, `specifier`, `name`, `line`, `candidates`, `candidateFiles`) in `unresolvedImports`.
- The CLI warns when a cache file is unreadable: `Warning: .graph-it/cache/<file> unreadable (truncated?); the index was rebuilt`.
- **Skipped files are named.** `skippedFiles` (CLI `scan`, MCP `get_index_status`) lists each file with its reason, capped at 50 entries (`count` keeps the total). A C# file nested past 128 levels of types, namespaces and local functions is skipped and named (nested too deep).

### Fixed

- **Background indexing no longer hangs under a VS Code debug session** (PR #962). The indexing worker inherited the debugger flags and waited forever; other windows on the same workspace waited with it.
- **A workspace under a folder named like an ignored one** (`build`, `out`…) is analysed (PR #963); crawls stopped after the first level.
- **`review-pr` lists the right consumers of a removed C# type** (PR #952): only files that can see its namespace, not every file with a type of the same name.
- **`graph-it query` says why it fell back to keywords** (#906): the provider's own message on stderr, and `meta.llmError`.
- **`this` inside a class expression** no longer resolves to the enclosing class (#945).
- **Files the graph drew without analysing them have an expand button** (#958), and an empty or failed expansion says why.
- **Long names stay inside their box in the file graph**, cut by an ellipsis; the tooltip has the full path.
- **File graph refresh in VS Code** (#960). A change to an unrelated file no longer rebuilds the graph and drops the expanded nodes, and the files of a folder created or moved in at once are indexed.
- **Call graph extraction does bounded work per file** (#913), for every language.

### Performance

- **`review-pr` answers at once when nothing changed** (#840). The review is kept in `.graph-it/cache/review/` and its output is byte-identical; `--no-cache` skips it.
- **TypeScript symbol analysis is linear on deep or repetitive code** (#945): `explain` on an expression 8,000 levels deep went from 8.4 s to 0.6 s.
- **Known cost of C# attributes** (#924). A synthetic stress corpus with 10 attributes per class indexes up to about 35 % slower cold; on serilog, the cold call graph takes about 4 % longer.

### Security

- **Bounded analysis of oversized or hostile inputs** (PRs #950, #963). Work and memory are capped per file, a file past a cap is refused and named on every surface, names coming from the workspace are escaped in every output, and the graph view checks the node ids it receives.

### Known limits

C# attribute check (#925): a `using` inside a namespace body makes bases of the outer namespace `incomplete` (over-caution, 0 of 1,404 files in 7 open-source repositories); a file with more than 256 `using` directives fails closed; a partial class split across projects is merged.

C# file edges do not follow extension methods, inherited members, nested types, or bare member calls through a `global using static` in another file. The global usings generated under `obj/` are not read yet.

## v1.26.3

Patch release that fixes the edge numbers of the architecture delta diagram (`graph-it diagram --delta`, `graph-it review-pr --deltaSvg`).

[![graph-it diagram --delta on the legacy-shop demo after a refactor commit: Before and After on the same grid; every file-pair count sits beside its own edge, clear of the other counts, units and edges](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-delta.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-delta.png)

*`graph-it diagram --delta --base HEAD~1` on the legacy-shop demo after one refactor commit: each count has its own space next to its edge.*

### Fixed

- **Edge counts no longer overlap in the architecture delta** (#848, PR #855). The number of file pairs on a unit edge was drawn at the middle of the edge's route, with no space kept for it. On a dense delta, two numbers touched (on cal.com, `285` and `9` read `2859`), or a number sat on a unit or on another edge. The layout now keeps a space for each number beside its own edge. Before and After draw it at the same place, sized for the wider of the two counts. `review-pr --deltaSvg` and `diagram --delta` still write the same bytes for the same input, and run as fast as before. On a dense delta, the panels are larger: on cal.com, 2740×3116 px became 3472×3676 px.

### Changed

- **Dependencies** (PR #856): `@types/node` 25.9.12. `npm audit` reports 0 vulnerabilities.

## v1.26.2

Patch release on architecture reviews: `graph-it review-pr` now compares the structure of the head with the base, and `graph-it diagram --delta` draws that comparison as a Before/After SVG. The MCP server also serves the five agent skills.

[![graph-it diagram --delta on the legacy-shop demo after a refactor commit: Before and After on the same grid; the units store and money are added, legacy is removed, ui shrinks from 2 files to 1, and the cycles billing-orders and domain-ui are resolved; the list of 16 changes follows](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-delta.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-delta.png)

*`graph-it diagram --delta --base HEAD~1` after one refactor commit: two new units, one removed, both cycles resolved.*

### Added

- **Before/after structure comparison in `review-pr`** (#345). Every review in CLI text, JSON and TOON, and the MCP `graphitlive_review_pr` result, has a `structure` section that compares the head with the base at two levels: units, then the folders of each unit. It lists added, removed, renamed and changed units and folders, files that moved between them, and unit edges and cycles that appeared or were resolved. Items are matched by file overlap after Git rename detection, so a renamed folder is one `RENAMED` item, not a removal plus an addition. The Markdown report adds an *Architecture structure* section when the structure changed or carries a warning; SARIF does not carry it. `structure` never changes the risk, the score or the gate.
  ```bash
  graph-it review-pr --base origin/main --format json   # .structure.verdict: changed | unchanged | empty
  ```
- **Architecture delta diagram** (#449). `graph-it diagram --delta --base <ref> [--head <ref>]` writes `architecture-delta.svg`: Before and After on the same grid, then the list of every change (units, unit edges, cycles, rule violations), each status told by word and border. `graph-it review-pr --deltaSvg <file.svg>` writes the same diagram from the review's own comparison. Nothing is drawn when only file or file-pair counts changed. The Review Gate action has a new input `delta-diagram` (default `true`, CLI 1.26.2 or newer): it uploads the SVG as the artifact `graph-it-architecture-delta` and links it in the PR comment.
- **Agent skills over MCP** (#837). `graph-it serve` and the server the extension starts serve the five agent skills through the MCP Skills extension (`io.modelcontextprotocol/skills`), so a client that supports it (Claude Code, as `/graph-it-live:pr-review`) loads a skill only when it needs it, at the server's version. `graph-it serve --no-skills` turns it off.

### Changed

- **Architecture delta readable at scale** (#843). The delta diagram folds four or more added (or removed) units of one folder into one box (cal.com: 40 removed `app-store` packages are one node; rewired, changed and renamed units are never folded), draws the unchanged unit edges between drawn units as thin arrows, and fills free unit slots with the unchanged units most linked to the changes. The cut lines say what stays out and the command that lists it.
- **`gone` on structure edges and cycles** (#449). A removed unit edge or cycle of `structure` gains an optional `gone` field naming its ends (or members) that are base keys with no head match: additive, absent otherwise.
- **Agent routing by task** (#401). The `graph-it-live` skill states two more routes: before editing an exported symbol, run one callers or impact query; when the graph fails or cannot answer, say so, then fall back to text search or direct reads. A known file or symbol still gets a bounded direct read, with no graph call.
- **Dependencies**: `elkjs` 0.12.2, `ignore` 7.0.17, `eslint` 10.16.0, `@types/react` 19.3.3, `@types/sql.js` 1.16.1. `npm audit`: 0 vulnerabilities.

### Fixed

- **Architecture delta names the working tree** (#849). Without `--head` (or with `--head HEAD`), `review-pr` and `diagram --delta` compare the working tree: the delta SVG title, its After panel, the "No architecture change" line and the CLI messages for an empty or unreadable comparison now say `working tree` instead of `HEAD`, and the commands they suggest no longer add `--head HEAD`.

### Known limits

- On a dense delta (cal.com, 121 units), some edge-weight numbers touch or overlap (`285` and `9` read `2859`). Fix tracked in #848 (1.26.3).

## v1.26.1

Patch release on the *Flow* and *Seq* tabs of VS Code: they draw the symbol at the cursor on a click, zoom and pan, and no longer say *No calls found* for a symbol that makes calls.

[![The Seq tab with the sequence of handleGetUser: Fit, then + four times enlarges the diagram around its middle, 100% shows the drawn size, − zooms out and Fit shows the whole diagram again](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vscode-seq-zoom.gif)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vscode-seq-zoom.gif)

*Zoom on the* Seq *tab: Fit, + four times, 100%, − twice, Fit.*

### Breaking / Behavior changes

- **A flow whose calls all stay in the entry's file is refused** (#823). A Flow step is one file, so calls inside the entry's file join no two steps: `graph-it diagram --view flow` and the MCP tool `export_architecture_diagram` with `view: "flow"` used to return an empty flow with exit 0. They now exit 1 (a tool error over MCP) and say why, with the next step: `format makes 3 calls, all inside maths/index.ts: a Flow step is one file, so no call joins two steps. Use view sequence to see them.` The count is the one the sequence draws. An entry that calls nothing, or whose calls into other files are all past `--maxSteps`, still gives an empty flow.

### Changed

- **The Flow and Seq tabs draw the symbol at the cursor** (#825). Put the cursor in a function and click *Flow* or *Seq* in the *Dependency Graph* view's Architecture mode: no right-click needed. The tabs are never disabled. When the symbol cannot be drawn, the tab says why, never in a toast, with a **Draw symbol at cursor** button: no active editor, unsupported file, a file without symbols, call graph still re-indexing, or Escape in the symbol pick. With the cursor between symbols, the tab shows the same pick of the file's symbols as *Show Flow Diagram (Symbol at Cursor)*. A tab click redraws an entry already shown in the other view, and leaves *Follow cursor* as it was.
  [![VS Code with the cursor in handleGetUser and the Seq tab drawing its sequence below, with the Fit, 100%, + and − buttons](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vscode-seq-from-tab.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vscode-seq-from-tab.png)
- **Zoom and pan in the Flow and Seq tabs** (#826, #830). The wheel or a pinch zooms around the pointer and a drag pans; a press that does not move still opens the step or call. The buttons at the bottom right are *Fit*, *100%*, *+* and *−*; on a focused step, lifeline or call, *0* fits, *+* (or *=*) zooms in and *-* zooms out. Zoom runs from 10% to 400%, and the buttons zoom around the middle of the diagram's shown part. A new diagram, or another symbol, opens fitted (never above 100%); once you zoom or pan, a redraw of the same symbol on the same tab (theme, *Refresh*, a return to the tab) keeps the zoom and position; a diagram neither zoomed nor panned refits when the panel is resized. The drawing stays sharp and every step, lifeline and call stays clickable at every zoom. Export is unchanged: it writes the CLI's diagram at its drawn size.

- **Dependencies**: `typescript-eslint` 8.74.0. `npm audit`: 0 vulnerabilities.

### Fixed

- **Flow and Seq no longer say *No calls found* for a symbol that makes calls** (#823).
  - In a multi-root workspace, a file of another folder than the analyzed one was drawn against the analyzed folder, with `../other/…` paths and a breadcrumb naming the wrong folder. It is now drawn against its own folder; the call graph index and its `.graph-it/` cache stay in the analyzed folder. The call graph view gets the same fix, and the file's import targets are indexed in its own folder.
  - A Flow refusal after a drawn sequence (or the reverse) now shows on its own tab, not over the other diagram.
- **Calls on one line are drawn in the order they run** (#823), in Flow and Seq, for TypeScript, JavaScript and Python. `String(mathFix(toNumber(v)))` drew `mathFix` before `toNumber`. Now a call in another call's arguments or callee chain (`f(g())`, `g().f()`) comes first, a call in a callback passed to it (`each(xs, x => save(x))`) comes after, otherwise left to right. Other languages keep the index order.
- **The "Symbols of this file that make calls" buttons** of the Flow empty state did nothing: the message had no route (#825).

### Tests

- The separate-launch E2E suites (no folder, multi-root, unit cap) also run in VSIX mode, so CI runs them, with one xunit report per window, all uploaded (#823).
- The Spider performance fixture is built in the OS temp folder, no longer in the E2E workspace, where it added a unit to a concurrent E2E run (PR #828).

## v1.26.0

**Highlight — indexing no longer hangs on a large generated module** (#816). Since v1.21.2, a file embedding a long string or template, such as a ~790 KB base64 WebAssembly payload in `packages/excalidraw/subset/harfbuzz/harfbuzz-wasm.ts` of excalidraw, kept indexing at 100 % CPU for hours: every `graph-it tool`, `graph-it diagram` and the MCP server waited on it. The import/export reader backtracked quadratically over the blanked string; it now runs in linear time with the same matches. On excalidraw, a cold `graph-it tool get_index_status --no-cache` now answers in 1.3 seconds; v1.25.6 was still at 100 % CPU after 4 minutes.

### Added
- **Sequence diagram of one entry symbol** (#808, #809): `graph-it diagram --view sequence <file#symbol>` draws the calls of a function as a UML sequence: one lifeline per file (`--participants class`: one per class), one message per call in call order, activation bars, and the `alt`, `opt`, `loop` and `catch` fragments the calls sit in, with their guards (TypeScript, JavaScript, Python). `--depth` (default 3), `--maxMessages` (default 30, up to 60) and `--startLine` bound it, and a note counts what was left out. Formats: SVG, HTML, `diagram-spec` (`kind: "sequence"`) and `--format mermaid`, a `sequenceDiagram` that GitHub renders in a pull request or a README (Mermaid is refused for the other views, exit 4). The MCP tool `export_architecture_diagram` takes `view: "sequence"` with `depth`, `maxMessages`, `participants` and `diagramFormat: "mermaid"`, and `--spec` redraws a sequence spec whose lifeline titles, message labels and guards an agent rewrote.
  ```bash
  graph-it diagram --view sequence src/cli/commands/diagram.ts#run --depth 2 --format mermaid --output run.mmd
  ```
  ![Sequence diagram of the diagram command's run function](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/cli-diagram-sequence.png)
- **Show Diagram in VS Code** (#795, #810): right-click a function in the editor and run *Show Flow Diagram (Symbol at Cursor)*, or right-click a file in the Explorer and run *Show Diagram…* (*Show Folder Diagram* on a folder). The *Dependency Graph* view shows the tabs *Units | Folder | Matrix | Flow | Seq*, the views of `graph-it diagram --view`, drawn by the same renderer. Click a step to open its declaration, a lifeline its file (a class at its line), a call label its call site; *Follow cursor* redraws the diagram for the symbol or folder under the cursor. Refresh and theme work on every tab; Flow and Seq export SVG, HTML or the diagram spec (`.json`), and a sequence also Mermaid (`.mmd`). The symbol pick shows each symbol's call count; a symbol that calls nothing (a class, a constructor) shows *No calls found* with the file's symbols that do, one click away.
  ![Show Flow Diagram in the Dependency Graph view](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vscode-show-diagram-flow.png)
- **Auto-imported names in the call graph** (#793): Nuxt (`.nuxt/imports.d.ts`, `.nuxt/components.d.ts`), unplugin-auto-import (`auto-imports.d.ts`) and unplugin-vue-components (`components.d.ts`) declarations are read per project, so an auto-imported composable call or a `<Foo />` component in `<script setup>`, a module or a template links to its declaration, as an import does; a name they do not declare is never guessed. A changed declaration re-extracts its project, an unchanged one nothing. A Nuxt project without `.nuxt/imports.d.ts` prints one stderr warning (`run nuxi prepare`) and `get_index_status` lists it under `callGraph.autoImports.missing`.
- **Most coupled pairs and bridging files** (#342): `graph-it architecture --coupling` and `explore_architecture` with `view: "coupling"` list, for the groups, a folder level (`--folder`) or the units (`--level units`), the pairs of rows coupled by file pairs (`aToB`, `bToA`, `mutual`, heaviest first) and the files whose imports cross into 2 or more other rows, each with up to 3 evidence file pairs and the formulas. Counts are the matrix cells folded two by two; no extraction score. Group cycles and Ca/Ce/instability stay in `--matrix` / `view: "matrix"`.

- **Flow diagram of one entry symbol** (#793): `graph-it diagram --view flow <file#symbol>` draws the calls of a function from the call graph index, one column per step in call order and one row per lane (main, alternative, error) read from the call sites (TypeScript, JavaScript, Python), as SVG, HTML or a `kind: "flow"` diagram spec. `--maxSteps` (1 to 12, default 8) caps the steps and a note counts the callees left out; `--startLine` (1-based) picks one of several same-name symbols. The `export_architecture_diagram` MCP tool and its VS Code language model tool take `view: "flow"` with `filePath`, `symbolName`, `startLine` and `maxSteps`, and draw the same markup. A warm run restores the call graph from `.graph-it/cache` and re-extracts nothing. `graph-it tool export_architecture_diagram` now runs the tool from the CLI.
  ![Flow diagram of invokeTool](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/cli-diagram-flow.png)
- **Annotated diagram specs drawn again** (#794): `graph-it diagram --spec <file.json>` (MCP and VS Code language model `export_architecture_diagram` `spec`, REPL `/diagram --spec`) draws a flow or architecture spec written by `--format diagram-spec` after an agent rewrote its texts: node titles and subtitles, edge labels and caption lines of a flow, node labels and caption lines of a level. The spec is rebuilt from the current index and compared field by field: an unknown, added or removed node or edge, any other changed field, a stale spec, invalid JSON, an unknown version or kind fail with one line naming the JSON path; a spec outside the workspace exits 5. An untouched spec draws the same bytes as the direct command. Texts are sanitized and cut to their box, and the output names the cut ones. The flow spec gains `caption` and an edge `label`.

### Changed — breaking
- **Call graph lines are 1-based, the editor line, everywhere** (#793). They used to be 0-based (editor line 3 was 2). Changed fields and parameters:
  - MCP and VS Code language model `query_call_graph`: the `startLine` parameter (now at least 1), `symbol.startLine`/`endLine`, `candidates[].startLine`/`endLine`, and `callers[]`/`callees[]` `sourceLine`. `startLine: 0` fails with `"startLine" must be >= 1; got 0. startLine is 1-based (the editor line): the first line is 1.`
  - VS Code language model `get_symbol_callers`: `callers[].line` when it comes from the call graph.
  - `query_natural_language` and `graph-it query`: the node line (`l` in TOON, `startLine` in JSON, `file:line` in text).
  - `graph_context` and `graph-it context`: symbol and test `nodes[].startLine`/`endLine`, and `sourceLine`/`sourceEndLine` on `CONTAINS` and call graph edges. Before, a call on line 1 lost its line.
  - `generate_wiki` and `graph-it wiki`: the symbol `Line` column and the caller/callee call-site line.
  - Symbol ids that embed a line (`file:name:line` in `query_call_graph`, `symbol:file:name:line` in `graph_context`) show the same 1-based line: an id copied from a result still selects its symbol, an id from an older result is reported as `stale_selector`.

### Changed
- **CLI and MCP server on Node.js 24 use a fifth to two fifths of the memory when they parse with tree-sitter** (#800): tree-sitter's WebAssembly now stays on V8's baseline compiler (Liftoff), as with `node --liftoff-only`. A cold `graph-it tool query_call_graph` on this repository drops from 3.9 GB to 1.2 GB of resident memory, and an MCP server session from 4.1 GB to 1.4 GB; a run that builds the call graph from scratch takes 15 to 35 % longer. On Node.js 22 nothing changes (no memory gain there). `GRAPH_IT_WASM_TIERING=default` or `liftoff` forces either choice (see [docs/CLI.md](docs/CLI.md#webassembly-tiering)). The VS Code extension host is unchanged. `graph-it serve` leaves the choice, and the warning on an unknown `GRAPH_IT_WASM_TIERING` value, to the MCP server it starts, so the warning prints once.

### Fixed
- **`(root)` warning cleared once the moved units are named** (#790): since v1.25.5, a `graphit.architecture.json` naming `(root)` warns that the files outside every project moved to per-folder units. The warning stayed after those units were named in the same element `unit` selector (or matched by a wildcard or the element's `role`), or by other `roles` keys. It now lists only the moved units the selector does not cover, and disappears when it covers them all.
- REPL `/diagram` reads its positional wherever it sits among the options, as the command line does, so `/diagram --view flow <file#symbol>` works; unknown options are refused before drawing.
- **`Did you mean` suggests only close files** (#801, #803): a missing file in a mistyped folder suggests the file of that name elsewhere in the workspace (`File not found: src/cli/ink/ReplinkApp.ts. Did you mean: src/cli/repl/ink/ReplInkApp.ts?`), skipping node_modules and dot folders. A suggestion now keeps the same extension and a close base name: the distance is measured without the extension (it used to count `.json` as shared letters, so `flow.json` suggested `COM.json`), at most one edit per three characters, and swapping two adjacent letters counts as one edit (`flwo.ts` finds `flow.ts`). With no close file the error names none. `context` seeds and MCP `graph_context` `seeds` follow the same rule.
- **`review-pr` compares a type member by its literals** (#810): an interface member whose type resolves to string literals (`Exclude<Tab, "flow">`, a union alias) is compared by its sorted set of literals, not by its text. Two spellings of the same set no longer raise a breaking change, and an unchanged spelling whose set changed is now caught.
- REPL `/diagram` names `sequence` and `mermaid` in its errors and hints, and in a narrowed `/scope`, `/diagram --view sequence` no longer passes the scope folder as its symbol. `graph-it --help` lists the sequence view and Mermaid for `diagram`.
- **No guessed call graph edge for an unimported name** (#793): in a TypeScript or JavaScript ES module, `throw new Error()`, `new Map()`, `extends Error`, `: Promise<T>` or a call to a parameter no longer link to a same-named Vue component (`error.vue`, named after its file) or to a declaration of another file the module does not import; such a name reaches a declaration of its own file only. No bare name reaches a Vue SFC component node. The call graph cache is rebuilt once.

## v1.25.6

Patch release that brings the SonarCloud quality gate of `main` back to green.

### Security
- **Webviews ignore messages from other origins** (#783, PR #785): the file graph view and its graph component accepted any window `message` event. All four webview listeners (file graph, file graph component, call graph, architecture) now share one check that accepts only the extension's own origin. That is `vscode-webview://` on desktop, or the page's own origin when VS Code runs in a browser. Nothing changes for users.

### Changed
- **Release checklist checks the `main` gate** (#783): a release is tagged only after the SonarCloud quality gate of `main` itself passes, not only the pull request gates. New analyzer rules had raised security issues on older lines that fell in the new-code period, so pull request gates stayed green while `main` was red. The other 13 issues were reviewed and closed as false positives, with the reason written on each.

## v1.25.5

Patch release on the user contract of every surface: the CLI, the MCP server and VS Code refuse what they do not understand and say why they cannot run, instead of ignoring input or reporting an empty success. It also makes warm `graph-it init` runs reuse unchanged work on large monorepos, and draws architecture units from the elements you declare.

[![Architecture view of Graph-It-Live itself: its 8 declared elements as units in 5 layers, all 9 rules passing; the assets unit has a dashed border because its library role is inferred](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-declared-elements.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-declared-elements.png)

*Graph-It-Live's own `graphit.architecture.json` in the Architecture view: the units are its declared elements.*

Read *Breaking / Behavior changes* and *Changed — breaking* first if a script calls `graph-it` with options a command does not declare, an MCP client sends extra parameters, a script reads the units JSON, or your `graphit.architecture.json` names `(root)` or selects `role: "tooling"`.

### Breaking / Behavior changes

- **The CLI refuses what a command does not declare** (#767). An unknown option, a missing option value or an extra argument exits 1 on every command (`install`, `update` and `serve` included), with the closest option: `graph-it architecture --maxfiles 3` prints `Did you mean --maxFiles?`. An unknown command or a misspelt global option (`--worksapce`) also exits 1. `update --check` no longer runs an update. `--name=value` equals `--name value`, and positionals are read wherever they sit.
- **A format a command does not write exits 4** (#767) and names the formats it does, instead of printing another view: `-f mermaid` on `scan`, `summary`, `explain`, `cycles`, `check`, `init`, `check-architecture` and `review-pr`; `query`/`context -f markdown|mermaid`; `wiki -f text|mermaid`; `stats -f toon|mermaid`; `-f html` outside `export`/`diagram`; `-f text` on `diagram`, `export` and `wiki`.
- **Missing targets exit 1** (#767) with the closest names: a missing file, symbol (`trace`), scope (`export`) or unit.
- **`graph-it summary` without a file** prints a workspace overview (files, import edges, extensions, most imported files, largest folders); `scan` prints the index status.
- **`export --output`** is relative to the workspace root, like `diagram --output`; a path outside exits 5, `-` writes to stdout. `diagram --output` must end with the format's extension.
- `scan` output drops `cacheSize`; TOON writes the workspace root as `.`. `graph-it tool <name>` refuses unknown parameters. `install` without a terminal exits 1 instead of writing the link to its default target; `update` writes its progress to stderr.
- **MCP and language model tools refuse unknown parameters** (#769). Every tool schema is strict: a misspelt or extra key fails with `Unknown parameter "x". Did you mean "y"? Parameters: …` instead of being ignored. An invalid `response_format` on a VS Code language model tool is refused instead of falling back to TOON.
- **Missing targets are errors** (#769): a file, symbol, folder, `graph_context` seed or scope, `query_natural_language` `fileFilter`, or `invalidate_files` paths that match nothing fail with the closest candidates. `query_call_graph` no longer answers `reason: "not_found"` as a success; `ambiguous` and `stale_selector` are unchanged.
- **Offsets past the end are errors** (#769) on `crawl_dependency_graph`, `query_call_graph`, `explore_architecture` and `check_architecture`, naming the item count. `crawl_dependency_graph` sets `truncated: true` whenever `nextOffset` is set.
- **Renamed field**: `circularDependencyKinds` is `cycleKinds` in `crawl_dependency_graph` and `graph-it path --format json`, as in `graph-it cycles`.
- **Removed parameter**: `query_natural_language` `outputFormat`; `response_format` is the only format parameter (`toon` gives the compact subgraph, `json` and `markdown` the full one).
- **`response_format: "markdown"`** renders one report per tool (title, counts, tables) instead of a generic list of keys and tables.
- **CLI `--format json` paths are workspace-relative** (#769), like the MCP tools and `--format toon`.
- **`export_architecture_diagram`** refuses an `output` whose extension does not match `diagramFormat`.
- **VS Code language model tools take the MCP parameters of their MCP twin** (#769): `crawl_dependency_graph` gains `limit`, `offset`, `onlyUsed`, `communityMode` and `tokenBudget` and returns the MCP result; `query_call_graph` gains `includeTypeOnly`, `offset`, `tokenBudget`, and type-only `USES` edges come only on request, as on the MCP server and the CLI; `scan_dead_code` gains `verbose`. File paths may be workspace-relative.
- **VS Code: the `graph-it-live.symbolViewLayout` setting is removed** (#770). The extension never read it; the symbol view keeps its hierarchical layout.
- **VS Code: whole-number settings are typed `integer`** (#770): `maxDepth`, `indexingStartDelay`, `indexingConcurrency`, `unusedAnalysisConcurrency`, `unusedAnalysisMaxEdges` (now at most 100000), `maxUnusedAnalysisCacheSize`, `maxCacheSize` and `maxSymbolCacheSize` refuse `2.5` in the Settings editor.
- **VS Code: item commands leave the Command Palette** (#770): **Open File**, **Copy Message**, **Open Call Graph** and **Open Cycle in Graph** of the Branch status view, and the review-link command, need the item they are run on.

### Changed — breaking

- **Architecture units come from the declared elements** (#776). The units view (`graph-it architecture --level units`, `explore_architecture` `level: "units"`, `graph-it diagram`, `export_architecture_diagram`, the `init` report and the VS Code Architecture view) now draws the elements of graphit.architecture.json when it declares any. Without a config, files outside every project form one unit per top-level folder; `(root)` keeps only the root files. Fixture projects under a test folder fold into their parent. The `tooling` role splits into `test`, `fixture` and `tooling`, and the new `application` role is added. Configs that name `(root)` or select `role: "tooling"` get a config warning. JSON field names are unchanged; unit keys and `role` values change. New fields: `unitsFrom`, `configFile`, `baselineFile`, `configWarnings`, `rules` on the units, `folder` and `rules` on each unit, `rules` and `ruleVerdict` on each unit edge. Text and markdown tables gain an Evidence column and say whether the cycles are between declared elements or detected projects. Diagrams draw an inferred role with a dashed border and the evidence in the node tooltip, the role in words on each node; no `?` remains.

  ```json
  {
    "elements": {
      "apps": { "path": "apps/*", "each": true },
      "packages": { "path": "packages/*", "each": true },
      "tooling": { "path": ["scripts/", "tools/"] }
    },
    "roles": { "tooling": "tooling" }
  }
  ```

  With this file, `graph-it architecture --level units` lists `apps (apps/web)`, `packages (packages/core)`, `packages (packages/ui)` and `tooling` (role `declared`), each edge with the verdict of the rules that check it. Key `roles` by element name: a key naming only a detected project sets its role for `role` selectors, not the role drawn on an element.

  [![Exported diagram of the workspaces-project test fixture: 7 detected projects in 3 layers, each node naming its role in words, every role inferred so every border is dashed, and the runtime cycle between @ws/types and @ws/core outlined](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-diagram-roles.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-diagram-roles.png)

  *`graph-it diagram` on a fixture without a config: each node names its role; a dashed border marks an inferred one.*

### Changed

- **Readable parameter errors** (#769): one line naming the parameter, what it accepts and what was received, shared by the MCP server, its worker, `graph-it tool` and the language model tools. No raw Zod issue list, internal code (`FILE_NOT_FOUND:`, `INVALID_SCOPE_PATH:`) or CLI flag name in MCP messages; paths in messages are workspace-relative.
- **Descriptions name every parameter** (#769): MCP and language model tool descriptions end with the parameters the tool takes; `npm run sync:tool-descriptions` generates the language model input schemas from the MCP Zod schemas.
- **`crawl_dependency_graph` pages its cycles like its edges** (#769): each cycle comes with the page of its last listed file, and `cycleCount` gives the total. On a large repository the full cycle list no longer fills the default `tokenBudget`. Before, a default call could fail with `Token budget 4000 cannot contain a single item`. `omitted` gains `cycles`.
- `scan_dead_code` `scopePath` accepts a workspace-relative folder. `get_session_stats` takes `response_format`.
- **Warm runs reuse unchanged work** (#774). `init`, `check-architecture`, `summary`, `architecture`, `diagram`, the MCP architecture tools and the VS Code diagram tool read the imports of unchanged files from the index instead of parsing every file again, and symbol analyses persist in `.graph-it/cache/symbols.cache` by content hash. On nuxt.com (1 566 files), a warm `graph-it init --dry-run --format json` drops from 3.6 s to 0.76 s, `check-architecture` from 0.89 s to 0.42 s.
- **Imports that resolve no file are reported** (#774) in one `unresolvedImports` block, the same in `init`, `check --unreferencedFiles`, `summary`, `scan_dead_code`, `get_index_status`, the language model tools and the VS Code indexing status: `count`, `excludedCount`, `caseMismatchCount` (differs only in letter case: breaks on Linux) and `notAnalyzedCount`, with examples. A dead file such an import may reach gets the reason `unresolved-import-in-workspace` (or `excluded-importer-in-workspace`) and one confidence level less. Without the reverse index the block says `tracked: false` with a warning.
- **One name per unit** (#774) in every output (text, markdown, JSON, TOON, SVG, HTML, MCP, VS Code), taken from `package.json`, Maven `artifactId`, `Cargo.toml`, `pyproject.toml`, `go.mod` or a lone `.csproj`. The units table gains a **Name** column when the name differs from the folder; long names are cut in the middle so they stay distinct.
- **The `init` HTML report stays readable with many units** (#774): every group labelled, no group box over another or under the findings panel, a stable layout, and past its size it draws the largest groups and says `K of N groups drawn`.
- **Large cycles in `init` diagrams** (#767): past 12 cuts or a cycle of more than 20 units, the cut view lists the 10 heaviest cuts (`from → to`, file pairs, the `graph-it architecture --level units --from … --to …` command) and points to the matrix.
- `architecture --matrix`, `--level units`, `--folder` and `--from/--to` print tables in `text` and `markdown` (#767). Every command's `--help` lists exactly its options and formats. `graph-it … | head` no longer prints an EPIPE stack trace; `review-pr --base nope` says `Unknown Git ref "nope"`.

### Fixed

- **Java imports resolve across modules** (#774): a test finds its module's `src/main/java` classes, a module finds a sibling module's classes, and ignored and build folders are skipped. Before, a multi-module Java project could have no import edge at all.
- `graph-it init --dry-run --output <outside the workspace>` exits 5 before any work, and a dry run says `Report: not written (dry run): <dir>` (#774).
- **`review-pr`** (#776) no longer reports as breaking a return type annotation added to (or dropped from) a function whose return was inferred, and no longer counts a function that only receives a changed type as a declared parameter as building it.
- **VS Code without a folder** (#770): the Dependency Graph view says "Open a folder to see its dependency graph" instead of "Waiting for graph data...", and **Force re-index**, **Refresh**, the view-mode commands, **Expand All** and **Show/Hide Reverse Dependencies** say "Graph-It-Live: open a folder to …" instead of doing nothing or reporting success. "View not initialized" becomes a message naming the view to open.
- **Force re-index** shows a progress notification with a Cancel button instead of the false "Re-index triggered".
- **Show Call Graph** switches the toolbar to call-graph mode only for a file it can render; it says when the call graph is re-indexing, when the cursor is outside every symbol (and which symbol it shows), when a file has no symbol, and reports a build failure in one notification.
- **Show Reverse Dependencies** says how many files import the file, or that none does, and refuses a non-source file.
- **Error notifications keep their cause** (#770): "Refresh failed: <reason>" instead of a fixed "Refresh failed"; paths in messages are workspace-relative. A failed file analysis shows an error state in the view instead of the last graph. A review link that is valid but fails is no longer reported as "Invalid review link".
- **Branch Watch** (#770): **Select Base Branch** and **Select Head Branch** keep `branchWatch.maxFiles` instead of resetting it to 200; a failed item action (a deleted file) no longer marks the whole Branch status view unavailable; the commands say why when Branch Watch is unavailable.
- **Multi-root workspaces** (#770): the call graph, its pre-index and the language model tools analyze the folder the dependency graph and the MCP server use (`graph-it-live.workspaceFolder`, else the active editor's folder, else the first), instead of always the first folder.
- **`graph-it-live.workspaceFolder`** (#770) matches a folder regardless of a trailing slash or separators; a value matching no open folder shows a warning naming the open folders; changing it in Settings switches the MCP server at once and offers a window reload for the graph view.
- Settings applied only at startup say "Applies after a window reload" (cache sizes, unused-analysis tuning, `preIndexCallGraph`, `indexingStartDelay`). `unusedDependencyMode` falls back to its declared default `hide`.
- **Show Dependency Graph** appears in the editor title for every supported file type (`.mts`, `.cts`, Python, Rust, C#, Go, Java added), and the view's tip lists them, from the same list as the analyzer.

## v1.25.4

Patch release on the honesty of the `graph-it init` report and the precision of the dead-code scan: headings say what they count, reports list every item, a dead file is no longer reported twice, units come from every project manifest, and four false dead-code results are gone.

[![index.html written by graph-it init --output on the legacy-shop demo: the Findings panel headings give their counts, Dead files: 2 files in 2 units and Cycles to cut: 3, each unit and cycle with its next command](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-counted-findings.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-counted-findings.png)

*`graph-it init --output report` on `tests/demo/legacy-shop`, then open `report/index.html`.*

Read *Breaking / Behavior changes* first if a script reads the JSON of `graph-it init` or the data of `index.html`, or if your workspace holds non-`package.json` projects.

### Breaking / Behavior changes

- **Units come from every project manifest** (#758, PR #760). A folder holding any project marker is now a unit, not only a `package.json` folder. Markers include `pyproject.toml`, `requirements.txt`, `go.mod`, `Cargo.toml`, `*.csproj`, `pom.xml`, `build.gradle` and `tsconfig.json`. On a polyglot monorepo, Python, Go, Java, C# and Rust projects leave `(root)`. Files outside every project stay in `(root)`. A workspace with no `package.json` folder used its top-level folders as units; if it holds a `go.mod`, `pyproject.toml` or `tsconfig.json` folder, it now gets project units, so existing `graphit.architecture.json` elements may need updating. `graph-it init` lists the new units' elements under **Config changes**; confirm, or pass `--yes`, to add them.
- **`graph-it init` JSON**: a `dead-code` quick win now never names a file listed in `deadFiles`. Its `gain` is always the lines of the unused declarations, and `totals.deadCodeFiles` and `totals.unusedExports` leave out dead files.
- **`index.html` data**: `filesData` and `edgesData` are rebuilt in the page from `fileRows`, `fileStyles` and `edgeRows`. A file's page id is its label (a workspace-relative path). `overlay.edgeKinds` holds file row indexes.

### Changed

- **Report headings give their counts** (#758, PR #760). Each heading says what it counts and how many are shown: `Dead files: 235 files in 22 units`, `Cycles to cut: 50 (20 shown)`. The page uses the same words.
- **Full lists** (#758). `report.md`, `--format markdown` and `index.html` list every item; only the terminal keeps the first 20. Evidence sub-lines stay capped at 5; a capped one says where the rest is listed: the item's `next:` command, or `index.html` when `--output` writes it.
- **VS Code refreshes units on project markers** (#758). The file watcher and the Architecture view refresh when a project marker (`go.mod`, `pyproject.toml`, `tsconfig.json`...) is added or removed.
- **Lighter `index.html`** (#758). The page writes each path once, stores edges as file row indexes, and rebuilds colours and labels in the browser. On large monorepos the file is several times smaller, with the same rendering.

### Fixed

- **A dead file is no longer also a `dead-code` lead** (#758): its *Dead files* entry already deletes the whole file.
- **Dead-code scan precision** (#757, PR #759):
  - An HTML page names only its `src` / `href` attribute values. A `graph-it init` report embedding workspace paths in inline JSON no longer hides every dead file on the next run.
  - A module object that leaves `import()` (returned by a loader, passed on, stored, `.then(fn)`) uses every export, as `require()` does; `(await import()).x` reads `x`; a one-argument `lazy`, `defineAsyncComponent` or `loadable` loader keeps `default`.
  - Lint and format configs (ESLint, Prettier, Stylelint, Biome, markdownlint) no longer keep the files they list alive; bundler and test runner configs still do.
  - A Dockerfile, compose or Procfile handler is a declared entry point (`declared:<manifest>#CMD`) for the files of its folder and below, and excludes a whole file only when the file exports it. A same-name file elsewhere gets no reason; the workspace-wide `named-in-deploy-manifest` reason is removed.
- **Call graph: saved `<template src>`** (#600, PR #760). Saving an external Vue template refreshes its `.vue` in the call graph even when the index has not seen that `.vue` yet (its create event was lost or late): the view finds the `.vue` by its own `<template src>`.
- **Units are called projects** in `graph-it architecture --help`, the `explore_architecture` descriptions and the docs (PR #762).

### Security

- `picomatch` GHSA-fc5q-39xc-vjpf (ReDoS through single-branch repeated extglobs) still has no patched release; every version up to `4.0.7` is affected. The runtime path is `ts-morph` → `tinyglobby` → `picomatch`, with glob patterns read from the analyzed repository's own `tsconfig.json`. Dependencies are refreshed within their ranges (PR #761).

### Tests

- The E2E fixtures workspace has 13 units now that `go.mod` and `tsconfig.json` folders are units (#758).
- Unit tests for the template owner lookup (#600) and for each dead-code false result (#757).

## v1.25.3

Patch release on the relevance of the `graph-it init` report, after an audit of a real legacy codebase: cycles are told apart by how they run, quick wins get real gain and effort, deployment manifests and generated code stop showing as dead code, and the report, its diagrams and its page now agree.

- A cycle made only of type imports (`import type`, Python `if TYPE_CHECKING:`) is tagged **type-only**, and one that closes only through `import()` is **lazy**. Neither is ranked as a runtime cycle (#740, #741, #745).
- Each quick-win kind has its own gain and effort (#742).
- Serverless and SAM handlers are entry points, and graphql-codegen outputs are generated files (#743).
- The summary counts the medium unused exports by reason (#744).
- The report, the SVG diagrams and `index.html` share one legend; a matrix reading guide, a matrix panel on the page and a `next` command on each finding are new (#745).

Read *Breaking / Behavior changes* first if a script reads the JSON of `graph-it init`, or if you turned `graph-it-live.ignoreTypeImports` on.

[![index.html written by graph-it init --output: the Findings panel lists the dead file and the cycles to cut, each with its next command; the graph groups the files by unit, a runtime cycle as solid purple edges, a type-only cycle dotted, a lazy import() cycle dashed, and the shared legend under the groups](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-cycle-kinds.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-cycle-kinds.png)

*`graph-it init --output report`, then open `report/index.html`.*

### Breaking / Behavior changes

- **`graph-it-live.ignoreTypeImports` is now a view filter** (#745, PR #751). Before, it left type-only imports out of the index and needed a restart. Now:
  - the index always keeps them, flagged type-only;
  - the setting only hides, at once, the file graph edges whose every import is type-only;
  - impact analysis, dependents and `find_referencing_files` count type-only importers even with the setting on.
- **`graph-it init` JSON** (#740, #741, #742, #745):
  - `totals.unitCycles` counts runtime unit cycles only. The type-only and lazy ones are counted apart in `typeOnlyUnitCycles`, `typeOnlyMutualImports`, `lazyUnitCycles` and `lazyMutualImports`, and listed in the new `typeOnlyCycles` and `lazyCycles` sections. A type-only or lazy cycle is never the top action and never the hot spot.
  - The `gain` and `effort` values change:
    - `dead-code`: gain = lines removed (the whole file when nothing imports it), effort = files to edit (0 to delete an unreferenced file, else 1).
    - `mutual-import`: gain = runtime file cycles broken, effort = 1 (the hub file).

    So the order of *Cycles to cut* and *Other leads* can change.
- **The index is rebuilt once** (reverse index v6 to v9): the first command, MCP server or extension start after the update re-indexes the workspace. v7 records TypeScript type-only imports, v8 tells static imports from `import()`, v9 records Python `if TYPE_CHECKING:` imports.

### Changed

- **Cycles tagged runtime or type-only everywhere** (#740, #745, PRs #746 and #751). A cycle is type-only when every import in it is erased at runtime: `import type`, specifiers that are all `type`, `export type`, and Python imports under `if TYPE_CHECKING:`. `export *` counts as runtime.
  - `graph-it cycles` adds `cycleKinds` (one entry per cycle) and `typeOnlyCycleCount`.
  - MCP `crawl_dependency_graph` and `graph-it path` add `circularDependencyKinds`.
  - `analyze_dependencies`, `find_referencing_files`, `generate_codemap` and the Copilot tools mark type-only links with `typeOnly: true`.

  ```bash
  graph-it cycles src/index.ts --format json | jq '{cycleCount, typeOnlyCycleCount, cycleKinds}'
  ```

- **Lazy cycles** (#741, PR #747): a cycle that disappears without its dynamic `import()` calls (a router loading its pages on demand that import it back) is reported apart as lazy, with no init-order risk. A file imported both statically and through `import()` counts as static. `check-architecture` rules and impact analysis still see dynamic imports. Lazy cycles are told apart in `init`, `graph-it architecture`, the diagrams and the Architecture view; `graph-it cycles` and `crawl_dependency_graph` tag cycles `runtime` or `type-only` only.
- **Type-only cycles in the views** (#745, PR #751):
  - File graph: a type-only cycle edge is dotted, with a grey `type-only` label and without the cycle badge.
  - Architecture view: type-only unit cycles are dotted and lazy ones dashed; the edge tooltip names the kind. A dependency edge whose every file pair is type-only is dotted too.
  - `check-architecture` and `review-pr` reports mark a type-only unit cycle (`type-only cycle`).

  [![File graph from main.ts: cart.ts and pricing.ts import each other at runtime, a red dashed edge labelled cycle with red cycle badges; order.ts and customer.ts import only types from each other, a grey dotted edge labelled type-only without a badge](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/file-graph-type-only-cycle.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/file-graph-type-only-cycle.png)

- **`noCycles` can treat type-only cycles apart** (#745, PR #751). An object form reports them as warnings (`"typeOnly": "warning"`) or skips them (`"ignore"`). Each `noCycles` violation and each `review-pr` unit cycle carries `cycle: "runtime"` or `"type-only"`.

  ```json
  { "name": "no-unit-cycles", "noCycles": { "between": "units", "typeOnly": "warning" } }
  ```

- **Type-only pairs counted apart** (#745): `graph-it architecture` unit edges and matrix cells, and diagram-spec edges, add `typeOnlyEdgeCount`. Unit and diagram cycle edges add `cycleKind` (`runtime`, `type-only` or `lazy`).
- **One legend for the report, the diagrams and the page** (#745, PR #751). `units.svg`, the folder SVGs, `matrix.svg` and `index.html` share the same colours and dash patterns:
  - dependency and upward edges;
  - runtime, type-only and lazy cycles;
  - the cells to cut;
  - broken and accepted rules;
  - dead files.

  Each draws only the styles it uses, and `matrix.svg` marks the cells to cut.
- **Matrix reading guide, `next` commands and a matrix panel** (#745, PR #751). `report.md` gains *How to read the matrix*: reading lines and a table of patterns with their action. The JSON adds `matrixGuide`. Each matrix finding and quick win gives a `next` command to run. `index.html` adds a *Dependency matrix* panel under Findings, with the guide; clicking a cell lists its file pairs.

  [![The Dependency matrix panel of index.html: seven units in layer order, a runtime cycle outlined solid, a type-only cycle dotted and a lazy cycle dashed, the cell to cut in each framed, and under it How to read the matrix with one line per pattern](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-matrix-panel.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-matrix-panel.png)

### Fixed

- **Gain and effort were equal for the `mutual-import` and `dead-code` quick wins** (#742, PR #748). Each kind now has its own formula, stated in the report's glossary and in `docs/CLI.md`.
- **Serverless and SAM handlers were reported dead** (#743, PR #749):
  - `serverless.yml` `functions.<name>.handler` and SAM `template.yaml` `AWS::Serverless::Function` `Handler` (under `CodeUri`, with the `Globals.Function` fallback) are entry points, for Node and Python handlers (`declared:<manifest>#<field>`).
  - Files a graphql-codegen config (`codegen.yml`, `.yaml`, `.json`, `.ts`) generates are left out as generated (`generated:<config>#generates[...]`). `generatedFiles` counts them in `scan_dead_code` and the CLI summary.
  - A handler path outside the workspace is rejected, and a malformed manifest gives a warning.

  ```yaml
  # serverless.yml: src/orders.ts export `create` is an entry point, not dead code
  functions:
    createOrder:
      handler: src/orders.create
  ```

- **The summary gave one medium count without its reasons** (#744, PR #750): the *Unused exports* line counts the medium ones by reason code, with the command listing each level. `totals.unusedExportsMediumByReason` holds the counts.
- **A change event for a deleted file threw** (PR #750): a change or create event queued before the file was deleted raised `Dependency index could not analyze changed file`. It is now skipped, since the delete event updates the index.

### Security

- `picomatch` GHSA-fc5q-39xc-vjpf (ReDoS through repeated extglobs) has no patched release yet: every version up to the latest, 4.0.7, is affected. It reaches the runtime through `ts-morph` (`@ts-morph/common` → `tinyglobby`), with glob patterns from the analyzed repository's `tsconfig.json`. No fixed release exists yet; it will be updated as soon as one ships.

## v1.25.2

Patch release for the npm CLI.

### Fixed
- **`graph-it init --output` and `graph-it export --format html` work from the npm package** (#736, PR #737): both failed with `Cannot find module 'vis-network'` because the npm package did not install it. The build now ships `vis-network` next to the CLI bundle, and the npm smoke check runs `export --format html`. The VS Code extension is unchanged.
  ```bash
  npm install -g @magic5644/graph-it-live
  graph-it init --output report   # writes report/index.html
  ```

## v1.25.1

Patch release focused on dead code and the `graph-it init` report.
- `graph-it check --unreferencedFiles` lists whole files nothing imports, including the files dead by cascade and the tests to delete with them (#711, #726).
- Framework route files, migrations and files that CI or a bundler loads are no longer reported (#728).
- The `init` report now starts with a summary and ranks quick wins by gain / effort. It draws readable diagrams on large workspaces, writes an explorable `index.html` and takes `--focus` (#716, #718).
- Long CLI commands show one progress line per phase on a terminal (#717).

Read *Breaking / Behavior changes* first if a script reads the JSON of `graph-it init`.

[![index.html written by graph-it init --output on tests/demo/legacy-shop: the Findings panel lists the dead files and the cycles to cut, the graph groups the files by unit, two dead files with a dashed border and the cycle edges in orange](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-explorable-page.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-explorable-page.png)

*`graph-it init --output report` on `tests/demo/legacy-shop`, then open `report/index.html`.*

### Breaking / Behavior changes
- **`graph-it init` JSON** (#716, PRs #719, #720 and #722):
  - `written` now lists only the rules files (`graphit.architecture.json`, the baseline and their `*.bak` copies).
  - A new `reportFiles` lists what `--output` writes: diagrams, `report.md` and `index.html`; `page` names the page.
  - The matrix findings `upward-cell` and `cycle-block`, and the `formula` field of every matrix finding, are removed. A unit cycle now shows as a `cycle-break` quick win with its cut, and the formulas are written once in the report's glossary.
  - `InitResult.focus` holds the `--focus` key.
  ```bash
  graph-it init --dry-run --format json | jq '{written, reportFiles, page}'
  ```
- **Progress on stderr** (#717, PR #724): on a terminal, `init`, `check`, `check-architecture`, `architecture`, `export`, `review-pr`, `wiki` and `scan` print one line per phase on stderr after indexing. stdout is byte for byte the same. No phase line is printed when stderr is piped or redirected; the one-line indexing summary stays. `graph-it tool` now indexes silently too.
- **The `.graph-it` cache is rebuilt once**: the first command, MCP server or extension start after the update re-indexes the workspace, because the cache records the Graph-It-Live version. `.mts` and `.cts` files are indexed from then on.

### Changed
- **Whole files nothing imports** (#711, PR #715): `graph-it check --unreferencedFiles` lists the files no production file imports. These are the cheapest deletions on a legacy codebase. `medium` with `test-only-use` means only tests import the file; `testImporters` lists them. `low` with `no-importer` means nothing imports it. Test files, manifest entry points, files whose path another file writes (bundler entries, `package.json` scripts) and tool configs are left out; `--verbose` lists them as `excluded`. The MCP tool `scan_dead_code` and the Copilot tool take `unreferencedFiles: true`.
  ```bash
  graph-it check src --unreferencedFiles --verbose --format markdown
  ```
- **Dead code by cascade** (#726, PR #727): after the direct pass, a file whose production importers are all dead is listed after them with the new reason `cascade` and the new JSON field `via` (its dead importers). Every dead file also gets `tests`: the test files that import nothing but dead files, to delete with it. Chains and dead cycles are included. An entry point, an excluded file, a dead file something may still load (a computed import, a deployment manifest) or a dead file that runs as a program (no export, or a `__main__` / `require.main` / `import.meta.main` guard) keeps what it imports alive. The `init` report lists these files under their unit.
- **Scripts run by CI or a task runner are entry points** (#726, #728): a path written in `.github/workflows`, `.github/actions`, `.gitlab-ci.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.circleci`, a `Makefile`, `justfile`, `Taskfile.yml` or `*.sh` keeps the file out (`named-in:<file>`). `working-directory:` and `cd <dir>` are read.
- **Framework route files** (#728, PR #729): files a framework loads by file name are left out as `convention:framework-route`, and their exports are left out of the export scan. This applies when a `package.json` above the file depends on the framework: Next.js, SvelteKit, Remix / React Router, Nuxt (layers included), Astro, Expo Router, Gatsby and Storybook (`*.stories.*`). Files of a migrations folder (`migrations/`, `*_migrations/`, `alembic/versions/`...) are `convention:migration`.
- **Files loaded without an import** (#728, PR #729): these files are no longer reported:
  - files matched by `import.meta.glob(...)`;
  - workers named by `new URL('./x', import.meta.url)`;
  - the script entry of an HTML page (Vite's `<script type="module" src="/src/main.ts">`);
  - files whose name a source builds at run time (`` `config.${mode}.ts` ``);
  - `.<tool>rc.ts` configs and `vercel.ts`.
  `.e2e.*` and `.integration-test.*` (any `.<kind>-test.*`) files count as tests.
  Measured with `graph-it check --unreferencedFiles` (files listed, before → after): cal.com 962 → 331, svelte.dev 106 → 3, nuxt.com 172 → 0.
- **`init` report** (#716, PRs #719 and #720):
  - It starts with a five-line summary: size, cycles, dead files, unused exports and the top action. When a dead file has exports, the top action reads `check, then delete <file>` for a `low` one and `delete <file>` for a `medium` or `high` one (#728); otherwise it is the first item of the next sections.
  - Then come *Dead files* by unit, *Cycles to cut* and *Other leads*, ranked by gain / effort, then *Hubs* and a glossary. A cycle's cut is the cheapest of the matrix order, its reverse and a greedy (Eades–Lin–Smyth) order.
  - The SVG diagrams stay readable on large workspaces: at most the 20 most coupled units, and inside a cycle only the edges that cut it. A note counts what is left out.
- **Explorable `index.html`** (#718, PR #723): `graph-it init --output <dir>` also writes one offline page, grouped by architecture unit, with the report's findings beside the graph. Clicking a finding centres the graph on its files. Dead files have a dashed border, and cycle and upward edges are orange.
- **`--focus <unit|package|folder>`** (#716, PR #722): restricts the report, the diagrams and the page to one unit or folder and its direct neighbours. The page gets a panel with what the focus depends on and what uses it. The rules files still cover the whole workspace. An unknown name fails before anything is written, with `Did you mean: …` when a name is close.
  ```bash
  graph-it init --focus apps/api --output architecture-report
  ```
  ![index.html with --focus billing: billing and its neighbour orders, the findings of billing and the Focus panel](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/init-focus.png)
- **Repository and dependencies**: dead files and unused exports found by `graph-it` on this repository were removed (PR #725); `@vscode/vsce` 4.1.1 and `glob` 14.0.6 (PR #730), `npm audit` at 0.
- **Init video**: the 2-minute `graph-it init` demo on `tests/demo/legacy-shop` shows the 1.25.1 report (PR #732).

### Fixed
- **`.mts` and `.cts` files are indexed** (#726, PR #727): they were never collected, so their imports, call graph and dead code were missing.
- **Module resolution** (#728, PR #729): a bare specifier resolves from an explicit tsconfig `baseUrl`. Workspace packages under `apps/` and one folder deeper are found. A package subpath tries the package root before `src/`, as Node does. A subpath into a tsconfig output folder (`declarationDir`) lands on its source. These fixes apply to every graph, not only dead code.
- **Ctrl-C** (#717, PR #724): an interrupted command no longer prints an induced error such as `Worker not initialized`; on a terminal the running phase ends with `interrupted after Ns`. The exit code stays 130.
- **`review-pr`** (PR #720): a parameter change counts its direct callers only.
- **`index.html`**: clicking a unit finding after expanding the unit centres the graph on the unit's files (#718, PR #723).

## v1.25.0

Minor release. `graph-it init` guards a legacy codebase in one command and lists what to fix first (#664, PR #688). Every unused export now comes with a confidence and its reasons, and exports declared by `package.json`, `pyproject.toml`, `setup.cfg` / `setup.py` or `Cargo.toml` count as used (#690: #695, #696, #697, #698). Agent guidance no longer asks for `graph-it scan` before analysis (#689). Read *Breaking / Behavior changes* first: VS Code 1.101 is now the minimum, and `graph-it check` and `scan_dead_code` list fewer items by default.

[![graph-it init on a legacy shop: the generated rules, with callouts explaining each one](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/graph-it-live-init-poster.png)](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/graph-it-live-init.mp4)

*2-minute video: `graph-it init` on `tests/demo/legacy-shop`, then dead code, refactor, tighter rules and the pull request gate, with real outputs.*

### Breaking / Behavior changes

- **VS Code 1.101 or later** (PR #705): `engines.vscode` goes from `^1.96.0` to `^1.101.0`. The extension already registered its MCP server through `lm.registerMcpServerDefinitionProvider`, an API that first shipped in VS Code 1.101. It was compiled against newer type definitions than the declared minimum. `@types/vscode` is now pinned to exactly `1.101.0`, and the E2E suite passes on VS Code 1.101.0 on Linux, macOS and Windows. Editors that report an older VS Code version no longer install this release.
- **`graph-it check` and `scan_dead_code` list `high` items by default** (#695, PR #700): every unused export now has a `confidence` (`high`, `medium`, `low`), `reasons` and `evidence`. The default `minConfidence: high` lists only the exports of an imported file that no importer uses. `byConfidence` counts every item found, and `hint` says how to list the others:

  ```bash
  graph-it check --minConfidence low        # every item, for review
  graph-it tool scan_dead_code --minConfidence=medium
  ```

  Scripts that read `totalUnusedSymbols` or `entries` see fewer items. Exports used only by tests are now reported, at `medium` with `test-only-use` (before 1.25.0 they were not reported at all). Methods, nested functions and Rust `impl` members are no longer reported as exports.
- **Exports declared by a manifest count as used** (#696, PR #701): the dead-code scan reads `package.json` (`main`, `module`, `browser`, `types`, `exports`, `bin`; `index.js` for a publishable package without them), `pyproject.toml`, `setup.cfg` / `setup.py` entry points, `__main__.py` and `__all__`, and `Cargo.toml` lib and bin crates. `graph-it check --verbose` and `scan_dead_code` `verbose: true` list them as `excluded`, each with its `reason` (`declared:package.json#exports["./x"]`, `convention:framework-default-export`...).
- **The architecture graph leaves out installed packages and build outputs** (#664, PR #688): a dependency that resolves into `node_modules`, `dist`, `build` or another folder the indexer skips is no longer a node. `graph-it architecture`, `graph-it diagram`, the Architecture view and the MCP architecture tools no longer show such files.
- **The reverse index is rebuilt once** (PR #700): its format version goes from 5 to 6, because Python `from pkg import sub` and `import a.b as c` now depend on the submodule file. The first run after the update re-indexes the workspace.

### Changed

- **`graph-it init`** (#664, PR #688): on a repository with no rules, one command writes `graphit.architecture.json` from today's imports. It adds one `allowOnly` rule per unit with the units it imports now, and one `noCycles` rule over the units that are in no cycle. Existing violations go to the baseline, so `graph-it check-architecture` passes on day one and fails only on new drift.

  ```bash
  graph-it init                       # write the rules, print the report
  graph-it init --dry-run             # print the changes and the report, write nothing
  graph-it init --output architecture-report   # also report.md and SVG diagrams
  ```

  The report gives guard snippets (pre-commit, CI, SARIF), quick wins ranked by effort (cheap cycle breaks, mutual file imports, weak unit dependencies, dead code) and a reading of the dependency matrix (upward cells, cycle blocks with their cut, hubs at risk, wide rows, entry rows, cohesion). It never overwrites an existing config or baseline without confirmation. In a terminal it lists the changes and asks (default no), keeping `*.bak` copies. Outside a terminal it writes nothing to them unless `--yes`, and still prints the report. Generated elements and rules are only added to an existing config.
- **Dead-code `medium` reasons** (#695, #698, PRs #700 and #703): an item stays out of `high` when a computed `import()` or `require()` may reach its file (`dynamic-import-in-workspace`), a Python decorator may register it (`convention:decorated`), its own file writes the name again (`named-in-own-file`), or it sits in a test file (`convention:test-file`). It also stays out when a `Dockerfile`, compose, `serverless.yml`, SAM template or `Procfile` names it as a handler (`named-in-deploy-manifest`), when its file says it is generated (`convention:generated`), or when its package is published without `exports` and imported by deep path (`published-deep-import`). The table of reason codes is in [docs/CLI.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/CLI.md#check).
- **Container and deployment manifests are documented** (#697, PR #702): `Dockerfile`, compose, `serverless.yml`, SAM and `Procfile` declare nothing. The file they start is usually imported by nothing, so its exports are reported at `low` with `no-importer`, never at `high`.
- **Dead-code scan 1.3x to 2.4x faster** (PR #688): symbol analysis no longer loads the TypeScript standard library. Results are identical. A full scan goes from 24 s to 18 s on this repository and from 198 s to 82 s on nest.
- **No `graph-it scan` step for agents** (#689, PR #704): `AGENTS.md`, the Copilot instructions, the five skills and `docs/CLI.md` no longer ask for `graph-it scan` before analysis or after edits. Every CLI command indexes on demand and re-reads only changed files; the MCP server restores its index at startup and follows file changes. `graph-it --help` no longer states a wrong MCP tool count.
- **Review gate**: a member-level change of an interface now counts only the consumers that can break (PR #700). A retyped, removed or renamed member counts the files that name it; a new required member counts the files that may build the type. Kept call sites must reference the changed symbol directly.

### Fixed

- **Architecture view on VS Code 1.101** (PR #705): when the webview could not start the ELK layout worker, `new Worker` threw and the whole view went blank. Layouts now fail cleanly and the view stays up.
- **Dead-code false positives** (PRs #700 and #701): types used only in interfaces, type aliases or enums, namespace imports used as a whole, same-file calls, `require('./x')` and Rust qualified paths (`complete::bash::generate()`) now count as uses. Workspace package subpaths (`@scope/pkg/constants`) resolve from the package root, as Node does without `exports`.

### Security

- **`npm audit` at 0** (PR #705): the E2E runner's `mocha` pulled `glob` 10.5.0 (GHSA-3g3m-2fjr-6pw4); an `overrides` entry pins `glob ^14.0.5`. Development dependency only, not in the VSIX.
- **`graph-it init` writes only inside the workspace** (PR #688): it refuses paths outside the workspace, symbolic and hard links, and non-regular files. `check-architecture --update-baseline` uses the same checks.

### Tests

- **Agent benchmark** (#399: #675–#678, #685): `npm run bench:agent` runs the same tasks with and without Graph-It-Live on Claude Code and Codex, on pinned open-source corpora, with frozen hypotheses and answer keys. The results, which claim no token gain yet, are in [docs/benchmarks/agent-benchmark.md](https://github.com/magic5644/Graph-It-Live/blob/main/docs/benchmarks/agent-benchmark.md).
- **E2E on the minimum VS Code**: the release dependencies step dispatches `e2e-os.yml` on VS Code 1.101.0 on all three operating systems.

## v1.24.2

Patch release. The dead-code scan and the PR review no longer stop at a hidden file cap (#670, PR #671), and GitHub Copilot CLI gets its own plugin catalog, kept in sync on every publish (#669, PR #672). No command, setting, MCP tool or Copilot tool is added or removed. Read *Breaking / Behavior changes* if a script relies on the old `scan_dead_code` default of 500 files.

### Breaking / Behavior changes

- **`scan_dead_code` scans the whole scope by default** (#670, PR #671): without `maxFiles`, every analysable file in scope is now scanned, on MCP, `graph-it tool` and the Copilot tool alike. The analyzer used to stop at 500 files, even where the Copilot tool said "no limit". `maxFiles` still caps the scan and accepts any integer of at least `1` (the former maximum was `10000`). `truncated: true` with `filesBeyondLimit > 0` means a partial result. Memory stays flat; on a recent laptop 12,000 files take about 90 s. To keep the old bound, pass it explicitly: `graph-it tool scan_dead_code --maxFiles=500`.
- **`review_pr` and `graph-it review-pr` accept more than 1,000 changed files** (PR #671): `--max-files` / `maxFiles` still defaults to `200` but has no upper bound, and the changed-path list is read with a 64 MiB buffer instead of 1 MiB, which failed near 10,000 files with long paths. Time and memory grow with the limit: the base and head text of every analysed file stays in memory during the review. The `graph-it-review-gate` Action input `max-files` accepts the same values with CLI 1.24.2 or later.

### Changed

- **MCP: 10-minute timeout for `scan_dead_code` and `review_pr`** (PR #671): these two tools now stop after 10 minutes instead of 1, so a full-workspace scan or a large review finishes. Other tools keep 1 minute, and other tool calls wait while a long one runs: narrow `scopePath` or set `maxFiles` on very large repositories. `graph-it tool` and the Copilot tool have no time limit.
- **Copilot tool: `scan_dead_code` can be cancelled** (PR #671): stopping the chat request stops the scan between files. `maxFiles` is now checked with the same rule as MCP and the CLI.
- **Branch Watch honours its `graph-it-live.branchWatch.maxFiles` setting up to `2000`** (PR #671): it used to be cut to 1,000 files. The setting keeps its maximum because Branch Watch reruns by itself after edits.
- **GitHub Copilot CLI plugin catalog** (#669, PR #672): the repository now ships `.github/plugin/marketplace.json`, where Copilot CLI looks for a catalog:

  ```bash
  copilot plugin marketplace add magic5644/Graph-It-Live
  copilot plugin install graph-it-live@graph-it-live
  ```

  The catalog is derived from the Claude Code catalog `.claude-plugin/marketplace.json`, and the plugin version sync after each npm publish updates both in the same commit.

## v1.24.1

Patch release focused on token efficiency for AI agents (#396: issues #654, #655, #656, #657, #660). Compact TOON answers now reach the model in MCP clients such as Claude Code and GitHub Copilot CLI, the native Copilot tools answer in TOON too, `graph-it stats` counts every source (CLI, MCP and VS Code) with an all-sources row and cumulative totals, and the agent skills load about a third fewer tokens. No command, setting or MCP tool is added or removed. Read *Breaking / Behavior changes* if a script reads `structuredContent`, the Copilot tool JSON or the stats labels.

### Breaking / Behavior changes

- **MCP: `structuredContent` only for `json`** (#654, PR #658): with `response_format: "toon"` (the default) or `"markdown"`, a tool result now carries only the formatted text, so that text is what the model reads. Claude Code and Copilot CLI used to show the model the JSON of `structuredContent` instead. A client that reads `structuredContent` must now pass `response_format: "json"`. The text in `content` is unchanged for every format, and `isError: true` is still set on failures. No tool declares an `outputSchema` any more: the SDK rejects a result without `structuredContent` when one is declared, and the schema (`data: any`) gave clients no typed contract.
- **Native Copilot tools answer in TOON** (#655, PR #659): the `graph-it-live_*` language model tools (Copilot agent mode) used to send JSON. They now accept an optional `response_format` input: `toon` (default, the same content as MCP `toon`: workspace-relative paths, an `errors` block on failure, the `meta(indexedAt,stale)` freshness row and the tool's truncation fields), `markdown`, or `json` (the previous payload, byte for byte). The unused `format` property of the `graph_context` tool schema is removed.
- **Stats labelled `cl100k_base`, not `chars/4`** (#656, PR #661): in `graphitlive_get_session_stats` and `graph-it stats`, `estimationNote`, the CLI note line and `--format json` now say `estimated (cl100k_base tokenizer)` instead of `estimated (chars/4 heuristic)`, and `currentSession.estimationMethod` is `cl100k_base` instead of `chars/4 heuristic`. Counting itself has used `cl100k_base` since v1.14.1; only the labels were wrong. Sessions started before v1.14.1 (2026-08-28) were really counted as chars/4: they are left out of the history totals, so the totals never add up two units. Sessions written by v1.14.1 to v1.24.0 load as `cl100k_base`.
- **Stats output gains totals and a `vscode` source** (#660, PR #665), in `graph-it stats` and `graphitlive_get_session_stats`:
  - `history.total`: all sources added up (sessions, calls, JSON/TOON tokens, delta, truncations, LLM calls and tokens). Text and Markdown: an **all sources** row in *By source*.
  - `cumulative` (`since`, the ISO date of the first counted session, `bySource`, `total`): totals that rotation never reduces. It is absent until this release writes a session. Text and Markdown: a `## Cumulative (since …)` section.
  - The history heading now reads `## History (last 50 persisted sessions per source)`.
  - New `vscode` source for the native Copilot tool calls, written about 30 s after activity and when the extension deactivates. MCP sessions are now also written about 30 s after activity, not only on shutdown.

### Changed

- **See what TOON saves across every source** (#660, PR #665): run `graph-it stats` (or ask your assistant for `graphitlive_get_session_stats`). Each session is one `<source>-<sessionId>.json` file in `~/.graph-it/stats`, rotation keeps 50 files per source so one source never evicts another, and `cumulative.totals` in the same folder counts every session once, rewrites included. A killed process loses at most the last 30 s. `GRAPH_IT_NO_STATS=1` disables every write, cumulative file included. On this repository's own usage, 1,822 tool calls used 644,751 TOON tokens instead of 1,336,776 in JSON:

  ![graph-it stats on the Graph-It-Live repository: by-source history with an all sources row, and cumulative totals since the first counted session](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/stats-cumulative-totals.png)

- **TOON reaches the model** (#654, #655): measured on this repository, `cl100k_base` tokens of the text the model receives (these calls only, not a general promise):

  | Call | Before | After (TOON) |
  | --- | ---: | ---: |
  | MCP `find_referencing_files` `src/shared/path.ts` (Claude Code) | 5,915 | 4,341 |
  | MCP `graph_context` "How does the MCP server format tool responses?" | 4,043 | 2,806 |
  | Copilot tool `find_referencing_files` `src/shared/path.ts` (JSON before) | 8,517 | 4,341 |
  | Copilot tool `generate_codemap` `src/mcp/responseFormatter.ts` | 1,345 | 884 |

  Ask for JSON only when a script parses the result, for example `graphitlive_find_referencing_files` with `{"targetPath": "src/shared/path.ts", "response_format": "json"}`.
- **Smaller, task-routed agent skills** (#657, PRs #662, #663): the five plugin skills route each task (a known file or symbol is read directly; locating code, callers, impact and architecture go through the graph first), use `--format toon` consistently, and move detailed references to on-demand files (`graph-it-live/references/commands.md`, `references/setup.md`, `pr-review/references/github-actions-gate.md`, report templates). Always-loaded `SKILL.md` text drops from 14,724 to 9,235 tokens (−37 %). The skills also say how to get complete results in few calls: size `--token-budget` for one call (about 2,000 to locate, 4,000–8,000 for impact or refactor, 16,000 at most), narrow or page with `--cursor` on `truncated=true`, and use `query_call_graph --tokenBudget=0` to get every caller at once. Skill triggers are unchanged.

### Security

- **No absolute path in the natural-language TOON subgraph** (PR #659): in the TOON subgraph of `query_natural_language`, a path outside the workspace root now keeps only its file name (`[external:x.ts]`), on MCP and in the Copilot tool.

## v1.24.0

Minor release. Graph-It-Live now understands Vue 3 single-file components (#568: issues #644, #645, #646, PRs #647, #648, #649). A `.vue` file is parsed block by block, so its imports, symbols and calls point at the right line of the `.vue` file. The `<template>` links each component, handler and interpolation to the script binding it uses, so a component used only in its template is no longer reported unused. `.vue` files carry the Vue logo in every graph, and `review-pr` and Branch Watch report the props and events a change adds or removes. No command, setting, MCP tool or Copilot tool is added or removed.

### Breaking / Behavior changes

- **Call-graph cache rebuilt once on first launch**: the call-graph cache schema moves from version 17 to 20 (SFC positions, template edges, Vue identity), and the reverse index from version 4 to 5. A cache written by v1.23.x is discarded and rebuilt the first time the extension, CLI or MCP server opens the workspace. No action is needed.

### Changed

- **Vue 3 scripts at their real position** (#644, PR #647): `<script>` and `<script setup>` are parsed with one grammar per `.vue` file: TypeScript when a block is `lang="ts"` or `lang="tsx"`, JSX or TSX when a block allows JSX, JavaScript otherwise. Imports, symbols, call graph nodes and edges keep the line and column of the `.vue` file, so a click in any view opens the `.vue` file at the right place.
- **Vue templates in the call graph** (#645, PR #648): each SFC has a component node named after the file, at its `<template>`. From it, a template component (`<Child />`, `<child-row>`), a handler (`@save="save"`), a slot or a custom directive is a `REFERENCES` edge, and a call in an interpolation or handler (`{{ format(count) }}`, `@click="save()"`) is a `CALLS` edge. Put the cursor in the `<template>` and run **Graph-It-Live: Show Call Graph**:

```vue
<script setup lang="ts">
import { ref } from "vue";
import Child from "./Child.vue";
import { format } from "./utils/format";
const count = ref(0);
function save(): void { /* ... */ }
</script>

<template>
  <Child @save="save" />                          <!-- REFERENCES Child, REFERENCES save -->
  <button @click="save()">{{ format(count) }}</button>  <!-- CALLS save, CALLS format -->
</template>
```

![Call graph of the Parent Vue component on a test fixture: Parent references the Child and ChildRow components, the save handler and the LazyPanel async component, and calls format from format.ts](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vue-call-graph.png)

- **Template-only use is a use** (#645, PR #648): a component, function or variable used only in the `<template>` is no longer reported unused by dead-code scans, the unused-symbol results of the MCP tools, or `review-pr`.
- **External `<script src>` and `<template src>`** (#646, PR #649): an external script and an HTML template inside the workspace are dependencies of their `.vue` (import edges in the file graph). The template is read like an inline one, and editing either file refreshes the `.vue` that reads it in the extension and the MCP server. A `<template src>` outside the workspace, reached through a symbolic link, or larger than 2 MiB is not read.
- **Vue identity in every view** (#646, PR #649): `.vue` files and the SFC component node show the Vue logo and green in the file graph, Symbol View, call graph, legends and HTML exports (`graph-it export --format html` included), apart from React.

![File graph of Parent.vue on a test fixture: Parent.vue imports format.ts, ChildRow.vue and Child.vue, and the .vue files are green with the Vue logo](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vue-file-graph.png)

- **Props and events in reviews** (#646, PR #649): `graph-it review-pr`, `graphitlive_review_pr` and Branch Watch compare the props and events a changed `.vue` declares (`defineProps`, `defineEmits`, `props`, `emits`) by name, for example `prop 'label' removed` or `event 'close' added`, with the files that render the component. A contract typed by an imported type or built at runtime is reported as partial. Type compatibility is not checked; impact results on `.vue` references say so.
- **Not resolved, never guessed**: Vue 2, Nuxt and other auto-imports, globally or plugin-registered components, a dynamic `:is`, and `pug` templates. A template that cannot be read fully counts every script binding as used.
- **Known limit**: an external template edited while no Graph-It-Live process watches it (VS Code closed, no `graph-it serve` running) is read again only when its `.vue` changes or the index is rebuilt. A CLI command does not watch files: it reads the edited template again after `--reindex` or a change of its `.vue`.
- **Dependency**: `@vue/compiler-dom` parses SFC templates. It is bundled into the extension, the MCP server and the CLI, and loaded only when a `.vue` file is analyzed. The VSIX is 13 MB.

### Tests

- New VS Code E2E suite `vueCallGraph`: template edges in the real call graph view, a click on a template target opens its `.vue` file at `<template>`, and saving an inline or external template refreshes the edges.

## v1.23.1

Patch release. The CLI and the MCP server no longer index a folder that is not a project, such as a home directory, `/` or a downloads folder (#639, #640). Before, the CLI walked and indexed every file below it, and the MCP server indexed its working directory. The REPL now indexes on first use. Development and CI move to Node.js 24; the runtime still supports Node.js 22. No command, tool or setting is added or removed.

### Breaking / Behavior changes

- **The CLI only analyzes projects** (#639): without `--workspace`, `graph-it` uses the nearest directory, from the current one upward, that holds a project marker of a supported language: `package.json`, `tsconfig.json`, `jsconfig.json`, `deno.json`, `deno.jsonc`, `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements.txt`, `Pipfile`, `Cargo.toml`, `go.mod`, `go.work`, `pom.xml`, `build.gradle(.kts)`, `settings.gradle(.kts)`, `*.csproj`, `*.sln`, `*.slnx` or `Directory.Build.props`. Before, only `package.json` and `tsconfig.json` counted. When no directory up to the filesystem root holds one, every command that needs a workspace exits with code `3` before it reads a file or creates `.graph-it/`; `serve`, `stats`, `install` and `update` still run. The nearest marker wins: run from inside a sub-folder with its own `go.mod` or `requirements.txt`, that sub-folder is the root. Pass `--workspace` to force the root: it is used exactly as given (a relative path resolves against the current directory), marker or not, and must be an existing directory. A missing directory or an empty `--workspace=` exits with code `3`.

```bash
cd ~ && graph-it summary            # exit code 3: no project found
graph-it -w ~/code/my-app summary   # analyzes ~/code/my-app
```

- **The REPL indexes on first use** (#639): `graph-it` without a command lists the workspace files for completion, opens, and indexes on the first command that needs the index. `/help`, `/format`, `/scope`, `/path`, `/file` and `/quit` never index. Started outside a project without `--workspace`, the REPL exits with code `3` before it opens.
- **The MCP server starts outside a project without indexing it** (#640): `graph-it serve` and the Claude Code and Codex plugins always start. With `WORKSPACE_ROOT` unset, the server uses the nearest project root at or above its working directory. Outside any project it no longer indexes its working directory: it sets no workspace, and its tools answer with a hint to call `graphitlive_set_workspace` (or to set `WORKSPACE_ROOT`). A `WORKSPACE_ROOT` that does not exist is ignored the same way: the server uses the project root of its working directory, or no workspace. The plugins get this behavior when their pinned version moves to 1.23.1.
- **The MCP worker fails its init at once** (#640): an init failure inside the worker is reported through a new `init-error` worker message, and a worker that exits before it is ready, with code 0 included, fails the start. Before, tool calls hung until the 120 s warmup timeout. A missing workspace fails before the worker starts, with the `graphitlive_set_workspace` hint.

### Changed

- **Node.js 24 for development and CI** (#637): `.nvmrc` and every workflow that runs Node.js move to Node.js 24. `engines.node` stays `>=22`, and the npm package smoke test still runs on Node.js 22 on Linux, macOS and Windows.

## v1.23.0

Minor release. Graph-It-Live now draws static architecture diagrams that you can share (#451). One level of the Architecture view becomes a bare SVG, a self-contained HTML page or a PNG. It comes from the CLI (`graph-it diagram`, REPL `/diagram`), the MCP server (`graphitlive_export_architecture_diagram`) and Copilot (`#graphArchitectureDiagram`), or the VS Code title bar. A `diagram-spec` JSON hands the same data to diagram skills. In the call graph, method calls resolve from receiver types proven across files (#499), and through annotated returned values (#623). Added: one CLI command (`diagram`), one REPL command (`/diagram`), one MCP tool and one Copilot tool (25 each), and two VS Code commands. Nothing is removed, and no setting changes.

### Breaking / Behavior changes

- **Call-graph cache rebuilt once on first launch**: the call-graph cache schema moves from version 15 to 17 (cross-file receiver types and returned values). A call graph written by v1.22.0 is discarded and rebuilt the first time the extension, CLI or MCP server opens the workspace. No action is needed.
- **Fewer by-name method links in Java and Go** (#499): a receiver whose declared type is unknown now links nowhere, as in the other languages. Before, Java and Go linked it to any method with the same name. Receivers without a declared type still link by method name in Java and Go.
- **The plugin's MCP server checks the registry at start** (#629): the Claude Code and Codex plugin starts `npx -y @magic5644/graph-it-live@<version> serve` without `--prefer-offline`. A stale npm cache made the server fail with `ETARGET` after each release. A start now needs registry access; a cached version makes one small metadata request and downloads nothing.

### Changed

- **Static architecture diagrams from the CLI** (#445, #446, #627): `graph-it diagram` writes one level of the Architecture view: the units in layers, the groups of one unit or folder (`[dir]` or `--folder`), or the dependency matrix (`--view matrix`). The HTML page follows the reader's light or dark scheme, and `--format svg` writes one theme (`--theme light|dark`). `--rules` draws the violations of `graphit.architecture.json` in the error colour, and `--baseline` draws the accepted ones as dashed lines. The diagram is computed from the index, so the same revision always gives the same file. The file has no script and no external resource, and its paths are workspace-relative, so it is safe to publish. The REPL runs it as `/diagram` with the same flags.

```bash
graph-it diagram --format svg --output docs/architecture.svg --rules
```

![graph-it diagram on the workspaces-project test fixture: seven units in three layers, the cycle between @ws/core and @ws/types outlined, edge widths by file pairs, and a legend](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/cli-diagram-units.png)

- **Export the diagram from VS Code** (#448): in the Architecture view, click *Export Architecture Diagram* in the Dependency Graph title bar to save the current level as `.svg`, `.html` or `.png`. *Copy Architecture Diagram as SVG* puts it on the clipboard. Both commands are also in the Command Palette. The export keeps the role filter and *Min. imports* of the graph, and the SVG follows the editor theme.

![Exported diagram of the workspaces-project fixture with the library role filter: three library units in two layers, the cycle between @ws/core and @ws/types outlined, and a legend](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/vscode-diagram-export-libraries.png)

- **Diagram tool for assistants** (#447): the MCP tool `graphitlive_export_architecture_diagram` and the Copilot tool `#graphArchitectureDiagram` return the diagram inline, up to 60,000 characters. A larger diagram is written to a workspace file (`output`, or `architecture.<format>` by default, `architecture.diagram-spec.json` for `diagram-spec`).
- **`diagram-spec` output for diagram skills** (#450): `graph-it diagram --format diagram-spec` and `diagramFormat: "diagram-spec"` write the level's data as JSON: nodes with roles, edges, cycles and violations. The JSON is valid against `schemas/diagram-spec.schema.json`. A drawing skill such as `diagram-design` can then draw a branded diagram without guessing the architecture.
- **Method calls resolved from proven receiver types across files** (#499): `svc.save()` links the `save` method of the receiver's class when that class is declared in another file. In TypeScript, JavaScript and Python, the type must be bound by an import (aliases, barrels, default and type-only imports included). In Java, C# and Go, the declared type binds the call to its owner. Inherited methods, unions and unknown types create no edge.
- **Method calls on returned values** (#623): in TypeScript and Python, `make().compute()` links when the return annotation of `make` proves the type. This covers a named return type, a fluent `: this` / `-> Self`, and identity generics. A chain follows up to 8 calls and stops at its first unproven link.

### Fixed

- **MCP server start after a release** (#629): the plugin no longer fails with `ETARGET` when the npm cache still holds an older registry entry.

### Tests

- The diagram spec tests check the absolute workspace root in its raw, `/` and JSON-escaped forms, so Windows paths cannot leak. The post-build asset test has a 60 s timeout for slow Windows runners.

## v1.22.0

Minor release. React (JSX / TSX) joins the supported languages: `.jsx` and `.tsx` files are parsed with the TSX grammar and components are analyzed as such in every interface (#567); rendering a component or passing a function is a new `REFERENCES` relation, not a call. `graph-it review-pr` checks the architecture rules of `graphit.architecture.json` and says whether a diff degrades or improves them (#443). Every view has one loading state with the logo (#611). Import cycles in `review-pr` and Branch Watch are read on whole graphs instead of the files around the diff (#603, #605), and the cold call graph is back to v1.21.3 times (#607, #612). No VS Code command, CLI command or MCP tool is removed. The only changed setting is the maximum of `graph-it-live.branchWatch.maxFiles`, raised from 1000 to 2000.

### Breaking / Behavior changes

- **Caches rebuilt once on first launch**: the call-graph cache schema moves from version 11 to 15 (React references and receiver types, among others), and the reverse index from version 3 to 4 (Rust `mod` edges). Caches written by v1.21.3 are discarded and rebuilt the first time the extension, CLI or MCP server opens the workspace. No action is needed.
- **New `REFERENCES` relation, returned by default** (#575): `query_call_graph`, the `get_symbol_callers` Copilot tool (`#graphCallers`), `trace_function_execution` and `get_impact_analysis` now return runtime references that are not calls: `<Card />`, `onClick={save}`, `register(save)`, `items.map(format)`. Each entry is labelled `relation: "REFERENCES"`, so a callback or a rendered component is no longer missing from "who uses X". Clients that switch on every relation type must accept the new value. `query_call_graph` returns calls only with `relationTypes: ["CALLS"]`. The other tools have no relation filter: read the `relation` field.
- **The Review Gate fails on a new architecture `error` violation** (#443): with a `graphit.architecture.json` in the head, a diff that adds an `error` violation the baseline does not accept raises the risk and fails the Review Gate Action, even without `fail-on-risk`. This is the same violation `graph-it check-architecture` already fails on. A repository without the config is unchanged.
- **Rust `mod x;` is containment, not a dependency** (#595): a module declaration is a `mod` import type (`relationType: "containment"` in graph edges) and never closes an import cycle, so a parent module that `use`s its child is no longer reported as a cycle.

### Changed

- **React components, rendered and passed** (#567, #574–#577, #591): `.jsx` and `.tsx` files are parsed with the TSX grammar. A rendered component (`<Card />`, `<UI.Card />`) or a function passed as a value (`onClick={save}`, `render={Row}`) is a `REFERENCES` edge in the call graph, trace, dependents, dead code, impact and `review-pr`. In the call graph, passed functions get the same edge in every language: `register(save)`, `items.map(format)`, Python `cb=save`, Java `this::save`, C# `Register(Save)`; trace, dependents, dead code and impact follow them in TypeScript, JavaScript, Python and Rust. Imports resolve through import aliases (`import { Card as Tile }`), tsconfig paths, barrels, default exports, `memo()` and `forwardRef()` around a component name, and `lazy(() => import('./literal'))`. Unresolved or ambiguous names stay unresolved and are never guessed. Identified components carry the React icon and color in the file graph, the Symbol View and the call graph. Open any `.tsx` file to see them.

  ![React test fixture in three views: file graph with App.tsx and Card.tsx marked React, Symbol View with the Card component, call graph where App and Card reference each other in a cycle](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/react-identity-views.png)

- **Architecture rules in `review-pr`** (#443): with a `graphit.architecture.json`, `review-pr` checks the rules on the base and on the head and reports new, resolved and unchanged violations per rule, unit cycles and edits of the rules files. In npm, yarn and pnpm workspaces, imports by package name (`@acme/shared-ui`) resolve on the base too: its Git copy gets the workspace's package links (#616). The Markdown report adds an "Architecture rules" section, and `--format sarif` lists the new violations on their importing line.

  ```bash
  graph-it review-pr --base origin/main --format markdown
  ```

  ![Rendered review-pr Markdown on the rules test fixture: Architecture rules DEGRADED, one new frontend-not-backend error violation from mfe/checkout to backend, one resolved violation from frontend, two unchanged unit cycles](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/review-pr-architecture-rules.png)

- **One loading state in every view** (#611): the file graph, Symbol View, call graph, Architecture view and matrix show the Graph-It-Live logo, what they wait for and a progress bar once the percentage is known.

  ![The four loading states: file and symbol views waiting for graph data, call graph indexing at 40 percent, Architecture view building 120 of 400 files, matrix building](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/loading-state-views.png)

- **Whole-graph import cycles** (#603, #605): `review-pr` reads file cycles from the whole head and base graphs instead of the 200 files around the diff. Branch Watch does the same: it reads the head from the warmed index, parses the merge base once per commit, and compares only the edited files on each file event. `graph-it-live.branchWatch.maxFiles` now bounds only the changed files and the impact walk, up to 2000.
- **Faster cold call graph** (#607, #612): each barrel is parsed and its re-exports resolved once per pass, and React evidence reads only JSX-capable importers. On large TypeScript workspaces, the cold call graph (3.7× slower since #575) is back below its v1.21.3 time, and the first VS Code call graph is back to it.

### Fixed

- **Same-name methods** (#505): a call such as `repo.save()` links to the `save` method of the receiver's type in the same file, not to the first method named `save`.
- **Calls attributed to their enclosing declaration** (#505): a call belongs to the declaration that encloses it, not to one that starts where the file or a block does. An untyped loop, `catch`, lambda or parameter binding shadows an outer typed receiver instead of borrowing its type. C# `foreach` variables are typed.
- **Rust items re-exported with `pub use`** (#519): dead-code scans follow crate-root and parent-module items, `use` lists and the package name, so they are no longer reported as unused. `#[path = "..."]` module declarations resolve the way rustc does.
- **Destructured parameters in `review-pr`** (#585): adding a field to a destructured parameter is no longer reported as `parameter-removed`. Parameters are compared by position, and nested, quoted and rest-free fields are keyed.
- **Files created outside the editor** (#591, #600): the call graph indexes files created, changed or deleted on disk by another tool, and a delete followed by a create keeps the file. The active file's import targets are indexed when the view opens.
- **Declared types compared in canonical form** (#607): `review-pr` read a type longer than 200 characters as `unknown`, so an optional trailing option could be rated a high-risk breaking change. Types are now compared in one canonical form, without comments, line breaks or length limit, so a reformatted or commented type is no longer a change.

### Tests

- CLI, MCP and LM tools are checked to return the same React references. The React call graph and the file-event indexing have VS Code E2E coverage (#591).
- Tests that build a real index have a 30 s test and 60 s hook timeout floor sized for slow CI runners. E2E suites run in any order, on a shared workbench whose layout they restore.

## v1.21.3

Patch release. The REPL changes fix results navigation that did not work in 1.21.x (arrows and the mouse wheel recalled history, long lines broke the layout) and finish it; the `check-architecture` text report replaces an unreadable field dump. No VS Code setting, VS Code command or MCP tool is added or removed; the CLI gains one flag (`check-architecture --verbose`) and one REPL command (`/mouse`).

### Breaking / Behavior changes

- **Call-graph cache rebuilt once on first launch**: the call-graph cache schema moves to version 11 (C# declarations record their enclosing namespaces and types, #537). A `.graph-it/cache/` call graph written by v1.21.2 is discarded and rebuilt the first time the extension, CLI or MCP server opens the workspace. No action is needed.
- **`graph-it check-architecture` text output changed** (#453): the default `text` format is now a report for people, not a field dump. Scripts that parse it should use `--format json` or `--format toon`, which are unchanged (as is `sarif`).
- **REPL keys** (#551, #552): on an empty command line with results, `↑`/`↓` scroll the results; `Ctrl+P`/`Ctrl+N` recall history. `Esc` closes the slash palette, then removes a search filter, then moves focus to the results. `Ctrl+L` no longer copies a line: use `y` in results focus.

### Changed

- **Readable `check-architecture` reports** (#453): a verdict line, totals, a rules table, then each new violation grouped by rule as `importing/file.ts:line → target`, with the rule's `reason`; accepted violations are counted, resolved ones and unmatched files are listed. `--verbose` also lists the baselined violations and the analysis context. `--format markdown` prints the same report as headings, a GitHub table and lists, ready for a PR comment:

  ```bash
  graph-it check-architecture --format markdown > architecture-report.md
  ```

  ![Terminal running graph-it check-architecture on the rules test fixture: FAILED with 3 new error violations, a rules table, new violations grouped by rule with the importing line, one unmatched file, exit code 1](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/cli-check-architecture-report.png)

- **Navigate REPL results** (#551, #552): run `graph-it`, then press `Esc` on an empty line (or `Shift+Tab`) to move a cursor through the results. `j`/`k` move, `[`/`]` jump between results, `Space` folds one, `z` folds them all, `y`/`c`/`Y` copy the line, the result or everything. Each result starts with a title row (`● ▾ $ /check-dependencies src/a.ts --both (41 lines)`, red `●` on error); results older than the last three fold automatically. `Enter` on a line naming a workspace file or `file#Symbol` opens its actions: `/explain`, `/check-dependencies`, `/cycles`, `/file`, or `/trace`, `/callers`, `/impact`, and *Open in editor* (`$VISUAL`, `$EDITOR`, or `code -g` in the VS Code terminal). `Ctrl+F` highlights matches and `n`/`N` jump between them; `Tab` switches to a line filter. Long lines wrap inside the panel. Key reference: [Results navigation](https://github.com/magic5644/Graph-It-Live/blob/main/docs/CLI.md#results-navigation).

  ![graph-it REPL on this repository: Esc moves focus into the results, the cursor jumps between result titles, a result folds, Enter on a file line opens the actions menu](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/repl-results-navigation.gif)

- **Clickable links and mouse in the REPL** (#553): file rows are OSC 8 `file://` links in iTerm2, VS Code, WezTerm, Ghostty, Windows Terminal, kitty and VTE terminals (`Cmd+click` / `Ctrl+click`); off in Terminal.app, with `NO_COLOR`, `TERM=dumb` or when output is not a terminal, and `FORCE_HYPERLINK=0|1` overrides. `/mouse on` turns mouse tracking on for the session: the wheel scrolls, a click moves the cursor, a double click opens the actions menu. Select text with `Option`+drag (macOS) or `Shift`+drag while it is on; `/mouse off`, `/quit`, `Ctrl+C` and errors turn it off.
- **REPL file picker** (#552): `/explain`, `/check-dependencies`, `/cycles` and `/file` without a file reopen the picker in the current file's folder with that file selected, so `Enter` reruns the command on it. The slash palette lists commands named like the input before description matches (`/expl` selects `/explain`, not `/trace`).
- **Questions in six languages** (#557): without an LLM key, `graph-it query`, `/query`, `graph-it context` and the `query_natural_language` MCP tool extract keywords from questions in English, French, German, Spanish, Chinese and Russian (no spaces needed in Chinese), drop stopwords, fold accents and map common words to English identifier stems (`références` → `reference`, `berechnet` → `compute`, `调用` → `call`). Rare keywords weigh more when ranking seed symbols. Example: `graph-it query "qui appelle le calcul des références ?"`. English identifier-like words still give the most precise seeds.
- Dependencies updated to their latest versions.

### Fixed

- **Branch Watch with the checked-out branch as head** (#554): selecting the current branch as head hid uncommitted changes. It now reviews the working tree (modified, staged, deleted and untracked files), like an empty head; another head branch still compares committed refs.
- **C# calls through a `using` alias** (#537): `using M = Bench.MathUtil; M.Add()` produced no call edge. Qualified aliases now resolve, inside `namespace X.Y` the aliased namespace is looked up from `X.Y` outwards, `global::` pins the global namespace, and a same-named type of another namespace is never picked.

### Tests

- The REPL is rendered in unit tests with fake input and output streams, covering scrolling, wrapping, results focus, folding, search, actions, links and mouse events.

## v1.21.2

Fixes only: no setting, VS Code command or CLI flag changes. This release stays a patch: every entry fixes a reported bug. The new inputs are optional, and the new output fields and values listed below only add what the fixes report.

### Breaking / Behavior changes

- **Call-graph cache rebuilt once on first launch**: the call-graph cache version is bumped (namespace imports, default exports, Python bindings, Rust impl owners). A `.graph-it/cache/` call graph written by v1.21.1 is discarded and rebuilt the first time the extension, CLI or MCP server opens the workspace. No action is needed.
- **New values in JSON output**, for scripts that read it:
  - `analyze_dependencies` reports a bare `import './x'` with the import type `side-effect` (#515, #531).
  - `find_referencing_files` lists consumers behind re-export barrels after the direct importers, each with `via` set to the barrel (#521).
  - `query_call_graph` returns `symbol: null` with `reason: "ambiguous"` and `candidates` when a bare name matches several symbols of the file, instead of the first one (#500).
  - `review-pr` / `review_pr` add the change type `member-added`, the `exhaustiveConsumers` and `cycles` fields, and report deleted files (#518, #546, #516).

### Changed

- **Pick one of two same-name methods in `query_call_graph`** (#500, #504): pass `symbolId` or `startLine` (0-based) from a candidate to select it. An id from an older index returns `reason: "stale_selector"`. Example: `graph-it tool query_call_graph --filePath=$(pwd)/src/calc.ts --symbolName=compute --startLine=12`. With `--format markdown`, the CLI lists the candidates as a `symbolId | startLine` table.
- **`graph-it-refactor` skill** (#487): the agent plugin now bundles five skills. The new one maps a refactor read-only with `graph-it context --mode refactor`, edits in a sealed scope with a test first, then verifies with `review-pr --base HEAD` and `check-architecture`.
- **Community standards**: `CODE_OF_CONDUCT.md`, `SECURITY.md` (report vulnerabilities through a private advisory) and issue forms for bugs, features and performance.

### Fixed

- **Consumers behind re-export barrels** (#488, #513, #521): files that import a symbol through `export { x } from`, `export *` or chained barrels were missed. `get_impact_analysis`, `review-pr` and `query_call_graph --direction callers` now follow them; `scan_dead_code`, `find_unused_symbols` and `graph-it check` no longer report such symbols unused; `find_referencing_files` lists them with `via` = the barrel (also for Python packages and Rust `pub use`).
- **Side-effect imports** (#515, #531): `import './polyfills'` is now a dependency edge, so the file keeps its importers in the graph and can close an import cycle. Comments, strings and template literals that contain `import` create no edge.
- **`review-pr` misses** (#516, #517, #518, #524, #530, #546):
  - Deleted and moved files: every export of a deleted file is a removal, and files still importing the old path are listed (found with `git grep` at the head ref).
  - An export that leaves the module's export set (keyword dropped, `export { x }` entry removed, default ↔ named) is a breaking removal, also in `analyze_breaking_changes`.
  - Import cycles the diff introduces or enlarges are listed in `cycles`, and in an *Import cycles* section of the Review Gate PR comment (#532).
  - A removed export lists every file that still imports it, even without calling it (named, aliased, type-only, namespace, barrel). Python modules are now reviewed: renamed functions and new required parameters are breaking.
  - A return-type change no longer claims its consumers need no update: they are listed under *Return type changed: consumers to re-check*.
  - Compatible changes (an optional parameter added, a union or enum that gains members) list their consumers and tests under *Compatible change: consumers to re-check*. A consumer that handles every member (`Record<T, …>`, `satisfies`, `[K in T]`, `switch`) is in `exhaustiveConsumers`. Enum members are compared: a removed member is an error, a changed value a warning.
  - Branch Watch in VS Code runs the same checks as `review-pr`. A file that cannot be read safely (symbolic link, binary, over 2 MiB, outside the workspace) is reported as `Could not compare <file>; <reason>` instead of being treated as absent.
- **Call graph resolution** (#497, #498, #507, #508, #522, #523):
  - TS/JS: `import * as ns from './mod'; ns.fn()` now gives an edge; `import { def }` no longer links to `export default function def`.
  - Python: calls resolve through the file's imports (aliases, relative and package imports); a missing import gives no edge instead of a guess by name.
  - Qualified calls (`pkg.F()` in Go, `mod::f()` and `Type::f()` in Rust, `Util.f()` in Java and C#) resolve inside the named package, module or class, not to the first same-named symbol. C# static calls now produce edges.
  - Rust: `use a::f as g` aliases and `recv.method()` on a typed receiver resolve; two impls of the same method name in one file are told apart.
  - GraphQL: operations, fragments and types are call-graph nodes. Fragment spreads are `CALLS`, type references are `USES`, so `query_call_graph` answers for `.graphql` / `.gql` files.
- **Python and Rust module-level calls** (#514, #526): a function called only from module-level code (`if __name__ == "__main__":`, decorators, default values, `const` initialisers) is no longer reported unused. The Copilot callers tool keeps these module-level callers, like MCP `impact`.
- **Symbols independent of analysis order** (#541): the symbols of a barrel no longer change with the files analysed before it.
- **Resolver config changes** (#431, #432): a `tsconfig` `extends` target with any name (`./base.json`) is watched. After a resolver config change, the call graph and the extension's and MCP server's disk cache are refreshed instead of keeping old resolutions.
- **Review Gate deep link** (#495): GitHub strips `vscode://` links from comments, so the PR comment prints the call-graph link as a code span to copy.

### Tests

- The post-build asset test gets a 15 s timeout on Windows (#485).
- A VS Code E2E suite runs Branch Watch on a Git fixture workspace.
- The E2E benchmark waits for the MCP server to stop before cleanup, so a timeout no longer hides its error; import resolution is faster on large workspaces.

## v1.21.1

Fixes only: no setting, command, CLI flag or MCP tool changes.

### Changed

- **One guide for the Architecture view** (#463): [`docs/architecture.md`](https://github.com/magic5644/Graph-It-Live/blob/main/docs/architecture.md) explains what the view, `graph-it architecture` and `explore_architecture` answer, their controls, unit roles, and how to write `graphit.architecture.json` (elements, rules, `roles`) for `graph-it check-architecture`.
- **How to read and fix the Architecture view** (#483): the [guide](https://github.com/magic5644/Graph-It-Live/blob/main/docs/architecture.md#read-the-view) now says, for the graph, the evidence and dependents panels, the matrix, the Rules panel, the roles legend and the *Files changed* banner, what each is for and how to read it. One table lists every mark (solid vs dashed red edge, matrix red fill vs red frame, cycle block, dependents highlight), and step-by-step fixes cover cycles, rule violations, unmatched files and unexpected layers.
- **Promo video**: a 75-second tour of Graph-It-Live plays from the README and the site.

### Fixed

- **Fewer full re-indexes on config edits** (#430): Editing a `tsconfig*.json` or a `package.json` re-indexed the whole workspace even when import resolution could not change (a version bump, a new script, `strict`). The extension and the MCP server now re-index only when the effective `paths`, `baseUrl`, `imports`, aliases, entry fields or `file:` dependencies change. Several configs changed at once (a branch switch adding packages) share one re-index.
- **Architecture view marked stale right after it opened** (#433, #478): The view opened in the first second after activation was built before the deferred startup index, then marked stale with a *Files changed* banner once that index started. It now waits for the startup index, and builds at once when background indexing is off or cancelled. On macOS, which reports one write of a new file as a create then a change, the view also ignored the new file: an edge from an importer to a missing target just created stayed undrawn, and a late `package.json` event marked the view stale again right after *Refresh*. Created files now stay created, and *Refresh* no longer inherits the stale mark of an aborted build.
- **Architecture view at narrow widths** (#426): In a narrow side bar the *Find* field wrapped to its own row and the header took a quarter of the view. The field now shrinks beside *Graph | Matrix*, and the legend's height cap includes its padding.
- **Tooling units imported by others** (#468): A unit holding only scripts, tests or config files (`tests/`, `scripts/`, `.github/`, `*.config.*`) was inferred `library` as soon as another unit imported it. It is now `tooling`; its importers stay in the evidence.
- **MCP `serverInfo.version`** (#462): The MCP server reported `1.1.0` (the response-envelope format version) in `initialize`. It now reports the package version, the same as `graph-it --version`.
- **Leaner npm package** (#461, #473): `@magic5644/graph-it-live` declared the extension's 19 dependencies. It now declares only what its bundles load at runtime: `web-tree-sitter`, `ink` and `react`. `npm install -g` downloads less and no longer installs `react-dom` or `react-devtools-core`.

### Tests

- Before publishing, and in CI on Linux, macOS and Windows, a smoke test installs the packed npm tarball in an empty folder and runs `graph-it --version`, `graph-it summary` and MCP calls through `graph-it serve`.
- VS Code E2E tests cover the Architecture view at narrow widths and the macOS create-then-change sequence.

## v1.21.0

### Breaking / Behavior changes

- **Index cache rebuilt once on first launch**: The reverse index format moves to v3 (it records imports that resolve to nothing yet, #387) and the call-graph cache version is bumped (named import aliases, #398). A `.graph-it/cache/` written by v1.20.x is discarded and rebuilt the first time the extension, CLI or MCP server opens the workspace. No action is needed; expect one full indexing pass.
- **Workspace packages imported by name now resolve to their sources** (#388): `import { x } from "@acme/core"` (or an unscoped `shared-utils`) from an npm, yarn or pnpm workspace follows the `node_modules/<name>` link the package manager created and lands on the package's files when that link points inside the workspace. Monorepos therefore get more file edges in every graph (file graph, `architecture`, `find_referencing_files`, dependents) than in v1.20.0. Installed copies, links leaving the workspace and `node:` builtins stay external.
- **`explore_architecture` group view is paged in full** (#367): With `group`, `incoming` and `outgoing` are paged with the files (same `offset` / `limit`), and `page` becomes `{ offset, limit, totalFiles, totalIncoming, totalOutgoing, truncated, nextOffset }` instead of `{ total, returned, … }`. A numeric ref (`group: 2`, `from: 2`, `to: 2`) now selects group id 2 only; a string ref (`group: "2"`) still tries the folder key first.
- **`explore_architecture` rejects stale requests** (#368): Every `architecture` and `explore_architecture` result carries `context.revision`, a hash of the grouping and the file edges, identical on every OS. Pass it back as `revision`: when the code changed in between, the call fails with `Architecture changed (revision X -> Y)` instead of silently answering about other group ids. Calls without `revision` behave as before.
- **`review-pr` reports moved symbols as `symbol-moved`** (#444): A symbol removed from one file and exported by exactly one other changed file of the same diff, with a comparable declaration and no file still importing it from the old module, is now a `symbol-moved` warning (evidence kind `moved`, *Moved symbols* in Markdown) with low residual risk, instead of a breaking removal. Scripts reading the `review-pr` / `review_pr` JSON or the Review Gate output get this new change type. A symbol re-exported from its old module after a move is no longer reported as removed either (#363). When the move cannot be proven, the removal stays breaking and `limitations` says why.

This release stays a minor version: the changed `explore_architecture` fields belong to a tool added in v1.20.0, and no setting, VS Code command or CLI flag was removed.

### Changed

- **Architecture view** (#343): *Switch to Architecture View* in the *Dependency Graph* view title bar (icon `$(type-hierarchy)`, command `graph-it-live.setViewModeArchitecture`) shows the whole workspace as collapsed groups with the import edges between them, with the same groups and counts as `graph-it architecture --groups` and `explore_architecture`. Groups follow `graph-it-live.communityMode` (`path` or `louvain`).

  ![Architecture view of an npm-workspaces monorepo: units in layers, a cycle between two shared libraries, rule violations in red](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-units-overview.png)

- **Units in layers** (#388, #393, #394): In `path` mode the view opens on the units: each package (a folder holding a `package.json`), or each top-level folder without packages, plus a *(root)* unit. Units nobody depends on sit at the top, shared libraries at the bottom, laid out by ELK layered in a Web Worker. Units in a cycle share one dashed red *Cycle · N units* block; upward and cycle edges are red and always show their file-pair count. The header sums it up on one line, for example *11 units · 3 layers · 0 upward · 1 cycle*. The canvas is keyboard accessible: arrow keys select the nearest group, *Enter* enters, *Escape* goes back, and *Fit* (`0`), *Zoom in* (`+`), *Zoom out* (`-`) sit in its corner. The CLI and MCP report the same units: `graph-it architecture --level units --format toon`, `explore_architecture` with `level: "units"`.
- **Unit roles** (#391): Each unit carries a role (`function`, `micro-frontend`, `frontend`, `service`, `library`, `tooling`, `unknown`) inferred from its manifest, top-level configs, `index.html` and entry, with the evidence in the tooltip. The badge reads `[library?]` when inferred and `[library]` when declared; the legend counts units per role and filters on click. Override a role in `graphit.architecture.json`: `"roles": { "@acme/legacy-*": "library", "lambdas/*": "function" }`. `--level units` and `explore_architecture` report `role`, `confidence`, `evidence` and `roleCounts`.

  ![Units legend with role badges; the libraries filter keeps only the five library units](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-roles-filter.png)

- **Folder-by-folder navigation** (#357, #358, #384): Click a group to focus it and its neighbours, double-click to enter it. Entering a unit draws its folders; a folder with sub-folders (double border) opens one level down, and a folder with only files opens into its files, 200 at a time. The breadcrumb (*All units › unit › folder*) and *Escape* go back, each level keeping its zoom and position. `graph-it architecture --folder "(root)/analyzer"` and `explore_architecture` with `folder` report the same levels.

  ![Navigating Graph-It-Live's architecture: enter src, then analyzer, Fit the whole level, go back with the breadcrumb](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-navigate-groups.gif)

- **Edge evidence** (#358, #403, #405): Click any edge, unit edges included, for the file pairs behind it, 50 at a time, grouped by target with short paths; click a path to open the file. `graph-it architecture --level units --from apps/web --to packages/core` and `explore_architecture` with `from` / `to` list the same pairs.

  ![Clicking a unit edge lists its file pairs; clicking a file opens it at the import](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-edge-evidence.gif)

- **Selection actions and dependents by group** (#359): A selected file, group or unit gets an action bar (bottom-left, reachable with *Tab*) and a right-click menu: *Open file*, *Show in Dependency Graph* (the sidebar switches to the file graph rooted on it) and *Dependents by group*. The latter opens a *Dependents* tab listing every group that imports the selection directly or through other files, with direct importers, all dependents and minimum depth per group, nearest first; reached groups are ringed on the graph and tinted in the matrix.

  ![Selecting a unit, running Dependents by group, and expanding one group's files](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-selection-dependents.gif)

- **Readable on large workspaces** (#375, #379): A level draws its 50 largest groups and the header says how many are hidden (*50 of 61 groups shown*); *Show more groups* draws up to 150 for the session. *Find group* also reports matches among hidden groups (*"x" is also in 1 hidden group*). *Min. imports per edge* hides weaker edges; hovering highlights a neighbourhood; groups without edges are packed below the graph. Opening the view reuses the dependency index instead of parsing the workspace again (#383).

  ![Header of a 61-group level: 50 of 61 groups shown, Show more groups, and Find reporting a match in a hidden group](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-large-workspace.png)

- **Dependency structure matrix** (#389): *Graph | Matrix* switches the drawn level to its matrix, with every group of the level. Rows are in layer order, so a layered architecture fills only the lower triangle and red cells above the diagonal belong to cycles. Row headers show `Ca/Ce · I` (instability `I = Ce / (Ca + Ce)`); click a cell for its file pairs, a header to enter that group. Same data from `graph-it architecture --level units --matrix --format json`, `graph-it architecture --matrix --format csv > matrix.csv` and `explore_architecture` with `view: "matrix"`.

  ![Dependency structure matrix of Graph-It-Live's src folder: every cell below the diagonal, no cycle](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-matrix.png)

- **Architecture rules** (#390): Declare the intended architecture in `graphit.architecture.json` at the workspace root; the view, the new `graph-it check-architecture` command and the new `check_architecture` MCP tool check every static import against it. The published `$schema` gives completion in editors.

  ```json
  {
    "$schema": "https://raw.githubusercontent.com/magic5644/Graph-It-Live/main/schemas/architecture.schema.json",
    "elements": {
      "frontend": { "path": "frontend/" },
      "mfe": { "path": "mfe/*", "each": true },
      "backend": { "path": "backend/" },
      "shared": { "unit": ["@acme/shared-*"] }
    },
    "rules": [
      { "name": "frontend-not-backend", "from": ["frontend", "mfe"], "forbid": ["backend"], "severity": "error" },
      { "name": "mfe-isolated", "from": "mfe", "forbid": ["mfe"], "severity": "warning" },
      { "name": "no-unit-cycles", "noCycles": "units", "severity": "error" }
    ]
  }
  ```

  Elements select files by `path` (gitignore patterns), `unit` or `role`; rules are `forbid`, `allowOnly` or `noCycles`. The view shows *N violations of M rules (K new)*, or *All N rules pass*, with a Rules panel listing each rule's file pairs; violating edges are dashed red and matrix cells framed red.

  ![Architecture view Rules panel: clicking a rule lists its violating file pairs, clicking a file opens it at the import](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/architecture-rules-violations.gif)

- **`graph-it check-architecture`** (#390): Exits 1 when an `error` violation is not in the baseline, so it can gate CI. Formats `text`, `json`, `toon`, `markdown` and `sarif` (SARIF 2.1.0 on the importing line, for GitHub code scanning). On a codebase that already breaks its rules, `graph-it check-architecture --update-baseline` writes `graphit.architecture.baseline.json`: only new violations fail, and resolved ones are listed. Also available as `/check-architecture` in the REPL. The MCP server now exposes 24 tools. This repository checks its own layers with 8 rules.

  ![Terminal running graph-it check-architecture on Graph-It-Live: passed true, 8 rules, 0 violations, exit code 0](https://github.com/magic5644/Graph-It-Live/raw/HEAD/media/cli-check-architecture.png)

- **Additive JSON fields**: `graph-it architecture` edges carry `line` (first import of the target) and `--level units` reports `layerCount`.
- **Graph-It skills require graph-it 1.21.0 or later**, and `pr-review` reads `check-architecture` as `toon`.

### Fixed

- **Re-index when import resolution changes** (#419): Editing `paths` / `baseUrl` in a `tsconfig*.json` or `imports` in a `package.json` left every importer resolved with the old configuration until restart. The extension and the MCP server now watch these files, reload the resolver and re-analyse indexed files; the reverse index is never emptied meanwhile.
- **Importers of a file created later** (#387): A file importing a path that did not exist yet kept its missing edge once the target was created. Its importers are now re-analysed on creation (matching ignores case, as macOS and Windows do).
- **Call graph through named import aliases** (#398): `import { startJournal as open } from './journal'; open()` now links to `startJournal` in `journal`, instead of searching the workspace for any `open`. Local bindings that shadow an import are respected.
- **`graph_context` ranks exact identifiers first** (#397): Asking for `normalizePath` returned `normalizeRelativePath` and `normalizeResolvedPath` before the exact definitions. Applies to `graph-it context`, the `graph_context` MCP tool and the VS Code language model tool.
- **`review-pr` follows re-exports** (#363): A declaration moved to another module but still exported from the old one through `export { x } from`, `export *` or a barrel is compared with its new declaration instead of being reported as `member-removed`.

### Security

- No security advisory in this release.
- New inputs of the Architecture view are validated at the extension boundary: opening a file or revealing it in the Dependency Graph requires a workspace-relative path of the current graph, checked with `validateWorkspacePath` (symlinks included, CWE-22). `graphit.architecture.json`, its baseline and the manifests read for unit roles are read inside the workspace only, with a size limit; nothing is executed and no regular expression is built from the config.

### Tests

- Golden tests check that the CLI, `explore_architecture` and the Architecture view report the same units, groups, matrix cells, evidence pairs and counts on test fixtures, in `path` and `louvain` modes. A guard test fails when the webview aggregates architecture counts itself.
- `schemas/architecture.schema.json` is checked against the Zod config schema, and SARIF output against the official SARIF 2.1.0 schema.
- VS Code E2E tests cover the Architecture view (units, roles, navigation, evidence, matrix, rules, selection actions, dependents, stale banner, resolver re-index). The `e2e:all-os` label runs them on Windows and macOS through `e2e-os.yml`.
- Benchmarks measure the Architecture view on a generated corpus larger than the repository, and the context-economy corpus gains an exact-identifier workflow.
- `npm run package:verify` also fails when the extension icon is missing.

## v1.20.0

### Breaking / Behavior changes

- **`graph-it tool` drops the five transition aliases** (#304): `graph-it tool get_symbol_callers`, `get_symbol_dependents`, `parse_imports`, `expand_node` and `analyze_file_logic` now exit non-zero and name the replacement: `query_call_graph --direction=callers --depth=1`, `analyze_dependencies`, `crawl_dependency_graph`, or `generate_codemap` / `graph-it explain`. The MCP server already stopped registering these tools in v1.17.0, which announced their removal; only the CLI aliases remained. This release stays a minor version because the change ends that announced deprecation, touches no MCP tool, setting or VS Code command, and the VS Code language model tools with the same names are unchanged.
- **`graph_context` communities use full Louvain** (#337): Community assignments in `graph_context` statistics and overview come from a deterministic full Louvain (local moving plus aggregation) instead of single-level label propagation. Communities are numbered largest first and labelled by dominant folder or hub, so ids and names differ from v1.19.0. File-graph `communityId` stays folder-based by default.
- **Wiki index diagram is grouped**: The `graph-it wiki` and MCP `generate_wiki` index draw the static call graph between wiki files grouped by folder community, replacing the top-hub-files diagram.
- **HTML export reworked** (#348): `graph-it export --format html` builds its groups from the same aggregation as `architecture --groups`; see *Changed*.

### Changed

- **New MCP tool `explore_architecture`** (#349): Explores the grouped architecture step by step: without arguments, totals, unassigned files, largest groups and group edges; with `group`, that group's files and incoming / outgoing group edges; with `from` and `to`, the distinct file pairs behind a group edge. Lists are paginated by `offset` / `limit` with `total`, `truncated` and `nextOffset`. Also available as `graph-it tool explore_architecture`. The MCP server now exposes 23 tools.
- **`graph-it architecture --groups`** (#346): Adds `context`, `groups`, `unassigned`, `groupEdges` and `totals` to `json` / `toon` output, counted on the full graph before any display cap. Intra-group plus inter-group edges always equal file edges. Output without the flag is unchanged.
- **Grouped Mermaid and Markdown diagrams** (#347): With `--groups`, `architecture --format mermaid|markdown` draws one subgraph per community while the graph fits 260 files and 250 intra-group edges, and one node per group beyond. Inter-group edges carry the number of distinct file pairs; `%%` comments state the mode, scope, totals and hidden groups or edges.
- **Explorable HTML export** (#348): The header states workspace, scope, index revision, grouping mode and totals. Groups collapse and expand (double-click, *Expand all* / *Collapse all*), directed group edges show file-pair counts and list their file pairs 50 per page on click, node selection lists incoming and outgoing dependencies, and groups are told apart from files by shape and text, not only colour.
- **Choice of community mode** (#338, #308): New setting `graph-it-live.communityMode` (`path` by folder, default, or `louvain` by import structure), CLI option `--communities path|louvain` on `path`, `architecture` and `export`, and `communityMode` on MCP `crawl_dependency_graph` and `explore_architecture`. All surfaces share one computation, so the same graph gives the same communities. The graph legend names the active mode, Louvain communities are labelled by their last folder segments, and text `architecture` output lists the largest communities.

### Fixed

- **Symbol analysis on Go, C# and Java** (#334): These files were parsed as TypeScript and produced bogus symbols and dependencies (for example `fmt:default`). Symbol analysis and dead-code scans now skip languages the AST worker cannot parse.
- **Mermaid labels in architecture and wiki diagrams**: Control characters and backticks are stripped and `#` is encoded, so source-derived names no longer break diagrams.
- **Extension icon**: Resized to 512×512 to meet the Marketplace limit.

### Tests

- Added unit tests for group aggregation, `explore_architecture` pagination and errors, grouped Mermaid and wiki diagrams, and the HTML export.
- Added a VS Code E2E test for `graph-it-live.communityMode`.
- A test checks that MCP tool descriptions only name registered MCP tools; tests for the removed aliases were deleted with their executors.

## v1.19.0

### Breaking / Behavior changes

- **Live Call Graph shows at most 500 symbols**: The neighbourhood stops at 500 symbols, root and nearest hops first, and the panel shows how many symbols are hidden. A hub with 10,000 callers used to freeze the view for about 90 s while laying out every caller; it now opens in about 1.3 s.
- **Review Gate no longer charges a removed optional parameter to every caller**: Removing an optional, defaulted or rest parameter now counts only the calls that still pass that argument. When no call passes it, the change has zero impact instead of a high risk score.

### Changed

- **`get_index_status` reports cache file sizes**: A new `cacheFiles` field gives the on-disk size in bytes of `.graph-it/cache/reverse-index.json` (`reverseIndexBytes`) and `callgraph.db` (`callGraphBytes`), 0 for a file not written yet. Available in the MCP tool, `graph-it tool get_index_status`, `graph-it scan` and the VS Code language model tool.
- **Faster full indexing on large workspaces**: Building the reverse index from scratch was quadratic in the number of files; removing a file from the index now costs only its own dependencies.
- **Unused call-graph eviction removed**: The internal 256 MB call-graph database limit was never applied. It is removed rather than wired in, because evicting files would silently return incomplete callers and callees. `callgraph.db` is about 8 MB for a 12,000-file workspace.

### Fixed

- **Branch Watch**: Switching to a branch that deletes a source file no longer fails with "Dependency index is incomplete".
- **AST worker memory**: In workspaces under 100 files, the TypeScript symbol analyzer was never reset, so the worker heap grew on every rebuild. Reparses now count toward the reset.
- **Live Call Graph for files at the workspace root**: A workspace whose sources sit at the root (common in Go projects) made the call graph fail to render. Root files are now grouped under `.`.
- **npm publish workflow**: Publishing with `skip_tests` no longer skips the publish job silently.

### Tests

- Added deterministic work counters for the index caches and linear-scaling checks (n vs 4n files), both blocking on Linux, macOS and Windows.
- Pull requests get a same-runner A/B benchmark comparison that reports regressions and gains.
- Added weekly end-to-end benchmarks for the CLI, MCP server and VS Code extension on frozen corpora, including per-language open-source projects, heap stability, server and worker memory and concurrent MCP calls. Reference numbers are in `docs/benchmarks/end-to-end-benchmarks.md`.
- Removed misleading, dead and setup-dominated micro-benchmarks.

## v1.18.0

### Breaking / Behavior changes

- **Index cache rebuilt once on first launch**: The reverse index format moves to v2 (it records imports skipped by the workspace-root boundary) and the call-graph database schema moves from 3 to 4. A `.graph-it/cache/` written by v1.17.x is discarded and rebuilt from scratch the first time the extension, CLI or MCP server opens the workspace, then reused incrementally as before. No action is needed; expect one full indexing pass.
- **CLI exit codes**: `-w/--workspace` is now used exactly as given instead of climbing to a parent project root; a path that is not a directory exits with code `3`. `wiki --output` outside the workspace (`..`, an absolute path elsewhere, another Windows drive, a symlink that leaves the workspace) exits with code `5`.
- **Wiki output confined and never overwrites foreign files**: The CLI and MCP `generate_wiki` resolve the output directory inside the workspace. Generation refuses symlinked, hard-linked or special-file targets and any existing `index.md` or article that does not carry the generated-file marker, before writing anything, so a refusal (exit code `1`) leaves no partial wiki. An `index.md` generated by v1.17.1 is still recognized. `--force` (CLI only) overrides the marker check, never the link checks.
- **Imports outside the workspace root are reported, not silently dropped**: Analysis still stops at the workspace root. From a monorepo sub-package, `scan` prints one warning naming the root to rerun from, `get_index_status` returns `outOfRootImports`, `outOfRootImportExamples`, `monorepoRoot` and `warning`, and the extension writes the same text once to its output channel. When the MCP server has no `WORKSPACE_ROOT`, it now climbs from its working directory like the CLI. `set_workspace` returns `workspaceName` and its message no longer contains the absolute path.
- **Symbol categories unified**: Arrow-function and function-expression consts (and class properties holding them) are `function` instead of `variable`/`other`, and TypeScript enums are `type`, in `generate_codemap`, `get_symbol_graph`, `find_unused_symbols`, `scan_dead_code` and the call graph. Function expressions are new call-graph nodes. In the webview, enums are hidden together with types when the types filter is off.
- **MCP `response_format: "markdown"` is real Markdown**: It used to wrap the JSON envelope in a code fence. It now renders the error, freshness, pagination, scalar fields and one table per array section. `json`, `toon` and `structuredContent` are unchanged.
- **CLI output for scripts and agents**: Progress is redrawn only when stderr is a TTY; piped or redirected stderr gets a single `Indexed n/m files` (or cache) summary line with no `\r`. `graph-it tool <name>` accepts `--param value` as well as `--param=value`, and a stray positional or a flag without a value is a usage error (exit `1`). `graph-it explain` prints symbol kinds by name (`Function`, `Class`, …) instead of LSP numbers.
- **Review Gate is stricter on call-site-breaking changes**: Untouched consumers of a change that requires call-site edits now add risk even when they have tests; only consumers updated in the diff count as handled. Expect higher scores on such PRs.
- **`analyze_breaking_changes` rejects symbols it cannot compare**: A `symbolName` declared in neither version returns an error, with a "Did you mean" suggestion when a close name exists, instead of `breakingChangeCount: 0`.

### Changed

- **MCP tool calls are queued**: The MCP worker runs one call at a time in FIFO order, and each call gets its own 60-second timeout from the moment it starts. A burst of heavy calls no longer makes every call time out together; calls wait their turn instead. A timed-out `scan_dead_code` is cancelled instead of continuing in the background.
- **Index cache kept for monorepo sub-packages**: When `tsconfig.json` extends a file outside the workspace, the cache fingerprint now follows the `extends` chain instead of disabling the cache, so the CLI, MCP server and extension no longer re-index the whole workspace on every start. Editing the external base config still invalidates the cache.
- **Import resolution runs concurrently** during indexing.

### Fixed

- **Path aliases and tsconfig variants**: Aliases that do not start with `@` (`~/*`, `src/*`, `#app/*`), JSONC `tsconfig.json` files (comments, trailing commas, BOM) and `extends` given as an array or a package are resolved. Imports through them were previously missing from the graph.
- **Symbol dependents and impact**: Same-file callers and uses through namespace imports (`ns.member`, `ns.Type`, `vi.spyOn(ns, "member")`) are counted, so `get_impact_analysis`, symbol dependents and `review_pr` no longer under-report impact. `this.method()` calls resolve only within the current file.
- **Partial index caches**: An index persisted mid-build is no longer written (closing VS Code during indexing kept the last complete cache) and is rejected on restore by the extension, CLI and MCP server: a restored index is validated against the source files on disk, and new, changed and deleted files are re-indexed.
- **Mermaid trace output**: `graph-it trace --format mermaid` (and Markdown) uses one synthetic node per full symbol id, so same-name symbols in different files no longer merge and reserved words such as `end` no longer break the diagram.
- **CLI tool parameters** are validated before indexing starts.
- **Review Gate sticky comment** is updated in place instead of posting a new comment on each run.

### Security

- **Workspace confinement for wiki output**: See *Wiki output confined* above; symlink escapes are classified as security violations.
- **GitHub Actions hardening**: All actions are pinned to full commit SHAs and kept current by Dependabot; workflow inputs are passed through `env:`; `npm audit` high-severity findings are fixed and the MCP SDK dependency is updated.

### Tests

- Added regression coverage for alias and tsconfig resolution, out-of-root imports, symbol dependents, Review Gate scoring, symbol categories, CLI progress and tool arguments, Markdown responses, wiki confinement, MCP call queueing and partial-cache handling.
- The VS Code E2E runner removes the `.graph-it/` cache under `tests/fixtures` before and after each run, so runs start from a clean index.

## v1.17.1

### Security

- **Validated file paths used by MCP and CLI tools**: File-path parameters now reach executors as the absolute paths checked against the workspace, preventing relative paths from being read against an unrelated process working directory. Dead-code scans also use their validated scope path. Fixes GHSA-2pv3-2vx4-vf28 (CWE-22).
- **CLI symbol paths and wiki output confined to the workspace**: `file#Symbol` targets now use canonical containment checks to reject symlinks pointing outside the workspace. MCP wiki output is resolved against the workspace root so generation writes to the directory that was validated.

### Changed

- **Breaking-change response cleanup**: Removed the always-empty `addedSymbols` field from `analyze_breaking_changes`; additions were never analyzed by this tool. CLI documentation now reflects the actual response.
- **Plugin skills use capability discovery**: Analysis, onboarding, dead-code and PR-review skills prefer the CLI, discover available commands and schemas, and use MCP equivalents when appropriate. Version and capability checks are shared within a session; updates require confirmation unless explicitly pre-authorized. Dead-code recommendations require incoming-reference and public-API checks rather than zero call sites alone. Review Gate guidance pins the Action to a verified release commit and documents independent CLI version selection and Dependabot updates.
- **Plugin manifests synchronized**: Plugin and marketplace versions and their pinned MCP CLI commands now match the published `v1.17.0` package.

### Fixed

- **Call-graph cycle freshness**: Cross-file cycles are detected after external edges are resolved. Every indexing refresh recomputes cycle flags across the resolved graph, excluding type-only `USES` edges, so unchanged files no longer retain stale flags when a cycle is created or broken elsewhere.
- **File-graph cycle counts and highlighting**: Iterative strongly connected components count every cycle participant and highlight only edges belonging to a cycle, including overlapping cycles and deep graphs. Removed the 3,000-edge cutoff and recursive traversal; clarified the cycle badge scope and simplified the traversal implementation.
- **Graph expansion visibility**: Existing nodes retain their measured dimensions during graph synchronization and expansion-highlight cleanup, preventing initialized nodes from disappearing after expansion.
- **Call-graph invalidation and rebuilds**: `invalidate_files` now refreshes affected files and their importers on the next graph query, even when modification times are unchanged. Invalidations received during a refresh remain pending. `rebuild_index` rebuilds the call graph from scratch and reports its result or failure reason; freshness metadata follows invalidation and successful rebuilds.
- **Workspace index counts**: `set_workspace.filesIndexed` and `rebuild_index.reindexedCount` report indexed files rather than the bounded in-memory analysis cache size, including after a persisted-cache restore. Cache sizes remain available separately.
- **Workspace configuration isolation**: Changing the workspace root through `set_workspace` clears the previous workspace's `tsConfigPath` unless a new one is supplied. Reselecting the same root keeps it; other session preferences carry over.
- **MCP errors and TOON metadata**: Failed calls set `isError` in every response format. TOON responses include error text instead of an empty result, retain freshness and pagination metadata, and omit an empty data section when a failure has no data.
- **Impact analysis for unknown symbols**: MCP and VS Code LM tools reject missing or misspelled symbols with up to three close name matches instead of reporting a safe change. When symbols cannot be listed, the summary states that the symbol was not verified.
- **Empty replacement content**: `analyze_breaking_changes` and its VS Code LM equivalent analyze `newContent: ""` as an emptied file. Only an omitted value falls back to the file on disk.
- **Dead-code scan limits**: Results expose `truncated` and `filesBeyondLimit` when `maxFiles` caps a scan, so unscanned files are no longer presented as a complete analysis. MCP, CLI and LM tool descriptions document the limit.
- **Natural-language JSON token budgets**: JSON queries fit the actual full node and edge payload within `tokenBudget`, retaining the most relevant nodes and measuring `meta.tokenEstimate` on the payload sent. TOON keeps budgeting its compact payload; MCP, CLI and LM tools share the correction.
- **CLI global and numeric options**: Global options work before or after every command and are removed from command arguments, keeping workspace paths out of query questions and allowing global format flags in `context`. Numeric options reject missing, non-integer and out-of-range values with a usage error and exit code 1.
- **CLI query and wiki formats**: `query` honors JSON, TOON and text output, including its documented text default; Markdown and Mermaid requests fall back to text. `wiki` honors JSON, TOON and Markdown through the global `--format` option.
- **MCP server workspace selection**: `graph-it serve --workspace <dir>` passes the resolved workspace to its child through `WORKSPACE_ROOT`, overriding inherited values instead of analyzing the process working directory.
- **MCP process shutdown**: The stdio server exits when the client closes stdin. `graph-it serve` forwards `SIGTERM` and `SIGINT`, waits for the child to stop and exits with code 143 or 130 without reporting a normal Windows termination as a crash.
- **Wiki exclusions and scopes**: Exclusion globs support `*`, `**` and `?`. Relative, `./`-prefixed, Windows-style and in-workspace absolute scopes resolve consistently, respect folder boundaries and compare normalized indexed paths. Filters leaving no indexed files return an error instead of generating an empty wiki.
- **Wiki article names, links and regeneration**: Colliding flattened paths, including case-insensitive collisions, receive unique article names shared by the index and links. Links only target articles generated in the same run; out-of-scope files remain plain text. Caller/callee lists disclose truncation, and regeneration removes obsolete marked articles while preserving user files.
- **Wiki control-flow diagrams**: Paths stop after `return` or `throw`, including nested blocks, brace-less branches, fully terminating if/else branches and switches with a terminating default. Switches without a default retain a no-match path, and `break` does not terminate the function.

### Tests

- **MCP stdio smoke test**: Replaced `scripts/test-mcp.js` with a built-CLI end-to-end test used by `npm run test:mcp`. It discovers the live tool inventory, calls every advertised tool, fails on missing results or tool errors, and verifies that an intended failure is flagged. CLI E2E tests share a reusable MCP session helper.
- Added regression coverage for workspace containment and relative paths, CLI options and formats, server workspace selection and shutdown, index counts and refreshes, cycle detection, impact analysis, token budgets, dead-code limits, wiki generation and graph expansion visibility.
- Increased Git-backed Branch Watch test timeouts to 20 seconds for slower Windows runners.

## v1.17.0

### Added

- **Shared index across extension, MCP server and CLI**: The reverse index and call graph now live in `.graph-it/cache/` (`reverse-index.json`, `callgraph.db`) and are reused by every entry point. A `meta.json` guard (schema, version, workspace root, resolver fingerprint, index options) invalidates stale caches, files are written with atomic renames, and an `index.lock` serializes indexing so a second process waits and restores the result instead of re-indexing. Stale locks (dead pid or older than 10 minutes) are taken over. `.graph-it/` writes its own `.gitignore`.
- **New Language Model tools**: `review_pr` and `query_natural_language` are now available natively to Copilot agent mode, reusing the MCP schemas and shared analyzers against the extension's live indexes.
- **Token budgets and pagination for graph tools**: `crawl_dependency_graph`, `expand_node` and `query_call_graph` accept `tokenBudget` (`0` = no limit) and return `nextOffset` while items remain. Every edge is returned exactly once across pages, and callers/callees are paged together with full totals preserved.
- **REPL commands**: Added `/callers`, `/impact`, `/context`, `/explain` and `/review-pr`. Without a target they use the current file or symbol, like `/trace`.
- **REPL completion and history**: `file#Symbol` completion after `#` for `/trace`, `/callers` and `/impact`; Up/Down browse command history; a one-line hint after each result lists follow-up commands, and Tab places them on the command line.

### Changed

- **MCP tool consolidation (27 → 22 tools)**: `get_symbol_callers`, `get_symbol_dependents`, `parse_imports`, `expand_node` and `analyze_file_logic` are no longer registered by the MCP server. Use `query_call_graph` (`direction=callers`, `depth=1`), `analyze_dependencies` (now returns the written specifier with the resolved path), `crawl_dependency_graph` and `generate_codemap` instead. The CLI keeps them as `graph-it tool` aliases during the transition. `query_call_graph` gains `includeTypeOnly`; type-only `USES` edges are excluded by default.
- **Single source of truth for tool descriptions**: MCP, `graph-it --list` and the VS Code LM tool contributions now share `src/mcp/toolDescriptions.ts`.
- **Compact output schema**: MCP responses and CLI TOON output drop keys that repeat a sibling value and undefined fields. TOON headers use the union of row keys so optional fields are no longer lost. CLI JSON output stays uncompacted.
- **REPL palette by intent**: The slash palette lists canonical commands grouped by Navigate, Understand, Relations, Workspace, Output and Session. `/path` is renamed `/scope`; old aliases are still accepted when typed. `/help` lists groups and hidden aliases.
- **Legacy REPL removed**: The inquirer-based REPL (`GRAPH_IT_REPL_LEGACY=1`) and its `@inquirer/*` dependencies are removed; the Ink UI covers all its features.
- **Performance settings**: `performanceProfile` now drives all seven tuning values. Individual overrides moved to an "Advanced: Performance overrides" section and apply only with the `custom` profile. Changing the profile no longer writes values into user settings. The deprecated `graph-it-live.persistIndex` setting is removed (the index is always shared).
- **Plugin MCP server pinned**: Codex and Claude plugin manifests now run `npx -y --prefer-offline` with the published version pinned, so a cached package starts without a registry request. Manifests are derived from one source by `scripts/sync-agent-plugin-version.mjs`.
- **Workspace file collection honors `.gitignore`**: Source collection now applies `.gitignore`, `.graphitignore` and default patterns (`tests/fixtures/`, `out-*/`). A `.graphitignore` negation opts paths back in.

### Fixed

- **`get_symbol_callers` always returned 0 callers**: Callers are now read from the call graph index (call sites only; type-only references with `includeTypeOnly`). The LM tool falls back to symbol dependents when the call graph index is not built and reports the source used.
- **Impact analysis reported the changed file instead of callers** (MCP and LM tools): items and `affectedFileCount` now use the caller file, and the response lists `affectedFiles`.
- **LM `get_symbol_dependents`** listed the queried symbol for every entry instead of the dependents.
- **Symbol target ids**: Trace and dependents now return ids resolved to workspace paths instead of raw import specifiers, and `traceFunctionExecution` no longer stops at depth 1 on absolute paths.
- **`analyze_file_logic` / `generate_codemap`**: Report real LSP symbol kinds and start/end line ranges; call edges carry their call-site line.
- **Dynamic import destructuring**: Names consumed via `const { run } = await import(...)` or `import(...).then(({ run }) => ...)` are no longer reported as unused.
- **TOON output**: MCP TOON output keeps every top-level array and scalar field (edges, callees, matched symbol, counts were dropped). The CLI emits the scalar header when there are no rows instead of falling back to JSON.
- **Natural-language queries**: Nodes are sorted by relevance before token-budget truncation, and the subgraph is emitted with workspace-relative paths.
- **`graph_context`**: Fills the token budget instead of stopping at the first oversized candidate, never repeats nodes across pages, down-ranks test nodes unless the question mentions tests, and no longer indexes generated wikis or fixtures.
- **Review Gate scoring**: Breaking changes are weighted once per symbol, and consumers typed through a factory's return type (`ReturnType<typeof createX>`) are now detected and credited when updated.
- **Windows path handling**: Pagination no longer drops every edge on Windows; the REPL tokenizer keeps backslashes in drive and UNC paths; workspace boundary checks are case-insensitive; CLI output keeps the workspace-relative path when the root is an 8.3 short name.
- **CLI argument parsing**: Global flags placed after a command are no longer read as its file argument; `tool --args` JSON is merged with named `--param` flags (named flags win).
- **CLI update notice** is skipped for dev builds and when stderr is not a TTY.
- **REPL header** now reflects the format chosen with `/format`.
- **Plugin manifest drift check** ignores CRLF line endings on Windows checkouts.

### Dependencies

- Bumped `@modelcontextprotocol/server` to 2.2.0, `ignore` to 7.0.11, `globals` to 17.13.0 and `typescript-eslint` to 8.71.0. `npm audit` reports no vulnerabilities.

### Tests

- Stabilized flaky property tests (Python temp fixture isolation, generated alias collisions) and extended multi-run cache test timeouts for Windows runners. LM impact tests are now platform-independent.

## v1.16.1

### Added

- **Branch Watch settings shortcut**: Added a settings action to the Branch Watch view toolbar for direct access to its configuration.

### Fixed

- **Branch Watch availability**: Repository detection no longer requires opening a Git handle while Branch Watch is disabled. Enabling Branch Watch now validates the workspace root before initializing Git access, keeping the view available in more workspace states.

### Tests

- **Windows CLI cache tests**: Extended the timeout for multi-run cache invalidation tests so slower Windows runners do not fail them at Vitest's default five-second limit.

## v1.16.0

### Added

- **Branch Watch for VS Code**: Added an optional native Branch status view that compares selected Git base/head references and reports changed files, affected consumers, contract changes, cycle status, risk, confidence, and analysis limitations. Toolbar actions select the workspace and branches, refresh or pause analysis, and copy an individual message or the full status.
- **Per-workspace Branch Watch settings**: Base/head selections are stored in the Git-ignored `.graph-it/branch-watch.json`. An empty head analyzes the current branch with saved working-tree changes. `graph-it-live.branchWatch.maxFiles` sets the analysis limit (default 200, range 1–1000).

### Improved

- **Signature and Vue prop analysis**: Review analysis now identifies likely renamed TypeScript/JavaScript members and reports breaking Vue prop changes, including renames, removals, and newly required props, with their consumers.
- **Analysis and watcher reliability**: Improved initial and incremental file discovery, stale reverse-dependency recovery, path normalization, and cleanup of active workers and services when workspaces or views change.
- **MCP resource protection**: Added request rate limiting to prevent bursts of MCP tool calls from overloading analysis resources.

### Tests

- **VSIX end-to-end tests** now install the packaged extension into an isolated VS Code profile, verify that the test host loaded that package, and support pinning a VS Code version.
- Added Branch Watch language, lifecycle, and regression coverage plus performance and memory benchmarks. A scheduled CI workflow checks new VS Code stable releases and records each result with its tested commit and run link.

## v1.15.1

### Fixed

- **TOON output overhead**: Removed the token-savings message appended to MCP and CLI TOON responses. Session statistics remain available without adding diagnostic text to every result.
- **MCP file watching**: Replaced unsupported Chokidar glob patterns with recursive directory watching and explicit filters, restoring cache invalidation when source files are created, changed, deleted, or renamed.
- **MCP call-graph freshness**: File changes now invalidate the workspace indexing marker so the next call-graph query refreshes the database. Deleted files are also removed from the active call-graph index.
- **Stale paths in persisted indexes**: Empty reverse-index entries are no longer serialized, preventing old target paths from remaining in the cache after imports are updated for a rename. In-memory cleanup remains deferred to preserve re-indexing safety.

### Tests

- Added regression coverage for real filesystem renames, call-graph refresh, persisted-index cleanup, and watcher filtering. Watcher tests use normalized paths, allow asynchronous event ordering, and include longer CI timeouts and Windows cleanup retries.

## v1.15.0

### Added

- **Community filters in the file graph**: The import-cluster legend is now interactive. Each cluster carries a checkbox and its file count, unticking one hides that cluster's files and every edge touching them, and a "Show all" button restores the full graph. Filtering is presentation only: it never feeds back into layout or graph diffing, so toggling a cluster off and on returns the same picture.

  <div align="center">
    <img src="media/clusters-folders-view.png" alt="Import clusters legend with per-cluster checkboxes, file counts and a Show all button" width="600"/>
    <p><em>Import clusters — folder-derived groups, each with its file count and a checkbox that filters the graph</em></p>
  </div>

- **Edge highlighting**: Clicking an edge focuses it — the edge and its immediate neighbourhood keep full opacity and gain stroke weight, everything else dims to a background. Edges also got a wider interaction target (24px) and keyboard focus, which makes a thin edge in a dense graph selectable at all.

  <div align="center">
    <img src="media/cluster-folder-selected-view.png" alt="File graph with one edge selected: its neighbourhood is emphasized while unrelated edges are dimmed" width="600"/>
    <p><em>Edge highlighting — the selected edge and the files it connects stay in front, the rest of the graph recedes</em></p>
  </div>

- **`communityKey` on node metadata**: `GraphNodeMetadata` now carries the domain a file belongs to as a string alongside the numeric `communityId`, and the MCP `GraphNodeMetadataSchema` accepts it. The numeric id depends on traversal order and changes between runs; the key does not, so a filter selection survives a re-index.

### Changed

- **`detectPathCommunities` returns identities, not just numbers**: The detector is now `detectPathCommunityAssignments`, returning `{ communityId, communityKey }` per file. `detectPathCommunities` remains as a thin wrapper returning the numeric map, so existing callers are unaffected.

### Fixed

- **Review Gate no longer penalises added files**: `review-pr` treated a file with no previous revision as unreadable, so every added file — a new test above all — was reported as a limitation, marked the whole review partial, and earned no credit for the coverage it brought. An added file has no prior contract to break and is now analysed as such; the limitation is reserved for a file that is genuinely deleted or unreadable.
- **Review Gate scores handled breaking changes as residual**: The breaking-change weight scaled with the number of changes regardless of what the diff did about them, so a refactor whose only consumer was updated in the same commit and covered by tests still scored HIGH. When every consumer found is updated in the diff or exercised by a test, the change now carries residual weight. On this repository's own community-filter branch that moved the gate from HIGH (75/100) to MEDIUM (20/100).

## v1.14.4

### Added

- **Configurable query LLM providers**: `graph-it query` can now pin Anthropic, OpenAI-compatible, or the opt-in local GitHub Copilot CLI provider through `GRAPH_IT_LLM_PROVIDER`. The Copilot CLI provider reuses an existing Copilot subscription without an API key.
- **Index freshness in MCP responses**: Every tool response now carries `metadata.indexedAt` and `metadata.stale`, so a caller can tell an empty result from one computed against an index that has not caught up with recent edits. A stale result stays usable: the file watcher has already invalidated the affected file.
- **Tool-selection eval harness**: `scripts/eval/dump-tools.mjs` snapshots a built server's `tools/list`, and `tests/evals/toolSelection.eval.test.ts` scores how often an LLM picks the right tool from a snapshot. Skipped unless `RUN_TOOL_EVAL=1`, and it asserts nothing about model output. `TOOL_EVAL_REPEAT=3` reports which cases answer differently between runs, which sets the floor below which a score difference carries no information; that floor is currently 3 of 26 cases.

### Fixed

- **Graph-context TOON output**: Preserved graph edges, removed the redundant seed section, and added bounded `standard` detail output with pagination support.
- **CLI output paths**: TOON and query output now use workspace-relative paths, reducing repeated machine-specific prefixes while keeping JSON paths absolute for scripts. Text query results now include `file:line` locations.
- **Review Gate consumer coverage**: A consumer's own test is now recognized as coverage, avoiding an incorrect unverified-consumer risk increase.
- **MCP tool contracts**: Removed the `format` parameter, which was advertised on 20 tool schemas but never read by any handler, and on `graph_context` only affected the pagination cursor hash. `response_format` (`json`, `markdown`, `toon`, default `toon`) is now the single output knob. Dead `?? "json"` fallbacks that contradicted the advertised default were removed from 25 handlers. A client that still sends `format` has it ignored rather than rejected, so behaviour is unchanged.
- **`find_unused_symbols` description**: Dropped a stale note claiming every export was reported as unused. Cross-file symbol resolution has been implemented for some time; the tool discriminates correctly.
- **MCP tool descriptions**: Rewritten in compact WHEN/WHY/RETURNS/LIMITS form, halving the context they occupy (29,200 to 14,561 characters) and stating each tool's real limits.
- **`set_workspace` no longer captures unrelated questions**: Its description opened with `USE THIS TOOL FIRST ... MUST be called before any other`, which led an LLM to answer questions about architecture, reverse dependencies, dead code and documentation by setting the workspace instead. It now states both facts that have to hold at once: it is the setup call that comes once at the start of a session, and it is never the reply to a question about code.
- **Overlapping graph tools name what separates them**: `get_symbol_graph` and `analyze_file_logic` now state the axis that divides them (outward across the file boundary versus inside the file), and `get_symbol_callers`, `get_symbol_dependents` and `query_call_graph` each lead with what distinguishes them for a "who calls X" question. These three remain ambiguous enough to flip between runs; the wording is an improvement, not a fix.
- **`QueryEngine` provider tests no longer depend on the machine**: The test asserting a heuristic fallback with no provider configured cleared only the API-key variables, not `GRAPH_IT_LLM_PROVIDER`, which pins a provider ahead of any key check, so it failed whenever a developer had that variable exported. Provider precedence is now covered by two tests that pin `anthropic` and `openai-compatible` against fake keys: both report availability from the key alone, so nothing depends on a binary being installed or on a network call.
- **Tool count**: Corrected to 27 in the package description, the bundled skill, and the architecture diagram.

## v1.14.3

### Added

- **Review Gate consumer analysis**: Review symbols now report whether consumers are updated, tested, or unverified. Unverified consumers increase the risk score, and emitted JavaScript imports resolve back to their TypeScript sources.
- **Persistent analysis caches**: Added CLI cache controls and persistence for reverse-index and call-graph data, validated against workspace paths and indexed files.
- **Graph-It-Live agent plugin**: Added portable manifests and skills for dependency analysis, dead-code detection, onboarding, and pull-request review across supported agent clients.

### Fixed

- **CLI workspace path handling**: Normalized workspace roots during cache and index validation, preventing equivalent paths from producing stale or invalid results.
- **CLI cursor persistence**: Preserved continuation cursors and cache state across commands and unchanged index rebuilds.

### Documentation

- Expanded installation guidance for the portable agent plugin and documented marketplace distribution for Claude and Codex.
- Added an Open VSX download badge to the README.

## v1.14.2

### Added

- **Unified graph context gateway**: Added `graph-it context`, the MCP tool `graphitlive_graph_context`, and the native VS Code tool `#graphContext`. One bounded, read-only response combines file dependencies, symbols, calls, tests, impact, paths, hubs, communities, local documentation, and rationale nodes.
- **Context retrieval modes**: Added `search`, `neighbors`, `path`, `impact`, `refactor`, and `overview` modes with scope and relation filters, entity resolution, shortest-path lookup, provenance, freshness, ambiguity reporting, and follow-up queries.
- **Token-bounded pagination**: Added JSON and TOON output, configurable depth and node limits, token budgets, and opaque continuation cursors bound to the request and index revision.
- **Native documentation indexing**: Local Markdown references and rationale comments can now participate in graph-context retrieval when they match the requested scope.

### Fixed

- **Workspace boundary enforcement**: Graph-context scopes, seeds, and path endpoints now use workspace-relative paths and reject requests that escape the configured workspace.
- **Retrieval consistency**: Scope filtering now runs before seed scoring and traversal, while federated reads remain read-only and preserve connected context, evidence, and index freshness.
- **CLI and MCP cancellation**: Context requests now align cancellation handling across the CLI, MCP server, and VS Code integration.
- **Call-graph traversal and communities**: Improved breadth-first call-graph queries and hardened community detection for larger and less-connected graphs.

### Documentation

- Added the unified graph-context architecture decision record, CLI reference coverage, and a reproducible local benchmark for retrieval quality, latency, freshness, and JSON/TOON size.

## v1.14.1

### Fixed

- **CLI `--format toon` silently fell back to JSON for several commands**: `extractArrayForToon` only scanned top-level object keys, missing arrays nested one level deeper or under unlisted key names. Affected: `check-dependencies` (`outgoing.dependencies` / `incoming.referencingFiles`), `explain` (`graph.nodes` / `graph.edges`), `check` (`unusedSymbols`), `cycles` (`confirmedCycles`). Added a nested-array fallback and extended the known-key list; each command now produces real TOON rows instead of pretty-printed JSON.

### Fixed — Breaking

- **MCP tool `query_natural_language` — `toon` field was JSON, not TOON**: The `outputFormat: 'toon'` branch (default) returned a JSON passthrough of the analyzer's compact payload under the `toon` field name, instead of a real TOON encoding. Fixed to produce a genuine TOON string (`# nodeCount=... edgeCount=... truncated=...` meta line + `nodes(...)` / `edges(...)` header+rows blocks). The field name `toon` is unchanged (see `docs/architecture/ADR-S2-01-toon-field-mcp-compat.md`); only its content changed.

  **Before**:
  ```json
  {"nodes":[{"id":"a","n":"funcA","t":"function","p":"src/a.ts","l":10,"r":1}],"edges":[{"src":"a","tgt":"b","rel":"CALLS"}],"nodeCount":1,"edgeCount":1,"truncated":false}
  ```

  **After**:
  ```
  # nodeCount=1 edgeCount=1 truncated=false
  nodes(id,n,t,p,l,r)
  [a,funcA,function,src/a.ts,10,1]
  edges(src,tgt,rel)
  [a,b,CALLS]
  ```

  A JSON-strict consumer of `result.toon` (e.g. `JSON.parse(result.toon)`) will now get an explicit parse error instead of silently succeeding on the wrong format. `meta.tokenEstimate` is now computed on the real TOON output. `MCP_TOOL_VERSION` bumped `1.0.0` → `1.1.0` as an informational signal (see `docs/architecture/TOON_FORMAT.md`).

## v1.14.0

### Fixed

- **Broken CLI on npm global install**: `npm install -g @magic5644/graph-it-live` produced a CLI that silently exited `0` with no output on every command (`--version`, `--help`, `scan`, etc.). Caused by the `bin/graph-it` wrapper's `require('../dist/graph-it.js')` indirection defeating the `require.main === module` entry-point guard in `src/cli/index.ts`. The npm `bin` field now points directly at `dist/graph-it.js`, matching the pattern already used by `graph-it install`. Users on v1.13.6 or earlier must reinstall manually (`npm install -g @magic5644/graph-it-live@latest`) since the broken CLI cannot run its own `update` command to fix itself.

### Documentation

- **CLI troubleshooting note**: Documented the broken-install recovery steps in `README.md` and `docs/CLI.md`.

## v1.13.6

### Changed

- **MCP server package v2**: Migrated the standalone MCP server from `@modelcontextprotocol/sdk` to `@modelcontextprotocol/server` v2 and updated the stdio transport imports accordingly.

### Fixed

- **CLI subcommand argument parsing**: Preserved command-specific flags for all CLI commands, including `wiki --output`, `query --depth`, `review-pr --base`, and `export --output`, even when global flags such as `--workspace` or `--format` appear before the command.
- **Per-command CLI help**: `graph-it <command> --help` now displays the command-specific help instead of the generic top-level help.
- **Responsive Star History chart**: Updated the README Star History section to use responsive light and dark image sources.

### Documentation

- **Expanded CLI reference**: Added missing reference sections for `path-in`, `check-dependencies`, `cycles`, `architecture`, and `export`.
- **Updated command help coverage**: Added dedicated CLI help text for `review-pr`, `query`, `wiki`, `stats`, and `export`.
- **CLI and MCP tool counts**: Aligned the documentation with the current split between 21 generic CLI tools and 26 MCP tools, including the first-class CLI commands that replace generic `tool` invocation.

### Maintenance

- **Repository-local generated files**: Removed the obsolete `skills-lock.json` file and ignored future `skills-lock.json` and `.graph-it/` outputs.

## v1.13.5

### Security

- **Canonical workspace confinement across MCP and VS Code LM tools**: Centralized lexical and symbolic-link-aware path validation, applied it to dead-code scopes, language resolvers, native LM tools, and editor navigation.
- **Relative public MCP paths**: MCP response formatting now converts workspace paths to relative values and redacts external absolute paths before producing JSON, Markdown, TOON, or structured responses.

### Fixed

- **Per-invocation crawl depth**: Dependency crawls no longer mutate shared Spider configuration, preventing concurrent requests from restoring or using another request's depth.
- **MCP and VS Code cancellation**: Timed-out MCP requests now cancel their worker operation, while native LM dependency crawls propagate VS Code cancellation tokens.
- **Webview lifecycle isolation**: Closing and reopening the graph view no longer destroys provider-wide analyzers, watchers, or workers; extension deactivation now awaits idempotent service disposal.

### Performance

- **Tree-sitter WASM memory release**: Call graph extraction and C#, Go, Java, Python, and Rust analysis now explicitly delete syntax trees after processing.
- **Bounded dependency usage analysis**: MCP usage verification is limited to eight concurrent operations while preserving edge order.
- **Stack-safe cycle detection**: Dependency cycle traversal now uses an iterative stack and handles graphs with at least 10,000 edges without recursive stack overflow.

### Maintenance

- **Dead-code scanner layer separation**: Moved reusable dead-code scanning into the analyzer layer so MCP and VS Code wrappers use their own injected Spider instances.

## v1.13.4

### Fixed

- **Release notes alignment for the 1.13.4 patch release**: Updated the changelog entry to reflect the latest security hardening and validation work included in this patch line.

### Maintenance

- **Patch release preparation**: Finalized the 1.13.4 release notes and kept the documentation consistent with the current release workflow and validation checks.

## v1.13.3

### Security

- **MCP wiki output confinement**: `graphitlive_generate_wiki` now accepts only workspace-relative output and scope paths, ignores caller-supplied workspace roots, and rejects paths that escape the configured workspace.
- **Symbolic-link path traversal protection**: MCP file-path validation now resolves existing symbolic links before checking workspace containment, preventing links inside a workspace from reaching files outside it.
- **Safe HTML graph export data**: JSON embedded in exported HTML graph `<script>` elements now escapes HTML-significant characters and Unicode line separators, preventing injected project metadata from terminating the script context.

### Fixed

- **Release validation pinned to one revision**: Selective publishing resolves the chosen branch or tag to an immutable commit SHA. Validation and publishing now use that same revision, avoiding release artifacts built from a moving ref.
- **VSIX pre-publish validation**: Marketplace and Open VSX release jobs now fail if the package contains source maps or fewer than the eight required WASM assets.

### Maintenance

- **Dependency security updates**: Updated transitive dependencies including `@hono/node-server`, `fast-uri`, `hono`, and `linkify-it`; pinned `@hono/node-server` to 2.0.10 through npm overrides.
- **Review Gate workflow cleanup**: Removed the redundant `cli-version` setting so the Review Gate uses its default CLI resolution.

## v1.13.2

### Fixed

- **Consistent file-path sorting in review gate output**: File paths are now sorted with `localeCompare` instead of the default byte-order comparison, ensuring stable, locale-aware ordering across platforms.
- **Review gate markdown header label**: Renamed the sticky comment header from "Graph-It Review Risk Gate" to "Graph-It Review Gate" for consistency with the action name.

### Refactored

- **PR comment upsert in the review gate Action**: Replaced `getCommentUpsert` with a dedicated `upsertReviewComment` helper for clearer intent and better testability.

### Maintenance

- **Dependency updates**: Updated `react` and `react-dom` to 19.2.8, and `happy-dom` to 20.11.1.

## v1.13.1

### Fixed

- **Community and cluster metadata preserved after graph updates**: Expanding nodes, expanding all nodes, and finding referencing files now retain community IDs and colours. The extension recomputes metadata from the complete known-and-new node set, and the webview merges that metadata on each live update.
- **Community legend no longer overlaps circular-dependency status**: The legend and cycle badge now share a bottom-right stack in the React Flow view.
- **Referencing-file node identity normalization**: `findReferencingFiles` now normalizes node IDs and receives the existing graph nodes, keeping metadata and lookup results consistent across platforms.
- **Python import verification tests**: Updated Python parser test expectations to reflect the current import-verification behaviour.

### Maintenance

- **Dependency updates**: Updated `body-parser` and related dependencies, `happy-dom`, and `typescript-eslint`.

## v1.13.0

### Added
- Graph-It Review Gate: deterministic local Git-diff review through analyzer, CLI (`review-pr`), and read-only MCP (`graphitlive_review_pr`) with explicit signature, dependent, cycle, unused-export, and conventional test-candidate score factors.
- Composite PR Action with sanitized sticky comments, GitHub REST response validation, partial-analysis limitations, and optional `high`/`critical` failure threshold.
- Validated and URI-encoded workspace-relative VS Code review deep links focused on the existing Cytoscape call graph; no link is emitted without a valid risky symbol target.
- External Review Gate distribution: the composite Action installs the published `@magic5644/graph-it-live` CLI in an isolated temporary prefix rather than building the consumer checkout. It defaults to npm `latest`, supports optional `cli-version` pinning, exposes the resolved CLI version, and rejects versions below `1.13.0`.

### Release notes
- Publishing npm `1.13.0`, verifying public `npx`, and creating the immutable `v1.13.0` Action tag are manual post-merge release tasks; this change does not publish or tag.

## v1.12.0

### Added

- **Session token statistics for MCP and CLI**: Added the `get_session_stats` MCP tool and `graph-it stats` CLI command. Both report current-session and persisted history for TOON encoding size versus the JSON equivalent, grouped by tool and source.
- **Clear token accounting**: JSON/TOON values use the documented `chars/4` encoding estimate. Provider-reported LLM usage is tracked separately and is never added to those estimates. CLI sessions record Anthropic and OpenAI-compatible usage; MCP reports zero LLM calls because synthesis is delegated to the calling client.
- **Persisted session history**: CLI and MCP statistics snapshots are saved locally and safely tolerate missing or corrupted history files.
- **Reproducible local-analysis corpus**: Added `npm run test:context-economy`. It runs architecture, codemap, impact, and call-graph analysis without Anthropic/OpenAI credentials; stores raw JSON and TOON results; reports bytes, characters, `chars/4` estimates, and validates `llmUsage.calls = 0` and `llmUsage.tokensUsed = 0`.
- **TOON statistics benchmark**: Added a Vitest benchmark for session-statistics JSON/TOON encoding.

### Fixed

- **CLI architecture arguments and large output**: Preserved raw `architecture` command arguments such as `--maxFiles`, and replaced forced process exit after output writes so large CLI responses are fully flushed.

### Packaging

- **Smaller VSIX package**: Excluded local analysis databases, token-statistics data, generated wikis, test results, editor metadata, and esbuild metafiles. The package retains the runtime bundles, eight required WASM files, query files, and required `web-tree-sitter` JavaScript files. Removed a redundant packaged copy of the core Tree-sitter WASM file.

### Documentation

- **Local-analysis and context-efficiency guidance**: Documented how AST/Tree-sitter analysis, targeted CLI/MCP results, and TOON output reduce LLM context requirements. Added the reproducible measurement protocol and its limits to the README, CLI reference, and TOON format documentation.

## v1.11.0

### Added

- **TypeScript type-only import handling setting**: Added `graph-it-live.ignoreTypeImports` to optionally ignore TypeScript `import type` and type-only export relations in dependency analysis.

### Fixed

- **Inside-braces type imports**: Correct handling of inline type specifiers in mixed imports (e.g. `import { type A, B } from "..."`) when `ignoreTypeImports` is enabled.

### External contribution

- Thanks to **Óscar Grimal Torres** for the implementation and fixes around TypeScript type-only imports.

### Added — Path-based community detection (F4)

- **`PathCommunityDetector`**: Replaces Louvain algorithm. Groups files by first non-umbrella subdirectory (e.g. `src/analyzer/Spider.ts` → community `analyzer`). Umbrella dirs skipped: `src`, `tests`, `test`, `lib`, `app`, `packages`, `dist`, `out`.
- **`Spider.workspaceRoot` getter**: Exposes `config.rootDir` for downstream consumers. Threaded from `Spider` → `GraphViewService` → `computeNodeMetadata` → `detectPathCommunities`.
- **Community legend in webview**: Header "Import clusters", subtitle "Groups of closely connected files". `buildCommunityLegend` uses `path.relative(workspaceRoot, filePath)` for correct labels on scoped exports.

### Added — HTML vis.js export

- **`graph-it export --format html` / REPL `/export`**: Exports an interactive vis.js graph. Toolbar with Fit / Physics / Reset buttons. Physics disabled after stabilization so nodes stay when dragged. Community legend overlay (bottom-left) with domain names and palette colors.
- **REPL `/export` command**: Standalone (no `--format html` needed). Optional `--output <path>` / `-o <path>` flag. Respects `/path` workspace narrowing as default scope; falls back to `state.lastFile` → `state.workspaceRoot` → full workspace.

### Added — MCP `crawl_dependency_graph`

- **`hubScore` + `communityId` on each node**: `crawl_dependency_graph` now populates both fields using the same `PathCommunityDetector` logic as the VS Code extension and CLI. All three surfaces are aligned.

### Fixed

- **Community label showed workspace dir instead of functional domain**: Shallow files reduced `workspacePrefixLen` cap incorrectly — fixed with `path.relative(workspaceRoot)` in `buildCommunityLegend`.
- **`normalizePath` applied to `outputPath`**: Cross-platform path compliance (Règle 03).
- **Windows CI path assertions in `ExportHtmlCommand` tests**: Test comparisons now use `normalizePath` to handle Windows separators.

## v1.10.0

### Added — graph-it wiki

- **`graph-it wiki` CLI command**: Generates a navigable Markdown wiki from the call graph. Flags: `--scope <dir>`, `--exclude <pattern>` (repeatable), `--output <dir>` (default `wiki/`), `--top <N>`, `--format markdown|json|toon`.
- **`/wiki` REPL slash command**: Interactive wiki generation inside `graph-it repl`.
- **MCP tool `graphitlive_generate_wiki`**: Zod-validated tool for LLM clients (Copilot, Claude, Cursor). Returns relative paths and scopeNote.
- **WikiGenerator** (`analyzer/wiki/`): Reads call graph SQLite index, applies scope/exclude filters, builds per-file articles with hub scores and Mermaid diagrams.
- **DiagramBuilder**: Four diagram types — *External calls* (up to 50 nodes, deduplicated), *Called by* (all files), *Architecture overview* (index, top hubs), *Control flow* per function. All self-loop-free.
- **ControlFlowAnalyzer**: TypeScript AST analysis via `ts.createSourceFile` — `flowchart TD` for every exported function with complexity ≥ 2. Covers if/else, switch/case, try/catch, loops.
- **Scope filtering**: Auto-excludes `tests/`, `dist/`, `*.test.ts` etc. by default. Scope note rendered inline in index as `> ℹ️` blockquote.
- **Restriction transparency**: Truncation limits documented as `> ⚠️` blockquotes directly in generated articles.

### Added — graph-it query

- **QueryEngine** (`analyzer/`): BFS multi-seeds over the call graph SQLite index, FTS5 full-text search, TOON output support. Heuristic fallback when no LLM key is configured.
- **LLM client layer**: `AnthropicLlmClient` (ANTHROPIC_API_KEY → `claude-haiku-4-5`) and `OpenAiCompatibleLlmClient` (OPENAI_API_KEY + OPENAI_BASE_URL + OPENAI_MODEL). Automatic selection at runtime; stderr warning when falling back to heuristic mode.
- **MCP tool `query_natural_language`** (`mcp/`): Zod-validated tool exposing natural language queries over the call graph. Returns a TOON subgraph. Available as `#graphQuery` in Copilot Agent mode.
- **CLI command `graph-it query "<question>"`** (`cli/`): Top-level command with `--depth` and `--format` flags. Supports `json`, `toon`, and `text` output formats.
- **REPL `/query` slash command**: Natural language query available interactively inside the `graph-it repl` session.

### Fixed

- **`--format` flag ignored on `query` command**: Top-level CLI argument parser was consuming `--format` before the `query` sub-command handler could read it. Flag now correctly forwarded.
- **`/query` absent from REPL help display**: `SLASH_COMMANDS` visual table did not include `/query`; entry added.
- **`parseQuestion` returning only first word**: Function was splitting on whitespace and returning `tokens[0]`; now joins all positional arguments as the full question string.

## v1.9.8

### Bug Fixes

- **CLI crashes with timeout on large files (issue #114)**: `FileReader.readFile()` started the 30 s timeout timer before calling `fs.stat()`. On I/O-saturated systems (many concurrent file reads during indexing), the timer fired while `stat` was still pending, producing an unhandled promise rejection that Node.js 15+ converts to a process crash. Observed on 19 MB Prisma-generated `.graphql` schemas (`fullPrisma.graphql`). Fixed by running `fs.stat()` first so oversized files throw `FILE_TOO_LARGE` immediately without touching the timer, and by adding `clearTimeout()` on all exit paths to prevent dangling rejections. `SpiderDependencyAnalyzer` now catches `FILE_TOO_LARGE` and `TIMEOUT` and skips the file (returns empty dependencies with a warning) instead of rethrowing, so the CLI continues indexing rather than crashing.

### Testing

- **FileReader timeout regression**: Added test verifying `FILE_TOO_LARGE` fires before the timeout even when fake timers advance past the deadline, and a test confirming successful reads do not leave dangling timers.
- **SpiderDependencyAnalyzer skip behaviour**: New test file covering `FILE_TOO_LARGE` → skip (return `[]`), `TIMEOUT` → skip, and other errors → rethrow.

## v1.9.7

### Bug Fixes

- **Reverse index always reported disabled in standalone MCP server (issue #106)**: `get_index_status` was calling `spider.hasReverseIndex()` (checks if entries exist) to report `reverseIndexEnabled`, so the field read `false` whenever the index was enabled but not yet populated — during warmup, after `rebuild_index` clears the cache, or when the MCP server first starts. Added `Spider.isReverseIndexEnabled()` which checks the configuration state rather than data presence, and updated both `get_index_status` and `invalidate_files` to use it. The standalone `graph-it serve` MCP server already enabled reverse indexing via `.withReverseIndex(true)`; this fix makes the status reporting reflect that correctly.
- **`invalidate_files` `reverseIndexUpdated` field used wrong check**: Same `hasReverseIndex()` vs `isReverseIndexEnabled()` confusion — an enabled-but-empty index would report `reverseIndexUpdated: false` after invalidation. Fixed to match the semantics of `get_index_status`.
- **Graph view path normalization in cycle detection and edge traversal**: `graphUtils.ts` was comparing edge sources/targets with raw path strings instead of normalized paths, causing missed matches on Windows or case-insensitive filesystems. All comparisons and set insertions now use `normalizePath()`, fixing incorrect cycle detection and broken graph expansion.
- **`AstWorkerHost` logs false error on clean shutdown**: `Worker.terminate()` (Node.js worker_threads) always exits with code 1 by design. The `exit` event handler was logging this as an error unconditionally, producing spurious `AstWorker exited with code 1` messages at the end of every MCP test run. Added an `isStopping` flag set before `terminate()` so intentional shutdown is silently ignored; genuine unexpected exits still log the error.

### Features

- **`Graph-It-Live: Set Workspace Folder` command**: New VS Code command (`graph-it-live.setWorkspace`) available from the Command Palette. In multi-root workspaces, shows a QuickPick of all open workspace folders and immediately restarts the MCP server against the selected folder (the MCP server process receives the new `WORKSPACE_ROOT` env var). A reload prompt is shown since the graph view Spider is initialized at extension startup and requires a window reload for a full root switch.
- **Auto-recover MCP server on workspace folder changes**: The extension now listens to `onDidChangeWorkspaceFolders`. When the currently analyzed folder is removed from the workspace, the MCP server automatically switches to the first remaining folder. When VS Code opens its first folder with no MCP provider running yet, the provider is registered automatically.

### Refactoring

- **Parser and analyzer initialization optimisation**: Consolidated WASM parser initialisation across Python, Rust, and WASM parser factory. Moved `this.initialized = true` into the `finally` block to ensure the flag is set even when parsing fails, preventing redundant re-initialisation attempts. Reduced boilerplate in `PythonParser`, `RustParser`, `PythonSymbolAnalyzer`, `RustSymbolAnalyzer`, and `WasmParserFactory`.
- **Shared utility cleanup**: Removed redundant `path.resolve` calls in `PathResolver`, `logger.ts`, `toon.ts`, `CytoscapeTheme.ts`, and `ServiceContainer.ts` where the path was already absolute or resolved upstream.

### Maintenance

- **Dependency updates**: Updated `@inquirer/core` (^11.2.0 → ^11.2.1), `@inquirer/prompts` (^8.5.0 → ^8.5.2), `@vitest/coverage-v8` (^4.1.7 → ^4.1.8), `@vitest/ui` (^4.1.7 → ^4.1.8), `eslint` (^10.4.0 → ^10.4.1), and `vitest` (^4.1.7 → ^4.1.8).
- **`tmp` package update**: Updated `tmp` to version 0.2.7 for improved stability.

### Testing

- **Reverse index status regression guards**: Added `Spider.isReverseIndexEnabled()` lifecycle tests covering enabled-before-indexing, `clearCache()` does not disable, `disableReverseIndex()`, and `updateConfig({ enableReverseIndex })` transitions. MCP workspace tool tests cover the enabled-but-empty edge case for both `get_index_status` and `invalidate_files`, and a rebuild cycle test verifying stats are non-zero after clear+rebuild.
- **`McpServerProvider` unit tests**: New test file covering `workspaceRoot` getter, `updateWorkspaceFolder` no-op on same path, folder update propagation, and `onDidChangeMcpServerDefinitions` event firing.
- **Reverse index init contract tests**: Tests added to `McpWorker.test.ts` and `cli/runtime.test.ts` documenting that both entry points build Spider with `.withReverseIndex(true)`, and that `isReverseIndexEnabled()` returns `true` before any indexing while `hasReverseIndex()` remains `false`.
- **`find_referencing_files` empty-index edge case**: Test verifying no crash and empty result when the reverse index has no entries for the queried target.
- **E2E command registration**: `graph-it-live.setWorkspace` is asserted present in VS Code's command registry via the toolbar commands E2E suite.
- **CLI `tool` command tests**: Added unit tests covering argument key normalisation (kebab-case, snake_case, camelCase inputs all resolve to the correct tool name).

## v1.9.6

### Bug Fixes

- **Windows file-watcher crash (short 8.3 paths)**: `fileWatcher.ts` now resolves the watch directory through `fs.realpathSync.native` before handing it to chokidar. On Windows, `os.tmpdir()` and paths derived from it can contain 8.3 short components (e.g. `RUNNER~1`); when chokidar registers with a short-name path while the OS fires `ReadDirectoryChangesW` events using the long-name path, libuv asserts and aborts the process. Resolving the real path keeps both sides consistent.
- **Duplicate file-save listener removed from `GraphProvider`**: The `onDidSaveTextDocument` subscription and `onFileSaved`/`_handleFileSave` methods have been removed from `GraphProvider`. Live-update handling is now consolidated in the service layer (`EditorEventsService`), eliminating a redundant listener that could trigger double refresh and hold references after disposal.
- **`SymbolViewService` intra-file caller path normalization**: `targetFilePath` for intra-file callers is now set to the normalized target path rather than the raw `callerFilePath`, fixing mismatches in symbol graph edges on case-insensitive or Windows filesystems.

### Enhancements

- **Graceful `McpWorkerHost` shutdown**: `dispose()` is now `async`. It sends a `shutdown` message to the worker and waits up to 5 seconds for a clean exit before falling back to `worker.terminate()`. This ensures chokidar file-watchers inside the worker are fully closed before callers proceed with cleanup (e.g. deleting watched directories in tests). All call sites in `mcpServer.ts` updated to `await dispose()`, including `SIGINT`/`SIGTERM` handlers.
- **`SpiderReferenceLookup` index-readiness awareness**: The lookup now accepts `isIndexReady` and `isIndexActive` callbacks. When the reverse index is ready, it is used authoritatively. When indexing is still in progress, results from the reverse index and the fallback file-system scan are merged (deduped by normalized path) to avoid returning incomplete sets during warm-up. Fallback cache keys are now normalized before storage, fixing cache misses on Windows.
- **`clearFallbackCache()` on file invalidation**: `Spider.invalidateFiles()` and `handleFileDeleted()` now call `referenceLookup.clearFallbackCache()`, keeping the fallback cache consistent after on-disk changes.
- **Multi-root workspace folder detection**: `graphProviderServiceContainer` now resolves the workspace root from the active editor's workspace folder first, falling back to the first workspace folder. This ensures the correct project root is used when multiple folders are open.
- **Root node always shows reverse-lookup toggle**: `buildGraph.ts` forces `hasParents = true` for the current root file node regardless of whether the reverse index has precomputed parent counts. On-demand referencing lookup via extension request still works even before full index precomputation.

### Performance

- **`SymbolNode` memoisation**: Wrapped `SymbolNode` with `React.memo` and a custom comparator that checks only visual/state fields (`label`, `fullPath`, `kind`, `category`, `line`, `isExported`, `isRoot`, `isExternal`, `hasChildren`, `isExpanded`, `selectedNodeId`, `nodeId`, `isHighlighted`, `isHighlightActive`). Callback props are intentionally excluded from comparison, preventing re-renders caused by new function references from parent components.

### Testing

- **`McpWorkerHost` dispose coverage**: Updated tests to handle the new `async dispose()` contract; added assertions for graceful-exit and force-terminate paths.
- **`buildGraph` root-node `hasParents` assertion**: New test verifying that the root node always receives `hasParents = true` independent of reverse-index state.
- **`SpiderReferenceLookup` merge path**: Extended `SpiderIndexing` tests to cover the index-ready vs. indexing-active branching and merged-dependency deduplication.

## v1.9.5

### Performance

- **Streaming file walker in IndexerWorker**: Replaced array-accumulating `collectAllSourceFiles()` with an async generator `walkSourceFilesAsync()`. Peak memory during background indexing is now O(1) instead of O(n) — no longer loads the full file list into memory before processing.
- **IndexerWorkerHost timeout**: Worker threads now auto-cancel after 10 minutes (`WorkerConfig.timeoutMs`, default 600 000 ms), preventing hung workers from holding memory indefinitely. Added `getPendingCount()` for observability.
- **Lazy `StatusBarItem` creation**: `BackgroundIndexingManager` no longer creates the VS Code status bar item at construction time. It is now initialised on first use, reducing startup allocation when background indexing is disabled.
- **`FileNode` memoisation**: Wrapped the React `FileNode` component with `React.memo` and a custom comparator that excludes callback props, eliminating unnecessary re-renders when only unrelated state changes.
- **Dagre layout debounce**: Layout recomputation in `useGraphData` is now debounced by 100 ms, coalescing rapid resize or data-change events and preventing redundant `getLayoutedElements` calls.
- **Parser regex compiled once**: `Parser.STRIP_COMMENTS_RE` is now a static class-level constant compiled once at class definition. The regex `lastIndex` is explicitly reset before each call to prevent state leak when the flag `g` is active.
- **CallGraphIndexer eviction API**: Added `getDatabaseSizeMB()`, `evictOldestFiles(n)`, and `checkAndEvict(maxSizeMB?)` to `CallGraphIndexer`. Allows automatic eviction of oldest indexed files when the sql.js in-memory database exceeds a configurable size threshold (default 256 MB).
- **ReverseIndex diagnostics**: Added `getEmptyMapCount()` to `ReverseIndex` for runtime observability of lazy-cleanup state.
- **Cross-platform path normalization hardening**: Removed dead `path.sep` branches in `McpWorker` helpers and CLI REPL. MCP scope validation now normalises both scope and root with `normalizePath(path.resolve(...))` before comparison, fixing false-positive path traversal rejections on Windows.
- **`getNormalizedFsPath` utility**: Added helper `getNormalizedFsPath(uri)` to `src/shared/path.ts` to centralise VS Code URI → normalised string conversion.

### Testing

- **Memory benchmark infrastructure**: New dedicated Vitest config (`vitest.memory.config.mts`) and runner script (`scripts/run-memory-bench.mjs`) for `vitest run`-based memory tests (separate from `vitest bench`).
- **`ReverseIndex` memory benchmarks**: 4 tests measuring heap bounds for 10K and 50K add/remove cycles, lazy cleanup behaviour, and cross-platform Windows path normalisation.
- **`CallGraphIndexer` memory benchmarks**: 5 tests measuring DB size growth (empty, 100 files/1K symbols, 500 files/10K symbols), eviction correctness (`evictOldestFiles`), and `checkAndEvict` threshold logic.
- **`npm run test:bench:memory`**: New script entry running the memory benchmark suite via `run-memory-bench.mjs`.

### Maintenance

- **`NoSummaryBenchmarkReporter`** (`scripts/noSummaryBenchmarkReporter.ts`): Extracted as a standalone file imported by `vitest.benchmark.config.mts`. Avoids `RangeError: Invalid string length` caused by TTY buffering on large benchmark result tables.

## v1.9.4

### Bug Fixes

- **CLI update on Windows (`spawnSync npm ENOENT`)**: Fixed `graph-it update` failing on Windows when `npm` is not directly resolvable. The updater now retries installation with `npm.cmd` after an `ENOENT` failure on `npm`, restoring self-update reliability on Windows shells.
- **CLI parse/analysis error silencing**: Prevented parse and analysis logs from polluting CLI stderr during workspace initialization and command execution. The CLI now switches to an in-memory collector while analysis runs and restores stderr logging afterward, keeping user-facing output clean.
- **WASM parser path resolution in CLI**: Fixed non-TypeScript language parsers (Python, Rust, Go, Java, C#) silently falling back to `process.cwd()` when locating `dist/wasm/*.wasm` files. `extensionPath` is now computed once from `__dirname` and forwarded consistently to `AstWorkerHost` and `SpiderBuilder`, restoring multi-language analysis when the CLI is invoked from any directory.

### Enhancements

- **New CLI error collector backend**: Added a dedicated silent logger backend (`ErrorCollectorBackend` / `ErrorCollectorLogger`) for CLI workflows, with bounded in-memory buffering, entry inspection, and clear/reset helpers for runtime control.
- **CLI startup update notification**: Added lightweight npm version checks at REPL startup and before regular command execution (excluding `install`/`update`). When a newer version exists, CLI prints a one-line hint (`graph-it update`). Checks are cached in `.graph-it/update-check.json` to avoid repeated network calls.

### Testing

- **Regression test for updater fallback**: Added CLI test coverage to validate the Windows fallback path (`npm` ➜ `npm.cmd`) when running `graph-it update`.
- **Error silencing coverage**: Added unit and E2E-style tests to verify that errors are collected silently (without stderr noise), and that enable/disable/peek/clear collection flows behave correctly.
- **REPL e2e test refactor**: Introduced `runWithRuntimeStub` helper to streamline REPL command execution in tests, replacing direct `run` calls for improved type safety and clarity.
- **Demo script**: Added `scripts/demo-silent-errors.mjs` to demonstrate clean CLI output while parse errors are collected in memory.

## v1.9.3

### Bug Fixes

- **Memory leak cleanup**: Fixed lingering timers and listeners in the graph webview and extension teardown path, including call graph save listeners, background indexing status timers, and Cytoscape post-layout resize timers.

## v1.9.2

### Features

- **Interactive CLI REPL entry path**: Running `graph-it` with no arguments in a TTY now enters an interactive REPL flow.

### Enhancements

- **REPL guidance and interaction improvements**:
  - Added contextual tips and persona tips in interactive flows
  - Improved slash-command command-palette UX
  - Added contextual follow-up prompts after command results
- **Session state enrichment**:
  - Added `recentFiles` (up to 5 entries)
  - Added `tipCounter`
- **Prompt/browser context improvements**:
  - Added a recent files section in prompt/browser UI
  - Added `/file` command context support

### Bug Fixes

- **SpiderSymbolService default option handling**: `excludeNodeModules` now defaults to `true` when the option is `undefined`.

### Maintenance

- **Dependency update**: Added runtime dependency `@inquirer/core`.
- **Typecheck workflow cleanup**: `check:types` now runs the clean path (`check:types:clean`) to avoid stale `out` artifacts.
- **TypeScript references cleanup**: Removed the `test.node` reference from project tsconfig references.

## v1.9.1

### Features

- **Workspace-wide dead code scanner (`scan_dead_code`)**: New MCP tool and CLI command that scans the entire workspace (or a scoped directory) for unused exported symbols. Surfaces functions, classes, variables, interfaces, and types that are exported but never imported anywhere in the project.
  - CLI: `graph-it check` with no argument triggers a full workspace scan; passing a directory path scopes the scan to that subtree
  - MCP tool: `graphitlive_scan_dead_code` — accepts optional `scopePath` (must be inside the workspace root, path traversal is blocked) and `maxFiles` (default 500, cap 10 000) to prevent OOM on large monorepos
  - Returns per-file entries with `unusedSymbols`, `unusedCount`, `relativePath`, plus workspace-level totals (`totalUnusedSymbols`, `filesWithDeadCode`, `scannedFiles`, `skippedFiles`, `analysisTimeMs`)
  - Symbols are categorised by kind: `function`, `class`, `variable`, `interface`, `type`, `other`
  - Security: `scopePath` is validated against the workspace root via `validateScopePath()` to prevent path traversal (CWE-22)

- **CLI documentation included in npm package**: `docs/CLI.md` is now bundled with the `@magic5644/graph-it-live` npm package, making the full command reference available offline after installation.

## v1.9.0

### Features

- **Language support — C#, Go, Java** (preview): File-level dependency graph (L1) and call graph (L2) analysis now covers C#, Go, and Java in addition to TypeScript, JavaScript, Python, and Rust.

- **Standalone CLI (`graph-it`)**: Graph-It-Live is now available as a standalone npm package (`@magic5644/graph-it-live`) — no VS Code required. After `npm install -g @magic5644/graph-it-live`, the `graph-it` binary is available on your PATH.
  - Commands: `scan`, `summary [file]`, `trace <file#Symbol>`, `explain <file>`, `path <file>`, `check <file>`, `serve`, `tool <mcp-tool>`, `install`
  - Output formats: `text`, `json`, `toon`, `markdown`, `mermaid` (mermaid available for `trace` and `path`)
  - `--workspace / -w` flag to specify workspace root; auto-detected by default
  - `graph-it serve` launches the MCP stdio server as a standalone process for Claude, Cursor, Windsurf, and other MCP clients
  - `graph-it tool <name>` exposes all 21 MCP tools directly from the terminal
  - `graph-it install` opt-in helper to symlink the binary into your system PATH
  - Build: `npm run build:cli` — produces `dist/graph-it.js`
  - E2E test script: `scripts/test-cli-e2e.sh`
  - Published via `scripts/publish-npm.sh <version>`

## v1.8.0

### Enhancements

- **Native LM Tools — 10 → 20 tools, full MCP parity**: The native VS Code Language Model Tools surface now covers all 20 analysis tools (vs 21 MCP tools — only `set_workspace` is MCP-only). All support `#` reference in Copilot Agent mode. Added in two batches:
  - *Batch 1 (7 tools):* `#graphExpand`, `#graphVerifyUsage`, `#graphInvalidate`, `#graphRebuildIndex`, `#graphDependents`, `#graphTrace`, `#graphFileLogic`
  - *Batch 2 (3 tools):* `#graphResolve` (resolve module specifier → absolute path), `#graphBreaking` (breaking change detection between old/new file content), `#graphCallGraph` (BFS callers/callees via the SQLite call graph index)

### Bug Fixes

- **Extension logger — object serialization**: Fixed `formatArgs()` producing the meaningless `[object Object]` string when a non-serialisable object was passed as a log argument (e.g. a circular-reference object that throws in `JSON.stringify`). The fallback now uses `Object.prototype.toString.call(arg)` which returns a descriptive tag like `[object Array]`, `[object Map]`, `[object MyClass]`, etc. without any type assertions.

## v1.7.5

### Bug Fixes

- **Memory leak in Call Graph live-refresh listener**: Each invocation of "Show Call Graph" was pushing the save listener (`onDidSaveTextDocument`) into `context.subscriptions` without ever removing the previous entry. After repeated use, the subscriptions array accumulated stale disposed references. The listener is now managed exclusively through its own `dispose()` call — no accumulation occurs between sessions.
- **Memory leak in sidebar message listener**: The `IDisposable` returned by `webviewView.webview.onDidReceiveMessage()` was discarded instead of being tracked. It is now captured and explicitly disposed when the webview is closed, preventing a dangling listener if the sidebar panel is closed and reopened.

## v1.7.4

### Bug Fixes

- **Call Graph — nodes intermittently impossible to move**: Fixed a regression where all graph nodes became non-draggable after certain interactions. Three root causes were resolved:
  - **Loading overlay blocking mouse events**: The semi-transparent `isLoading` overlay (`position: absolute; inset: 0`) captured all pointer events when `layoutstop` never fired (e.g. rapid consecutive `showCallGraph` messages, or component teardown mid-layout). Added a **15-second safety timeout** that guarantees the overlay is dismissed and interaction is restored even if the fcose layout callback is lost.
  - **Duplicate layout timers**: Multiple rapid `showCallGraph` messages could queue several deferred `layout.run()` calls running simultaneously. Now each new graph update cancels any pending layout timer before scheduling its own, preventing race conditions in the loading state machine.
  - **Compound nodes `ungrabify()` override**: `cy.nodes(":parent").ungrabify()` was called on every graph update, re-locking all file/folder group nodes despite `cy.autoungrabify(false)` being set at init time to ensure all nodes are always draggable. Removed the `ungrabify()` call — users can now freely drag both individual symbol nodes and entire file/folder compound groups.

## v1.7.3

### Enhancements

- **Symbol View — Incoming dependencies**: The "← called by" section now shows **external callers** (symbols from other files that call into the current file). Previously only intra-file callers were displayed. `SymbolViewService` now analyses all referencing files and collects symbol-level incoming edges
- **Symbol View — Cross-file callers via Call Graph**: When the call graph SQLite database is indexed, external callers discovered by tree-sitter analysis are merged into the symbol view's "← called by" section — providing broader coverage than Spider-only import analysis. Results are deduplicated against Spider-based incoming dependencies
- **Symbol View — Intra-file call enrichment**: AST-based call edges (from `LspCallHierarchyAnalyzer`) and cycle detection data are now merged into the symbol tree, providing richer "→ calls" / "← called by" annotations even for internal symbols
- **Simultaneous indexation**: Call graph pre-indexing now starts immediately alongside the reverse index on activation, removing the previous 2-second stagger. Both indexers are independent (different parsers, no shared resources), resulting in faster overall startup
- **MCP tool: `graphitlive_query_call_graph`** (tool #21): New cross-file call graph query tool for AI/LLM agents. Query callers and callees of any symbol via BFS traversal on the sql.js SQLite call graph database. Features:
  - Configurable direction (`callers`, `callees`, `both`) and depth (1–10)
  - Filter by relation type (`CALLS`, `INHERITS`, `IMPLEMENTS`, `USES`)
  - Lazy-initializes the call graph DB in the MCP worker on first invocation (transparent to users)
  - Cycle detection and cross-file edge resolution
  - Returns structured results with source/target file paths, line numbers, and relation metadata

### Bug Fixes

- **Duplicate symbols for overloads / merged declarations**: `SymbolAnalyzer.extractExportedSymbols()` and `getExportedSymbols()` iterated all declarations from `ts-morph.getExportedDeclarations()`, producing duplicate `SymbolInfo` entries for function overloads and merged interfaces. Now only the first declaration per name is used
- **Duplicate tree nodes in Symbol View**: `AtomicSymbolGraph` tree builder could push the same `TreeNode` into `rootNodes` or `children` multiple times when duplicate symbol IDs existed. Added a `placedNodes` Set guard
- **containerName double-qualification**: `convertSpiderToLspFormat()` used the symbol's own name as `containerName` for child symbols, causing `generateSymbolId()` to produce double-qualified IDs like `path:MyClass.calculate.MyClass.calculate`. Fixed by always setting `containerName: undefined` since Spider already provides fully-qualified names
- **False-positive incoming callers for same-name methods**: When a file had both a top-level exported function and a class method with the same name (e.g. `export function run()` and `Worker.run()`), calls to the method were incorrectly attributed to the function. Fixed by excluding `method`-type nodes in the call graph SQL query and validating caller targets against the actual exported symbol set

### Refactoring

- **Shared converters module**: Extracted `convertSpiderToLspFormat()` from `src/mcp/shared/helpers.ts` into `src/shared/converters.ts` so it can be reused by both the MCP layer and the extension layer without cross-boundary imports

### Testing

- 1536 unit tests + 90 E2E tests passing across 137 test files
- New tests: symbol dedup for overloads, merged interfaces, containerName regression, incoming dependencies collection, error resilience for referencing file analysis, call graph enrichment (merge, dedup, not-indexed skip, error handling, exported-only filtering, method name collision false-positive rejection, valid export retention despite collision), ICallGraphQueryService contract tests, QueryCallGraphParamsSchema validation (direction, depth bounds, relation type filters, path traversal), MCP call graph tool execution (symbol lookup, BFS callers/callees, direction/depth defaults, relation type filtering, metadata)

## v1.7.2

### Performance

- **Call Graph indexer optimizations**: Compiled tree-sitter Query objects are now cached per language across files, batch size increased to 12, and multi-file indexing uses SQLite transactions — reducing full-workspace indexing time significantly
- **Call Graph BFS queries**: Frontier queries use batched `IN (...)` clauses instead of per-node queries
- **Call Graph DB persistence**: The SQLite database is exported to disk (`globalStorageUri`) between sessions and restored on next activation, avoiding full re-index on extension restart. Schema versioning via `metadata` table ensures stale DBs are discarded automatically
- **Remove experimental LSP call hierarchy**: Removed the `enableCallHierarchy` and `callHierarchyMaxFileSize` settings along with the slow LSP-based enrichment path (~60 s latency). Symbol drill-down now uses fast AST-only analysis
  - Deleted `LspCallHierarchyService` (800+ lines of sequential VS Code LSP roundtrips)
  - Simplified `SymbolViewService` from 723 → 149 lines (pure AST pipeline)
  - Removed progress indicator UI (no longer needed — analysis is fast)
  - Removed cursor-position listener that only existed for LSP refresh

### Bug Fixes

- **Call Graph incoming edges lost on re-index**: Fixed `indexFile()` deleting incoming edges from other files during re-indexation. The DELETE was bidirectional (`OR target_id IN (...)`) — now only outgoing edges are removed, and dangling incoming edges for renamed/removed symbols are cleaned up separately
- **Call Graph false-positive cross-file edges**: Fixed member/method access calls (`Object.keys()`, `Math.round()`, `array.sort()`, etc.) being resolved to unrelated symbols in other files. Member expression `@call` captures are now excluded from cross-file `@@external:` stub creation — only direct function calls (`foo()`) create cross-file edges
- **Call Graph refresh button**: The toolbar refresh button now triggers a full call graph reindex when in call graph view mode, instead of being a no-op
- **Symbol drill-down freezing**: Fixed drill-down views freezing when background indexing interfered with in-flight LSP analysis
- **Symbol graph cache placement**: Fixed cache storing results after the stale check instead of before, causing repeated slow analysis
- **SpiderReferenceLookup cache**: Fixed stale cache entries causing incorrect reverse dependency results
- **Spider invalidation**: Fixed file invalidation not propagating correctly through the dependency chain
- **Editor cursor guards**: Fixed three missing null-checks in `EditorEventsService` that could throw on rapid editor switching
- **AtomicSymbolGraph stability**: Fixed `useMemo` null assertions and callback-in-dependencies patterns causing re-render cascades

### Maintenance

- **Removed unused dependencies**: Cleaned up stale packages from `package.json`
- **Testing**: 1500 unit tests + 90 E2E tests passing across 135 test files

## v1.7.1

### Bug Fixes

- **Remove redundant files from package**: Fixed issue where `dist/queries/*.scm` and `dist/wasm/*.wasm` were included twice in the VSIX package, causing bloat and potential confusion about canonical runtime asset locations. Now only the intended single copy in `dist/wasm/` is included.

## v1.7.0

### New Features

- **Live Call Graph** (`graph-it-live.showCallGraph`): Visualize intra-project symbol call relationships in a Cytoscape.js panel backed by an in-memory sql.js SQLite database
  - **Tree-sitter AST extraction**: Scans TypeScript, Python, and Rust files using WASM tree-sitter with language-specific `.scm` query files
  - **Neighbourhood queries**: BFS expansion around a root symbol with configurable depth (1–5)
  - **Cycle detection**: Identifies recursive / mutual-recursion edges, displayed with `#ff4d4d` dashed styling
  - **Compound node layout**: Symbols grouped by folder with `cytoscape-fcose` layout
  - **Theme-aware colours**: Detects VS Code dark/light/high-contrast themes via `MutationObserver` and adapts node & edge colours dynamically
  - **Call order edges**: Numbered CALLS edges showing invocation order within each caller
  - **Full folder paths**: Compound (folder) nodes display full relative paths for disambiguation
  - **Live refresh**: On file save, re-extracts the changed file and re-queries the neighbourhood (500 ms debounce)
  - **Filter legend**: Toggle visibility by symbol type (function, class, variable) and folder, plus edge-colour legend
  - **Sidebar integration**: Renders inside the main Graph-It-Live sidebar panel (shared webview with dependency graph)

  <div align="center">
    <img src="media/call-graph-view-example.png" alt="Live call graph view" width="600"/>
    <p><em>Live Call Graph — symbol call relationships with cycle detection and folder grouping</em></p>
  </div>

- **Symbol-Level Drill-Down & Call Hierarchy**: Visualize function-to-function and class-to-class dependencies within files
  - **LSP-Powered Analysis**: Uses VS Code's Language Server Protocol for accurate call hierarchy detection
  - **Multi-Language Support**: TypeScript, JavaScript, Python (via Pylance), and Rust (via rust-analyzer)
  - **Color-Coded Symbols**:
    - Classes: Deep purple (#9966CC)
    - Functions/Methods: Vibrant blue (#4A9EFF)
    - Variables/Constants: Amber (#FFA500)
  - **Edge Differentiation**:
    - Solid arrows for function calls
    - Dashed arrows for references
    - Cycle badges for recursive calls
  - **Breadcrumb Navigation**: `Project > folder > filename.ts` with one-click return to file view
  - **Interactive Exploration**:
    - Double-click file nodes to drill down
    - Click symbol nodes to jump to definition
    - Hierarchical layout shows top-down call flow
  - **Graceful Degradation**: Clear error messages when LSP unavailable or file type unsupported

  <div align="center">
    <img src="media/symbol-view-colored-nodes.png" alt="Symbol drill-down view" width="600"/>
    <p><em>New symbol-level view shows function calls, class methods, and variable usage</em></p>
  </div>

- **MCP Codemap Tool** (`graphitlive_generate_codemap`): New MCP tool that generates structured code maps for AI/LLM context
  - Produces Markdown-formatted architecture, backend, data, and frontend maps
  - Token-efficient format optimised for LLM consumption
  - Integrates with the existing 19-tool MCP server (now 20 tools)

### Enhancements

- **ViewMode extension**: Added `callgraph` to the `ViewMode` type, enabling toolbar buttons to react to the active view (file, list, symbol, or callgraph)
- **Toolbar navigation**: Toolbar buttons moved to the `navigation` group with `when` clauses gated on `graph-it-live.viewMode`
- **Visual Polish**:
  - Updated symbol color scheme to match FR-010 specification
  - Enhanced cycle detection with prominent error-colored badges
  - Improved edge styling for better relationship differentiation

### Bug Fixes

- **Fixed viewMode context key** not updating to `callgraph` when switching to the Live Call Graph view
- **Fixed MCP worker auto-recovery**: Worker now restarts automatically after crash without requiring extension reload

### Architecture

- **WASM Parser Migration**: Replaced native tree-sitter binaries with WebAssembly (WASM) parsers
  - **Removed native dependencies**: `tree-sitter`, `tree-sitter-python`, `tree-sitter-rust` (native binaries)
  - **Added WASM dependencies**: `web-tree-sitter` (official WASM port), `tree-sitter-wasms` (pre-compiled language grammars)
  - ✅ No native compilation required during installation (no Python, C++ compiler, etc.)
  - ✅ Eliminates code signature verification issues in restrictive environments (e.g. Antigravity)
  - ✅ Cross-platform reliability: identical behavior on Windows, Linux, and macOS
  - ✅ Enhanced security: pure JavaScript + WASM (no native `.node` binaries)
  - ✅ Reduced package size: WASM files ~2-3 MB vs native binaries
  - ✅ Removed `.npmrc` `legacy-peer-deps` workaround (no longer needed)
  - **WasmParserFactory**: New singleton factory managing async WASM initialization and parser caching
  - **WASM files**: bundled in `dist/wasm/` (`tree-sitter.wasm`, `tree-sitter-python.wasm`, `tree-sitter-rust.wasm`)
  - **Unit tests**: use mocked parsers (WASM not compatible with Node.js); E2E tests validate with real WASM

### Code Quality

- **Error handling**: Replaced all `String(err)` patterns with safe `errorMessage()` helper that avoids `[object Object]` output
- **Promise safety**: Fixed promise-in-boolean-conditional patterns (`if (promise)` → `if (promise !== null)`)
- **Input validation**: Added path validation on `callGraphOpenFile` handler (defence-in-depth)
- **TypeScript strictness**: Removed unnecessary non-null assertions (`!`) and type assertions

### Infrastructure

- **Security**: Zero security issues (Snyk code scan verified)
- **Code Quality**: Clean SonarQube analysis (0 code smells)
- **Testing**: 1489 unit tests + 90 E2E tests passing across 135 test files
- **Package Integrity**: Verified zero .map files in production build

## v1.6.2

### Bug Fixes

- **Fixed extension activation failure on Windows**: Resolved "Cannot find module 'tree-sitter'" and "No native build was found for platform=win32" errors
  - **Root cause**: Version 1.6.1 introduced `tree-sitter@0.25.0` which lacks prebuilt binaries for Electron/VS Code runtime
  - **Solution**: Reverted to `tree-sitter@0.22.4` which provides prebuilt binaries for all platforms including Windows

## v1.6.1

### Dependencies

- **Upgraded tree-sitter-python** to 0.25.0 for improved Python parsing capabilities
- **Configuration**: Added `.npmrc` with `legacy-peer-deps=true` to handle tree-sitter version conflicts
  - `tree-sitter-rust@0.24.0` requires `tree-sitter@^0.22.1`
  - `tree-sitter-python@0.25.0` requires `tree-sitter@^0.25.0`
  - Using `tree-sitter@0.25.0` until tree-sitter-rust publishes a compatible version
  - This configuration is temporary and will be removed when tree-sitter-rust updates
- **Build & CI**: Added `--no-dependencies` flag to all `vsce` commands to bypass peer dependency validation
  - Updated npm scripts: `package`, `package:vsix`, `package:verify`, `publish`
  - Updated CI workflows: `build.yml` and `main.yml` to use `--no-dependencies` with `vsce ls` and `vsce publish`

## v1.6.0

### New Features

- **Python Language Support**: Full support for Python projects with tree-sitter-based analysis
  - Parse Python imports: `import`, `from ... import`, relative imports (`.`, `..`)
  - Symbol-level analysis: extract functions, classes, and methods from Python files
  - Resolve Python modules: handle `__init__.py`, package structure, and module paths
  - Detect unused imports in Python files using AST-based analysis
  - Automatic exclusion of `__pycache__`, `.venv`, and `venv` directories
  - File extensions supported: `.py` (Python source), `.pyi` (type stubs)
  - MCP tools fully compatible with Python analysis

  <div align="center">
    <img src="media/Graph-It-Live-Python.png" alt="Graph-It-Live Python Support" width="600"/>
    <p><em>Graph-It-Live now supports Python projects with tree-sitter-based analysis</em></p>
  </div>

- **Rust Language Support**: Full support for Rust projects with tree-sitter-based analysis
  - Parse Rust imports: `use path::to::module`, `mod declarations`, `extern crate`
  - Symbol-level analysis: extract functions (`pub fn`, `async fn`), structs, enums, traits, and impl blocks
  - Resolve Rust modules: handle relative paths (`crate::`, `super::`, `self::`), `.rs` files and `mod.rs` patterns
  - Detect visibility modifiers (`pub`) for accurate exported symbol tracking
  - Track symbol-level dependencies within Rust projects (internal and external calls)

  <div align="center">
    <img src="media/Graph-It-Live-Rust.png" alt="Graph-It-Live Rust Support" width="600"/>
    <p><em>Graph-It-Live now supports Rust projects with tree-sitter-based analysis</em></p>
  </div>

- **Language Icons**: Visual language indicators on file nodes
  - Each file node displays a language-specific icon in the top-left corner
  - Supported languages: TypeScript, JavaScript, Python, Rust, Vue, Svelte, GraphQL, and more
  - SVG-based icons with fallback to text badges
  - Helps quickly identify file types in large dependency graphs

## v1.5.0

### Improvements

- **Unused Dependency Filter**: Smart filter to visualize only the dependencies that are actually used in your code
  - New toolbar button (eye icon) to toggle between showing all dependencies and filtering unused ones
  - Two display modes configurable via settings:
    - **hide** (default): Completely removes unused edges from the graph for a cleaner view
    - **dim**: Shows unused edges with reduced opacity (0.3) and dashed lines for visual distinction
  - Works for both outgoing dependencies (what you import) and incoming references (files that import you)
  - Uses AST-based analysis to determine if an imported symbol is actually used in the code
  - State persists across sessions for consistent experience
  - New configuration setting: `graph-it-live.unusedDependencyMode`
  - Commands:
    - `graph-it-live.enableUnusedFilter`: Enable the filter (shows eye icon)
    - `graph-it-live.disableUnusedFilter`: Disable the filter (shows eye-closed icon)

- **Filter State Management**: Filter state is now properly synchronized between the extension backend and webview
  - New `updateFilter` message type for lightweight state updates without rebuilding the graph
  - Preserves expanded nodes and referencing files when toggling the filter
  - Context key `graph-it-live.unusedFilterActive` controls toolbar button visibility

### Performances

- **Bounded Unused Analysis Cache with LRU Eviction**: Fixed unbounded memory growth in unused dependency analysis cache
  - Implemented **LRU (Least Recently Used)** eviction strategy when cache limit is reached
  - Default limit: **200 source files** (configurable via `graph-it-live.maxUnusedAnalysisCacheSize`)
  - **Proactive cleanup**: Expired entries (>24h) automatically removed every 30 minutes
  - **Metrics tracking**: Hit rate, eviction count, and cache utilization now monitored
  - **Impact**: Prevents memory issues on large projects (thousands of files) while maintaining performance
  - Cache entries track last access time for intelligent eviction

- **Avoid Double Crawl on Usage Check**: Eliminated redundant graph crawling when unused dependency analysis is enabled
  - Previously crawled the entire dependency graph twice: once for initial display, once for usage enrichment
  - Now reuses the initial graph structure when performing usage analysis
  - **Impact**: 50% reduction in crawl operations (~500ms saved on 200-file projects)
  - Particularly beneficial on large projects with deep dependency trees
  - No behavioral changes, purely a performance optimization

- **Low-Memory Machine Optimizations**: Comprehensive performance improvements for resource-constrained environments
  - **Configurable Concurrency**: New setting `graph-it-live.unusedAnalysisConcurrency` (1-16, default: 4) to limit parallel AST processing
  - **Graph Size Thresholds**: New setting `graph-it-live.unusedAnalysisMaxEdges` (default: 2000) to skip auto-analysis on massive graphs
  - **Persistent Disk Cache**: New setting `graph-it-live.persistUnusedAnalysisCache` stores analysis results to disk
    - Avoids re-parsing between extension reloads and VS Code restarts
    - Invalidates cached results when files change (mtime-based validation)
    - Expires cache entries after 24 hours automatically
    - Debounced disk writes (5s) to reduce I/O overhead
  - **Performance Profiles**: New setting `graph-it-live.performanceProfile` with 4 presets:
    - `low-memory`: concurrency=2, maxEdges=1000, cache=200/100 (ideal for <8GB RAM)
    - `default`: concurrency=4, maxEdges=2000, cache=500/200 (balanced for most machines)
    - `high-performance`: concurrency=12, maxEdges=5000, cache=1500/800 (for powerful workstations)
    - `custom`: **NEW** - Manual configuration mode where all performance settings become user-editable
  - **Automatic Profile Application**: When selecting a preset profile (default/low-memory/high-performance):
    - Settings are automatically updated in VS Code configuration
    - Related fields become read-only to prevent conflicts
    - Custom profile allows full manual control of all performance parameters
  - **Configurable Caches**: Fine-tune memory usage with individual cache size limits:
    - `graph-it-live.maxCacheSize`: LRU cache for dependency analysis (50-2000, default: 500)
    - `graph-it-live.maxSymbolCacheSize`: LRU cache for symbol graphs (50-1000, default: 200)
  - Profile presets override individual settings for easy one-click optimization

- **Incremental Filter Updates**: Toggling the filter no longer rebuilds the entire graph from scratch
  - Only updates edge visibility and styling, preserving all current view state
  - Significantly faster toggle response time on large graphs

- **Optimized Unused Edge Analysis**: Dramatically improved performance for large repositories
  - **Batch Processing**: Groups edges by source file to minimize redundant AST parsing (parse each file once, check all targets)
  - **Concurrency Control**: Limits concurrent AST analysis to 8 files at a time to prevent memory explosion
  - **Smart Caching**: Leverages existing symbol graph cache to avoid re-parsing files
  - **Early Exits**: Skips analysis for ignored directories (node_modules, etc.) to save processing time
  - **Progress Logging**: Provides real-time feedback on analysis progress for large codebases
  - **Memory Efficient**: Processes edges in batches instead of loading all results in memory at once
  - Example: On a 1000-edge graph, reduces AST parsing from 1000 calls to ~200 calls (one per unique source file)

### Security Fixes

- **MCP Payload Size Limits**: Added progressive size limits to all MCP tool parameters to prevent memory exhaustion and DoS attacks
  - **File paths**: 1 KB limit (~200 chars) - covers deeply nested paths
  - **Symbol names**: 500 bytes limit - covers reasonable function/class names
  - **File content** (oldContent/newContent): 1 MB limit (~40K lines) - catches legitimate large files while rejecting minified bundles
  - **Generic strings** (module specifiers, etc.): 10 KB limit
  - **Null byte injection prevention**: All string schemas reject null bytes (\0)
  - **Unicode support**: Limits are byte-based and handle multi-byte characters correctly
  - **Clear error messages**: Validation failures include specific limits and field names
  - **Impact**: Protects against accidental or malicious oversized payloads without affecting legitimate use cases
  - See [Payload Limits Documentation](docs/architecture/MCP_PAYLOAD_LIMITS.md) for complete details

- **P1 - MCP Debug Logging Now Opt-In**: Fixed privacy issue where MCP server logged project paths and environment info to `~/mcp-debug.log` without user consent
  - Debug logging is now **disabled by default** to prevent exposure of sensitive project information
  - New setting `graph-it-live.enableMcpDebugLogging` allows explicit opt-in for troubleshooting
  - Implemented automatic log rotation (5MB max per file, keeps last 2 files) to prevent unbounded disk usage
  - **Action Required**: If you need debug logs for troubleshooting, enable the new setting explicitly
  - **Privacy Impact**: Prevents accidental exposure of project paths in shared environments, backups, or support scenarios

- **MCP Server Default Configuration**: The MCP server is now **disabled by default** (`graph-it-live.enableMcpServer: false`)
  - Users must explicitly enable it in settings to use AI/LLM integration features
  - Reduces resource usage for users who don't need MCP functionality
  - Aligns with documentation and recommended setup for opt-in usage

## v1.4.1

### Performance Improvements

- **Major Bundle Size Optimization**:
  - ts-morph AST analysis now runs in dedicated worker thread for improved responsiveness

- **React Production Mode**: Enabled production builds for webview
  - React/React-DOM optimized for production (removed dev warnings and checks)

### Improvements

- Optimize esbuild builds by generating and saving metafiles for bundle analysis when `--metafile` argument is provided.
- Reduce esbuild bundle size by defining `process.env.NODE_ENV` as `"production"` during the webview build.
- Dependency update: Upgrade `zod` to v4 for improved type safety and features.
- Added `AstWorkerHost` and `AstWorker` for lazy-loading ts-morph analysis
- Spider now supports `getCacheStats()` (sync) and `getCacheStatsAsync()` (with AST worker stats)

## v1.4.0

### New Features

- **TOON Format as Default**: TOON format is now the default response format for all MCP tools
  - Automatically reduces token consumption by 30-60% without configuration
  - All 17 MCP tools now use TOON by default
  - Clear documentation promoting TOON as the recommended format
  - LLMs will automatically benefit from token savings

- **Enhanced SEO and Discoverability**: Improved MCP tool descriptions for better LLM discoverability
  - Added concrete examples to all 7 symbol-level analysis tools
  - 100% of tools now include usage examples
  - Updated parameter descriptions to promote TOON format benefits
  - SEO score improved from 72% to 80%

- **TOON Format Support**: Added Token-Oriented Object Notation (TOON) format for optimized token consumption
  - New `response_format` parameter on all MCP tools (`json`, `toon`, `markdown`)
  - Reduces token usage by 30-60% for large structured datasets
  - Automatic token savings reporting in responses
  - Complete documentation in `docs/TOON_FORMAT.md`
  - Full round-trip conversion support with `jsonToToon()` and `toonToJson()`
  - Special character escaping and array serialization
  - Smart object name inference based on data structure

### Improvements

- **Tool Descriptions**: All MCP tool descriptions now follow WHEN/WHY/RETURNS pattern consistently
- **Examples Added**:
  - `graphitlive_get_symbol_graph`: 3 concrete usage examples
  - `graphitlive_find_unused_symbols`: 3 dead code detection examples
  - `graphitlive_get_symbol_dependents`: 3 impact analysis examples
  - `graphitlive_trace_function_execution`: 3 execution tracing examples
  - `graphitlive_get_symbol_callers`: 3 reverse dependency examples
  - `graphitlive_analyze_breaking_changes`: 3 signature validation examples
  - `graphitlive_get_impact_analysis`: 3 blast radius analysis examples

### API Changes

- **Breaking Change**: Default `response_format` changed from `json` to `toon` for all MCP tools
  - To use JSON format explicitly, set `response_format: 'json'` in tool calls
  - TOON format provides 30-60% token savings and is now the recommended default
- **New shared exports**: Added `jsonToToon`, `toonToJson`, `estimateTokenSavings` to `src/shared/index.ts`
- **Enhanced response formatter**: All MCP tool responses now support TOON format output
- **Type definitions**: New `OutputFormat` type and `OutputFormatSchema` for format validation

## v1.3.6

### Bug Fixes

- **Fix file change event handling**: Resolved issues with file change detection that could lead to missed or duplicate analyses
  - Correctly prioritizes delete > change > create events
  - Ensures single analysis per file change, even with multiple rapid events
  - Improved debouncing logic to prevent redundant refreshes
  - Addresses edge cases with external file watchers interfering with save events

### Improvements

- **MCP tool names renamed**: Tool names now use `graphitlive_*` (snake*case) instead of `graphItLive*\*`. Update any hardcoded tool references accordingly. If tool names are discovered dynamically and not hardcoded in scripts or prompts, there is no impact.
- **MCP Server**: Added tool response schemas, annotations, and structured responses to improve compatibility and validation.

## v1.3.5

### Improvements

- **File Change Event Coalescence**: Optimized file change detection to prevent redundant analysis
  - Intelligently coalesces save events and file watcher events into single processing pass
  - Event priority system (delete > change > create) ensures correct handling
  - Per-file debouncing (300ms) reduces unnecessary refreshes
  - Prevents duplicate analysis when saving files with external watchers active

## v1.3.4

### New Features

- **Node Expansion Progress Tracking**: Real-time visualization of expansion progress with cancellation support
  - Overlay displays file count and progress during expansion
  - Cancel button to stop ongoing operations
  - Status indicators (in-progress, completed, cancelled, error)
- **Auto Fit View on Resize**: Graph automatically adjusts zoom and position when the webview is resized
  - Debounced RAF scheduler for smooth, performant updates
  - Maintains optimal view of the graph when switching panel positions

### Improvements

- **Better Expand/Collapse Handling**: Significantly improved logic for managing node expansion and collapse states
  - Fixed issues where nodes would disappear after expand/collapse operations
  - More reliable state synchronization between expanded and visible nodes
  - Enhanced merge algorithm for graph updates
- **Unused Symbol Detection**: Improved accuracy by checking internal dependencies within the file
  - Now considers references between exported symbols (e.g., exported types used in exported functions)
  - Reduces false positives when detecting dead code
  - Uses AST-based internal export dependency graph

### Architecture

- **Modular Spider Service Layer**: Refactored core analyzer into specialized services for better maintainability
  - `SpiderCacheCoordinator`: Centralized cache coherence management
  - `SpiderGraphCrawler`: Dependency graph traversal logic
  - `SpiderSymbolService`: Symbol-level analysis features
  - `SpiderIndexingService`: Background indexing operations
  - `SpiderDependencyAnalyzer`: Single file dependency analysis
  - `SpiderReferenceLookup`: Reverse dependency lookups

## v1.3.3

### Improvements

**Architecture Refactoring**:

- **Enhanced service layer architecture**: Refactored `GraphProvider` by extracting functionality into 10 specialized service modules for improved maintainability and reliability

**Analyzer Enhancements**:

- **New helper modules**: Added specialized modules for better code organization and performance

**Performance & Reliability**:

- Improved background indexing stability with better state synchronization
- Enhanced file change detection with clearer separation of concerns
- More robust cache invalidation and index updates
- Better error handling across the codebase

## v1.3.2

### Bug Fixes

**Critical ReverseIndex Bug Fix**:

- **Fixed reference persistence issue**: References would disappear from the reverse index after file re-analysis, causing the "Get References" button to incorrectly show no parent files. This affected both the VS Code extension and the MCP server.

**Webview State Management**:

- **Fixed stale references display**: After navigating to a new file, the webview would retain old references and not request new ones

**Initial Indexing Display**:

- **Fixed missing parent counts on initial load**: When opening a file before background indexing completed, parent counts wouldn't appear

**Refresh Button Bug**:

- **Fixed refresh clearing symbol view**: Clicking the refresh button in symbol view would incorrectly switch back to file view, causing GraphQL files and other files in symbol mode to appear empty

**ReverseIndex Degradation During Navigation**:

- **Fixed progressive loss of dependencies and references**: When navigating between files through the webview, references would progressively disappear because cached files weren't updating the ReverseIndex

## v1.3.1

### Bug Fixes

<div align="center">
  <img src="media/Graph-It-Live-small-ui-fix.png" alt="small UI fix" width="600"/>
  <p><em>small UI fix</em></p>
</div>

- UI Fix: Correct **icon display** for symbol view button in drill-down mode.
- UI Fix: Remove redundant button in webview.
- UI Fix: **Adjust node height**.
- UI Fix: Correct symbol view icon.
- UI Fix: All **actions buttons** (refresh, expand/collapse, switch view) are now in the top-right corner of webview or panel menu for consistency.
- Logging Fix: Ensure log messages from webview are correctly sent to extension logger.

## v1.3.0

### New Features

- **Symbol-Level Drill-Down View**: Double-click any file node to explore function-to-function and class-to-class dependencies within files. Navigate back with the "Back to Files" button.

<div align="center">
  <img src="media/drill-down-symbol-view.png" alt="Symbol-level drill-down view" width="600"/>
  <p><em>Symbol-level dependencies: see how functions and classes relate within a file</em></p>
</div>

- **O(1) Symbol Reverse Index**: Instant lookup of symbol callers via `SymbolReverseIndex`
  - Separates runtime callers from type-only imports (`isTypeOnly`)
  - Background indexing builds symbol-level reverse lookup table
  - 6x+ faster than O(n) scanning for caller queries
- **Breaking Change Detection**: Analyze impact of function signature changes
  - Detects added/removed/modified parameters and return type changes
  - Reports all affected callers that may need updates
- **Enhanced MCP Tools**: Added 8 new tools for AI/LLM integration (17 total)
  - `graphItLive_setWorkspace`: Set project directory for analysis
  - `graphItLive_getSymbolGraph`: Analyze symbol-level dependencies within a file
  - `graphItLive_findUnusedSymbols`: Detect unused exported symbols (dead code)
  - `graphItLive_getSymbolDependents`: Find all symbols depending on a specific symbol
  - `graphItLive_traceFunctionExecution`: Trace complete execution path through function calls
  - `graphItLive_getSymbolCallers`: O(1) instant lookup of symbol callers
  - `graphItLive_analyzeBreakingChanges`: Detect breaking changes in function signatures
  - `graphItLive_getImpactAnalysis`: Full impact analysis combining callers and breaking changes

### Improvements

- **Inline class expansion**: Class members expand inside the node (accordion-style), not as separate graph nodes
- **Line navigation**: Clicking on a symbol navigates to its exact line in the editor
- **Webview default position**: Now, in first installation, the graph view panel appears in the bottom panel by default for better visibility. You can move it back to the side panel or wherever you prefer.

<div align="center">
  <img src="media/Graph-It-Live-default-panel.png" alt="Webview default position in bottom panel" width="600"/>
  <p><em>Webview default position: bottom panel for better visibility</em></p>
</div>

- **New commands**: You can check current indexing status with `Graph-It-Live: Show Indexing Status` and reindex the workspace with `Graph-It-Live: Reindex Workspace`.

## v1.2.1

- Enhance file dependencies resolution with better support of monorepos workspaces.

## v1.2.0

- Introduce support for MCP (Multi-Context Processing) server to enable AI/LLM integrations. Use it with Github Copilot, Cursor, Antigravity, etc. Let's chat about your code!

<div align="center">
  <img src="media/graph-it-live-tools-in-copilot.gif" alt="Using Graph-It-Live tools with GitHub Copilot" width="800"/>
  <p><em>Using Graph-It-Live dependency analysis tools with GitHub Copilot</em></p>
</div>

- Add new configuration option `graph-it-live.enableMcpServer` to enable/disable MCP server.
<div align="center">
  <img src="media/enable-mcp-server-tools.gif" alt="Enable MCP Server in VS Code Settings" width="800"/>
  <p><em>Enabling the MCP Server in VS Code Settings</em></p>
</div>

- Better indexation performance with configurable concurrency via `graph-it-live.indexingConcurrency`.

## v1.1.5

- Add support for GraphQL schema files (`.gql` and `.graphql`).
- GraphQL nodes are now displayed with a pink border (#e535ab) matching the official GraphQL brand color.
- Implement import parsing for GraphQL `#import` directives.
- Enhance reference lookup by indexing files

## v1.1.4

- Fix a bug that caused incorrect display on Windows systems.

## v1.1.3

- Improve cross-platform path handling.

## v1.1.2

- Fix a bug that show orphan cycle edge in certain cases.
