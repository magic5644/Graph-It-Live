# #939 Metamorphic invariants harness (spec, #932 part 3 of 3, M1)
Status: round 2 (fixes of the julien round 1 review), spec pending devil review (julien). Class M (as classified). Layers: `tests/metamorphic/` (new), `scripts/qa-compare.mjs`, `tests/scripts/qaCompare.test.ts`, `vitest.config.mts` (coverage include). Nothing under `src/`, no ADR, no `graphit.architecture.json` change (`tests/` and `scripts/` are existing elements; checked at the end by `graph-it check-architecture`). Developer: lucas on sonnet (spec precise, no new algorithm: a working prototype exists). Anchors are symbols, re-grep before use.

Prototype (measured, local, not committed): `.claude/aidd-state/939/prototype/` holds `proto.mjs` (all 7 invariants plus 7 mutants over the real `dist/graph-it.js`), `genfx.mjs`, the 53 generated fixture files in `fixtures/` (3 x base 16/17/17 files + 3 edit files; the 12 `.graph-it/` cache files a local run had left there are deleted, `find fixtures -name '.graph-it'` is empty) and `proto.out` (round 2 output; `proto.r0.*` is round 1). Copy to `tests/fixtures/metamorphic/` with `.graph-it` excluded (`cp -R` then `find -name .graph-it -prune -exec rm -rf`; a `.graph-it` in a fixture is a test failure, section 8). The prototype has no CRLF read and no vacuity guards on the order and on the unit tests; the spec below adds them.

## 1. AC map
| AC | Where |
|---|---|
| #939 AC1 (#932 AC1): 7 invariants pass for TypeScript, Python, Rust; each fails on a broken indexer | 3, 4, 5, 8 (matrix 21 + 21) |
| #939 AC2 (#932 AC2): a new language = one config entry | 3 |
| #939 AC3 (#932 AC6): no `src/` change, VSIX unchanged | 9 |
| #939 AC4 (#932 AC7): unit tests per new function, touched files >= 80 % | 7, 8, 9 |

## 2. Decisions on the open design points (all measured on `dist/graph-it.js`, macOS)
- **Run the indexer with no `src/` change**: black box, `node dist/graph-it.js architecture --workspace <tmp> --format json`, one process per read (0.3-0.5 s each). Cold = `--reindex` (clears `.graph-it/cache`, rebuilds, writes it); warm = no flag (reads the cache). `--no-cache` is not used (it hides the cache invariants). stdout JSON gives `edges[].sourceRelative/targetRelative/line`, `nodes[].relativePath`, `edgeCount`; stderr gives the provenance line: `Indexed N/M files` (cold), `Loaded N files from cache (nothing changed)` (warm), `Loaded N files from cache, re-indexed K changed` (incremental). `tests/cli/cacheFlags.e2e.test.ts` already asserts these strings.
- **Incremental is not automatic** (traps found, each with a guard): (a) `reindexChanged` falls back to a FULL rebuild when stale files exceed 20 % of files (`STALE_THRESHOLD`, `IndexCache.ts`): the fixture has 15 module files plus manifests (17-18 scanned) and edits 1 file (6 %), and the harness fails (`VacuousError`) unless warm stderr says `re-indexed K changed` with 1 <= K <= 20 % of nodes; (b) staleness is mtime + size only (`ReverseIndex.isFileStale`, comment "an edit keeping both is missed"): every write sets an explicit, strictly increasing mtime (`utimesSync`, +10 s per write), so an edit or a revert is never missed by a clock tick; the known limit is not tested here and `harness.ts` carries `// shortcut: an edit keeping both mtime and size is missed by the indexer (ReverseIndex.isFileStale), not covered, upgrade when that check hashes content`.
- **Permute discovery order**: the walker is `fs.readdir` order, depth first (`SourceFileCollector.walkDir`): it cannot be forced. The transformation permutes the NAMES instead: a fixture's module stems are `m01..mNN` (token `\bm\d\d\b`, unique, no other token matches: functions are `f_m01`); the stems are reversed (`m01 <-> mNN`) in file paths AND text (one regex replace, no language syntax), and the files are created in reverse order. Order is not assumed: the guard below checks it on the running filesystem (measured on macOS only; Linux and Windows CI are the check, libuv `scandir` sorts by name so the walk is likely exactly reversed there). The permuted graph is mapped back through the inverse map and compared. Guard: `readdirSync` order of the permuted directory, mapped back, must differ from the base order in at least one directory, else `VacuousError`.
- **Broken indexer without editing `src/`**: a mutant is a `Reader` decorator (section 5) that post-processes the real CLI's JSON with the bug named in the table, and rebuilds `edgeCount` (otherwise `edgesByKind` refuses the truncated edges and the mutant "fails" for the wrong reason). A patched copy of `dist/graph-it.js` was rejected (4 MB minified bundle, workers, wasm paths). Each mutant is applied to the SAME scenario function as the real run and must produce a non-empty delta.
- **"One config entry"**: `COMMENT_PREFIX` has one scalar per language, the line-comment prefix (section 3). The source extension is derived from the fixture (files named `m<dd>.<ext>`). A new language also needs its fixture directory (static data: import syntax is language specific, no harness can generate it). PR wording: "one entry in `languages.ts` plus fixture data". Proved by a test that runs every transformation on a synthetic fourth language (comment `--`, extension `.x`, 15 stems) with no language branch in `harness.ts` (section 8). Julien accepted this reading (Q1).
- Why the canonical graph is the file graph only: `architecture --level units` costs a second process and adds nothing on a one-folder fixture. Unit edges stay in `qa-compare` (section 6).

## 3. Layout, fixtures, config
```
tests/metamorphic/languages.ts   COMMENT_PREFIX
tests/metamorphic/harness.ts     pure transformations, Reader, canonicalGraph, invariants
tests/metamorphic/mutants.ts     the 7 Reader decorators
tests/metamorphic/harness.test.ts      unit tests (no CLI)
tests/metamorphic/metamorphic.test.ts  the matrix (real CLI)
tests/fixtures/metamorphic/<language>/base/**   the workspace
tests/fixtures/metamorphic/<language>/edit/**   overlay: files that replace base files (1 file)
```
```ts
// languages.ts: adding a language = one line here (+ its fixture directory)
export const COMMENT_PREFIX: Readonly<Record<string, string>> = { typescript: '//', python: '#', rust: '//' };
```
Fixture contract (checked by a test, section 8; no `.graph-it` anywhere in a fixture dir): directory name = key of `COMMENT_PREFIX` and vice versa; `base` has >= 15 files named `m<dd>.<ext>` (same extension, one folder: `src/` or `pkg/`), >= 12 import edges between them with at least one cycle (`m14 <-> m15`), one fan-in (`m09..m12 -> m13`), no multi-line string, every import on its own line, relative or `crate::` imports only (Python `from .m02 import f_m02`; an absolute `pkg.m02` would leak across the duplication prefix); manifest (`package.json`, `pyproject.toml`, `Cargo.toml`) and Rust `src/lib.rs` (`pub mod mNN;`) are not stems files; `edit/` holds exactly 1 file whose path is in `base`, rewriting `m03` to import `m10` instead of `m04` (edge `m03->m04` lost, `m03->m10` added). Windows checkouts are CRLF: `readTree` normalizes `\r\n` to `\n`.

## 4. Types and functions (`harness.ts`; `Files` is `ReadonlyMap<relative posix path, LF text>`)
```ts
export type Mode = 'cold' | 'warm';                       // cold = --reindex, warm = no flag
export interface RawGraph { json: ArchitectureJson; stderr: string }  // ArchitectureJson = { scannedFiles; edgeCount; edges: {sourceRelative; targetRelative; line}[]; nodes: {relativePath}[] }
export type Reader = (workspace: string, mode: Mode) => RawGraph;     // throws on a non-zero exit, message = first stderr line
export type Canonical = Map<string, Set<string>>;          // 'import' -> 'a -> b' ; 'node' -> 'a'
export interface Scenario { read: Reader; files: Files; edit: Files; comment: string }
export type Invariant = (s: Scenario) => string[];         // lines from describeDelta; [] = holds
export class VacuousError extends Error {}                 // the scenario proved nothing: a test failure, never a pass
export const INVARIANTS: Readonly<Record<InvariantName, Invariant>>; // neutrality|order|isolation|incremental|roundtrip|coldwarm|duplication
```
Exports (pure unless marked): `readTree(dir): Files` (I/O, CRLF to LF, posix keys, skips any `.graph-it` directory); `cliReader(cli: string): Reader` (I/O, `spawnSync(process.execPath, [cli, 'architecture', ...(mode === 'cold' ? ['--reindex'] : []), '--workspace', ws, '--format', 'json'], { encoding: 'utf8', timeout: 90_000, maxBuffer: 64 MiB })`, stderr `\r` to `\n`); `canonicalGraph(json): Canonical` (every path through `normalizePath` from `@/shared/path`, then `edgesByKind(files, { unitEdges: [] })` of `scripts/qa-compare.mjs` plus the `node` kind; `line` dropped); `NEUTRAL_TEXT = "require('./m01') import \"./m01\" from .m01 import x use crate::m01;"` and `injectComments(files, comment): Files` (only in STEM files, i.e. path matching `/(^|\/)m\d\d\.[^/]+$/`: `lib.rs`, `__init__.py`, manifests untouched; before every line `''` then `<comment> <NEUTRAL_TEXT>`, and `<comment> end` last. The text is RESOLVABLE: uncommented it is a real import of sibling `m01` in each language, so a comment-as-code indexer adds edges; no language syntax in the harness); `permuteStems(files): { files: Files; map: ReadonlyMap<string,string> }` (reverse of the sorted stems; entries reversed); `mostImportedBasename(g: Canonical): string` (highest in-degree, ties by code unit order); `addIsolated(files, comment, basename): Files` (adds `zz_iso/<basename>` holding one comment line: same basename as an imported file, in another folder); `prefixCopy(files, prefix): Files` (every file again under `zzdup/`); `doubled(g: Canonical, prefix): Canonical`; `neutralityControl(read: Reader, files: Files): string[]` (I/O: positive control, the same `NEUTRAL_TEXT` UNCOMMENTED, alone in a new stem file `<dir>/m16.<ext>`; returns the edges whose source is that file; empty = `VacuousError`, the text is not resolvable in that language); `makeWorkspace(files): string` (I/O: `fs.realpathSync.native(mkdtemp(os.tmpdir()/graph-it-mm-))` so Windows 8.3 names are expanded, writes each file with a strictly increasing mtime); `rewrite(ws, rel, text): void` (I/O, next mtime); `disposeWorkspaces(): void` (I/O, `rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })`, never throws on a missing dir).

## 5. Invariants, mutations and measured outputs
Each invariant reads through `s.read`; the matrix runs it with the real reader (expects `[]`) and with every mutant of `MUTANTS[name](real)` (expects a non-empty delta whose first line matches the pattern). Measured on `dist/graph-it.js` (5d0e8132), TypeScript; Python and Rust give the same lines with `pkg/*.py` and `src/*.rs` (full output in `proto.out`). Every mutant is an OUTPUT-LEVEL decorator of the real CLI's JSON (or of the workspace it reads): it models a bug class, it is not a patched indexer.

| Invariant | Scenario (reads) | Guard (VacuousError) | Mutant (decorator) and measured first line |
|---|---|---|---|
| neutrality | cold(base), cold(injectComments(base)); control first: `neutralityControl` must return >= 1 edge | graph has >= 12 import edges and >= 15 nodes; control non-empty; injected text longer | (a) `commentAsCode` (models a comment-as-code indexer: a regex or fallback read that takes a commented `require`/`import` as real): adds an edge file -> sibling for each `require('./mNN')` found in a stem file. `neutrality import: +15 -0: + src/m01.ts -> src/m01.ts, + src/m02.ts -> src/m01.ts, ...`. (b) `readsFirstLinesOnly` (models LOSS of edges when injected lines shift line numbers: K = max `line` of the first read, later reads drop edges with `line > K`). `neutrality import: +0 -15: - src/m01.ts -> src/m02.ts, ...`. K = 1 in all three languages (every import is line 1; injected, it is line 3 > K, so always caught since 3K > K) |
| order | cold(base), cold(permuteStems(base)) mapped back | readdir order differs in >= 1 folder | `dropsLateNames` (models a name-keyed order bug: a late name is lost; drops edges whose source sorts at or after the median source of that read). Limit, said in the PR: real order bugs (a basename collision, the `maxFiles` cap, `SourceFileCollector.ts` early stop) depend on which file is seen first and are NOT exposed by a 15-file fixture. `order import: +7 -7: + src/m09.ts -> src/m13.ts, ...` |
| isolation | cold(base), cold(addIsolated(base, mostImportedBasename)) minus the `zz_iso` node | `zz_iso/<name>` is in the new `nodes` | `basenameKeyed` (models a basename-keyed resolver): retargets each edge to the last node sharing its target basename. `isolation import: +4 -4: + src/m09.ts -> zz_iso/m13.ts, ...` |
| incremental | cold(base), `rewrite(edit)`, warm, then cold (`--reindex`); compare warm to cold | warm stderr `re-indexed K changed`, 1 <= K <= 20 % of nodes; graph after edit differs from base | `neverReindexes` (models an incremental path that ignores an edit): a warm read returns the first JSON seen for that workspace (real stderr). `incremental vs full import: +1 -1: + src/m03.ts -> src/m04.ts, - src/m03.ts -> src/m10.ts` |
| roundtrip | cold(base) = A, `rewrite(edit)`, warm, `rewrite(base text)`, warm = C; compare C to A | edit step changed the graph; each warm says `re-indexed` | `keepsGhostEdges` (models stale edges kept in the cache after a revert): a read returns its edges plus every edge of earlier reads of that workspace. `roundtrip import: +1 -0: + src/m03.ts -> src/m10.ts` |
| coldwarm | cold(base) with `--reindex`, then warm; compare via `edgeDelta` | warm stderr `nothing changed` (`reusedCache`) and cold stderr `Indexed` | `warmLosesLastEdge` (models a cache that loses an entry): a warm read drops its last edge. `cold vs warm import: +0 -1: - src/m15.ts -> src/m14.ts` |
| duplication | cold(base) = E; cold(prefixCopy(base, 'zzdup')); expect exactly `doubled(E)` (E plus E under the prefix, so doubled and no cross edge) | E non-empty | `leaksAcrossPrefix` (models a cross-root resolution leak): adds one edge from the first `zzdup/` source to its unprefixed target. `duplication import: +1 -0: + zzdup/src/m01.ts -> src/m02.ts` |

Prototype names in `proto.out` (same behaviour and first output line): `dropsLateNames` = `halfByName`, `neverReindexes` = `staleWarm`, `keepsGhostEdges` = `accumulate`, `warmLosesLastEdge` = `coldWarmSkew`, `leaksAcrossPrefix` = `dupBug`. The implementation uses the spec names; the first handoff quotes its own run, plus the real output of the `readdir order differs` guard per language.

Real indexer: 21/21 hold; mutants: 24/24 caught (7 invariants + the second neutrality mutant, x 3 languages); positive control: 3/3 (`src/m16.ts -> src/m01.ts`, `pkg/m16.py -> pkg/m01.py`, `src/m16.rs -> src/m01.rs`). Fixtures measured on the real CLI: TypeScript 16 base files, scanned 15, nodes 15, edges 15; Python 17 files, scanned 17, nodes 17, edges 15; Rust 17 files, scanned 17, nodes 17, edges 15; K = 1 and minLine = 1 in each; 15 stem files injected (not `lib.rs`, `__init__.py`). Not covered, said in the PR: the incremental and roundtrip scenarios edit one file, so file ADD and DELETE through the incremental path are not exercised. Compare and print with `edgeDelta` and `describeDelta(label, delta)` of `scripts/qa-compare.mjs`, label = invariant name (`describeDelta` says "no edge added or lost" for an empty delta: use the delta length, not the line, to decide).
`MUTANTS: Readonly<Record<InvariantName, Readonly<Record<string, (read: Reader) => Reader>>>>` in `mutants.ts` (neutrality has two entries, the others one); `commentAsCode` reads the workspace files itself; every mutant builds its result with `withEdges(raw, edges)` (sets `edgeCount = edges.length`).

## 6. `scripts/qa-compare.mjs` extension (Cold = warm on real corpora)
- `run()` also returns `stderr` (existing callers ignore it).
- `edges(cli, workspace, flags = ['--no-cache'])`: `flags` appended to both architecture calls; returns `{ kinds, stderr: [files, units] }`. The default keeps main-vs-branch unchanged.
- `export function reusedCache(stderr: string): boolean`: true when `\r` normalized stderr matches `/from cache \(nothing changed\)/`. Used by the harness (`coldwarm`) and by `compareColdWarm`.
- `export function compareColdWarm(cli, workspace): { entry: { workspace, delta?, error? }, lines: string[] }`: cold = `edges(cli, ws, ['--reindex'])`, warm = `edges(cli, ws, [])`; any run error, or a warm stderr (either call) that is not `reusedCache`, is `error: 'warm run did not reuse the index cache: <first stderr line>'` (a vacuous comparison never reads as "no edge added or lost"); else `delta = edgeDelta(cold.kinds, warm.kinds)`, `lines = describeDelta('edges branch warm vs --reindex', delta)`.
- `main`: after `compareEdges`, call `compareColdWarm(branch, workspace)` on each workspace; `differs ||= Boolean(error) || delta.length > 0`; print the lines; the saved corpus entry gets `coldWarm: delta` (and `coldWarmError`). Existing keys are unchanged.
- Cost and coverage: 4 extra CLI calls per workspace in `main` (2 cold + 2 warm, 0.3-0.5 s each); say so in the PR. Measured now: `scripts/qa-compare.mjs` 95.4 % lines, 96.69 % statements, 100 % functions under `tests/scripts/qaCompare.test.ts` (uncovered 151-155); the file is not yet in `coverage.include`: add it and keep >= 95 % lines after the extension (paste before/after in the handoff).
- Test impact: the fake build of the `main` suite in `tests/scripts/qaCompare.test.ts` prints no stderr and counts argv: it must print `Loaded 3 files from cache (nothing changed)` on stderr when `--reindex` is absent, and the argv expectations gain the 4 new calls per workspace.

## 7. Windows and sizing (CI runs this on 3 OS after `npm run build`)
- Skip rule: `describe.skipIf(!distExists && !process.env.CI)` for the matrix; in CI a missing `dist/graph-it.js` fails (never a silent skip).
- Per case `{ timeout: 120_000 }`, `hookTimeout: 60_000`; each CLI read `timeout: 90_000` (a killed child throws `graph-it timed out after 90 s`, not an empty graph). Measured macOS: 2.0-2.9 s per real+mutant pair, about 45 s for the matrix; budget 4x for Windows. Known Windows traps handled first: `rmSync` EPERM/EBUSY (`maxRetries: 5, retryDelay: 100`, precedent `tests/mcp/McpCSharpIncremental.test.ts`); CRLF checkouts (`readTree`, plus a CRLF unit test that writes real `\r\n` bytes to a temp file); 8.3 temp names (`fs.realpathSync.native`, which expands them; plain `realpathSync` does not); mtime resolution (explicit `utimesSync`); sync `spawnSync` only, so no child holds the workspace cwd at cleanup; 53 small fixture files, no EMFILE risk. `afterEach(disposeWorkspaces)`.
- Paths: every key goes through `normalizePath`; no `path.join` in an assertion, enforced by a test that greps `tests/metamorphic/*.test.ts` for `path.join(` (assertions compare posix relative strings from the JSON; `path.join` only builds disk locations inside `makeWorkspace`/`rewrite`).
- Run the known flaky suites first (`CSharpSignatureBounds`, #942) once before handing back, then the new files alone, then `npm test` once.

## 8. Tests (name = `file > describe > it`)
`tests/metamorphic/harness.test.ts`:
- harness > canonicalGraph > keys import edges and nodes, lines ignored (AC1)
- harness > canonicalGraph > normalizes backslashes and drive letters (AC1)
- harness > canonicalGraph > refuses truncated edges (AC1)
- harness > injectComments > one blank line and the NEUTRAL_TEXT comment before every stem line, lib.rs, __init__.py and manifests untouched (AC1)
- harness > NEUTRAL_TEXT > contains a require, an import, a from-import and a use of sibling m01 (AC1)
- harness > neutralityControl > returns the m16 -> m01 edge, throws VacuousError when no edge is made (AC1)
- harness > injectComments > works on CRLF-normalized input (AC1)
- harness > permuteStems > reverses stems in paths and text, f_m02 untouched, inverse map (AC1)
- harness > permuteStems > refuses fewer than 2 stems (AC1)
- harness > mostImportedBasename > highest in-degree, ties by code unit, refuses no edge (AC1)
- harness > addIsolated > adds zz_iso with the comment only (AC1)
- harness > prefixCopy and doubled > doubles the graph with no cross edge (AC1)
- harness > readTree > posix keys and LF text, real CRLF bytes, skips .graph-it (AC1)
- harness > makeWorkspace and rewrite > strictly increasing mtimes, realpath dir (AC1)
- harness > disposeWorkspaces > removes dirs, tolerates a missing one (AC1)
- harness > cliReader > passes --reindex only for cold, throws the first stderr line on exit 1, throws on timeout (AC1)
- harness > INVARIANTS > an empty graph, an edit that changes nothing, a warm run that did not reuse the cache, a full rebuild above 20 % each throw VacuousError (AC1)
- harness > fixtures > each language dir has a prefix and vice versa; base >= 15 stem files; edit is 1 file in base (AC2)
- harness > fixtures > no .graph-it directory or file in any fixture dir (AC1)
- harness > transforms > run on a synthetic fourth language (comment '--', ext .x, 15 stems) without any language branch (AC2)
- harness > source > tests/metamorphic/*.test.ts contain no `path.join(` (AC1); the pattern is built from parts (`'path' + '\\.join\\('`) so the test never matches its own source
- harness > INVARIANTS > a graph with fewer than 12 edges throws VacuousError in neutrality (AC1)
- mutants > each of the 8 decorators changes a canned RawGraph as described and keeps `edgeCount` equal to `edges.length` (AC1)
- mutants > readsFirstLinesOnly > keeps K = max first-read line and drops edges above it (AC1)
- mutants > commentAsCode > adds one edge per commented require in a stem file, none for other files (AC1)
`tests/metamorphic/metamorphic.test.ts` (`describe.each(Object.keys(COMMENT_PREFIX))`, then `describe.each(INVARIANT_NAMES)`; 51 cases: 21 real, 24 mutant, 3 control, 3 fixture-size):
- metamorphic > `<language>` > `<invariant>` > holds on the real indexer (AC1) x21
- metamorphic > `<language>` > `<invariant>` > fails on `<mutant>` with a non-empty delta (AC1) x24 (neutrality has 2 mutants)
- metamorphic > `<language>` > neutrality > control: the uncommented NEUTRAL_TEXT makes an edge (AC1) x3
- metamorphic > `<language>` > fixture > prints K, nodes and scanned files and they match the measured values (AC1) x3
`tests/scripts/qaCompare.test.ts` additions:
- reusedCache > true on nothing changed (also with `\r`), false on `Indexed` and on `re-indexed` (AC4)
- edges > appends flags to both calls, default stays --no-cache (AC4)
- compareColdWarm > identical delta line when warm reuses the cache (AC4)
- compareColdWarm > lists added and lost edges (AC4)
- compareColdWarm > error when the warm run did not reuse the cache (AC4)
- compareColdWarm > error when a run fails (AC4)
- main > prints the cold-warm line, exit 1 on a delta, saves `coldWarm` (AC4)
- reusedCache > the harness `coldwarm` guard and `compareColdWarm` reject the same stderr strings (one table of strings run through both) (AC4)

## 9. Definition of Done
- 7 invariants x TypeScript, Python, Rust: 21/21 hold on `dist/graph-it.js`, 24/24 mutants caught (0 not caught, 0 caught only by a thrown error), 3/3 positive controls make an edge. The PR quotes the first line of each mutant output (section 5 table) per language and one sentence: mutants are output-level decorators, each modelling the bug class named in the table; file add/delete through the incremental path is not covered.
- 0 regression: `npm test` green with the new files; `scripts/qa-compare.mjs` main-vs-branch output unchanged on a fixture (before/after diff empty except the added cold-warm line).
- Touched files >= 80 % (add `scripts/qa-compare.mjs`, `tests/metamorphic/harness.ts`, `mutants.ts`, `languages.ts` to `coverage.include` in `vitest.config.mts`; `npm run test:coverage` stays green).
- No `src/` file in `git diff main --stat`; `package:verify` unchanged (`tests/` and `scripts/` are not in `PACKAGED_ROOTS`).
- Never traded: coverage, regression, security (no path from fixture text reaches the filesystem: paths come from the fixture tree, `zz_iso` and `zzdup` are fixed names), the 20 % guard of the incremental invariant (a full rebuild is never counted as incremental).

## 10. Required ADRs, estimate
ADR: none (test tooling, no layer or contract change). **Estimate M**: 3 small modules plus matrix, one script extension, 53 fixture files already generated (no `.graph-it`); the risk is Windows time, not logic.

## 11. Hand-back checks (`.claude/rules/agent-workflow.md` § Rounds and Token Budget; the first handoff cites this list)
- Tests with the code: sections 8; `npx vitest run tests/metamorphic tests/scripts/qaCompare.test.ts`.
- Black-box: the matrix is the black box; plus `node scripts/qa-compare.mjs --main dist/graph-it.js tests/fixtures/metamorphic/typescript/base` (exit 0, cold-warm line) and the same with a workspace holding no source file (error, never empty success). Paste both in the PR.
- Mutation evidence: paste the 8 mutant lines and the control line (one language) in the handoff, as in section 5.
- Windows: section 7 items present in code; no `skipIf(win32)`.
- Sonar on `harness.ts`, `mutants.ts`, `scripts/qa-compare.mjs`; `npm run lint`, `npm run check:types`.
- `graph-it check-architecture` (0 violations, 0 unmatched), `npm run build`, `npm run aidd:prepush`, `graph-it review-pr --base main` under fail-on-risk high.
- Not applicable, said so: A/B bench `scripts/bench-e2e.mjs` and fresh-clone corpus counts (no analyzer output change), visual outputs, corrupt cache input (no cache reader changed), complexity probe (fixed 15-file input, no loop over user input).

## 12. Open questions for julien
- Q1 (accepted by julien, with the 4th-language test): AC2 "one config entry": one scalar per language (comment prefix) plus a fixture directory as data. Is a fixture directory acceptable, given import syntax cannot be generated language-neutrally?
- Q2 (accepted, two entry points, shared stderr test): `coldwarm` in the matrix re-implements the comparison with `edgesByKind`/`edgeDelta` (file graph); `compareColdWarm` in qa-compare covers files and units on real corpora. Two entry points, one shared `reusedCache`. Accept, or force the matrix through `compareColdWarm` (needs a runner seam and a second CLI call per read)?
- Q3 (accepted): the stale-mtime limit (edit keeping mtime and size) is documented in the spec and as a `shortcut:` comment, not tested.

## 13. Changes in r2
| Julien item | Where |
|---|---|
| BLOCK neutrality text | 4 (`NEUTRAL_TEXT`, `neutralityControl`), 5 neutrality row, 8 |
| BLOCK `.graph-it` copied | header, 3, 4 `readTree`, 8 fixtures test |
| order mutant limit | 5 order row, 9 |
| ext4 claim | 2 permute |
| K per language, VacuousError | 5 (K = 1, always caught), 8 |
| shortcut comment | 2 incremental |
| output-level mutants, add/delete | 5, 9 |
| 4th language test, PR wording | 2, 8 |
| lib.rs injection rule | 4 `injectComments` (stem files only), 5 measured |
| realpathSync.native, CRLF bytes | 7, 8 |
| path.join grep test | 7, 8 |
| qa-compare coverage, 4 calls, shared stderr test | 6, 8 |
