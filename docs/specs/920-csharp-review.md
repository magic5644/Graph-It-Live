# #920 C# signatures in review-pr and Branch Watch (spec, #879 part 2)

Status: round 3 (orchestrator applied round-1 §12 and round-2 §13 findings), GATE-5 approved 2026-12-14. Class M (upper end), no ADR.
The C# comparison rules (`docs/specs/919-csharp-signatures.md` §12-16) are delivered and are not respecified here.
Layers: analyzer (lucas), extension + CLI + MCP wiring (kevin, marco), VS Code E2E (kevin), docs (leo).

## 1. Decisions and scope

| # | Decision |
|---|---|
| D1 | IN: `.cs` joins `SIGNATURE_ANALYSIS_EXTENSIONS`, so `hasSignatureAnalysis` (the one list shared by review-pr, MCP, LM tool, Branch Watch) is true for C#. The Branch Watch note `signature comparison unavailable` therefore disappears for `.cs` with no change in `BranchWatchAnalyzer.ts:314`; a body-only edit shows `behavior unverified.` like Python and Vue. |
| D2 | IN: init. `ReviewGateAnalyzer` gets a 4th optional constructor parameter `extensionPath`. `analyze()` awaits `initCSharpSignatures(extensionPath)` once, only when a changed file is `.cs`. Hosts pass what they have: CLI and MCP `config.extensionPath`, LM tool `this.extensionPath`, Branch Watch `this.extensionPath`. No path (undefined) or init failure: one limitation `C# signature comparison unavailable: <fixed 919 message>`, no symbol for any `.cs`, review partial. Never an empty success. |
| D3 | Consumers of a changed C# symbol. TS imports do not exist in C#. Decided by measurement (fixture, `dist/graph-it.js`): the symbol graph names symbols without namespace (`User`, `UserService.AddUser`, `fullName` carries `MyApp.Models.User`); `get_impact_analysis` on `User` gives 11, on `MyApp.Models.User` is an error. The comparison names `Ns.Type[.Member]`. Passed as is, `collectSymbolDependents` matches nothing and the review reads "confirmed zero impact" (risk too low). So: (a) map comparison name to graph name (§3.1) before every dependents lookup; (b) a name that cannot be mapped is a limitation plus a partial impact, never zero. |
| D4 | Consumers by case. Change to an existing type or member (type still declared at head): `getSymbolDependents` on the type (binder-proven type uses), member by the existing container fallback + `keepFilesNamingMember` (text on the member name). Removed or renamed TYPE, and deleted `.cs` file: the head index cannot see the consumers (their binder edge to the file vanished with the type), so consumers come from `git grep -l -z -F -w <simple name> -- '*.cs'` at the head ref (pattern of `searchImporters`, `:671`), word-verified on the bounded content read, filtered to files other than the declaring file, returned as `staleImporters`. |
| D5 | Move detection (`MoveScope`, `resolveMove`, `collectMoveTargets`): OUT for C#. C# identity is the full name, a file move inside one namespace breaks nothing, but matching it needs a cross-file member comparison that 919 does not have. Fail closed: the removal stays an error and gets a limitation `<file>: '<Ns.Type>' is also declared in <other changed file>; if it moved, nothing breaks, verify by hand` when another changed file declares the same full name at head (cheap: `exportedDeclarationNames`, works for C#). Open question Q1. |
| D6 | Risk and score follow TS: `getScoreFactors` is unchanged, no C# branch. Differences are only in how inputs are found (D3-D4, §3.3). |
| D7 | OUT: factory consumers (`getTypeImpact` return-type factories), TS interface narrowing (`keepMemberUsersThatBreak`, `shapeOf`, `embedsInExportedType`, `typesResultOnly`), Vue contract. C# returns `[]` from `extractTopLevelFunctions` and skips `keepMemberUsersThatBreak` (conservative: consumers kept, not narrowed). |

## 2. Branch map (line numbers on main 722d4eae)

| Place | Change |
|---|---|
| `ReviewGateAnalyzer.ts:40` | add `".cs"` to `SIGNATURE_ANALYSIS_EXTENSIONS` |
| `:262-266` constructor | add `private readonly extensionPath?: string` (4th) |
| `:272-290` `analyzeWithDelta` | after `loadChangedSources`, `await this.initCSharp(changedFiles, limitations)`: no-op without a `.cs`; one memoised call; failure to a single limitation (D2) |
| `:405` `loadChangedSources` | unchanged (picks up `.cs` through D1) |
| `:427-441` `collectMoveTargets` | skip `.cs` (D5) |
| `:511` `analyzeSignatures` | `.cs`: skip `resolveReexportedRemovals`, `exportedDeclarationNames`, `resolveMove` (they throw `Re-export resolution is not supported for C#`, `SignatureAnalyzer.ts:39`; today a C# removal would reach `findMovedDeclaration` and drop the whole file as "unavailable"). Removals: D4 grep, D5 note. Deleted file (`scope.deleted`): grep route, not `withDeletedImporters`/`mayImportFromModule` (`specifiersThatMayImport` throws for C#) |
| `:549-:700` `resolveMove`, `withRemovalImporters`, `withDeletedImporters`, `mayImportFromModule` | not reached for `.cs` |
| `:686` `cachedConsumerContent` | works once `hasSignatureAnalysis` is true (reads head text, 1 MiB cap of `readWorkspaceText`) |
| `:720` `createReviewSymbol` / `:773` `getContractImpact` | map the name (§3.1); wrap the C# dependents lookup in try/catch (§4); skip `keepMemberUsersThatBreak` for `.cs` |
| `:1093` `extractTopLevelFunctions` | `.cs` returns `[]` before calling `extractSignatures` (it throws by design). Replace the `#920 wires it` rethrow; the 919 test that expects the throw becomes "returns []" |
| `:1112-:1145` `getImpact` | container of a C# member = text before the LAST `.` (nested type safe), not before the first (that is the namespace) |
| `:1166` `keepFilesNamingMember`, `:2043` `isConstructor`, `:2053` `callPattern`, `:1726` `memberName` | C# constructor is `Ns.Type..ctor`: `isConstructor` also true for `.ctor`, call pattern `\bnew\s+Type\b` (plus `: base(`/`this(` not followed, said in the limitation of §4); `memberName` of `..ctor` must not yield `ctor` |
| `:1246` `findExhaustiveConsumers` | regex `\bswitch\s*\(` becomes `\bswitch\s*[({]` (C# switch expression); TS unchanged in meaning |
| `:1531` `isTestFilePath` | add C#: file name ends `Tests.cs`, `Test.cs`, or a path segment ends `.Tests`, `.Test`, `.UnitTests`, `.IntegrationTests` |
| `:1480` `findTestCandidates` | `.cs`: `<dir>/<Base>Tests.cs`, `<dir>/<Base>Test.cs`, and for first segment `S`: `S.Tests/<rest>/<Base>Tests.cs`; at most 12 `fs.access` probes |
| `BranchWatchAnalyzer.ts:303` | pass `this.extensionPath` as 4th argument |
| `:314` | unchanged (D1) |
| `mcp/tools/impact.ts:92`, `cli/commands/reviewPr.ts:18`, `LmToolsService.ts:1922` | pass the extension path (§3.2) |
| `AstWorker.ts:208` | unchanged (already inits for `analyzeBreakingChanges`; the review runs outside the worker) |

## 3. Interfaces

### 3.1 Name mapping (analyzer, pure, `src/analyzer/utils/csharpSignatures.ts`)
`CSharpType` gets an optional `namespace?: string` (additive, filled by `readCSharpApi`; goldens unchanged). New exports:
```ts
/** `Ns.Type[.Member]` -> the symbol-graph name `Type[.Member]`; undefined when the type is not in `api`. */
export function csharpGraphName(api: CSharpApi, symbolName: string): string | undefined;
```
Rule: longest `type.display` that is a prefix of `symbolName` (member = the rest after one `.`); graph name = display minus `namespace + "."`, plus member. Constructor `..ctor` maps to the type name. Use the side that has the type (base for a removed type). Contract test (§6): for every surface type and member of the Serilog and fixture files, the mapped name exists in `getSymbolGraph(file).symbols` names or the mapping returns `undefined`; generic (`Foo<T>`), nested, file-scoped namespace, global namespace, partial cases listed.
`ReviewComparison` (private to the analyzer) gains `graphName?: string`; `SignatureComparisonResult` and every MCP/webview type are unchanged.

### 3.2 Constructor and call sites
```ts
constructor(workspaceRoot: string, dependents?: SymbolDependentsProvider,
  signatureCache?: Map<string, SignatureComparisonResult[]>, extensionPath?: string)
```
No shared-type change. No webview message. `ReviewGateResult` unchanged: new text only in `limitations`.

### 3.3 Consumer lookup for removed types
```ts
private csharpTypeConsumers(scope: MoveScope, simpleName: string): Promise<string[] | string>; // files, or why not
```
`git grep` at the head ref (`--untracked` at HEAD, as `searchImporters`), pathspec `*.cs`, `maxBuffer` 4 MiB. Result `string` becomes a limitation, never an empty list.

## 4. Error contract per surface

| Situation | CLI `review-pr` | MCP `review_pr` | LM tool | Branch Watch |
|---|---|---|---|---|
| Init fails or no path | exit code unchanged; limitation line; partial | same JSON, `isPartial` true, limitation | same text | review limitation in the panel; no crash |
| 919 refusal (size, parse time, parse error, cap) | limitation `Signature evidence unavailable for <rel>: <message>` (existing catch), workspace-relative | same | same | same |
| Referencing files > `MAX_DEPENDENT_FILES` (1000) or a consumer parse failure: `getSymbolDependents` throws `ANALYSIS_LIMIT_EXCEEDED`, which today would abort the whole review | per symbol: catch, impact `{...EMPTY_IMPACT, partial: true}`, limitation `<rel>: consumers of '<Type>' not listed (<fixed reason>); use find_referencing_files` | same | same | same |
| `git grep` fails or over `MAX_CSHARP_GREP_FILES` | limitation `... consumers of removed '<Type>' could not all be listed (<reason>)`, removal kept | same | same | same |
| Constructor call forms not followed (`: base(`, `this(`) | one limitation per file with a changed constructor | same | same | same |

A partial impact never reads "confirmed zero" (`hasConfirmedZeroImpact` already requires `!partial`). Messages avoid the `classifyError` substrings (919 §12.6) and the absolute path.

## 5. Work bounds (one per input class, each with a test)

| Input class | Bound | Test |
|---|---|---|
| Changed `.cs` files | existing `maxFiles` (200) with its limitation; per file the 919 bounds (1 MiB, 1.5 s parse); concurrency 4 | 201 changed `.cs`: limitation present, no more than 200 compared |
| Consumer files read | `MAX_CSHARP_GREP_FILES = 200` candidates read (concurrency 8, `mapWithConcurrency`), rest dropped with the §4 limitation | 250 files mention the type: 200 read, limitation names the cut |
| Members per type | none new: bounded by the 919 caps; the report adds one `ReviewSymbol` per changed member, so test a type with 2,000 changed members completes in < 5 s and consumer lookups are memoised per type (`scope.moves.stale` key = type), not per member | 2,000-member type, spy counts one grep and one dependents walk per type |
| Bytes per file | `readWorkspaceText` cap (consumers), 919 `assertSourceSize` (changed file); `git show` at a non-HEAD ref keeps its buffer limit | consumer of 1 MiB + 1 is skipped with the limitation, not read |
| Probe count | 12 test-candidate `fs.access` | unit on `findTestCandidates` |

## 6. Test plan

Unit (vitest, success + edge/failure each; touched files >= 80%):
1. `hasSignatureAnalysis('A.cs')` true; `.csproj` false.
2. Init: `.cs` in diff with path calls init once; none for TS-only diff; init failure gives the single limitation and no symbol; second review after a failed init retries (919 resets the memo).
3. Rename of a public method: symbol `Ns.Type.Old` breaking, consumer file naming `Old` listed, unrelated file in the same type's referrers dropped; consumer in changed set goes to `updated`.
4. Members made static: error reported, consumers listed, risk >= TS equivalent score for the same shape (parity table: same factors give same score for a TS and a C# case).
5. Removed type: consumers from grep, declaring file excluded; same type declared in another changed file: removal kept plus D5 limitation.
6. Deleted `.cs` file: consumers from grep at head; grep failure gives limitation and a kept removal.
7. Mapping contract (§3.1), generic/nested/global namespace/`..ctor`; unmapped name gives limitation and partial, not zero.
8. Hub type with > 1000 referrers (mock `getSymbolDependents` throwing `ANALYSIS_LIMIT_EXCEEDED`): review completes, limitation, impact partial.
9. `Test.cs`/`Tests.cs`/`X.Tests/` detection and candidate paths; `switch` expression regex; `new Type(` pattern.
10. Replace: `BranchWatchLanguages.test.ts:31-32` (C# now follows the Python branch: `behavior unverified.` for a body edit, no `unavailable`; add a signature edit that yields a symbol); the 919 test expecting `extractTopLevelFunctions` to throw.
11. MCP `executeReviewPr` and CLI `createReviewAnalyzer` pass the extension path (spy on the constructor); LM tool same.

VS Code E2E (`tests/vscode-e2e/suite/branchWatch.test.ts`, existing git workspace helper `branchWatchReview.gitWorkspace.ts`): in a git fixture with two `.cs` files, rename a public method used by the second; assert the snapshot lists a symbol for the first file, the consumer, and no limitation containing `signature comparison unavailable` for any `.cs`. Failure case: a C# file with a parse refusal shows its limitation and no crash.

Black-box as a user, fresh clone, `dist/graph-it.js` (not the global install, which is stale):
- `tests/fixtures/csharp-project` copied to a temp git repo, commit, then (a) rename `UserService.AddUser`, (b) make `UserService.GetById` static, (c) delete `Models/Product.cs`: `review-pr --base HEAD~1` CLI and `graph-it tool review_pr` MCP both list symbols, consumers (`Controllers/UserController.cs`), risk above `low`, 0 symbols never again. Compare to the TS equivalent shape.
- Failure cases: binary `.cs`, 1 MiB + 1 `.cs`, `.cs` with syntax errors in a header, invalid `--base`, no `dist/wasm` (init failure message, partial, exit code unchanged).
- Old=new corpus runs (serilog, CleanArchitecture, the private corpus, cloned fresh and never named in a public file): a branch that appends one comment line to every `.cs`, `review-pr --base <main>`: 0 breaking symbols, 0 `Signature evidence unavailable`, report per corpus counts (files compared, comparisons, limitations by kind, wall time cold and warm). Private corpus expected 823 files / 110 of which 2 templates / 332 units, 0 breaking.

## 7. Hand-back checks for the developer (in this order)
`aidd-gate-check`; `graph-it check-architecture` 0 violations, 0 unmatched; `graph-it review-pr --base main` vs `--fail-on-risk high`; targeted tests, `npm run lint`, `npm run check:types`, `npm run build`; `npm run aidd:prepush -- --only sonar` (S3776 <= 15: the new branches in `analyzeSignatures` go in small methods); `npm run test:coverage` touched files >= 80%; `scripts/bench-e2e.mjs` A/B (before/after) on the C# corpora (`csharp-generated` and Serilog) for review-pr cold and warm, hub timing included; E2E `branchWatch` suite; package validation (no new asset, so only `package:verify`). ReviewCache: `ANALYZER_VERSION` is the build version, so a cached pre-#920 review is not reused after release; check `getOrCompute` does not store a result carrying the init-failure limitation.

## 8. Docs (leo)
`docs/CLI.md` (review-pr languages), `docs/features.md` (Branch Watch and review languages table), tool description `review_pr` WHEN/WHY/WHAT if it lists languages (run `npm run sync:tool-descriptions` if an LM description changes), CHANGELOG line. README only if a language list is there (<= 220 lines).

## 9. Acceptance criteria map

| AC (issue #920) | Sections |
|---|---|
| AC1 review-pr consumers, test candidates, risk like TS (#879 AC3) | D1, D3, D4, D6, §2 (`:720`, `:1112`, `:1480`, `:1531`), §3.1, §6 tests 3-9 |
| AC2 Branch Watch same evidence, note gone, VS Code E2E (#879 AC4) | D1, D2, §2 (`BranchWatchAnalyzer.ts:303`, `:314`), §6 test 10 and E2E |
| AC3 unit per surface, CLI + MCP black-box on a real C# diff, failures, fixture no longer `low` with 0 symbols (#879 AC7 part) | §4, §5, §6 (unit 11, black-box), §7 |

## 10. Estimate: M
Reason: wiring is small (one list entry, one constructor parameter, four call sites) but three C#-specific traps need code and tests: name mapping (comparison `Ns.Type.Member` vs graph `Type.Member`), removed types invisible to the head index (grep route), constructor naming (`..ctor`). Hub types need the per-symbol catch. Lucas about 1.5 days, Kevin + Marco 0.5 day, E2E and docs 0.5 day. L only if Q1 is answered "in" (cross-file move comparison).

## 11. Open questions for the human
- Q1: a type moved to another file in the same namespace is reported as an error removal plus a limitation (D5). Accept, or add cross-file move matching for C# (turns M into L)?
- Q2: removed-type consumers come from text search (`git grep -w <simple name>`), so a same-named type in another namespace is a false consumer. Accept (listed as "may reference"), or require a `using`/namespace check on each candidate?
- Q3: test-file detection for C# by naming convention (`*Tests.cs`, `.Tests` project folder). Accept the convention, or add a setting?

## 12. Round-1 review decisions (Julien + Nathan, applied by orchestrator; authoritative where earlier text differs)

Anchors are by symbol name in `src/analyzer/ReviewGateAnalyzer.ts` (line numbers above drift; re-grep before editing). Verified on 722d4eae: `collectMoveTargets` 427, `analyzeSignatures` 511, `createReviewSymbol` 709, `hasConfirmedZeroImpact` 728, `getContractImpact` 765, `findExhaustiveConsumers` 817, `getScoreFactors` 903, `getImpact` 1134, `keepFilesNamingMember` 1165, `keepCallsThatBreak` 1180, `keepConsumerFiles` 1295, `walkDependents` 1347, `isTestFilePath` 1430, `findTestCandidates` 1486, `memberName` 1726, `isConstructor` 2043, `callPattern` 2053, `riskForScore` 2148.

| # | Decision |
|---|---|
| R1 | 919 notes reach the review. In `analyzeSignatures`, every `nonBreakingChanges` line that starts with the 919 `NOTE_PREFIX` (`csharpSignatures.ts`, `withFileNotes`) becomes a limitation `<rel>: <note>` and is removed from the comparison. A note-only result (pseudo-result named after the file) never reaches `createReviewSymbol`/`getImpact`. Tests: partial type body edit gives the "not compared" limitation and no `low` empty success; member moved between two parts of one partial type; corpus runs report the count of "not compared" notes. |
| R2 | Hub floor. Today a partial impact is never "confirmed zero" (`hasConfirmedZeroImpact` needs `!partial`), so an error break keeps weight 50 (25 with test coverage) plus `partialImpact` 10. The catch around the C# dependents lookup catches every `SpiderError` (reason from its `SpiderErrorCode`, never the message) and any other error (fixed reason `dependents lookup failed`), sets `{...EMPTY_IMPACT, partial: true}` and the limitation `<rel>: consumers of '<Type>' not listed (<code>); use find_referencing_files`. Test: error-level break on a hub (mock throwing `ANALYSIS_LIMIT_EXCEEDED`) scores at least `high` without test coverage and at least `medium` with it, and carries the limitation. |
| R3 | No text narrowing to zero for C# members callers do not write by name. For `.cs` members of kind indexer (`this[]`), operator, conversion (`implicit`/`explicit operator`) and constructor (`..ctor`, reached by target-typed `new()`, `: base(`, `this(`), skip `keepFilesNamingMember`: keep the container's consumers, impact `partial: true`. One unit test per kind: consumers kept, risk not `low`. |
| R4 | Skip `keepCallsThatBreak` for every `.cs` member (named arguments `M(1, last: 5)`, verbatim and raw strings break `countArguments`/`skipLiteral`), as D7 skips `keepMemberUsersThatBreak`. Test with a named-argument call: consumer kept. |
| R5 | Container and member of a C# symbol come from the `csharpGraphName` split (type display length), never from a dot search. Replaces D3/§2 "text before the LAST `.`". `callPattern` and `memberName` take the same split for `..ctor` (constructor call pattern keeps the existing `...\s*(?:<[^()]*>)?\s*\(` form, not `\bnew\s+Type\b`; word checks use `[^\w$]` or `\p{L}` lookarounds with the `u` flag, never a trailing `\b` after a possibly non-ASCII identifier). Tests: `..ctor`, `implicit operator Ns.Foo`, nested type, non-ASCII type name (`Café`). `csharpGraphName` builds a `Map<display, type>` once per api and looks up each prefix cut at `.` from the right (no longest-prefix scan over all types). |
| R6 | Grep route never reads as zero. A removed C# type with no grep hit gets impact `partial: true` plus the limitation `<rel>: text search found no file naming '<Type>'; using aliases and escaped identifiers are not followed`. Before the grep, normalise the simple name: drop leading `@`, drop `<...>` type parameters and outer types, decode `\uXXXX`, drop Cf characters. Pattern always passed as `-e <name>` with `-I -F -w`, `--` before the pathspec `*.cs`, `execFile` no shell. Hits are sorted before the 200 cap; the cap limitation says `N of M files read`. Entries are listed as "may reference". Tests: `class @User` used as `User`, `Inner<T>`, empty grep gives partial + limitation, sorted deterministic cut at 250 hits. |
| R7 | Review-wide process limiter: every git process the review starts (show, grep) goes through one limiter of at most 8 concurrent. Removed types searched per review capped at `MAX_CSHARP_REMOVED_TYPES = 200`; above, one limitation and impact partial for the rest. Test: deleted file declaring 1,000 types: at most 8 concurrent processes (spy), cap limitation, no type reported as zero. |
| R8 | Member fan-out (also shipped TS path, fixed in shared code here, not deferred): each consumer is read once per review through the shared `moves.contents` cache with a char budget (`MAX_REQUEST_RETAINED_CHARS`; over budget, read without retaining); `createReviewSymbol` runs through `mapWithConcurrency` (not unbounded `Promise.all`) for every language; `walkDependents` memoised per (file, graph type, depth). Replaces §5 "Members per type". Test: 2,000 changed members x 200 consumers x 50 KB: under 2 GB RSS and under 10 s, each consumer read once (spy); TS regression of the same shape (400 members, measured 8.8 GB / 7.0 s before) drops below 2 GB. |
| R9 | Bytes per consumer: cap is `MAX_TEXT_FILE_BYTES` (2 MiB). A consumer over 2 MiB, binary, or a symlink is kept unverified (fail closed) with a limitation, on both the dependents and the grep route. Test 2 MiB + 1. Black-box "1 MiB + 1" changed file is ASCII (919 counts characters). |
| R10 | Added bounds rows: grep output `maxBuffer` 4 MiB, overflow is a limitation never `[]` (test mocks `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`); nesting depth: 919 cap 128 surfaces as the 919 refusal limitation (test nesting 129); consumers are text only. |
| R11 | Branch Watch compare runs in the extension host: §7 adds an adversarial run of 200 `.cs` files at the 919 parse deadline (wall time and longest event-loop block). Over 60 s: a review-wide C# compare deadline with one limitation listing the files not compared. |
| R12 | Limitation text uses fixed reasons only (`git grep failed (exit N)`, `output over 4 MiB`, `more than 200 files`), never raw `execFile`/stderr text; type names pass through `visibleText` capped at 512 characters. |
| R13 | Test-file convention (Q3, if accepted): case-sensitive. A file is a C# test when its base name ends `Tests.cs` or `Test.cs` preceded by an uppercase-start word boundary (not `Contest.cs`, `Latest.cs`), or a path segment ends `.Tests`, `.Test`, `.UnitTests`, `.IntegrationTests`. `findTestCandidates` also handles `src/<Proj>/...` to `tests/<Proj>.UnitTests/...` (CleanArchitecture layout) through the existing `src` strip. Tests for both directions. |
| R14 | Old=new corpus runs pass `--maxFiles` at least the `.cs` count (default 200 would cover only 200 files) and report files compared vs files changed, plus the "not compared" note count. A named ReviewCache case: corrupt and truncated cache entry recomputed; `getOrCompute` does not store a result carrying the init-failure limitation (unit test, not only a §7 check); Branch Watch `signatureCache` not set on init failure (test). |

## 13. Round-2 decisions (Julien + Nathan re-check, applied by orchestrator; authoritative over §12 where they differ)

| # | Decision |
|---|---|
| S1 (R1) | Convert only the three 919 file-level notes (partial type, `#if` regions, syntax error; match their exact texts), never the per-member enum note `Not compared: enum value of ...` (stays on its symbol). Limitations aggregated per kind: `N files: <note kind> (first 3: a, b, c)`, at most 20 lines plus `and N more`, deduped with `addLimitation`. Old=new corpora are expected `isPartial: true` with these per-kind counts, risk and breaking count unchanged. Tests: 5,000-value enum gives no limitation flood; old=new file with `#if` gives one aggregated line. |
| S2 (R2) | Hub catch rethrows abort/cancellation errors. Test asserts `>= high` only (the 25 branch is unreachable with `EMPTY_IMPACT`). |
| S3 (R3) | Skip `keepFilesNamingMember` for every `.cs` member (members bound without their name: foreach, await, using, Deconstruct, collection initializer, LINQ query syntax, index/range patterns, operators, indexers, conversions, constructors, records). Impact = container walk, `partial: true, containerScoped: true` (existing container fallback shape). Cost: a real member break lists every user of the type; zero-case only changes. Tests: one per pattern group (foreach, await, using, Deconstruct, Add initializer, query syntax, operator, ctor): consumers kept, risk not low. The C# `..ctor` `callPattern`/`isConstructor` change of §2/R5 is dropped (no caller left). |
| S4 (R4) | Per-file limitation names why C# consumers are not narrowed (`call sites not narrowed for C#: named and optional arguments`). |
| S5 (R6) | Grep route: grep failure, `maxBuffer` overflow, cap reached, name changed by normalisation (`@`, `\uXXXX`, Cf), or unmapped name: impact `partial: true` + R12 fixed limitation. Clean empty grep on an unnormalised name: see §14 (human decision). Argv: `git grep -l -z -I -F -w --full-name [--untracked] -e NAME... [HEAD_REF] -- '*.cs'`, `execFile`, no shell. |
| S6 (R7) | One batched `git grep` per review with up to 200 `-e` names (`MAX_CSHARP_REMOVED_TYPES`); hits attributed per name with the word check on the shared content cache. Above 200 names: partial + one limitation. The limiter (8) is scoped to `ReviewGateAnalyzer` git processes and wraps only the `execFile` call, never a section that awaits another limited call. TS regression test for the limiter. |
| S7 (R8) | `keepConsumerFiles` reads through the `moves.contents` cache with `mapWithConcurrency(8)`; `createReviewSymbol` through `mapWithConcurrency(8)` (both `Promise.all` sites in `analyzeSignatures`). Own constant `MAX_REVIEW_RETAINED_CHARS = 32 Mi` (not `csharpLimits.ts` `MAX_REQUEST_RETAINED_CHARS`, which throws). Over budget: the consumer is kept unverified (fail closed), one aggregated limitation, never re-read. Test: 2,000 members x 1,000 consumers x 50 KB: total reads <= consumers (spy), RSS < 2 GB. |
| S8 (R9) | Unreadable/oversize consumer limitation aggregated once per review (count, first 20 names). |
| S9 (R11) | Unconditional review-wide C# compare deadline `CSHARP_REVIEW_COMPARE_DEADLINE_MS = 30_000`, checked between files; files processed in sorted order so the cut is a deterministic tail; `await setImmediate` yield between files; one limitation listing files not compared (cap 20 + count). A deadline-truncated result is never stored in ReviewCache nor `signatureCache` (R14 test). Docs state a partial review can keep risk low: gates read `isPartial`. |
| S10 (R12) | Shared TS code drops raw `error.message` from limitations too (`searchImporters` `git grep failed: ...`, `referencingFiles` `reference index failed: ...`): fixed reasons, `exit N` only for a numeric code, else `git unavailable`. |
| S11 | `--full-name` kept on the grep. Residual (docs, not code): C# graph edges are name-based, a consumer holding the value only through `var` or a return type is not a dependent; same as TS. |

## 14. GATE-5 decisions (human, 2026-12-14)

- R6: a clean empty word-bounded grep on an unnormalised name is confirmed zero (TS parity), plus one fixed limitation `<rel>: consumers of removed '<Type>' found by text search; global using aliases, \uXXXX escapes, UTF-16 files and .razor/.cshtml/.xaml files are not followed`. Every other grep outcome is partial (§13 S5).
- Q1 accepted (D5: move = removal error + limitation). Q2 accepted (text search, entries "may reference"). Q3 accepted (convention, R13 rules, no setting).
- GATE-6 decision (human, 2026-12-14, option B, round override): a changed C# member is walked through its type (S3, no narrowing by name). The walk is partial only when it has consumers (container-scoped) or when the member can be called without naming its type: a constructor, a static member (extension methods, `using static`), or a member of a static type (`csharpGraphParts().unseen`). An instance member of a type no file uses reads confirmed zero, as in TS. Supersedes R3's kind list and the round-3 "always partial" rule.
