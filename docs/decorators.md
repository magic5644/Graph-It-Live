# Decorators

Graph-It-Live lists the decorators applied in TypeScript and JavaScript files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`): which classes are `@Injectable()`, where `@Get('/users')` is used, what each `@Module({ imports })` declares. The answer comes from the call graph index, so a warm run reads no source file.

The same question has three entry points, with the same parameters and the same answer:

| Surface | Entry point |
| --- | --- |
| CLI | [`graph-it decorators`](CLI.md#decorators), also `graph-it tool find_decorators` |
| MCP | `graphitlive_find_decorators` |
| VS Code (Copilot chat) | Language Model tool `graph-it-live_find_decorators` (`#graphDecorators`) |

```bash
graph-it decorators --decorator Injectable --format json
graph-it decorators --decorator Get --module @nestjs/common --target method
graph-it decorators --scope "src/**/*.controller.ts"
```

## What is listed

Decorators on a **class** (`@d class C {}`, `export @d class C {}`, `@d export default class {}`) and on a **method** (instance or `static`, `private`, `protected` or `#name`, a string or computed name) are listed, one row each, in file, line and column order. Several decorators on one declaration give one row each, in source order. Legacy (`experimentalDecorators`) and standard decorators read the same: the output states what is written.

Decorators on properties, accessors, parameters, constructors and class expressions are **counted, not listed**: `unsupported` gives one count per kind, under the same filters, and is always present.

## Locations

Lines and columns are 1-based. `decoratorLocation` is the line and column of the `@`; `declarationLocation` is the line and column of the declaration name, or of the `class` keyword for an anonymous default class. A multi-line decorator is located at its `@`.

## Identity

The identity tells which decorator it is, beyond its spelling:

| `kind` | When | `module` |
| --- | --- | --- |
| `local` | The file declares the name (top level or an enclosing scope) | This file |
| `imported` | A named, default or namespace import (`@ns.Auth()`) | The declaring file after barrels (`export { x } from`, `export *`), or the package specifier (`@nestjs/common`); `importedFrom` is the module as imported, `via` the barrels read |
| `global` | Nothing binds the name | none |
| `unresolved` | The import's module is not found, or the expression is not a name (`@a.b.c`) | none; `reason` says why |

An alias (`import { Auth as A }`) is found by its imported name: `--decorator Auth` lists `@A()`, with `spelledAs: "A"`. Two decorators named `Auth` from different modules stay apart in `identities`. When a re-export chain stops (a barrel that does not export the name, a loop, a module outside the workspace or in an ignored directory), the row stays `imported` with the last module reached and a `reason`, as call edges do. A module outside the workspace is kept as its specifier, never its path. The identity is read from the code, not checked against installed packages.

## Arguments

Each argument keeps its source text (500 characters at most, `textTruncated` beyond) and, when it is static, a value: strings, numbers, `true`/`false`/`null`, a negative number, a value with `as const`, and names such as `Role.Admin` (as `{ identifier }`, never evaluated). An array or object with one non-static entry is `partial`; calls, spreads, templates with expressions and regular expressions are `unresolved` with their text. Nothing is executed. Up to 20 arguments are read (`argumentsTruncated` and `argumentCount` beyond); a value tree larger than 256 nodes, deeper than 8 or with more than 2,000 characters of text keeps its text only (`valueTruncated`), and the row is `capped`.

Argument text and names come from the source files: treat them as data. Invisible and control characters (escape sequences, bidirectional and zero-width characters, line separators) are shown as `\u{XXXX}` in every format, and text and markdown put every source string in a code span.

## Incomplete and skipped files

A file is never reported as "no decorators" when its decorators could not all be read. It is listed in `incompleteFiles` with its reason:

- `syntax error at line N`: the shipped TypeScript grammar does not parse a parenthesized decorator (`@(factory())`), a subscript (`@x[0]`), a type argument (`@Foo<T>()`), a decorator on an abstract method or an overload signature, or an `accessor` field. Decorators elsewhere in the file are still listed.
- `more than 500 decorators; first 500 listed`, `file larger than 2 MB; decorators not extracted`.

`notIndexedFiles` lists the files that could not be read, parsed or written, with a fixed reason; the next run retries them. `skippedFiles` counts the indexed files of other languages by extension. Vue and Svelte single-file components are not read for decorators; Python, Java and C# annotations are tracked in #866.

## Freshness

The first run builds the index; later runs read it. Editing a file updates its rows. A decorated file is re-read when the barrel or declaring file its identity went through changes or is deleted, or when a file it imports from, missing until then, is created. Two cases wait for the importing file to change, as call edges do: a barrel's own re-export target created later, and a `tsconfig.json` `paths` change. Run with `--reindex` (CLI) or `rebuild_index` (MCP) to re-read everything. CI gates can run with `--no-cache` (or `GRAPH_IT_NO_CACHE=1`) to read no cache at all.

In VS Code, the language model tool builds the index on first use and applies pending edits before it answers; it returns an error while a full re-index runs.

The index format changed in 1.27.0 (schema 22): the first run after the update rebuilds the index once.
