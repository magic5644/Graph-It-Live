# #924 C# attribute inventory in find_decorators (spec, #880 part 1)

Status: round 2, spec pending devil review (julien-spec-devil, nathan, marine on the C1/C3/C6/C8 amendments). Class L, schema 23 -> 24.
Design: `docs/architecture/ADR-414-decorator-applications.md` Addendum #924 (C1-C8, amended in rounds 0 and 1) is authoritative; this spec adds
what the ADR does not say (section 2) and does not repeat the rest. Perf input: `.claude/aidd-state/924/ines-perf.md`. Round 1 findings: section 15.
Out: the missing-attribute check (#925), `class_members` for C#, project scope (#898), generic arity (`using static` lookup is in scope since R2-14), Razor/XAML.
Developers: lucas (analyzer), marco (MCP), kevin (CLI, LM tool, extension service, VS Code E2E, black-box), leo (docs).

## 1. AC map

| AC | Where |
|---|---|
| #880 AC1 targets, names, resolved type, args, position | 3 (types, DDL), 4 (L1-L6), ADR C2/C3/C4, 7 (IF1-IF36) |
| #880 AC2 `[A, B]` and several lists, one row each | 4 L2, 7 IF2/IF3 |
| #880 AC4 listed, out of `isDecorated` | 8 |
| #880 AC5 no "0 files indexed" on C# | 5 E1, 4 L9 |
| #880 AC6 unit + LM/E2E + black-box CLI and MCP incl. failures | 9 |
| Bounds, bench, hand-back | 6, 10, 11 |

## 2. Reconciliations and ADR amendments

| # | Decision | Reason |
|---|---|---|
| R-a | **Post-capture walk, no new capture in `csharp.scm`.** Amends ADR C1 option C. | `MAX_EXTRACT_CAPTURES` (100k, `extractLimits.ts:9`) counts captures and refuses the whole file, nodes and edges included (`GraphExtractor.ts:589`). `csharp.scm` unchanged. |
| R-a2 | One `using_directive` walk per tree: `qualifiedCalls.ts` caches `root.descendantsOfType("using_directive")` in a `WeakMap<Tree, TreeNode[]>` **keyed on `root.tree`** (pattern of `fileScopedNamespaces`, l.107); `csharpUsingAliases` (l.119) and the fact builder both read it; its output stays identical. One `root.descendantsOfType(["attribute_list","global_attribute"])` in `csharpAttributes.ts`. Owner and block by byte range, `parentOf` for the <= 500 owners. | No second using walk. The cache holds what the existing walk already built: #924 adds no work to a file with 110k duplicated usings (B18). |
| R-b | **Usings per file 256** (all blocks, `global using` included). The fact builder reads the cached list and stops at the 257th directive; a node span > 1,024 bytes, or a leaf-built text > 256 chars, is a cap hit before any `.text` read. | Measured on the private corpus: max 27 per file. A dropped using would turn `proved` into `global`: cap hit = the file's facts are **not read** (R-f), visibly. |
| R-c | The 2 MB decorator source check (`decoratorApplications.ts:22`) is unreachable for `.cs`: `assertSourceSize` (`extractLimits.ts:7`, 1 MiB) throws at `GraphExtractor.ts:542` (extractSource) before the walk at l.612. C6 "Source" = 1 MiB for C#. | Found by reading the order of calls. |
| R-d | **Memo scope.** Global level step 1 (global-namespace types + every file's `global using` facts) is memoized by `spelled` only; step 2 (the file's compilation-unit usings and aliases) is **unioned** with step 1's namespaces before the uniqueness test; the rest by `(path, block, container, spelled)`. All memos `Map`. | C# reads compilation-unit and global usings as one set (CS0104); a spelled-only memo of the union would leak one file's `using` into another. |
| R-e | C# argument JSON budget: 256 KiB per file (B4). | 500 rows x 20 args x 2,000 chars is 20 MB. |
| R-f | **Unread facts are visible.** A file whose directives are not read (B5/B6 cap, extractor throw, syntax error, `global using static`) writes `csharp_global.notRead`. The resolver counts those files plus the marker rows (`getNotIndexedFiles` with `lang = 'csharp'`); every result reaching the global level carries `global usings of N C# files not read`; a unique match stays `imported` WITH that reason. | Without it a lost `global using B;` turns an ambiguity into a NULL-reason `imported` (proof) in other files. |
| R-g | **One name rule.** `csharpAttributeName(text)` (user input, linear scanner, no regex) and `attributeNameOf(node)` (last identifier node; extractor and `csharpSymbols`) both end in `trimAttributeSuffix`. The lookup chain is `flattenChain(nameNode)`; the site container is leaf-built (L2). `spelled` is a display string only. | Comments in a name (`Ns /*c*/ .Foo`) must not create a fake qualifier; `.text` joins keep them. |
| R-h | **Dirty state is the design** (ADR C3): `metadata.csharp_resolve`, small `file_index.csharp_global` column, partial index on C# class names, path-based dependents filter, one resolve call at the end of `applyChangedFiles`. | J5 = M2 = N7: a full re-resolve on every save is O(rows). |

Required ADR work (done in this round, antoine/marine re-read): ADR C1 name rule + leaf-built chain, C3 state/freshness/dependents/unread/memo/reasons, C5 DDL, C6 caps, C8 dirty state + bench + bundle check. No other ADR. `graphit.architecture.json` unchanged (check with `graph-it check-architecture`).

## 3. Interfaces

All in `src/analyzer/callgraph/decoratorTypes.ts` (leaf of the call graph; no webview type). Additive: TS rows keep today's JSON.

```ts
export type DecoratorTarget = "class" | "method" | "property" | "accessor" | "parameter" | "other"
  | "field" | "event" | "return" | "assembly" | "module";           // +5; DECORATOR_TARGETS gains them (l.8)
export const CSHARP_ATTRIBUTE_FILE = /\.cs$/i;                       // next to DECORATOR_FILE (l.14)

export type DecoratorValue =
  | { status: "resolved"; value: string | number | boolean | null | { identifier: string } | { type: string } } // typeof(T)
  | /* array, object, unresolved variants unchanged */;
export type DecoratorArgument = (DecoratorValue | { status: "partial"; valueTruncated: true })
  & { text: string; textTruncated?: true; name?: string; nameKind?: "property" | "parameter" };
  // `Roles = "x"` -> name "Roles", nameKind "property"; `scope: 1` -> "parameter"; positional: neither.

export interface DecoratorIdentity { /* unchanged */ resolvedType?: string | null }

export interface DecoratorApplicationRow {            // l.46
  visibility: "public" | "private" | "protected" | "#" | "internal" | "protected internal" | "private protected" | null;
  lookup?: { block: number; container: string };     // C# only; absent on TS
}

export type CsharpAliasEntry = readonly [alias: string, target: string];   // entry pairs: never an object (`__proto__`)
export interface CsharpDirectiveBlock {
  ns: string; parent: number;                         // parent: -1 for block 0, else a smaller index
  usings: string[]; aliases: CsharpAliasEntry[]; unread?: "using static" | "extern alias";
}
export interface CsharpGlobalFacts { usings: string[]; aliases: CsharpAliasEntry[]; notRead?: string }
export interface CsharpDirectives { blocks: CsharpDirectiveBlock[]; global: CsharpGlobalFacts | null }
export interface FileDecorators { /* unchanged */ csharp?: CsharpDirectives }  // optional: omitted for TS/JS, no literal changes
```

`FileDecorators` literals stay valid because the field is optional (`decoratorApplications.ts:557,574,576`, `GraphExtractor.ts:546,639`, `tests/testUtils.ts:113` unchanged). Only the C# paths set it: `noDecorators` (l.546) and the `readDecorators` catch (l.639) return `csharp: { blocks: [], global: { usings: [], aliases: [], notRead: <reason> } }` for a `.cs` file.

Persisted: `file_index.csharp_directives` = JSON `blocks` (NULL when the file has no attribute); `file_index.csharp_global` = JSON `CsharpGlobalFacts` (NULL when none). Output view (`DecoratorApplicationView`, `decoratorQuery.ts:55`): same fields as TS plus `target` widened, `identity.resolvedType?`, `arguments[].name?`/`nameKind?`, `{ type }` values. `decorator` = identity name (ADR C1). `identity.spelledAs` = as written (display). `--target` stays `class | method` (Q3).

Name rule (`languages/csharpSyntax.ts`, pure):
- `trimAttributeSuffix(id, verbatim)`: drop `Attribute` unless `verbatim` or `id === "Attribute"`.
- `csharpAttributeName(text): { name: string; verbatim: boolean }`: one linear pass; skips whitespace and `/*...*/` comments; removes balanced `<...>` first (depth counter, any nesting, `Foo<System.String>`, `Ns.Foo<A.B<C>>`); then last segment of `.` and `::`; then `@`; then suffix. Used for user input and `decoratorQuery.matchesName`.
- `attributeNameOf(node): { name; verbatim; chain: Chain | null; tooLong: boolean }`: last identifier node of the `name` field (`generic_name` identifier child, `qualified_name`/`alias_qualified_name` name leaf); `chain` = `flattenChain` (null above 32 segments); `name` > 256 chars = capped + `tooLong`. Used by `csharpAttributes.ts` and `csharpSymbols.attributeNames`.
- `compilerAttributeName(name, verbatim): string | null`: for `COMPILER_ATTRIBUTES`; verbatim without the suffix is a user type: null; verbatim with the suffix: the name minus it.

`matchesName` for a `.cs` row accepts: row name equals the normalized input name; or the row name equals the input's last segment with `@` removed and the suffix kept (verbatim `[@FooAttribute]` found by `--decorator FooAttribute`); or the normalized `spelled` equals it (alias `X`). A qualified input (`Ns.Foo`, `global::Ns.Foo`) additionally requires, when `resolvedType` is set, its qualifier to end with the input's; unproved rows are kept. Alias rule (ADR C1): the resolver rewrites `identity_name` to the trimmed last segment of the alias target.

Schema 24 DDL: ADR C5 (CHECK widened to 11 targets; `resolved_type`, `lookup_block`, `lookup_container` on `decorator_applications`; `csharp_directives`, `csharp_global` on `file_index`; partial index `idx_nodes_csharp_class`). `CURRENT_SCHEMA_VERSION = 24` with the C5 comment. A version-23 cache fails `matchesSchemaReference` and is rebuilt for every language once (CHANGELOG line "first run after upgrading re-indexes").

## 4. Change map (line numbers on main fb8d5e21; re-grep by symbol)

**Lucas (analyzer)**

| # | Place | Change |
|---|---|---|
| L1 | `decoratorTypes.ts:5,8,14,18,28,46,84` | types of section 3 |
| L2 | new `callgraph/csharpAttributes.ts` (pure, no I/O, no vscode) | `extractCsharpAttributes(root, source, opts): { decorators: FileDecorators }`. One row per `attribute` node in source order, **stop at the 501st** (B2, no work past it); `global_attribute` = `assembly`/`module`. Owner/target table ADR C2; an owner inside an ERROR node = `other`, NULL declaration, file flagged `syntax error at line N`, every attribute found is kept. Name from `attributeNameOf`. **Site container leaf-built**: `nearestScope` per enclosing declaration + `namespaceName` (leaf-based), file-scoped namespace by `fileScopedOf`; name node span <= 4,096 bytes before `.text`; container <= 1,024 chars and 64 segments, over = row `unresolved`, `attribute site nested too deep`. Inactive-`#if` skip through `inactiveTest` (only when the source contains `#if`); an attribute skipped in a file holding `preproc_define`/`preproc_undef` sets the file reason `attribute in inactive #if branch not listed` (a syntax error reason wins). Arg budget B4, `syntaxError` as `decoratorApplications.ts:543` worded `attributes`. Export from `decoratorApplications.ts:25-29,65,70,91`: `MAX_ARGUMENTS`, `MAX_ARGUMENT_TEXT`, `MAX_VALUE_NODES`, `MAX_VALUE_DEPTH`, `MAX_LEAF_TEXT`, `capString`, `boundedText`, `ValueBudget`. Value builder (ADR C4) in `csharpAttributeValues.ts` (< 600 lines). |
| L3 | new `callgraph/csharpAttributeFacts.ts` | `usingFacts(root, ...)`: blocks (parent < index), aliases as entries, `global using` -> `CsharpGlobalFacts`, `using static` -> block `unread` (global: `notRead: "using static"`), `extern alias` -> `unread`; file-scoped rule (`fileScopedOf`, `csharpSyntax.ts:181`); stops at the 257th directive; span check before `.text`; caps B5/B6/B8 write `notRead` and no blocks. Also `readDirectives(json, lengthChars): CsharpDirectives \| null` and `readGlobalFacts(json)`: the B15 checks, used by the resolver. |
| L4 | `qualifiedCalls.ts:107,119,204` | per-tree using-node cache keyed on `root.tree` (R-a2); export `csharpUsingNodes(root)`; `csharpUsingAliases` behaviour unchanged (A9.6 suite + C# call-graph edge-count parity Serilog main vs branch). `csharpContainer` unchanged. |
| L5 | `GraphExtractor.ts:44,545,546,612,625,639` | `listsDecorators` also `lang === "csharp" && CSHARP_ATTRIBUTE_FILE.test(path)`; `noDecorators` and the `readDecorators` catch carry the `notRead` facts for C# (section 3); `readDecorators` branches to `extractCsharpAttributes` inside the same `try/catch` (nodes/edges kept). TS path untouched. |
| L6 | new `callgraph/csharpAttributeIdentity.ts` (pure lookup, ADR C3 order and table, memo R-d, `Map`s only) + `csharpAttributeResolve.ts` (`resolveCsharpAttributeIdentitiesInDb(db)`) | State read/write of `metadata.csharp_resolve` (ADR C3); candidate classes by one indexed `SELECT name, owner, path FROM nodes WHERE lang='csharp' AND type='class' AND name IN (?,?)` per distinct name (memoized for the pass); `csharp_global` of the files that have it; blocks of the files whose rows are resolved only; per-row try/catch -> `identity could not be resolved`; reasons composed from the fixed vocabulary (E6); `identity_name` rewritten for alias results; UPDATE prepared, chunked `IN`, changed rows only; ambiguity names first 5, each capped 256; deterministic binary order. |
| L7 | `CallGraphIndexer.ts:125,130,183,262` (+ comment l.255), `:401-466` (`indexFile`/`writeFile`: INSERT gets `csharp_directives`, `csharp_global`; state update before the old rows are replaced: class-set digest and old `csharp_global` compared), `:544` (`writeDecorators`: `resolved_type`, `lookup_*`, `specifier` and `via` NULL for C# except `via` = file of a `global using` hit), `:570` (`markNotIndexed`) and `:659` (`invalidateFile`) set `all` for a `.cs` with class nodes or `csharp_global`, `:594-640` (`getDecoratorDependentFiles`: **all three** queries get `AND path NOT LIKE '%.cs'`, incl. `rowsReadingBarrels` and `rowsNamingCreatedFiles`), `:717` (`resolveExternalEdges`: first statement delegates to L6, before the `before === 0` return at l.727) | schema 24, DDL comment `parse_error` "TS/JS and C#" (l.130). |
| L8 | `languages/csharpLimits.ts` (after l.19) | `MAX_CSHARP_USINGS_PER_FILE = 256`, `MAX_CSHARP_NAMESPACE_BLOCKS = 64`, `MAX_CSHARP_GLOBAL_USINGS = 2000` (new, comment: not `MAX_CSHARP_IMPORTS`, the signature path's per-file count), `MAX_CSHARP_ATTRIBUTE_ARG_BYTES = 262_144`, `MAX_CSHARP_USING_CHARS = 256`, `MAX_CSHARP_USING_SPAN = 1024`, `MAX_CSHARP_NAME_SPAN = 4096`, `MAX_CSHARP_CONTAINER_CHARS = 1024`, `MAX_CSHARP_DIRECTIVES_BYTES = 163_840`; attributes per file re-use `MAX_DECORATORS_PER_FILE`. |
| L9 | `decoratorQuery.ts:14,122-160 (ROW_COLUMNS, toStoredRow), :212 (readScope), :354 matchesName, :370 isListed, :381 unsupportedCounts, :413 skippedFiles, :455 value view, :496 view builder, :563-590 emptyResultError` | **Light read**: `readScope` selects every column but `arguments` (plus `rowid`) for filter, count and summary; `arguments` are loaded for the rows of the page only (prepared, chunked `IN (rowid...)`) before the view builder. Reads of the 3 new columns: strings never truncated, an input over its cap = row `unresolved` `using directives unreadable; rebuild the index`; JSON shape-checked in try/catch. `matchesName` per section 3. `isListed`: every target for `.cs`, `class`/`method` for TS. `emptyResultError`/`skippedFiles` count `DECORATOR_FILE` or `CSHARP_ATTRIBUTE_FILE`; message adds `(searched as "X")` when the normalized name differs from the input; **every variant (decorator, module, target) appends `, M files incomplete (see incompleteFiles)` when M > 0 files of the scope have a parse reason.** View-time composition for C# rows with `via`: `; global using in "<relative path>"` (`toWorkspaceRelativePath`, outside the root `[external:<basename>]`). `escapeInvisible` on `resolvedType`, `reason`, `spelledAs`, the `(searched as ...)` text and every composed string. |
| L10 | `decoratorCheck.ts:40,373,377` | C7: after `loadScope`, any `.cs` file in scope (indexed, marker rows included) throws the ADR C7 message. |
| L11 | `languages/csharpSymbols.ts:73-79` | `attributeNames` uses `attributeNameOf` + `compilerAttributeName` (section 8). |

**Marco (MCP)**: `mcp/types.ts:841-866` (descriptions of `decorator`, `module`, `scope`, `target`: C# wording), `mcp/toolDescriptions.ts:387-399` (RETURNS: targets, `resolvedType`, `name`/`nameKind`; LIMITS: ADR C8 limit list, the `project scope not checked` reason, `obj/`/`bin/` line, C7 error; `mcp` and `lm` variants, then `npm run sync:tool-descriptions`), `mcp/markdownViews.ts:651` (`decoratorArguments`: `name = value`), `mcp/tools/decorators.ts` unchanged (verify), `tests/mcp/decorators.test.ts`, `callgraph.decorators.test.ts`.

**Kevin (CLI, LM tool, extension service, E2E)**: `extension/services/CallGraphViewService.ts` end of `applyChangedFiles` (l.846-871): `if (changed.length > 0) indexer.resolveExternalEdges();` after `reindexImporters` (the sixth freshness path; the other five sites already call it); `cli/commandSpec.ts`, `cli/commandHelp.ts` (C# listed, name rule, C7 error; help-vs-declaration test exists), `cli/commands/decoratorsReport.ts:39,45` (`resolvedType` after identity; `name = value`; target words), `extension/services/LmToolsService.ts:206` (verify `resolvedType`, `name` and the reason are escaped and path-free; LM markdown `code()` around `resolvedType` and `name`), `:1711-1740` unchanged, `tests/extension/services/LmToolsService.decorators.test.ts`, `tests/vscode-e2e/suite/lmTools.test.ts` (new case beside l.243 on `tests/vscode-e2e/fixtures/csharpAttributes.fixture.ts`), `tests/cli/decorators.e2e.test.ts`.

**Leo (docs)**: `docs/decorators.md`, `docs/CLI.md`, `docs/ai-integrations.md`, `README.md` (language list only if present, <= 220 lines), `CHANGELOG.md` (C# listed; re-index once; named-argument/`{type}` additions; target values added; ADR wording `rebuild the index`).

## 5. Error contract per surface

Same messages on CLI, MCP, LM tool (only option names differ via `QueryStyle`). CLI exit codes: `GENERAL_ERROR` 1 for query errors, `UNSUPPORTED_FORMAT` 4, `SECURITY_VIOLATION` 5 for a scope outside the workspace (existing, `decoratorQuery.ts:61`). Every string from the database or the source is `escapeInvisible`d at view time; no absolute path appears in any message or stored reason.

| # | Situation | Result |
|---|---|---|
| E1 | C# workspace, no attribute | `No decorator application found in the workspace (N files indexed, M with parse errors).` N includes `.cs`. Tool error / exit 1 / LM error. |
| E2 | `--decorator Name` no match | existing "No application of decorator ... Closest names found: ... Next: ..." plus `(searched "Authorize")` when normalization changed the input, plus `, M files incomplete (see incompleteFiles)` when M > 0 in scope (all variants). |
| E3 | `--decorator X --target property` / `--target bogus` | schema error listing `class, method` (unchanged, Q3). |
| E4 | `.cs` with a cap or syntax error | rows kept as far as read; file in `incompleteFiles` with reason (`syntax error at line N`, `more than 500 attributes; first 500 listed`, `argument values over 256 KB; later arguments not listed`, `decorators not extracted`, `attribute in inactive #if branch not listed`); never counted complete. |
| E5 | `.cs` over 1 MiB, nesting > 1000, captures > 100k, unreadable | marker row: `notIndexedFiles` with the existing fixed reason (R-c). |
| E6 | identity not provable | row listed; `identity.kind` `global` / `imported` / `unresolved`. **Fixed reason vocabulary only**: `identity not resolved yet`, `project scope not checked`, `declared in N files; project scope not checked`, `found through "global using <ns>"; project scope not checked` (+ view-time `; global using in "<rel>"`), `ambiguous between "<a>" and "<b>"`, `global usings of N C# files not read`, `using static not read`, `extern alias not read`, the B5-B9/B16 cap texts, `attribute site nested too deep`, `attribute name too long`, `using directives unreadable; rebuild the index`, `identity could not be resolved`. `<ns>` and names are source text <= 256 chars. No raw error text, none of the substrings `classifyError` sniffs. |
| E7 | `--require` with a scope holding any `.cs` | exit 1 / tool error / LM error: `The decorator check does not read C# files yet (N in <scope>); narrow --scope to TS/JS files, or list C# attributes without --require.` |
| E8 | corrupt or foreign cache (bad JSON, > 160 KiB, `parent` cycle or forward, > 64 blocks, `lookup_block` out of range, non-string `resolved_type`, over-cap container) | the row `unresolved`, `using directives unreadable; rebuild the index`; no throw, no hang; the rest of the query answers. |

## 6. Work bounds, one per input class, each with its test

| # | Input | Bound | On hit | Test |
|---|---|---|---|---|
| B1 | Source bytes | 1 MiB (R-c) | marker row (E5) | ASCII 1 MiB + 1 `.cs`: in `notIndexedFiles`; 1 MiB exact: indexed |
| B2 | Attributes/file | 500, loop stops at the 501st | first 500, `more than 500 attributes; first 500 listed` | 501 and 5,000 attributes: 500 rows, reason, `incompleteFiles` |
| B3 | Arguments | 20/attribute, 256 nodes, depth 8, 2,000 leaf chars, 500 text chars | `argumentsTruncated`/`capped` as TS | 21 args; array depth 9; 10,000-char string |
| B4 | Argument JSON bytes/file | 256 KiB, counted on push | later rows `arguments: []`, `argumentsTruncated`, real `argumentCount`, `capped`; reason `argument values over 256 KB; later arguments not listed` | 500 attributes x 20 args x 400 chars: first rows full, total <= 256 KiB + one row |
| B5 | Usings + aliases/file (all blocks, `global using` included) | 256, stop at the 257th; span <= 1,024 bytes, text <= 256 chars | `notRead` marker; rows `unresolved`: `more than 256 using directives; identity not resolved` | 256 ok, 257 cap, a 257-char using cap, a 2,000-byte using with comments cap before `.text` (spy) |
| B6 | Namespace blocks/file | 64 | same, `more than 64 namespace blocks` | 64 nested+sequential ok, 65 cap |
| B7 | Distinct `global using` facts, workspace | 2,000 (`MAX_CSHARP_GLOBAL_USINGS`) | rows reaching the global level `unresolved`: `more than 2000 global usings` | 2,001 over 30 files; rows matching before the global level stay resolved |
| B8 | Facts JSON bytes/file | <= 160 KiB by B5/B6 and the namespace name cap (counted) | none reachable | 256 x 256-char usings + 64 x 1,024-char ns serialize under 160 KiB (assert) |
| B9 | Attribute name | name 256 chars; chain <= 32 segments | name capped, identity `unresolved`: `attribute name too long`; the row still names the last identifier | 100-segment name: no stack overflow, `--decorator Foo` finds it; 33-segment name too |
| B10 | Resolution per pass | ADR C3 state: clean = one metadata read; partial = pending files' rows; full only on class-set or `csharp_global` change; memo R-d | changed rows only | 20,000 rows over 20,000 distinct names: < 1 s, memo hits asserted; second pass writes 0 rows (spy); a save changing neither class set nor global facts reads only that file's rows (spy on SELECT); a class added or a `global using` edited re-resolves all; absent/corrupt `csharp_resolve` = full once, then clean |
| B11 | Node arrays of the walk | by B1 (<= ~350k tiny lists) | - | 1 MiB of `[A]` lines: extra RSS < 100 MB, < 1 s; over it: windowed `descendantsOfType` (lucas decides, measured in PR) |
| B12 | `.parent` reads | <= 500 per file (`parentOf`) | - | 500 owners at AST depth ~990, each under an `#if` chain (<= 128): < 1 s and within noise of the control without the chain |
| B13 | Page bytes | 256 KB (`PAGE_BYTE_BUDGET`) | `nextOffset` | 100 rows with 500-char arguments cut at the page |
| B14 | Captures, AST depth | unchanged (no new capture) | existing throws | attribute-heavy file adds 0 captures |
| B15 | Facts read back | `csharp_directives` <= 160 KiB (length checked in SQL before the value is read), <= 64 blocks, `parent` < own index (block 0 -1), usings + aliases <= 256, each string <= 256; same for `csharp_global` | file unreadable (E8) | `parent` cycle (resolver returns, no hang), forward parent, 65 blocks, 1 MB JSON (not parsed: spy), 257 usings |
| B16 | Site container, namespace names | 1,024 chars, 64 segments; name node span 4,096 bytes | row `unresolved`: `attribute site nested too deep`; **never truncated** | 70-level nesting; a 2,000-char namespace; `namespace A /*x*/ .B { class C { class FooAttribute {} [Foo] void M(){} } }` resolves `local` |
| B17 | Query memory | rows loaded light; `arguments` for the page only | - | N files at the B4 cap: RSS grows with the page size, not N (measured, 2 sizes of N) |
| B18 | Existing using walk | unchanged | - | file with 110k duplicated usings: extraction time and RSS equal to main within noise (`csharpUsingAliases` cost is the existing out-of-scope item; #924 must not worsen it) |

## 7. Implicit forms: every tolerance that can conclude "no attribute"

Fixture `tests/fixtures/csharp-attributes/` (+ `.csproj`), unit test on the extractor and on the DB (`CallGraphIndexer.decorators`-style), and for each a `--decorator <query>` hit. Expected row fields in the test, not only a count.

| # | Form | Expectation |
|---|---|---|
| IF1 | `[Authorize]` and `[AuthorizeAttribute]` | both name `Authorize`; `--decorator Authorize` and `AuthorizeAttribute` return both |
| IF2 | `[A, B]` | 2 rows, distinct columns |
| IF3 | `[A][B]` and stacked lists on lines | 1 row each, source order |
| IF4 | targets `return:` `assembly:` `module:` `param:` `field:` `property:` `method:` `type:` `event:` `typevar:` | one test per target; misplaced target and `typevar:` give `other` |
| IF5 | `using X = Ns.FooAttribute;` then `[X]` | `imported`, `module_is_package` 1, `resolvedType` `Ns.FooAttribute`, name `Foo`, spelled `X`; `--decorator Foo` and `--decorator X` both find it (also through a `global using X = ...` in another file) |
| IF6 | `global using` (plain and alias) in another file | resolved through it, reason `found through "global using ..."; project scope not checked`, view adds the relative file path (never absolute) |
| IF7 | `[Foo<int>]`, `[Foo<System.String>]`, `[Ns.Foo<A.B<C>>]`, `[Foo<int /*c*/>]` | name `Foo`, spelled as written; `csharpAttributeName` and `attributeNameOf` agree on all |
| IF8 | `[Ns.Foo]`, `[global::Ns.Foo]` | name `Foo`; `global::` reads the global namespace only; `--decorator Ns.Foo` does not list `Other.Foo` (resolvedType qualifier test) |
| IF9 | `[@Foo]`, `[@FooAttribute]` | `[@Foo]` name `Foo` (type `Foo` only); `[@FooAttribute]` name `FooAttribute`; `--decorator FooAttribute` finds the second and every `Foo` row; `--decorator @FooAttribute` only the second |
| IF10 | file-scoped `namespace A;` with usings after it; usings before it | usings after in the file-scoped block; usings before in block 0 |
| IF11 | `namespace A { using B; namespace C { } }` | innermost block lookup |
| IF12 | `[A, \n#if X\n B, \n#endif\n C]`, `#elif` chain, `#if !DEBUG`, `#else` | whole-line `#if`/`#else` around attribute lines: inactive attribute not listed, others kept, active `#else` listed. A directive inside one attribute list (`[A,` / `#if X` / `B,` / `#endif` / `C]`) is a tree-sitter-c-sharp syntax error: only the first attribute is listed and the file is in `incompleteFiles` (`syntax error at line N`); known parser limit, pinned by a test (QA 2026-12-15) |
| IF13 | owners: record primary parameter, lambda, local function, accessor, enum member, type parameter, delegate, indexer, operator, event, interface member | ADR C2 target and declaration per owner |
| IF14 | `[A()]` vs `[A]` | `call` true vs false |
| IF15 | named `Roles = "x"`, `scope: 1`, `typeof(X)`, `nameof(A.B)`, `new[]{..}`, `[1, 2]` | ADR C4 values |
| IF16 | attribute class literally named `Attribute`; `[Attribute]` | name `Attribute` |
| IF17 | partial type in 2 files | `declared in 2 files; project scope not checked` |
| IF18 | both `Foo` and `FooAttribute` declared | `unresolved: ambiguous between ...` |
| IF19 | nested type with same-named attribute class | enclosing-type step wins |
| IF20 | syntax error in file | partial, rows before kept, `syntax error at line N`, `incompleteFiles`; an attribute after the error is kept; an owner inside the ERROR node = `other`, NULL declaration, file flagged |
| IF21 | non-ASCII names, CRLF, BOM | columns 1-based, names intact |
| IF22 | `[assembly: A, B]`, `[module: M]`, in `AssemblyInfo.cs` after usings | NULL declaration; 2 rows |
| IF23 | `[Lib::Foo]` with `extern alias Lib;` | name `Foo`, `global`, reason `extern alias not read` |
| IF24 | `using M = Ns; [M.Foo]` | alias as first segment: resolved in `Ns` |
| IF25 | `using static Ns.Holder;` and `global using static ...` (another file) | no match: `global` + `using static not read`; the other file counts as unread (`global usings of N C# files not read` on global-level results) (superseded by §16 R2-14 for `using static`) |
| IF26 | `#define X` + `#if X [A] #endif`, no other branch | `A` not listed; file in `incompleteFiles` `attribute in inactive #if branch not listed`; same file without `#define`: not flagged |
| IF27 | whitespace and comments inside a name: `[Ns /*c*/ .Foo]`, `[Ns . Foo]` | name `Foo`; no fake qualifier `Ns/*c*/` |
| IF28 | class declared inside an inactive `#if` branch | still counts as declared (LIMITS line); test names it |
| IF29 | `using __proto__ = Ns.FooAttribute; [__proto__]`; `[constructor]`, `[toString]`, `[valueOf]` with and without aliases | resolved by own entries only; no inherited property hit; no throw |
| IF30 | file 1 has `using X;`, file 2 has none; `[Foo]` in both (Foo in `X`) | file 1 `imported`, file 2 `global` (no leak through the memo) |
| IF31 | `Foo` via compilation-unit `using A;` and `global using B;` (both declare `Foo`) | `unresolved: ambiguous between "A.Foo" and "B.Foo"` |
| IF32 | 257 usings including `global using B;`, `[Foo]` elsewhere with `Foo` in `B` | no NULL-reason `imported`: `global`/`imported` carries `global usings of 1 C# files not read` |
| IF33 | `A.Foo` via `global using A;`, `B.Foo` via a global using lost to the cap | no NULL-reason `imported` row (carries the unread reason) |
| IF34 | edit one `.cs` through `ensureFreshForQuery` (unit) and the LM tool (E2E) | the row resolves in the same call (no `identity not resolved yet`) |
| IF35 | global using edited / class added in file 1 | rows of file 2 re-resolved (full pass); a save of file 3 with no such change re-resolves only file 3's rows |
| IF36 | two projects (`.csproj`) with the same type | `imported` rows all carry `project scope not checked` (the #925 note) |

## 8. AC4 boundary

Every attribute is a row, including the `COMPILER_ATTRIBUTES` set (`csharpSymbols.ts:82`). Nothing in #924 imports into or reads from `csharpSymbols.ts` except the name rule. `attributeNames` returns `{ name, verbatim }`; the set is tested with `compilerAttributeName`. Tests (`csharpSymbols` suite): an `[Obsolete]` method stays a dead-code candidate; `[global::Obsolete]`, `[ObsoleteAttribute]`, `[@ObsoleteAttribute]` read as the compiler attribute (candidate); **`[@Obsolete]` is a user type: stays decorated**; `[Foo<int>]` reads as `Foo` (framework: not a candidate); `[Obsolete][Fact]` is decorated; same file listed by `find_decorators` with `[Obsolete]` rows. `isUsageUnverifiable` and graph dimming unchanged.

## 9. Test plan

1. **Unit (vitest, success + edge + failure)**: sections 6 and 7; owner table (one per ADR C2 row); resolution table (one per ADR C3 row); schema: v23 cache rebuilt, CHECK accepts 11 targets and rejects `bogus`, both file_index columns round trip, `getDecoratorDependentFiles` ignores `.cs` rows on all three queries (a capped C# row with no facts included: pinned); query: `isListed`, `matchesName` (qualified, verbatim, alias), `skippedFiles`, E1-E8, `emptyResultError` incomplete suffix (syntax-error file holding the searched attribute, decorator/module/target variants); check refusal E7 (mixed TS+C# scope, C#-only scope); **mixed TS+C# scope**: same counts, identities and `total` as TS-only plus C#-only; **TS output proof**: exact-JSON golden of one TS row before/after (same keys), schema 23 -> 24 rebuild on the TS bench corpus; TS regression suites (`decorator*.test.ts`, A9.6) green. Corrupt cache E8: truncated JSON, `lookup_block` 99, `resolved_type` 5, parent cycle. Output escaping (N10): one test per field (`resolvedType`, `reason`, `spelledAs`, `(searched as ...)`, ambiguous names, alias target) on CLI text, MCP JSON + TOON, LM markdown with a U+200D identifier, a U+202E argument value and an alias target with ZWJ.
2. **Contract**: `tests/cli` table-driven rows for `decorators` plus a C# row; MCP/CLI/LM parity test on one fixture (same `total`, same rows, same relative path in the reason); `sync:tool-descriptions -- --check`; help-vs-declaration test.
3. **VS Code E2E** (kevin): `lmTools.test.ts` case on `csharpAttributes.fixture.ts`: `find_decorators` lists `[Authorize]`, `[return: ...]`, `[assembly: ...]`; a step that edits a `.cs` and re-asks (resolved identity: IF34); one failure case (`--require` on `.cs` scope refused; unknown name gives closest). Targeted suite of `npm run test:vscode`.
4. **Black-box (kevin) on CleanArchitecture** (public, fresh clone, `.cs` count must read 110 of which 2 templates), `node dist/graph-it.js decorators --workspace <clone>`, cold (delete `.graph-it/cache`) then warm, times pasted:
   - success: no option, `--decorator Authorize` vs `AuthorizeAttribute` (same count), `--scope <dir>`, `--module <ns or file>`, `--limit 5` then `--offset`, `--format json|toon|markdown`.
   - failure: `--decorator Nope` (closest), `--scope nope/**`, `--scope ../..` (exit 5), `--target property` and `--target bogus`, `--format xml` (exit 4), `--decorater`, `--module X` without `--decorator`, `--limit 0`, `--require Authorize --scope src --target method` (E7, exit 1).
   - MCP: same calls through a stdio client (harness of `tests/mcp/contract.e2e.test.ts`) on the clone; same totals as the CLI.
   - Oracle: a throwaway probe (shipped `tree-sitter-c-sharp` wasm) counts `attribute` nodes per file; rows = AST attributes - inactive `#if` - capped, per file, no diff.
5. **Corpus counts** (fresh clones; serilog 823 `.cs`, CleanArchitecture 110, the private corpus cloned from the path in the handoff, its name never written in a repo file): per corpus rows, rows by `target`, by `identity.kind`, **`unresolved` by reason (expect 0 for the B5-B9/B15/B16 reasons on serilog and CleanArchitecture)**, rows `capped`, files in `incompleteFiles`/`notIndexedFiles`, wall time cold and warm; a built tree vs a fresh clone count (obj/bin). An `unresolved` row with no reason or a file in no list is a defect.

## 10. Bench plan (`scripts/bench-e2e.mjs --no-vscode`, main vs branch interleaved, >= 5 runs, median)

Add one timed metric `find_decorators` (whole scope, warm) to the script for every corpus it runs. Corpora: `csharp` (serilog, required), `csharp-generated` (stress: 50k lines, ~20k attributes, 5k usings, `[Attribute]` lines added to `generateCsharpCorpus`; also `--files 10000`, ~100k rows), `typescript` (control; hand-back reports its first-run cold time after the schema bump), `java` and `vue` (shared `readDecorators` path).

One threshold per corpus (J6): cold C# index/call graph **<= +3 % on serilog** (ADR C8) and **<= +10 % only on `csharp-generated`**, both reported; warm and TS/JS/java/vue within noise; RSS <= +10 %; DB size <= +5 %; stress file < 1 s and < 100 MB extra; **`resolveCsharpAttributeIdentities` warm save of one `.cs` <= 50 ms on CleanArchitecture and on `csharp-generated --files 10000`** (dirty state, ADR C3 and C8: this is the design, no fallback); a class-added / `global using` edit full re-resolve time recorded on the same corpus (above 2 s: stop and tell antoine); `find_decorators` warm on serilog < 500 ms (record the baseline).

**Accepted stress miss (human decision 2026-12-14, option a).** `csharp-generated` (10 attributes per class, denser than real code) exceeds its limits on `callGraph.cold`: +29 % at 2.5k files, +35 % at 10k files (12.6 s -> 17.0 s); RSS +29 %; DB +32 % (~500 B per row). Cost on 2.5k files: `writeDecorators` 361 ms, extraction 289 ms, identity resolution 186 ms; a multi-row INSERT gave no gain, a real fix needs a slimmer row design. Real corpora pass (serilog `callGraph.cold` +4.2 %, DB +3.8 %, `find_decorators` warm 451 ms; TS, Java and Vue flat), so the miss is accepted as stress-only and recorded in the CHANGELOG.

## 11. Developer hand-back (in this order)

`aidd-gate-check`; `graph-it check-architecture` 0 violations, 0 unmatched, no `configWarnings`; after `npm run build`, `dist/webview.js` and `dist/callgraph.js` contain no `decoratorTypes`/`qualifiedCalls` symbols; `graph-it review-pr --base main` vs `--fail-on-risk high`; targeted tests then `npm run lint`, `npm run check:types`, `npm run build` (before any push); `npm run aidd:prepush -- --only review,coverage,sonar,windows,bidi` green (S3776 <= 15: the owner table and value builder go in small tables/functions; no `await` in loops); touched files >= 80 % coverage; `npm run sync:tool-descriptions -- --check`; C# call-graph edge-count parity Serilog main vs branch; sections 9.3-9.5 and 10 pasted in the PR *User-facing check*; `package:verify` (no new asset, `csharp.scm` unchanged); CHANGELOG line (re-index once). A guard kept or removed is read in the code, not remembered (`COMPILER_ATTRIBUTES`, `isUsageUnverifiable`).

## 12. Estimate

**L, ~9 days.** Reason: a new extractor with a 12-row owner table, a value builder, a schema bump touching every language's cache, a database-side identity resolver with a dirty state, an 8-row lookup table and 18 bounds, read-side validation of untrusted cache JSON, plus 4 surfaces, one extension-service change and an LM E2E. Lucas ~5 d (L2-L7, L10, light read L9), marco 0.5 d, kevin 1.5 d, leo 0.5 d, bench and black-box ~1 d. Risk: B11 stress and the 10,000-file warm-save budget (no fallback: the dirty state is already the design; a miss means a bug in its invalidation).

## 13. Open questions for the human (reviewers' recommendations applied; GATE-5 2026-12-14: Q1-Q5 accepted as recommended)

| # | Question | Recommendation |
|---|---|---|
| Q1 | `[Authorize]` under a plain `using Microsoft.AspNetCore.Authorization;` is `global`, `resolvedType` NULL. Accept? | Accept. No assembly metadata exists; claiming a type would be a guess. `--decorator Authorize` still finds it. #925 reads `global` as a candidate. |
| Q2 | No project scope (#898): global usings of every project apply. Accept? | Accept, **and every `imported` row for a workspace type carries the reason `project scope not checked`** (also `declared in N files; ...` and the global-using reason); stated in help, docs, tool description. **Note for #925:** a NULL-reason `imported` row never exists, so the check must never take an `imported` C# row as proof of a match across `.csproj`. Fixing scope needs project ownership in the 5 indexing pipelines (a design, not a tweak). |
| Q3 | `--target` keeps `class` or `method`. Widen to 11 values? | Keep. Widening changes the MCP schema, `validateCheck` and TS semantics for a filter nobody asked for; every row stays reachable by `--decorator`, `--scope` and the `target` field. +0.3 d if wanted. |
| Q4 | `--require` refuses any scope holding a `.cs` (E7) until #925. Accept? | Accept. #868 is unreleased (1.27.0) and #925 is the next ticket of the same milestone; the alternative is a silent partial check. |
| Q5 | Attributes in an inactive `#if` branch are not listed. Accept? | Accept, in LIMITS. **Plus the flag**: a file with `#define`/`#undef` that skipped one attribute is in `incompleteFiles` (`attribute in inactive #if branch not listed`); files without `#define` stay quiet (Serilog-style libraries). |

## 14. Changes since the handoff

| Item | Where |
|---|---|
| Conflict (a) captures vs walk | R-a, R-a2, L2-L4 |
| Conflict (b) using bound | R-b, B5, B8 |
| Source bound 2 MB vs 1 MiB | R-c, B1 |
| Argument JSON bytes | R-e, B4 |
| Global memo | R-d, B7, B10 |
| Q1-Q5 | 13 |

## 15. Round 1 closure (GATE-5 correction; every finding is closed by a decision, a place and a test)

Tests live in `tests/analyzer/callgraph/` unless a path is given; names are the `it(...)` titles to write.

| ID | Decision | Section / code | Test |
|---|---|---|---|
| J1 | Strip balanced `<...>` first, then segment, `@`, suffix; node-based twin for the extractor and `csharpSymbols` | 3 name rule, R-g, L11 | `name rule: Foo<System.String>, Ns.Foo<A.B<C>> read Foo` (IF7), `csharpAttributeName and attributeNameOf agree` |
| J2 | Verbatim reversed: `[@Obsolete]` user type (decorated), `[@ObsoleteAttribute]` compiler (candidate) | 8, ADR C1 | `csharpSymbols: [@Obsolete] stays decorated`, `[@ObsoleteAttribute] is a candidate` |
| J3 | Alias result rewrites `identity_name` to the target name; `matchesName` also compares normalized `spelled` | 3, ADR C1 alias rule, L6, IF5 | `alias X to Ns.FooAttribute: --decorator Foo and --decorator X find it` |
| J4 | `emptyResultError` appends the incomplete-file count in all variants | L9, E2 | `empty result names incomplete files (decorator, module, target variants)` with a syntax-error file holding the attribute |
| J5, M2, N7 | Dirty state (`metadata.csharp_resolve`), pending paths, small `csharp_global` column, partial index, no early `return` before the existing ones | R-h, ADR C3/C8, L6, L7, B10, 10 | `B10 clean pass reads one key`, `save without class/global change reads only its rows (spy)`, `class added re-resolves all`, `20,000 distinct names < 1 s`, bench `--files 10000` <= 50 ms; `resolver runs when no @@external stub exists (cycles recomputed)` |
| J6 | One threshold per corpus: 3 % serilog, 10 % only csharp-generated, both reported | 10, ADR C8 | bench report |
| J-R-c | Anchor `GraphExtractor.ts:542` | R-c | none (doc) |
| J-L2 | Exports of `decoratorApplications.ts` listed | L2 | `tsc` + TS suites unchanged |
| J-L5 | `csharp?` optional; the literal sites named, none changes | 3, L5 | `TS row golden: exact JSON before/after` |
| J-B7 | New `MAX_CSHARP_GLOBAL_USINGS`, not `MAX_CSHARP_IMPORTS` | L8, B7 | `B7 2,001 global usings cap` |
| J-DDL | `file_index.parse_error` comment "TS/JS and C#" | L7, ADR C5 | schema reference test |
| J-IF | Extern alias, `using M = Ns`, usings before file-scoped namespace, `using static`, `#define` flag, `#elif`/`#if !DEBUG`, comments in names, `typevar:`, inactive-branch classes | IF4, IF10, IF12, IF23-IF28 | the IF rows |
| J-IF20 | All rows found kept; owner in ERROR = `other`, NULL declaration, flagged | L2, IF20 | `attribute after the error is kept; owner in error node is other` |
| J-mA | Qualified input filters on the `resolvedType` qualifier (unproved rows kept) | 3, L9, IF8 | `--decorator A.Foo does not list B.Foo` |
| J-mB | Verbatim row found by un-trimmed input | 3, IF9 | `--decorator FooAttribute finds [@FooAttribute]` |
| J-TS | TS golden + schema rebuild + cold time on the TS corpus | 9.1, 10, 11 | `TS row golden`, `v23 cache rebuilt on TS corpus` |
| J-corpus | `unresolved` per reason, 0 for caps on serilog/CleanArchitecture; B11/B12 stop at the 501st; mixed TS+C# scope | 9.1, 9.5, B2, B12 | corpus report, `mixed TS+C# scope totals` |
| J-est/Q | ~9 d, L; Q1-Q5 | 12, 13 | - |
| M1 | `applyChangedFiles` ends with `resolveExternalEdges()` when `changed.length > 0` (covers `ensureFreshForQuery`, fixes stale `@@qualified:` stubs of `LmCsharpTools`) | 4 (kevin), ADR C3 six paths, IF34 | `tests/extension/services/CallGraphViewService...: ensureFreshForQuery resolves a changed .cs`; lmTools E2E edit-and-ask step |
| M-C1 | Cache keyed on `root.tree`, output identical, A9.6 + edge-count parity | R-a2, L4, 11 | `csharpUsingAliases output identical`, A9.6, parity report |
| M-C3 | Path filter `NOT LIKE '%.cs'` on all three queries, C# `specifier`/`via` NULL, capped rows pinned | L7, ADR C3 Dependents | `dependents ignore .cs rows (3 queries, capped row with no facts)` |
| M-C8 | `check-architecture` on the branch; no `decoratorTypes`/`qualifiedCalls` in `dist/webview.js`/`callgraph.js` | 11, ADR C8 | hand-back greps |
| M-obj | LIMITS line; built-tree vs fresh-clone counts | 4 marco, 9.5, ADR C8 limits | corpus report |
| N1 | `csharp_global.notRead` + count; reason on every global-level result; unique match stays `imported` with reason | R-f, E6, ADR C3 | IF32, IF33 |
| N2 | Memo scope: spelled-only for global types + global facts; file union before uniqueness | R-d, IF30, IF31 | `no leak of compilation-unit usings across files`, `ambiguous between A.Foo and B.Foo` |
| N3 | Leaf-built container/chain; span check; caps never truncate; read = unreadable | L2, B16, ADR C1/C6 | B16 tests incl. `namespace A /*x*/ .B ...` resolves local |
| N4 | `readDirectives`/`readGlobalFacts` validation, SQL length check | L3, B15, E8 | B15 tests (cycle, forward parent, 65 blocks, 1 MB JSON not parsed) |
| N5 | Alias entry pairs, `Map`s, per-row try/catch fixed reason | 3, L6, IF29 | IF29, `a throwing row does not abort resolveExternalEdges` |
| N6 | Declaring file in `via`, reason composed at view time, relative or `[external:<basename>]`; ambiguous names capped | E6, L7, L9, IF6 | `reason shows a relative path on CLI, MCP, LM`; `DB reason holds no absolute path` |
| N8 | Light read, arguments for the page rows only | L9, B17 | `RSS follows page size, not file count` |
| N9 | Name from the last identifier leaf, chain from leaves; 33 segments still found | R-g, B9, IF27 | IF27, `33-segment name matches --decorator Foo` |
| N10 | `escapeInvisible` on every composed field; LM markdown `code()` | L9, 9.1 | `escapes resolvedType, reason, spelledAs, searched-as on 3 surfaces` |
| N-257 | Fact builder stops at the 257th using; span check before `.text` | R-b, B5, B18 | `B5 stops at 257th (spy)`, `110k duplicated usings = main` |
| N-B12 | 500 owners at depth ~990 under an `#if` chain | B12 | `B12 depth/#if control` |
| N-UPD | Prepared UPDATE, chunked `IN` | L6 | `resolver update chunking over 5,000 rows` |
| N-ADR | `rebuild with --reindex` -> `rebuild the index` | ADR C3 table, E6 | message test on the three surfaces |
| N-925 | NULL-reason `imported` never exists; no proof across `.csproj` | 13 Q2, ADR C3 note | IF36 |

## 16. Round 2 closure (applied at GATE-5; authoritative where earlier sections differ)

| ID | Decision | Test |
|---|---|---|
| R2-1 index plan | Candidate lookup uses `INDEXED BY idx_nodes_csharp_class` with the literal terms `lang='csharp' AND type='class'` (sql.js runs no `ANALYZE`; with `name IN (...)` and no hint it picks `idx_nodes_type`, measured 7 ms per query at 100k nodes against 0.006 ms). In `all` mode, one `SELECT name, owner, path` of every C# class into a `Map` per pass replaces per-name lookups. | `EXPLAIN QUERY PLAN` names `idx_nodes_csharp_class`, on a DB seeded with many class nodes of other languages; v23 rebuild through `matchesSchemaReference`. |
| R2-2 outer guard | The whole resolver step is wrapped in one try/catch at the top of `resolveExternalEdges`: on a throw the state stays `all: true`, a fixed word is logged, and `resolveImportedEdges`, `resolveQualifiedEdges`, `@@external` resolution and `recomputeCycles` still run. `metadata.csharp_resolve` is validated at read: SQL `length(value)` cap first, `all` boolean, `pending` an array of at most 500 strings within the path cap; anything else reads as `all: true`. | `{"all":"no","pending":{"length":1e9}}`, `pending:"x"`, a 100 MB value, and a resolver that throws: no exception, call-edge count and cycle flags equal to the clean run. |
| R2-3 resolver input | C# `spelled` is stored canonical and leaf-built (segments joined by `.` or `::`, no whitespace or comments, type arguments kept without whitespace). One linear parser `csharpAttributeChain(spelled)` gives the resolver its chain and re-applies the 32-segment cap. The resolver never reads `identity_name`: it recomputes it for every row (`csharpAttributeName(spelled).name`, then the alias target name when an alias applies) and includes it in the changed-rows diff. | IF27 asserts stored `spelled` = `Ns.Foo` for `[Ns /*c*/ .Foo]` and `[Ns // c` newline `.Foo]`; global alias removed, two full passes: row back to name `X`, not listed by `--decorator Foo`; alias target changed: rows follow. |
| R2-4 owner text | `csharpContainer` (`qualifiedCalls.ts`) builds namespace and type names from identifier leaves (`namespaceName`), so `nodes.owner` holds no comment; schema 24 re-indexes every file. A candidate owner that still contains `/` makes the row `unresolved` (`identity could not be resolved`), never a silent `global`. | B16 `namespace A /*x*/ .B` resolves `local`, and from another file through `using A.B;`; C# call-edge count on serilog equal main vs branch. |
| R2-5 marker triggers | `all` is set when a `.cs` file's marker state changes: `markNotIndexed` of a `.cs` that had no marker or another reason, `invalidateFile` of a `.cs` marker row, `indexFile` of a `.cs` whose previous row was a marker (read the old `index_error`, class set and `csharp_global` before `INSERT OR REPLACE`). A file failing the same way on every pass sets nothing. When `all` is already true, skip the metadata read-modify-write and do not rewrite `pending`. | 1 MiB + 1 byte `.cs` with no class added after a warm index: a unique match elsewhere gains `global usings of 1 C# files not read`; shrink or delete it: the reason goes; a file failing for 3 passes writes the state once (spy). |
| R2-6 notRead scope | A syntax error sets `notRead` only when an ERROR or MISSING node lies in a directive region (before the first member of the compilation unit or of a namespace body) or contains a `using` or `extern` token; otherwise only the file's own `syntax error at line N` is reported. `notRead` holds a fixed word, never a line number. | Method-body error: no `notRead`, no reason in other files, a save moving the error does not set `all` (spy); error inside the using block: `notRead`. |
| R2-7 check rows | `checkDecoratorsInDb` filters `Workspace.rows` and `data.rows` to `DECORATOR_FILE` paths, so typo, module and closest-name tests never see C# rows. | Same TS `--require` output (typo error, `--requireModule`, closest names) in a TS-only workspace and in a TS + C# workspace whose C# rows reuse the TS names. |
| R2-8 qualifier filter | "Ends with" matches on a `.` boundary or equality; the test is skipped when the input qualifier equals the qualifier of the row's `spelled` (alias-qualified query); `global::Ns.Foo` requires equality from the root. TS `matchesName` unchanged. | `--decorator Domain.Foo` does not list `MyDomain.Foo`; `--decorator M.Foo` lists `using M = Ns; [M.Foo]`; `--decorator global::Ns.Foo` does not list `Other.Ns.Foo`. |
| R2-9 freshness cost | The resolve call at the end of `applyChangedFiles` is gated on `jobs.length > 0` or a delete of a supported-language file, so a skipped-path or unsupported-language event runs no extra `recomputeCycles`. | Unit test with a skipped-path event (spy: no resolve); bench the warm show path with one `.cs` saved on `csharp-generated --files 10000`, main vs branch. |
| R2-10 light read | Arguments are read for `rows.slice(offset, offset + limit)` only, in chunks, by rowid, in the same synchronous call, before the `PAGE_BYTE_BUDGET` cut in `pageOf`, so truncation is unchanged. | Exact-JSON golden of a TS page (arguments order and content) plus `nextOffset` and `truncated` parity main vs branch. |
| R2-11 full re-resolve time | The hand-back records the full re-resolve time on the extension path for `csharp-generated --files 10000`. Over 200 ms, `all` narrows to rows whose name is in the class-set diff plus alias rows, in this PR. | Bench line in the hand-back. |
| R2-12 corpus counts | §9.5 adds, per corpus (serilog, CleanArchitecture, private), the syntax-error file count, the `notRead` file count and the rows carrying the not-read reason. Over 50 % of `global` rows on serilog after R2-6 blocks the move to checks. | Corpus report. |

Story rounds used: 2 of 3 (both at GATE-5).

### Implementation decisions (after the first implement hand-back)

| ID | Decision | Test |
|---|---|---|
| R2-13 cold threshold | Human decision (2026-12-14): cold C# index on serilog **<= +12 %** replaces +3 % (measured +11 %, 3,040 -> 3,391 ms; warm save and `find_decorators` unchanged). No new capture in `csharp.scm` (R-a stands). | bench-e2e serilog main vs branch, >= 5 interleaved runs. |
| R2-14 using static | `using static T` / `global using static T`: when `T` resolves to a workspace type, its nested classes (`nodes` with `owner` = full name of `T`) join the lookup at that level, as C# does; an enum or a type with no nested class adds nothing. `notRead` (`using static not read`) stays only when `T` does not resolve in the workspace. Replaces IF25's blanket `notRead`. | `global using static Ns.Level;` (enum): no not-read reason anywhere; `using static Ns.Holder;` with nested `FooAttribute`: `[Foo]` resolves `imported`; `using static External.Type;`: not-read reason kept. serilog: rows carrying the not-read reason <= 50 % of `global` rows (R2-12). |
