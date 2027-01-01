# Graph-It-Live CLI Reference

The `graph-it` CLI gives you full access to the dependency analysis engine of Graph-It-Live — **no VS Code required**. Run it in CI pipelines, pre-commit hooks, shell scripts, or in any terminal.

---

## Table of Contents

- [Installation](#installation)
- [Quick Start](#quick-start)
- [Global Options](#global-options)
- [Output Formats](#output-formats)
- [Commands](#commands)
  - [graph-it (no arguments)](#graph-it-no-arguments)
  - [scan](#scan)
  - [summary](#summary)
  - [explain](#explain)
  - [path](#path)
  - [path-in](#path-in)
  - [check-dependencies](#check-dependencies)
  - [cycles](#cycles)
  - [architecture](#architecture)
  - [check-architecture](#check-architecture)
  - [decorators](#decorators)
  - [init](#init)
  - [diagram](#diagram)
  - [check](#check)
  - [trace](#trace)
  - [context](#context)
  - [review-pr](#review-pr)
  - [query](#query)
  - [stats](#stats)
  - [wiki](#wiki)
  - [export](#export)
  - [tool](#tool)
  - [serve](#serve)
  - [install](#install)
  - [update](#update)
- [MCP Tools Reference (via `graph-it tool`)](#mcp-tools-reference-via-graph-it-tool)
- [Advanced Analysis Workflows](#advanced-analysis-workflows)
  - [Pre-Refactor Safety Check](#pre-refactor-safety-check)
  - [Dead Code Audit](#dead-code-audit)
  - [Architecture Documentation](#architecture-documentation)
  - [CI Integration](#ci-integration)
  - [Piping & Scripting](#piping--scripting)
- [Tool Count: CLI vs MCP](#tool-count-cli-vs-mcp)

---

## Installation

**Prerequisite:** Node.js v22 or higher.

**Global install (recommended):**

```bash
npm install -g @magic5644/graph-it-live
```

After installation, `graph-it` is available system-wide:

```bash
graph-it --version
graph-it --help
```

**Without installing globally (via npx):**

```bash
npx @magic5644/graph-it-live scan
npx @magic5644/graph-it-live serve
```

**From VS Code extension:**

If you have the VS Code extension installed, you can expose the bundled binary to your PATH with:

```bash
graph-it install     # adds graph-it to your system PATH
```

**Troubleshooting: `graph-it` runs but prints nothing (fixed in v1.14.0)**

Versions v1.13.6 and earlier shipped a `bin/graph-it` wrapper that silently
broke `npm install -g` installs — every command exited `0` with no output at
all. If you're stuck on an affected version, `graph-it update` can't fix
itself (the whole CLI is dead on arrival, including the update command).
Reinstall manually instead:

```bash
npm install -g @magic5644/graph-it-live@latest
```

Once you're on v1.14.0+, `graph-it update` works normally again for future
releases.

---

## Quick Start

```bash
# 1. Go to your project root
cd /path/to/your/project

# 2. Get a workspace overview (the first command builds the index)
graph-it summary

# 3. Analyze a specific file
graph-it summary src/main.ts

# 4. Find what depends on a file
graph-it tool find_referencing_files --targetPath=$(pwd)/src/utils.ts

# 5. Scan for dead code
graph-it check

# 6. Guard the architecture: rules from the current code, plus quick wins
graph-it init
```

---

## Global Options

These options are available for every command:

| Option | Shorthand | Default | Description |
|--------|-----------|---------|-------------|
| `--workspace <path>` | `-w` | auto-detected from `cwd` | Root directory of the project to analyze |
| `--format <format>` | `-f` | `text` (`markdown` for `wiki`, `html` for `diagram` and `export`) | Output format the command writes, listed per command in [Output Formats](#output-formats). Any other format exits with code `4` and names the supported ones |
| `--help` | `-h` | — | Show help for the current command |
| `--version` | `-v` | — | Print the installed version |
| `--reindex` | — | — | Discard the cached index and reviews, and rebuild the index from scratch |
| `--no-cache` | — | — | Neither read nor write the index or review cache for this run |

**Workspace auto-detection:** If `--workspace` is omitted, `graph-it` uses the nearest directory, from the current one upward, that holds a project marker of a supported language: `package.json`, `tsconfig.json`, `jsconfig.json`, `deno.json`, `deno.jsonc`, `pyproject.toml`, `setup.py`, `setup.cfg`, `requirements.txt`, `Pipfile`, `Cargo.toml`, `go.mod`, `go.work`, `pom.xml`, `build.gradle(.kts)`, `settings.gradle(.kts)`, `*.csproj`, `*.sln`, `*.slnx` or `Directory.Build.props`. When no directory up to the filesystem root holds one (a home directory, `/`, a downloads folder), the command stops with exit code `3` before reading any file, instead of indexing everything below the current directory. The nearest marker wins: in a TypeScript repository, a sub-folder holding its own `requirements.txt` or `go.mod` is analyzed as its own project from inside it (pass `--workspace` to analyze the whole repository). A directory `graph-it` cannot read counts as holding no marker. An explicit `--workspace` is used exactly as given, marker or not, and must be an existing directory (exit code `3` otherwise). The MCP server (`graph-it serve`, the plugins) picks its root from its working directory with the same markers when `WORKSPACE_ROOT` is unset. Outside any project it still starts, indexes nothing, and its tools answer with a hint to call `graphitlive_set_workspace` (or to set `WORKSPACE_ROOT`). The index and cache (`.graph-it/`) are created in the chosen root.

The interactive mode (`graph-it` without a command) opens at once and indexes on the first command that needs the index; `/help`, `/format`, `/scope`, `/path`, `/file` and `/quit` never index. Started outside a project, it exits with code `3` before opening.

**Imports outside the workspace root** are skipped, never analyzed. When a scan skips some — typically from a monorepo sub-package whose path aliases or relative imports reach a sibling package — it prints one warning naming the detected monorepo root and the `--workspace` to rerun with, and `get_index_status` reports the count:

```text
  Warning: 1 import resolves outside the workspace root and was skipped (e.g. @core/x); dependents, impact and dead-code results cover this root only. Monorepo root detected (../..). Rerun with --workspace ../.. to include them.
```

```bash
# Explicit workspace
graph-it scan --workspace /abs/path/to/project

# Let it auto-detect from cwd
cd /path/to/project && graph-it scan
```

### Index cache

Each command runs in its own process, so without a cache every invocation would
re-parse the whole workspace. `graph-it` persists its indexes under
`.graph-it/cache/` in the workspace and reuses them on the next run, re-analyzing
only the files that changed and those whose imports an added, moved, deleted or
newly ignored file may lead elsewhere. The MCP server and the VS Code extension read and
write the same cache, so whichever starts first indexes the workspace for all
three:

| File | Contents |
|------|----------|
| `meta.json` | Guard: cache layout version, Graph-It-Live version, workspace root, resolver config fingerprint |
| `reverse-index.json` | File-level dependency / reverse-dependency index |
| `declarations.json` | C# declaration index: what each `.cs` file declares and writes, so a warm run parses no unchanged file (written by the CLI and the MCP server) |
| `callgraph.db` | SQLite call graph (written by `context`, `query`, `wiki`, the MCP server and the extension) |
| `index.lock` | Held while a process indexes; the others wait, then load its result |
| `review/` | `review-pr` results (see [Review cache](#review-cache)) |

A process that finds `index.lock` held waits for it (the CLI prints
`Waiting for the index being built by process N...`). A lock whose process is
gone, or older than 10 minutes, is taken over.

A cache file that cannot be read (truncated) is rebuilt, and the CLI prints
`Warning: .graph-it/cache/<file> unreadable (truncated?); the index was rebuilt`.

Cache files are read without following links and only if they are regular files
within a size cap. A refused file is named with the reason, on stderr, in the
`cacheWarning` of `scan`, in the MCP `get_index_status` result and in the VS Code
log:

- `.graph-it/cache/<file> not a regular file (a link, a pipe or a directory), not read`
- `.graph-it/cache/<file> above <N> MB, not read` (`declarations.json`: 64 MB)

The CLI prints this warning after its one-line summary of where the index came
from, so a run can print `Loaded N files from cache (nothing changed)` and then
the warning for a refused `declarations.json`.
The reverse index layout changed in 1.27.0 (version 12: C# edges by type, .NET project links): the
first run after the upgrade rebuilds every existing cache once.

Indexing progress (`Indexing: n/m files...`) redraws in place only when stderr
is a terminal. Piped or redirected stderr (agents, CI logs) gets a single
summary line, such as `Indexed n/m files`.

### Progress of long commands

On a terminal, `init`, `check`, `check-architecture`, `architecture`, `export`,
`review-pr`, `wiki` and `scan` also show each phase after indexing on stderr:
one line per phase, with a counter when the total is known or the elapsed time
otherwise, then the total duration.

```text
  Loaded 1056 files from cache (nothing changed)
  Analyzing architecture 1056/1056 (8.2s)
  Analyzing unused exports 1056/1056 (41.7s)
  Finding unreferenced files 1056/1056 (6.3s)
  Assessing architecture (0.4s)
  Laying out diagrams (12.1s)
  Writing the HTML page (1.9s)
  Done in 1m 12s
```

A phase that fails ends with `failed after Ns`; Ctrl-C ends it with
`interrupted after Ns`. A phase that runs without yielding (such as the
architecture assessment) shows its elapsed time again only when it ends.

Nothing is printed when stderr is not a terminal (piped, redirected, CI), and
never by `tool` or `serve`; stdout is the same byte for byte either way. To hide
the lines on a terminal, redirect stderr: `graph-it init 2>/dev/null`.
`review-pr` stays silent off a terminal, indexing summary included, so a CI gate
log holds only the review.

The cache is invalidated automatically when the CLI version changes, when a
language query file is updated, per file by modification time and size, and
whenever more than 20% of the workspace changed — that last case triggers a full
rebuild, as does renaming a Go module or a Rust crate. Added, deleted and renamed
files are all detected, and so are changes to the root `.gitignore` and
`.graphitignore`. A running MCP server or VS Code extension follows the same
changes. It also watches `package.json`, `tsconfig*.json`, `go.mod` and
`Cargo.toml` files: when one changes what imports resolve to, it clears its
resolver caches and re-indexes every indexed file, since imports may now resolve
elsewhere without any importer changing.

Turn it off with `--no-cache` (or `GRAPH_IT_NO_CACHE=1`), and force a clean
rebuild with `--reindex`. After each indexing run the CLI also writes
`.graph-it/state.json` (`workspaceRoot`, `lastScanTimestamp`, `filesIndexed`).
The VS Code extension also stores its local Branch
Watch base/head selection in `.graph-it/branch-watch.json`. `.graph-it/` writes
its own `.gitignore`, so none of it shows up in `git status`. It is disposable;
delete it at any time.

### Review cache

`review-pr`, the MCP `review_pr` tool and the VS Code `review_pr` LM tool keep
each review in `.graph-it/cache/review/`. When nothing changed, the next review
is read from that cache and printed byte for byte as a fresh one would be, without
indexing the workspace again. On cal.com (7,700 files) a review that takes 28 s
cold answers in 0.6 s from the cache. On a terminal, `review-pr` then prints
`Review read from cache` on stderr.

A review is reused only when all its inputs are the same:

- the commits of `--base`, `--head` and `HEAD`;
- the working tree: `git diff HEAD` (staged and unstaged edits, deleted files)
  and the content of every untracked file git does not ignore;
- `graphit.architecture.json`, `graphit.architecture.baseline.json` and
  `.graphitignore`, read even when git ignores them;
- the options (`--base`, `--head`, `--depth`, `--maxFiles`), the
  `excludeNodeModules` setting and the Graph-It-Live version.

The MCP server and the VS Code extension keep a review only once their index
has caught up with the working tree. Their file watcher reports an edit shortly
after the save, and a review computed before that is returned but not kept.

Limitation: the cache cannot see these inputs:

- a file that git ignores but the index still reads, such as a file ignored by
  a nested `.gitignore`, a file re-included by a `!` line of `.graphitignore`,
  or a `tsconfig.json` inherited from `node_modules`;
- a `tsconfig.json` given to the MCP server outside the workspace;
- the content of a nested Git repository or submodule.

After changing one of them, run with `--no-cache`, or with `--reindex` to drop
every cached review. The MCP `rebuild_index` tool also drops them.

Each entry starts with the SHA-256 of its content. A truncated or edited entry
fails that check: the review runs again and the entry is rewritten. The cache
keeps the 16 most recently used reviews. A review over 8 MiB is not kept, so the
cache stays under 128 MiB. Typical reviews take tens of kilobytes.

### Environment variables

| Variable | Effect |
|----------|--------|
| `GRAPH_IT_NO_CACHE=1` | Same as `--no-cache` (any non-empty value) |
| `GRAPH_IT_DISABLE_UPDATE_CHECK=1` | Skip the new-version notice. The notice is shown only on an interactive terminal |
| `GRAPH_IT_NO_STATS=1` | Do not persist session stats to `~/.graph-it/stats` (see [`stats`](#stats)) |
| `GRAPH_IT_WASM_TIERING` | `liftoff` or `default`: how V8 compiles tree-sitter's WebAssembly (see [WebAssembly tiering](#webassembly-tiering)). Unset: `liftoff` on Node.js 24 and later, `default` before. Another value prints a warning and is ignored |
| `NO_COLOR` | Disable colors in the REPL |

`query` reads LLM provider variables (see [`query`](#query)); `serve` reads its own (see [`serve`](#serve)).

### WebAssembly tiering

The CLI and the MCP server (`graph-it serve`, or `dist/mcpServer.mjs` started by an MCP client or the VS Code extension) parse source files with tree-sitter grammars compiled to WebAssembly. By default V8 compiles that code twice: first with its fast baseline compiler (Liftoff), then with its optimizing compiler (TurboFan) for hot functions. On Node.js 24, the optimized code for the TypeScript/TSX grammars and its compilation memory add 2 to 3 GB of resident memory as soon as the call graph parses files.

On Node.js 24 and later, Graph-It-Live therefore keeps this WebAssembly on Liftoff only: at startup it sets the V8 flags `--no-wasm-tier-up` and `--no-wasm-dynamic-tiering` (what `node --liftoff-only` implies), and worker threads inherit them. A command that builds the call graph from scratch, or an MCP `rebuild_index`, uses a fifth to two fifths of the memory and takes 15 to 35 % longer. A warm CLI run that re-parses a few files takes 1 to 15 % longer. Commands that do not parse with tree-sitter (`scan`, `init`) are unchanged. On Node.js 22, Liftoff only saves no memory on a cold run and is slower, so V8's default tiering stays.

`GRAPH_IT_WASM_TIERING=default` keeps V8's default tiering on any Node.js, for example for a long-running MCP server on a machine with memory to spare; `GRAPH_IT_WASM_TIERING=liftoff` forces Liftoff only. The VS Code extension's own analysis runs in VS Code's extension host and is not affected.

> Global options can appear before or after the command name (`graph-it --reindex summary` and `graph-it summary --reindex` are equivalent). They are removed from the command's own arguments, so `--workspace <dir>` never becomes part of a `query` question.
>
> Each command accepts only the options its help lists. An unknown option, an option without its value or an extra argument stops the command before any work, with exit code 1 and the closest option when one is close: `graph-it architecture --maxfiles 3` prints `Error: Unknown option --maxfiles for graph-it architecture. Did you mean --maxFiles? Run graph-it architecture --help for its options.` An unknown command does the same. Positionals are read wherever they sit among the options, and `--name=value` equals `--name value`. `graph-it tool <name>` checks the tool's parameters the same way.
>
> Numeric command options (`--maxDepth`, `--depth`, `--token-budget`, `--maxFiles`, `--top`, ...) must be integers within the documented range. Any other value stops the command with an error and exit code 1. `review-pr` takes `--maxFiles`, like `architecture`, and still accepts `--max-files`.
>
> A missing target is an error, never an empty result: a file, symbol, scope, unit or Git ref that does not exist exits with code 1 and the closest names (`File not found: src/servce.ts. Did you mean: src/service.ts?`). A file is suggested only with the same extension and a close base name (at most one edit per three characters of the name without its extension, at least one; swapping two adjacent letters counts as one), or under the same name in another folder; `flow.json` never suggests `COM.json`, and with no close file the error names none. The same rule applies to `context` seeds and the MCP `graph_context` `seeds`.

---

## Output Formats

All analysis commands support multiple output formats via `--format`:

| Format | Description | Best for |
|--------|-------------|----------|
| `text` *(default)* | Human-readable structured text | Terminal inspection |
| `json` | Standard JSON | Scripting, piping to `jq` |
| `toon` | Compact Token-Oriented Object Notation | AI consumption; measure savings for the payload |
| `markdown` | Data wrapped in a Markdown code block | Reports, documentation |
| `mermaid` | Mermaid flowchart diagram syntax | Architecture docs, README, Notion |

`toon` output is compacted: paths are workspace-relative, and keys that repeat a sibling are dropped (`relativePath` and `id` when equal to `path`, `sourceRelative`/`targetRelative`, and `sourceFile`/`targetFile` already carried by `sourceId`/`targetId`). MCP responses apply the same rule in every format. CLI `json` keeps the full, uncompacted fields listed below, with workspace-relative paths like the MCP tools.

MCP tools take `response_format` (`toon` by default, `json`, `markdown`), their only format parameter. MCP `markdown` is one report per tool: a title naming the request, its counts, the tables a reader needs, a partial-result note with the offset to pass next, an inline diagram in a fence of its language, and the index freshness. Tool schemas are strict: an unknown parameter, an invalid value or a missing required one fails before any work with one readable line (`Unknown parameter "filepath". Did you mean "filePath"? Parameters: …`, `"direction" must be one of callers, callees, both; got "up".`), prefixed by the MCP SDK's `Input validation error: Invalid arguments for tool <name>:`. A missing file, symbol, folder, seed, unit or Git ref is an error naming the closest candidates, never an empty success; an offset past the last item is an error naming the count. Messages carry workspace-relative paths. File parameters take workspace-relative or absolute paths. `structuredContent` is sent only for `json`, and no tool declares an `outputSchema`: clients such as Claude Code show `structuredContent` instead of the text, so `toon` and `markdown` return text only. A failed call sets `isError: true` in every format.

**Format availability per command:** each command writes the formats below and nothing else. Any other `--format` exits with code `4` and names the supported ones, for example `Error: graph-it summary does not write --format mermaid: use text, json, toon, markdown.`

| Command | Formats |
|---------|---------|
| `scan`, `summary`, `explain`, `cycles`, `check`, `init` | `text`, `json`, `toon`, `markdown` |
| `trace`, `path`, `path-in`, `check-dependencies`, `tool` | `text`, `json`, `toon`, `markdown`, `mermaid` |
| `architecture` | `text`, `json`, `toon`, `markdown`, `mermaid`, `csv` (with `--matrix`) |
| `check-architecture`, `review-pr` | `text`, `json`, `toon`, `markdown`, `sarif` |
| `query`, `context` | `text`, `json`, `toon` |
| `wiki` | `markdown` *(default)*, `json`, `toon` |
| `stats` | `text`, `json`, `markdown` (`text` prints the same markdown report) |
| `diagram` | `html` *(default)*, `svg`, `diagram-spec`, `mermaid` (`--view sequence` only) |
| `export` | `html` *(default)* |
| `serve`, `install`, `update` | `text` (no other `--format`) |

`mermaid` draws the result's graph: the nodes and edges, the call chain of `trace` (the root alone when it calls nothing), the incoming and outgoing files of `check-dependencies` (the file alone when it has none). A `tool` result with no graph to draw exits with code `4`. `markdown` holds a `mermaid` diagram only when the result has a graph. `architecture --matrix`, `--level units`, `--folder` and `--from/--to` print tables in `text` and `markdown` (`mermaid` exits with code `4`: it draws the file graph or `--groups`).

**Examples:**

```bash
graph-it summary src/app.ts --format json
graph-it path src/index.ts --format mermaid      # → paste in GitHub, Notion, VS Code Preview
graph-it check --format markdown                  # → paste in a PR description
graph-it summary --format toon                    # → feed to an LLM
```

---

## Commands

### graph-it (no arguments)

Launches interactive mode when invoked without a command in a TTY session.

```
graph-it [options]
```

**Behavior:**

- If `stdin` is a TTY, starts the interactive REPL.
- If `stdin` is not a TTY, interactive mode is not started. Use direct commands such as `graph-it summary`, `graph-it trace`, or `graph-it check`.
- REPL session default output format is `text` unless changed with `/format`.

#### REPL slash commands

The palette lists canonical commands only, grouped by intent. Aliases still work when typed.

| Group | Command | Description |
|-------|---------|-------------|
| Navigate | `/scope` | Set session workspace scope (directory) |
| Navigate | `/file` | Set active file context for context-aware commands |
| Understand | `/trace` | Run trace flow for a selected file and optional symbol |
| Understand | `/explain` | Explain file logic (intra-file call hierarchy); defaults to the active file |
| Understand | `/context` | Bounded graph context for a question; with no argument, seeds from the current symbol |
| Understand | `/query` | Query the codebase with natural language (no quotes needed for multi-word questions) |
| Relations | `/check-dependencies` | Check incoming and outgoing dependencies |
| Relations | `/cycles` | List confirmed dependency cycles for a file |
| Relations | `/callers` | Find callers of a symbol (`query_call_graph`); defaults to the current symbol. Options: `--depth=N`, `--includeTypeOnly=true` |
| Relations | `/impact` | Impact analysis for a symbol change; defaults to the current symbol. Options: `--includeTransitive=true`, `--maxDepth=N` |
| Workspace | `/summary` | Summarize current file context or workspace |
| Workspace | `/architecture` | Build workspace architecture graph |
| Workspace | `/check` | Find unused exports |
| Workspace | `/check-architecture` | Check imports against `graphit.architecture.json` (`--config`, `--baseline`, `--update-baseline`, `--verbose`); a failing check shows its report, then the error |
| Workspace | `/review-pr` | Review the Git diff against `--base <ref>` (optional `--head <ref>`) |
| Workspace | `/scan` | Force a workspace indexing scan |
| Output | `/format` | Set preferred output format for the session |
| Output | `/export` | Export dependency graph as standalone HTML (vis.js). Optional `--output <path>` / `-o <path>`. Scope: active file context → workspace scope (set via `/scope`) → full workspace |
| Output | `/diagram` | Write a static architecture diagram, a flow or a sequence of `<file#symbol>` (`--view flow\|sequence`), or redraw an annotated spec (`--spec <file.json>`), as [`diagram`](#diagram) with the same flags. `[dir]` resolves against the `/scope` directory (Tab completes it); without it or `--folder`, a narrowed `/scope` is drawn, else the units. Runs in its own `--format` (`html`, `svg`, `diagram-spec`, or `mermaid` for a sequence), not the session one; `--output -` is refused |
| Output | `/wiki` | Generate a navigable markdown wiki from the call graph |
| Session | `/help` | Show REPL command help |
| Session | `/mouse on\|off` | Turn mouse tracking on or off (off by default, see [Results navigation](#results-navigation)) |
| Session | `/quit` | Exit interactive mode |

Hidden aliases (accepted when typed, not listed in the palette):

| Alias | Runs |
|-------|------|
| `/path` | `/scope` |
| `/deps`, `/dependencies`, `/deps-in`, `/deps-out`, `/path-in`, `/path-out` | `/check-dependencies` |
| `/cycle` | `/cycles` |

#### Typing paths

Wrap a path that contains spaces in quotes (`/file "src/my file.ts"`) or escape each space with a backslash (`/file src/my\ file.ts`). A backslash escapes only a space or a quote, so Windows paths such as `C:\repo\src` or `\\server\share` can be typed as they are. Single quotes keep their content literal.

#### Choosing a file

A file command run without a file (`/explain`, `/check-dependencies`, `/cycles`, `/file`) opens the file picker: `↑`/`↓` move, `Enter` selects a file or opens a folder, `Backspace` goes to the parent folder, `Esc` cancels. Once a current file is set, the picker opens in its folder with that file selected: `Enter` reruns the command on it, and another file is a few keys away. `/trace` instead puts the current file on the command line, so `#` lists its symbols; delete it with `Backspace` to type another path. In the slash palette, commands whose name starts with the typed text come before commands that only match by description.

#### Symbol completion

For `/trace`, `/callers` and `/impact`, type `#` after a workspace file (`/trace src/index.ts#`) and the palette lists that file's symbols, filtered by what follows the `#`. Typing `#` right after a completed file argument joins it to the file. The symbol list of each file is extracted once per session.

#### Results, history and next steps

- On an empty command line, `↑`/`↓` scroll the results one row. Terminals that turn the mouse wheel into arrow keys in full-screen apps (iTerm2, Terminal.app, VS Code) scroll the results with the wheel too. `PgUp`/`PgDn` scroll a page, `Home`/`End` jump to the first or last row. When the last row is shown, the view stays on the last row when new output arrives or the window is resized.
- Lines wider than the terminal wrap inside the results panel; the counter (`lines 12-40 / 87`) counts screen rows.
- `Ctrl+P`/`Ctrl+N` recall previous command lines. `↑`/`↓` also recall them before the first result, while a recalled command is shown, and on a line with text but no palette suggestion. While the slash palette is open, `↑`/`↓` move in it.
- After each result, the footer suggests next steps for the current context: callers, impact and trace for the current symbol; explain, dependencies and cycles for the current file; otherwise summary, architecture and dead-code check. `Tab` puts the next suggestion on the command line.
- `Ctrl+F` searches the output (see [Results navigation](#results-navigation)). `Esc` closes the slash palette (clears the command line), otherwise removes the applied search, otherwise moves the focus to the results.
- `Ctrl+Y` copies the whole output. `Ctrl+L` no longer copies a line: use `y` in results focus.

#### Results navigation

Each command result starts with a title row such as `● ▾ $ /check-dependencies src/a.ts --both (41 lines)`: a green `●` for a successful command, a red `●` when the output has an `Error:` line, `▾` when the result is expanded, `▸` when it is folded, and its line count. Markers are display-only: copies keep the raw output. When a new result arrives, results older than the last 3 fold automatically, except the ones you expanded yourself. The counter shows the current result and the screen rows: `block 2/5 · lines 12-40 / 87`.

Press `Esc` on an empty command line (or `Shift+Tab` at any time) to move the focus to the results. A highlighted cursor row appears and the view follows it. `Esc`, `i` or `/` (which also starts a command) return to the command line.

<div align="center">
<img src="../media/repl-results-navigation.gif" alt="graph-it REPL on this repository: two commands run, Esc moves focus into the results, the cursor jumps between result titles, the first result folds, Enter on a file line opens the actions menu, z folds and unfolds every result" width="800"/>
</div>

*The REPL on this repository: results focus, jumps between results, folding and the actions menu.*

| Key (results focus) | Action |
| --- | --- |
| `↑`/`↓`, `k`/`j` | Move one line (the mouse wheel moves the cursor too, unless `/mouse on` is set) |
| `PgUp`/`PgDn`, `Ctrl+U`/`Ctrl+D` | Move one page, half a page |
| `g`/`G`, `Home`/`End` | First, last line |
| `[`/`]` | Previous, next result title (shown as the first row) |
| `Space`, `←`/`→` | Fold/unfold, fold, unfold the result under the cursor |
| `z` | Fold every result, or unfold them all when all are folded (terminals do not report `Shift+Space`) |
| `y`, `c`, `Y` or `Ctrl+Y` | Copy the cursor line, the current result, the whole output |
| `n`/`N` | Next, previous search match |
| `Enter` | Actions on the file or symbol of the cursor line |

`Enter` on a line that names a workspace file opens an action menu (`↑`/`↓` select, `Enter` run, `Esc` close):

- file: `/explain`, `/check-dependencies`, `/cycles`, `/file`, Open in editor;
- `file#Symbol`: `/trace`, `/callers`, `/impact`, Open in editor.

The first workspace file of the line wins, read from left to right: `relativePath: src/a.ts`, `path: /abs/path` (inside the workspace only), `src/a.ts#Symbol`, graph node ids (`/abs/src/a.ts:Symbol`), `src/a.ts:12`, Windows `src\a.ts` and bare paths. Only files of the indexed workspace qualify. `text` and `toon` output work, `json` too (`"relativePath": "src/a.ts"`); `markdown` and `mermaid` work only where a row contains a plain path. A line without a file shows `No file or symbol on line`.

**Clickable links.** In terminals that support OSC 8 links (iTerm2, VS Code, WezTerm, Ghostty, Windows Terminal, kitty, GNOME Terminal and other VTE 0.50+ terminals), the file of each result row is a link to its `file://` URI: `Cmd+click` (macOS) or `Ctrl+click` opens it. The link opens the file, not a line. Links are off in Terminal.app, with `NO_COLOR`, with `TERM=dumb` and when the output is not a terminal. `FORCE_HYPERLINK=0` turns them off, `FORCE_HYPERLINK=1` forces them on. Native text selection is unchanged.

**Mouse.** `/mouse on` turns mouse tracking on for the session (`/mouse off` turns it off; it is off by default). Then the wheel scrolls the results 3 rows (or the file picker selection), a click on a result row moves the cursor to it in results focus, a double click opens its action menu, a click on a palette or picker entry selects it, and a click on a next-step suggestion puts it on the command line. While tracking is on, select text with `Option`+drag (macOS iTerm2 and Terminal.app) or `Shift`+drag (most Linux terminals, Windows Terminal). The REPL turns tracking off on `/mouse off`, `/quit`, `Ctrl+C`, `SIGTERM` and on an uncaught error, so the terminal never stays in mouse mode.

**Open in editor** starts `$VISUAL`, then `$EDITOR`, otherwise `code -g <file>:<line>` in the VS Code integrated terminal. The editor starts detached, without a shell, and only for a file inside the workspace. Terminal editors (`vim`, `nano`, `emacs`, …) are skipped because the REPL owns the terminal. On Windows, Node.js refuses to start `.cmd` launchers such as `code.cmd` without a shell, so set `VISUAL` or `EDITOR` to an `.exe` editor. Without a usable editor, the REPL shows a notice.

**Search.** `Ctrl+F` then typing highlights every match (case-insensitive, colors ignored) and moves the cursor to the first match from the current line, unfolding its result. `Ctrl+N`/`Ctrl+P` jump to the next/previous match; the summary shows `match 3/12`. `Tab` switches between highlighting and the line filter (only matching lines are kept, folded results included). `Enter` keeps the search: a filter stays applied, highlights move the focus to the results, where `n`/`N` jump. `Esc` clears the search.

#### Session state

REPL session state is in-memory for the current invocation and tracks:

- `workspaceRoot` (set with `/scope`)
- `lastFile` (set with `/file`, `/trace`, `/explain`, `/check-dependencies`, `/callers`, `/impact`)
- `lastSymbol` (set with `/trace`, `/callers`, `/impact`)
- `preferredFormat` (set with `/format`)

Other commands (`/summary`, `/check`, `/architecture`, `/cycles`, `/query`, `/format`, `/help`, ...) keep the current context; `/scope` clears it.

### scan

Index the workspace and print the index status. Optional: every analysis command indexes on demand, restoring `.graph-it/cache/` and re-analyzing only changed, new and deleted files (see [Index cache](#index-cache)), so neither agents nor scripts need `scan` before analysis or after an edit. Use it to warm the cache once (CI, or `-w <monorepoRoot>` before several cross-package commands) or to read the index status. When results look wrong, `graph-it scan --reindex` rebuilds from scratch. `scan` does not build the call graph: `query_call_graph` and `context` (`graph_context`) build it on first use.

```
graph-it scan [options]
```

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root to index |
| `--format, -f` | `text` | Output format |

**What it does:**

1. Walks the workspace and parses every source file
2. Builds a dependency graph in memory (import/export edges)
3. Constructs a reverse index for O(1) "who imports this?" lookups
4. Prints the index status: state, reverse-index statistics, imports skipped outside the root, `skippedFiles`, warm-up counts, and the on-disk size of the cache files. `reverseIndexStats.indexedFiles` is the number of indexed files (the MCP `cacheSize` field, the in-memory analysis cache, reads 0 after a cache restore and is left out here)

**Output (text):**

```
state: complete
isReady: true
reverseIndexEnabled: true
reverseIndexStats:
  indexedFiles: 542
  targetFiles: 222
  totalReferences: 1494
outOfRootImports: 0
warmup:
  completed: true
  ...
cacheFiles:
  reverseIndexBytes: 412345
  callGraphBytes: 1708032
```

**Skipped files.** A file the analysis cannot read or parse is skipped and named; the others stay indexed. `skippedFiles` (absent when none) holds `count`, a `warning` and `files` (workspace-relative `file` and `reason`), capped at 50 entries; `count` is the total. The CLI also prints the warning on stderr. The reason is one of `binary (NUL bytes)`, `unreadable`, `too large`, `timed out` (the read exceeded its timeout), `nested too deep` (a C# file whose types, namespaces or local functions nest past 128 levels), `parse error` or `limit exceeded` (another analysis cap). Control and format characters in a file name are printed as `\u{XX}`.

**Examples:**

```bash
graph-it scan
graph-it scan --workspace /path/to/project
graph-it scan --format json | jq '.reverseIndexStats.indexedFiles'
```

> **Tip:** Other commands index on demand, so no `scan` is needed before them; run it to check the index status or to time a cold index.

---

### summary

Print a workspace overview, or the index status and codemap of one file.

```
graph-it summary [file] [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `file` *(optional)* | Source file to generate a codemap for |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format |

**What it does (no file argument):**

Prints what the workspace holds: files, files that failed to parse, import edges, file counts per extension, the 8 most imported files and the 8 largest folders, then the next commands.

```
files: 8
failedFiles: 0
importEdges: 9
unresolvedImports:
  ...
extensions:
  ts: 8
mostImported:
  [0]:
    file: domain/product.ts
    importedBy: 3
    imports: 1
  ...
largestFolders:
  [0]:
    folder: ui
    files: 2
  ...
next: graph-it summary <file> shows one file's codemap; graph-it architecture --level units shows the units and their layers.
```

**What it does (with file argument):**

A file that does not exist exits with code 1 and the closest file names (`File not found: src/servce.ts. Did you mean: src/service.ts?`). Otherwise it returns the index status **plus** a structured codemap for the file:
- Exported symbols
- Internal symbols
- Direct dependencies (files imported)
- Dependents (files that import this one)
- Call flow (intra-file symbol call order)
- Cycle indicators

**Output (text, with file, abridged):**

```
indexStatus:
  state: complete
  ...
codemap:
  relativePath: src/index.ts
  language: typescript
  lineCount: 9
  exports:
    [0]:
      name: main
      kind: FunctionDeclaration
      line: 3
      category: function
  internals: []
  dependencies:
    [0]:
      relativePath: src/utils.ts
      line: 1
      ...
  dependents: []
  callFlow: []
  hasCycle: false
```

**Examples:**

```bash
graph-it summary
graph-it summary src/api/router.ts
graph-it summary src/api/router.ts --format markdown   # paste in docs
graph-it summary src/api/router.ts --format toon       # feed to LLM
```

---

### explain

Analyze the internal call hierarchy of a file — which functions call which, in what order, including recursive cycles.

```
graph-it explain <file> [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<file>` | Source file to analyze (absolute or relative to workspace root) |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format |

**What it does:**

Uses AST analysis (Tree-sitter + ts-morph) to map every symbol in the file and construct a call graph:
- Which symbols are exported vs. internal
- Which functions/methods call each other
- Cycle detection (recursive calls)

Each symbol's `kind` is shown by its LSP SymbolKind name (`Function`, `Method`, `Class`, …) in every format.

**Output (text, abridged):**

```
filePath: src/index.ts
graph:
  nodes:
    [0]:
      id: src/index.ts:main
      name: main
      kind: Function
      range:
        start: 3
        end: 8
      isExported: true
      ...
  edges: []
  hasCycle: false
language: typescript
```

**Examples:**

```bash
graph-it explain src/mcp/mcpServer.ts
graph-it explain src/analyzer/Spider.ts --format json
graph-it explain src/extension/GraphProvider.ts --format markdown
```

> **Use case:** Understand how data flows through a complex file before refactoring — without reading every line.

---

### path

Crawl the full dependency graph starting from an entry file (BFS traversal) and display all reachable files with their dependency relationships.

```
graph-it path <file> [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<file>` | Entry file to start crawling from |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format (`mermaid` generates a flowchart) |
| `--maxDepth <N>` | `50` | Maximum traversal depth, 1–100 |
| `--communities <mode>` | `path` | How `communityId`/`communityKey` group files: `path` by folder, `louvain` by import structure (see [Community modes](#community-modes)) |

**What it does:**

Starting from `<file>`, follows all import edges recursively and returns:
- `nodes`: every reachable file, with `relativePath`, `dependencyCount`, `dependentCount`, `hubScore`, `communityId` and `communityKey` (omitted for files in no community)
- `edges`: direct dependency edges (`source`, `target`, `sourceRelative`, `targetRelative`)
- `circularDependencies`: each cycle as a list of file paths
- `cycleKinds`: `runtime` or `type-only` for each cycle, in the same order as `circularDependencies`
- `nodeCount`, `edgeCount` and the effective `maxDepth`

**Output (text, abridged):**

```
entryFile: /path/to/project/src/cli/options.ts
maxDepth: 50
nodeCount: 2
edgeCount: 1
nodes:
  [0]:
    path: /path/to/project/src/cli/options.ts
    relativePath: src/cli/options.ts
    ...
edges:
  [0]:
    sourceRelative: src/cli/options.ts
    targetRelative: src/cli/errors.ts
    ...
circularDependencies: []
```

**Output (mermaid):**

```mermaid
graph LR
  N0["src/cli/options.ts"]
  N1["src/cli/errors.ts"]
  N0 --> N1
```

**Examples:**

```bash
graph-it path src/index.ts
graph-it path src/index.ts --maxDepth 3
graph-it path src/index.ts --communities louvain --format json | jq '.nodes[] | {relativePath, communityKey}'
graph-it path src/index.ts --format mermaid > architecture.md
graph-it path src/index.ts --format json | jq '.nodeCount'
```

> **Use case:** Generate an architecture diagram in seconds. Pipe `--format mermaid` output directly into your README, Notion page, or Confluence doc.

---

### path-in

Find incoming dependencies — which files import a given target file.

```
graph-it path-in <file> [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<file>` | Target file whose importers should be listed |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format (`mermaid` generates a flowchart) |

**Examples:**

```bash
graph-it path-in src/index.ts
graph-it path-in src/index.ts --format mermaid
```

---

### check-dependencies

Check both incoming and outgoing dependencies for a file in one call — combines `path` and `path-in` for a single target.

```
graph-it check-dependencies <file> [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<file>` | Target file to analyze |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format |

**Examples:**

```bash
graph-it check-dependencies src/index.ts
```

---

### cycles

List confirmed circular-dependency cycles that involve a given file.

Each cycle is tagged in `cycleKinds` (same order as `confirmedCycles`): `type-only` when every import closing it is type-only (TypeScript `import type`, every specifier `type`, `export type`; Python imports under `if TYPE_CHECKING:`), `runtime` as soon as one import is a value import. `typeOnlyCycleCount` counts the type-only ones. MCP `crawl_dependency_graph` returns the same tags in `cycleKinds`, and `analyze_dependencies`, `find_referencing_files` and `generate_codemap` mark each type-only dependency `typeOnly: true`.

In a workspace with a .NET project, a cycle with a `.cs` file also has a scope (#899): `intra-project` (all files share one `.csproj`, legal in C#), `cross-project` (no project owns them all) or `unowned` (a `.cs` file has no `.csproj`, or a file is not C#; treated like cross-project). `json` and `toon` add `cycleScopes`, `cycleProjects` (workspace-relative project folders, at most 50), `cycleUnownedFiles`, `cycleUnownedReasons` (per unowned file: `no-csproj`, `unreadable-csproj` when a `.csproj` above it could not be read, `too-many-owners` for more than 32 owning projects), `cycleProjectsTruncated` (same order as `cycleKinds`, `null` for a cycle with no `.cs` file), `intraProjectCycleCount` and `crossProjectCycleCount` (over the listed cycles through the file; `crossProjectCycleCount` includes the unowned ones), and `cycleScopesTruncated` when scope was computed for the first 1000 cycles only. `cycleCount` is the exact number of cycles through the file; the listing is bounded: `cyclesTruncated: true` means more cycles exist than are listed, and `text` then says the scope counts cover the listed ones. Each `.csproj` the reader could not use is printed on stderr as `warning: <file>: <reason>`, the first 20 then one `+N more project files skipped` line (MCP `cycleScopeWarnings` holds the same list). The fields are present, with zero counts, whenever the crawled graph holds a `.cs` file of a .NET workspace, even a file in no cycle. `text` prints one line per cycle, `a.cs -> b.cs -> a.cs  [runtime, intra-project: src/App]`, `[runtime, cross-project: src/A, src/B]` or `[runtime, owner unknown: src/X/x.cs (no .csproj)]` (or `no readable .csproj (one above it was skipped, see warnings)`, `more than 32 owning projects`), and a summary such as `0 cross-project cycles, 2 intra-project (legal in C#)`; the summary names unowned cycles `owner unknown` apart, while `crossProjectCycleCount` in `json` and `toon` still includes them. Without a .NET project the output has none of these fields.

A Rust `mod x;` declaration places `x` in the module tree (the file named by a `#[path = "..."]` attribute when there is one, resolved as rustc does): the graph keeps that edge (`type: mod` in `find_referencing_files`), but no cycle detector counts it, so a child module that uses an item of its parent is not a cycle. Cycles between modules that use each other are still reported. The architecture graph leaves `mod` declarations out, since folder groups already show the module tree.

```
graph-it cycles <file> [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<file>` | Target file to inspect for cycles |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format |

**Examples:**

```bash
graph-it cycles src/index.ts
```

---

### architecture

Build the full workspace dependency architecture graph by aggregating direct dependencies across every source file. Units, groups, levels, layers and file pairs are defined in the [architecture guide](architecture.md#concepts).

```
graph-it architecture [options]
```

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--maxFiles <N>` | unlimited | Cap on the number of analyzed source files |
| `--communities <mode>` | `path` | How `communityId`/`communityKey` group files: `path` by folder, `louvain` by import structure |
| `--groups` | off | Add `context`, `groups`, `unassigned`, `groupEdges` and `totals` to `json`/`toon` output; group `mermaid`/`markdown` diagrams (see [Grouped output](#grouped-output)) |
| `--level <level>` | — | `groups` = `--groups`; `units` replaces the file graph with the projects and their layers (see [Units output](#units-output)) |
| `--folder <key>` | — | `path` mode: the level below a unit or folder key, its sub-folders and own files as groups (see [Folder levels](#folder-levels)) |
| `--matrix` | off | Dependency structure matrix of the level (groups, `--level units` or `--folder`) instead (see [Matrix output](#matrix-output)) |
| `--coupling` | off | Most coupled pairs and bridging files of the level instead, with evidence file pairs (see [Coupling output](#coupling-output)) |
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format (`toon` recommended for large graphs; `mermaid` for diagrams; `csv` with `--matrix` only) |

`--groups` cannot be combined with `--level units` or `--folder` (exit code 1). `--matrix`, `--coupling`, `--level units`, `--folder` and `--from/--to` print tables in `text` and `markdown`: the matrix lists its rows (Ce, Ca, I), its non-zero cells (the upward ones marked) and its cycles; the coupling lists its coupled pairs and bridging files; the units list their layer, role and files, then the unit edges; a folder lists its groups and group edges; `--from/--to` lists the file pairs. `json` and `toon` carry the full data; `mermaid` exits with code 4 for these views.

Each node carries `communityId` (`0` = no community) and `communityKey` (`""` = no community). The `text` format lists the 8 largest communities after the top files.

**Examples:**

```bash
graph-it architecture
graph-it architecture --format mermaid
graph-it architecture --format toon
graph-it architecture --maxFiles 2000
graph-it architecture --communities louvain --format json
graph-it architecture --groups --format toon
graph-it architecture --groups --format mermaid
graph-it architecture --level units --format toon
graph-it architecture --level units --from apps/web --to packages/core --format json
graph-it architecture --folder analyzer --format toon
graph-it architecture --level units --matrix --format json
graph-it architecture --matrix --format csv > matrix.csv
graph-it architecture --level units --coupling --format toon
```

#### Grouped output

`--groups` aggregates the file graph by community. Counts come from the full analyzed graph, before any display cap; without the flag the output is unchanged.

| Field | Content |
|-------|---------|
| `context` | `communityMode`, `revision` (same value as `explore_architecture`), `graphKind` (`imports`), `scope`, `exclusions`, `indexedAt` (last scan), `maxFiles`, `truncated` (`--maxFiles` hit), `failedFiles` |
| `groups` | `id`, `key`, `label`, `fileCount`, `internalEdgeCount` per community |
| `unassigned` | `fileCount` and `internalEdgeCount` of files with `communityId` `0` |
| `groupEdges` | `from`, `to`, `fileEdgeCount`: distinct directed file pairs from a file of `from` importing a file of `to`; group `0` = unassigned files |
| `totals` | `files`, `fileEdges`, `intraGroupEdges`, `interGroupEdges` (`intraGroupEdges + interGroupEdges = fileEdges`) |

`fileEdgeCount` counts file pairs; it is not the edge weight Louvain optimizes. Louvain ids are only valid within one result: they can change after any code change, so match groups across runs by `key`, not `id`.

With `--format mermaid` (or `markdown`), `--groups` draws a `flowchart LR` from the same counts:

- up to 260 files and 250 intra-group edges: one `subgraph` per group holding its files and the edges between them;
- beyond: one node per group (`analyzer (207 files)`), collapsed;
- edges between groups always join groups, labelled with `fileEdgeCount` (`G5 -->|141| G4`); at most 250 are drawn, the strongest first;
- leading `%%` comments state the community mode, graph kind, scope, `--maxFiles` cut, totals, the view (`expanded` / `collapsed`) and the hidden groups and group edges.

Node ids are numeric (`G1`, `F0`), so identical labels in different groups, quotes, `|`, `#` or Windows paths keep the diagram valid. The same renderer draws the [wiki](#wiki) index diagram.

Agents explore the same groups step by step with the MCP tool [`explore_architecture`](#explore_architecture): it builds the same graph, so for the same `--maxFiles` and community mode its `totals`, `groups` and `groupEdges` counts equal this output.

#### Curated diagrams

The generated diagram shows structure, not intent. For a presentation-grade or branded diagram (like `docs/architecture/*.html`), hand the [diagram spec](#diagram-spec) to a diagram skill such as `diagram-design`, `architecture-diagram` or `archify`:

```bash
graph-it diagram --format diagram-spec --rules --output architecture.diagram-spec.json
```

> Using `architecture.diagram-spec.json`, draw one box per entry of `nodes` (`label`, `fileCount`, `role`), stacked by `layers` with layer 0 at the bottom, and one arrow per `edges` entry with a width from `fileEdgeCount`. Outline each entry of `cycles`, draw edges with `rules` in an error colour, and use `caption` as title and caption. Draw no node or edge the spec does not list, and keep the counts exactly. Add the role notes below as annotations.

Role notes, layering rules and business names are human annotations: write them yourself and mark them as such, they are not derived from the graph. Draw runtime flows from `graph-it trace <file>#<symbol>` and label them static analysis: a call edge says the code can call, not that it ran.

#### Community modes

`path`, `architecture` and `export` accept `--communities path|louvain`; the MCP tool `crawl_dependency_graph` takes the same value as `communityMode`, and the VS Code graph reads the `graph-it-live.communityMode` setting. All three use the same detection, so the same graph gives the same communities.

| Mode | Groups files by | `communityKey` |
|------|-----------------|----------------|
| `path` (default) | First functional folder after `src`, `lib`, `packages`… | Folder name, e.g. `analyzer` |
| `louvain` | Import structure: deterministic Louvain (modularity), files that import each other end up together | Dominant folder of the members, or the most connected file for root-level files, cut to its last two segments (more when needed to stay distinct), e.g. `analyzer/graph-context`; `#<id>` is appended when two communities share a folder |

Files without a folder domain (`path`) or without any import edge (`louvain`) get `communityId` `0`.

> **Use case:** Bootstrap AI-assisted exploration of an unfamiliar codebase — pipe `--format toon` into an LLM prompt for a token-efficient architecture snapshot.

---

#### Units output

`--level units` reports what the VS Code Architecture view draws on top in `path` mode, with the same counts as `explore_architecture` with `level: "units"`. The [units](architecture.md#concepts) come from one place:

- **Declared elements** (`unitsFrom: "elements"`), when `graphit.architecture.json` declares any: each file goes to the first element that selects it; an element with `each` gives one unit per instance, `element (instance)`; the files no element selects form one `(unmatched)` unit, with a config warning. The title reads `Units: declared elements of graphit.architecture.json`.
- **Detected projects** (`unitsFrom: "manifests"`) otherwise: folders holding a project manifest of any supported language (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `*.csproj`, `pom.xml`...); a file outside every project goes to its top-level folder (`src`, `scripts`); `(root)` keeps only the files at the workspace root. A project below a test folder (`test`, `tests`, `__tests__`, `spec`, `specs`, `e2e`) folds into its parent unless a `roles` key or a `unit` selector names it.

Imports of a workspace package by its name resolve to its sources through the `node_modules` link. A refused `graphit.architecture.json` fails the command with one line (file, JSON path, issue), exit 1.

In `text` and `markdown`: a **Config warnings** table when a config was read, the **Units** table with an **Evidence** column (`declared`, else the first evidence of the inferred role, cut at 60 characters), the **Unit edges** table (with a **Rules** column of each rule's verdict when the config has rules), **Cycles between declared elements** (or **between detected projects**) and the **Rules** totals.

| Field | Content |
|-------|---------|
| `context` | as above; `revision` also covers the units, their names and roles |
| `unitsFrom` | `elements` or `manifests` (above); `configFile`, `baselineFile`, `configWarnings` and `rules` (every rule with its totals) when a config was read |
| `units` | `key` (element name, `element (instance)`, `(unmatched)`; or project folder, top-level folder, `(root)`), `name` (`package.json` name, else the folder; an element of one `unit` selector takes that project's name), `folder` (the folder holding every file of the unit, `""` when none: commands take this path, never the key), `fileCount`, `internalEdgeCount`, `layer` (0 = depends on no other unit; the units of a cycle share a layer), `role` (`application`, `function`, `micro-frontend`, `frontend`, `service`, `library`, `test`, `fixture`, `tooling` or `unknown`), `confidence` (`inferred`, or `declared` by `roles` in `graphit.architecture.json`), `evidence` (`role` and `detail` of every match, the unit's role first by priority; an `unknown` unit has one entry giving the reason) and `rules` (the `forbid`/`allowOnly` rules of its element over the pairs leaving it), deepest layer last |
| `unitEdges` | `from`, `to`, `fileEdgeCount`, `kind`: `down`, `upward` (to the same or a higher layer) or `cycle` (both units in one cycle), `typeOnlyEdgeCount` (file pairs whose every import is type-only; absent when none), `cycleKind` on cycle edges (`runtime`, `type-only` or `lazy`), `rules` (each rule that checks a pair of the edge: `checkedPairs`, `violations`, `newViolations`, `verdict` `pass`, `accepted` or `violated`) and `ruleVerdict` (the worst), heaviest first |
| `upwardEdges`, `cycles` | number of upward edges, and of groups of units that depend on each other |
| `layerCount` | number of distinct layers of the units (the Architecture view's header) |
| `roleCounts` | units per role, in role priority order (see [Roles](architecture.md#roles) for the evidence of each role) |
| `totals` | `files`, `fileEdges`, `intraUnitEdges`, `interUnitEdges` |

**.NET projects:** with `.sln`, `.slnx` or `.csproj` files and no declared elements, the units are the projects (see [.NET solutions and projects](architecture-view.md#net-solutions-and-projects)). The Units table gets a **Group** column (solution folders) and the Unit edges and matrix tables an **Origin** column (`observed`, `declared`, `both`) when a project reference exists. `unitEdges` carry `origin` and `declaredIn` (absent = observed), `units` carry `group`, `projectFile`, `solution`, and `projectWarnings` (`file`, `reason`) lists the project files skipped or partly read. The command exits 1 when no .NET project can be drawn. Packages and project properties (#896): after **Unit edges**, the table **.NET projects** (Project, Frameworks, Output type, Root namespace, Assembly, Packages, Inherited from) and the table **NuGet packages** (Project, Package, Version, Source, Declared in) in `text` and `markdown`. A version reads `1.2.3`, `-` when unresolved, or `1.2.3 (conditional)`; the source is `inline`, `central`, `override` or `global`. The packages table is cut at 200 rows with a `... N more` row and a note that `--format json` lists every package. A table **Incomplete project facts** (Why, Projects, First) groups the projects whose facts may be incomplete by reason. Notes say that build props above the workspace root are not read and that conditions are never evaluated. `json` carries `dotnetProjects` complete, each with its `packages`; `toon` writes the projects without packages as one section and the packages as a flat `dotnetPackages` section (`project`, `id`, `version`, `source`, `declaredIn`, `versionIn`, `conditional`). Without a .NET project none of this appears. Limits: see [.NET solutions and projects](architecture-view.md#net-solutions-and-projects). `unitEdges` also carry `undeclaredFileEdgeCount` (absent = 0; an **Undeclared** column in `text` and `markdown`), and `dotnetReferences` (`undeclared`, `unused`, see [`check-architecture`](#check-architecture)) lists the references the code needs but the project files do not declare, and the declared ones nothing uses; text and markdown print them as the tables **Undeclared project dependencies** and **Unused project references (low confidence)**.

With `--from <unit key> --to <unit key>` (both required, `--level units` only), the output is the evidence of that unit edge instead: `from` and `to` (the units), `kind` (`down`, `upward` or `cycle`; absent when the units are not linked) and every file `pairs` (`source` imports `target`), sorted by target then source path, with `page.total` equal to the edge's `fileEdgeCount`.

These are the pairs the Architecture view lists when a unit edge is clicked. A key may be typed with `\` on Windows; an unknown unit is an error.

#### Folder levels

`--folder <key>` walks down a unit as the Architecture view does when a folder is entered:

- **Key**: a unit key (from `--level units`) or a group key of a level. The top folders of a unit are `<unit>/<folder>`, umbrella folders such as `src` or `tests` skipped: `app/src/core` and `app/tests/core` both fall in `app/core`. Each sub-folder then adds its name (`app/core/util`).
- **Output**: the [grouped output](#grouped-output) fields for the files below the key only. Each sub-folder is a group; the key's own files form the group whose key is the key itself. `nestedGroups` lists the groups that hold sub-folders: pass their key to go one level deeper.
- **Counts** add up level by level: a group's `fileCount` and `internalEdgeCount` are the `totals.files` and `totals.fileEdges` of its own level. `context.revision` also covers the folder, so group ids hold for that level only.
- **Refused** with `--level units` or `--communities louvain` (Louvain groups have no folders); an unknown key is an error.

#### Matrix output

`--matrix` reports the dependency structure matrix of the level the other flags select: the groups (`path` or `louvain`, the unassigned files as one more row), the units (`--level units`) or a folder level (`--folder`). It is what the Architecture view's *Matrix* tab shows, with the same rows, cells and totals as `explore_architecture` with `view: "matrix"` (the CLI lists every cell, the MCP tool pages them).

| Field | Content |
|-------|---------|
| `rows` | `id` (group id, or unit key), `key`, `label`, `layer`, `cycle` (index in `cycles`, when in one), `internalEdgeCount` (the diagonal), `outgoingPairs` / `outgoingGroups` (Ce), `incomingPairs` / `incomingGroups` (Ca), `instability` (`I = Ce / (Ca + Ce)`, 2 decimals, `null` without any pair across the row's boundary) |
| `cells` | non-zero cells only, the diagonal included: `row`, `column` (indexes in `rows`), `fileEdgeCount` (file pairs where a file of the row imports a file of the column), `typeOnlyEdgeCount` (those whose every import is type-only; absent when none), `upward` (above the diagonal) |
| `cycles` | `firstRow`, `lastRow`, `members` (keys) of each group of two or more rows that depend on each other |
| `totals` | `rows`, `cells`, `fileEdges`, `intraEdges` (diagonal), `interEdges`, `upwardCells` |
| `formulas` | how rows are ordered, what a cell and an upward cell are, and the instability formula |

Rows and columns share one order: layer 0 first (depends on no other row), the rows of a cycle together, then by label (code-unit order, the same on every OS). Every dependency of a layered level then sits below the diagonal, so an `upward` cell belongs to a cycle. Off-diagonal cells are the `groupEdges` of `--groups` (or the `unitEdges` of `--level units`), and the diagonal their `internalEdgeCount`.

`--format csv` writes the whole matrix for a spreadsheet: a header row of labels, one line per row with its counts (empty = 0), then `Ce`, `Ca` and `I`. A label starting with `=`, `+`, `-`, `@`, a tab or a carriage return is prefixed with `'`, so a spreadsheet never runs it as a formula (scoped package names such as `@scope/lib` show the `'`). `--matrix` is refused with `--from`/`--to`, and `csv` without `--matrix`.

#### Coupling output

`--coupling` lists, for the level the other flags select (the groups, `--level units` or `--folder`, the same rows as `--matrix`), the pairs of rows to inspect first and the files that tie several rows together; `explore_architecture` with `view: "coupling"` returns the same lists, paged. No score says a group is safe to extract: dependency counts alone do not qualify an extraction. Group cycles and Ca/Ce/instability are in [`--matrix`](#matrix-output).

| Field | Content |
|-------|---------|
| `coupledPairs` | every pair of rows joined by a file pair, heaviest first: `a`, `b` (row ids, `a` first in the matrix order), `aLabel`, `bLabel`, `aToB`, `bToA` (file pairs each way), `fileEdgeCount` (their sum), `mutual` (both above 0), `evidence` |
| `bridgingFiles` | files whose import pairs cross into 2 or more rows other than their own, most rows first: `file`, `group`, `groupLabel`, `groupCount`, `fileEdgeCount`, `links` (per other row: `group`, `label`, `imports`, `importedBy`, `evidence`) |
| `formulas` | how a pair weight and a bridging file are computed, and what evidence holds |

`evidence` holds the first file pairs (`source`, `target`) by path, at most 3; the counts cover every pair. The full list of an edge: `--level units --from <a> --to <b>`, or `explore_architecture` with `from` and `to` at any level. Ties sort by matrix order, then by path, so one index gives one output. `text` and `markdown` show the first 50 items of each list and 5 links per file, and say so; `json` and `toon` list every item. `--coupling` is refused with `--matrix` and with `--from`/`--to` (exit code 1), and `csv` and `mermaid` with `--coupling` (exit code 4).

### check-architecture

Checks every static import of the workspace against the **architecture rules** declared in `graphit.architecture.json` at the workspace root. Rules are human annotation: the command only compares import pairs with them. For a step-by-step guide (local check, CI gate, baseline adoption), see the [architecture guide](architecture.md#by-task).

```bash
graph-it check-architecture [--config <file>] [--baseline <file>] [--update-baseline] [--verbose] [--format text|json|toon|markdown|sarif]
```

#### Architecture rules

```json
{
  "$schema": "https://raw.githubusercontent.com/magic5644/Graph-It-Live/main/schemas/architecture.schema.json",
  "elements": {
    "functions": { "path": "functions/*", "each": true },
    "frontend": { "path": "frontend/" },
    "mfe": { "path": "mfe/*", "each": true },
    "backend": { "path": "backend/" },
    "shared": { "unit": ["@acme/shared-*"] }
  },
  "rules": [
    { "name": "functions-only-shared", "from": "functions", "allowOnly": ["shared"], "severity": "error",
      "reason": "Functions are deployed alone; they share code only through libraries." },
    { "name": "frontend-not-backend", "from": ["frontend", "mfe"], "forbid": ["backend"], "severity": "error" },
    { "name": "mfe-isolated", "from": "mfe", "forbid": ["mfe"], "severity": "warning" },
    { "name": "no-unit-cycles", "noCycles": "units", "severity": "error" }
  ]
}
```

| Key | Meaning |
|-----|---------|
| `elements.<name>.path` | Workspace-relative gitignore-style patterns (the syntax of `.graphitignore`, no regular expression); no `..`, drive letter or backslash |
| `elements.<name>.unit` | Unit keys or package names of [`--level units`](#units-output); `*` matches any characters |
| `elements.<name>.role` | Unit roles: every unit with one of them (declared in `roles`, else inferred) |
| `elements.<name>.each` | Every matched folder (or unit) is an instance of its own; a file never breaks a rule against its own instance |
| `rules[].forbid` | Files of `from` may not import files of these elements |
| `rules[].allowOnly` | Files of `from` may import only these elements and their own instance |
| `rules[].noCycles` | `"units"`, or an element: no import cycle between units or between the element's instances. Object form `{ "between": "units", "typeOnly": "ignore" }` (or `"warning"`): a cycle whose every import is type-only is skipped, or reported as a warning; the string form reports it like any cycle |
| `rules[].severity` | `error` (default, fails the command), `warning`, `off` (skipped) |
| `rules[].reason` | Shown with every violation |
| `roles.<unit>` | Role of the units whose key or package name matches (`*` matches any characters; first match wins): `application`, `function`, `micro-frontend`, `frontend`, `service`, `library`, `test`, `fixture`, `tooling` or `unknown`. Not a rule: it only replaces the inferred role. A key that matches no unit, or `(root)`, gets a config warning |

How the rules read:

- A file can belong to several elements; a rule checks each element of the importing file it names.
- `allowOnly` accepts the importer's own instance and **every** instance of a listed element (list an `each` element to allow all of them). A target selected by no element is a violation (`(no element)`).
- An element without `each` is a single instance, and a file never breaks a rule against its own instance: `noCycles` on such an element, or `forbid` of the element it comes `from`, could never report, so the config is refused (`needs each: true`).
- Each `noCycles` violation says `cycle: "runtime"` or `"type-only"` (text and Markdown reports: `(type-only cycle)`); `review-pr` tags its unit cycles the same way. A cycle is runtime as soon as one of its imports is.
- A rule with `severity: "off"` is not checked: its baseline entries are neither resolved nor dropped by `--update-baseline`.
- Only `graphit.architecture.json` and `graphit.architecture.baseline.json` at the workspace root are read by the view; `--config` and `--baseline` name others for the CLI and MCP.

The config is validated before anything runs: unknown keys, rules naming unknown elements, empty patterns, a missing kind or duplicate rule names are rejected with the JSON path of each error (`graphit.architecture.json: $.rules[0].from[1]: unknown element "web"`). Files larger than 256 KB (32 MB for a baseline) are refused, and `--config` / `--baseline` must stay inside the workspace. The published schema, [`schemas/architecture.schema.json`](../schemas/architecture.schema.json), gives completion in editors through `$schema`.

**.NET project file warnings:** in a .NET workspace the check reads the project files with the rules' config (`--config`) and lists those it skipped or only partly read: the verdict line ends with `, K project file warnings`, `text` and `markdown` add a **Project file warnings** section, `json` and `toon` a `projectWarnings` array (`file`, `reason`), `sarif` one tool execution notification each. Warnings never change the exit code; exit 1 only when no .NET project can be drawn.

**.NET undeclared and unused project references (#898):** the same run maps each `.cs` file to the `.csproj` that compiles it (closest project; `Compile Remove` and `EnableDefaultCompileItems=false` are honoured) and compares the files each project uses with its `ProjectReference` closure. The verdict summary ends with `, K undeclared, L unused`; `text` and `markdown` add an **Undeclared dependencies** section (`Web -> Core: 2 file pairs, e.g. Web/C.cs -> Core/A.cs:2; add a ProjectReference in Web/Web.csproj (high confidence)`) and an **Unused project references** section (low confidence: the analysis reads type names, so a reference used only through extension-method calls, configuration or reflection looks unused). `json` and `toon` carry a `dotnetReferences` object (`undeclared[]` with `sourceProject`, `targetProject`, `declaredIn`, `fileEdgeCount`, `example` (`source`, `target`, optional `line`), `confidence` `high` or `medium`; `unused[]` with `confidence` `low`), absent when there is none and in a workspace with no .NET project. `sarif` emits one result per undeclared reference, rule `graph-it/csharp-undeclared-dependency`, level `warning`, on the first example file and line (no `region` when the line is unknown), and one `note` result per unused reference, rule `graph-it/csharp-unused-project-reference`, on the project file. `confidence` is `medium` when a `Directory.Build.props`, an `<Import>` or a reference the reader refused may add the reference. Findings never change the exit code. C# files that belong to no project are one project file warning ("N C# file(s) belong to no project, resolved against the whole workspace"); `graph-it check-architecture` lists them all, while `get_index_status` shows the first five (`filesOutsideProjects`, absent when no .NET project exists). The model of the extension host and of the MCP worker can differ until the next change event. Hostile project files are bounded, each surplus giving one project file warning: 20 000 `Compile` items per project (100 000 in all, 200 wildcard items per project, 2 000 in all), 1 000 patterns per `Include` or `Exclude`, 32 segments after a wildcard and 64 characters per wildcard segment (longer patterns are skipped; paths over 128 segments match no wildcard item), a matching work limit per file (a file past it is decided without its wildcard items; one warning counts those files), 1 000 `ProjectReference`s per project (20 000 in all); above 5 000 references the unused list is not computed. The root project is named `(root)`, like its unit.

**Output** (`text`, the default): a report to read in a terminal. The verdict line (passed or failed, config, baseline), the totals, a rules table, then the new violations grouped by rule (`importing/file.ts:line → target/file.ts`, with the rule's `reason`), the accepted ones counted, the resolved ones listed, and at the end the unmatched files and config warnings. `--verbose` also lists the accepted violations and the analysis `context`; `json` and `toon` carry every field. Paths always use `/`.

```text
FAILED: 1 new error violation (config graphit.architecture.json, baseline graphit.architecture.baseline.json)
11 files, 1 unmatched; 6 violations (1 new, 5 accepted): 5 errors, 1 warning; 1 resolved

Rules
  Rule                   Kind       Severity  Violations  New
  functions-only-shared  allowOnly  error     2           0
  frontend-not-backend   forbid     error     1           1
  mfe-isolated           forbid     warning   1           0
  no-unit-cycles         noCycles   error     2           0

New violations
  frontend-not-backend (error)
    frontend/src/app.ts:2 → backend/src/api.ts

Accepted violations
  5 violations in the baseline (--verbose lists them).

Resolved violations
  In the baseline but no longer found: run --update-baseline to drop them.
  a.ts → b.ts (gone)

Unmatched files
  No element selects them: no rule checks them.
  scripts/seed.ts
```

**Output** (`markdown`): the same report for a PR comment, as headings, a GitHub table and lists, without diagram; rule names and paths are code spans, so config text never renders as markdown (excerpt):

```markdown
## Architecture check: FAILED

1 new error violation (config graphit.architecture.json, baseline graphit.architecture.baseline.json).

11 files, 1 unmatched; 6 violations (1 new, 5 accepted): 5 errors, 1 warning; 1 resolved.

| Rule | Kind | Severity | Violations | New |
| --- | --- | --- | ---: | ---: |
| `frontend-not-backend` | forbid | error | 1 | 1 |

### New violations

#### `frontend-not-backend` (error)

- `frontend/src/app.ts:2` → `backend/src/api.ts`
```

`--update-baseline` prints one line in `text` and `markdown` (`Baseline graphit.architecture.baseline.json written: 6 violation(s) accepted.`).

**Output** (`json`): `configFile`, `baselineFile`, `context` (with `revision`), `passed`, `totals` (`violations`, `newViolations`, `errors`, `newErrors`, `warnings`, `brokenRules`, `unmatchedFiles`, `resolved`), `rules` (each with `kind`, `severity`, `reason`, `violations`, `newViolations` and its `elementPairs`), `violations` (`rule`, `severity`, `source`, `target`, import `line`, element instances `from` / `to`, `new`), sorted by rule then file, `resolved`, `unmatchedFiles` (files no element selects: no rule checks them) and `configWarnings` (patterns matching nothing).

**Exit code**: 1 when an `error` violation is not in the baseline (the report is still printed on stdout), else 0. A missing or invalid config, a named baseline that does not exist, or `--config` / `--baseline` without a file also exit 1; a `--config` or `--baseline` outside the workspace exits 5, and `--format csv` exits 4.

**Baseline**: `--update-baseline` writes every current violation to `graphit.architecture.baseline.json` (or `--baseline <file>`), as workspace-relative `/` paths sorted by rule and file pair, so the file is identical on Linux, macOS and Windows. With a baseline, only violations absent from it are `new`; its entries no longer found are listed in `resolved`, so rerunning `--update-baseline` shrinks it.

**SARIF**: `--format sarif` writes SARIF 2.1.0 with one result per new violation, located on the importing line, for GitHub code scanning:

```yaml
- run: npx graph-it check-architecture --format sarif > architecture.sarif
- uses: github/codeql-action/upload-sarif@v3
  if: always()
  with:
    sarif_file: architecture.sarif
```

The VS Code Architecture view and the [`check_architecture`](#check_architecture) MCP tool report the same rules and counts.

### decorators

Lists the TypeScript and JavaScript **decorator applications** on classes and methods (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) and the **C# attribute applications** (`.cs`, on any of 11 targets, with named arguments and `resolvedType`), read from the call graph index. `--require` also checks C# classes and methods (#925). Details and limits: [decorators guide](decorators.md).

```bash
graph-it decorators [--decorator <name>] [--module <path|package>] [--scope <file|dir|glob>] [--target class|method] [--limit N] [--offset N] [--format text|json|toon|markdown]
```

| Option | Value |
|--------|-------|
| `--decorator` | Decorator name. An alias import matches by its imported name (`import { Auth as A }`: `--decorator Auth` lists `@A()`); a global or unresolved decorator by its spelling |
| `--module` | With `--decorator`: a workspace-relative path (`src/auth.ts`) or a package specifier (`@nestjs/common`); matches the declaring module or the imported one. A relative specifier (`./auth`) exits 1 |
| `--scope` | Workspace-relative file, directory (`src/api` reads as `src/api/**`) or glob; `\` separators are accepted |
| `--target` | `class` or `method`; the `unsupported` counts are not filtered |
| `--limit`, `--offset` | Page size 1 to 1000 (default 100) and start; a page is also cut at 256 KB |

Each application carries its file, `decoratorLocation` (line and column of the `@`, 1-based) and `declarationLocation` (the declaration name; the `class` keyword of an anonymous default class), the target, the declaration and its class, `static` and `visibility`, the `identity` (`local`, `imported` with the declaring `module` after aliases, namespace and default imports and barrels, `importedFrom`, `via` and a `reason` when a chain stops, `global`, or `unresolved` with a `reason`), and its `arguments` as written (500 characters each) with a `value` when static (`resolved`, `partial` or `unresolved`; never evaluated). The summary covers the whole filtered scope: `total`, `unsupported` (property, accessor, parameter and other decorators, counted, not listed), `identities` (name, module, kind, count), `incompleteFiles` (a parse error or a cap, with the reason), `notIndexedFiles` and `skippedFiles` (other languages).

`text` groups the applications by file, one line each (arguments cut at 80 characters), with the summary first and `Showing N of M applications. Next: --offset N` when the page is cut. `json` and `toon` carry every field; `markdown` is a table with every source string in a code span.

| Failure | Exit | Message |
|---------|------|---------|
| `--module` without `--decorator` | 1 | `--module needs --decorator; pass --decorator <name>.` |
| A name, module or target that matches nothing | 1 | `No application of decorator "Auht" in the workspace (N files indexed). Closest names found: Auth (3). Next: …` |
| A scope that matches no indexed file | 1 | `Scope "src/atuh/**" matches no indexed file. Closest: src/auth/**. Next: check the path.` |
| A scope outside the workspace | 5 | `Scope "../x" is outside workspace; use a path inside the workspace.` |
| `--offset` past the end | 1 | `Offset 500 is beyond the 120 applications; use --offset 0 to 119.` |
| Unknown option, invalid value, unsupported format | 1, 1, 4 | as for every command |

```bash
graph-it decorators
graph-it decorators --decorator Injectable --format json | jq '.applications[].file'
graph-it decorators --decorator Get --module @nestjs/common --target method
graph-it decorators --scope "src/**/*.controller.ts" --limit 50 --offset 50
```

**Check mode** (`--require`): every eligible class or method of `--scope` must carry the decorator; a CI gate. TS/JS: declared members only, no inheritance. C#: classes (records included) and methods; an attribute counts on the declaration or any part of a partial class, and attributes inherited from a base class in the workspace are read ([details](decorators.md#c-check)). `--require` takes a name or a prefix wildcard with `*` as its last character (`Http*`, TS/JS too); `--inClassDecorator` takes one name, no wildcard; `--publicOnly` also leaves out non-public C# classes. Verdicts, eligibility and limits: [decorators.md](decorators.md#missing-decorator-check).

```bash
graph-it decorators --require <name> --scope <file|dir|glob> --target class|method [--requireModule <path|package>] [--inClassDecorator <name> [--inClassDecoratorModule <path|package>]] [--classSatisfies] [--publicOnly] [--excludeName <name|Class.method>]... [--limit N] [--offset N] [--format text|json|toon|markdown]
```

| Result or failure | Exit | Output |
|---------|------|---------|
| No declaration missing (even with `incomplete` ones) | 0 | Report on stdout, ending with `N declarations and M files could not be checked (see incomplete)` |
| At least one declaration missing | 1 | Report on stdout; `Decorator check failed: 2 declarations miss @UseGuards.` on stderr |
| `--scope` or `--target` missing | 1 | `Check mode needs --scope and --target with --require; missing: --target. Example: …` |
| A check option without `--require`; `--decorator` or `--module` with it | 1 | `--publicOnly applies to the check; pass --require <name> with --scope and --target.` |
| `--require` typo | 1 | `Decorator "Autth" has no application, import or declaration in the workspace. Closest names found: Auth (12). Next: check the spelling.` |
| Nothing eligible in scope | 1 | `No eligible method in "src/**" (42 files, 17 classes). Closest class decorators in scope: Controller (12). Next: widen --scope or change --inClassDecorator.` |
| The name has several modules in scope | 2 | `Decorator "Auth" is exported by 2 modules in scope: src/a/auth.ts, src/b/auth.ts. Next: add --requireModule <module>.` |
| `--classSatisfies` with `--target class` | 1 | `--classSatisfies applies to --target method only.` |
| Scope outside the workspace | 5 | as above |

JSON fields: `status` (`pass` or `fail`), `counts` (`checked`, `satisfied`, `satisfiedByClass`, `missing`, `incomplete`), `total`, `returned`, `truncated`, `nextOffset` (one list: `missing` then `incomplete`), `missing[]` and `incomplete[]` (`file`, `target`, `name`, `className`, `line`, `column`; `incomplete` adds `reason` and `decorators`), `incompleteFiles` (`parse-error` or `file-not-indexed`), `limitations` (C# only, when a limit applies), `skippedFiles`, `satisfiedByClass` (count and first 20), `unusedExclusions`.

```bash
graph-it decorators --require Injectable --scope "src/**" --target class --excludeName AppModule
graph-it decorators --require UseGuards --scope "src/**/*.controller.ts" --target method --inClassDecorator Controller --publicOnly --format json
```

The MCP tool [`find_decorators`](#find_decorators) and the VS Code Language Model tool `graph-it-live_find_decorators` (`#graphDecorators`) take the same parameters and give the same answer; a failed check is a result there (`status: "fail"`), not a tool error.

### init

Sets up the architecture guard from the code as it is today, so that [`check-architecture`](#check-architecture) passes now and fails only on new drift. It does not judge whether the current architecture is good. Then it prints what can be improved quickly and reads the dependency matrix for you.

```bash
graph-it init [--yes] [--dry-run] [--output <dir>] [--focus <unit|package|folder>] [--format text|markdown|json|toon]
```

**The config.** `init` writes `graphit.architecture.json`:

- one element per unit of [`architecture --level units`](#architecture) (`{ "unit": "<key>" }`), so no file is left unmatched;
- one `allowOnly` rule per unit, listing the units it imports today;
- one `noCycles` rule over the units that are in no cycle today (element `acyclic-units`, `each: true`). Units already in a cycle stay bound by their `allowOnly`: a new import between units fails either way.

Every current violation goes to `graphit.architecture.baseline.json`; the file is only written when it accepts at least one. A new import between two units that were not connected, or a new cycle, then fails `check-architecture`. Refactors tighten the config over time: remove an `allowOnly` entry or a baseline entry once its imports are gone (`check-architecture` lists `resolved` entries).

**An existing config is never overwritten without a confirmation.** Its elements and rules are kept as they are; `init` only adds an element per unit (reusing an identical one; it selects the unit by its key, or by its package name when the key also matches another unit), an `allowOnly` rule for a unit no `allowOnly` rule constrains yet, and the `noCycles` rule when the config has none. When the config or the baseline already exists and this changes something:

- in a terminal, `init` prints the changes (`+` added, `~` changed, `-` removed, accepted violations included) and asks before overwriting (default: no); after a yes, the previous files are kept as `*.bak` (`*.bak.2`, `*.bak.3`... when a copy already exists, so an earlier one is never replaced);
- outside a terminal (CI, agent, pipe) or after a no, it writes nothing to these files and still prints the changes and the report;
- `--yes` is the only non-interactive way to confirm. `--dry-run` writes neither the rules files, the diagrams nor the report; the index cache under `.graph-it/` is refreshed as by every command. `--output` is checked before any work, with or without `--dry-run`: a directory outside the workspace exits 5; with `--dry-run` the report says `Report: not written (dry run): <dir>` (json and toon: `reportNotWritten`).

An invalid config is reported, never replaced.

**The report**, from the cheapest action to the setup: the rules line (what happened to the config and how many current violations the proposed baseline accepts) and the report files written, apart; a five-line summary (size, cycles, dead files, unused exports, top action: the first dead file with exports, an export-less one being most often an entry point, as `check, then delete` when its confidence is `low` and `delete` otherwise, else the first item of the next sections); then these sections, each left out when empty. A finding is a lead for the architect, never a verdict.

- **Dead files**: the files no production file imports ([`check --unreferencedFiles`](#check)), grouped by unit, the unit with the most lines first (the lines of the tests to delete with them included), each with its line count, exports, confidence and reasons, then the files dead by cascade with their dead importers (`via`), each with the tests to delete with it, and one `next:` command per unit. An entry point by convention (script, handler) is listed too: check before deleting. A dead file's unused exports go with it: it never also gives a `dead-code` lead.
- **Cycles to cut** and **Other leads** list the quick wins, ranked by gain / effort (what the item removes over what it costs, each kind below; effort 0 ranks first), then by gain. A cycle is **type-only** when all its imports are erased at runtime (`import type`, every specifier `type`, `export type`, Python imports under `if TYPE_CHECKING:`; `export *` counts as runtime): design coupling, no init-order risk. One runtime import makes it a **runtime** cycle. A cycle is **lazy** when it is no longer a cycle without its dynamic `import()` calls (a router loading its pages on demand that they import back): loaded on demand, no init-order risk. A file imported both statically and through `import()` counts as static. Only runtime cycles are ranked and give the hot spot; the type-only and the lazy ones come last in **Cycles to cut**, as one `type-only` and one `lazy` item that are never the top action. Dynamic imports stay dependencies: `check-architecture` rules and impact analysis still see them. The summary's cycles line counts runtime, type-only and lazy cycles apart:

| Kind | What | Gain | Effort |
| --- | --- | --- | --- |
| `cycle-break` | A unit cycle; its cut = the cells against the matrix order, its reverse or a greedy (Eades–Lin–Smyth) order, the cheapest | units layered again | file pairs to remove or move |
| `mutual-import` | Files importing each other, grouped by hot spot: a file in six mutual imports is one item | runtime file cycles broken | files to edit: 1, the hub, which drops its import of each partner |
| `weak-dependency` | A unit edge (not in a cycle) of at most 2 file pairs: remove it before freezing it in `allowOnly` | 1 | file pairs |
| `dead-code` | A file with `high`-confidence unused exports, as [`check`](#check) reports them; the summary counts the `medium` items it leaves out by reason code (`test-only-use 2, convention:generated 1`; one export may have several) with `graph-it check --minConfidence medium` to list them, and the `low` ones with `graph-it check --minConfidence low` | lines of its unused declarations (a file listed under **Dead files** gives no `dead-code` item) | files to edit: 0 when no file imports it, else 1 |

- **Hubs** and **Other leads** also read the [unit matrix](#architecture) (`--level units --matrix`) in plain sentences:

| Kind | Rule (fixed thresholds) | Suggested action | `next` |
| --- | --- | --- | --- |
| `hub-at-risk` | Ca ≥ 10 incoming pairs and I ≥ 0.5 | Split out its stable part (what the others import), or invert its dependencies so it depends on less | the file pairs of its heaviest incoming unit edge |
| `wide-row` | Imports ≥ 5 other units, most outgoing pairs (Ce) first | Put a facade in front of what it imports, or split it by the units it talks to | the file pairs of its heaviest outgoing unit edge |
| `cohesion` | C = diagonal / (diagonal + Ce) < 0.25, units of ≥ 3 files | Split it along its folders, or move its files to the units they use | `graph-it architecture --folder <unit> --matrix` |
| `entry-row` | Ca = 0; all in one line, with how many of these units hold dead files | Expected for apps, handlers and scripts; otherwise its files are dead | `graph-it check <unit> --unreferencedFiles` (the whole workspace for several units) |

**How to read the matrix** follows: rows import columns, the order is the layering `init` inferred, the diagonal is internal coupling, a cell above it goes up and is part of a cycle (an outlined block, the cells to cut marked), then a table of each pattern (upward cell, `hub-at-risk`, `wide-row`, `cohesion`, `entry-row`), what it means and what to do. JSON and TOON hold the same guide under `matrixGuide`, and each matrix finding its `next`.

The **Glossary** then defines Ca, Ce, I, C, the matrix order and the cut once; **Diagrams**, the **Config changes** and the **Guard** come last: the commands that keep the guard on, `graph-it check-architecture` for a pre-commit hook, a CI step, and the SARIF upload for code scanning (see [check-architecture](#check-architecture)).

The totals (files, units, unit edges, runtime unit cycles and mutual imports with their hot spot, type-only and lazy unit cycles and mutual imports, accepted violations, dead files and their lines, dead-code files and unused exports, the `medium` ones by reason under `unusedExportsMediumByReason`) are the debt baseline to compare release after release.

Each heading says what it counts and, in a terminal, how many it shows: `Dead files: 235 files in 22 units`, `Cycles to cut: 50 (20 shown)`, `Config changes: 101`. `report.md`, `--format markdown`, the page, `json` and `toon` list every item (`json` and `toon` add the `thresholds`); `text` lists the first 20 of each section and of the config changes, then `... N more (--format json lists them all)`. Within an item, the sub-lines (a unit's dead files, a quick win's evidence) stay capped at 5: the rest is listed by the item's `next:` command, or shown by `index.html` for dead files and type-only or lazy cycles.

Units changed in 1.25.5: `init` reports the units of the current `graphit.architecture.json` (its declared elements, else the detected projects) and prints its **Config warnings**, such as an element `unit: "(root)"` written by an older `init`: `(root)` now holds only the root files, the other files outside every project form one unit per top-level folder. `init` writes no `roles`.

Units changed in 1.25.4: every folder holding a project manifest of a supported language is a unit, not only a `package.json` folder. On a polyglot monorepo, a Python, Go, Java, C# or Rust project leaves `(root)`; files outside every project stay in `(root)`, so existing `graphit.architecture.json` elements keep matching. `init` lists the new units' elements under **Config changes**: confirm (or `--yes`) to add them.

**Diagrams.** With `--output <dir>` (a workspace directory, created if needed), `init` also writes, through [`diagram`](#diagram), `units.svg` (current violations drawn as accepted), `matrix.svg` (with its legend and the cells to cut marked), one `folder-<n>-<unit>.svg` for each of the first 3 units of the unit cycles and hubs at risk, and `report.md`, whose findings link to their diagram. To stay readable on a large workspace, these diagrams draw less than `diagram` does, and a note under each counts what it leaves out (the header counts still cover the whole level): `units.svg` draws at most the 20 most coupled units (file pairs in and out), cycle members first, and inside a unit cycle only the edges that cut it; neither `units.svg` nor `matrix.svg` draws a unit with no edge to the others; a folder diagram of a level with a cycle draws only the edges that cut it (the cut of the `cycle-break` quick win) and their two ends, in the cycle's block, at most the 20 most coupled groups. When the cut takes more than 12 edges, or a cycle holds more units or groups than the 20 drawn, the diagram draws no box at all: it lists the 10 heaviest cuts (`from → to`, file pairs and, at the units level, the `graph-it architecture --level units --from … --to …` command that lists them) and points to the matrix, where every cut is marked (`40 units form 1 cycle, too large to draw: breaking it takes 24 cuts (31 file pairs).`). A box does not repeat its layer when every drawn box sits in the same one, as inside a single cycle. `graph-it diagram` draws the full level. Writes stay in the workspace and never go through a symbolic link, a hard link or over a non-regular file.

**Explorable page.** With `--output`, `init` also writes `index.html`, linked from `report.md` (`Explore:`): one self-contained page, `vis-network` inlined, readable offline, with workspace-relative paths only (the same page as [`export --format html`](#export), grouped differently). Its groups are the units of the report, one per unit (key as label, its file count), collapsed above 200 files: double-click a unit to see its files. Edges are drawn in the styles of the SVG diagrams, from one shared legend: upward, runtime cycle, type-only cycle (dotted) and lazy cycle (dashed) by how their unit cycle runs, a rule broken (accepted in the proposed baseline: dashed); a broken rule outranks the cycle style. The legend lists the styles the page uses; hovering an edge counts its file pairs by style. The **Dependency matrix** panel shows `matrix.svg` itself with the reading guide; clicking a cell (or Enter) lists its file pairs and centres on them. Dead files have a dashed border and a `· dead` label. The **Findings** panel lists the sections and items of `report.md`, in the same order and words, every item; clicking one (or Enter) expands the units of the files it names and centres on those files, or centres on its units when it names no file. With `--focus`, the page holds the units of the focus and their direct neighbours, opens with the focus files expanded (the other files of their units dimmed) and a panel stating its boundary: the units it depends on (orange edges) and the units using it (blue), each with its file pairs counted by style; **◎ Focus** comes back to it. Each path is written once: a file row holds what its path does not share with the previous one, and edges are pairs of file row indexes, colours and labels being rebuilt by the page (1.25.4). On a 12,420-file monorepo the page weighs 2.0 MB, against 8.4 MB in 1.25.3; `vis-network` alone is 0.65 MB.

<div align="center">
<img src="../media/init-counted-findings.png" alt="index.html written by graph-it init --output on the legacy-shop demo: the Findings panel headings give their counts, Dead files: 2 files in 2 units and Cycles to cut: 3, each unit and cycle with its next command; the graph shows both dead files with a dashed border and the runtime cycle edges in purple" width="800"/>
</div>

*`graph-it init --output report` on `tests/demo/legacy-shop`. Each heading gives its count; `report.md` and `--format markdown` list every item, the terminal the first 20.*

<div align="center">
<img src="../media/init-cycle-kinds.png" alt="index.html written by graph-it init --output: the Findings panel lists the dead file and the cycles to cut, each with its next command; the graph groups the files by unit, a runtime cycle as solid purple edges, a type-only cycle dotted, a lazy import() cycle dashed, and the shared legend under the groups" width="800"/>
</div>

*`graph-it init --output report`, then open `report/index.html`. The legend is the same in the SVG diagrams and on the page.*

<div align="center">
<img src="../media/init-matrix-panel.png" alt="The Dependency matrix panel of index.html: seven units in layer order, a runtime cycle outlined solid, a type-only cycle dotted and a lazy cycle dashed, the cell to cut in each framed, and under it How to read the matrix with one line per pattern" width="800"/>
</div>

*Open Findings, then Dependency matrix; click a cell to list its file pairs.*

**Focus.** `--focus <name>` restricts the report and the diagrams to one unit or folder and its direct neighbours (the files importing it or imported by it). The name is a unit or folder key as [`architecture --level units`](#architecture) and `--folder` print them (`apps/web`, `src/cli`), a package name (`@acme/web`), or a workspace directory (`apps/web/src/components`, mapped to its key as [`diagram`](#diagram) maps `<dir>`). It takes one value: pass it once. The summary starts with a `Focus:` line and its totals cover the focus: its files, its units with their neighbours, the unit edges through it, the unit cycles it is in. Kept: the dead files in the focus or importing it; the mutual imports, weak dependencies and unused exports touching its files; the whole `cycle-break` of a unit cycle its unit is in, even when the cut is outside the focus; the matrix findings of its units and of their neighbours. `units.svg` and `matrix.svg` draw those units only, and the first folder diagram is the focus itself. The rules files still cover the whole workspace. An unknown name fails before anything is written, with the closest names (`Did you mean: …`); a directory holding several units asks for one of them. A focus with nothing to report prints zero totals and `Top action: none`.

<div align="center">
<img src="../media/init-focus.png" alt="index.html with --focus billing: only billing and its neighbour orders, the findings for billing under Cycles to cut: 2 (cycle-break and mutual-import) and Other leads: 1, and a Focus panel listing orders under Depends on and Used by, each with 1 file pair in a runtime cycle" width="800"/>
</div>

*`graph-it init --focus billing --output report` on `tests/demo/legacy-shop`.*

The dead-code scans take as long as [`graph-it check`](#check) and `graph-it check --unreferencedFiles` on the same workspace. `json` and `toon` list the report files under `reportFiles` (the page also under `page`), apart from the rules files under `written`.

```bash
graph-it init                                    # write the config, print the report
graph-it init --dry-run --format markdown > architecture-assessment.md
graph-it init --output architecture-report       # plus report.md, SVG diagrams and index.html
graph-it init --focus apps/api --output architecture-report   # one unit or folder and its neighbours
graph-it init --yes                              # merge into an existing config without a prompt
```

**Exit code**: 0, also when an existing config is kept; 1 on an invalid config or baseline, or an unknown or repeated `--focus`; 5 for `--output` outside the workspace or a refused write; 4 for another format.

### diagram

Writes a static architecture diagram: one level of the Architecture view as a bare SVG or one self-contained HTML page, or that level's data as a [diagram spec](#diagram-spec) for a diagram skill. It is computed from the index, so the same revision always gives the same file. Use it in a README, a wiki, a slide or a pull request.

Every diagram draws from one legend, shared with the `init` page, and lists only the styles it uses: dependency, upward, runtime cycle, type-only cycle (dotted: every import between its units is type-only), lazy cycle (dashed: it closes only through `import()`), cell to cut (matrix), rule broken, accepted in the baseline (dashed). A cycle block takes the style of its cycle and is titled with its kind; a broken rule outranks the cycle style of an edge. Edge and cell tooltips count the type-only file pairs. A [diagram spec](#diagram-spec) gives each cycle edge its `cycleKind` (`runtime`, `type-only`, `lazy`) and `typeOnlyEdgeCount` when some pairs are type-only.

```bash
graph-it diagram [<dir>] [--view units|folder|matrix|flow|sequence] [--folder <key>] [--format svg|html|diagram-spec|mermaid] [--theme light|dark] [--output <file>] [--rules [--config <file>] [--baseline [<file>]]]
graph-it diagram --spec <file.json> [options]
graph-it diagram --delta --base <git-ref> [--head <git-ref>] [--theme light|dark] [--output <file.svg>|-]
```

`--spec` draws an annotated diagram spec again: see [Annotated spec](#annotated-spec---spec).

| Option | Default | Meaning |
|--------|---------|---------|
| `<dir>` | — | Workspace directory, relative to its root (`\` is read as `/`), drawn as `--folder` draws its key: a unit root draws the unit's groups, a folder its own (an element's folder draws the element; an umbrella folder such as `src` is its unit). `.` draws the units. Comes first; not with `--folder` |
| `--view` | `units` (`folder` with `--folder` or `<dir>`) | `units`: the units in layers (layer 0 at the bottom), cycles outlined, stroke width = file pairs. `folder`: the groups below one unit or folder. `matrix`: the dependency structure matrix of the units, or with `--folder` of that folder's groups, in the [`architecture --matrix`](#architecture) order. `flow`: the calls of one symbol, see [Flow of one symbol](#flow-of-one-symbol). `sequence`: the same calls in order, see [Sequence of one symbol](#sequence-of-one-symbol) |
| `--folder <key>` | — | Unit or folder key, as [`architecture --folder`](#architecture) takes it; `\` is read as `/` |
| `--format` | `html` (`svg` when `--output` ends with `.svg`) | `html`: one page that follows the reader's light or dark scheme. `svg`: a bare SVG in one theme. `diagram-spec`: the data of `--view units` or `folder` as JSON (`--view matrix` with it exits 4). `mermaid`: `--view sequence` only (any other view with it exits 4) |
| `--theme` | `light` | `light` or `dark` colours, `--format svg` only |
| `--output <file>` | `architecture.html` / `architecture.svg` / `architecture.diagram-spec.json` | File in the workspace, relative to its root; missing folders are created. Its extension matches the format (`.html` or `.htm`, `.svg`, `.json`). `-` writes to stdout |
| `--rules` | off | Draws the violations of `graphit.architecture.json` in the error colour; the legend names the broken rules |
| `--config <file>` | `graphit.architecture.json` | Rules file, with `--rules` |
| `--baseline [<file>]` | off | With `--rules`: draws the violations the baseline accepts as dashed lines, counted apart (`3 violations (2 accepted)`). Without a file it reads `graphit.architecture.baseline.json`, which must then exist |
| `--delta` | off | Draws the before/after structure diff of two Git refs ([Architecture delta](#architecture-delta)). Needs `--base`; refuses `--view`, `--folder`, `--spec`, `--rules`, `--config`, `--baseline`, `--maxSteps`, `--startLine`, `--depth`, `--maxMessages`, `--participants` and `<dir>` |
| `--base <ref>` / `--head <ref>` | — / `HEAD` | With `--delta`: the refs compared (branch, tag or commit) |

At most 60 units or groups are drawn, the largest ones; a note counts the others, and the header counts cover the whole level. Under the matrix, a note says how to read it: row imports column, N file pairs per cell, the greyed diagonal counting the pairs inside each row. The output has no script, no external resource and no `foreignObject`. Labels are escaped, and paths are workspace-relative.

<img src="../media/cli-diagram-units.svg" alt="graph-it diagram on tests/fixtures/workspaces-project: seven units in three layers, the cycle between @ws/core and @ws/types outlined, edge widths by file pairs, and a legend" width="596"/>

*`graph-it diagram --format svg` on `tests/fixtures/workspaces-project`.*

**Output**: one line, for example `Diagram written to architecture.html: 7 units · 3 layers · 1 cycle · 0 violations.` With `--output -`, the SVG or HTML goes to stdout instead.

**Exit code**: 0 when the file is written. An invalid `--view` or `--theme`, a `--folder` without files, a `<dir>` that is missing, holds no indexed file or spans several units, `--view folder` without `--folder` or `<dir>`, `--view units` with `--folder` or `<dir>`, `<dir>` with `--folder`, `--theme` with `--format html` or `diagram-spec`, `--config` or `--baseline` without `--rules`, a missing rules file, a missing named baseline or an `--output` whose extension does not match the format (`--format svg --output a.html`) exit 1. A `<dir>`, `--output`, `--config` or `--baseline` outside the workspace exits 5, and any other `--format`, or `diagram-spec` with `--view matrix`, exits 4.

**MCP and VS Code**: the `graphitlive_export_architecture_diagram` MCP tool and the `graph-it-live_export_architecture_diagram` Language Model tool (`#graphArchitectureDiagram`) draw the same diagram from `view`, `folder`, `diagramFormat` (default `svg`), `theme`, `rules`, `config` and `baseline`. They return the markup inline up to 60,000 characters; with `output`, or for a larger diagram, they write it to that workspace file (default `architecture.<diagramFormat>`) and return its workspace-relative path. With `rules` and no `baseline`, they read `graphit.architecture.baseline.json` when it exists, as `check_architecture` does. An `output` outside the workspace is refused before any work. `diagramFormat: "diagram-spec"` returns the spec below as `markup` (default file `architecture.diagram-spec.json`).

#### Architecture delta

<div align="center">
  <img src="../media/architecture-delta.png" alt="graph-it diagram --delta on the legacy-shop demo after a refactor commit: Before and After on the same grid; the units store and money are added, legacy is removed, ui shrinks from 2 files to 1, and the cycles billing-orders and domain-ui are resolved; the list of 16 changes follows" width="900"/>
</div>

*`graph-it diagram --delta --base HEAD~1` on a copy of `tests/demo/legacy-shop` after one refactor commit: the price formatter moves to a new `money` unit, order storage to a new `store` unit, and the `legacy` report is deleted, which resolves both cycles.*

`graph-it diagram --delta --base origin/main` writes `architecture-delta.svg`: two panels on the same grid, Before and After, then the list of every change (units and unit edges added, removed, changed, renamed or rewired, cycles, rule violations). A status is told by its word and its border (width and dash), never by colour alone. It reads the same comparison as the `structure` of [`review-pr`](#review-pr), so the counts match. At most 40 units, 60 edges and 60 rows are drawn, changed ones first. Four or more ADDED (or four or more REMOVED) units in one folder (`packages/app-store/*`) are one box: its meta line says the unit count, its ledger row lists the names, and edges to the same unit are merged with their file pairs summed; a violation end and any rewired, changed, renamed or context unit keep their own box. Thin grey arrows are the unchanged unit edges between drawn units, and free unit slots (after folding) are filled with the unchanged units most linked to the changed ones; a context unit left with no drawn edge and no drawn cycle is not drawn. An unchanged edge that a rules-file change breaks is drawn red like a changed one. When the two panels side by side would be wider than 4,000 px, After is drawn below Before on the same grid. A note counts what stays out (changed units, edges, unchanged units and edges) and names `graph-it review-pr --base <ref> --format json` or `graph-it architecture --level units --format json` for the full list. Git rename detection that could not read every file is a warning on stderr and in the footer.
`--delta` writes `--format svg` only (the default; `html`, `diagram-spec` and `mermaid` exit 4, and so does `--output x.html`). `--output -` writes the SVG to stdout, the notes go to stderr. The architecture changed when a unit is added, removed, renamed or changes role, a unit edge appears or disappears, a cycle appears or is resolved, or the rules verdict moves; file and file-pair counts alone do not count. Otherwise no file is written (an earlier one is left untouched): stdout says `No architecture change between <base> and <head> (N units, M unit edges compared): no diagram written.` and the exit code is 0. It exits 1 without `--base`, with `--base` or `--head` but no `--delta`, with a refused option, an unknown ref, an invalid `--theme`, and for a comparison with no analyzable file or no structure (a limitation says why); an `--output` outside the workspace exits 5.

#### Flow of one symbol

`--view flow <file#symbol>` draws the calls of one entry symbol from the call graph index instead of an architecture level: one column per step in call order (a step is one file's symbols, the entry first), one row per lane. A call under a `catch` / `except`, or in a branch that throws or exits with a failure code, is on the **error** lane; a call in a branch that ends in `return` or a successful exit is on the **alternative** lane; any other is on **main**. Lanes are read from the call sites of TypeScript, JavaScript and Python; in another language every step is on main, in call order, and a note says so. Each edge is labelled with its condition when it is short, else with its call line.

```bash
graph-it diagram --view flow <file#symbol> [--maxSteps <n>] [--startLine <n>] [--format svg|html|diagram-spec] [--theme light|dark] [--output <file>]
```

| Option | Default | Meaning |
|--------|---------|---------|
| `<file#symbol>` | — | Entry symbol and its file, relative to the workspace root |
| `--maxSteps <n>` | `8` | Most steps drawn, 1 to 12. Past the cap, a note counts the callees left out and gives the `--maxSteps` that draws them, up to 12 |
| `--startLine <n>` | — | Declaration line of the symbol, 1-based (the editor line), to pick one of several same-name symbols in the file |
| `--output <file>` | `flow.html` / `flow.svg` / `flow.diagram-spec.json` | As for the other views |

`--format diagram-spec` writes the flow model as JSON (`kind: "flow"`): its `caption` (title, caption and counts lines), its steps with title, subtitle, file, 1-based line, lane and symbol count, its edges with call line, relation, lane, condition and the `label` drawn on them, and `omittedSteps`. An agent may rewrite the texts and draw them with [`--spec`](#annotated-spec---spec). A warm run restores the call graph from `.graph-it/cache/` and re-extracts only the files that changed.

<img src="../media/cli-diagram-flow.svg" alt="graph-it diagram --view flow on src/mcp/worker/invokeTool.ts#invokeTool: eight steps in call order, postMessage on the alternative lane, closestPathsHint on the error lane, edge labels with the call lines, and a note counting one callee left out" width="1000"/>

*`graph-it diagram --view flow src/mcp/worker/invokeTool.ts#invokeTool --format svg` on this repository.*

**Exit code**: 1 for `--view flow` without a `<file#symbol>` (or without `#symbol`), a `<file#symbol>` with another view, an unknown symbol (the message names the closest ones), an ambiguous one or a `--startLine` no symbol of that name starts at (both list the candidates with their lines), a missing file (with the closest paths), a `--maxSteps` outside 1–12 or not a number, a `--startLine` below 1, `--folder`, `--rules`, `--config` or `--baseline` with `--view flow`, and `--maxSteps` or `--startLine` without it. A `<file#symbol>` or `--output` outside the workspace exits 5; any other `--format` exits 4.

**MCP and VS Code**: `export_architecture_diagram` takes `view: "flow"` with `filePath` (workspace-relative or absolute, inside the workspace), `symbolName`, `startLine` (1-based) and `maxSteps` (1 to 12), and returns the same markup as the CLI (default file `flow.<diagramFormat>`). `folder`, `rules`, `config` and `baseline` are refused with a flow, and the flow parameters without it. The VS Code language model tool reads the index of the Call Graph panel; without one it answers `Call graph index not available. Open the Call Graph panel (graph-it-live.showCallGraph) first to build the index.`

#### Sequence of one symbol

`--view sequence <file#symbol>` draws the same calls as a UML sequence diagram: one lifeline per file (or per class with `--participants class`), one message per call, depth-first in call order, an activation bar from each call to its last sub-call (a self-call nests its bar), and the `alt`, `opt`, `loop` and `catch` fragments the calls sit in, each with its guard (the condition, `else`, the case, the loop head or the catch clause). A reference (a function passed, not called) is a dotted message; a call inside a `catch` / `except` is drawn in the error colour. Fragments are read from the call sites of TypeScript, JavaScript and Python; in another language the messages come in call order and a note says so.

```bash
graph-it diagram --view sequence <file#symbol> [--depth <n>] [--maxMessages <n>] [--participants file|class] [--startLine <n>] [--format svg|html|diagram-spec|mermaid] [--theme light|dark] [--output <file>]
```

| Option | Default | Meaning |
|--------|---------|---------|
| `<file#symbol>` | — | Entry symbol and its file, relative to the workspace root |
| `--depth <n>` | `3` | Deepest call level drawn, at least 1; the entry's own calls are level 1 |
| `--maxMessages <n>` | `30` | Most messages drawn, 1 to 60 |
| `--participants` | `file` | `file`: one lifeline per file. `class`: one per class for methods, a free function stays on its file's. At most 12 lifelines |
| `--startLine <n>` | — | Declaration line of the symbol, 1-based, to pick one of several same-name symbols in the file |
| `--format` | `html` (`svg` when `--output` ends with `.svg`, `mermaid` when it ends with `.mmd` or `.mermaid`) | `mermaid`: a Mermaid `sequenceDiagram` text that GitHub renders in a ```` ```mermaid ```` block, with the same lifelines, messages, activations and fragments (a catch is a `break` block) and the notes as a `Note` over every lifeline |
| `--output <file>` | `sequence.html` / `sequence.svg` / `sequence.mmd` / `sequence.diagram-spec.json` | As for the other views |

Past a bound, a note under the diagram counts the calls left out and gives the option that draws them: `19 calls past depth 3 left out: rerun with --depth 4`, `at least 21 calls past 30 messages left out: rerun with --maxMessages 51`, `2 calls into lifelines past 12 left out: rerun with --participants file`. A callee called twice is expanded under its first message only. Not drawn: calls through dynamic dispatch or a library callback, code in `node_modules`, and return values. Labels are escaped in SVG and HTML; in Mermaid text, `;`, `#`, `<`, `>`, `%`, `&`, quotes, backticks, brackets and control characters are replaced with spaces.

`--format diagram-spec` writes the sequence model as JSON (`kind: "sequence"`): `entry` and `entryLine`, `participants`, `messages` (caller and callee lifelines, called symbol and its file and line, call site, relation, level, parent message, `await`, `repeat`, `recursive` and the `label` drawn), `fragments` with their operands' guards and first and last messages, and `omitted`. A warm run restores the call graph from `.graph-it/cache/` and re-extracts only the files that changed.

<img src="../media/cli-diagram-sequence.svg" alt="graph-it diagram --view sequence on src/cli/commands/diagram.ts#run at depth 2: lifelines for diagram.ts, options.ts, errors.ts and the modules it calls, activation bars, opt and alt fragments with their guards, and the notes counting the calls left out" width="1000"/>

*`graph-it diagram --view sequence src/cli/commands/diagram.ts#run --depth 2 --format svg` on this repository.*

**Exit code**: 1 for `--view sequence` without a `<file#symbol>`, an unknown symbol (the closest ones named), an ambiguous one or a `--startLine` no symbol of that name starts at (both list the candidates with their lines), a missing file (with the closest paths), a `--depth` below 1, a `--maxMessages` outside 1–60, a `--participants` other than `file` or `class`, `--maxSteps`, `--folder`, `--rules`, `--config` or `--baseline` with `--view sequence`, and `--depth`, `--maxMessages` or `--participants` without it. A `<file#symbol>` or `--output` outside the workspace exits 5. `--format mermaid` with `--view units`, `folder`, `matrix` or `flow` exits 4, as any other `--format` does.

**MCP and VS Code**: `export_architecture_diagram` takes `view: "sequence"` with `filePath`, `symbolName`, `startLine`, `depth`, `maxMessages` and `participants`, and `diagramFormat: "mermaid"`; it returns the same markup as the CLI (default file `sequence.<diagramFormat>`, `sequence.mmd` for Mermaid). `maxSteps`, `folder`, `rules`, `config` and `baseline` are refused with a sequence, `depth`, `maxMessages` and `participants` without it, and `diagramFormat: "mermaid"` with any other view.

#### Diagram spec

`--format diagram-spec` writes the exact data of the level as JSON, valid against [`schemas/diagram-spec.schema.json`](../schemas/diagram-spec.schema.json), so that a drawing skill (for example `diagram-design`) draws a hand-crafted or branded diagram without guessing the architecture. It lists every node, with no 60-node cap, sorted by key; the same revision gives the same document.

| Field | Content |
|-------|---------|
| `version` | `1`; bumped only when a field changes meaning or goes away |
| `workspace`, `level`, `scope`, `revision`, `date`, `filters` | Workspace folder name, `units` or `groups`, `units` or the folder key, index revision, its day, view filters |
| `caption` | `title`, `caption` and `counts`: the header lines of the generated diagram |
| `counts` | `nodes`, `layers`, `cycles`, `edges`, `violations` |
| `layers` | Ascending; layer 0 depends on no other node and sits at the bottom |
| `nodes` | `key`, `label`, `layer`, `fileCount`, `internalEdgeCount`, and `role` at the units level |
| `edges` | `from`, `to`, `fileEdgeCount` (the weight), `kind` (`down`, `upward`, `cycle`), `cycleKind` on cycle edges (`runtime`, `type-only`, `lazy`), `typeOnlyEdgeCount` (absent when none), `rules` broken, `accepted` by the baseline |
| `cycles` | The nodes of each dependency cycle |
| `violations` | With `--rules`: the rule-breaking file pairs between two nodes, those accepted, the broken rules' names |

```json
{
  "$schema": "https://raw.githubusercontent.com/magic5644/Graph-It-Live/main/schemas/diagram-spec.schema.json",
  "version": 1,
  "workspace": "workspaces-project",
  "level": "units",
  "scope": "units",
  "caption": { "title": "Architecture · workspaces-project", "caption": "units · revision bfe727ad97ac · 2026-11-06", "counts": "7 units · 3 layers · 1 cycle · 0 violations" },
  "layers": [{ "layer": 0, "nodes": ["packages/core", "packages/types"] }, "..."],
  "nodes": [{ "key": "apps/web", "label": "@ws/web", "layer": 2, "fileCount": 2, "internalEdgeCount": 1, "role": "unknown" }, "..."],
  "edges": [{ "from": "apps/web", "to": "packages/core", "fileEdgeCount": 1, "kind": "down", "rules": [], "accepted": false }, "..."],
  "cycles": [["packages/core", "packages/types"]],
  "violations": { "count": 0, "accepted": 0, "rules": [] }
}
```

*Excerpt of `graph-it diagram --format diagram-spec` on `tests/fixtures/workspaces-project`.*

#### Annotated spec (`--spec`)

`--spec <file.json>` draws a spec written by `--format diagram-spec` (a flow, a sequence or an architecture level) again, after an agent or a person rewrote its texts in plain language. Graph-It-Live stays the source of truth: the command rebuilds the same spec from the current index, compares the two field by field, and takes only these texts from the file.

```bash
graph-it diagram --spec <file.json> [--format svg|html|diagram-spec|mermaid] [--theme light|dark] [--output <file>] [--rules [--config <file>] [--baseline [<file>]]]
```

| Spec | Texts that may change | Everything else |
|------|-----------------------|-----------------|
| Flow (`kind: "flow"`) | `nodes[].title`, `nodes[].subtitle` (also added or removed), `edges[].label`, `caption.title`, `caption.caption` | Ids, order, lanes, files, lines, relations, conditions, counts, `entry`, `maxSteps` must match the index |
| Sequence (`kind: "sequence"`) | `participants[].title`, `messages[].label`, `fragments[].operands[].guard`, `caption.title`, `caption.caption` | Lifeline and message ids, their order, files, lines, relations, levels, fragments, counts, `entry`, `entryLine`, `depth`, `maxMessages`, `participantsBy` must match the index |
| Architecture level | `nodes[].label`, `caption.title`, `caption.caption` | Keys, layers, edges, cycles, counts, violations and `revision` must match; `date` is not compared |

The spec says what it draws: a flow its entry step (`entry`, the entry step's `line` and `maxSteps`), a sequence its entry (`entry`, `entryLine`, `depth`, `maxMessages`, `participantsBy`), an architecture spec its `level` and `scope`. So `--spec` takes no `--view`, `--folder`, `<dir>`, `<file#symbol>`, `--maxSteps`, `--depth`, `--maxMessages`, `--participants` or `--startLine`. For an architecture spec exported with `--rules`, pass the same `--rules`, `--config` and `--baseline`; they are refused with a flow or sequence spec. A sequence spec is also drawn with `--format mermaid`; another spec with it exits 4.

An untouched spec draws the same bytes as the direct command (`--view flow <file#symbol>`, `--view sequence <file#symbol>`, or the level), in SVG, HTML and diagram-spec (and Mermaid for a sequence). Texts are sanitized (control characters replaced, markup escaped) and cut with "…" to what their box holds: 32 cells for a node title or label, 40 for a subtitle, 20 for an edge label, 24 for a lifeline title, 28 for a message label, 40 for a guard, 96 for a caption line. The output names every rewritten text that was cut:

```bash
graph-it diagram --view flow src/cli/commands/diagram.ts#run --format diagram-spec --output run.json
# an agent rewrites titles, labels and caption in run.json
graph-it diagram --spec run.json --format svg --output docs/run-flow.svg
# Diagram written to docs/run-flow.svg: 8 steps · 11 calls · 0 references. Cut to fit their box (ends with "…"): edges[0].label.
```

With `--output -` the markup goes to stdout and the cut note to stderr.

**Exit code**: 1, with one line naming the file and the JSON path, for:

- invalid JSON, a document that is not a JSON object, a `version` other than `1`, or a `kind` other than `"flow"` or `"sequence"` (none for an architecture level);
- an unknown node, edge, lifeline or message id (`nodes[3] src/x.ts#nope is not in the current index …`, `messages[0] m9 is not in the current index; lifelines and messages cannot be added or renamed …`, with the closest ids), an added, removed or duplicated one;
- any other changed field (`nodes[2].lane is "error" in the spec, "main" in the current index …`), an unknown field, or an empty or non-string text;
- a stale spec: an architecture spec of another revision (or drawn with other rules), or a flow whose entry symbol moved or is gone (`run.json is stale: No symbol 'run' starts at line 12 …`); export the spec again and redo its annotations;
- a missing file (with the closest paths), a file over 8 MB;
- `--spec` with `--view`, `--folder`, `<dir>`, `<file#symbol>`, `--maxSteps`, `--depth`, `--maxMessages`, `--participants` or `--startLine`, `--rules`, `--config` or `--baseline` with a flow or sequence spec, and an `--output` that is the spec itself.

A spec outside the workspace exits 5; any other `--format` exits 4.

**MCP and VS Code**: `export_architecture_diagram` takes `spec` (a workspace-relative JSON file) with the same rules: `view`, `folder`, `filePath`, `symbolName`, `startLine`, `maxSteps`, `depth`, `maxMessages` and `participants` are refused with it, `rules`, `config` and `baseline` apply to an architecture spec. The result adds `cut`, the JSON paths of the rewritten texts that were cut, when there is one. In the REPL, `/diagram --spec <file>` resolves the file against the `/scope` directory and draws the spec's own level, not the scope.

### check

Find unused exported symbols (dead code) — either workspace-wide, scoped to a directory, or for a single file.

JSX/TSX runtime references count as consumers: `<Card />`, namespace/aliased components,
handlers and render props keep the proven target out of unused-export results, including
same-file JSX and `createRoot(...).render(<App />)` at file scope. Self-reference alone
does not establish a consumer. Function/class default exports in `.jsx`/`.tsx` are
conservatively treated as possible external framework entry points even without an
in-workspace importer; this can retain an unused default component. Files a framework
loads by file name (`convention:framework-route`) and migration files (`convention:migration`)
are left out too (see [Unreferenced files](#unreferenced-files)). A named export without a proven consumer or this entry-point rule
may still be reported: no known consumer was found, which is not proof of runtime
unreachability. Missing imports, shadowed names and ambiguous targets are never guessed.

```
graph-it check [target] [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| *(none)* | Scan the entire workspace for unused exports |
| `<directory>` | Scan a specific directory and its subdirectories |
| `<file>` | Check a single file for unused exported symbols |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--minConfidence` | `high` | Lowest confidence listed: `high`, `medium` or `low` (see below); the other items are counted in `byConfidence` |
| `--verbose` | off | Workspace or folder scan: also list as `excluded` the unused exports left out, each with its `reason` (see below) |
| `--unreferencedFiles` | off | Workspace or folder scan: list whole files no production file imports instead of unused exports (see [Unreferenced files](#unreferenced-files)); `--minConfidence` then defaults to `low` |
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format |

**What it does:**

Combines the reverse index with per-file symbol analysis to find exports no workspace file uses. Only module-level declarations are exports: a method, a nested function or a Rust `impl` member is never reported. Go, Java and C# are read by name (see **Go**, **Java** and **C#** below). Each item carries a `confidence`, machine-readable `reasons` and `evidence` (`importers`: how many files import the file, `firstImporters`: the first three, workspace-relative; `dynamicLoads` when a computed load may reach it). A dynamic `import()` or a `require()` uses the names destructured from it or read on its module object; a module object that leaves the call (returned by a loader, passed to a function, stored) uses every export, and the one-argument loader of `lazy`, `defineAsyncComponent` or `loadable` uses `default`.

| Confidence | Reason codes | Meaning |
|------------|--------------|---------|
| `high` | `importers-use-other-exports` | The file is imported, none of its importers (direct or through a barrel) uses this export, and nothing below applies. A deletion candidate. |
| `medium` | `test-only-use` | Only test files use the export (`*.test.*`, `*.spec.*`, `*.e2e.*`, `*.<kind>-test.*` like `.integration-test.ts`, `test_*.py`, `*_test.py`, `conftest.py`, `*_test.go`, `*Test.java`, `*Tests.java`, `*IT.java`, `Test*.java`, files under `*.Tests` / `*.UnitTests` / `*.IntegrationTests` folders and `test/`, `tests/`, `__tests__/`, `spec/`, `e2e/`, `__fixtures__/`, `__mocks__/`, `playwright/`, `cypress/`). |
| `medium` | `dynamic-import-in-workspace` | A workspace file loads modules by computed path and may reach this file: `` import(`./plugins/${name}`) `` or `'./x/' + name` reaches the files under that prefix; a bare or aliased prefix (`` `@/plugins/${name}` ``, Python `'plugins' + name`) reaches the whole workspace; a fully computed `import(name)`, `require(name)`, `importlib.import_module(name)` or `__import__(name)` reaches the files under the caller's folder; a Python importer reading attributes by computed name (`getattr(mod, name)`) reaches the module it imports. |
| `medium` | `convention:decorated` | Python: a decorator may register the definition by reference (`@app.route`, `@click.command`, `@pytest.fixture`), and so may what it calls. Java: an annotation on the member or its type (`@Bean`, `@Inject`, `@JsonProperty`; not `@Override`, `@Deprecated`, `@SuppressWarnings`, `@SafeVarargs`, `@FunctionalInterface`). C#: an attribute on the member or its type (`[HttpGet]`, `[ApiController]`, `[JsonProperty]`; not `[Obsolete]`, debugger, nullability or trimming attributes). |
| `medium` | `convention:implements` | Go: a method may satisfy an interface (Go interfaces are implicit), whose caller may be outside the workspace. Java: an `@Override` method, C#: an `override` method, called through its supertype. |
| `medium` | `outside-any-project` | C#: the file belongs to no `.csproj` (below none, removed by `Compile Remove`, or default items off): another build may compile it, so an item that would be `high` is `medium`. |
| `medium` | `named-in-own-file` | Its file writes the name again (comments aside): code of the file may use it, so removing the `export` may be the fix rather than deleting the code. |
| `medium` | `name-written-elsewhere` | Rust: another Rust file writes the name; the Rust analysis does not follow type uses, `Type::new()` or nested grouped `use`. |
| `medium` | `convention:test-file` | The export sits in a test file, where fixtures hold unused code on purpose and test runners load files by name. |
| `medium` | `convention:generated` | The file header (first 1,024 characters) says it is generated (`@generated`, `DO NOT EDIT`, `DO NOT MODIFY`, `auto-generated`, `automatically generated`): the next generation restores a deletion, so change the generator's input instead. |
| `medium` | `published-deep-import` | The file belongs to a published package (a `name`, not `private`) with no `exports` map, which the workspace itself imports by deep path (`'<name>/<file>'`): Node resolves any file of such a package, so projects outside the workspace may import this one too. |
| `low` | `no-importer` | Nothing imports the file (directly or through a barrel): most often an entry point by convention (script, handler, config file, migration). Review only, never a deletion. The other reasons that apply follow it. |

**Go** imports packages (folders), not files, so its exports are read by name (ADR-699): an export is a capitalised top-level function, type, variable or constant, or a capitalised method of a capitalised type. It is used when another file of its package writes its name, or a file importing its package writes `pkg.Name` (with a dot import, `Name`); a method when any Go file writes `.Name`. Comments, strings, declarations and receivers are no use. A name collision can only keep a dead export alive. `importers` are the files importing the package (its other files for `package main`); a package nobody imports is `low`. A method of an unused type is not listed apart: the type is. `check <file>` on a file of another language (`.kt`, `.csproj`) fails with the supported extensions; a folder with none of them reports `scannedFiles: 0` and a `hint` saying so.

**Java** is read by name too: an export is a `public` type (nested ones in an exported type too), or a `public` method or field of an exported type (interface and annotation members are public unless `private`); constructors and enum constants count as their type. A type is used when another Java file writes its name, bare or qualified; a method or field when another file writes `.name` or `Type::name`, or writes it bare in a type that extends or implements its owner (directly or through another subtype), or through `import static Owner.*`. XML (Spring, MyBatis, `web.xml`) and JSP files count as readers: every name they write is a use. No type inference: a name collision can only keep a dead export alive. `importers` are the other Java files writing the top-level type's name. A member of an unused type is not listed apart: the type is.

**C#** is read by name the same way: an export is a `public` type (class, struct, interface, enum, record, delegate; nested ones in an exported type too) or a `public` method, property, field or event of an exported type (interface members are public unless `private`). Constructors, operators, indexers and enum members count as their type; an explicit interface implementation (`void IFoo.Bar()`) is no export. A type is used when another C# file writes its name; a member when another file writes `.Name` (an object initializer `new T { Name = 1 }` too), or writes it bare in a subtype of its owner (directly or not), through `using static Owner;` (a `global using static` in any file), or in another part of a `partial` owner. Razor, XAML and Web Forms files (`.cshtml`, `.razor`, `.xaml`, `.axaml`, `.aspx`, `.ascx`) count as readers: every name they write is a use. `.csproj` files are no source: `check App.csproj` fails with the supported extensions.

The default lists `high` items only; `byConfidence` counts every item found and `hint` tells how to list the others. When a listed file is Python, `hint` also says that a use through a module attribute (`package.module.name`) may be missed: check by hand before you remove a listed symbol. `test-only-use` items are new compared with releases before 1.25.0, which did not report an export used by tests at all.

**Declared entry points** count as used, with everything they re-export (`export *`, named re-exports, `export * as ns`, Python `from x import *`, Rust `pub use`), and what they call in their own file. Each package of a monorepo is read through its own manifest, once per scan:

| Manifest | Declared as used | `reason` in `--verbose` |
|----------|------------------|-------------------------|
| `package.json` | `main`, `module`, `browser` (path or map), `types` / `typings`, `exports` (every subpath and condition, `*` patterns; `null` excludes), `bin` (path or map). A publishable package (`name`, not `"private": true`) with no `main`, `module` or `exports` loads `index.js`, as npm does. | `declared:<manifest>#main`, `#exports["./x"]`, `#bin["tool"]`, `#main(default: index.js)` |
| `pyproject.toml` | `[project.scripts]`, `[project.gui-scripts]`, `[project.entry-points.*]`, `[tool.poetry.scripts]`: the attribute named after `:` (the whole module without one), in the manifest folder or its `src/` | `declared:<manifest>#project.scripts.<name>` |
| `setup.cfg` / `setup.py` | `[options.entry_points]` / the `entry_points` strings `name = module:attr` | `declared:setup.cfg#options.entry_points.<group>`, `declared:setup.py#entry_points` |
| Python package | `__main__.py`, the names of `__all__` in an `__init__.py` | `declared:__main__.py`, `declared:<file>#__all__` |
| `Cargo.toml` | the lib crate (`[lib] path`, else `src/lib.rs` of a `[package]`): its `pub` items and those of the modules it reaches through `pub mod` (never `pub(crate)`); `fn main` of `[[bin]] path`, `src/main.rs`, `src/bin/*.rs` | `declared:<manifest>#lib`, `#bin` |
| Rust source | functions marked `#[test]`, `#[bench]`, `#[no_mangle]`, `#[export_name]`, `#[proc_macro*]` | `attribute:#[no_mangle]` |
| `go.mod` | every file of a package another module may import: below the `go.mod` folder (not in a nested module), not `package main`, not under an `internal/` or `testdata/` folder: the module's public API | `declared:<manifest>#module` |
| Go source | `Test*`, `Benchmark*`, `Example*`, `Fuzz*` functions of a `_test.go` file, run by `go test`; a function marked `//export` for C (cgo); a name in a `//go:linkname` directive counts as used | `convention:test-function`, `convention:cgo-export` |
| `pom.xml` / `build.gradle` / `build.gradle.kts` | every file under `src/main/java` of a module that publishes (its build file or one above it names `distributionManagement`, `central-publishing`, `nexus-staging`, `maven-publish`, `java-library` or `vanniktech`, and the module does not skip `maven-deploy-plugin`), when it has no `module-info.java` | `declared:<manifest>#publish` |
| `module-info.java` | every file of an `exports` package | `declared:<manifest>#exports` |
| `META-INF/services/*` | the classes it lists (`$` for a nested class), next to a build file | `declared:<services file>` |
| Java source | `public static void main(String[])` and its class; an annotated method of a test file (`@Test`) | `convention:main`, `convention:test-function` |
| `*.csproj` | every `.cs` file of a library published as a NuGet package: package metadata (`PackageId`, `PackageTags`, `PackageProjectUrl`, `PackageLicense*`, `PackageReadmeFile`, `PackageIcon`, `IsPackable` or `GeneratePackageOnBuild` true) in the project or a `Directory.Build.props` above it, not `OutputType` `Exe`/`WinExe`, not `IsPackable` false; every `.cs` file of a test project (xunit, NUnit, MSTest, TUnit, `Microsoft.NET.Test.Sdk`, `IsTestProject`). A nested project's files belong to it | `declared:<manifest>#package`, `convention:test-project` |
| C# source | `static Main` and its type, every export of a file with top-level statements; an attributed method of a test file (`[Fact]`) | `convention:main`, `convention:test-function` |
| `serverless.yml` / `serverless.yaml` | `functions.<name>.handler`: `src/handler.main` names the export `main` of `src/handler.ts` (or `.js`, `.mjs`, ...) or `src/handler.py`, from the manifest folder; a Python `pkg.module.func` reads `pkg/module.py` | `declared:<manifest>#functions.<name>.handler` |
| `template.yaml` / `template.yml` (AWS SAM) | the `Handler` of each `AWS::Serverless::Function` resource, under its `CodeUri` folder (both from `Globals.Function` when the resource has none; the template folder without `CodeUri`), Node `src/index.handler` and Python `app.lambda_handler` alike. A `CodeUri` that is an S3 map or a `!Ref` names no workspace folder: the function is skipped | `declared:<manifest>#Resources.<id>.Properties.Handler` |
| Deployment manifests: `Dockerfile*`, `Containerfile*`, compose and other YAML, `Procfile`, `template.json` | each `module.name` / `module:name` pair (a Lambda `CMD ["lambda_function.handler"]`, `uvicorn app:app`) names the export `name` of the files called `module` (`module.py`, `module.ts`, a package's `__init__.py`) in the manifest's folder or below, where its build context copies from; a file of the same name elsewhere is not reached. A whole file is left out of the unreferenced files only when it exports that name | `declared:<manifest>#CMD` |
| `codegen.yml` / `.yaml` / `.json` / `.ts` (graphql-codegen) | every file a `generates` key names, from the config folder; a key ending in `/` (a preset's output folder, `src/gql/`) covers every file under it. Generated, not an entry point: the next generation restores a deletion, so all its exports are left out, and `generatedFiles` counts these files in the summary | `generated:<manifest>#generates["src/types.ts"]` |

A manifest path naming a build output is mapped back to its source: tsconfig `outDir` to `rootDir`, a bundle folder such as `dist/` to `rootDir`, `.js` to `.ts` / `.tsx` (`.mjs` to `.mts`, `.cjs` to `.cts`, `.d.ts` to `.ts`); when nothing matches, a bundle named after its entry (`dist/extension.js`) is matched to the only file with that stem under `rootDir`. A path that names no workspace file, or leaves the workspace (an absolute path, `..` past the root, in a handler or a `CodeUri` too), declares nothing. An invalid manifest (bad JSON, TOML or YAML, a field of the wrong type, a `codegen.ts` whose `generates` object never closes) is ignored with a warning naming the file. YAML manifests are read without a YAML library: block maps and sequences with plain or quoted values, which is what these files write; a flow map (`functions: { ... }`) declares nothing. A `codegen.ts` is read as text too: only the quoted literal keys of its `generates` object count. A JSX function or class default export, or a `.vue` default export, may be loaded by a framework: it is left out too, with `reason: convention:framework-default-export`.

Deployment manifests other than `serverless.yml` and SAM templates are read as text, not parsed: any `module.name` pair counts, a YAML key too, and no path is built from it, so nothing it writes reaches outside the workspace. `serverless.ts` is not read.


#### Unreferenced files

`graph-it check [folder] --unreferencedFiles` lists the whole files of the scope that no production file imports: the cheapest deletions on a legacy codebase, scripts and side-effect modules with no export included. It reads the reverse index and the workspace text facts only, never the symbols of an imported file, so it is faster than the export scan. MCP `scan_dead_code` and the Copilot tool take the same option as `unreferencedFiles: true`; `scopePath`, `maxFiles` and `truncated` behave as for the export scan.

| Confidence | Reason codes | Meaning |
|------------|--------------|---------|
| `medium` | `test-only-use` | Only test files import the file. `testImporters` lists every one of them: delete the file with its tests, or the test cases on it, a quick cleanup win. |
| `low` | `no-importer` | No workspace file imports the file, directly or as the target of a barrel. Delete it unless it is run by name (a script, a config file, a tool's entry). |
| `low` or `medium` | `cascade` | Only the dead files above and tests import the file (`via` lists the dead importers): it goes with them. Never above its own level nor any of its importers'; a dead cycle nothing else imports is `low`. |

The reasons of the export scan that apply follow: `dynamic-import-in-workspace`, `convention:generated`, `published-deep-import`. A file with one of them needs a check before deletion. Each file has `exports`, its exported symbol count (0 for a script). A file imported by a barrel counts as imported, even when nothing imports the barrel: the barrel is listed, and the files it re-exports show up once it is deleted.

Left out, and listed as `excluded` with `--verbose`:

| `reason` | Files |
|----------|-------|
| `convention:test-file` | Test files (`*.test.*`, `*.spec.*`, `*.e2e.*`, `*.<kind>-test.*` like `.integration-test.ts` or `.e2e-spec.ts`, and the files of `test`, `tests`, `__tests__`, `spec`, `e2e`, `__fixtures__`, `__mocks__`, `playwright`, `cypress` folders): a runner loads them by name |
| `declared:<manifest>#<field>` | Files a manifest declares (see the table above): Serverless and SAM handlers included |
| `generated:<config>#generates[...]` | Files a graphql-codegen config generates; `generatedFiles` counts them in the summary |
| `named-in:<file>` | Files whose path a non-test workspace file writes: a bundler entry (`entryPoints: ['src/worker.ts']`), a `package.json` script (`node scripts/x.mjs`), a Dockerfile command, a CI definition (`.github/workflows/*.yml`, `.github/actions/**/action.yml`, `.gitlab-ci.yml`, `azure-pipelines.yml`, `bitbucket-pipelines.yml`, `.circleci/config.yml`), a `Makefile`, `justfile`, `Taskfile.yml` or `*.sh` script, also from a `working-directory:` or after `cd <dir>`; and files a bundler loads: `import.meta.glob(...)` patterns (with `base`, `{a,b}`, `!` negations), `new URL('./x', import.meta.url)` (workers) and the entry an HTML page names (Vite's `<script type="module" src="/src/main.ts">`, from the page's folder); and the files of a package whose name a source builds at run time (`` `config.${mode}.ts` `` matches `config.prod.ts`). A path in a URL or an absolute path names no file. An HTML page names only its `src` / `href` attribute values, never its text or inline data (a report page embedding paths in JSON keeps no file alive); lint and format configs (ESLint, Prettier, Stylelint, Biome, markdownlint and their rc files) name none: their file lists run nothing |
| `convention:framework-default-export` | Files with a JSX or Vue default export |
| `convention:framework-route` | Files a framework loads by file name, when a `package.json` above the file depends on it: Next.js (`app/**/page`, `layout`, `route`, ..., `pages/**`, `middleware`, `instrumentation`), SvelteKit (`src/routes/**/+page`, `+layout`, `+server`, `src/hooks*`, `src/env`), Remix / React Router (`app/routes/**`, `app/root`), Nuxt (`pages`, `layouts`, `middleware`, `plugins`, `components`, `composables`, `utils`, `modules`, `server/{api,routes,middleware,plugins,utils,tasks}`, in `layers/*/` too), Astro (`src/pages/**`), Expo Router (`app/**`), Gatsby (`src/pages/**`), Storybook (`*.stories.*`). Their exports are left out of the export scan too |
| `convention:type-declaration` | `.d.ts`, `.d.mts` and `.d.cts` files: the compiler loads them, no import does |
| `convention:config-file` | `*.config.{js,ts,mjs,cjs,mts,cts}`, `.<tool>rc.{js,ts,...}`, `vercel.ts`, `codegen.ts` and `serverless.ts`: the tool (Vite, Vitest, ESLint, Vercel, graphql-codegen, Serverless, ...) loads them by name |
| `convention:migration` | Files of a migrations folder (`migrations/`, `data-migrations/`, `*_migrations/`, `alembic/versions/`): the migration tool runs them by folder. Their exports are left out of the export scan too |
| `unresolved-import-in-workspace` | A workspace import resolves to no file (a generated file not built yet), and this file lies in the folder that import would load: one confidence level lower |
| `excluded-importer-in-workspace` | A workspace import resolves to a file the analysis leaves out (.gitignore, .graphitignore, default exclusion), whose own imports are not followed, and this file lies in its folder: one confidence level lower |

**Unresolved imports.** `check --unreferencedFiles`, `summary`, `init` (and the `scan_dead_code` / `get_index_status` MCP tools and the VS Code indexing status) report, in one `unresolvedImports` block, the imports that follow no file: `count` (resolve to no file: TS/JS relative and alias paths, Python relative imports and workspace submodules, Go imports under the `go.mod` module, Rust `mod` declarations, Java classes of a workspace package), `excludedCount` (resolve to an excluded file), `caseMismatchCount` (differ only in letter case from an existing file: broken on Linux, the same report on every OS) and `notAnalyzedCount` (match only a file the analysis does not read, such as `./settings` with `settings.json`), each with examples naming the importing file, and what to do. `ambiguousCount` (C#: a type name declared in several files, none of which the file's usings or namespace pick; no edge is drawn; `ambiguousExamples` hold `file`, `specifier`, `name`, `line`, `candidates` and `candidateFiles`). Packages, C# namespaces and external C# types (`List`, `ILogger`) and Rust `use` paths are not counted. Without a reverse index the block is `{ tracked: false, warning }`, never absent.

| `gitignored` | Files the `.gitignore` of a folder below the root ignores: a package's build output or generated code. They stay indexed, so a git-ignored generated file that imports source files still counts as their importer |
| `convention:package-init` | A Python `__init__.py` next to other modules: Python runs it whenever one of them is imported |

**Cascade.** Deleting the files above often leaves others dead. The scan follows the reverse index to a fixed point: a file is live when a live production file imports it, so a file whose production importers are all dead is listed after them with `cascade`, chains and dead cycles (A imports B, B imports A, nothing else imports either) included. An entry point, an excluded file, an importer outside the scanned scope, a dead file something may still load (a computed import reaches it), or a dead file that runs as a program (no export, like `app/main.ts`, or `if __name__ == "__main__":`, `require.main === module`, `import.meta.main`, a Rust `fn main()`: most often an entry point no manifest declares) keeps what it imports alive. Every dead file has `tests`, the test files that import nothing but dead files: delete them with it. The tests of `testImporters` that also import live code need a cleanup instead.

```
$ graph-it check --unreferencedFiles --format markdown
## graph-it check --unreferencedFiles

2 file(s) listed out of 8 scanned, 0 of them dead by cascade (only dead files import them): 2 low, 0 medium (only tests import them).

| File | Exports | Confidence | Reasons | Dead importers | Tests to delete | Tests to clean up |
| --- | --- | --- | --- | --- | --- | --- |
| app/main.ts | 0 | low | no-importer |  |  |  |
| legacy/dailyReport.ts | 1 | low | no-importer |  |  |  |
```

**Output (text, workspace-wide):**

```
scannedFiles: 816
filesWithDeadCode: 14
totalUnusedSymbols: 20
minConfidence: high
byConfidence:
  high: 20
  medium: 120
  low: 18
hint: 120 medium, 18 low-confidence item(s) not listed: pass minConfidence low to list them.
entries:
  [0]:
    relativePath: src/analyzer/QueryEngine.ts
    unusedCount: 1
    unusedSymbols:
      [0]:
        name: RawNodeRow
        kind: InterfaceDeclaration
        line: 62
        confidence: high
        reasons: [importers-use-other-exports]
        evidence:
          importers: 8
          firstImporters: [src/analyzer/graph-context/GraphContextRetriever.ts, ...]
```

**Examples:**

```bash
# Workspace-wide dead code scan
graph-it check

# Scope to a directory
graph-it check src/utils/

# Single file check
graph-it check src/api/handlers.ts

# Every level, for review
graph-it check --minConfidence low

# Output as JSON for scripting
graph-it check --format json | jq '.entries[] | {relativePath, unusedCount}'

# Output as Markdown for PR descriptions
graph-it check --format markdown > dead-code-report.md

# Whole files nothing imports, with the left-out entry points
graph-it check src --unreferencedFiles --verbose --format markdown
```

> **Use case:** Run `graph-it check` in a pre-commit hook or CI step to prevent dead code from accumulating.

---

### trace

Trace the complete execution path from a starting symbol — following every function call recursively until leaf functions are reached.

```
graph-it trace <file>#<Symbol> [options]
```

**Arguments:**

| Argument | Format | Description |
|----------|--------|-------------|
| `<file>#<Symbol>` | `path/to/file.ts#FunctionName` | Entry symbol (file path + `#` + symbol name) |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format (`mermaid` generates a call flowchart) |
| `--maxDepth <N>` | `10` | Maximum recursion depth, 1-100 |

**What it does:**

A symbol the file does not write exits with code 1 and the closest names (`Symbol 'rnu' not found in src/a.ts. Did you mean: run?`), as the MCP tool `trace_function_execution` does; a missing file exits with code 1 too. A name written in the file that its symbol graph does not list, such as an imported one, is answered with a note that its callees were not verified. Starting from the specified symbol, follows every outgoing call edge recursively (DFS) and returns a tree showing the complete execution flow:
- Each function call with its file location
- Call ordering (numbered edges)
- Recursive calls / cycles detected and labelled

**Output (text):**

```
Trace: src/index.ts :: main
  calls: 3  unique symbols: 4  maxDepthReached: false

Call Chain:
  depth 1  main → sum  (src/utils.ts)  line 4
  depth 1  main → multiply  (src/utils.ts)  line 5
  depth 1  main → greet  (src/utils.ts)  line 6

Visited Symbols:
  - main  (src/index.ts)
  - sum  (src/utils.ts)
  - multiply  (src/utils.ts)
  - greet  (src/utils.ts)
```

**Output (mermaid):**

```mermaid
graph TD
  S0["main · src/index.ts"]
  S1["sum · src/utils.ts"]
  S2["multiply · src/utils.ts"]
  S3["greet · src/utils.ts"]
  S0 --> S1
  S0 --> S2
  S0 --> S3
```

**Examples:**

```bash
graph-it trace src/index.ts#main
graph-it trace src/api.ts#handleRequest --format mermaid
graph-it trace src/Spider.ts#crawl --maxDepth 5
graph-it trace src/mcp/mcpServer.ts#initializeServer --format json
```

> **Use case:** Before changing a function signature, run `trace` to see every downstream function that will be affected, all the way to leaf functions.

---

### context

Retrieve one bounded, evidence-backed graph context from the file dependency
graph and cross-file call graph.

```
graph-it context [question] [options]
```

The command supports `search`, `neighbors`, `path`, `impact`, `refactor`, and
`overview` modes. A question, at least one seed, or both `--from` and `--to`
must be supplied. Endpoints alone infer `path` mode.

The shared executor has these public entry points:

| Surface | Entry point |
|---------|-------------|
| CLI | `graph-it context` |
| CLI analysis-tool bridge | `graph-it tool graph_context` |
| MCP server | `graphitlive_graph_context` |
| VS Code Language Model tool | `graph-it-live_graph_context`, referenced as `#graphContext` in Copilot Agent mode |

Relation filters accept `CONTAINS`, `IMPORTS`, `CALLS`, `INHERITS`,
`IMPLEMENTS`, `USES`, `TESTED_BY`, `IMPACTED_BY`, `BELONGS_TO`, `REFERENCES`,
`EXPLAINS`, and `DOCUMENTS` (up to 12 unique values).

| Option | Default | Description |
|--------|---------|-------------|
| `--mode <mode>` | inferred | `search`, `neighbors`, `path`, `impact`, `refactor`, or `overview` |
| `--seeds <file#symbol>` | — | Repeatable seed; a symbol-only value is also accepted |
| `--from <file#symbol>` / `--to <file#symbol>` | — | Path endpoints |
| `--scope <glob>` | workspace | Workspace-relative `*`, `**`, `?` scope |
| `--depth <N>` | `2` | Traversal depth, 1–5 |
| `--max-nodes <N>` | `200` | Requested nodes per page, 1–500; mandatory seeds and path endpoints are preserved, so the actual count can exceed this value |
| `--token-budget <N>` | `4000` | Output budget, 500–16,000. A budget too small for every seed drops the lowest-ranked seeds and sets `truncated`; only path endpoints are non-negotiable. |
| `--relations <relation>` | all | Repeatable relation filter, maximum 12 unique values |
| `--directed` | false | Keep path traversal directed |
| `--cursor <cursor>` | — | Continue a truncated result |
| `--format <format>` | `text` | `text`, `json` or `toon` |
| `--detail <level>` | `standard` | `compact` (metadata stripped), `standard` and `full` (all fields). The token budget and `--max-nodes` set the node count at every level |
| `--workspace, -w <path>` | auto-detected | Workspace root |

```bash
graph-it context "what calls the request handler" --scope 'src/**' --format toon
graph-it context --mode path --from src/api.ts#handle --to src/db.ts#query --depth 4
graph-it context --mode impact --seeds src/api.ts#handle --relations CALLS --depth 3 --format json
graph-it context "how is authentication wired" --token-budget 8000 --format json
graph-it context "what calls the request handler" --format toon --detail compact --token-budget 800

# A continuation repeats the original request and options with nextCursor.
graph-it context "what calls the request handler" --scope 'src/**' --format toon --cursor '<nextCursor>'
```

Responses contain workspace-relative nodes, typed relations, provenance,
source line spans, paths, ambiguity candidates, omission counts, and a
continuation cursor when truncated. Source contents are not included; read the
identified files separately. JSON returns the structured response; TOON emits
`graph_context`, `nodes`, `edges`, `paths`, `ambiguous`, `omitted`, and
`nextQueries` blocks.

`seeds` is a list of node ids. The seed nodes themselves are in `nodes`, flagged
`isSeed` — they are not repeated.

Edges carry `relation`, `confidence`, `sourcePath` and `sourceLine` directly. An
`evidence` object is present only when it states something those fields do not:
the justification sentence for an ordinary edge is derived from its relation and
confidence, not stored on every edge.

Pick `--detail` by the fields you need. Every level fills the token budget
before truncating, and keeps the continuation cursor:

| Level | Fields |
|-------|--------|
| `compact` | language, score and edge source locations dropped, at most 3 `nextQueries` |
| `standard` (default) | complete |
| `full` | complete |

Because `compact` spends fewer tokens per node, the same budget returns more
nodes. A candidate too large for the remaining budget, such as a document linked
to many selected symbols, is skipped rather than ending the page.

Search seeds favor code: a test that matches the question ranks below matching
source symbols unless the question mentions tests. A symbol whose name equals a
whole word of the question (case-insensitive, stopwords aside) ranks before
symbols that only share its parts, so `normalizePath` comes before
`normalizeRelativePath`. Documents excluded by
`.gitignore` or `.graphitignore` (for example a generated `wiki/`) are not indexed.

MCP clients call the prefixed server tool name:

```json
{
  "arguments": {
    "mode": "path",
    "from": { "filePath": "src/api.ts", "symbolName": "handle" },
    "to": { "filePath": "src/db.ts", "symbolName": "query" },
    "scope": "src/**",
    "depth": 4,
    "maxNodes": 100,
    "tokenBudget": 4000,
    "directed": true
  }
}
```

In Copilot Agent mode, reference the native tool directly, for example:

```text
#graphContext Find the impact of src/api.ts#handle within src/** at depth 3.
```

The manifest name for that native tool is `graph-it-live_graph_context`.
Invalid or out-of-workspace paths are rejected. Ambiguous entities are returned
as scored candidates without a silent selection. A cursor is rejected if the
request, scope, budget, filters, or index revision changed. Unsupported language
constructs remain absent, and unresolved calls remain `external:` nodes with
evidence marked `AMBIGUOUS` when several internal targets match.

Because the cursor is bound to the index revision, a later standalone CLI
invocation can reject it after re-indexing. Start again without `--cursor` when
that happens.

For a method (TS/JS, Python, Go, Java, Rust), `get_impact_analysis` lists its callers from the call graph
(`dataSource: call-graph`). Name it `init` or `Service.init`; a name that several
classes declare is an error listing the qualified names. Calls outside a function, and calls whose receiver type is not resolved (untyped, dynamic, inherited, interface-typed), are not tracked,
so no answer on a method proves that a change is safe, and the summary says so.

```bash
graph-it tool get_impact_analysis --filePath src/service.ts --symbolName Service.init --includeTransitive=true
```

---

### review-pr

React JSX consumers are included in impact evidence with workspace-relative file and
1-based usage line, including through aliases and barrels. Review Gate and Branch Watch
reuse this analysis. Removing a function parameter must not discard a JSX consumer just
because it has no ordinary `Component(...)` call. `get_impact_analysis` also returns the
usage `line` when known. A runtime reference proves a dependency, not an invocation.
The same preservation applies to passed callbacks in plain JS/TS and Python; the
review does not discard them merely because the consumer passes a value instead of calling it.
React props-contract compatibility is not checked (**contrat de props non analysé**):
review affected consumers manually; impact is not proof that their props are broken or compatible.

A changed Vue SFC is compared by the names of the props and events it declares: `defineProps` (array,
object, type literal, a local interface or type alias, also under `withDefaults`), `defineEmits` (array, object,
type literal, call signatures), `defineModel('x')` (prop `x` and event `update:x`) and Options API `props` /
`emits`. The `<Component>.props` symbol then lists `prop 'label' removed` (breaking) or `event 'close' added`
(evidence), with the files that render the component as its consumers. Types are not compared. A contract typed by
an imported type, built at runtime or held in an external `<script src>` is reported as read in part: the evidence
and a limitation say so, and the review is partial. Branch Watch reports the same evidence.

Run a deterministic local review of a Git diff:

```bash
graph-it review-pr --base origin/main [--head <ref>] [--depth 3] [--maxFiles 200] [--deltaSvg <file.svg>] --format text|json|toon|markdown|sarif
```

`--deltaSvg <file.svg>` writes the [architecture delta](#architecture-delta) of the review's own comparison (no second read of the trees), only when the architecture changed; stdout still holds the review in any `--format`. A value that is missing, `-` or not a `.svg` exits 1, a path outside the workspace exits 5; with nothing to draw, no file is written, and an empty or missing comparison is said on stderr.

The command first ensures that the workspace index is available. It then lists changed files with `git diff` and compares exported TypeScript, JavaScript and Vue signatures, the functions, classes, methods and variables of Python modules, and C# types and members (see **C# review** below), between the base and head. For Python, adding or dropping a type annotation is not breaking, and switching between `def` and `async def` is (see **Python review** below). Without `--head`, the head is the current working tree (`HEAD` plus staged and unstaged file contents). With `--head <ref>`, both sides come from Git refs and the changed-file list uses the three-dot comparison.

**Python review.** Public methods are compared like functions, `__init__` included, and reported as `Class.method`.

- Consumers of a method are the files that use or import its class (through `__init__.py` too) and name the method. Names are read from the syntax tree, but types are not known, so the review is partial (`isPartial`, one limitation) unless no file imports the module. A file that uses the name as a value, or that could not be fully read (syntax error, size, time or combining-mark limit), is listed too. A caller that gets the instance from a factory, an alias or `getattr` may be missing.
- When a parameter with a default is removed, only the callers whose arguments may reach it are listed: enough positional arguments, a keyword, `*args` or `**kwargs`.
- A definition inside an `if`, `try`, `with`, `for`, `while` or `match` block, a name defined twice, a syntax error, a method that a less indented comment separates from its decorator, a decorator or accessor change, and a changed private base class are not compared. Each gives a limitation starting with `Not compared:` after the file name.
- When a changed file could not be read, or only in part, its top-level functions, classes and variables are still compared by a simpler text scan, and the review is partial. Its methods are compared only where the parser could read them.
- A name removed from a module stays reported as removed when the file it may have moved to, or the module it may now be imported from, was not read. A limitation names that file or module and the limit.
- When no user of a removed or changed Python symbol is found, a limitation says that a use through a package `__init__.py` or a module attribute (`package.module.name`) may be missed, and the review is partial. Test files are left out.
- Base classes are not searched: a method moved up to a base class, or an override removed while the class still inherits the method, is reported as removed (`member-removed`).
- Not detected, and not reported: `setattr`, `Class.method = f`, metaclasses, custom decorators that change a signature, `method = lambda ...`, changes inside quoted annotations, a base class dropped from `class C(Base)`, a positional parameter made keyword-only, a removed class attribute, `type X = ...`, and members of a private base class.
- If the Python grammar cannot be loaded, a limitation says `Python signature comparison unavailable`, and the other languages are still reviewed.

**C# review.**

`.cs` files are reviewed with the same C# public API comparison as `analyze_breaking_changes`: removed or renamed types and members, signature, modifier, accessibility, constraint, base list, enum and `const` changes. Review Gate, MCP `review_pr`, the VS Code `review_pr` tool and Branch Watch share it.

- Consumers of a member are the files that use its type, listed by type use and not narrowed by member name or call site. For a removed type they come from a text search and are worded "may reference".
- The review is partial (`isPartial`, a limitation), and a partial review can keep the risk `low`: read `isPartial` in a gate. Partial types, `#if` regions and syntax errors are reported once per kind, aggregated. A constructor or static member no file reaches is partial; an instance member no file reaches is a confirmed zero.
- The text search does not see global using aliases, `\uXXXX` escapes, UTF-16 files, `.razor`, `.cshtml` or `.xaml`; the limitation says so.
- The C# comparison stops after 30 s (limitation). If the C# analyzer cannot start, the limitation is `C# signature comparison unavailable`, and the other languages are still reviewed.
- Moves are not detected: a type moved to another file reads as a removal plus a limitation.
- Test files are recognised by convention, case-sensitive: `*Tests.cs`, `*Test.cs`, and files under `*.Test`, `*.Tests`, `*.UnitTests` or `*.IntegrationTests` folders.

For each changed symbol, the bounded analysis can report:

- breaking signature changes;
- known dependent symbols and transitive impact up to `--depth` (default `3`, maximum `10`);
- cycle and unused-export evidence when the local index provides it;
- conventional test-file candidates;
- consumer standing: files **updated** in the diff, **covered** by a test path, or **unverified**. For an export removed without moving, the consumers also include every file that still imports the name, even without calling it: named, aliased or type-only imports, namespace, default or star imports that name it, referrers in a form not parsed (`require()`, a Vue SFC) that name it, and the importers behind barrels that re-export it (`export *`, `export { x as y } from`, a Python package's `from .lib import x`). Such a file stays unverified even when the diff touches it. pytest files (`test_x.py`, `x_test.py`) count as tests. "Updated" is file-level: the consumer file changed, which does not prove its call site was fixed.

An export removed from one changed file and newly exported, with a comparable kind, by exactly one other changed file is reported as a move (change type `symbol-moved`, evidence kind `moved`, "Moved symbols" in Markdown) and weighs as residual work, so a pure move stays `low`. Differences between the old and the new declaration are still reported; an interface that became an object-literal type alias (or the reverse) has its members compared, and a kind change whose members cannot be compared stays breaking, except an inferred `ReturnType<…>` alias spelled out as an interface. The move is proven only when the reference index lists the old module's importers: a file that imports the name from the old module by name, or reaches the module through a default or namespace import, `export *`, dynamic `import()`, `require()` or an `import()` type, keeps the removal breaking and is listed as a consumer. Without a reference index, when it fails, or when several changed files export the name, the removal stays breaking and a limitation explains why. A file renamed with `git mv` is reviewed as an added file, as before.

The score is capped at `100` per symbol, and the result score is the highest symbol score. Risk thresholds are `low` (<20), `medium` (20–49), `high` (50–79), and `critical` (80–100). When the change requires call-site updates (anything but a return-type change), every consumer the diff does not touch adds risk, covered or not: a test only makes the breakage fail later. A parameter change (added, removed, retyped or made required) breaks only the calls to the symbol, so its consumers are its direct dependents; the callers of those call an unchanged signature, stay in the impact count and their tests still count as coverage. When a direct dependent holds the function as a value (`const f = greet`, `register(greet)`), every dependent stays a consumer. An options parameter that only gains optional properties is a compatible change: an object literal, an interface or object-literal alias of the same file (no `extends`, no type parameter), or an intersection that keeps its old parts when those are known and name none of the new properties (`Base` to `Base & { signal?: AbortSignal }`). Otherwise consumers add no risk, but they are not reported as safe either: the review does not check whether a consumer's use of the returned value still fits the new return type, so its evidence lists them as potentially, not provably, broken, and Markdown lists them under "Return type changed: consumers to re-check".

A compatible change (an optional parameter or member added, a union or enum that gained members) walks the same dependents, within the same `--depth` and file budget: its consumers and the tests that reach them are listed to re-check, Markdown lists them under "Compatible change: consumers to re-check", and the change keeps a residual weight of `5` when it has consumers. A union or enum that gained members is reported as `member-added` (a warning); a consumer or test that may handle every member (`Record<T, …>`, also under `satisfies`, a mapped type `[K in T]`, or a `switch` in a file naming `T`) is listed in `exhaustiveConsumers`, likely stops compiling, and adds `5` when the diff does not touch it. A member widened by name (`T.m`) is scored per consumer: each file the diff does not touch that names `T` and reads `m` is listed as unverified (it may stop compiling) and weighs `1`, not `5`. A consumer of a breaking change weighs `5` each. Only files naming the type are checked: a file receiving it by inference, or only under another name (a barrel's `export { T as U }`, a default import), is not, and an imported alias is checked for member reads only, not in a `Record`, `switch` or indexed access (stated in the evidence). This match is textual, on code with comments and strings masked: a hint to re-check, not a proof. For an enum, a removed member is breaking and a changed value (an explicit one, or an implicit number shifted by an inserted member) is a warning. When no test is found, the evidence names the lookups made: no test file named after the changed file, and no test depending on the symbol within the walked depth (or the dependency index is missing).

A changed file that cannot be read safely at the base or the head (a symbolic link, a path resolving outside the workspace, a binary file, more than 2 MiB) is skipped with the limitation `Could not compare <file>; <reason>` and the result is partial; the other files are still reviewed. A file replaced by a symbolic link (a Git type change) is listed the same way. Missing optional evidence, unsupported file types, and file limits are reported as limitations rather than invented findings. The command does not fail solely because the risk is high; use the Action's `fail-on-risk` input to gate CI.

`--maxFiles` (also spelled `--max-files`, the spelling of 1.25.4 and earlier) defaults to `200` and accepts any integer of at least `1` (no upper bound). Time and memory grow with it: the base and head text of every analysed file stays in memory during the review. Through MCP, `review_pr` and `scan_dead_code` stop after 10 minutes (other tools after 1 minute), and other tool calls wait until they end. Branch Watch keeps its own `graph-it-live.branchWatch.maxFiles` setting at most `2000`, because it reruns by itself after edits. The default output is text. Markdown output includes a consumer table, a list of consumers to check and the moved symbols; JSON and TOON expose the complete structured result. Invalid limits exit with code 1. A ref Git cannot resolve exits with code 1 and names it (`Unknown Git ref "nope": pass a branch, tag or commit of this repository.`); a workspace outside a Git repository says so, never with git's raw output.

`cycles` lists the import cycles the diff creates (`introduced`) or enlarges (`aggravated`), with every file in the cycle; a cycle that already existed and that the diff leaves intact is not listed, and a cycle the diff removes is not reported. Type-only and dynamic `import()` edges count like any import, since the dependency graph records them. A file in such a cycle gives its changed symbols a `cycles` score factor; a cycle alone, with no changed signature, is reported without raising the risk. Cycles are read from the whole import graphs of both sides, with no file budget: the head graph from the warmed index of the checked-out tree (or from the Git objects of `--head` when it names another ref), the base graph from the Git objects of `--base` (or of its merge base with `--head`, as the changed-file list). With `graphit.architecture.json`, the architecture rules check the same two graphs, so each side is parsed once. `limitations` says when files of either graph could not be analyzed, and when the cycle data cannot be read at all. A Rust `mod x;` declaration never closes a cycle. Side-effect-only imports (`import "./x"`) are recorded as edges of type `side-effect`, so they can close a cycle; `import "./x.css"` is an edge only when the file resolves.

The Action's PR comment adds the "Architecture rules" section of the review, and the gate fails on any new `error` violation the baseline does not accept, even without `fail-on-risk`, as `check-architecture` would; an older CLI without `architecture` leaves the gate unchanged. The Action's PR comment lists `cycles` in an "Import cycles" section (classification and files, at most 20 cycles and 10 files each, escaped like the other values); the section is absent when there is none or when the CLI predates `cycles`. The risk and summary lines ignore it, so a cycle-only diff keeps its risk.

The MCP tool `graphitlive_review_pr` exposes the same bounded analysis through `baseRef`, optional `headRef`, `maxDepth`, and `maxFiles`. Omit `headRef` to review the checked-out worktree; provide a local or remote branch ref to compare two committed branch refs. The Action emits `vscode://magic5644.graph-it-live/graph-it-live.reviewCallGraph?file=<workspace-relative>&symbol=<encoded>&depth=3` only when a risky symbol has a workspace-relative file, printed in the PR comment as a code span to copy (GitHub strips non-http(s) Markdown links, so it is not clickable); the extension accepts depth 1–5 and validates the path again. Branch Watch's VS Code confidence label is UI context for incomplete local evidence; the CLI and MCP continue to expose the structured limitations and `isPartial` fields instead of that label.

#### Architecture rules

When the head has a `graphit.architecture.json` (or the diff edits it or its baseline), `architecture` says whether the diff **degrades** or **improves** the declared architecture. The rules are checked on the head (the working tree, or a copy of `--head`) and on the base (a copy of `--base`, or of its merge base with `--head`), each with its own config, or with the head config when the base has none. The base tree is copied from the Git objects of every tracked file (no checkout, no hooks) and its imports are parsed again, so the review takes about as long again as a [`check-architecture`](#check-architecture) run.

- `rules`: for each rule the head checks (not `off`), its `newViolations` (file pair, importing `line`, elements, and `accepted` when the head baseline lists it), `resolvedViolations` and the `unchanged` count. A violation the base baseline accepted and the head baseline no longer does is new again: `check-architecture` fails on it. Violations are matched by rule name and file pair; a rule the diff removes or switches off resolves nothing, and a rule it adds reports what the code already breaks as new.
- `unitCycles`: file pairs between two detected projects of one import cycle (manifest units, never the declared elements; the text says `cycle between detected projects a, b`), new, resolved and unchanged, whatever the rules.
- `verdict`: `degraded` with any new violation or unit cycle, `improved` with resolved ones and none new, `unchanged` otherwise.
- `newErrors`: new `error` violations the head baseline does not accept. Any raises the result score to at least `50` (`high` risk); warnings and accepted violations do not change the score.
- `configChange` (only when the diff edits `graphit.architecture.json` or `graphit.architecture.baseline.json`): rules and elements `added`, `removed` and `changed` by name, whether the unit `roles` changed, and the baseline entries `added` (violations the diff accepts) and `removed`. A deleted config yields only this part.

Without a config at the head and in the diff, no `architecture` field is returned and nothing more is read. An invalid rules file, at either ref, is reported as the limitation `Architecture rules unavailable: <ref>: <reason>`. Markdown adds an "Architecture rules" section (verdict, rules table, new and resolved violations, at most 20 each, rules-file changes); `--format sarif` lists the new violations the baseline does not accept on their importing line, as `check-architecture --format sarif` does (driver `graph-it review-pr`; without a config, a run with no result, so a CI upload step still works).

<div align="center">
  <img src="../media/review-pr-architecture-rules.png" alt="Rendered review-pr Markdown on the rules test fixture: Architecture rules DEGRADED, one new frontend-not-backend error violation from mfe/checkout to backend, one resolved violation from frontend, two unchanged unit cycles" width="800"/>
</div>

*`graph-it review-pr --base HEAD --format markdown` on the rules test fixture, rendered as the Review Gate Action posts it: the diff moves a backend import from `frontend` to `mfe/checkout`, so one violation is resolved and one new `error` violation fails the gate; the two existing unit cycles stay unchanged.*

#### Structure comparison

`structure` is always present, with or without a config; it never changes `architecture`, the score, the risk or the gate. It compares the head with the base at two levels: **units** (the declared elements, else the detected projects) and **groups** (the folders of each unit). Items are matched by file overlap (Dice coefficient of at least `0.5`), not by name, after Git rename detection (`git diff -M`, 50 % similarity), so a renamed folder or unit is one `RENAMED` item, not a removal plus an addition.

- `units` and `groups`, each with: `items` (`ADDED`, `REMOVED`, `RENAMED` or `CHANGED`, with `key`, `previousKey`, `fileCount` before and after, and for units the `role`, for groups the owning `unit` and `previousUnit`), `movedFiles` (`file`, `from`, `to`), `edges` (`ADDED`, `REMOVED`, `CHANGED`, with file `pairs` before and after), `cycles` (`ADDED` appeared, `REMOVED` resolved, sorted `members`; a `REMOVED` edge adds `gone`, the ends `from`/`to` that are base keys with no head match, and a `REMOVED` cycle adds `gone`, the base keys of members with no head match) and `compared` (item and edge counts per side, and how many stayed unchanged).
- `files` (analysed files per side), `renames` (`mapped` files, `complete` when Git read every rename), `verdict` (`changed`; `unchanged`; `empty` when neither side has an analysable file) and `warnings`.
- Warnings: the unit definitions differ between the base and the head (including a base without a config, or with an invalid one, read with the head config); rename detection is incomplete, failed or unavailable; Git cannot see some moves (untracked files, when the head is the working tree); a side has no analysable file.

An invalid `graphit.architecture.json` at the head exits with code 1 and `<ref>: <reason>`. At the base, the head config is used and a warning says so; a base baseline the review refuses is a limitation, and the base config is kept. Markdown adds an "Architecture structure" section only when the verdict is `changed` or there is a warning, at most 20 lines per list then `- … N more`:

```markdown
### Architecture structure: CHANGED

Units: 1 -> 1. Groups: 2 -> 2. Files: 4 -> 4. Rename detection: 3 file(s).

#### Groups renamed
- core/a -> core/z (3 files)
```

(A branch that runs `git mv src/a src/z` in a repository whose element `core` holds `src/`: a group key is `<unit>/<folder>`.)

`json` carries every field; `toon` lists the nested arrays as dotted sections (`structure.units.items`, `structure.groups.items`, ...) and the nested scalars as dotted header keys (`structure.renames.mapped`).

#### GitHub Actions consumer workflow

The composite Action has no trigger of its own. Consumer repositories must add a `pull_request` workflow; see [`examples/graph-it-review-gate.yml`](examples/graph-it-review-gate.yml). It installs `@magic5644/graph-it-live@latest` in a temporary prefix and runs `graph-it review-pr --workspace "$GITHUB_WORKSPACE"` against the checked-out consumer repository. It never installs or builds consumer dependencies.

`cli-version` is optional: omit it to use npm `latest`, or supply an npm version, tag, or range. The Action validates the CLI's actual `graph-it-live vX.Y.Z` output, logs it, exposes it as `outputs.cli-version`, and rejects versions below `1.13.0`. It also exposes `risk`, `score` and `architecture-new-errors` outputs.

`delta-diagram` (default `true`) passes `--deltaSvg` when the CLI is 1.26.2 or newer (an older pinned `cli-version` gets a `::notice::` and no diagram, never a failure), uploads the SVG as the artifact `graph-it-architecture-delta` (14 days) and adds one line to the comment linking it (a zip download; no write permission needed, works on fork PRs). Nothing is uploaded when the architecture did not change. Set `delta-diagram: false` to turn it off.

The Action is informational by default. Set `fail-on-risk: high` or `critical` to gate a pull request. It analyzes the consumer checkout in an isolated temporary directory and sends only a sanitized report to GitHub.

Pin the Action to a release tag, such as `magic5644/Graph-It-Live/.github/actions/graph-it-review-gate@v1.26.3` (`delta-diagram` needs v1.26.2 or later). Never use `pull_request_target` to inspect untrusted PR code. Set `comment: false` for fork PRs; then grant only `contents: read` rather than `pull-requests: write`.

---

### query

Answer a natural language question about the codebase using the call graph. When an LLM API key is configured the answer is synthesised by the model; otherwise a heuristic fallback is used and a warning is printed to stderr.

**Question languages.** Without an LLM, keywords come from a built-in multilingual heuristic shared with [`context`](#context): questions in English, French, German, Spanish, Chinese and Russian are segmented (`Intl.Segmenter`, so Chinese needs no spaces), accent-folded, stripped of stopwords and of Latin or Cyrillic words under 3 characters, and mapped to English identifier stems by a small code glossary (`références` → `reference`, `berechnet` → `compute`, `调用` → `call`). Unknown words are kept as typed. Seeds are ranked by keyword specificity (rare words weigh more), a file-path bonus and the number of keywords a symbol covers. With an LLM, the model is asked for English identifier keywords. For the most precise results in any language, include English identifier-like words (`reference compute python`).

```
graph-it query "<question>" [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<question>` | Natural language question about the codebase (max 1024 characters) |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--depth <N>` | `2` | BFS depth for call graph traversal (1–5) |
| `--token-budget <N>` | `4000` | Max tokens for the subgraph context (500–16000) |
| `--format <fmt>` | `text` | Output format: `text`, `json`, `toon` |

**LLM configuration (environment variables):**

| Variable | Description |
|----------|-------------|
| `GRAPH_IT_LLM_PROVIDER` | Pin a provider: `anthropic`, `openai-compatible` (alias `openai`), or `copilot-cli`. When set, no other provider is tried. |
| `ANTHROPIC_API_KEY` | Use Anthropic (`claude-haiku-5-5`) |
| `OPENAI_API_KEY` | Use OpenAI-compatible provider |
| `OPENAI_BASE_URL` | Base URL for OpenAI-compatible endpoint |
| `OPENAI_MODEL` | Model name for OpenAI-compatible provider |
| `GRAPH_IT_COPILOT_BIN` | Path to the `copilot` binary (default: `copilot` on `PATH`) |

Without `GRAPH_IT_LLM_PROVIDER`, providers are tried in order: Anthropic, then
OpenAI-compatible. When none is usable, the command falls back to a heuristic
analysis and prints a notice to stderr. When the configured provider fails (an HTTP
error, a reply cut by its token limit or refused, an unreadable reply), the command
also uses the heuristic, prints the reason on stderr, and reports `llmProvider: none`
with `llmError` in the result's `meta`.

**Using GitHub Copilot**

`copilot-cli` reuses your existing GitHub Copilot subscription through the local
[GitHub Copilot CLI](https://github.com/github/copilot-cli) — no API key needed:

```bash
copilot            # then /login, once
export GRAPH_IT_LLM_PROVIDER=copilot-cli
graph-it query "how does the indexer resolve imports"
```

It is never auto-detected, because every query spends Copilot premium request
credits (roughly 2–3 per query) and takes a few seconds. Set the variable only
when you want it.

> A plain `GITHUB_TOKEN` is **not** an inference credential: GitHub Models
> (`models.github.ai`) was retired on 2026-07-30. For a hosted endpoint, point
> `OPENAI_BASE_URL` at any OpenAI-compatible service (Azure AI Foundry, OpenAI,
> Ollama, LM Studio…).

**Examples:**

```bash
graph-it query "how does Spider crawl files"
graph-it query "how does Spider crawl files" --format text
graph-it query "what calls CallGraphIndexer" --depth 3
graph-it query "explain the MCP server architecture" --token-budget 8000
graph-it query "what is the entry point for the CLI" --format json
```

---

### stats

Report session-level token metrics with strict separation between:
- **JSON vs TOON representation counts** from `gpt-tokenizer`'s
  `cl100k_base` encoding, and
- **real provider-reported LLM usage** (`llmUsage`).

```
graph-it stats [options]
```

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root |
| `--stats-dir <dir>` | `~/.graph-it/stats` | Override persisted stats directory |
| `--format, -f` | `text` | Output format (`text`, `json`, `markdown`) |

**What it reports:**
- current process session (`byTool`, totals, `llmUsage`)
- persisted history window: the last 50 sessions per source, by source with an **all sources** total row (`history.bySource`, `history.total`) and by tool (`history.byTool`)
- cumulative totals since the first counted session (`cumulative.since`, `cumulative.bySource`, `cumulative.total`), kept apart from the 50-session window because rotation never reduces them
- required wording that `llmUsage` is never summed into estimated encoding totals

**Stats sources and when they are written:**

| Source | Records | Written to `~/.graph-it/stats` |
|--------|---------|--------------------------------|
| `cli` | `graph-it` commands, including `graph-it query` LLM usage | once, when the command exits |
| `mcp` | MCP server tool responses | about 30 s after new activity, then again on shutdown |
| `vscode` | VS Code language model tool responses (Copilot agent mode) | about 30 s after new activity, then again when the extension deactivates |

Each session is one `<source>-<sessionId>.json` file; a periodic write rewrites the same file. Nothing is written for an empty or idle session, and a killed process loses at most the last 30 s. Rotation keeps 50 files per source, so one source never evicts another. `cumulative.totals` in the same directory counts every session once, rewrites included, and survives rotation. Several processes may write it at once: each write rebuilds it from the session files on disk, so a concurrent update is never lost for long. When it is missing or unreadable, it restarts from the session files on disk, and sessions rotation already deleted are no longer counted. `GRAPH_IT_NO_STATS=1` disables every write, cumulative file included.

**Local zero-LLM proof workflow:**

```bash
# Runs six graph-context workflows in JSON and TOON on a fixed local corpus.
# Known LLM credentials are removed from child processes.
# Raw outputs and report.json are written under .reports/context-economy/.
npm run test:context-economy
```

The generated `report.json` stores, for every corpus operation:

- raw JSON and TOON output;
- request and response representation counts from `cl100k_base`;
- quality, bound, freshness, and cold/warm/incremental latency metrics;
- `null` for unobserved MCP initialization, MCP tool-call, continuation, and
  provider billing-token metrics.

These tokenizer counts describe serialized representation size. They are not
provider billing tokens or proof that an LLM was called. Local graph traversal
performs no LLM request. The optional `query` command may use an LLM only to
extract keywords; without a provider key it uses the deterministic heuristic
fallback. MCP response synthesis belongs to the calling AI client, not to
Graph-It-Live's local analyzers.

**TOON encoding benchmark:**

```bash
# TOON encoding + token estimate on 100 / 1,000 / 5,000-node crawl payloads
npx vitest bench --run --config vitest.benchmark.config.mts tests/benchmarks/sessionStatsToon.bench.ts
```

**Examples:**

```bash
graph-it stats
graph-it stats --format json
graph-it stats --stats-dir /tmp/graph-it-stats --format markdown
```

---

### wiki

Generate a navigable markdown wiki from the call graph. Creates one article per source file with hub scores, symbol lists, caller/callee cross-links, and a grouped index — all with relative links only (portable, can be committed to the repo). The index opens with an architecture diagram grouped by path community, drawn like [`architecture --groups --format mermaid`](#grouped-output) from the static call graph: a file edge is at least one call between two wiki files. Beyond 50 files or 40 intra-group edges, groups collapse to single nodes and the index says so.

```
graph-it wiki [options]
```

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--output <dir>` | `wiki` | Output directory inside the workspace. Relative paths resolve against the workspace root; an absolute path must point inside it |
| `--force` | off | Replace an existing `index.md` or article that the wiki did not generate |
| `--scope <rel-path>` | entire workspace | Restrict the wiki to a folder or file within the workspace (`src/lib`, `./src/lib`, `src\lib` and absolute paths inside the workspace are equivalent) |
| `--exclude <pattern>` | — | Glob pattern to exclude (repeatable): `*` within a segment, `**` across segments, `?` one character. A pattern with `/` is anchored at the workspace root (`tests/**`); one without `/` matches any segment (`*.test.ts`, `fixtures`). Replaces the default exclusions when passed |
| `--top <N>` | `10` | Number of top hub files to list in the index (1–50) |
| `--format <fmt>` | `markdown` | Output summary format: `markdown`, `json`, `toon` |
| `--workspace, -w` | auto-detected | Project root |

`tests/`, `dist/`, `*.test.ts` and similar are excluded automatically unless `--exclude` is passed. The command fails with an error when the filters leave no indexed file.

Each article lists at most 20 callers and 20 callees and states how many were left out. Links point only to articles of the same run; files outside the scope appear as plain text. Article names flatten the path (`src/foo.ts` → `src_foo.ts.md`); colliding names get a numeric suffix (`src_a_b.ts-2.md`). Regenerating the wiki deletes articles of earlier runs that no longer match an included file; only files carrying the generated-article marker are deleted.

The output directory must stay inside the workspace: a path outside it, a `../` escape, a path on another Windows drive, or a symbolic link that leaves the workspace is rejected (exit code 5) before anything is written. Every generated file, `index.md` included, starts with the `<!-- graph-it-live:wiki-article -->` marker. When `index.md` or an article already exists without that marker, the command writes nothing (an `index.md` written by v1.17.1, before the marker, is still recognized by its `# Wiki — <workspace>` title) and fails (exit code 1) unless `--force` is passed. Symbolic links and directories in place of a wiki file are never written through, even with `--force`.

**Examples:**

```bash
graph-it wiki                                  # write to ./wiki/
graph-it wiki --output docs/wiki               # write to ./docs/wiki/
graph-it wiki --top 20 --format json           # JSON summary, top 20 hubs
graph-it wiki --output docs --force            # replace a hand-written docs/index.md
graph-it wiki --scope src/analyzer --exclude "**/*.spec.ts"
```

**Output structure:**

```
wiki/
  index.md          # Grouped architecture diagram + file index with hub scores
  articles/
    src_foo.ts.md   # One article per source file
    src_bar.ts.md
    ...
```

Each article contains:
- Hub score (0–100, higher = more depended-upon)
- Symbols (functions, classes, interfaces, types)
- Called by (callers from other files)
- Calls (callees in other files)
- All internal links are **relative** — safe to commit and view on any OS

> **REPL equivalent:** Use `/wiki` inside `graph-it` interactive mode.
> **MCP equivalent:** `graphitlive_generate_wiki` tool.

---

### export

Export the dependency graph as a standalone, self-contained HTML file (no server required) — open it directly in a browser.

The page groups files by community (same groups and counts as `architecture --groups`):

- The header states workspace, scope, index revision (last scan time), grouping mode and totals (files, file edges split intra-group / inter-group, groups).
- Groups are drawn as ellipses labelled with their computed name and file count, files as boxes. Graphs above 200 files open collapsed; double-click a group to expand it, a file to collapse its group, or use **Expand all** / **Collapse all**.
- Edges are directed (importer → imported). An edge touching a collapsed group is labelled with its number of distinct file pairs; click any edge to list those pairs (50 per page).
- Click a node to list its outgoing (orange) and incoming (blue) dependencies. The filter box matches file paths and group labels.
- Layout is force-directed only: a layered layout would imply false layering on cyclic groups.

```
graph-it export [scope] [options]
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `[scope]` | Optional relative path to scope the exported graph to. A scope that does not exist exits with code 1 and the closest names (`Scope not found: srcc. Did you mean: src?`), one outside the workspace with code 5 |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--output, -o <file>` | `graph.html` | `.html` file in the workspace, relative to its root, as `diagram --output` takes it. Outside the workspace: exit code 5; another extension: exit code 1; `-` writes the page to stdout |
| `--communities <mode>` | `path` | Group files by folder domain (`path`) or by import structure (`louvain`) |
| `--format, -f` | `html` | `html`, the only format; any other exits with code 4 |
| `--workspace, -w` | auto-detected | Project root |

**Examples:**

```bash
graph-it export
graph-it export src/analyzer --output analyzer.html
graph-it export --communities louvain --output - > graph.html
```

---

### tool

Invoke any of the 21 MCP analysis tools by name (see [Tool Count: CLI vs MCP](#tool-count-cli-vs-mcp)). The other five MCP tools have dedicated CLI equivalents or are covered by `--workspace`.

```
graph-it tool <name> [--<param>=<value> | --<param> <value>...] [options]
graph-it tool --list
graph-it tool <name> --help
graph-it tool <name> --args '<json>'
```

**Arguments:**

| Argument | Description |
|----------|-------------|
| `<name>` | MCP tool name (see `--list`) |
| `--list` | Print all 21 available tools with one-line descriptions |

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--<param>=<value>`, `--<param> <value>` | — | Pass individual parameters directly. Values are read as JSON when they parse (numbers, booleans, arrays), as text otherwise. A boolean parameter may stand alone (`--includeTypeOnly`). Any other token is a usage error |
| `--args '<json>'` | — | Pass parameters as a JSON object. Named `--<param>` flags are merged in and override matching keys. An argument over 256 KiB exits 1 (Node itself crashes on argv above about 1 MB): use `--args-file` |
| `--args-file <path>` | — | Same JSON object, read from a regular file inside the workspace (max 256 KiB). A path outside the workspace exits 5, a directory, FIFO or oversized file exits 1. Not combinable with `--args` |
| `--help, -h` | — | After `<name>`: list that tool's parameters (type, required/optional, description) and an example |
| `--workspace, -w` | auto-detected | Project root |
| `--format, -f` | `text` | Output format |

**List all tools:**

```bash
graph-it tool --list
```

Output:
```
Available MCP tools:

  graph_context                Returns a token-bounded subgraph answering a question about the codebase - the default entry point for graph questions.
  analyze_dependencies         Lists the import/export statements of one file, with each specifier resolved to a path on disk.
  crawl_dependency_graph       Builds the transitive file dependency graph reachable from one entry file.
  find_referencing_files       Lists every file that imports or references a given file (reverse dependency lookup).
  verify_dependency_usage      Reports whether a source file actually uses any symbol from a target file it imports.
  resolve_module_path          Resolves one module specifier, as seen from a given file, to a path on disk.
  get_index_status             Reports the state of the dependency index backing the other tools.
  invalidate_files             Drops the cached analysis for specific files so the next query re-reads them.
  rebuild_index                Clears all cached analysis and re-indexes the whole workspace.
  get_symbol_graph             Lists the symbols a file exports and the symbols OUTSIDE the file that each of them depends on.
  find_unused_symbols          Lists the symbols a file exports that nothing else in the workspace imports.
  trace_function_execution     Follows the call chain outward from one symbol, recursively, across files.
  analyze_breaking_changes     Compares two versions of a file and reports which signature changes break callers.
  get_impact_analysis          Reports everything affected by changing one symbol, direct and transitive.
  generate_codemap             Returns one file's exports, internals, dependencies, dependents and internal call flow in a single call.
  query_call_graph             Traces calls across files for several hops, in either direction, from a SQLite-backed call graph.
  scan_dead_code               Lists the unused exported symbols across a whole workspace or directory.
  explore_architecture         Explores the workspace architecture step by step: groups, one group's boundary, then the file pairs behind a group edge.
  check_architecture           Checks the workspace imports against the architecture rules declared in graphit.architecture.json.
  find_decorators              Lists the TypeScript and JavaScript decorator applications and the C# attribute applications, with their resolved identity and arguments.
  export_architecture_diagram  Draws a static architecture diagram of the workspace (units, one unit or folder's groups, or their dependency matrix), or the call flow or call sequence of one entry symbol, as SVG or self-contained HTML (a sequence also as Mermaid text), or returns its data as a diagram spec.
```

**Calling a tool with parameters:**

```bash
# Using --param=value syntax
graph-it tool analyze_dependencies --filePath=/abs/path/to/file.ts

# Using --args JSON syntax (useful for complex/nested params)
graph-it tool analyze_dependencies --args '{"filePath":"/abs/path/to/file.ts"}'

# Combine both: named flags override matching JSON keys
graph-it tool query_call_graph --filePath=/abs/path/to/file.ts --args '{"symbolName":"crawl","relationTypes":["CALLS"]}'

# With format
graph-it tool query_call_graph --filePath=/abs/path/to/Spider.ts --symbolName=crawl --format json
```

**Examples per tool:**

```bash
# Index status
graph-it tool get_index_status

# Analyze direct imports/exports of a file
graph-it tool analyze_dependencies --filePath=$(pwd)/src/app.ts

# Full dependency graph from entry file (BFS)
graph-it tool crawl_dependency_graph --entryFile=$(pwd)/src/index.ts

# All files that import a given file
graph-it tool find_referencing_files --targetPath=$(pwd)/src/utils.ts

# Check if an import is actually used in source code
graph-it tool verify_dependency_usage --sourceFile=$(pwd)/src/app.ts --targetFile=$(pwd)/src/utils.ts

# Resolve a module specifier to its absolute path
graph-it tool resolve_module_path --fromFile=$(pwd)/src/app.ts --moduleSpecifier=./utils

# Exported symbols of a file and what each one uses outside it
graph-it tool get_symbol_graph --filePath=$(pwd)/src/Spider.ts

# Find all callers of a specific symbol across the project
graph-it tool query_call_graph --filePath=$(pwd)/src/Spider.ts --symbolName=crawl --direction=callers --depth=1

# Trace complete execution path from a symbol
graph-it tool trace_function_execution --filePath=$(pwd)/src/Spider.ts --symbolName=crawl

# Detect breaking API changes between two versions of a file
graph-it tool analyze_breaking_changes --filePath=$(pwd)/src/api.ts --oldContent='export function getUser(id: string): User;' --newContent='export function getUser(id: number): User;'

# Full impact analysis of changing a file
graph-it tool get_impact_analysis --filePath=$(pwd)/src/utils.ts --symbolName=formatUser

# Generate AI-friendly codemap of a file
graph-it tool generate_codemap --filePath=$(pwd)/src/Spider.ts

# Cross-file call graph (BFS from a symbol)
graph-it tool query_call_graph --filePath=$(pwd)/src/Spider.ts --symbolName=crawl --depth=3

# Workspace-wide dead code scan
graph-it tool scan_dead_code

# Scoped dead code scan
graph-it tool scan_dead_code --scopePath=$(pwd)/src/utils/

# Detect unused exports in a single file
graph-it tool find_unused_symbols --filePath=$(pwd)/src/api.ts

# Force cache flush for a file after editing
graph-it tool invalidate_files --filePaths='["$(pwd)/src/api.ts"]'

# Full index rebuild
graph-it tool rebuild_index
```

---

### serve

Start the MCP stdio server — enables any MCP-compatible AI client (Claude Desktop, Claude Code, Cursor, Windsurf, etc.) to connect to Graph-It-Live without VS Code.

```
graph-it serve [options]
```

**Options:**

| Option | Default | Description |
|--------|---------|-------------|
| `--workspace, -w` | auto-detected | Project root the server will analyze |
| `--no-skills` | off | Do not serve the bundled agent skills. Use it for clients that already load them, such as the Agent Plugin |

**What it does:**

Launches the full 26-tool MCP server process on `stdio`. The server:
- Accepts MCP JSON-RPC messages from stdin (MCP revisions `2025-11-25` and earlier, and `2026-07-28`)
- Sends task routing in the `instructions` field of its initialize result; see [Task routing for MCP clients](ai-integrations.md#task-routing-for-mcp-clients)
- Serves the five bundled agent skills through the MCP Skills extension (`skills/list`, `skills/get`, `resources/read` on `skill://` URIs), unless `--no-skills` is set; see [Skills over MCP](ai-integrations.md#skills-over-mcp). If the skill files are missing from the install, it logs one warning on stderr and serves the tools only
- Performs dependency analysis on the workspace
- Returns results on stdout
- Auto-invalidates the cache when files change (via `chokidar`, debounced 300 ms)
- Exits when the client closes stdin; `SIGTERM` and `SIGINT` sent to `graph-it serve` are forwarded to the server, and the CLI exits with code 143 or 130 once it has stopped

**MCP client configuration:**

```bash
# Claude Code CLI (adds to your Claude config)
claude mcp add graph-it -- graph-it serve

# VS Code (.vscode/mcp.json)
{
  "servers": {
    "graph-it-live": {
      "type": "stdio",
      "command": "graph-it",
      "args": ["serve"],
      "env": { "WORKSPACE_ROOT": "${workspaceFolder}" }
    }
  }
}

# Cursor (.cursor/mcp.json)
{
  "mcpServers": {
    "graph-it-live": {
      "type": "stdio",
      "command": "graph-it",
      "args": ["serve"],
      "env": { "WORKSPACE_ROOT": "${workspaceFolder}" }
    }
  }
}

# Codex CLI
codex mcp add graph-it-live --env WORKSPACE_ROOT=/path/to/your/project -- graph-it serve

# Codex config (~/.codex/config.toml or .codex/config.toml)
[mcp_servers.graph-it-live]
command = "graph-it"
args = ["serve"]

[mcp_servers.graph-it-live.env]
WORKSPACE_ROOT = "/path/to/your/project"

# Claude Desktop (~/Library/Application Support/Claude/claude_desktop_config.json)
{
  "mcpServers": {
    "graph-it-live": {
      "command": "graph-it",
      "args": ["serve"],
      "env": { "WORKSPACE_ROOT": "/path/to/your/project" }
    }
  }
}
```

For a single installation that bundles the MCP server and Graph-It-Live
skills across compatible clients, use the [portable Agent Plugin](../plugins/graph-it-live/).
Its MCP entry pins the latest published CLI version and starts it with
`npx`, so a cached package starts without a new download
(npm still revalidates the package metadata);
the repository workflow updates the pin after each npm publish.

**Environment variables:**

| Variable | Default | Description |
|----------|---------|-------------|
| `WORKSPACE_ROOT` | nearest project root at or above `cwd` | Absolute path to project root; outside any project the server starts without indexing |
| `EXCLUDE_NODE_MODULES` | `true` | Whether to skip `node_modules` |
| `MAX_DEPTH` | `50` | Maximum dependency depth |
| `TSCONFIG_PATH` | — | Path to the `tsconfig.json` used to resolve path aliases |
| `DEBUG_MCP` | — | `true` writes a rotating debug log to `~/mcp-debug.log` (5 MB) |

---

### install

Symlink the `graph-it` binary into your system `PATH` so it can be invoked from any directory without `npx`.

```
graph-it install
```

It asks where to put the link, so it runs only in a terminal: without one (a pipe, CI, an agent) it writes nothing and exits with code 1.

> **Note:** This is a VS Code extension convenience command. When using the npm global install, `graph-it` is already on your PATH.

---

### update

Check npm for a newer version of `@magic5644/graph-it-live` and install it if one is available.

```
graph-it update
```

Requires an active internet connection and `npm` in `PATH`. The versions and progress go to stderr, the result line to stdout. A failed install exits with code 1 and names the `npm install --global` command to rerun.

---

## MCP Tools Reference (via `graph-it tool`)

The `graph-it tool` command invokes the 21 MCP analysis tools by name. The MCP server exposes 26 tools in total; the five that `graph-it tool` does not list have dedicated CLI equivalents: `review_pr` → `review-pr`, `query_natural_language` → `query`, `generate_wiki` → `wiki`, `get_session_stats` → `stats`, and `set_workspace` → `--workspace`. `export_architecture_diagram` and `find_decorators` are listed too, and [`diagram`](#diagram) and [`decorators`](#decorators) are their dedicated commands (see [Tool Count: CLI vs MCP](#tool-count-cli-vs-mcp)).

### Tool Details

#### `analyze_dependencies`

**What it returns:** Direct `import` / `require` statements in a file, resolved to absolute paths.

```bash
graph-it tool analyze_dependencies --filePath=/abs/path/to/file.ts
```

**Output fields:** `filePath`, `dependencyCount`, `dependencies[]` (each dependency includes its resolved path, relative path, import type, line, module specifier, and extension, plus `typeOnly: true` when every import of it is type-only)

**Skipped files are errors (#960).** A file over 5 MiB or whose read timed out is refused, never returned as an empty list: the MCP tool, the VS Code tool, `graph-it check-dependencies <file>` and `graph-it tool analyze_dependencies` (exit 1) answer `Cannot analyse dependencies: src/Big/Huge.cs is too large to analyse (6.0MB, limit 5.0MB).` (or `timed out while being read`). Paths are workspace-relative; control characters in names are escaped. A project file (`.csproj`, `.sln`, `.props`) over 2 MiB stays a note (`larger than 2 MiB; the project is skipped.`), not an error. `crawl_dependency_graph` and the root graph list skipped files in `notes` (`1 file skipped: Foo.cs (too large)`).

**.NET project files (#958):** a `.sln`/`.slnx` lists its projects (`.csproj`, `.shproj`). A `.csproj` lists its `ProjectReference` targets, the `.props`/`.targets`/`.projitems` it imports (including the implicit `Directory.Build.props`, `Directory.Build.targets` and `Directory.Packages.props`) and the `.cs` files it compiles (analysed files only, at most 1000 listed, the rest counted in `notes`). Read as text, nothing executed. A missing or unreadable target, a cap or a partly read file is a line of `notes` (at most 20, then `+N more`) and a missing target is also in `get_unresolved_imports`; never an empty success. Details: [.NET solutions and projects](architecture-view.md#net-solutions-and-projects).

---

#### `crawl_dependency_graph`

**What it returns:** The full BFS dependency tree starting from an entry file — all reachable files, edges, cycle information, and depth data.

```bash
graph-it tool crawl_dependency_graph --entryFile=/abs/path/to/index.ts
graph-it tool crawl_dependency_graph --entryFile=/abs/path/to/index.ts --maxDepth=5
graph-it tool crawl_dependency_graph --entryFile=/abs/path/to/index.ts --tokenBudget=8000
```

**Output fields:** `nodes[]`, `edges[]`, `circularDependencies[]`, `cycleKinds[]` (`runtime` or `type-only`, same order), `nodeCount`, `edgeCount`, `truncated`, `omitted`

`--tokenBudget` (500–16,000, default 4,000, or `0` for no limit) caps the
output size. Nodes keep crawl order (nearest first). A cut sets
`truncated: true`, `omitted.nodes` / `omitted.edges` count what was left out of
this page, and `nextOffset` gives the next page: pass it as `--offset` until
`nextOffset` is absent to read the whole graph. Each edge is sent once, with the
page holding the later of its two ends, so every edge refers to nodes already
sent. `nodeCount` and `edgeCount` keep the full totals.

Each node in `nodes[]` includes:
- `hubScore` (0–1): number of files importing this node, divided by the highest such number in the graph
- `communityId` (0+): path-based functional cluster — 0 = isolated, 1+ = first non-umbrella subdirectory group (e.g. files under `src/analyzer/` → same `communityId`)

---

#### `find_referencing_files`

**What it returns:** All files in the project that import the given file — an O(1) reverse lookup from the pre-built reverse index.

```bash
graph-it tool find_referencing_files --targetPath=/abs/path/to/utils.ts
```

**Output fields:** `targetPath`, `referencingFileCount`, `referencingFiles[]` (`typeOnly: true` on a file whose every import of the target is type-only)

**.NET (#958):** on a `.csproj`, `.props`, `.targets`, `.projitems` or `.shproj`, the solutions, projects and importers that reference it. On a `.cs` file, the code references stay as before and `owningProjects` lists its `.csproj` files (counts stay code-only). `notes` is present when the reverse index is off or not built (`project links not listed: ...; run graph-it scan`).

---

#### `verify_dependency_usage`

**What it returns:** Whether a specific imported module is actually referenced in the source code (i.e., is it a live import or an unused one).

```bash
graph-it tool verify_dependency_usage --sourceFile=/abs/path/to/app.ts --targetFile=/abs/path/to/node_modules/lodash/index.d.ts
```

**Output fields:** `sourceFile`, `targetFile`, `isUsed` (boolean), and optional `usedSymbolCount`. For C#: `usedSymbols` (the target's symbols the source uses, at most 20) and `usedSymbolsOmitted`; the target must be a `.cs` file.

---

#### `resolve_module_path`

**What it returns:** The absolute filesystem path that a module specifier resolves to, applying TypeScript path aliases, Node.js resolution rules, and workspace configuration.

```bash
graph-it tool resolve_module_path --fromFile=/abs/path/to/app.ts --moduleSpecifier=@/utils/helpers
```

**Output fields:** `fromFile`, `moduleSpecifier`, `resolved`, `resolvedPath`, `resolvedRelativePath`, and optional `failureReason`

---

#### `get_index_status`

**What it returns:** Current state of the in-memory dependency index — number of indexed files, edges, index freshness, and memory usage.

```bash
graph-it tool get_index_status
```

**Output fields:** `state`, `isReady`, `reverseIndexEnabled`, `cacheSize`, `reverseIndexStats`, `outOfRootImports`, `warmup`, optional `callGraph` (`indexedFiles`, `symbols`, `relations`, and `notIndexed`: `count` and up to 50 `files` with `file` and `reason`, for call-graph files that could not be indexed), optional `filesOutsideProjects` (C# files no `.csproj` owns: `count`, first 5 `examples`; absent without a .NET project), and `cacheFiles` — the on-disk size in bytes of `.graph-it/cache/reverse-index.json` (`reverseIndexBytes`) and `callgraph.db` (`callGraphBytes`), 0 for one not written yet. When `outOfRootImports` is above 0 (imports skipped because they resolve outside the workspace root), it also returns `outOfRootImportExamples`, `monorepoRoot` (relative to the workspace root, when one is detected) and a `warning`.

---

#### `invalidate_files`

**What it does:** Removes specific files from the in-memory cache, forcing them to be re-analyzed on next access. Use after programmatic file edits. One call accepts at most 10,000 paths (a payload bound, also on the VS Code tool): split larger lists, or use `rebuild_index` for the whole workspace.

```bash
graph-it tool invalidate_files --filePaths='["/abs/path/to/file.ts"]'
```

---

#### `rebuild_index`

**What it does:** Drops and rebuilds the entire dependency index from scratch. Useful after large refactors or when the index is stale.

```bash
graph-it tool rebuild_index
```

---

#### `get_symbol_graph`

**What it returns:** Symbol-level dependencies within a single file — which functions, classes, and variables are defined, and which call which internally.

```bash
graph-it tool get_symbol_graph --filePath=/abs/path/to/Spider.ts
```

**Output fields:** `filePath`, `relativePath`, `symbolCount`, `dependencyCount`, `symbols[]`, `dependencies[]`, `isSymbolView`

---

#### `find_unused_symbols`

**What it returns:** Exported symbols in a file that are never imported or referenced elsewhere in the project.

```bash
graph-it tool find_unused_symbols --filePath=/abs/path/to/api.ts
```

**Output fields:** `filePath`, `relativePath`, `unusedCount`, `unusedSymbols[]`, `totalExportedSymbols`, `unusedPercentage`

---

#### `trace_function_execution`

**What it returns:** The complete recursive call chain from a starting symbol — DFS traversal following every outgoing call edge until leaf functions.

```bash
graph-it tool trace_function_execution --filePath=/abs/path/to/Spider.ts --symbolName=crawl
graph-it tool trace_function_execution --filePath=/abs/path/to/Spider.ts --symbolName=crawl --maxDepth=5
```

**Output fields:** `rootSymbol`, `maxDepth`, `callCount`, `uniqueSymbolCount`, `maxDepthReached`, `callChain[]`, `visitedSymbols[]`. On a `.cs` file also `dataSource` (`call-graph`); `--symbolId` or `--startLine` choose one of several same-name symbols (an error on a file that is not C#). Past 1000 relations the result sets `truncated`, `nextOffset` and `nextPageCommand`; text output prints them as notes.

---

#### `analyze_breaking_changes`

**What it returns:** Signature and export changes detected by comparing the supplied old content with the new content (or the current file if `newContent` is omitted).

```bash
graph-it tool analyze_breaking_changes --filePath=/abs/path/to/api.ts --oldContent='export function getUser(id: string): User;' --newContent='export function getUser(id: number): User;'
```

**Output fields:** `filePath`, `breakingChangeCount`, `errorCount`, `warningCount`, `breakingChanges[]`, `nonBreakingChanges[]`, `removedSymbols[]`

`oldContent` must be the full previous file content. With `symbolName`, the tool fails instead of reporting zero changes when the symbol is declared in neither version (the error lists close name matches) or when a non-empty `oldContent` declares nothing comparable, such as a placeholder. A symbol declared only in the new version is reported as a non-breaking change.

When `newContent` is omitted, the current file is read from disk with a bounded read (robustness), for every language: a file above 1 MiB or one that is not a regular file is refused, never reported as zero changes.

**C# (`.cs`).** Public API of both versions is compared as written (types are not resolved across files).

- Detected: removed or renamed public types and members; signature, return type, parameter, modifier (`static`, `abstract`, `sealed`, `virtual`, `override`, `required`, `ref`/`out`/`in`/`params`) and accessibility changes; removed or changed overloads; type-parameter constraints; base list (a removed base class or interface is an error, an added one a note; a `using N;` resolves a base only when exactly one candidate fits); enum values and underlying type; `const` values (compared by value: `1` = `0x1`, `'a'` = `'\x61'`, `1` = `1.0` for `double`; decimals, strings and expressions by text); interface members and abstract members added to a class that outside code could derive from; nullable annotations (reference type = warning, value type = error); partial types (a removal is a warning while the type stays partial); `#if` regions (noted).
- Not detected: renamed parameters, tuple element names, default values, attributes, a `using` alias redirected in another file, synthesized `record` members, enum values written as expressions (noted), `#if` branches, partial parts and base classes in other files. A rename is reported as a removal.
- Refused with exit code 1 and a message, never an empty result: content above 1 MiB (`File too large to compare: <file> is above 1 MiB.`); a declaration that does not parse (`C# syntax error in old content of <file> at line N: <where>`, errors inside method bodies are only noted); a limit hit (`C# analysis limit exceeded: ...`): over 2000 `using` directives, over 64 bases on a partial type, over 10000 changes, output above 8 MiB, nesting above 128 levels.
- A refused first `#if` parse is retried with the inactive branches blanked, which can double the time spent.

---

#### `get_impact_analysis`

**What it returns:** Direct and transitive symbols affected by changing one symbol.

```bash
graph-it tool get_impact_analysis --filePath=/abs/path/to/utils.ts --symbolName=formatUser
```

**Output fields:** `targetSymbol`, `impactLevel`, impact counts, `impactedItems[]`, `affectedFiles[]`, and `summary`. On a `.cs` file also `dataSource` (`call-graph` for a member, `symbol-graph` for a type), the selectors `--symbolId` and `--startLine`, and the paging fields `truncated`, `nextOffset` and `nextPageCommand`.

---

#### `generate_codemap`

**What it returns:** A structured, AI-friendly overview of a file in a single call: exports, internals, dependencies, dependents, call flow, and cycles.

```bash
graph-it tool generate_codemap --filePath=/abs/path/to/Spider.ts --format toon
```

**Output fields:** `filePath`, `relativePath`, `language`, `lineCount`, `exports[]`, `internals[]`, `dependencies[]`, `dependents[]` (`typeOnly: true` on type-only links), `callFlow`, cycle data, and `analysisTimeMs`. A call flow that cannot be read (too large, parse failure, language unavailable, unreadable) is an error for every language, not an empty `callFlow`. For a `.cs` file in a .NET workspace also `projects`: the owning `.csproj` files (at most 5, then `projectsTotal`) with `targetFrameworks`, `outputType`, `rootNamespace`, `assemblyName`, `centralVersions`, `partial` and the first 20 NuGet packages (then `packagesTotal`); `projects: []` with a note when no `.csproj` owns the file; absent without a .NET project

> **Tip:** Use `--format toon` for repeated node and edge rows, then measure the
> result for your payload; the reduction is data-dependent.

---

#### `graph_context` (CLI bridge) / `graphitlive_graph_context` (MCP)

**What it returns:** A unified, read-only graph context combining files,
symbols, tests, calls, imports, impact, hubs, communities, paths, provenance,
and bounded follow-up retrieval.

**Parameters:** `question`, `seeds`, `mode`, `from`, `to`, `relations`, `scope`,
`depth` (1–5), `maxNodes` (1–500 requested nodes per page; mandatory seeds and
path endpoints can make the actual count larger), `tokenBudget` (500–16000), `directed`,
`cursor`, and `format` (`toon` or `json`). A request needs a question, a
non-empty seed list, or both endpoints. Endpoint-only requests infer `path`.

```bash
graph-it tool graph_context --question="what calls the request handler" --scope='src/**' --format=toon
graph-it tool graph_context --args '{"mode":"path","from":{"filePath":"src/api.ts","symbolName":"handle"},"to":{"filePath":"src/db.ts","symbolName":"query"},"directed":true}' --format toon
graph-it tool graph_context --args '{"mode":"impact","seeds":[{"filePath":"src/api.ts","symbolName":"handle"}],"relations":["CALLS"],"scope":"src/**","depth":3,"tokenBudget":4000}' --format json
```

The default token budget is 4000. `maxNodes` is a requested page bound, not a
hard absolute cap: path endpoints are always preserved, so the actual node count
can exceed the requested value. Seeds are preserved too when they fit; a budget
too small for all of them drops the lowest-ranked ones rather than failing the
request. The response reports `truncated`, `omitted`, `tokenEstimate`, and an
opaque `nextCursor`, and `seeds` lists node ids whose nodes appear in `nodes`
flagged `isSeed`. Public paths are workspace-relative and source contents are not
returned by default. MCP clients use `graphitlive_graph_context`; `graph_context`
is the internal worker name exposed by the CLI analysis-tool bridge.

#### `query_call_graph`

**What it returns:** BFS neighbourhood of callers and callees from a symbol, using the SQLite call graph index built by the Live Call Graph engine. This is the one tool for "who calls X" and "what does X call". Runtime references that are not calls (`REFERENCES` edges: a function passed as an argument such as `register(save)`, a JSX component such as `<Card />`, or a handler passed as `onClick={save}`) are returned by default. Type-only references (`USES` edges) are left out unless you pass `--includeTypeOnly=true`; `--relationTypes` overrides both.

```bash
graph-it tool query_call_graph --filePath=/abs/path/to/Spider.ts --symbolName=crawl --depth=3

# Who calls crawl? (one hop)
graph-it tool query_call_graph --filePath=/abs/path/to/Spider.ts --symbolName=crawl --direction=callers --depth=1

# Two methods share a name? The first call returns reason "ambiguous" with candidates;
# select one by its startLine (1-based editor line, as reported in the candidates) or its symbolId (valid for the current index only)
graph-it tool query_call_graph --filePath=/abs/path/to/service.ts --symbolName=compute --startLine=3
```

When no single symbol is selected, `symbol` is `null` and `reason` says why: `not_found` (unknown name, including `Class.method` qualified names, which are not supported), `ambiguous` (several same-name symbols, listed in `candidates`) or `stale_selector` (the `symbolId`/`startLine` no longer matches; `candidates` lists the same-name symbols now indexed). A valid symbol with no callers returns its `symbol` with empty `callers`.

**Output fields:** `symbol`, `callers[]`, `callees[]`, `totalCallers`, `totalCallees`, `depth`, `direction`, `indexedFiles`, `truncated`, `omitted`, and optional `indexTimeMs`

`--tokenBudget` (500–16,000, default 4,000, or `0` for no limit) caps the
output size. Callers and callees keep BFS order (nearest hops first) and are
interleaved, so both directions shrink together. A cut sets `truncated: true`,
`omitted.callers` / `omitted.callees` count what was left out of this page,
and `nextOffset` gives the next page: pass it as `--offset` until it is absent.
`totalCallers` and `totalCallees` keep the full counts.

**Auto-imports.** In a project (a folder with a `package.json`), the names its tooling declares in generated files bind like imports of the declared export, in calls, JSX and Vue templates: Nuxt `.nuxt/imports.d.ts` and `.nuxt/components.d.ts`, unplugin-auto-import `auto-imports.d.ts` and unplugin-vue-components `components.d.ts` (at the project root or under `src/`, or the string `dts` paths of its Vite config). A name declared from a package (`ref` from `'vue'`) links nowhere; ambient globals of script `.d.ts` files and undeclared names stay unresolved, never guessed. A changed declaration file re-extracts the files of its project on the next run; an unchanged one re-extracts nothing. A Nuxt app (a `nuxt.config` and a `nuxt` dependency) without `.nuxt/imports.d.ts` (fresh clone: run `nuxi prepare`) or a Vite project whose declaration file is absent: the command prints one `Warning:` line on stderr for all of them, and `get_index_status` reports it in `callGraph.autoImports.missing`.

> **Note:** Requires the call graph index to have been built (auto-triggered on first use or when the VS Code panel is opened).

---

#### `scan_dead_code`

**What it returns:** All unused exported symbols found across the entire workspace (or a scoped directory), combining dependency graph analysis with export tracking.

```bash
# Entire workspace
graph-it tool scan_dead_code

# Scoped to a directory
graph-it tool scan_dead_code --scopePath=src/utils/

# Whole files no production file imports
graph-it tool scan_dead_code --unreferencedFiles=true --verbose=true
```

Pass `--minConfidence=medium` or `--minConfidence=low` to list more than the default `high` items; confidence levels and reason codes are described under [`check`](#check). `find_unused_symbols` takes the same `minConfidence`. Pass `--verbose=true` to also list `excluded`: the unused exports a manifest declares or a framework loads, each with its `reason` (see [Declared entry points](#check)).

**Output fields:** `rootDir`, `scopePath`, `scannedFiles`, `filesWithDeadCode`, `totalUnusedSymbols`, `minConfidence`, `byConfidence`, `hint`, `entries[]` (each unused symbol with `confidence`, `reasons` and `evidence`), `generatedFiles` (files a graphql-codegen config generates, whose unused exports are left out), `excluded[]` (verbose only: `relativePath`, `name`, `kind`, `line`, `reason`), `skippedFiles`, `truncated`, `filesBeyondLimit`, `analysisTimeMs`. When `truncated` is `true`, `maxFiles` stopped the scan and `filesBeyondLimit` files were not analysed: the result is partial, so raise `--maxFiles` or narrow `--scopePath` before concluding there is no dead code.

`--maxFiles` is optional: without it, every analysable file in scope is scanned, like `graph-it architecture --maxFiles`. The MCP tool and the VS Code language-model tool use the same default. Any integer of at least `1` is accepted, with no upper bound. Memory stays flat on a full scan; duration grows linearly with the file count (about 90 s for 12,000 files on a recent laptop). The MCP server stops a `scan_dead_code` call after 10 minutes (other tools after 1 minute), and other MCP tool calls wait until it ends; `graph-it tool` and the VS Code tool have no time limit, and VS Code chat can cancel the scan.

---

#### `explore_architecture`

**What it returns:** The grouped workspace architecture, one step at a time, from the same graph as [`architecture --groups`](#grouped-output) (same counts for the same `maxFiles` and `communityMode`):

| Request | View | Content |
|---------|------|---------|
| no `group`, `from`, `to` | `summary` | `totals`, `unassigned`, the largest `groups` and `groupEdges` (with `fromLabel` / `toLabel`) |
| `group` | `group` | the group, its `files`, and its `incoming` / `outgoing` group edges |
| `from` + `to` | `evidence` | the distinct file `pairs` (`source` imports `target`) behind that group edge; empty when the groups are not linked |
| `level: "units"` + `from` + `to` (unit keys) | `evidence` | the file `pairs` behind that unit edge, sorted by target then source, with the edge `kind`; `page.total` equals its `fileEdgeCount` |
| `level: "units"` in a .NET workspace | as `units` | `unitEdges[].origin` (`declared`, `both`; absent = observed) and `declaredIn`; `units[].group`; `projectWarnings` capped at 50 with `projectWarningsTotal`, `projectWarningsTruncated` and `projectWarningsNext` (run `graph-it check-architecture` for all); `dotnetReferences` (`undeclared[]`, `unused[]`, as in [check-architecture](#check-architecture)), each capped at 50 with `undeclaredTotal`, `unusedTotal`, `truncated` and `next` (run `graph-it check-architecture` for all), absent when there is no finding; `unitEdges[].undeclaredFileEdgeCount`; `dotnetProjects` (the projects with `targetFrameworks`, `outputType`, `rootNamespace`, `assemblyName`, `inheritedFrom`, `partial` and their `packages`): at most 50 projects (then `dotnetProjectsTotal`, `dotnetProjectsTruncated` and `dotnetProjectsNext`, the CLI command listing every project) and 50 packages per project (then `packagesTotal`, `packagesTruncated`); `dotnetNote` says build props above the workspace root are not read. Markdown adds the sections Projects and Packages. |
| `view: "matrix"` | `matrix` | the dependency structure matrix of the level: rows by layer, non-zero cells paged by `offset`/`limit`, per-row `Ce`/`Ca`/instability with their formula, cycles, as [`architecture --matrix`](#architecture) |
| `view: "coupling"` | `coupling` | `coupledPairs` (`aToB`, `bToA`, `mutual`, heaviest first) and `bridgingFiles` (files importing into 2 or more other rows), each with up to 3 evidence file pairs, as [`architecture --coupling`](#architecture) |
| `folder` (with any of the above) | as above | the same views one [folder level](#folder-levels) down, plus `folder` and `nestedGroups`; group ids and `revision` belong to that level |

```bash
graph-it tool explore_architecture
graph-it tool explore_architecture --group=analyzer
graph-it tool explore_architecture --from=mcp --to=analyzer --limit=20 --offset=20
graph-it tool explore_architecture --communityMode=louvain
graph-it tool explore_architecture --level=units
graph-it tool explore_architecture --view=coupling --level=units
graph-it tool explore_architecture --level=units --from=apps/web --to=packages/core
graph-it tool explore_architecture --folder='analyzer' --group='analyzer/community'
```

- **Group reference**: `id` (a number, such as `--group=2`) or `key` or `label` (a string, such as `--group=analyzer` or `--group='"2"'` for a folder named `2`). `0` or `unassigned` names the files without a group; an unknown group is an error.
- **Paging**: every list is paged by `limit` (default 50, max 500) and `offset`. The group view pages `files`, `incoming` and `outgoing` together (edges sorted by `fileEdgeCount`); `page` gives each list's total, `truncated` and a `nextOffset` while any list has more items.
- **Context**: every response carries `context` (community mode, `revision`, graph kind `imports`, scope, exclusions, `maxFiles`, truncation, failed files) and `provenance`, which separates code facts (static import pairs) from computed groupings and states that labels carry no interpretation. Symbols and lines come from `find_referencing_files`, `query_call_graph` and `get_impact_analysis`, named in `nextSteps`.
- **Revision**: the graph is rebuilt on each call and group ids depend on it. `context.revision` is a SHA-256 of the community mode, each file's group and the file edges, identical on every OS for the same graph. Pass it back as `revision` (`--revision=<hash>`) with a group id or an `offset`: if the architecture has changed since, the call fails with both revisions and you restart from the summary. Without `revision`, the call is answered from the current graph.

---

#### `find_decorators`

**What it returns:** what [`decorators`](#decorators) reports in `json` (C# attributes included; `require` checks C# classes and methods too): the applications of the page and the summary of the whole filtered scope; with `--require`, the check result (`status`, `counts`, `missing`, `incomplete`, …).

```bash
graph-it tool find_decorators --require=Injectable --scope="src/**" --target=class
graph-it tool find_decorators --decorator=Injectable
graph-it tool find_decorators --decorator=Get --module=@nestjs/common --target=method --limit=50
graph-it tool find_decorators --scope="src/**/*.controller.ts"
```

---

#### `check_architecture`

**What it returns:** what [`check-architecture`](#check-architecture) reports in `json` (same `violations`, `rules` and `totals`), with the `violations` paged by `limit` (default 50, max 500) and `offset`, or only one rule's with `rule`; `unmatchedFiles` and `resolved` are capped at `limit`, their totals whole. An agent can check a planned change against the rules before making it.

```bash
graph-it tool check_architecture
graph-it tool check_architecture --rule=frontend-not-backend
graph-it tool check_architecture --config=config/architecture.json --baseline=config/baseline.json
```

`config` and `baseline` are workspace-relative. Pass the previous `context.revision` back as `revision` with an `offset`: the call fails if the code, the rules or the baseline changed since.

---

#### `query_natural_language` (MCP)

**What it returns:** A structured, relevant graph subgraph for the calling model to interpret. The MCP tool does not synthesize prose. The dedicated CLI equivalent, `graph-it query`, returns an answer using the configured provider or its heuristic fallback.

**Parameters:**

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `question` | string | — | Natural language question (max 1024 characters) |
| `depth` | number | `2` | BFS depth for call graph traversal (1–5) |
| `tokenBudget` | number | `4000` | Max tokens for subgraph context (500–16000) |
| `fileFilter` | string | — | Workspace-relative glob restricting which files are included; a glob matching no indexed file is an error |

```bash
graph-it query "how does Spider crawl files"
graph-it query "what calls CallGraphIndexer" --depth 3
```

**LLM configuration:**
- `GRAPH_IT_LLM_PROVIDER` → pins the provider (`anthropic`, `openai-compatible`, `copilot-cli`)
- `ANTHROPIC_API_KEY` → uses `claude-haiku-5-5`
- `OPENAI_API_KEY` + `OPENAI_BASE_URL` + `OPENAI_MODEL` → uses OpenAI-compatible provider
- `GRAPH_IT_LLM_PROVIDER=copilot-cli` → uses the local GitHub Copilot CLI (no API key)
- Nothing configured → heuristic fallback (warning printed to stderr)
- Configured provider fails → heuristic fallback, reason printed to stderr and returned as `meta.llmError`

> **Note:** The LLM calling this tool performs the synthesis — the tool returns a structured subgraph that the model interprets.

---

#### `generate_wiki` (MCP)

Generate a navigable markdown wiki from the call graph. One article per source file, hub scores, symbol lists, caller/callee cross-links, and a grouped index — all with relative links only.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `outputDir` | string | `wiki` | Workspace-relative output directory for wiki files. Existing files without the generated-file marker are never replaced; the call fails instead |
| `topHubsLimit` | number | `10` | Number of top hub files to list (1–50) |
| `scope` | string | whole workspace | Relative path to restrict the generated wiki |
| `exclude` | string[] | default exclusions | Relative glob patterns to exclude |
| `response_format` | string | `toon` | MCP output format: `toon`, `json`, or `markdown` |

```bash
graph-it wiki
graph-it wiki --output docs/wiki
graph-it wiki --top 20 --format toon
```

---

## Advanced Analysis Workflows

### Pre-Refactor Safety Check

Before modifying a module, understand its full impact surface:

```bash
# 1. Find all files that import the module
graph-it tool find_referencing_files --targetPath=$(pwd)/src/UserService.ts

# 2. Find all callers of the function you're changing
graph-it tool query_call_graph --filePath=$(pwd)/src/UserService.ts --symbolName=getUser --direction=callers --depth=1

# 3. Detect if your new signature breaks anything
graph-it tool analyze_breaking_changes \
  --filePath=$(pwd)/src/UserService.ts \
  --oldContent='export function getUser(id: string): User;' \
  --newContent='export function getUser(id: number): User;'

# 4. Full combined impact report
graph-it tool get_impact_analysis --filePath=$(pwd)/src/UserService.ts --symbolName=getUser

# 5. Trace the full execution tree from your entry point
graph-it trace src/UserService.ts#getUser --format mermaid
```

---

### Dead Code Audit

Find and remove unreachable code safely:

```bash
# Workspace-wide scan (shows all unused exports)
graph-it check --format json > dead-code.json

# Count total unused exports
jq '.totalUnusedSymbols' dead-code.json

# Scope to a specific module
graph-it check src/utils/ --format markdown > utils-dead-code.md

# Single file audit
graph-it check src/api/handlers.ts
```

---

### Architecture Documentation

Generate dependency diagrams and documentation automatically:

```bash
# Mermaid flowchart for the main entry point
graph-it path src/index.ts --format mermaid > docs/architecture.md

# Codemap for every file in a module (pipe through xargs)
find src/analyzer -name "*.ts" | xargs -I{} graph-it summary {} --format markdown >> docs/analyzer-reference.md

# AI-friendly overview of the whole project
graph-it summary --format toon > project-overview.toon

# Execution flow diagram for a critical function
graph-it trace src/mcp/mcpServer.ts#initializeServer --format mermaid > docs/server-flow.md

# Static architecture diagram for the README, rule violations in red
graph-it diagram --format svg --rules --output docs/architecture.svg
```

---

### CI Integration

Run dependency checks in your CI pipeline:

```bash
#!/bin/bash
# .github/scripts/dependency-check.sh

set -euo pipefail

echo "=== Indexing workspace ==="
graph-it scan --workspace .

echo "=== Dead code check ==="
DEAD=$(graph-it check --format json | jq '.totalUnusedSymbols')
echo "Unused exports: $DEAD"
if [ "$DEAD" -gt 10 ]; then
  echo "⚠ Too many unused exports ($DEAD). Clean up dead code before merging."
  exit 1
fi

echo "=== Checking for circular dependencies ==="
CYCLES=$(graph-it path src/index.ts --format json | jq '.circularDependencies | length')
if [ "$CYCLES" -gt 0 ]; then
  echo "⚠ $CYCLES circular dependency/ies detected."
  graph-it path src/index.ts --format json | jq -c '.circularDependencies[]'
fi

echo "✅ Dependency checks passed."
```

---

### Piping & Scripting

Because the analysis commands support `--format json`, the output integrates naturally with `jq` and shell pipelines:

```bash
# Find the 10 files imported most often within the graph reachable from an entry point
graph-it path src/index.ts --format json \
  | jq -r '.nodes[] | "\(.dependentCount) \(.relativePath)"' \
  | sort -rn | head -10

# List all TypeScript files with circular dependencies
graph-it tool crawl_dependency_graph --entryFile=$(pwd)/src/index.ts --format json \
  | jq -r '.circularDependencies[][]' | sort -u

# Generate a report of all files that depend on a utility module
graph-it tool find_referencing_files \
  --targetPath=$(pwd)/src/utils/format.ts \
  --format json | jq -r '.referencingFiles[].path'

# Check if a specific import is unused in a file
graph-it tool verify_dependency_usage \
  --sourceFile=$(pwd)/src/app.ts \
  --targetFile=$(pwd)/src/utils.ts \
  --format json | jq '.isUsed'
```

---

## Tool Count: CLI vs MCP

The CLI exposes **21 tools** via `graph-it tool --list`, and the MCP server provides **26 tools** in total. All 21 CLI tools are MCP analysis tools:

| Context | Tool count | Notes |
|---------|-----------|-------|
| `graph-it tool --list` | 21 | 21 shared analysis tools |
| MCP server (`graph-it serve`) | 26 | 21 shared analysis tools + 5 excluded from `tool --list` (see below) |

v1.20.0 removed the five transition aliases that v1.17.0 had already dropped from the MCP server. `graph-it tool <alias>` now exits non-zero and names the replacement:

| Removed alias | Use instead |
|---------------|-------------|
| `get_symbol_callers`, `get_symbol_dependents` | `query_call_graph --direction=callers --depth=1` |
| `parse_imports` | `analyze_dependencies` |
| `expand_node` | `crawl_dependency_graph` |
| `analyze_file_logic` | `generate_codemap` or `graph-it explain` |

The VS Code Language Model tools of the same names (`graph-it-live_get_symbol_callers`, …) are unaffected.

The 5 MCP tools excluded from `tool --list` fall into two groups:

- **`set_workspace`** — a **server management tool**. It tells a running MCP server instance which directory to analyze. In CLI context this is handled by the `--workspace` flag (or auto-detection from `cwd`), so it is intentionally excluded from the CLI tool list.
- **`review_pr`, `query_natural_language`, `generate_wiki`, `get_session_stats`** — each has a dedicated, first-class CLI command instead of being invoked generically via `tool`: [`review-pr`](#review-pr), [`query`](#query), [`wiki`](#wiki), [`stats`](#stats).

`export_architecture_diagram` is in `tool --list` since v1.26.0 and also has its dedicated command, [`diagram`](#diagram). `find_decorators` (v1.27.0) has [`decorators`](#decorators).

**Summary:** The CLI gives you 100% parity with the MCP tools. Nothing in MCP is unreachable from the CLI — `set_workspace` is redundant in CLI context, and the other 4 tools are exposed via friendlier dedicated commands rather than the generic `tool` invocation.
