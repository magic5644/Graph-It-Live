# Architecture view tour

A walk through the Architecture view, its diagrams (export, flow, sequence) and the architecture rules, with screenshots. For every term, mark, control and option, see the [architecture guide](architecture.md).

The Architecture view draws the whole workspace as **units** (the elements declared in `graphit.architecture.json`, else the projects: folders holding a `package.json`, `pyproject.toml`, `go.mod` or other project manifest, else top-level folders) in layers, with the import edges between them, their roles (`application`, `function`, `micro-frontend`, `frontend`, `service`, `library`, `test`, `fixture`, `tooling`, `unknown`) and their cycles. It answers three questions: what are my layers, who depends on this, and does the code follow my rules. The [architecture guide](architecture.md) defines every term, explains the marks of each view and how to fix what they raise: cycles, rule violations, unmatched files.

<div align="center">
<img src="../media/architecture-declared-elements.png" alt="Architecture view of Graph-It-Live itself: its 8 declared elements as units in 5 layers (tooling on top; extension, cli and mcp applications; analyzer and webview; shared at the bottom), all 9 rules passing; the assets unit has a dashed border because its library role is inferred" width="800"/>
</div>

*Graph-It-Live's own declared elements as units in layers, with their roles and the rules of its `graphit.architecture.json`. Open it with *Switch to Architecture View* in the *Dependency Graph* view title bar.*

Quick start:

1. Open the *Dependency Graph* view and click *Switch to Architecture View* (icon `$(type-hierarchy)`).
2. Double-click a unit to enter its folders; *Escape* goes back.
3. Click an edge to list the file pairs behind it.
4. Select a node, then *Dependents by group* to see every group that imports it.
5. Click *Matrix* for the dependency structure matrix of the level.

The CLI (`graph-it architecture --level units`) and the MCP tool `explore_architecture` report the same counts.

<div align="center">
<img src="../media/architecture-diagram-roles.png" alt="Exported diagram of the workspaces-project test fixture: 7 detected projects in 3 layers, each node naming its role in words (function, library, tooling, unknown), every role inferred so every border is dashed, and the runtime cycle between @ws/types and @ws/core outlined" width="800"/>
</div>

*`graph-it diagram` on a test fixture with no config: each node names its role, and a dashed border marks an inferred role (in the view, hover a unit for its evidence); a role declared under `roles` gets a solid border. Click a role in the units legend to filter.*

<div align="center">
<img src="../media/architecture-navigate-groups.gif" alt="Navigating Graph-It-Live's architecture: enter src, then analyzer, Fit the whole level, go back with the breadcrumb" width="800"/>
</div>

*Double-click a unit or folder to enter it; the breadcrumb or *Escape* goes back.*

<div align="center">
<img src="../media/architecture-edge-evidence.gif" alt="Clicking a unit edge lists its file pairs; clicking a file opens it at the import" width="800"/>
</div>

*Click an edge for its file pairs, then a file to open it.*

<div align="center">
<img src="../media/architecture-selection-dependents.gif" alt="Selecting a unit, running Dependents by group, and expanding one group's files" width="800"/>
</div>

*Select a node, then *Dependents by group* in the bottom-left action bar.*

<div align="center">
<img src="../media/architecture-large-workspace.png" alt="Header of a 61-group level: 50 of 61 groups shown, Show more groups, and Find reporting a match in a hidden group" width="600"/>
</div>

*Enter a unit with more than 50 folder groups: the view draws the 50 largest, and *Show more groups* draws up to 150.*

<div align="center">
<img src="../media/architecture-matrix.png" alt="Dependency structure matrix of Graph-It-Live's src folder: every cell below the diagonal, no cycle" width="800"/>
</div>

*Click the *Matrix* tab (*Units | Folder | Matrix | Flow | Seq*) for the dependency structure matrix of the drawn level.*

To share the drawn level as a picture, click *Export Architecture Diagram* (icon `$(desktop-download)`) in the *Dependency Graph* view title bar, then save it as `.svg`, `.html` or `.png`. *Copy Architecture Diagram as SVG* (icon `$(copy)`) puts the SVG on the clipboard. Both commands are also in the Command Palette while the Architecture view is open. The export draws the units, or the groups of the entered unit or folder, as a graph or a matrix, with the rule violations of the view; the graph also keeps the role filter and *Min. imports*, which the matrix does not apply. It uses the renderer of `graph-it diagram`: without a role or *Min. imports* filter, the same level gives the same SVG as the CLI; the PNG is that SVG at twice its size, and the SVG follows the editor's light or dark theme. Exports need the default `graph-it-live.communityMode` (`path`).

<div align="center">
<img src="../media/vscode-diagram-export-libraries.png" alt="Exported diagram of the workspaces-project fixture with the library role filter: three library units in two layers, the cycle between @ws/core and @ws/types outlined, and a legend" width="648"/>
</div>

*An exported diagram with the role filter on `library`: the caption names the filter.*

To see what one function does step by step, draw its call flow: `graph-it diagram --view flow src/mcp/worker/invokeTool.ts#invokeTool --format svg`. Each column is one step in call order (a file's symbols), and each row a lane: main, alternative (a branch that returns) or error (a `catch`, or a branch that throws). `--maxSteps` (up to 12) and `--startLine` (1-based, for same-name symbols) refine it; the `export_architecture_diagram` MCP tool draws the same with `view: "flow"`.

<div align="center">
<img src="../media/cli-diagram-flow.png" alt="Flow diagram of invokeTool: eight steps in call order, postMessage on the alternative lane, closestPathsHint on the error lane, each edge labelled with its call line" width="900"/>
</div>

*`graph-it diagram --view flow` on this repository: one step per column, one lane per row.*

In VS Code, put the cursor in a function and click the *Flow* or *Seq* tab of the *Dependency Graph* view's Architecture mode: it draws that symbol, and says why when it cannot (no editor, unsupported file, cursor between symbols). You can also right-click a function in the editor and run **Show Flow Diagram (Symbol at Cursor)**, or right-click a file in the Explorer and run **Show Diagram…** to pick a view (**Show Folder Diagram** on a folder). The diagram opens in the *Dependency Graph* view, with the tabs *Units | Folder | Matrix | Flow | Seq* above it, the same views as `graph-it diagram --view`. *Follow cursor* redraws the diagram for the symbol or folder under the cursor; off, it stays pinned. Click a step to open its declaration, or a call label to open its call site.

<div align="center">
<img src="../media/vscode-show-diagram-flow.png" alt="Dependency Graph view in VS Code: the Units, Folder, Matrix and Flow tabs, the Follow cursor toggle and the breadcrumb fixtures, trace, controller.ts, handleGetUser above the flow diagram of handleGetUser, five steps from controller.ts through service.ts, repository.ts and logger.ts to formatter.ts, each edge labelled with its call line" width="900"/>
</div>

*Show Flow Diagram on `handleGetUser` in the `tests/fixtures/trace` fixture.*

For the order of the calls, draw a sequence diagram: `graph-it diagram --view sequence src/cli/commands/diagram.ts#run --depth 2 --format svg`. One lifeline per file (or per class with `--participants class`), one message per call, activation bars, and the `alt` / `opt` / `loop` / `catch` fragments with their guards. `--depth`, `--maxMessages` (up to 60) and `--startLine` bound it, and a note names what was left out. `--format mermaid` writes a `sequenceDiagram` that GitHub renders in a pull request or a README; the MCP tool takes `view: "sequence"` and `diagramFormat: "mermaid"`. In VS Code, **Show Diagram…** › *sequence*, or the *Seq* tab next to *Flow*, draws the symbol at the cursor: a lifeline opens its file, a call its call site, and Export also writes Mermaid (`.mmd`). An entry is a function or a method that calls something: the symbol pick shows each symbol's call count, and a symbol that calls nothing (a class, a constructor) shows *No calls found* with the file's symbols that do, one click away. Not drawn: dynamic dispatch, library callbacks, `node_modules`, return values.

<div align="center">
<img src="../media/cli-diagram-sequence.png" alt="Sequence diagram of the diagram command's run function: lifelines for its files, activation bars, opt and alt fragments with their guards, and the notes counting the calls left out" width="900"/>
</div>

*`graph-it diagram --view sequence` on this repository: one lifeline per file, one message per call in order.*

<div align="center">
<img src="../media/vscode-seq-from-tab.png" alt="VS Code with the cursor in handleGetUser of controller.ts, and below it the Dependency Graph view on the Seq tab: the sequence of handleGetUser with five lifelines from controller.ts to formatter.ts and four calls, and the Fit, 100%, plus and minus buttons at the bottom right" width="700"/>
</div>

*Cursor in `handleGetUser` (`tests/fixtures/trace`), then a click on the* Seq *tab: no right-click needed.*

The *Flow* and *Seq* tabs zoom from 10% to 400%: the wheel or a pinch zooms around the pointer, a drag pans, and the buttons at the bottom right are *Fit*, *100%*, *+* and *−* (keys *0*, *+*, *-* on a focused step, lifeline or call). A new diagram opens fitted; a redraw of the same symbol keeps the zoom. Steps, lifelines and calls stay clickable at every zoom, and the drawing stays sharp.

<div align="center">
<img src="../media/vscode-seq-zoom.gif" alt="The Seq tab with the sequence of handleGetUser: Fit, then plus four times enlarges the diagram around its middle up to 186%, 100% shows the drawn size, minus twice zooms out and Fit shows the whole diagram again" width="900"/>
</div>

*Fit, + four times, 100%, − twice, Fit on the* Seq *tab.*


## .NET solutions and projects

In a workspace with `.sln`, `.slnx` or `.csproj` files (and no declared elements), the units are the .NET projects, read as text: nothing is executed and no SDK is needed.

![Architecture view of a demo .NET solution: six projects in four layers, the legend grouped by solution folder (Hosts, Adapters, Core); a thick yellow edge marked ! 1 · undeclared shows Shop.Worker using Shop.Infrastructure without a ProjectReference, a dotted edge marked ref shows a reference no code uses](../media/dotnet-architecture-units.png)

*Run **Graph-It-Live: Switch to Architecture View** in a .NET workspace; hover the yellow edge for the reference to add.*

- **Units:** one per `.csproj`, named after its file stem. Two `.csproj` in one folder make one unit named after the folder; a lone project at the workspace root is the `(root)` unit. A `.csproj` below a `test`, `tests`, `spec` or `e2e` folder (`tests/Core.Tests/Core.Tests.csproj`) is a unit when a `.sln`/`.slnx` of the workspace lists it or a listed project reaches it through `ProjectReference`s; one in no solution and reached by none stays a fixture of the folder around it.
- **Shared projects:** a `.shproj` listed in a solution is a unit named after its file stem, owning the files of its folder. Each `<Import Project="….projitems">` is a declared edge from the importing project to it, like a `ProjectReference`: in the `.csproj` itself, or in a `Directory.Build.props` it reads (then every project below that file gets the edge, `declaredIn` naming the props file). A missing or malformed `.projitems`, a malformed `.shproj`, a computed path or an import of a shared project no solution lists gives a warning and no edge. The `Compile` items of the `.projitems` (`$(MSBuildThisFileDirectory)` read as its folder) join each importing project's own, so a shared file is owned by every project compiling it: C# resolution, file owners and undeclared or unused reference findings read it as that project's file, and it no longer counts as a file no project owns. A missing or malformed `.projitems` leaves its files unowned.
- **Groups:** solution folders of a `.sln`/`.slnx` group their projects: a Group column in the CLI Units table, headings in the view Legend.
- **Edges:** a `ProjectReference` is a declared edge, kept apart from the observed ones (the file pairs from `using` and type use). Each unit edge has an origin: `observed`, `declared` or `both`; JSON omits `origin` on an observed edge. A declared-only edge is dotted, reads `ref` in the matrix, and says "declared, 0 observed pairs" in `review-pr`. `graph-it architecture --level units --from <unit> --to <unit>` on it returns the origin, `declaredIn` (the referencing project file) and a note.
- **Warnings:** a project file that is skipped or only partly read gives a warning, shown as a banner in the view, `projectWarnings` in `architecture`, `check-architecture` (also SARIF tool notifications) and `explore_architecture` (see [CLI](CLI.md#check-architecture)). Warnings never fail a check. The command exits 1 only when no .NET project can be drawn.
- **Limits:** 2 MiB per project file, 2000 `.csproj` and 2000 `.shproj` files, 500 solution files, 64 MiB read in total, 1000 references and 1000 shared project imports per project, 20000 of both in all, 2000 distinct `.projitems` files, 500 warnings (then one "N more not shown"). Reads are bounded linear scanners and strings are cleaned and capped. `$(Property)` and wildcard `Include` values are warned, never expanded. Links are not followed and paths leaving the workspace are refused.
- **Undeclared and unused references (#898):** each `.cs` file belongs to the closest `.csproj` that compiles it. A project using a type of another project it neither references nor reaches through its references is an **undeclared dependency** (`high` confidence; `medium` when a `Directory.Build.props`, an `<Import>` or a refused reference may add it); a declared `ProjectReference` no file needs is **unused** (always low confidence: extension-method calls, configuration and reflection leave no type name). Type names are resolved per project, so two projects declaring the same name no longer make it ambiguous. Findings never fail a check; `check-architecture` prints them (`dotnetReferences` in JSON and toon, SARIF rule `graph-it/csharp-undeclared-dependency`) and `architecture --level units` adds an **Undeclared** column. A C# file no project owns is a warning and its dead-code items never reach `high` (`outside-any-project`).
- **In the view:** the header counts `K undeclared · L unused refs` and a findings list sits under it (unused ones carry the low-confidence note); an undeclared unit edge is thick and labelled `! N · undeclared` (hover gives the pairs and the `ProjectReference` to add), a matrix cell shows `N!` with a warning frame, and the weak-edge filter never hides them.
- **Ignored on purpose:** `DisableTransitiveProjectReferences`, `PrivateAssets` and `ReferenceOutputAssembly` do not change what a reference reaches.
- **Packages and project properties (#896):** each project lists its NuGet packages and its `TargetFramework(s)`, `OutputType`, `RootNamespace` and `AssemblyName`, read from the `.csproj` and from the `Directory.Build.props` and `Directory.Packages.props` it inherits (the nearest one inside the workspace, and the parents it imports with the `GetPathOfFileAbove` idiom or an `<Import>` of a literal path). A package has a version and a source: `inline` (`Version` in the project), `central` (`PackageVersion` under central package management), `override` (`VersionOverride`) or `global` (`GlobalPackageReference`); a reference with no resolvable version shows `-`. `inheritedFrom` names the props file that set a value. Nothing is executed and no SDK or NuGet restore is needed.
- **Not evaluated, said in the output:** MSBuild conditions are never evaluated. A conditional package is listed and marked `(conditional)`; a property set only under a condition shows its candidates (`conditionally: net8.0, net48`), and the project is flagged as incomplete. Incomplete projects are grouped by reason in the CLI table **Incomplete project facts**, and in the `partial` field of `json`.
- **Packages and properties, not read:** `Directory.Build.targets`; props above the workspace root (a fixed note says so); computed `<Import>` paths, except `$(MSBuildThisFileDirectory)`, `$(MSBuildProjectDirectory)`, `$(MSBuildProjectName)` and the `GetPathOfFileAbove` idiom; environment variables and property functions (the text stays as written and the property is reported as unresolved where it reaches an output); `ImportDirectoryBuildProps=false`. An `<Import>` placed after a property in the same file is applied as if it came first. The evaluation is bounded per project and for the whole run: past the bound the remaining projects are flagged incomplete, never silently complete. There is no namespace-to-package mapping yet (#903).
- **File views (#958):** the same model feeds the file views (VS Code file graph, `graph-it tool analyze_dependencies` and `find_referencing_files`, MCP). A `.sln`/`.slnx` opens on its projects; a `.csproj` on its `ProjectReference` targets, its imports (including the implicit `Directory.Build.props`, `Directory.Build.targets` and `Directory.Packages.props`) and the `.cs` files it compiles; the reverse direction works on a `.csproj` and on a `.cs`. In the VS Code file graph, a compiled `.cs` or an imported file the view did not analyse has an expand button (tooltip *Load dependencies*) that loads its own dependencies; an empty result says *No dependencies found*, and a file that cannot be analysed shows the reason (file not found, permission denied, parse error) with its full error in the Graph-It-Live output. A missing target is a visible warning (unresolved imports, `notes`, and in VS Code a warning message with the problem count and the command that lists them). The MCP watcher reacts to `.sln`, `.slnx`, `.props`, `.targets`, `.projitems` and `.shproj` edits and skips `obj/` and `bin/`.
- **Not yet:** `obj/` global usings.

## Architecture rules

Declare your intended architecture in `graphit.architecture.json` at the workspace root: `elements` name sets of files, `rules` say what each may import, and `roles` declare what each unit is. The view lists each rule with its violations; `graph-it check-architecture` exits with 1 on a new `error` violation, so it can gate CI, with SARIF output for code scanning and a baseline for existing code. On existing code, `graph-it init` writes the config from today's imports, so only new drift fails, and reports quick wins and the reading of the dependency matrix. See [the config file](architecture.md#the-config-file) for a complete example.

<div align="center">
<img src="../media/architecture-rules-violations.gif" alt="Architecture view Rules panel: clicking a rule lists its violating file pairs, clicking a file opens it at the import" width="800"/>
</div>

*Write `graphit.architecture.json` at the workspace root, then click *Refresh*: click a rule to list the file pairs that break it, then a file to open it.*

<div align="center">
<img src="../media/cli-check-architecture-report.png" alt="Terminal running graph-it check-architecture on the rules test fixture: FAILED with 3 new error violations, a rules table, new violations grouped by rule with the importing line, one unmatched file, exit code 1" width="800"/>
</div>

*`graph-it check-architecture` on the rules test fixture: verdict, totals, rules table, then each new violation as `importing/file.ts:line → target`. Add `--verbose` to list baselined violations, `--format markdown` for a PR comment.*

## Before/after comparison in review-pr

`graph-it review-pr` compares the structure of the head with the base at the same two levels as the view: units, then the folder groups of each unit. It lists added, removed, renamed and changed units and groups, files that moved between them, and edges and cycles that appeared or were resolved. Items are matched by file overlap after Git rename detection, so a renamed folder is not a removal plus an addition. The comparison never changes the review score or gate. The same comparison can be drawn as one before/after SVG: `graph-it diagram --delta`, `graph-it review-pr --deltaSvg`, or the Review Gate `delta-diagram` input ([architecture delta](CLI.md#architecture-delta)). Fields, warnings and failure cases: [`review-pr`](CLI.md#review-pr).
