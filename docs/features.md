# Views and supported languages

The file graph, the Symbol View and the Live Call Graph in detail, then the languages each view supports. The Architecture view has its own page: [Architecture view tour](architecture-view.md).

| View | Answers | Analysis layer |
| --- | --- | --- |
| **File graph** | Which files import this file? What depends on this module? | Regex and AST parsing |
| **Symbol view** | Which functions and classes call each other in this file? | AST analysis |
| **Live call graph** | Which symbols call each other across files? | Tree-sitter and SQLite |

Use the same graph data to navigate code, review refactors, generate codemaps, and give AI assistants focused context instead of entire source files.

### First useful actions in VS Code

| Goal | Action |
| --- | --- |
| Explore imports | Open the dependency graph and expand a file node |
| Inspect functions | Switch to **Symbol View** or double-click a file |
| Find callers | Open **Show Call Graph** with a symbol selected |
| Find reverse dependencies | Use **Show Reverse Dependencies** |
| Hide unused imports | Enable **Filter Unused Dependencies** |
| Refresh analysis | Run **Refresh Graph** or **Force Graph-It-Live re-index** |

## File dependency graph

- Visualize file-to-file imports across a workspace.
- Detect circular dependencies and highlight cycles. A cycle whose every import is type-only (`import type`, Python `if TYPE_CHECKING:`) is drawn dotted and labelled `type-only`, apart from runtime cycles; `graph-it-live.ignoreTypeImports` hides type-only edges at once.
- C# cycles are told apart by project (#899). A cycle whose files all share one `.csproj` is legal in C#: it is not red, and `graph-it-live.showIntraProjectCycles` draws it as a dotted grey `in project` edge. A cycle across projects, or with a file no project owns, stays red. The rule is per strongly connected group: an edge inside one project is red too when its group also holds a file of another project or a file no project owns (it may be red although it lies on no cross-project cycle; no cross-project cycle is ever hidden). `graph-it cycles` and MCP `crawl_dependency_graph` list the scope of each cycle (`cycleScopes`, `cycleProjects`, and `cycleUnownedReasons` saying why a file is unowned: no `.csproj`, unreadable `.csproj`, more than 32 owners; `crossProjectCycleCount` counts unowned cycles too); cycle listing is bounded (`cyclesTruncated`) and scope is computed for the first 1000 cycles (`cycleScopesTruncated`). Workspaces without a .NET project see no change.

<div align="center">
<img src="../media/file-graph-type-only-cycle.png" alt="File graph from main.ts: cart.ts and pricing.ts import each other at runtime, a red dashed edge labelled cycle with red cycle badges; order.ts and customer.ts import only types from each other, a grey dotted edge labelled type-only without a badge" width="800"/>
</div>

*Graph-It-Live: Show Dependency Graph on a file, then Expand All.*
- Expand and collapse nodes as you explore.
- Open files directly from graph nodes.
- Find reverse dependencies with an indexed lookup.

## Symbol View

Drill into TypeScript, JavaScript, Python, Rust, or C# files to see functions, classes, variables, outgoing calls, incoming callers, and recursive calls. Click a symbol to navigate to its definition.

<div align="center">
  <img src="../media/drill-down-symbol-view.png" alt="Graph-It-Live Symbol View" width="600"/>
</div>

## Live Call Graph

The Live Call Graph shows cross-file symbol relationships in a Cytoscape.js panel.

- Expand callers and callees with a depth from 1 to 5. A view shows at most 500 symbols, nearest hops first; a notice counts the hidden ones.
- Group symbols by folder.
- Number calls in invocation order.
- Highlight self-recursion and mutual recursion.
- Filter by symbol type or folder.
- Refresh automatically after file saves.
- Show runtime references that are not calls as `REFERENCES` edges: a passed function (`register(save)`, `items.map(format)`) in every language, and in `.jsx` and `.tsx` files a rendered component (`<Card />`) or an attribute value (`onClick={save}`). An edge appears only when the name resolves to an import or to one declaration in the file. Imports resolve through aliases, barrels, default exports, `lazy(() => import('./literal'))`, and `memo()` or `forwardRef()` around a component name. Identified React components carry the React icon and color here, in the file graph and in the Symbol View.

<div align="center">
  <img src="../media/call-graph-view-example.png" alt="Graph-It-Live live call graph" width="800"/>
</div>

<div align="center">
  <img src="../media/react-identity-views.png" alt="React test fixture in three views: file graph with App.tsx and Card.tsx marked React, Symbol View with the Card component, call graph where App and Card reference each other in a cycle" width="800"/>
</div>

*React components on a test fixture: the file graph marks `.tsx` files that declare components, the Symbol View marks the `Card` component, and the call graph shows `App` and `Card` rendering each other: two `REFERENCES` edges, red because they form a cycle. Open any `.jsx` or `.tsx` file; the React badge in each view's legend names the mark.*

The Live Call Graph supports TypeScript, JavaScript, React (JSX and TSX, parsed with the TSX grammar), Vue, Svelte, Python, Rust, C#, Go, Java, and GraphQL. Go, Java, and GraphQL are supported in the file graph and Live Call Graph; Symbol View support is currently limited to TypeScript, JavaScript, Python, Rust, and C#. In GraphQL, operations and fragments call the fragments they spread; an operation's default root type (`Query`, `Mutation`, `Subscription`), type conditions, field, argument and variable types, and union members are type-only references (`USES`, shown with `includeTypeOnly`); `implements` is an `IMPLEMENTS` edge.

A method call links only when the type of its receiver is proven: `this`/`self`, a parameter or variable with a declared type, a construction (`new Calculator()`, `Calculator()`), or a static call (`Calculator.create()`). The type can be declared in the same file or in another one. In TypeScript, JavaScript, and Python, it must be bound by an import (aliases, barrels, default and type-only imports included). The call reaches the method that this class declares in its own body. When a method is declared more than once (Python redefinition, TypeScript overloads), it reaches the last declaration. Inherited methods, union or unknown types, and a rebound variable create no edge. They never reach a same-named method of another class. Java and Go are the exception: a receiver of unknown type still links by method name.

In TypeScript and Python, a call on a returned value links too, read from the annotation of the function or method that returns it, never inferred:

- a named return type: `make(): Calculator`, `def make() -> Calculator` (also `-> "Calculator"`). The name resolves in the callee's file, through its own imports;
- a fluent method: `: this` or `-> Self` returns the receiver's type, so `b.setX(1).build().compute()` follows each link;
- an identity generic: `<T>(value: T): T`, or `def f(value: T) -> T` with a `TypeVar` or a PEP 695 parameter, returns the type of its argument.

A chain stops at its first unproven link and after 8 calls. An unannotated return, a union, `Promise<T>`/`Awaited`, `Optional[T]`, utility types, other generics, `any`/`unknown`, overloads with different return types and `async def` create no edge. Java, C#, Go and Rust do not type returned values yet: Java and Go link such a call by method name, C# and Rust do not link it.

## Unused dependencies and impact analysis

- Hide or dim unused dependencies.
- Detect unused exported symbols.
- Trace execution from a function or symbol.
- Identify callers affected by a signature change.
- Generate a codemap with exports, internals, dependencies, dependents, and call flow.

<div align="center">
  <img src="../media/demo-filter-hide-mode.gif" alt="Unused dependencies hidden from the graph" width="600"/>
  <img src="../media/demo-filter-dim-mode.gif" alt="Unused dependencies dimmed in the graph" width="600"/>
</div>

## While a view loads

<div align="center">
  <img src="../media/loading-state-views.png" alt="The four loading states: file and symbol views waiting for graph data, call graph indexing at 40 percent, Architecture view building 120 of 400 files, matrix building" width="800"/>
</div>

*Every view shows the same loading state with the Graph-It-Live logo: what it waits for, and a progress bar once the percentage is known (call graph indexing, Architecture build). You see it when a view opens before its data is ready, for example *Show Call Graph* on a workspace not indexed yet.*

## Supported languages

| Language | File graph | Symbol View | Live Call Graph |
| --- | :---: | :---: | :---: |
| TypeScript / JavaScript | Yes | Yes | Yes |
| React (JSX / TSX) | Yes | Yes | Yes |
| Vue 3 (SFC) | Yes | Yes | Yes |
| Svelte | Yes | Yes | Yes |
| Python | Yes | Yes | Yes |
| Rust | Yes | Yes | Yes |
| C# | Yes | Yes | Yes |
| Go / Java | Yes | No | Yes |
| GraphQL | Yes | No | Yes |

**C# symbol tools (#913).** The MCP and VS Code symbol tools answer on `.cs` files. `trace_function_execution` and `get_impact_analysis` (MCP, CLI and VS Code), and `get_symbol_callers` and `get_symbol_dependents` (VS Code language model tools), read a member from the call graph (`dataSource: call-graph`) and a type from the symbol graph (`dataSource: symbol-graph`, direct users only: `includeTransitive` on a type is an error). `verify_dependency_usage` returns `usedSymbolCount` and `usedSymbols` (at most 20, then `usedSymbolsOmitted`); a `using` alone is not a use. `generate_codemap` fills `callFlow`, and the VS Code tool `analyze_file_logic` returns the logic of a `.cs` file. Overloads and homonyms: pass `symbolId` (from a previous result) or `startLine` (1-based) to choose one; an ambiguous name lists the declarations, and both selectors are errors on a file that is not C#. A result past 1000 relations sets `truncated`, `nextOffset` and `nextPageCommand` (the `query_call_graph` command for the next page; the CLI prints it as a note). `get_index_status` lists the call-graph files that are not indexed under `callGraph.notIndexed`. Known limits: calls inside fluent chains are not resolved (about 1 call site in 5 of a fluent builder resolves on a public project), calls between overloads of one file give no intra-file edge, overloads are one node in the Symbol View, and a constructor on the line of its class merges with it.

**Symbol callers in the other languages.** On TypeScript, JavaScript, Python, Rust, Go and Java files, the VS Code language model tool `get_symbol_callers` answers for the symbol asked or says why it cannot. Name a method `Class.method`: a bare name declared by several types is an error that lists them. An unknown name (with the closest ones), an absent or unindexed file, an index that is not built or is being rebuilt, and an unknown parameter are errors. The `note` field says what an answer may miss: an empty list does not prove that a change is safe. Known limit on Go, Java and C# ([#996](https://github.com/magic5644/Graph-It-Live/issues/996)): a caller in the same package or namespace can be missing after the file it calls was renamed. On Go and Java, it can also be missing after a declaration it calls was removed, then restored. With the call graph view open, run **Graph-It-Live: Refresh Graph** to rebuild the index.

**C# file edges follow the types a file uses, not folders.** A workspace declaration index maps each type to its declaring files; a name resolves in Roslyn order (enclosing namespaces, `using` directives, global usings). The edge `module` is the full type name (`MyApp.Models.User`, `MyApp.Repo<T>`), one edge per declaring file (every `partial` part), at the line of the first use. A `using A.B;` with no used type of `A.B` gives no edge. A name declared in several candidate files is ambiguous: no edge, and `get_index_status` lists it in `unresolvedImports` (`ambiguousCount`, `ambiguousExamples`). External types (`List`, `ILogger`) are silent. Editing, renaming or deleting a declaring file re-resolves its users. Known limits: extension methods, inherited members and nested types, bare member calls through a `global using static` in another file. Each `.cs` file resolves inside its `.csproj` (closest project, `Compile Include`/`Remove`, linked files with several owners), so namesakes in separate projects are not ambiguous. Undeclared and unused project references, NuGet packages (central package management, `VersionOverride`, `GlobalPackageReference`) and project properties inherited from `Directory.Build.props` and `Directory.Packages.props`: see [.NET solutions and projects](architecture-view.md#net-solutions-and-projects). MSBuild conditions are never evaluated; conditional values are flagged.

**.NET project files in the file graph (#958).** Opening a `.sln`/`.slnx` shows its projects; a `.csproj` shows its `ProjectReference` targets, imported `.props`/`.targets`/`.projitems` (implicit `Directory.*` files included) and compiled `.cs` files, each expandable on demand; Find References works both ways. See [.NET solutions and projects](architecture-view.md#net-solutions-and-projects).

![File graph of Shop.sln: dashed containment edges to its six .csproj files, each with an expand button](../media/dotnet-solution-file-graph.png)

*Open a `.sln` and run **Graph-It-Live: Show Dependency Graph**; the + of a project draws its references and files.*

**.NET UX (#960).** A `.csproj` with more than 30 compiled files is grouped by folder (banner "Grouped N compiled files of X.csproj into M folders", with "Show all N files" / "Group by folder"); click or Enter/Space on a folder toggles it, more than 100 folders merge the smallest into "Other folders", solutions are never grouped. Project-link problems raise one toast whose "Show all problems" opens the Graph-It-Live output channel (25 listed, then "+N more", with a CLI command to reproduce). Expanding a file that is too large or timed out shows a sticky "skipped" card with Dismiss. The List and Symbol views refuse `.csproj`/`.sln` with a card and a "Show File View" button.

![File graph of Catalog.csproj: its 189 compiled files grouped into 10 folders, each a dashed box with its file count, and a Show all 189 files button](../media/dotnet-folder-groups.png)

*A `.csproj` with more than 30 compiled files opens on its folders; click one to show its files.*

**Vue 3 single-file components** (Vue 3.x, `<script>` and `<script setup>`, JS, TS, JSX and TSX): imports, symbols and call graph nodes keep the line and column of the `.vue` file. The template links `<Child />`, handlers (`@click="save"` passes, `save()` calls), interpolations, slots and custom directives to the script bindings they use, so a component used only in the template is not reported unused. `<script src>` and an HTML `<template src>` inside the workspace are read, and an edit of the external file refreshes its `.vue`. `.vue` files and the SFC component node show the Vue logo and green in every graph, apart from React. Review and Branch Watch report props and events added or removed by name.

<div align="center">
  <img src="../media/vue-call-graph.png" alt="Call graph of the Parent Vue component on a test fixture: Parent references the Child and ChildRow components, the save handler and the LazyPanel async component, and calls format from format.ts" width="600"/>
</div>

*The Vue template in the Live Call Graph, on a test fixture: put the cursor in the `<template>` of `Parent.vue` and run **Graph-It-Live: Show Call Graph**. `<Child @save="save" />` and `<child-row>` become `REFERENCES` edges (dashed), `{{ format(count) }}` and `@click="save()"` become calls (solid). The green nodes with the Vue logo are SFC components.*

<div align="center">
  <img src="../media/vue-file-graph.png" alt="File graph of Parent.vue on a test fixture: Parent.vue imports format.ts, ChildRow.vue and Child.vue, and the .vue files are green with the Vue logo" width="600"/>
</div>

*The file graph of the same fixture: open `Parent.vue` and run **Graph-It-Live: Show Dependency Graph**. `.vue` files are green with the Vue logo; the Vue badge in the legend names the mark.*

Not resolved, and never guessed: Vue 2, auto-imports that no generated declaration file names (the Live Call Graph binds those Nuxt and unplugin declare, see [`query_call_graph`](CLI.md#query_call_graph)), globally or plugin-registered components, a dynamic `:is`, a `pug` template, and an external file outside the workspace or reached through a symbolic link. A template that cannot be read fully counts every script binding as used. Props and events typed by an imported type or built at runtime are reported as partial; props/emits type compatibility is not checked. An external template edited while no Graph-It process is watching it is read again when its `.vue` changes or the index is rebuilt.
