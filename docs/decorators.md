# Decorators

Graph-It-Live lists the decorators applied in TypeScript and JavaScript files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) and the attributes applied in C# files (`.cs`, see [C# attributes](#c-attributes)): which classes are `@Injectable()`, where `@Get('/users')` is used, what each `@Module({ imports })` declares. It also [checks](#missing-decorator-check) that every class or method of a scope carries a decorator, as a CI gate. The answer comes from the call graph index, so a warm run reads no source file.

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
graph-it decorators --require UseGuards --scope "src/**/*.controller.ts" --target method --inClassDecorator Controller
```

## What is listed

Decorators on a **class** (`@d class C {}`, `export @d class C {}`, `@d export default class {}`, `export default @d class {}`) and on a **method** (instance or `static`, `private`, `protected` or `#name`, a string or computed name) are listed, one row each, in file, line and column order. Several decorators on one declaration give one row each, in source order. Legacy (`experimentalDecorators`) and standard decorators read the same: the output states what is written.

Decorators on properties, accessors, parameters, constructors and class expressions are **counted, not listed**: `unsupported` gives one count per kind, under the same filters, and is always present.

## C# attributes

In `.cs` files every attribute application is listed, one row each, in the same output as TS/JS decorators (`decorator` is the attribute name).

- **Targets.** Class, method, property, accessor, field, event, parameter, return, assembly, module, and `other` for type parameters (`typevar:`) and misplaced targets. `--target class|method` filters those two; the other targets are listed unfiltered.
- **Name.** `Authorize` and `AuthorizeAttribute` are one name: `--decorator Authorize` finds both.
- **Arguments.** Positional ones as written; named ones carry `name` and `nameKind` (`Obsolete("x", error = true)`), and static values are read as for TS/JS.
- **Identity.** `local` (declared in the file), `imported` (a `using`, a `using static` or an alias that reaches a workspace type; `resolvedType` is the full type name when the workspace proves it), `global` (found through a `global using`, typically a framework attribute whose type is not in the workspace) or `unresolved`, with a `reason`. A `using static T` adds the nested types of `T` to the lookup when `T` is a workspace type.
- **Limits.** Identity is the workspace's, not a project's: the reason says `project scope not checked`, so an unreferenced project's type in the same namespace can be taken. Generic arity is ignored; `extern alias` is not read; Razor and XAML files are not read. An attribute in an inactive `#if` branch is not listed; the file is flagged in `incompleteFiles` only when it has a `#define` or `#undef` that skipped a branch. A `#if` inside one attribute list is a parser syntax error: the first attribute is listed and the file is in `incompleteFiles`.
- **Check mode.** `--require` checks C# classes and methods: see [C# check](#c-check).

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

`notIndexedFiles` lists the files that could not be read, parsed or written, with a fixed reason; the next run retries them. `skippedFiles` counts the indexed files of other languages by extension. Vue and Svelte single-file components are not read for decorators; Python and Java annotations are tracked in #866.

## Freshness

The first run builds the index; later runs read it. Editing a file updates its rows. A decorated file is re-read when the barrel or declaring file its identity went through changes or is deleted, or when a file it imports from, missing until then, is created. Two cases wait for the importing file to change, as call edges do: a barrel's own re-export target created later, and a `tsconfig.json` `paths` change. Run with `--reindex` (CLI) or `rebuild_index` (MCP) to re-read everything. CI gates can run with `--no-cache` (or `GRAPH_IT_NO_CACHE=1`) to read no cache at all.

In VS Code, the language model tool builds the index on first use and applies pending edits before it answers; it returns an error while a full re-index runs.

## Missing-decorator check

`--require <name>` (MCP and VS Code: `require`) turns the listing into a check: every eligible declaration of the scope must carry that decorator. `--scope` and `--target class|method` are required with it; there is no default.

```bash
# Every service class must be injectable, except AppModule
graph-it decorators --require Injectable --scope "packages/**" --target class --excludeName AppModule
# Every public method of a @Controller class must be guarded
graph-it decorators --require UseGuards --scope "src/**/*.controller.ts" --target method --inClassDecorator Controller --publicOnly
```

**Eligible declarations.** Every class (`--target class`) or every method (`--target method`) declared in the scope, decorated or not. Getters, setters, constructors, properties, abstract methods, overload signatures and `declare`d classes (including `.d.ts` files) are not eligible. Declared members only, no inheritance: a subclass method is not satisfied by a decorated superclass, and an inherited method is not checked in the subclass.

| Option | Effect |
| --- | --- |
| `--requireModule` | Module of the required decorator (path or package specifier), when the name has namesakes |
| `--inClassDecorator`, `--inClassDecoratorModule` | Only classes carrying that decorator, or the methods of those classes |
| `--classSatisfies` | `--target method`: the decorator on the class satisfies its methods; they are listed in `satisfiedByClass` |
| `--publicOnly` | Leaves out `private`, `protected` and `#name` methods (no effect on classes) |
| `--excludeName` | Repeatable: a class or method name, or `Class.method`; a value that names no class or method of the target in a checked file is listed in `unusedExclusions` |

**Verdicts.** Each eligible declaration is `satisfied` (the decorator, by identity: an alias counts, a namesake from another module does not), `satisfiedByClass`, `missing` (the file was indexed and parsed, and no decorator on the declaration can be it) or `incomplete` (`unresolved-identity`: a decorator spelled with that name but not imported, or an expression that is not a name, could be it). A file with a parse error or that failed to index is listed in `incompleteFiles` (`parse-error`, `file-not-indexed`), never read as checked. A file excluded from the index by configuration is not reported: the check reads the index only.

**Output and exit codes.** `status` is `fail` when at least one declaration is `missing`. One list is paged with `--limit`/`--offset`: every `missing` declaration, then every `incomplete` one. The text ends with `N declarations and M files could not be checked (see incomplete)`.

| Result | CLI | MCP and VS Code |
| --- | --- | --- |
| No declaration missing | exit 0, report on stdout, even with `incomplete` ones | `status: "pass"` |
| At least one missing | exit 1, report on stdout, one line on stderr | `status: "fail"`, not a tool error |
| The name has several modules in scope | exit 2: `Next: add --requireModule <module>.` | tool error |
| Usage error (missing `--target`, typo in `--require`, nothing eligible in scope) | exit 1, one line on stderr, nothing on stdout | tool error |
| Scope outside the workspace | exit 5 | tool error |

A name with no application, import or function, class or function-valued constant of that name in the workspace is read as a typo and names the closest ones; a decorator declared as `const Roles = createDecorator()` and never applied reads as one too.

The index format changed in 1.27.0 (schema 22, 23 for the check, 24 for C# attributes, 25 for the C# check): the first run after the update rebuilds the index once.

### C# check

`--require` reads `.cs` files too, with the same verdicts, options and exit codes.

- **Eligible.** Classes (records included) and methods. The attribute counts on the declaration or on any part of a partial class; a partial class is public if any part is.
- **Name.** `Authorize` and `AuthorizeAttribute` are one name; `Ns.Name` pins the namespace. `--require` also takes a prefix wildcard, `*` as the last character only (`Http*`, matched on the simple name; TS/JS too). `--inClassDecorator` takes one name, no wildcard. A bad name exits 1 with the reason (`?`, `[` or a misplaced `*` are refused).
- **Framework attributes.** `ApiController`, `HttpGet` and the like are matched by name, since their assembly is not in the workspace. Add `--requireModule <workspace path>` to gate on a workspace attribute; an attribute from a referenced assembly cannot be proved to come from it and is `incomplete`.
- **Inheritance.** Attributes of a workspace base class are read when the base is unique and certain. A workspace base carrying `ApiController`, `Authorize`, `AllowAnonymous`, `Route`, `Produces`, `ProducesResponseType` or `ProducesErrorResponseType` (inherited by the framework) passes it on to its derived classes. A guessed, ambiguous or unlisted external base makes the declaration `incomplete` with reason `base-class` and, when known, the base in `via`. The framework bases `ControllerBase`, `Controller`, `PageModel`, `ComponentBase` and `object` are known: they do not make a declaration `incomplete`.
- **Other `incomplete` reasons.** `unresolved-identity` (as in TS/JS), `partial-part-unread` (a part of a partial class could not be read) and `assembly-attribute` (an `[assembly: X]` attribute in `via` could apply). `--publicOnly` also leaves out non-public classes.
- **Limitations.** When they apply, the report prints `Limitations` (`limitations` in `json`): a base class outside the workspace is not read; classes left out of the `--inClassDecorator` selection may carry it through a base or an assembly attribute; a C# class index over its read limit.
- **Known limits.** A `using` inside a namespace body makes a base class of the outer namespace `incomplete` (over-caution: 0 of 1,404 files in 7 open-source repositories). A file with more than 256 `using` directives is not read (fail closed). A partial class split across projects is merged.
- **CI gate.** Exit 0 also covers results that are only `incomplete`. A gate that must not be bypassed also fails on `counts.incomplete > 0`, on `incompleteFiles.count > 0` or on a limitation (read them with `--format json`).
