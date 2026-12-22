# Graph-It-Live CLI command reference

Read on demand from the `graph-it-live` skill. Options below were checked against `graph-it --help`
and `graph-it <command> --help`. Confirm with that help when the installed version differs.

## Workspace root

Imports that resolve outside the workspace root are skipped. Without `--workspace`, the CLI uses the
nearest directory, from the current one upward, holding a project marker of a supported language
(`package.json`, `tsconfig.json`, `jsconfig.json`, `deno.json(c)`, `pyproject.toml`, `setup.py`,
`setup.cfg`, `requirements.txt`, `Pipfile`, `Cargo.toml`, `go.mod`, `go.work`, `pom.xml`,
`build.gradle(.kts)`, `settings.gradle(.kts)`, `*.csproj`, `*.sln`, `*.slnx`,
`Directory.Build.props`). Outside any project (a home directory, `/`) it exits with code `3` before
reading a file. `graph-it -w <dir>` forces the root: it is used exactly as given, marker or not, and
`.graph-it/` (index + cache) is created there.

For impact, dependents and cross-package questions in a monorepo, pass the monorepo root with
`graph-it -w <monorepoRoot> ...` instead of `cd` into a package. If a command warns that imports resolve
outside the workspace root, answers cover that root only (`graph-it tool get_index_status` reports
`outOfRootImports` and `monorepoRoot`): rerun with the `--workspace` it names or state the limitation.

Global flags: `--reindex` discards the cached index and rebuilds it; `--no-cache` neither reads nor
writes the cache (also `GRAPH_IT_NO_CACHE=1`).

## Bounded graph context

```bash
graph-it context "how does authentication reach the database" --mode search --scope 'src/**' --depth 2 --detail compact --token-budget 2000 --format toon
graph-it context --mode impact --seeds 'src/api.ts#handle' --relations CALLS --depth 3 --detail compact --token-budget 4000 --format toon
graph-it context --from 'src/api.ts#handle' --to 'DatabasePool' --mode path --detail compact --format toon
```

- `--mode`: `search|neighbors|path|impact|refactor|overview`.
- `--seeds` (repeatable) and `--from`/`--to` take `file#symbol` or `symbol`.
- `--relations` (repeatable, e.g. `CALLS`, `IMPORTS`), `--scope <glob>`, `--depth 1-5`,
  `--max-nodes 1-500`, `--token-budget 500-16000`, `--directed`, `--detail compact|standard|full`.
- `truncated=true` returns `nextCursor` and `omitted` counts. See "Budgets and complete results" below.

### Budgets and complete results

Every CLI call costs a turn and an index load, so size the budget to answer in one call:

1. Pick the budget for the task: about 2000 to locate code, 4000-8000 for impact or refactor, 16000 at most.
2. On `truncated=true`, stop if the seeds and top-ranked nodes already answer.
3. Otherwise narrow the request (`--scope`, `--seeds`, `--relations`, `--depth`): cheaper than reading more.
4. When every result is needed (importers before a refactor, all callers before a deletion), rerun once
   with `--token-budget 16000`; page with `--cursor <nextCursor>` only if that is still truncated.
   Pages do not repeat nodes.
5. `--mode search` ranks the whole graph: never page it to the end.

`query_call_graph --tokenBudget=0` returns every caller in one call; with a budget, pass `nextOffset`
as `--offset`. `get_impact_analysis` has no budget and returns the whole result.

`graph-it query "<question>"` (`--depth`, `--token-budget`, `--format text|json|toon`) answers in
natural language. It uses `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` when set and falls back to keyword
heuristics with a stderr warning. Treat its answer as a hypothesis; confirm with deterministic
commands.

## Files and symbols

```bash
graph-it summary --format toon                  # workspace overview
graph-it summary src/api.ts --format toon       # per-file codemap: exports, internals, dependencies, dependents, call flow, cycles
graph-it explain src/server.ts --format toon    # intra-file call hierarchy: symbols, call edges, internal cycles
graph-it trace src/index.ts#main --format toon  # call chain from <file>#<symbol>, relative or absolute path
graph-it path src/index.ts --format toon        # transitive imports from an entry file (--communities path|louvain)
graph-it path-in src/index.ts --format toon     # who imports this file
graph-it check-dependencies src/index.ts --format toon   # incoming and outgoing dependencies
graph-it cycles src/index.ts --format toon      # confirmed dependency cycles for a file; cycleKinds tags each runtime or type-only (typeOnlyCycleCount)
graph-it check src/api.ts --format toon         # unused exports of one file
graph-it decorators --decorator Injectable --format toon   # TS/JS decorators and C# attributes (--module, --scope, --target)
graph-it decorators --require UseGuards --scope "src/**/*.controller.ts" --target method --inClassDecorator Controller   # check: exit 1 when one is missing
```

`graph-it decorators` (CLI 1.27.0 or later) reads the call graph index: each application has its
identity (`local`, `imported` with the declaring module after aliases and barrels, `global`,
`unresolved` with a reason), its arguments as written and, when static, as values, and 1-based
locations (the `@`, the declaration name). Property, accessor and parameter decorators are counted
in `unsupported`, not listed. `--module` takes a workspace path or a package specifier and needs
`--decorator`; a filter that matches nothing exits 1 with the closest names.

With `--require <name>` (plus the required `--scope` and `--target class|method`) the command checks
that every eligible class or method carries the decorator: each one is `satisfied`, `satisfiedByClass`
(`--classSatisfies`), `missing` or `incomplete` (identity not proven). Exit 1 when one is missing
(report on stdout), 0 otherwise, 2 when the name has several modules in scope (`--requireModule`).
TS/JS: declared members only, no inheritance. C# (CLI 1.27.0 or later): attributes of workspace base
classes are read; an unproven base is `incomplete`. Narrow with `--inClassDecorator`, `--publicOnly`, `--excludeName`.

## `graph-it tool <name>`

`graph-it tool <name>` invokes an analysis tool directly; `graph-it tool <name> --help` lists its
parameters. Pass `--<param>=<value>` or `--<param> <value>`; arrays and objects are JSON;
`--args '<json>'` passes the whole object. Path parameters are documented as absolute; workspace-
relative paths are also resolved. Inventory checked with `graph-it tool --list`:

`graph_context`, `analyze_dependencies`, `crawl_dependency_graph`, `find_referencing_files`,
`verify_dependency_usage`, `resolve_module_path`, `get_index_status`, `invalidate_files`,
`rebuild_index`, `get_symbol_graph`, `find_unused_symbols`, `trace_function_execution`,
`analyze_breaking_changes`, `get_impact_analysis`, `generate_codemap`, `query_call_graph`,
`scan_dead_code`, `explore_architecture`, `check_architecture`, `find_decorators`,
`export_architecture_diagram`.

```bash
graph-it tool analyze_dependencies --filePath=/abs/src/a.ts --format toon
graph-it tool find_referencing_files --targetPath=/abs/src/a.ts --format toon
graph-it tool verify_dependency_usage --sourceFile=/abs/src/b.ts --targetFile=/abs/src/a.ts --format toon
graph-it tool generate_codemap --filePath=/abs/src/a.ts --format toon
graph-it tool query_call_graph --filePath=/abs/src/a.ts --symbolName=fn --direction=callers --depth=1 --tokenBudget=2000 --format toon
graph-it tool get_impact_analysis --filePath=/abs/src/a.ts --symbolName=fn --includeTransitive=true --maxDepth=3 --format toon
graph-it tool find_unused_symbols --filePath=/abs/src/a.ts --format toon
graph-it tool scan_dead_code --scopePath=/abs/src --maxFiles=500 --format toon
graph-it tool analyze_breaking_changes --args '{"filePath":"/abs/src/a.ts","symbolName":"fn","oldContent":"...","newContent":"..."}' --format toon
```

- `query_call_graph`: `--direction callers|callees|both` (default both), `--depth 1-10` (default 2),
  `--includeTypeOnly=true` adds type-only `USES` edges, `--tokenBudget` (default 4000, `0` = no limit) with `--offset <nextOffset>` paging.
  A bare name shared by several symbols returns `reason=ambiguous` with candidates; pick one with
  `--symbolId` or `--startLine` (1-based, the editor line; ids are opaque). Call sites are not all symbol references.
  Auto-imports declared in `.nuxt/imports.d.ts`, `auto-imports.d.ts` or `components.d.ts` link like imports;
  other unimported names in a module stay unresolved.
- `get_impact_analysis`: `--includeTransitive` (default false), `--maxDepth 1-20` (default 3).
- `scan_dead_code` is workspace-wide (or `--scopePath`); `find_unused_symbols` is per-file;
  `graph-it check` takes a file, a folder or nothing. All take `--minConfidence high|medium|low`
  (default `high`: the file is imported and no importer uses the export); `byConfidence` counts the rest.
  Exports a manifest declares (package.json, pyproject/setup, Cargo lib, serverless.yml / SAM
  handlers), graphql-codegen outputs or JSX/Vue defaults are left
  out; `--verbose` (`--verbose=true` for `scan_dead_code`) lists them as `excluded` with their `reason`.

## Architecture

```bash
graph-it architecture --level units --format toon              # projects (else top-level folders), layers, unit edges, cycles
graph-it architecture --groups --format toon                   # folder groups, groupEdges, totals
graph-it architecture --folder "(root)/src" --format toon      # one level below a unit or folder key
graph-it architecture --level units --from apps/web --to packages/core --format toon   # file pairs behind a unit edge
graph-it architecture --level units --matrix --format toon     # dependency structure matrix (--format csv only for a spreadsheet export)
graph-it architecture --level units --coupling --format toon   # most coupled pairs + files bridging 2+ units, with evidence file pairs
graph-it architecture --maxFiles 300 --format toon             # cap analyzed files on a large workspace
```

Step by step instead of the whole graph: `graph-it tool explore_architecture` (summary), then
`--group=<key>` (files and boundary), then `--from=<key> --to=<key>` (file pairs, paged by
`--limit`/`--offset`). `--view=matrix` or `--view=coupling` returns the whole level's matrix or
its most coupled pairs and bridging files. It returns TOON by default (`--response_format`).

When `graphit.architecture.json` declares rules, `graph-it check-architecture --format toon` checks
every static import. It exits 1 on an `error` violation absent from
`graphit.architecture.baseline.json`; `--update-baseline` accepts the current violations, `--verbose`
lists accepted ones, `--config`/`--baseline` pick other files, `--format sarif` feeds code scanning.

No rules file yet: `graph-it init` (CLI 1.25.0 or later) writes `graphit.architecture.json` from
today's imports (one `allowOnly` rule per unit, `noCycles` over the units in no cycle) so the check
passes now and only new drift fails, then prints a five-line summary, the dead files by unit (most
lines first), the cycles to cut and other quick wins ranked by gain / effort (mutual imports grouped
by hot spot file), hubs, a glossary, and the guard snippets last (summary, dead files and ranking: CLI
1.25.1 or later). `--dry-run` writes nothing; `--output <dir>` adds `report.md`, SVG diagrams and an
explorable `index.html`; `--focus <unit|package|folder>` restricts the report and diagrams to it and
its direct neighbours. It never overwrites an existing config or baseline without
confirmation: outside a terminal (agent, CI) it then writes nothing unless `--yes`, and still prints
the report. CLI 1.25.3 or later counts runtime, type-only (`import type`, Python `if TYPE_CHECKING:`)
and lazy (`import()` only) cycles apart, and only runtime cycles can be the top action; each quick win
and matrix finding carries a `next` command, and the JSON adds a `matrixGuide`. CLI 1.25.4 or later:
a unit is any folder holding a project manifest (`package.json`, `pyproject.toml`, `go.mod`,
`Cargo.toml`, `*.csproj`, `pom.xml`...), files outside every project stay in `(root)`; headings say
what they count and how many are shown (`Dead files: 235 files in 22 units`, `Cycles to cut: 50 (20
shown)`); `report.md` and `index.html` list every item (the terminal the first 20, capped sub-lines
point to the item's `next:` command or to `index.html`); a dead file is never also a `dead-code` lead.

## Diagrams for humans (CLI 1.23.0 or later)

```bash
graph-it diagram --format svg --rules --output docs/architecture.svg
graph-it diagram --format diagram-spec --output -
graph-it diagram --delta --base <ref> [--head <ref>]
```

`--delta` (CLI 1.26.2 or later) draws a before/after SVG of two Git refs; nothing is written when the
architecture did not change.

`graph-it diagram` writes a static, script-free SVG or HTML file of the units, one folder
(`--folder <key>` or a `[dir]` argument) or their matrix (`--view matrix`); `--theme light|dark` for
SVG. `--rules` draws violations in red; `--baseline` draws accepted ones apart. The file stays inside
the workspace; `--output -` prints it.

`graph-it diagram --view flow <file#symbol>` draws one entry symbol's calls left to right in at most
`--maxSteps` steps (1-12, default 8), one lane per path (main, alternative, error); `--startLine <n>`
(1-based) picks one of several homonyms; formats svg, html, diagram-spec (`kind: "flow"`). MCP:
`export_architecture_diagram` with `view: "flow"`, `filePath`, `symbolName`, `startLine`, `maxSteps`.

`graph-it diagram --view sequence <file#symbol>` draws the same calls as a UML sequence: one lifeline
per file (`--participants class` for one per class), one message per call in call order, activation
bars, and `alt`/`opt`/`loop`/`catch` fragments with their guards; `--depth` and `--maxMessages`
(up to 60) bound it, `--startLine` picks a homonym. Formats svg, html, diagram-spec
(`kind: "sequence"`) and `mermaid` (a `sequenceDiagram` GitHub renders in a PR or README; `mermaid`
is refused for every other view). MCP: `view: "sequence"`, plus `diagramFormat: "mermaid"`.

To explain a flow, a sequence or a level in plain language (CLI 1.26.0 or later): export it with
`--format diagram-spec --output x.json`, rewrite only its texts (flow: `nodes[].title`,
`nodes[].subtitle`, `edges[].label`, `caption.title`, `caption.caption`; sequence:
`participants[].title`, `messages[].label`, `fragments[].operands[].guard`, `caption.title`,
`caption.caption`; level: `nodes[].label`,
`caption.title`, `caption.caption`), then `graph-it diagram --spec x.json --format svg --output y.svg`
(MCP: `spec`). Never add, remove or rename a node or edge, nor change lanes, lines or counts: the spec
is compared with the current index and any other change fails with its JSON path. `--spec` takes no
`--view`, `--folder`, dir, `file#symbol`, `--maxSteps`, `--depth`, `--maxMessages`, `--participants`
or `--startLine`; pass the export's `--rules`
flags for a level. Keep titles under 32 characters, edge labels under 20: longer ones are cut and named.

For a polished or branded diagram, pass the `diagram-spec` JSON (add `--rules`, `--folder <key>`) to
an available diagram skill (`diagram-design`, `architecture-diagram`, `archify`). The spec lists every
node (label, layer, file count, role), layers, weighted edges, cycles, broken rules and caption lines
(`schemas/diagram-spec.schema.json`). Draw only listed nodes and edges and keep their counts. Older
CLIs: use `graph-it architecture --groups --format json` and its `groups`, `groupEdges`, `context`.
Runtime flows come from `graph-it trace` and are static analysis, not observed execution.

Mermaid for a human: `graph-it trace <file>#<symbol> --format mermaid`, `graph-it path <file> --format
mermaid`, `graph-it architecture --groups --format mermaid`.

## Other commands

```bash
graph-it wiki --output docs/wiki --top 15     # markdown wiki from the call graph (--scope, --exclude, --force)
graph-it export src/analyzer --format html --output analyzer.html   # standalone HTML graph
graph-it stats                                # token stats (cl100k_base estimate): session, last 50 per source + all-sources total, cumulative
```

## Review a diff

`graph-it review-pr --base <ref>` indexes automatically, like every command (no `scan` first). Without `--head` it compares
the base with the working tree, staged and unstaged included; `--head <ref>` compares two committed
refs. `--depth 1-10`, `--max-files` (default 200, no upper bound), `--format toon|json|markdown|sarif`. The report has a `structure` section (units, folders, moved
files; it never changes the risk); `--deltaSvg <file.svg>` (CLI 1.26.2 or later) also writes the
before/after SVG when the architecture changed.

Read `risk`, `score`, `limitations` and `isPartial` before any merge recommendation. `isPartial: true`
means file, parser or depth limits cut the result. No breaking signature does **not** prove a
behavioural change is safe. Use the `pr-review` skill for the full workflow and the GitHub Actions gate.
