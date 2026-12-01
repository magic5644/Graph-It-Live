# Brief — #414 Decorator usage (GATE-0)

Issue: [#414](https://github.com/magic5644/Graph-It-Live/issues/414), milestone 1.27.0, branch `feat/414-decorator-usage`.

## Problem

Graph-It-Live finds the files that import a decorator's module, not the declarations a decorator is applied to, nor its arguments. Audits (authorization decorators on controller methods) and dependency-injection analysis (`@Module({ imports })`, `@Injectable()`, epic #300) need the application sites. Today a user writes a separate AST script.

## Scope

Two capabilities, one sub-issue and one pull request each, both in 1.27.0:

1. **Inventory**: list the applications of a decorator (or of every decorator) in a scope: decorated declaration, decorator identity, arguments, locations.
2. **Missing-decorator check**: list the eligible declarations that lack a required decorator, as a CI gate.

Surfaces, all on one shared analyzer computation:

- CLI: dedicated command `graph-it decorators` (inventory), the check as an option of the same command (sub-issue 2). Also reachable through `graph-it tool`.
- MCP: one dedicated tool, Zod schema `.strict()`, WHEN/WHY/WHAT description.
- VS Code: the matching language model tool (`languageModelTools`), synced with `npm run sync:tool-descriptions`. No new command, setting or view.

## Actors

- Developer or reviewer auditing decorators from the CLI.
- CI pipeline running the missing-decorator check (exit code).
- AI agent calling the MCP or LM tool.

## Technical constraints and decisions (GATE-0 answers)

- **Storage: call graph index.** Applications are extracted with tree-sitter during call graph indexing and stored in a new table of the call graph SQLite database. `CURRENT_SCHEMA_VERSION` (`src/analyzer/callgraph/CallGraphIndexer.ts`, today 21) is bumped, so an old index rebuilds. Incremental update, deletion and file-watcher refresh reuse the call graph's per-file path. A warm run reads the index only.
- **Identity**: resolved through the call graph's existing import binding resolution (`importBindings.ts`): named import alias, namespace access, default import, same name from different modules. Unresolved identity is explicit, never guessed. No second parser.
- **Languages**: TypeScript and JavaScript (`.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.cts`, `.mjs`, `.cjs`), legacy (`experimentalDecorators`) and standard (TC39) syntax: the source syntax is the same; the inventory reports what is written, not which semantics apply.
- **Targets**: class declarations and methods (instance and static). Properties, accessors, parameters and other targets are not supported in this issue: they are counted and reported as unsupported, never silently dropped.
- **Arguments**: source text always kept; statically known values (string, number, boolean, null, identifiers, nested object and array literals) given as values; anything else (calls, spreads, computed keys, templates with expressions) marked unresolved inside a partially resolved object or array. No code is executed.
- **Locations**: decorator location (line, column of `@`) and declaration location (line of the declaration name) reported separately, 1-based lines, the editor line.
- **Missing-decorator check**: explicit eligibility selector (scope, target kind, optional class filter by decorator, exclusions); a class decorator satisfies its methods only when the user asks for it; declared members only, no inheritance (documented limit); exit 1 when at least one confirmed missing; "analysis incomplete" separate from "confirmed absent".
- **Bounded output**: default limit, truncation reported with the total and how to get the rest.
- Layers: analyzer and MCP stay Node-only; `graph-it check-architecture` at 0 violations.

## Out of scope

- Python, Java (annotations), C# (attributes): follow-up #866 (1.28.0).
- Decorators on properties, accessors, parameters; class expressions.
- Runtime evaluation, decorator metadata, `reflect-metadata`.
- Inheritance and mixins for the missing-decorator check.
- Dependency-injection edges in architecture analyses (epic #300 consumer) and dead-code confidence (#698): they consume the inventory later.
- VS Code view or command.

## Acceptance signal

- Both sub-issues merged with CI green, SonarCloud 0 new issue, coverage ≥ 80 % on touched files.
- Black-box CLI and MCP run on `nestjs/nest` (in `scripts/bench-corpora.json`), cold and warm, pasted in each PR: warm run reads the index only.
- Parity test: the CLI, MCP and LM tool return the same applications for the same question.
