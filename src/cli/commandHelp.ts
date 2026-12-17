/**
 * Per-command help strings for "graph-it <command> --help"
 *
 * CRITICAL ARCHITECTURE RULE: This module is completely VS Code agnostic!
 */

const COMMAND_HELP: Record<string, string> = {
  context: `graph-it context — Retrieve unified graph context

Usage: graph-it context "<question>" [options]
       graph-it context --from <file#symbol|symbol> --to <file#symbol|symbol> [options]

Options:
  --mode <mode>          search|neighbors|path|impact|refactor|overview
  --seeds <endpoint>     Seed as file#symbol or symbol (repeatable)
  --relations <relation> Relation filter such as CALLS or IMPORTS (repeatable)
  --scope <glob>         Restrict results to a workspace-relative scope
  --depth <n>            Traversal depth (1-5)
  --max-nodes <n>        Maximum nodes (1-500)
  --token-budget <n>     Token budget (500-16000)
  --directed             Use directed traversal
  --cursor <cursor>      Continue a previous response
  --detail <level>       compact|standard|full (default: standard)
  --format <format>      text|json|toon (default: text)
  --workspace, -w        Workspace root directory (default: auto-detected)
  --help, -h             Show help

Examples:
  graph-it context "how does authentication reach the database" --mode search --scope 'src/**' --depth 2 --token-budget 2000 --format toon
  graph-it context --from 'src/api/controller.ts#UserController' --to 'DatabasePool' --mode path --format json
  graph-it context --seeds 'src/api/controller.ts#UserController' --seeds 'DatabasePool' --relations CALLS --directed
  graph-it context --mode impact --seeds 'src/api/controller.ts#UserController' --relations CALLS --scope 'src/**' --depth 3 --max-nodes 100 --token-budget 4000 --format json
  graph-it context "how does authentication reach the database" --scope 'src/**' --token-budget 2000 --format toon --cursor '<nextCursor>'
`,
  scan: `graph-it scan — Index/re-index the workspace

Usage: graph-it scan [options]

Optional: every analysis command indexes on demand and re-analyzes only changed
files. Use scan to warm the cache (CI) or print the index status; add --reindex
to rebuild from scratch when results look wrong.

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown (default: text)
  --help, -h        Show this help

Examples:
  graph-it scan
  graph-it scan --workspace /path/to/project
`,
  summary: `graph-it summary — Workspace overview with optional per-file codemap

Usage: graph-it summary [file] [options]

Arguments:
  file              Optional: generate detailed codemap for a specific file

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown (default: text)
  --help, -h        Show this help

Examples:
  graph-it summary
  graph-it summary src/index.ts
`,
  trace: `graph-it trace — Trace execution flow from a symbol

Usage: graph-it trace <file>#<symbol> [options]

Arguments:
  <file>#<symbol>   Entry symbol in format: path/to/file.ts#FunctionName

Options:
  --maxDepth N      Call depth to follow, 1-100 (default: 10)
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown|mermaid (default: text)
  --help, -h        Show this help

Examples:
  graph-it trace src/index.ts#main
  graph-it trace src/api.ts#handleRequest --format mermaid
`,
  explain: `graph-it explain — Analyze file logic (intra-file call hierarchy)

Usage: graph-it explain <file> [options]

Arguments:
  <file>            File to analyze

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown (default: text)
  --help, -h        Show this help

Examples:
  graph-it explain src/utils.ts
`,
  path: `graph-it path — Crawl dependency graph from an entry file

Usage: graph-it path <file> [options]

Arguments:
  <file>            Entry file to start crawling from

Options:
  --maxDepth N      Import depth to crawl, 1-100 (default: 50)
  --communities M   Community grouping: path (by folder, default) | louvain (by imports)
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown|mermaid (default: text)
  --help, -h        Show this help

Examples:
  graph-it path src/index.ts
  graph-it path src/index.ts --format mermaid
  graph-it path src/index.ts --communities louvain --format json
`,
  "path-in": `graph-it path-in — Find incoming dependencies for a target file

Usage: graph-it path-in <file> [options]

Arguments:
  <file>            Target file whose importers should be listed

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown|mermaid (default: text)
  --help, -h        Show this help

Examples:
  graph-it path-in src/index.ts
  graph-it path-in src/index.ts --format mermaid
`,
  "check-dependencies": `graph-it check-dependencies — Check incoming and outgoing dependencies

Usage: graph-it check-dependencies <file> [options]

Arguments:
  <file>            Target file to analyze

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown|mermaid (default: text)
  --help, -h        Show this help

Examples:
  graph-it check-dependencies src/index.ts
`,
  cycles: `graph-it cycles — List confirmed dependency cycles for a file

Usage: graph-it cycles <file> [options]

Arguments:
  <file>            Target file to inspect for cycles

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown (default: text)
  --help, -h        Show this help

Examples:
  graph-it cycles src/index.ts
`,
  architecture: `graph-it architecture — Build full workspace dependency architecture

Usage: graph-it architecture [options]

Options:
  --maxFiles N       Optional cap on analyzed source files
  --communities M    Community grouping: path (by folder, default) | louvain (by imports)
  --groups           Add groups, groupEdges and totals per community (json/toon);
                     group the mermaid/markdown diagram by community
  --level L          groups (same as --groups) | units: projects (else top-level
                     folders) with their layers, unit edges and cycles (json/toon)
  --folder K         Path mode: the level below a unit or folder key, as the view
                     draws it: its sub-folders and own files as groups (json/toon)
  --from K --to K    With --level units: the file pairs behind the unit edge
                     between these unit keys, sorted by target (json/toon)
  --matrix           Dependency structure matrix of the level (groups, --level
                     units or --folder): rows by layer, cycles together, cells =
                     file pairs row → column, Ce/Ca/instability (json/toon/csv)
  --coupling         Most coupled pairs of the level (file pairs both ways) and
                     files bridging 2+ other groups, with evidence file pairs
  --workspace, -w    Workspace root directory (default: auto-detected)
  --format, -f       Output format: text|json|toon|markdown|mermaid|csv (default: text)
  --help, -h         Show this help

Examples:
  graph-it architecture
  graph-it architecture --format mermaid
  graph-it architecture --maxFiles 2000
  graph-it architecture --communities louvain --format json
  graph-it architecture --groups --format toon
  graph-it architecture --groups --format mermaid
  graph-it architecture --level units --format toon
  graph-it architecture --level units --from apps/web --to packages/core --format json
  graph-it architecture --folder "(root)/analyzer" --format toon
  graph-it architecture --level units --matrix --format json
  graph-it architecture --matrix --format csv > matrix.csv
  graph-it architecture --level units --coupling --format toon
`,
  "check-architecture": `graph-it check-architecture — Check imports against declared architecture rules

Usage: graph-it check-architecture [options]

Reads graphit.architecture.json (elements selected by path patterns or units; forbid,
allowOnly and noCycles rules) and reports every file pair breaking a rule. Exits with 1
when an error-severity violation is not in the baseline, so it can gate CI.

In a .NET workspace it also lists the C# projects that use another project with no
ProjectReference (undeclared) and the references nothing uses (unused, low confidence), in
every format (JSON key dotnetReferences; SARIF rule graph-it/csharp-undeclared-dependency).
They never change the exit code.

Options:
  --config FILE      Rules file in the workspace (default: graphit.architecture.json)
  --baseline FILE    Accepted violations (default: graphit.architecture.baseline.json
                     when it exists); only violations absent from it count
  --update-baseline  Write every current violation to the baseline file and exit 0
  --verbose          text/markdown: also list accepted violations and the analysis context
  --workspace, -w    Workspace root directory (default: auto-detected)
  --format, -f       Output format: text|json|toon|markdown|sarif (default: text);
                     text and markdown are reports (markdown for a PR
                     comment); sarif lists the new violations on their importing line
  --help, -h         Show this help

Examples:
  graph-it check-architecture
  graph-it check-architecture --format sarif > architecture.sarif
  graph-it check-architecture --format markdown > architecture-report.md
  graph-it check-architecture --update-baseline
  graph-it check-architecture --config config/architecture.json --format json
`,
  decorators: `graph-it decorators — List TS/JS decorators and C# attributes, or check that a decorator is present

Usage: graph-it decorators [options]
       graph-it decorators --require NAME --scope PATH --target class|method [check options]

Lists every decorator applied to a class or a method, from the call graph index: the identity
follows aliases, namespace and default imports and barrels to the declaring module (local,
imported, global or unresolved, with a reason); arguments are kept as written and, when
static, as values (never evaluated). Decorators on properties, accessors, parameters and
class expressions are counted, not listed. Locations are 1-based: the decorator location is
the line and column of the @, the declaration location those of the declaration name.
A filter or scope matching nothing exits 1 naming the closest names or paths.

C# (.cs files): every attribute is listed, on any target (class, method, property, field,
event, parameter, return, assembly, module), with its arguments (named ones as name = value)
and resolvedType, the full type name when the workspace proves it. Authorize and
AuthorizeAttribute are one name. Identity is the workspace's, not a project's: a workspace
type from another file is "imported" and its reason says project scope not checked; a type
found only through a global using (a framework type) is "global", with no resolvedType.
C# check (--require): classes (records included) and methods are eligible; the attribute
counts on the declaration or on any part of a partial class. --require takes a name
(Authorize and AuthorizeAttribute are one name; Ns.Name pins the namespace) or a prefix
wildcard with * as last character (Http*, also in TS/JS). Framework attributes (ApiController,
HttpGet) are matched by name: add --requireModule with a workspace path to gate on a
workspace attribute. --publicOnly also leaves out non-public C# classes. An attribute
inherited from a base class in the workspace is listed as incomplete (base-class, with the
base in via), never satisfied or missing, except ApiController, Authorize, AllowAnonymous,
Route, Produces, ProducesResponseType and ProducesErrorResponseType (verified inherited): a
workspace base carrying one of them counts for its derived classes; partial-part-unread and assembly-attribute are
incomplete too. Limits (printed as "Limitations" when they apply): a base class outside the
workspace is not read; classes left out of the --inClassDecorator selection may carry it
through a base or an [assembly: X] attribute; an attribute from a referenced assembly cannot be
proved to come from --requireModule; a C# class index over its read limit.

Check mode (--require): every eligible class or method in --scope must carry the decorator.
Each one is satisfied, satisfied by class, missing (proven absent) or incomplete (identity
not proven); files that failed to index or parse are listed, never read as checked.
Declared members only, no inheritance for TS/JS; C# base classes are read inside the
workspace. Exit 1 when one is missing (report on stdout), 0
otherwise, even with incomplete ones; exit 2 when the name has several modules in scope.
CI gate: a file that cannot be checked (parse error, attribute written in an inactive #if,
over the size or attribute limits) is listed in incompleteFiles and does not change the exit
code. A gate that must not be bypassed also fails on counts.incomplete > 0, on
incompleteFiles.count > 0 or on a limitation about the left-out classes or the index read
limit (read them with --format json).

Options:
  --decorator NAME   Decorator name; an alias import matches by its imported name
  --module MODULE    With --decorator: workspace-relative path (src/auth.ts) or package
                     specifier (@nestjs/common); a relative specifier (./auth) is refused
  --scope PATH       Workspace-relative file, directory or glob (default: the workspace)
  --target KIND      class or method (TS/JS counts of other targets, and C# attributes on
                     other targets, are not filtered)
  --limit N          Applications per page, 1 to 1000 (default: 100)
  --offset N         Applications to skip, e.g. the nextOffset of the previous page

  --workspace, -w    Workspace root directory (default: auto-detected)
  --format, -f       Output format: text|json|toon|markdown (default: text); text groups
                     the applications by file, one line each, arguments cut at 80 characters
  --help, -h         Show this help

Check options (need --require, --scope and --target):
  --require NAME                 Decorator every eligible declaration must carry (prefix wildcard Http*)
  --requireModule MODULE         Module of --require (path or package specifier)
  --inClassDecorator NAME        Only classes carrying NAME, or the methods of those classes
  --inClassDecoratorModule MODULE  Module of --inClassDecorator
  --classSatisfies               --target method: the decorator on the class satisfies its methods
  --publicOnly                   Leave out private, protected and #name methods; C#: non-public classes too
  --excludeName NAME             Class, method or Class.method to leave out; repeatable

Examples:
  graph-it decorators
  graph-it decorators --decorator Injectable --format json
  graph-it decorators --decorator Auth --module @nestjs/common --target method
  graph-it decorators --scope "src/**/*.controller.ts" --limit 50 --offset 50
  graph-it decorators --require Injectable --scope "src/**" --target class --excludeName AppModule
  graph-it decorators --require UseGuards --scope "src/**/*.controller.ts" --target method --inClassDecorator Controller --publicOnly
`,
  init: `graph-it init — Generate an architecture guard from the current code

Usage: graph-it init [options]

Writes graphit.architecture.json from the code as it is today: one element per unit
(graph-it architecture --level units), one allowOnly rule per unit listing the units it
imports today, and one noCycles rule over the units in no cycle. Every current violation
goes to graphit.architecture.baseline.json, so graph-it check-architecture passes and only
new drift fails. An existing config keeps all its elements and rules: generated ones are
only added. Then prints the guard snippets (pre-commit, CI, SARIF), the quick wins ranked
by effort (cheap cycle breaks, mutual imports, weak unit dependencies, dead code) and the
reading of the unit dependency matrix.

An existing config or baseline is never overwritten without a confirmation: in a terminal,
init shows the changes and asks (default: no), keeping *.bak copies; outside a terminal
(CI, agent, pipe) it writes nothing to them and still prints the report.

Options:
  --yes              Confirm overwriting an existing config or baseline without a prompt
  --dry-run          Write no rules file, diagram or report; print the changes and
                     the report
  --output DIR       Also write report.md and SVG diagrams (units, matrix, hot-spot
                     folders) to this workspace directory
  --focus NAME       Restrict the report and the diagrams to one unit, package name or
                     folder and its direct neighbours; the rules files still cover the
                     whole workspace
  --workspace, -w    Workspace root directory (default: auto-detected)
  --format, -f       Output format: text|markdown|json|toon (default: text)
  --help, -h         Show this help

Examples:
  graph-it init
  graph-it init --dry-run --format markdown > architecture-assessment.md
  graph-it init --output architecture-report
  graph-it init --focus apps/api --output architecture-report
  graph-it init --yes --format json
`,
  diagram: `graph-it diagram — Write a static architecture diagram, or the call flow or sequence of one symbol

Usage: graph-it diagram [dir] [options]
       graph-it diagram --view flow <file#symbol> [--maxSteps N] [--startLine N] [options]
       graph-it diagram --view sequence <file#symbol> [--depth N] [--maxMessages N]
                        [--participants file|class] [--startLine N] [options]
       graph-it diagram --spec <file.json> [options]
       graph-it diagram --delta --base <git-ref> [--head <git-ref>] [--theme light|dark] [--output <file.svg>|-]

Draws one level of the architecture as the Architecture view lays it out: the units (layers
top to bottom, layer 0 at the bottom, cycles outlined, stroke width = file pairs), the groups
of one unit or folder, or their dependency matrix. The output has no script and no external
URL: drop it in a README, a wiki or a pull request. At most 60 units or groups are drawn.

--view flow draws the calls of one entry symbol from the call graph index: one column per
step in call order (a step is one file's symbols), one row per lane (main, alternative,
error) read from the call sites of TypeScript, JavaScript and Python.

--view sequence draws the same calls in order: one lifeline per file (or per class), one
message per call depth-first, activation bars from each call to its last sub-call, and the
alt / opt / loop / catch fragments read from the call sites of TypeScript, JavaScript and
Python. --format mermaid writes it as a Mermaid sequenceDiagram that GitHub renders. Not
drawn: calls through dynamic dispatch or a library callback, code in node_modules, and
return values.

--spec redraws a spec written by --format diagram-spec after an agent or a person rewrote
its texts. Only these may change: in a flow spec, node title and subtitle, edge label,
caption.title and caption.caption; in a sequence spec, participant title, message label,
operand guard, caption.title and caption.caption; in an architecture spec, node label,
caption.title and caption.caption. Everything else (ids, nodes, edges, lanes, files, lines,
counts) must still match the current index, or the command stops with the JSON path that
differs: export the spec again when the code changed. The spec says what it draws (kind
"flow": its entry symbol and maxSteps; kind "sequence": its entry symbol, depth,
maxMessages and participantsBy; else its level and scope), so --spec takes no --view,
--folder, dir, file#symbol, --maxSteps, --depth, --maxMessages, --participants or
--startLine. Texts longer than their box are cut with "…" and the output names them.

Arguments:
  dir                Workspace directory whose level is drawn, as --folder draws its key
                     (a unit root: the unit's groups); . draws the units
  file#symbol        With --view flow or sequence: the entry symbol and its file, in the
                     workspace

Options:
  --view VIEW        units|folder|matrix|flow|sequence (default: units, or folder with dir
                     or --folder); matrix draws the units, or with --folder that folder's
                     groups; flow draws the call flow of file#symbol, sequence its calls
  --maxSteps N       With --view flow: most steps drawn, 1 to 12 (default: 8); a note
                     counts the callees left out
  --depth N          With --view sequence: deepest call level drawn, at least 1
                     (default: 3); a note counts the calls left out
  --maxMessages N    With --view sequence: most messages drawn, 1 to 60 (default: 30)
  --participants BY  With --view sequence: file|class, one lifeline per file (default) or
                     per class for methods; at most 12 lifelines are drawn
  --delta            Draw the before/after structure diff of two Git refs as one SVG
                     (architecture-delta.svg): units and unit edges added, removed or
                     rewired, cycles, rule violations. Needs --base; writes --format svg
                     only and refuses the other options of the views. Nothing changed:
                     no file, a line saying so, exit 0
  --base REF         With --delta: the Git ref to compare from (branch, tag or commit)
  --head REF         With --delta: the Git ref to compare to (default: HEAD)
  --startLine N      With --view flow or sequence: declaration line of the symbol, 1-based
                     (the editor line), to pick one of several same-name symbols
  --folder KEY       Unit or folder key, as graph-it architecture --folder takes it
  --spec FILE        Annotated diagram-spec JSON in the workspace: draw its texts on the
                     current index (see above); --rules, --config and --baseline apply to
                     an architecture spec, as at its export
  --format, -f       html|svg|diagram-spec|mermaid (default: html, or svg when --output ends
                     with .svg, mermaid when it ends with .mmd); the HTML page follows the
                     reader's light or dark scheme; mermaid with --view sequence only
  --theme THEME      light|dark colours of --format svg (default: light)
  --output FILE      File in the workspace, relative to its root (default:
                     architecture.html or architecture.svg, flow.html or flow.svg for
                     --view flow or a flow spec, sequence.html, sequence.svg or
                     sequence.mmd for --view sequence or a sequence spec); - writes to stdout
  --rules            Draw the violations of graphit.architecture.json in the error
                     colour, their rule names in the legend
  --config FILE      Rules file in the workspace, with --rules
  --baseline [FILE]  With --rules: draw the violations the baseline accepts apart
                     (default file: graphit.architecture.baseline.json, which
                     must then exist)
  --workspace, -w    Workspace root directory (default: auto-detected)
  --help, -h         Show this help

Examples:
  graph-it diagram
  graph-it diagram --format svg --theme dark --output docs/architecture.svg
  graph-it diagram packages/core --rules --baseline
  graph-it diagram --folder packages/core --view matrix
  graph-it diagram --view matrix --format svg --output - > matrix.svg
  graph-it diagram --view flow src/cli/index.ts#main --format svg --output docs/main-flow.svg
  graph-it diagram --view flow src/app.ts#start --startLine 42 --maxSteps 12
  graph-it diagram --view flow src/app.ts#start --format diagram-spec --output start.json
  graph-it diagram --spec start.json --format svg --output docs/start-flow.svg
  graph-it diagram --view sequence src/cli/index.ts#main --format svg --output docs/main.svg
  graph-it diagram --view sequence src/app.ts#start --depth 2 --participants class --format mermaid --output -
  graph-it diagram --delta --base origin/main --output docs/architecture-delta.svg
`,
  check: `graph-it check — Find unused exported symbols in the workspace, a folder or a file

Usage: graph-it check [<file>|<folder>] [options]

Arguments:
  <file>|<folder>   File or folder to check (default: the whole workspace)

Options:
  --minConfidence L Lowest confidence listed: high|medium|low (default: high).
                    high: imported file, no use of the export found: a deletion candidate.
                    medium: test-only use, computed import, decorator, name written again
                    in its file (Rust: in another file), or a test file.
                    low: nothing imports the file (entry point, script, config), review only.
                    Unlisted items are counted in byConfidence.
  --verbose         Workspace or folder scan: also list as excluded the unused exports left
                    out, with why: the manifest field that declares them
                    (declared:package.json#main, #exports["./x"], pyproject.toml#project.scripts.x,
                    Cargo.toml#lib, serverless.yml / SAM template.yaml handlers, ...), a
                    graphql-codegen output (generated:codegen.yml#generates[...]), a Rust
                    attribute, or convention:framework-default-export.
  --unreferencedFiles
                    Workspace or folder scan: list whole files no production file imports
                    instead of unused exports. low (no-importer): nothing imports the file;
                    medium (test-only-use): only tests do. --minConfidence defaults to low.
                    Test files, manifest entry points, files named by path elsewhere (CI
                    workflows, Makefile, scripts), JSX/Vue default exports, framework routes
                    (Next.js, SvelteKit, Nuxt...), import.meta.glob targets, .d.ts, *.config.*
                    and git-ignored files are left out (listed as excluded with --verbose).
                    Files only dead files and tests import follow (cascade, via), and each
                    dead file names its tests that import nothing else (tests).
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown (default: text)
  --help, -h        Show this help

Examples:
  graph-it check
  graph-it check src/api.ts
  graph-it check src --minConfidence low --format json
  graph-it check --verbose --format json
  graph-it check src --unreferencedFiles --format markdown
`,
  "review-pr": `graph-it review-pr — Review a Git diff against a base ref

Usage: graph-it review-pr --base <git-ref> [options]

Options:
  --base <ref>       Required: Git ref to diff against (e.g. origin/main)
  --head <ref>        Optional: Git ref for the changed side (default: working tree)
  --depth N            Optional: max dependency-impact traversal depth
  --maxFiles N         Optional: cap on changed files analyzed (default: 200);
                       --max-files is accepted too
  --deltaSvg FILE      Optional: also write the before/after architecture diagram of the
                       diff to FILE (a .svg of the workspace), only when the structure
                       or the rules verdict changed; stdout still holds the review
  --workspace, -w      Workspace root directory (default: auto-detected)
  --format, -f         Output format: text|json|toon|markdown|sarif (default: text);
                       sarif lists the new violations of graphit.architecture.json
  --help, -h           Show this help

With graphit.architecture.json, the review also checks its rules on the base and
on the head and reports new, resolved and unchanged violations per rule.

Examples:
  graph-it review-pr --base origin/main
  graph-it review-pr --base origin/main --head HEAD --format markdown
`,
  query: `graph-it query — Query the codebase with natural language

Usage: graph-it query "<question>" [options]

Arguments:
  <question>          Natural language question about the codebase

Options:
  --depth N            Optional: call-graph traversal depth (default varies)
  --token-budget N     Optional: cap on response size
  --workspace, -w      Workspace root directory (default: auto-detected)
  --format, -f         Output format: text|json|toon (default: text)
  --help, -h           Show this help

Description:
  Uses ANTHROPIC_API_KEY (claude-haiku-5-5) or OPENAI_API_KEY +
  OPENAI_BASE_URL + OPENAI_MODEL when set. Falls back to heuristic
  keyword analysis (with a stderr warning) when no key is configured,
  or when the configured provider fails (stderr says why).

Examples:
  graph-it query "how does Spider crawl files"
  graph-it query "what calls CallGraphIndexer" --depth 3
`,
  wiki: `graph-it wiki — Generate a navigable markdown wiki from the call graph

Usage: graph-it wiki [options]

Options:
  --output <dir>       Output directory inside the workspace; relative paths
                       resolve against the workspace root (default: wiki)
  --force              Replace existing index.md/articles the wiki did not generate
  --scope <rel-path>   Restrict wiki to a relative path within the workspace
  --exclude <pattern>  Glob-like pattern to exclude (repeatable)
  --top N              Number of top hub files to include, 1-50 (default: 10)
  --workspace, -w      Workspace root directory (default: auto-detected)
  --format, -f         Output format: markdown|json|toon (default: markdown)
  --help, -h           Show this help

Description:
  tests/, dist/, *.test.ts and similar are excluded automatically unless
  --exclude is passed, which replaces the default exclusions.
  --output outside the workspace, or through a symbolic link that leaves it,
  is rejected. Existing files without the generated-file marker are never
  replaced unless --force is passed; symbolic links are never written through.

Examples:
  graph-it wiki
  graph-it wiki --output docs/wiki --top 15
  graph-it wiki --scope src/analyzer --exclude "**/*.spec.ts"
`,
  stats: `graph-it stats — Session token stats

Usage: graph-it stats [options]

Options:
  --stats-dir <dir>    Directory containing session stats files (default: ~/.graph-it/stats)
  --format, -f         Output format: text|json|markdown (default: text)
  --help, -h           Show this help

Description:
  Reports TOON encoding size vs. JSON equivalent and LLM usage recorded
  across CLI/MCP sessions. Does not require a workspace scan.

Examples:
  graph-it stats
  graph-it stats --format json
`,
  export: `graph-it export — Export dependency graph as standalone HTML

Usage: graph-it export [scope] [options]

Arguments:
  [scope]              Optional: relative path to scope the exported graph to

Options:
  --output, -o <file>  .html file in the workspace, relative to its root (default:
                       graph.html); - writes to stdout
  --communities <mode>  Community grouping: path (by folder, default) | louvain (by imports)
  --format, -f          html, the only format (default: html)
  --workspace, -w       Workspace root directory (default: auto-detected)
  --help, -h            Show this help

Examples:
  graph-it export --format html
  graph-it export src/analyzer --format html --output analyzer.html
  graph-it export --format html --communities louvain
`,
  serve: `graph-it serve — Launch MCP stdio server

Usage: graph-it serve [options]

Options:
  --workspace, -w   Workspace root directory (default: auto-detected)
  --no-skills       Do not serve the bundled agent skills (MCP Skills extension);
                    for clients that already load them, such as the Agent Plugin
  --help, -h        Show this help

MCP Client Configuration:
  Claude Code CLI:
    claude mcp add graph-it -- graph-it serve

  VS Code (.vscode/mcp.json):
    {
      "servers": {
        "graph-it-live": {
          "type": "stdio",
          "command": "graph-it",
          "args": ["serve"],
          "env": { "WORKSPACE_ROOT": "\${workspaceFolder}" }
        }
      }
    }

  Cursor (.cursor/mcp.json):
    {
      "mcpServers": {
        "graph-it-live": {
          "type": "stdio",
          "command": "graph-it",
          "args": ["serve"],
          "env": { "WORKSPACE_ROOT": "\${workspaceFolder}" }
        }
      }
    }

  Codex CLI:
    codex mcp add graph-it-live --env WORKSPACE_ROOT=/path/to/project -- graph-it serve

  Codex config (~/.codex/config.toml or .codex/config.toml):
    [mcp_servers.graph-it-live]
    command = "graph-it"
    args = ["serve"]

    [mcp_servers.graph-it-live.env]
    WORKSPACE_ROOT = "/path/to/project"

Examples:
  graph-it serve
  graph-it --workspace /path/to/project serve
  graph-it serve --no-skills
`,
  tool: `graph-it tool — Invoke any MCP tool directly

Usage: graph-it tool <name> [--<param>=<value> | --<param> <value>...] [options]
       graph-it tool <name> --help
       graph-it tool --list

Arguments:
  <name>            MCP tool name (see --list for all available tools)

Options:
  --list            List all available MCP tools with descriptions
  --args '<json>'   Pass parameters as a JSON object; named --<param> flags
                    are merged in and override matching keys (max 256 KiB)
  --args-file <path> Same JSON object read from a file inside the workspace
                    (max 256 KiB); not combinable with --args
  --workspace, -w   Workspace root directory (default: auto-detected)
  --format, -f      Output format: text|json|toon|markdown|mermaid (default: text)
  --help, -h        Show this help

Examples:
  graph-it tool --list
  graph-it tool get_index_status
  graph-it tool analyze_dependencies --filePath=/abs/path/file.ts
  graph-it tool analyze_dependencies --filePath /abs/path/file.ts
  graph-it tool generate_codemap --help
  graph-it tool crawl_dependency_graph --entryFile=/abs/path/file.ts
  graph-it tool analyze_dependencies --args '{"filePath":"/abs/path/file.ts"}'
  graph-it tool query_call_graph --filePath=/abs/path/file.ts --symbolName=handle --direction=callers --depth=1
  graph-it tool graph_context --question="what calls the request handler" --scope='src/**' --format=toon
  graph-it tool graph_context --args '{"mode":"path","from":{"filePath":"src/api.ts","symbolName":"handle"},"to":{"filePath":"src/db.ts","symbolName":"query"},"directed":true,"format":"toon"}' --format toon
`,
  install: `graph-it install — Install CLI to system PATH

Usage: graph-it install [options]

Options:
  --help, -h        Show this help

Description:
  Adds the graph-it binary to your system PATH so it can be invoked from
  anywhere without npx. This is a VS Code opt-in convenience command.

Examples:
  graph-it install
`,
  update: `graph-it update — Update to the latest version

Usage: graph-it update [options]

Options:
  --help, -h        Show this help

Description:
  Checks the npm registry for the latest version of @magic5644/graph-it-live
  and runs "npm install -g @magic5644/graph-it-live@<latest>" if an update is
  available. Requires an active internet connection and npm in PATH.

Examples:
  graph-it update
`,
};

const FALLBACK_HELP = `graph-it <command> --help

Run "graph-it --help" to see all available commands.
`;

/** Commands that never read the workspace index: --reindex and --no-cache do nothing there. */
const INDEX_FREE = new Set(["install", "update", "stats", "serve"]);

const INDEX_OPTIONS = `
Index cache:
  --reindex         Discard the cached index and reviews, rebuild the index
  --no-cache        Neither read nor write the index and review cache (also GRAPH_IT_NO_CACHE=1)
`;

export function getCommandHelp(command: string): string {
  const help = COMMAND_HELP[command];
  if (help === undefined) return `Unknown command "${command}".\n\n${FALLBACK_HELP}`;
  return INDEX_FREE.has(command) ? help : help + INDEX_OPTIONS;
}
