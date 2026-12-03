# #414 Decorator usage: user stories

Author: Julie (requirements analyst). Date: 2026-12-01. Input: `docs/specs/brief.md` (GATE-0 approved), `.claude/rules/user-contract.md`.
Sub-issue 1 = inventory (group A). Sub-issue 2 = missing-decorator check (group B). B depends on A.

## Conventions used by every criterion

- **Proof kinds**: `unit` (Vitest on analyzer/indexer), `cli-table` (CLI contract table test: args in, stdout, stderr, exit code), `mcp` (MCP tool test), `parity` (same question on CLI, MCP, LM tool, same applications), `e2e` (VS Code E2E), `blackbox` (command run as a user, pasted in the PR *User-facing check* section).
- **Exit codes** reuse `src/cli/errors.ts`: 0 success, 1 general (usage, invalid value, empty result), 2 ambiguous, 3 workspace not found, 4 unsupported format, 5 security violation. No new code.
- **MCP errors**: `isError: true`, one text line, no stack, no raw Zod issue list. **Parity of error class and content** with the CLI: same what-was-received and what-was-expected; only the option prefix (`--x` on CLI, `x` on MCP/LM) and the text of the "Next:" command differ per surface.
- **Error text shape**: `<what was received>; <what is expected or closest candidates>; <next step>`. Paths workspace-relative, POSIX separators.
- **Option names** (one spelling everywhere, camelCase, same words on CLI, MCP and LM tool; no kebab-case): `--decorator`, `--module`, `--scope`, `--target`, `--limit`, `--offset`, `--format` (CLI only). Check mode: `--require`, `--requireModule`, `--inClassDecorator`, `--inClassDecoratorModule`, `--classSatisfies`, `--publicOnly`, `--excludeName`. MCP tool name: `graphitlive_find_decorators`; check mode shares it (active when `require` is present).
- **Decorator reference** = a name plus optional `module`. `module` is a **workspace-relative POSIX path** for workspace files (tsconfig aliases included, resolved) or the **package specifier** for packages (`@nestjs/common`). A relative specifier (`./auth`, `../x`) as `--module` value: exit 1, `Module "./auth" is a relative specifier; pass the workspace-relative path (e.g. src/auth.ts).`
- **Decorator identity** (`identity.kind`, closed enum): `local` (declared in the same file only), `imported` (every import: workspace file, tsconfig alias or package; `module` + exported `name`), `global` (no binding in file), `unresolved` (import whose module cannot be resolved, or expression not statically nameable, e.g. `@x[0]`), `unresolved` always with a `reason` string. A barrel cycle or missing re-export target gives `imported` with the last resolved module and a `reason` (ADR-414).
- **Location convention**: decorator location = line and column of the `@` sign; declaration location = line and column of the declaration name (class name, method name). Lines and columns 1-based. The convention is stated in CLI help, MCP description and docs.
- **Default limit** 100, max 1000 (adjustable, see open questions).
- **Formats**: `text` (default), `markdown`, `json`, `toon`. No `csv`. **Summary fields** (`total`, `returned`, `truncated`, `nextOffset`, `unsupported` counts, `incompleteFiles`, `skippedFiles`, `identities`) appear **in the result itself for every format** (text: a summary block before the rows and the truncation line after; markdown: a summary table; json and toon: top-level fields), never only on stderr.
- **Close names** come from `closestNames` / `closestPathsHint` in `src/analyzer/utils/SymbolLookup.ts` (no new algorithm).

---

# Group A: Inventory (sub-issue 1)

## US-414-A1: Decorated classes and methods are listed, other targets are counted

As a developer auditing decorators, I want every decorator on a class or method listed, and every other decorator target counted, so that nothing is hidden silently.

| # | Criterion | Proof |
|---|---|---|
| A1.1 | Given a TS class with `@Injectable() class S {}`, when I run the inventory, then one application has `target: "class"`, `declaration: "S"`. | unit |
| A1.2 | Given instance method `@Get() list() {}` and static method `@Cache() static load() {}`, then two applications with `target: "method"`, `static: false` and `static: true`, and `className` set to the enclosing class. | unit |
| A1.3 | Given the same fixtures in legacy syntax (`experimentalDecorators`) and standard syntax, then identical applications; the output states what is written, not which semantics apply. | unit |
| A1.4 | Given `.js`, `.jsx`, `.mjs`, `.cjs`, `.mts`, `.cts`, `.tsx` files with decorators, then they are indexed and listed. | unit |
| A1.5 | Given decorators on a property, accessor, parameter, class expression, then they are not listed as rows but counted: `unsupported: { property, accessor, parameter, other }` in the summary, Identity is resolved for them too, so the counts honour `--scope`, `--decorator` and `--module` like the rows. | unit, cli-table |
| A1.6 | Given a scope containing unsupported targets, then CLI text output, JSON and MCP all show the `unsupported` counts and one line naming what is not listed. When all counts are 0 the field is still present with zeros. | cli-table, mcp |
| A1.7 | Given a file with a parse error, then it is reported in `incompleteFiles` (path + reason); it never counts as "no decorators". | unit, cli-table |
| A1.8 | Given several decorators on one declaration, then one application per decorator, in source order, each with its own location. | unit |
| A1.9 | Declaration forms, one fixture each (table below): expected `declaration`, row or not, and B1 eligibility. | unit |

A1.9 fixture table (`declaration` = declaration name text; location = that name, or the `class` keyword when there is none):

| Fixture | Row | `declaration` | B1 eligible |
|---|---|---|---|
| `@d export default class {}` | class | `default` (location: `class` keyword) | yes, `--target class` |
| `@d [Symbol.iterator]() {}` | method | `[Symbol.iterator]` (source text of the key) | yes |
| `@d "my-method"() {}` | method | `my-method` (quotes removed) | yes |
| `@d #secret() {}` | method | `#secret` | yes; excluded by `--publicOnly` |
| `constructor` | not a row: a constructor cannot be decorated in TS; if written anyway, counted in `unsupported.other` | n/a | no |
| `constructor(@Inject() x: X)` | not a row: parameter decorator, counted in `unsupported.parameter` | n/a | no |
| `@d abstract run(): void` | parse error with the shipped grammar (tree-sitter-wasms 0.1.13): the file is in `incompleteFiles` with `syntax error at line N`, no row (ADR-414) | — | no: no implementation |
| overloads `@d run(a: A): void; run(a: any) {}` | a decorator on the implementation is a row; overload signatures are never rows; a decorator written on an overload signature is a parse error with the shipped grammar: file in `incompleteFiles` with its line (ADR-414) | `run` (location: implementation) | yes, implementation only |
| `export @d class C {}` and `@d export class C {}` | one class row each, same result | `C` | yes |

In both `export` forms the decorator location is the `@`, the declaration location the class name.

## US-414-A2: Decorator identity is resolved beyond the spelling

As a developer, I want `@A()` known to be `Auth` from `./auth`, so that an alias or a namesake does not mislead my audit.

| # | Criterion | Proof |
|---|---|---|
| A2.1 | `import { Auth as A } from "./auth"` then `@A()`: identity `{ kind: "imported", name: "Auth", module: "src/auth.ts", spelledAs: "A" }` (workspace file, resolved workspace-relative). A tsconfig alias import resolves to the same `imported` + workspace path; a package import gives `imported` + package specifier. | unit |
| A2.2 | `import * as ns from "./auth"` then `@ns.Auth()`: identity `imported`, name `Auth`, module `src/auth.ts`. | unit |
| A2.3 | Default import `import Auth from "./auth"` then `@Auth()`: identity `imported`, `name` = the declared name of a named default export (`export default function Auth` gives `Auth`), `default` only for an anonymous default export; `spelledAs: "Auth"`. | unit |
| A2.4 | Two files each importing a different `Auth` (`./a/auth`, `./b/auth`): the two applications have different `module` values and are never merged in counts. | unit |
| A2.5 | `@Auth()` where `Auth` is declared in the same file: `kind: "local"`, module = that file. A declaration in another workspace file reached by import is `imported`, never `local`. | unit |
| A2.6 | `@Foo()` with no binding: `kind: "global"`. Import whose relative or alias specifier resolves to no file: `kind: "unresolved"`, reason `module "<spec>" not found`. A nameless expression the grammar accepts (`@x[0]`): `unresolved`, reason `decorator expression is not a name`. `@(f())` is a parse error with the shipped grammar: file in `incompleteFiles` with its line. A re-export chain that loops, leaves the workspace or enters an ignored directory: `imported` with the last resolved module and a `reason` (same contract as call edges). The name is never guessed. | unit |
| A2.7 | A barrel re-export (`export { Auth } from "./auth"` in `src/index.ts`, imported from the barrel) resolves to the real declaration: `module: "src/auth.ts"`, not the barrel. A barrel cycle or a missing target gives `unresolved` with a `reason`. | unit |

## US-414-A3: Arguments keep their source text and known values

As a developer, I want each decorator's arguments as written and, when static, as values, so that I can audit roles or module imports without running code.

| # | Criterion | Proof |
|---|---|---|
| A3.1 | `@Roles("admin", 3, true, null)`: `arguments` = 4 entries, each `{ text, value, status: "resolved" }`. | unit |
| A3.2 | Identifier argument `@Roles(Role.Admin)`: `text: "Role.Admin"`, `status: "resolved"`, `value: { identifier: "Role.Admin" }` (not evaluated). | unit |
| A3.3 | `@Module({ imports: [A, load()], name: "x" })`: object `status: "partial"`; `imports` array `partial`, `load()` entry `unresolved`; `name` resolved. | unit |
| A3.4 | Calls, spreads, computed keys, template literals with expressions, regex literals (`/x/g`): `status: "unresolved"`, text kept except the listed invisible and control characters, shown as `\u{XXXX}` (threat model F-04). `-1` (unary minus on a literal), and `3 as const` / `"a" as const` (type assertion on a literal): `status: "resolved"` with the literal value (`-1`, `3`, `"a"`); `undefined` is `{ identifier: "undefined" }` (no JSON value). | unit |
| A3.5 | No code is executed: a fixture whose argument is `process.exit(1)` or `fs.writeFileSync(...)` is listed with `unresolved`, and the process is unaffected (test asserts no side effect). | unit |
| A3.6 | Each `text` is capped at 500 characters; a longer text is cut and the argument has `textTruncated: true`. At most 20 arguments are listed; beyond, the row has `argumentsTruncated: true` and `argumentCount` (the real count). The value tree is capped while it is built (256 nodes, depth 8, 2,000 characters of leaf text), then `valueTruncated: true` (text kept); any cap hit sets `capped: true` on the row. | unit |
| A3.7 | A decorator without parentheses (`@Sealed`) has `arguments: []` and `call: false`; `@Sealed()` has `call: true`. | unit |

## US-414-A4: Decorator and declaration locations are separate

As a reviewer, I want to jump to the decorator or to the declaration, so that I can open the right line in my editor.

| # | Criterion | Proof |
|---|---|---|
| A4.1 | For a decorator on line 3 above a method named on line 4, `decoratorLocation.line = 3` and `declarationLocation.line = 4`, both 1-based, with 1-based `column`. | unit |
| A4.2 | For a decorator on the same line as the declaration, both lines are equal and columns differ. | unit |
| A4.3 | For multi-line decorators, `decoratorLocation` is the line of `@`. | unit |
| A4.4 | `file` is workspace-relative POSIX on all OSes, including Windows paths. | unit |
| A4.5 | The convention (line of `@`, line of the declaration name, 1-based) is in CLI help, MCP description and docs. | cli-table (help), test on description |

## US-414-A5: I choose what to list: decorator, module, scope; failures are explicit

As a developer or agent, I want to filter by decorator name (and module) and scope, and get an actionable error when the filter matches nothing.

| # | Criterion | Proof |
|---|---|---|
| A5.1 | `graph-it decorators` without filter lists every decorator in the workspace (bounded, see A6). | cli-table |
| A5.2 | `--decorator Auth` lists applications whose identity name is `Auth` (or whose `spelledAs` is `Auth` and identity is `unresolved`/`global`, flagged as such), so `@A()` aliased to `Auth` is included. | unit, cli-table |
| A5.3 | `--decorator Auth --module src/auth.ts` (workspace-relative path) or `--module @nestjs/common` (package specifier) keeps only that module. A relative specifier (`./auth`) exits 1 per the Decorator reference convention. | unit, cli-table |
| A5.4 | **Ambiguity (inventory)**: `--decorator Auth` matching several modules is not an error: all are listed and the summary has `identities: [{ name, module, kind, count }]` so the namesakes are visible. Exit 0. | unit, cli-table |
| A5.5 | `--module` without `--decorator`: exit 1, `--module needs --decorator; pass --decorator <name>.` | cli-table, mcp |
| A5.6 | Decorator with zero applications in scope: exit 1 (MCP error), `No application of decorator "Auth" in <scope> (N files indexed). Closest names found: Authz (12), AuthGuard (3). Next: run graph-it decorators without --decorator to list all.` Close names from `closestNames`, with counts. When no decorator at all in scope: `No decorator application found in <scope> (N files indexed, M with parse errors).` When the scope holds only unsupported-target decorators, the message shows the unsupported counts (`3 on properties, 1 on parameters not listed`). When `--module` or `--target` empties a result that `--decorator` alone would fill, the message names every active filter and the count without it (`No application of decorator "Auth" from module "src/auth.ts" with target method in <scope>; 4 applications without --module, 2 without --target.`). Never exit 0 with an empty result. | cli-table, mcp |
| A5.7 | `--scope` accepts a file, a directory or a glob (workspace-relative); a Windows backslash scope (`src\auth`) is accepted and normalized to `src/auth`. Applications outside the scope are not listed. | unit, cli-table |
| A5.8 | Scope matching no indexed file: exit 1, `Scope "src/atuh/**" matches no indexed file. Closest: src/auth/**, src/authz/**. Next: check the path.` (closest from `closestFileNames` / `closestPathsHint`). | cli-table, mcp |
| A5.9 | Scope outside the workspace (`../x`, absolute path elsewhere, symlink escape): exit 5, `Scope "../x" is outside workspace; use a path inside the workspace.` No workspace root in the message, no file existence disclosed. | cli-table, mcp, security test |
| A5.10 | Unknown option (`--decorater`): exit 1, `Unknown option --decorater for graph-it decorators. Did you mean --decorator? ...` (existing `commandSpec` behaviour). Unknown MCP parameter rejected by `.strict()` with a one-line message naming the parameter and the valid ones. | cli-table, mcp |
| A5.11 | Option without a value, or invalid value (`--target field`, `--limit abc`): exit 1, names what was received and the allowed values or range. | cli-table, mcp |
| A5.12 | Workspace not found: exit 3, same wording as other commands. | cli-table |
| A5.13 | `--target class` or `--target method` filters inventory rows too (`unsupported` counts are unaffected). | unit, cli-table |
| A5.14 | `--decorator` together with `--require`: exit 1 naming the conflict (`--decorator and --require cannot be combined; use --require for the check, --decorator for the inventory.`). | cli-table, mcp |
| A5.15 | A check-only option (`--requireModule`, `--inClassDecorator`, `--inClassDecoratorModule`, `--classSatisfies`, `--publicOnly`, `--excludeName`) without `--require`: exit 1 naming `--require`. | cli-table, mcp |

## US-414-A6: Results are bounded and the rest is reachable

As a developer on a large repository, I want a bounded listing that tells me what is missing and how to get it.

| # | Criterion | Proof |
|---|---|---|
| A6.1 | Default `limit` 100. Output carries `total`, `returned`, `truncated`, `nextOffset` (null when complete). | unit, cli-table, mcp |
| A6.2 | When truncated, text output ends with one line: `Showing 100 of 2,431 applications. Next: --offset 100 (or --scope / --decorator to narrow).` | cli-table |
| A6.3 | `--offset N --limit M` returns the following page; pages concatenated equal the full ordered list. Order is deterministic: file path, then decorator line, then column. | unit |
| A6.4 | `limit` 0, negative, non-integer, or above 1000: exit 1 naming range 1 to 1000. `offset` negative or non-integer: exit 1. `offset` beyond total: exit 1 `Offset 500 is beyond the 120 applications; use --offset 0 to 119.` | cli-table, mcp |
| A6.5 | Summary counts (`total`, `unsupported`, `identities`) cover the whole filtered scope, not just the page. | unit |
| A6.6 | Readable at scale: text output groups by file with one line per application (`file:line  @Decorator(args…)  -> target name`); arguments longer than 80 characters are shortened in text only (JSON keeps up to 500). | cli-table |

## US-414-A7: CLI command, formats and `graph-it tool`

As a CLI user or a CI script, I want `graph-it decorators` with predictable formats and stdout containing the result only.

| # | Criterion | Proof |
|---|---|---|
| A7.1 | Declared formats: `text` (default), `markdown`, `json`, `toon`. Summary fields appear in the result for each of them (convention). | cli-table |
| A7.2 | Unsupported format (`--format xml`): exit 4, `graph-it decorators writes --format text, markdown, json or toon, not "xml".` Nothing on stdout. | cli-table |
| A7.3 | `json` is one valid JSON document; `toon` decodes to the same fields as `json`. | cli-table |
| A7.4 | stdout holds only the result; progress, warnings, "indexing…" go to stderr, so `graph-it decorators --format json \| jq` works. | cli-table |
| A7.5 | `graph-it tool` exposes the same tool under the same name and parameters. | cli-table |
| A7.6 | `graph-it help decorators` and `--help` list every option that exists and none that does not (test against the command spec). | cli-table |
| A7.7 | Help and docs include one example per option group (inventory, check). | cli-table |

## US-414-A8: MCP tool and VS Code LM tool share the CLI computation

As an AI agent, I want the same question to give the same answer through MCP and the LM tool.

| # | Criterion | Proof |
|---|---|---|
| A8.1 | One MCP tool named `graphitlive_find_decorators` (check mode shares it), Zod schema `.strict()`, closed values as `z.enum`. | mcp |
| A8.2 | Description follows WHEN / WHY / WHAT and states the location convention, the limit and the `unsupported` field. | mcp (description test) |
| A8.3 | A test asserts every schema parameter name appears in the description. | unit |
| A8.4 | `npm run sync:tool-descriptions -- --check` passes (`package.json` `languageModelTools` in sync). | CI command |
| A8.5 | Parity: for a fixture workspace and one question (name, module, scope, limit), CLI `--format json`, MCP and the LM tool return the same applications, in the same order, with the same `total`, `unsupported` and `identities`. The same holds for a check question (`require`): same `status`, counts and lists. | parity |
| A8.6 | Failure parity: each failure in A5, A6 and B1 gives the same error class and content (what was received, what was expected) through CLI and MCP (exit code mapped to `isError`). Only the option prefix and the "Next:" command text differ. | parity |
| A8.7 | `src/analyzer/**` and `src/mcp/**` do not import `vscode`; `graph-it check-architecture` reports 0 violations, 0 unmatched files. No new command, setting or view in VS Code. Review checklist item: no new query pipeline or second parser outside the call graph indexer. | check-architecture, review |
| A8.8 | LM tool: one E2E invokes it on a fixture and also covers one failure case (scope matching nothing) and one check case (`require` with a `fail` verdict). | e2e |

## US-414-A9: The index persists, updates incrementally and is invalidated by the bump

As a developer, I want a warm run to read the index only and my edits to show up, without a manual rebuild.

| # | Criterion | Proof |
|---|---|---|
| A9.1 | `CURRENT_SCHEMA_VERSION` is bumped from 21 and an index written at 21 is rebuilt on open, with decorators present afterwards. | unit |
| A9.2 | Applications are stored in a new table of the call graph SQLite database, written with the file's other call graph data in the same per-file path. | unit |
| A9.3 | Editing a file (add, remove, change a decorator) updates only that file's applications; other files' rows are untouched. | unit |
| A9.4 | Deleting a file removes its applications. Renaming = delete + add. | unit |
| A9.5 | Warm run (nothing changed): no source file is read or parsed (test spies on the file reader and parser); only the SQLite read. | unit |
| A9.6 | Adding the extraction does not change existing call graph, dependency or dead-code results: existing suites pass unchanged, and a regression test compares callers/callees output on a fixture before and after. | unit, existing suites |
| A9.7 | Warm run with nothing changed parses 0 files (work counter asserted). Cold and warm timings from `scripts/bench-e2e.mjs`, compared with main, are recorded in the PR; recorded only, not pass/fail. | unit, blackbox |
| A9.8 | A corrupt or unreadable call graph database is rebuilt, or yields one actionable error line (what failed, what to do); never an empty inventory with exit 0. | unit |
| A9.9 | In the MCP server, a file edit picked up by the file watcher refreshes the decorator rows of that file (a following `graphitlive_find_decorators` call shows the change). | unit, mcp |

## US-414-A10: Black-box on a real corpus

| # | Criterion | Proof |
|---|---|---|
| A10.1 | On `typescript-large` (nestjs/nest, tag in `scripts/bench-corpora.json`), fresh clone with no build output, cold: `graph-it decorators --decorator Injectable --format json` exits 0, `total` > 0, time recorded. | blackbox |
| A10.2 | Same command warm: same bytes as cold and parse counter 0 (A9.5 and A9.7 evidence); time recorded only. | blackbox |
| A10.3 | A known application (e.g. a `@Module({ imports: [...] })` in a nest package) shows the right file, decorator line, declaration line, and partial arguments. | blackbox |
| A10.4 | Failure runs pasted: unknown option, `--format xml`, `--scope ../x`, scope typo, decorator typo. Each shows exit code and message from A5/A7. | blackbox |
| A10.5 | Same question through MCP (client or inspector), result matches the CLI JSON. | blackbox |
| A10.6 | A visual or long output (≥ 50 applications) is opened and read: grouped by file, every application labelled. | blackbox |

---

# Group B: Missing-decorator check (sub-issue 2)

Uses the same command (`graph-it decorators`), check mode active when `--require` is present. Same MCP tool and LM tool (a `require` parameter), no second tool.

## US-414-B1: I declare the eligible symbols explicitly

As a CI owner, I want to state which declarations must carry a decorator, so that the gate checks exactly my rule.

| # | Criterion | Proof |
|---|---|---|
| B1.1 | Check mode requires `--require <name>`, `--scope <path or glob>` and `--target class or method`. Any missing: exit 1, `Check mode needs --scope and --target with --require; missing: --target. Example: ...`. No default scope, no default target. | cli-table, mcp |
| B1.2 | `--target` is an enum `class` or `method`; other value (`property`): exit 1 naming `class, method` and noting property/accessor/parameter targets are not supported. | cli-table, mcp |
| B1.3 | `--inClassDecorator <name>` (+ `--inClassDecoratorModule`) restricts eligible declarations to those in classes carrying that decorator (e.g. methods of `@Controller` classes). With `--target class` it restricts to classes carrying it. A name with no application, import or declaration in the workspace (typo, same rule as B1.10): exit 1 with a row of closest names (`closestNames`). | unit, cli-table |
| B1.4 | `--publicOnly` excludes methods marked `private` or `protected` and `#name` members; without it they are eligible. Not applicable to `--target class` (accepted, no effect, stated in help). | unit |
| B1.5 | `--excludeName <name>` (repeatable) accepts `name` (any class or method with that name) or `Class.method`; both forms tested. A value matching no eligible declaration is reported in the summary (`unusedExclusions`), not an error. | unit |
| B1.6 | `--require Auth` alone matches on resolved name; `--requireModule` narrows. Ambiguity = applications in scope whose identities differ for that name (several modules): exit 2, `Decorator "Auth" is exported by 2 modules in scope: src/a/auth.ts, src/b/auth.ts. Next: add --requireModule <module>.` | cli-table, mcp |
| B1.7 | `--requireModule` without `--require`, or `--inClassDecoratorModule` without `--inClassDecorator`: exit 1 naming the missing option. | cli-table, mcp |
| B1.8 | Scope errors reuse A5.7 to A5.9 (no match: exit 1 with closest; outside workspace: exit 5). | cli-table, mcp |
| B1.9 | Selector matching no eligible declaration (scope has files but no class/method fits): exit 1, `No eligible method in src/** (42 files, 17 classes). Closest: 12 classes carry @Controller; 0 carry @Controler. Next: widen --scope or change --inClassDecorator.` Never exit 0 with zero checked. | cli-table, mcp |
| B1.10 | Typo in `--require`: when the required name (+ module) has no application, no import binding and no declaration anywhere in the workspace, exit 1, `Decorator "Autth" has no application, import or declaration in the workspace. Closest names: Auth (12), Authz (3). Next: check the spelling.` When it is imported or declared but never applied, the check runs normally and every eligible declaration is `missing`. The typo test uses stored applications and declared names (imports are not stored), and is skipped when `--requireModule` names a package specifier (ADR-414). | unit, cli-table, mcp |

## US-414-B2: Class decorators satisfy methods only on explicit opt-in

| # | Criterion | Proof |
|---|---|---|
| B2.1 | Default: a method whose class carries the required decorator but which has none itself is **missing**. | unit |
| B2.2 | With `--classSatisfies`, a class carrying the required decorator satisfies all its eligible methods; the output lists them as `satisfiedByClass` (counted, not hidden). | unit |
| B2.3 | `--classSatisfies` with `--target class`: exit 1, `--classSatisfies applies to --target method only.` | cli-table, mcp |
| B2.4 | Inheritance is not followed: a method of a subclass is not satisfied by a decorated superclass, and an inherited undecorated method is not checked in the subclass. Help and docs say "declared members only, no inheritance". A test fixture pins this behaviour. | unit, docs check |

## US-414-B3: Confirmed absent is distinct from analysis incomplete

As a CI owner, I want a red build only on proven absence, and to see what could not be proven.

| # | Criterion | Proof |
|---|---|---|
| B3.1 | Each eligible declaration has verdict `satisfied`, `missing` (confirmed absent), `incomplete`, or `satisfiedByClass`. | unit |
| B3.2 | `missing`: the file is indexed and parsed, and no decorator on the declaration has the required identity or an unresolved identity that could be it. | unit |
| B3.3 | `incomplete` has a `reason` from a closed enum. `unresolved-identity` is per declaration: a decorator with identity `unresolved`/`global` whose spelling equals the required name, or an unresolvable expression that could be it. `parse-error` and `file-not-indexed` are per file, listed in `incompleteFiles`. `file-not-indexed` = a file in scope with a supported extension that the call graph index lacks (excluded by config or ignore, or failed to index). Files of other languages matched by a glob scope are out of scope, not incomplete: only counted in `skippedFiles` by extension. | unit |
| B3.4 | An aliased decorator (`@A()` = `Auth`) satisfies; a namesake from another module does not (and is not `incomplete` because its identity is resolved). | unit |
| B3.5 | Output lists, in this order: summary (checked, satisfied, satisfiedByClass, missing, incomplete), `missing` rows with decorator-less declaration location, then `incomplete` rows with reason. Both lists bounded as in A6 with their own totals. | cli-table |
| B3.6 | Incomplete declarations and files are listed even when `missing` is empty, so a green exit 0 never hides unproven declarations: the text output ends with `N declarations and M files could not be checked (see incomplete)`. | cli-table |

## US-414-B4: Exit code and output as a CI gate

| # | Criterion | Proof |
|---|---|---|
| B4.1 | At least one `missing`: exit 1, report on stdout, and one-line `CliError` message on stderr (as `check-architecture`, via `CliError.output`). | cli-table |
| B4.2 | Zero `missing`: exit 0, even with `incomplete` rows (stated in the B3.6 line and in help). No `--fail-on-incomplete`. | cli-table |
| B4.3 | Streams asserted for three cases: success (exit 0): report on stdout, stderr empty; fail (exit 1): report on stdout, one line on stderr; usage error (exit 1): one line on stderr, nothing on stdout. | cli-table |
| B4.4 | Formats are the same as A7.1; `json` has `status: "pass" \| "fail"`, `counts`, `truncated`, `nextOffset`, `missing[]`, `incomplete[]`, `incompleteFiles[]`, `skippedFiles`, `satisfiedByClass[]`, `unusedExclusions[]`. Text, markdown and toon carry the same fields. | cli-table |
| B4.5 | MCP returns the same JSON, and `isError` is false for a `fail` verdict (a check result is not a tool error); parity test asserts the CLI exit code maps to `status`. | mcp, parity |
| B4.6 | Pagination runs over one ordered list: all `missing` declarations, then all `incomplete` declarations; `offset` counts the concatenation and `nextOffset` follows it. A test uses a page straddling both lists. | unit, cli-table |

## US-414-B5: Black-box check on nestjs/nest

| # | Criterion | Proof |
|---|---|---|
| B5.1 | On nestjs/nest, cold then warm: `--require Injectable --scope "packages/**" --target class --excludeName <named>` exits 1 while other classes remain undecorated, 0 otherwise, with the same result cold and warm; the confirmed list matches a manual grep of at least 3 entries. | blackbox |
| B5.2 | A forced failure: `--require UseGuards --scope "packages/**/*.controller.ts" --target method --inClassDecorator Controller` exits 1 with correct locations; same through MCP. | blackbox |
| B5.3 | Failure runs pasted: missing `--target`, ambiguous `--requireModule`, selector matching nothing, scope outside workspace, `--require` typo (`Autth`). | blackbox |
| B5.4 | Warm check reads the index only. | blackbox |

---

## Amendments from ADR-414 (2026-12-01)

- Grammar-unparsable forms (`@(f())`, decorated abstract method, decorator on an overload signature, `accessor` fields, `@a.b.c<T>()`) put the file in `incompleteFiles` with `syntax error at line N`; they are neither rows nor `unsupported` counts. `get`/`set` accessors parse and stay counted in `unsupported.accessor`.
- `incompleteFiles` and the new `notIndexedFiles` (TS/JS files whose extraction or write failed) are bounded: count plus the first 20 paths.
- Additive output fields: `importedFrom` (A2.1, A5.3; `--module` matches the declaring module or the module as imported), `reason` on `imported` identities, `notIndexedFiles`, `valueTruncated`.
- Vue and Svelte SFC scripts are out of scope for #414 (follow-up #866).
- A tsconfig `paths`/`baseUrl` change leaves stored identities stale until `--reindex` / `rebuild_index` (documented limit).

## Amendments from the ADR-414 #868 addendum (2026-12-03, GATE-5)

- B3.3: `file-not-indexed` covers files whose indexing failed (marker row). A TS/JS file excluded from the index by configuration or ignore files is not reported: the check reads the index only (A9.5).
- B1.10: "declared" means a function, class or function-valued constant of the index. A decorator declared as `const Roles = Reflector.createDecorator()` and never applied reads as a typo. A path-like `--requireModule` must name an indexed file.
- B1.3: a class whose `--inClassDecorator` decorator has no proven identity makes its declarations `incomplete`; namesakes from several modules exit 2 like B1.6.
- Ambient classes (`declare class`, declaration files) are never eligible. `export default @d class {}` is a class application (it was `other` in #867).

## Mapping: criterion to sub-issue

| Sub-issue | Stories / criteria |
|---|---|
| 1: Inventory | US-414-A1 to A10 (all A criteria); shared infrastructure criteria A8.1 to A8.8 and A9.1 to A9.9 also cover the check |
| 2: Missing-decorator check | US-414-B1 to B5 (all B criteria); reuses A5.7 to A5.15 (scope, conflicts), A6 (bounds), A7 (formats) and A8 (parity, schema, sync) |

Brief constraint to criteria: 1 = A1; 2 = A2, A5.2 to A5.4, B1.6, B3.4; 3 = A3; 4 = A4; 5 = B1 to B4; 6 = A6, A9; 7 = A8, B4.5; 8 = A5.5 to A5.9, A5.13 to A5.15, B1.8 to B1.10; 9 = A7, A5.11; 10 = A10, B5.

## Dependencies

- A1 and A2 are the core: A3, A4, A5 depend on them. A9 (storage) is required by A1 to A4 (extraction goes into the indexer) and should come first in implementation.
- A6, A7 depend on A5. A8 depends on A5, A6, A7. A10 closes sub-issue 1.
- B1 to B4 depend on A2 (identity), A5 (scope), A6 (bounds), A8 (surfaces). B3 depends on A1.7 (parse errors visible). B5 closes sub-issue 2.

## Open questions

Decided in the main conversation: exit-code collision (kept, streams asserted in B4.3), `--fail-on-incomplete` (none), option casing (camelCase), tool name, `csv` (dropped), close-names helpers (reuse), cold-time budget (recorded only).

1. **Default limit 100 / max 1000** and **argument text cap 500 / text-view cap 80**: chosen values, adjustable.
2. **`--publicOnly`** for JS (`#name` only, no `private` keyword) is assumed as written in B1.4.
3. **Abstract methods** (A1.9): listed when decorated, not eligible in the check (no implementation). Confirm.
4. **Unsupported targets as rows**: counts only (A1.5); a separate flag is not planned.

## Clarity scores

| Story | Score | Note |
|---|---|---|
| A1 | 9 | abstract method eligibility assumed |
| A2 | 8 | barrel re-export depends on `importBindings.ts` capability (A2.7) |
| A3 | 9 | |
| A4 | 9 | |
| A5 | 9 | |
| A6 | 8 | limit values adjustable |
| A7 | 9 | |
| A8 | 9 | |
| A9 | 8 | A9.7 recorded, no threshold |
| A10 | 8 | |
| B1 | 8 | `--publicOnly` JS semantics assumed |
| B2 | 9 | |
| B3 | 8 | "could be the required decorator" reduced to spelling equality and unresolvable expressions |
| B4 | 8 | |
| B5 | 8 | |
