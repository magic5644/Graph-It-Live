# #938 Complexity probe and prepush `complexity` check (spec, #932 part 2)
Status: round 3c (human override after the CPU criterion), fixes of the julien r3 review applied. Class M (as classified). Layer: scripts only; no `src/` change, no ADR, no `graphit.architecture.json` change (`scripts/` is already an element). Developer: kevin; ines reviews the metric. Anchors are symbols, re-grep before use.

## 1. AC map
| AC | Where |
|---|---|
| #938 AC1 (#932 AC3): ratio <= 2.2 at N -> 2N for every template; the probe fails on a known quadratic | 2, 3, 4, 6, 9 |
| #938 AC2 (#932 AC4): `complexity` in `aidd:prepush` only when `src/analyzer/**` changes; older reports still load | 5, 6 |
| #938 AC3 (#932 AC6): no change under `src/`; VSIX unchanged | 7 |
| #938 AC4 (#932 AC7): unit tests per new function, touched files >= 80 % | 8, 10 |

## 2. Dependencies for the human (read first)
At 10c10cd7 (before #945) the probe found two TS shapes failing on V8 counts (`chain`, `nest`) and the third (`same-name`, D2) is now out of scope (status below). The threshold 2.2 is never weakened. Measured on `dist/graph-it.js` at HEAD (10c10cd7), metric of section 4 (base = same shape at N=1), default `n` of section 3, N -> 2N:

| Shape (TypeScript) | Script | Ratio | netN -> net2N | Cause |
|---|---|---|---|---|
| `chain`: `this.m() + this.m() + ...` in one expression, n=400 | astWorker.js | 3.48 | 3.99 M -> 13.9 M | D1: `SymbolAnalyzer.addPropertyAccessCall` calls `getFirstAncestor` once per `this.m()`; a left-nested `a + b + ...` has depth N (n=800: 3.70) |
| `nest`: depth 200 parentheses, 800 `this.m()` as arguments, n=200 | astWorker.js | 3.51 | 7.84 M -> 27.5 M | D1, same cause (depth and calls together) |

- **Status (2026-12-16):** D1 fixed by #945 (PR #947): `chain` and `nest` pass at HEAD. D2 closed as a TypeScript limit (#946): the binder adds each declaration with `appendIfUnique` (O(N²) per name), bounded by the 1 MiB file cap (989 KiB: 3.1 s vs 0.79 s distinct); the human chose to accept it, so the probe ships **no `typescript/same-name` shape** (the five other languages keep theirs). Every shipped shape must pass at HEAD.
- D1 and D2 were separate bugfixes in `src/analyzer/` (outside this PR, AC3). The human decides the order: (a) fix first, then #938 merges with a green probe at HEAD (recommended: the first later PR touching `src/analyzer/**` would otherwise go red for a cause it did not create); (b) merge #938 first, probe red at HEAD. This PR changes no `src/analyzer` file, so its own prepush skips `complexity` either way.
- `--skip complexity=<reason>` (existing prepush mechanism, recorded in the report) is the only escape; the spec adds no other.
- D3 (template trap, not a product bug): a Python block nested by indentation grows the input by N^2 bytes, and tree-sitter work followed it (ratio 4.29). Rule R2 rejects such a template instead of reporting a false quadratic. Python nests by expression.

## 3. Template files
Location: `scripts/complexity/<language>.json`, one per language, `<language>` = file stem. Languages (those with a tree-sitter or ts-morph path): `typescript`, `python`, `go`, `rust`, `java`, `csharp`. Vue, Svelte, GraphQL, TOML are out (no scope/symbol walk of their own); say so in the PR. `scripts/**` is in `.vscodeignore`; the folder never enters the VSIX.

```ts
// scripts/complexity-probe.mjs (JSDoc @typedef; no .d.ts, no src/shared: this is tooling)
interface ComplexityTemplate {
  language: string;            // equals the file stem, [a-z]{2,20}
  file: string;                // generated file name, e.g. "a.ts"; basename only, [A-Za-z0-9_.-]{1,64}
  shapes: ComplexityShape[];   // 1..16
}
interface ComplexityShape {
  name: string;                // [a-z0-9-]{1,40}, unique in the template
  kind: 'repeat' | 'nest';
  command?: 'scan' | 'call-graph';  // default 'scan'
  entry?: string;              // call-graph only: symbol queried (required there)
  n: number;                   // base size N, integer 50..8000; the probe also runs 2N (R3 bounds the bytes)
  head: string; tail: string;  // emitted once, "" allowed
  unit: string;                // repeat: the item; nest: the opener of level i. "{i}" = 0-based index
  separator?: string;          // repeat: between items; nest: between core items (default "")
  core?: string;               // nest only: innermost item
  coreScale?: number;          // nest only: integer 0..16, default 0 = core once; k>0 = core emitted k*N times
  coreHead?: string;           // nest only: once, before the core items ("" default)
  coreTail?: string;           // nest only: once, after the core items ("" default)
  close?: string;              // nest only: closer, emitted N times after coreTail (required for nest)
}
```
Rendering: repeat = `head`, `unit` x N (separator between), `tail`. Nest = `head`, `unit` x N, `coreHead`, `core` x (coreScale = 0 ? 1 : coreScale * N) (separator between), `coreTail`, `close` x N, `tail`. The only substitution is `{i}` by plain `replaceAll`; no eval, no template engine, no other placeholder. "Doubled input" = N -> 2N (count and depth together: a nest scales both). Why `coreHead`/`coreTail`/`coreScale`: a flat `a + b + ...` core is itself left-nested and adds N levels of tree; an argument list `this.m(this.m(), this.m(), ...)` does not, so depth stays at N levels of parentheses (measured, section 8).

Rules a template must meet (checked at load, exit 2 with the template, shape and rule named):
- R1 Size bounds: template file <= 64 KiB (stat before read); every string field <= 4096 chars; `shapes` 1..16; `n` 50..8000; `coreScale` 0..16.
- R2 Linear input: bytes(2N) / bytes(N) within [1.8, 2.2]. This rejects indentation nesting. R2 and R3 run on the effective n (after `--n`): a small `--n` can fail R2 on a shape with a long head (exit 2, honest).
- R3 Below the analyzer's own caps: bytes(2N) <= 900 KiB (analyzer refuses over 1 MiB, `MAX_EXTRACT_SOURCE_BYTES`), computed arithmetically before any string is built: `head + tail + coreHead + coreTail + N * (len(unit) + 4 * count("{i}") + len(close)) + coreCount * (len(core) + len(separator))`, with 2N. Depth cannot be computed from text. Cap located on HEAD (`MAX_AST_DEPTH` = 1000 tree levels, `src/analyzer/callgraph/extractLimits.ts`; the same constant is in 1e7f155c, and 45ab72c9 has no cap but its section 9 shape is `repeat`): the `nest` shape (parentheses as levels, `call(` core of 4N calls) runs at 980 levels and is refused at 1000 in all six languages (`Symbol 'run' not found`). The lowest refused level is therefore > 980 for every language. Rule: a nest shape's 2N <= 0.8 x 980 = 784 levels, so `n <= 392`; the shipped default `n` = 200 (2N = 400) sits at 41 % of the cap. The `templates` test asserts `2 * n <= 784` for every nest shape. (The earlier "600 refused" figure came from the dropped `call-nest` shape, which nests calls, not parentheses.) A refusal at run time is exit 2 (child failure, section 5), never a pass.
- R4 Not vacuous (run time): see `verdict` in section 4; a refused or flat run is `no-work` and FAILS (exit 1).
- R5 Names: `file` is a basename (`path.basename(file) === file`), written inside the tmp workspace only.

Shapes per template (names fixed so the PR and the A/B refer to them): `repeat-distinct` (control, expected linear), `same-name` (N items, same name, no `{i}` in the name), `nest` (depth N and 4N self-calls as arguments, `command: call-graph`, `entry: run`), and TypeScript also `chain` (D1) and `plain` (`return 1 + 1 + ... + 1;` in a method, `kind: repeat`, unit `1`, separator ` + `, `command: scan`, n=4000: the #945 descendant-generator quadratic, seen only by the CPU signal of section 4). Total 6 x 3 + 2 - 1 = 19 shapes: `typescript/same-name` is not shipped (TypeScript binder limit, #946, section 2). `call-nest` (`this.m(this.m(...))`) and `fluent-chain` (`this.m().m()`) are **not shipped**: both were refused by the depth cap at n=200 and n=400 (C#, `Symbol 'run' not found`) and `nest` already fails both old builds of section 9.

Defaults (all measured on HEAD, section 8): `repeat-distinct` and `same-name` n=1600, `nest` n=200, `chain` n=400, `plain` n=4000. Files: typescript `a.ts`, python `a.py`, go `a.go`, rust `a.rs`, java `A.java`, csharp `A.cs`. Shape texts: Kevin takes them from `.claude/aidd-state/938/ines-repro/genlang.mjs` (nest: class or function `run` plus a second type `B` with the same method name `m`, so the receiver lookup has work) and from the JSON samples in section 9.

## 4. Metric (Ines, work-metric-v8-coverage)
Work, not time: V8 block coverage. Run the CLI (argv below) with `NODE_V8_COVERAGE=<dir>`; read every JSON of `<dir>`; for each script not starting with `node:` and not empty, sum `count` of **every range of every function** (calls alone are blind to a loop inside one function: ts-morph regression 9e8228bf^ is 1.98 on calls, 3.93 on ranges). Group by script basename (`graph-it.js`, `astWorker.js`, `web-tree-sitter.cjs`: workers write their own file; never group `node_modules` into one bucket: the tree-sitter work lives in `web-tree-sitter.cjs`).

Argv, `execPath` + args, no shell, child cwd = the workspace, workspace = `<root>/ws-<k>`:
Every argv below is prefixed with `'-r', <repo>/scripts/complexity-cpu.cjs` before `cli` (section 4 CPU signal).
- `scan`: `[cli, 'scan', '-w', ws]`.
- `call-graph`: `[cli, 'tool', 'query_call_graph', '--filePath', <file>, '--symbolName', <entry>, '--direction', 'callees', '--depth', '1', '-w', ws]` (`scan` does not run the call-graph extractor: measured flat on 538d351d^).

- Net work: `net = run(shape at N) - run(shape at 1)` per script, and `run(shape at 2N) - run(shape at 1)`. The base is the same shape and command at N=1 (4 runs per shape), so wasm and grammar load, worker start and every per-language constant are netted; a flat "empty workspace" base would leave them in (python 1.5 M, C# about 1 M at n=200).
- Per script: `netN`, `net2N` (each `max(0, run - base)`). A script is **considered** when `max(netN, net2N) >= 200_000` (below that it is startup noise; testing the max keeps a script that is flat at N and grows at 2N). Script ratio = `net2N / max(netN, 1)`.
- `verdict(scripts, { maxRatio, cpu })` (`cpu: { netN: number; net2N: number }`): `fail` if any considered script ratio > `maxRatio`, or the CPU criterion fails (above); `Verdict.cause` names it (default 2.2; report the maximum ratio and its script). Else `no-work` if no script is considered or the maximum considered ratio < 1.5 (the analyzer refused the input or did nothing: a cap hit never reads as a pass). Else `pass`.
- **CPU signal (second criterion, decided with the human after #945):** V8 block counts are blind to work done inside native code, e.g. ts-morph's nested `yield*` delegation (O(depth) per node): on 10c10cd7 `typescript/plain` reads ranges 2.00 but CPU 3.95-3.98 (scan, n=4000, two runs). Each child runs with `-r <repo>/scripts/complexity-cpu.cjs`. Worker threads inherit `-r` (default `execArgv`; checked: the preload runs once in main, once per worker), so the preload acts only when `isMainThread`: on `exit` it writes `(user + system) / 1000` of `process.cpuUsage()` (whole process, worker threads included) with `writeFileSync` to `GRAPH_IT_PROBE_CPU_OUT` = `<root>/cpu-<k>` (inside the tmp root, removed before the run so a stale file never counts). `measureRun` checks the child exit code first (non-zero = the stderr `ProbeError`), then reads the file: missing or not a finite number >= 0 = `ProbeError` (exit 2). A SIGKILLed child writes nothing and is already exit 2. `cpuNetN = cpu(N) - cpu(1)`, `cpuNet2N = cpu(2N) - cpu(1)`, each `max(0, ...)`. **Judged** only when `cpuNet2N >= CPU_FLOOR_MS = 500`: measured noise is ±0.03 at >= 700 ms net but ±0.12 at 150 ms; a linear shape at HEAD stays small (plain 149 ms, not judged), a quadratic one grows past the floor (8.5 s). Judged and `cpuNet2N / max(cpuNetN, 1) > CPU_MAX_RATIO = 2.5` -> `fail` (linear measured 1.45-1.85: `plain` scan n=8000 and `distinct` explain n=6400; quadratic 3.88 `plain` explain n=4000 and 3.95-3.98 `plain` scan n=4000, both on 10c10cd7). At HEAD every measured shape stays under the floor: cpuNet2N 75-457 ms for the 10 python, go, rust, java, csharp `repeat-distinct` and `nest` shapes at default n, 161 ms for `typescript/plain`, so no measured shape is judged on CPU at HEAD (the TS `repeat-distinct`, `nest`, `chain` and the five `same-name` shapes are measured in the PR table; the section 8 stop rule covers a surprise) and the criterion starts judging only when a shape gets several times slower. Not judged -> reported `cpu n/j`, never a pass or fail on its own. Both constants exported, no flag (`shortcut: fixed CPU floor and threshold, add flags if a machine needs another floor`). The 2.2 V8 threshold is unchanged.
- Default n floor (what makes the noise floor irrelevant): at HEAD the best script of every shipped shape has `netN >= 1_000_000` at its default `n` (section 8 table; asserted by the real-build test). `--n` below that is allowed (smoke runs) and still honest through the 200_000 script floor.
- Known ceilings (Theo review): a quadratic confined to a script under the 200_000 floor is not judged while another script is; a quadratic term under about 20 % of the linear work at N stays under 2.2; coverage is merged by script basename (bundle names are distinct).
- One shape per workspace, one workspace per size: batching languages hides a quadratic in a mix. Sequential; `shortcut: no parallel jobs, add --jobs if prepush time becomes a complaint`.
- Cost: 3 child runs per shape (N=1, N, 2N), each 0.5-1.5 s wall at HEAD (6-7 s for the old build on the C# nest): 19 shapes, about 60-75 s estimated from the measured runs; section 8 gates the real total at 120 s.
- Headroom measured at HEAD: every control and `nest` shape of every language is 1.99-2.03 on its best script (section 8). The tightest is `go/repeat-distinct` at 2.03, 0.17 under the threshold. Threshold 2.2 stays; the probe never raises it to make a shape pass.

## 5. Probe CLI and exit codes
`node scripts/complexity-probe.mjs [--language <a,b>] [--shape <name>] [--n <int>] [--max-ratio <num>] [--cli <path>] [--json] [--keep]`
- `--cli`: the `graph-it.js` to measure (default `dist/graph-it.js`). Used for the A/B on an old build (section 9). Resolved with `path.resolve` against the probe's cwd before any spawn (the child runs with cwd = the workspace, so a relative path would break); `checkComplexity` passes `path.join(ROOT, 'dist', 'graph-it.js')`. Must be an existing file; spawned with `spawn(process.execPath, ...)`, no shell. The sibling `astWorker.js` must exist too (exit 2 otherwise).
- `--language`, `--shape`: filter; an unknown name or a filter selecting 0 shapes is exit 2 (never an empty success). `--n` overrides every shape's N (50..8000). `--max-ratio` in (1, 10].
- Output: one line per shape, `PASS|FAIL|NO-WORK <language>/<shape> ratio <x.xx> (<script> <netN> -> <net2N>) cpu <x.xx|n/j> (<cpuNetN> -> <cpuNet2N> ms)`, then a summary. `--json` prints `ComplexityReport` only.
- Exit: 0 every selected shape `pass`; 1 at least one `fail` or `no-work`; 2 usage, template rule, missing build, child failure, child or total timeout, unreadable or over-cap coverage, interruption.
- A child that exits non-zero (CLI error on the generated file, depth refusal) is exit 2 with the last 400 chars of stderr (a refused file must not produce work counters that read as a pass).

```ts
type ScriptCounts = Record<string, number>;      // script basename -> summed range counts
interface MeasureResult { counts: ScriptCounts; cpuMs: number; } // cpuMs from the preload, whole child process
interface ScriptNet { script: string; netN: number; net2N: number; }
type ShapeStatus = 'pass' | 'fail' | 'no-work';
interface Verdict { status: ShapeStatus; cause: 'v8' | 'cpu' | 'v8+cpu' | null; ratio: number; script: string; netN: number; net2N: number; cpuRatio: number | null; cpuNetN: number; cpuNet2N: number; } // cpuRatio null = not judged // ratio 2 decimals; script '' when none considered
interface ShapeResult extends Verdict { language: string; shape: string; n: number; }
interface ComplexityReport { ok: boolean; maxRatio: number; cli: string; elapsedMs: number; shapes: ShapeResult[]; }

interface MeasureRequest {
  cli: string; command: 'scan' | 'call-graph'; entry?: string;
  file: string; text: string;       // generated file name and content
  root: string; k: number;          // tmp root and run index: workspace <root>/ws-<k>, coverage <root>/cov-<k>
  timeoutMs: number; signal?: AbortSignal;
}
interface RunProbeOptions {
  cli: string; maxRatio: number;
  languages?: string[]; shape?: string; n?: number; keep?: boolean;
  templatesDir?: string;            // default scripts/complexity (tests)
  deadlineMs?: number;              // total budget, default 600_000
  signal?: AbortSignal;             // set by main on SIGINT/SIGTERM
  measure?: (req: MeasureRequest) => Promise<MeasureResult>;  // test seam, default measureRun
  log?: (line: string) => void;
}
class ProbeError extends Error { readonly exitCode: 2; }     // every exit-2 cause
```
Exported functions (pure unless marked): `parseTemplate(text: string, stem: string): ComplexityTemplate`, `renderShape(shape: ComplexityShape, n: number): string`, `checkInputSize(shape: ComplexityShape): void` (R2, R3; throws `ProbeError`), `sumCoverage(dir: string): ScriptCounts` (I/O), `netWork(counts: ScriptCounts, base: ScriptCounts): ScriptCounts`, `pairNets(netN: ScriptCounts, net2N: ScriptCounts): ScriptNet[]`, `verdict(scripts: ScriptNet[], options: { maxRatio: number; cpu: { netN: number; net2N: number } }): Verdict`, `measureRun(req: MeasureRequest): Promise<MeasureResult>` (I/O, async), `runProbe(options: RunProbeOptions): Promise<ComplexityReport>` (I/O), `parseArgs(argv: string[]): ParsedArgs`, `main(argv: string[]): Promise<number>` (returns the exit code; the only place that registers signal handlers).

Bounds on the I/O:
- **Child**: `spawn` (async), stdout ignored, stderr kept to the last 1 MiB (truncating buffer, no `maxBuffer` throw), per-run timeout `min(120_000, remaining deadline)` then `child.kill('SIGKILL')` and exit 2.
- **Total deadline**: `runProbe` computes `deadline = start + deadlineMs` (600 s); before each run `remaining = deadline - now`; `remaining <= 0` throws `ProbeError('total time budget exceeded: <n> of <m> shapes done')`, exit 2.
- **Coverage**: folder <= 64 JSON files; each file stat-checked <= 128 MiB before `readFileSync`; **aggregate** of the stat sizes of one run <= 256 MiB, checked over all files before any read (observed 10-23 MB per run); over any cap = `ProbeError`, exit 2, not skipped. One generated file per workspace (<= 900 KiB). Coverage folder removed right after its run (43 MB per run), so the total on disk stays one run.
- **Signals**: `main` registers `SIGINT` and `SIGTERM` handlers that call `abort()` on an `AbortController` whose signal reaches `runProbe` then `spawn({ signal })`; the child is killed, `runProbe` rejects with `ProbeError('interrupted')`, its `finally` removes the root, `main` returns 2. Handlers removed on return. (Why async: a synchronous `execFileSync` cannot be interrupted, the handler would never run.)
- **Tmp**: one `mkdtempSync(path.join(os.tmpdir(), 'graph-it-complexity-'))` per probe run; each run uses `<root>/ws-<k>` and `<root>/cov-<k>`. `try/finally` removes `<root>` (`rmSync recursive force`) on success, thrown template error, child failure, timeout and abort. `--keep` skips removal and prints the path. No path from a template or flag is joined outside `<root>` (R5).

## 6. Prepush wiring (`scripts/aidd-prepush.mjs`, `scripts/aidd-state.mjs`)
- `aidd-state.mjs`: `PREPUSH_CHECKS` gains `'complexity'` (after `'coverage'`; the order of `checks` in `main` is the run order). `verifyPrepush` and `verifyHandback` compute `missing` with a new exported `REQUIRED_CHECKS = PREPUSH_CHECKS.filter((name) => name !== 'complexity')`. Reason: a report written before #938 has no `complexity` and must still load (AC2); a report is tied to `head` and `tree`, so one for the current commit comes from the current script and always carries the key. A present `complexity` with `ok:false` still lands in `failed`. `--only` reports cannot reach a step (`parseOptions` already refuses `--only` with `--report` or `--handback`), so relaxing `missing` for this one name opens no hole. Existing test `aiddState > refuses a report ... a check missing (--only run)` keeps its message (`complexity` not listed there).
- `aidd-prepush.mjs`: `checks.complexity = () => checkComplexity(files)`, in `main` after `coverage`.
  - `needsComplexity(files: string[]): boolean`: `files.some((file) => /^src\/analyzer\//.test(file))` (exported). Deleted files are not in `changedFiles` (`--diff-filter=ACMR`): a deletion-only change skips; accepted, say so in the PR.
  - Not needed: `{ ok: true, detail: 'no src/analyzer file touched' }`, the key is always written.
  - `newestMtimeMs(dir: string): number` (I/O): recursive walk of `src/` (regular files only, symlinks not followed), newest `mtimeMs`; `0` when empty.
  - `staleBuild(srcNewestMs: number, distMs: { graphIt: number | null; astWorker: number | null }): { ok: boolean; detail: string }`: stale when either dist file is missing (`null`) or `srcNewestMs` is greater than the **older** of the two. Detail: `dist/<file> is older than src/ (or missing): npm run build first`. Why all of `src/` and both files: the metric measures the build; `main` merged in changes files outside the touched list, and the extraction code runs in `astWorker.js`; a stale build is a false pass. A false stale only forces a rebuild.
  - `checkComplexity(files: string[], deps?: { runProbe: typeof runProbe; newestMtimeMs: (dir: string) => number; statMtimeMs: (file: string) => number | null }): Promise<{ ok: boolean; detail?: string; skipped?: string }>`: not needed -> above; stale -> `{ ok: false, detail }`; else `await runProbe({ maxRatio: 2.2, cli: path.join(ROOT, 'dist', 'graph-it.js') })` (no `signal`: a SIGTERM to prepush can leave the tmp root and one child for up to the 120 s child timeout; accepted, the tmp root is under `os.tmpdir()`) (imported, no spawn) and `complexityResult(report: ComplexityReport)` (exported): ok -> `{ ok: true, detail: '<k> shape(s), max ratio <x.xx>' }`; else `ok:false` with the first 3 failing `language/shape ratio <x.xx>` (V8) and/or `cpu <x.xx>` (when `cause` includes `cpu`), so a CPU-only fail never shows only a V8 ratio under 2.2, plus `Rerun: node scripts/complexity-probe.mjs --language <l> --shape <s>`. A thrown `ProbeError` (or any error) is `ok:false`, detail = the message. Report entry shape stays `{ ok, detail }` or `{ ok, skipped }`: no new field.
- `parseOptions` message `Checks: ...` lists `complexity` through `PREPUSH_CHECKS`. Docs: grep `bidi, e2e` and the check list in `.claude/rules/agent-workflow.md`, `.claude/FRAMEWORK.md`, `.claude/commands/aidd-*.md` and add `complexity` (one clause: runs when `src/analyzer/**` changes).
- `vitest.config.mts` `coverage.include` gains `scripts/complexity-probe.mjs` (like `scripts/aidd-state.mjs`) so AC4 is measured.

## 7. AC3 proof
`git diff --name-only origin/main` has no `src/` path; `npm run package:verify` unchanged; `scripts/complexity/*.json` and the probe are excluded by `.vscodeignore` `scripts/**` (checked with `npx vsce ls | grep complexity` empty).

## 8. Definition of Done
Measured on HEAD (10c10cd7) with the section 4 metric, `dist/graph-it.js`, default `n`, N -> 2N. Best script per shape (script, netN -> net2N, ratio):

| Language | repeat-distinct (n=1600) | same-name (n=1600) | nest (n=200, call-graph) |
|---|---|---|---|
| typescript | astWorker 10.75 M -> 21.55 M, 2.00 | not shipped (#946: 11.79 M -> 33.84 M, 2.87, TypeScript binder) | astWorker 7.84 M -> 27.53 M, **3.51 (D1)**; chain n=400: 3.99 M -> 13.91 M, **3.48 (D1)** |
| python | web-tree-sitter 6.54 M -> 13.10 M, 2.00 | 6.59 M -> 13.14 M, 1.99 | 4.72 M -> 9.44 M, 2.00 |
| go | web-tree-sitter 1.66 M -> 3.37 M, 2.03 | 1.67 M -> 3.34 M, 2.01 | 1.71 M -> 3.41 M, 2.00 |
| rust | web-tree-sitter 9.33 M -> 18.69 M, 2.00 | 9.34 M -> 18.67 M, 2.00 | 3.34 M -> 6.68 M, 2.00 |
| java | web-tree-sitter 1.67 M -> 3.37 M, 2.01 | 1.70 M -> 3.37 M, 1.99 | 2.40 M -> 4.81 M, 2.00 |
| typescript/plain (n=4000, scan) | astWorker 3.70 M -> 7.40 M, 2.00 (V8, >= 1 M floor); CPU 102 -> 161 ms, n/j | | |
| csharp | web-tree-sitter 19.74 M -> 39.50 M, 2.00 | 19.79 M -> 39.54 M, 2.00 | 8.64 M -> 17.30 M, 2.00 |

(Values from the PoC runs of this spec; Kevin re-measures and pastes the real probe table in the PR body; any difference above 0.05 on a ratio is reported.) Every netN of the best script is >= 1.66 M, above the 1_000_000 floor of section 4. `java` and `go` nest at `coreScale` 1 (200 calls) gave 0.74 M and 0.53 M: that is why `coreScale: 4` is in the templates.

- Every shipped shape is `pass` at HEAD (D1 fixed by #945), with the ratio of the PR body table; 0 regression vs `main` (no change under `src/`).
- CPU proof: on 10c10cd7, `typescript/plain` is `FAIL` on CPU (>= 3.0; measured 3.95-3.98 scan n=4000, ranges 2.00); at HEAD it passes (CPU not judged, 149 ms net). At HEAD no shape fails on CPU; the PR table gives every shape's CPU ratio or `n/j`. A shape judged on CPU at HEAD with ratio >= 2.2: stop and report to the human; never tune 2.5 or 500 ms.
- D1 proof: on the commit before #945 (10c10cd7), `typescript/chain` >= 3.0 (3.48) and `typescript/nest` >= 3.0 (3.51) `FAIL`; at HEAD both pass at <= 2.2.
- A/B (historic quadratics, section 9): both old builds exit 1 with a FAIL on a named shape, ratio >= 3.0; HEAD passes that shape.
- Probe total wall time for all 19 shapes at HEAD <= 120 s on the dev machine (gate, reported in the PR; `ComplexityReport.elapsedMs`). Over 120 s = report to the human, no shape dropped, no N lowered.
- Unit tests green; `scripts/complexity-probe.mjs` >= 80 % lines.
- Never traded: the 2.2 threshold; the TS `chain` and `nest` shapes (`typescript/same-name` dropped by the human, #946); R4 (no vacuous pass); R2 (no false quadratic from indentation); `src/` untouched.

## 9. Historic quadratics as regression proof
Procedure (recorded in the PR body, not in CI: an old build cannot be built in CI), run once by Kevin (done once by Paul for this spec, worktrees removed). `$TMP` = `os.tmpdir()` based `mktemp -d`:
`git worktree add --detach $TMP/old <Parent>` (the SHA of the Parent column, not `<sha>^`: for 475a0cbe the red build is 10c10cd7), `(cd $TMP/old && npm ci --ignore-scripts && node esbuild.js --cli-only)` (4 s each; symlinking `node_modules` is not used, lockfiles differ between SHAs), `node scripts/complexity-probe.mjs --cli $TMP/old/dist/graph-it.js --language <l> --shape <s>`, then `git worktree remove --force $TMP/old && git worktree prune`.

| Commit | Parent | Shape and argv | Ratio on parent | Ratio at HEAD |
|---|---|---|---|---|
| 538d351d (#913, `.parent` climbs per capture) | 1e7f155c | `csharp/nest`, `[cli, 'tool', 'query_call_graph', '--filePath', 'A.cs', '--symbolName', 'run', '--direction', 'callees', '--depth', '1', '-w', ws]` n=200 | web-tree-sitter 17.36 M -> 55.88 M, **3.22** (graph-it.js 2.80); same on 2 runs | 2.00 |
| 475a0cbe (#945, ts-morph `getDescendantsOfKind` nested generators) | 10c10cd7 (main before PR #947, not the direct parent 0c3c9548) | `typescript/plain`, `[cli, 'scan', '-w', ws]` n=4000 | CPU net 2.15 s -> 8.56 s, **3.95-3.98** (ranges 2.00: V8 blind) | CPU n/j (0.10 s -> 0.15 s) |
| 9e8228bf (#774, ts-morph `getStartLineNumber` per symbol) | 45ab72c9 | `typescript/repeat-distinct`, `[cli, 'scan', '-w', ws]` n=1600 | astWorker 146.7 M -> 573.0 M, **3.91** | 2.00 (10.75 M -> 21.55 M) |

Other languages on 1e7f155c, `nest`, n=200, same argv with the file name of section 3: typescript 3.76 (web-tree-sitter; also FAIL at HEAD by D1), python 3.45, java 3.78, rust 3.46 (graph-it.js; web-tree-sitter 3.28), csharp 3.22, **go 2.01 (not exposed: 538d351d lists no Go scope site, so no FAIL is expected)**. Expected exit on 1e7f155c: 1, FAIL on csharp, python, java, rust, typescript nest, PASS go. On 45ab72c9 `same-name` stays 2.87 (D2 is not from #774).

Template JSON for the two shapes (the others follow the same form):
```json
{ "name": "nest", "kind": "nest", "command": "call-graph", "entry": "run", "n": 200,
  "head": "class A {\n void m() {}\n int run() { return ", "unit": "(",
  "coreHead": "this.m(", "core": "this.m()", "separator": ", ", "coreScale": 4, "coreTail": ")",
  "close": ")", "tail": "; }\n}\nclass B {\n void m() {}\n}\n" }
{ "name": "repeat-distinct", "kind": "repeat", "n": 1600, "head": "", "tail": "\n",
  "unit": "export function f{i}(a: number) { return a + {i}; }", "separator": "\n" }
```
(first in `csharp.json`, file `A.cs`; second in `typescript.json`, file `a.ts`.) If a later change moves a ratio on the old build below 3.0, the shape is not weakened: stop and report.

## 10. Tests
All in `tests/scripts/complexityProbe.test.ts` unless noted. Real child runs only under `describe.runIf(existsSync('dist/graph-it.js'))`, otherwise injected `measure` stubs. No Windows-illegal escapes in names or paths (prepush `windows` check): `path.join`, `os.tmpdir()`.

| Test | AC |
|---|---|
| complexityProbe > parseTemplate > accepts a valid template and applies defaults (`command` scan, `separator` "", `coreScale` 0) | AC1 |
| complexityProbe > parseTemplate > rejects stem different from `language` | AC1 |
| complexityProbe > parseTemplate > rejects n 49 and 8001, accepts 50 and 8000; rejects coreScale 17, accepts 16 | AC1 |
| complexityProbe > parseTemplate > rejects a string field of 4097 chars, accepts 4096 | AC1 |
| complexityProbe > parseTemplate > rejects 17 shapes, 0 shapes, duplicate shape name, bad name charset | AC1 |
| complexityProbe > parseTemplate > rejects a `file` holding a path separator or `..` | AC1 |
| complexityProbe > parseTemplate > rejects nest without `close`, call-graph without `entry` | AC1 |
| complexityProbe > parseTemplate > rejects invalid JSON and a file over 64 KiB (stat before read) | AC1 |
| complexityProbe > renderShape > repeat: N items, separator between, `{i}` 0-based | AC1 |
| complexityProbe > renderShape > nest: N openers, core once when coreScale 0, closers balanced | AC1 |
| complexityProbe > renderShape > nest with coreScale 4: 4N core items, coreHead and coreTail once, separator between | AC1 |
| complexityProbe > renderShape > leaves other braces and `$` untouched (`{x}`, `${a}`) | AC1 |
| complexityProbe > checkInputSize > rejects an indentation nest (bytes ratio 4) with rule R2 | AC1 |
| complexityProbe > checkInputSize > accepts repeat (ratio 2.0) and bounds 1.8 / 2.2 inclusive | AC1 |
| complexityProbe > checkInputSize > rejects 2N over 900 KiB before building the string (core terms counted) | AC1 |
| complexityProbe > sumCoverage > sums every range of every function per script basename, skips `node:` and empty URLs | AC1 |
| complexityProbe > sumCoverage > keeps `web-tree-sitter.cjs` apart from other `node_modules` scripts | AC1 |
| complexityProbe > sumCoverage > merges several JSON files (main plus worker) | AC1 |
| complexityProbe > sumCoverage > a calls-only quadratic (fixture: loop range inside one function) gives ratio > 3 on ranges, 2.0 on `ranges[0].count` | AC1 |
| complexityProbe > sumCoverage > refuses a JSON over 128 MiB, a folder over 64 files and an aggregate over 256 MiB before reading any file (exit-2 error) | AC1 |
| complexityProbe > sumCoverage > a truncated coverage JSON is a `ProbeError`, not a skip | AC1 |
| complexityProbe > netWork > subtracts the base per script, never below 0, script missing in base counts 0 | AC1 |
| complexityProbe > pairNets > unions the scripts of N and 2N, a script only in 2N has netN 0 | AC1 |
| complexityProbe > verdict > linear (net 1.0 M -> 2.0 M) passes at 2.0 | AC1 |
| complexityProbe > verdict > quadratic (1.0 M -> 4.0 M) fails; 2.2 passes, 2.21 fails | AC1 |
| complexityProbe > verdict > flat work (net 1.0 M -> 1.1 M) is `no-work` | AC1 |
| complexityProbe > verdict > late quadratic (netN 150_000, net2N 900_000) is considered and fails | AC1 |
| complexityProbe > verdict > script with max(netN, net2N) under 200_000 is ignored (2_448 -> 31_918 does not fail); all under floor is `no-work` | AC1 |
| complexityProbe > verdict > picks the maximum ratio over considered scripts and names it | AC1 |
| complexityProbe > verdict > CPU: cpuNet2N 499 ms is not judged (cpuRatio null) whatever the ratio; 500 ms judged; ratio 2.5 passes, 2.51 fails even when every V8 ratio is 2.0 | AC1 |
| complexityProbe > parseArgs > `--n` 49 and 8001 rejected, 50 and 8000 accepted | AC1 |
| complexityProbe > runProbe > stub `measure` with linear V8 counts and quadratic `cpuMs` (cpuNetN 600, cpuNet2N 2400 ms) gives `ok:false`, `cause: 'cpu'` | AC1 |
| complexityProbe > main > output line prints `cpu n/j` when not judged and `cpu <x.xx>` when judged | AC1 |
| aiddPrepush > complexityResult > CPU-only fail prints `cpu <x.xx>` in the detail | AC2 |
| complexityProbe > verdict > CPU fail and V8 fail both reported (`cause: 'v8+cpu'`); CPU not judged never turns a V8 fail into a pass | AC1 |
| complexityProbe > measureRun > the CPU preload writes a positive number (real child); a child that writes no CPU file is a `ProbeError`; a child exiting 1 reports its stderr, not "no CPU value" | AC1 |
| complexityProbe > cpu preload > `scripts/complexity-cpu.cjs` in a child that starts 2 workers: the file is written once (main only, workers write nothing), value >= the 300 ms busy loop run in a worker | AC1 |
| complexityProbe > measureRun > spawns without a shell, argv of `scan` and of `call-graph` as section 4, `NODE_V8_COVERAGE` set, returns summed counts (real child, fixture CLI script) | AC1 |
| complexityProbe > measureRun > a child exiting 1 is a `ProbeError` carrying the last 400 chars of stderr | AC1 |
| complexityProbe > measureRun > a child writing 5 MiB on stderr does not throw (truncated buffer) and a clean exit still counts | AC1 |
| complexityProbe > measureRun > a child over `timeoutMs` is killed and gives exit 2 | AC1 |
| complexityProbe > measureRun > an aborted signal kills a running child (real `node -e` sleeper) and rejects | AC1 |
| complexityProbe > runProbe > a stub `measure` building a quadratic gives `ok:false`, exit 1 (known quadratic case) | AC1 |
| complexityProbe > runProbe > a stub `measure` that throws gives a `ProbeError`, never a pass | AC1 |
| complexityProbe > runProbe > runs 3 measures per shape (N=1, N, 2N base included) in sequence | AC1 |
| complexityProbe > runProbe > `deadlineMs` 0 / elapsed budget gives `ProbeError('total time budget exceeded')` and the root is removed | AC1 |
| complexityProbe > runProbe > removes the tmp root after success, failure, template error, timeout and abort | AC1 |
| complexityProbe > runProbe > abort mid-run rejects with `interrupted` and the root is gone | AC1 |
| complexityProbe > runProbe > `--keep` leaves the root and prints it | AC1 |
| complexityProbe > parseArgs > defaults (2.2, dist/graph-it.js); `--max-ratio` 1 and 11 rejected; unknown option rejected | AC1 |
| complexityProbe > main > unknown `--language`/`--shape` and an empty selection exit 2 | AC1 |
| complexityProbe > main > a missing `--cli` and a missing sibling `astWorker.js` exit 2 | AC1 |
| complexityProbe > main > `--json` prints one parseable `ComplexityReport` | AC1 |
| complexityProbe > main > SIGINT handler registered then removed on return, returns 2 on abort | AC1 |
| complexityProbe > templates > every `scripts/complexity/*.json` parses and passes R1-R3, the 6 languages are present, 19 shapes, every nest has `2 * n <= 784` (R3) | AC1 |
| complexityProbe > real build > (V8 verdict only: a `cause: 'cpu'` fail is ignored here, the CPU criterion is judged by the prepush check where the probe runs alone; CI runners failed go/nest and rust/repeat-distinct on CPU only, decided with the human) `typescript/repeat-distinct` passes at `--n 100`; `netN` of the best script of every shipped shape at default n is >= 1_000_000 (skipped without dist; one `it` per language, each with an explicit timeout of 150_000 ms, never a global timeout change) | AC1 |
| aiddPrepush > needsComplexity > true for `src/analyzer/x.ts` and `src/analyzer/queries/a.scm`; false for `src/mcp`, `scripts/`, `tests/analyzer` | AC2 |
| aiddPrepush > complexityResult > ok report gives ok with count and max ratio; fail gives 3 shapes and the rerun command | AC2 |
| aiddPrepush > staleBuild > src newer than `graph-it.js` is stale; newer than `astWorker.js` only is stale | AC2 |
| aiddPrepush > staleBuild > a missing dist file is stale; both dist files newer than src passes; empty src (0) passes | AC2 |
| aiddPrepush > newestMtimeMs > finds a file outside `src/analyzer` (main merged in), ignores symlinks, 0 on an empty dir | AC2 |
| aiddPrepush > checkComplexity > no analyzer file gives ok without calling `runProbe` | AC2 |
| aiddPrepush > checkComplexity > stale build gives `ok:false` and does not call `runProbe` | AC2 |
| aiddPrepush > checkComplexity > probe ok gives `ok:true` with count and ratio; probe fail gives `ok:false` with 3 shapes | AC2 |
| aiddPrepush > checkComplexity > a thrown `ProbeError` gives `ok:false` with its message | AC2 |
| aiddPrepush > parseOptions > `--only complexity` accepted | AC2 |
| aiddState > verifyPrepush > loads a report without `complexity` (written before #938) | AC2 |
| aiddState > verifyPrepush > refuses a report with `complexity` `ok:false` (`failed checks: complexity`) | AC2 |
| aiddState > verifyHandback > loads without `complexity`, refuses it failed | AC2 |
| aiddState > PREPUSH_CHECKS > holds `complexity`; `REQUIRED_CHECKS` does not | AC2 |

## 11. Hand-back checks
From `.claude/rules/agent-workflow.md` § Rounds and Token Budget:
- `npx vitest run tests/scripts/complexityProbe.test.ts tests/scripts/aiddPrepush.test.ts tests/scripts/aiddState.test.ts tests/scripts/aiddHook.test.ts`; `npm run test:coverage` (probe >= 80 %, global threshold unchanged); `npm run lint`; `npm run check:types`; Sonar on the touched `.mjs` (S3776 <= 15, no await in loop without NOSONAR on the deliberate sequential runs); `bidi` and `windows` checks via `npm run aidd:prepush -- --handback`.
- Black-box as a user: `node scripts/complexity-probe.mjs` at HEAD (expect exit 0, every shape PASS, CPU `n/j` or <= 2.5; paste the table and `elapsedMs`); `--language nope` (exit 2); `--shape` on one shape; `--json | node -e` parse; `--cli` on a missing path (exit 2); a template with bad JSON (exit 2, names the file); Ctrl-C mid-run then `ls $TMPDIR/graph-it-complexity-*` empty and no orphan `node` child (`pgrep -f graph-it.js`).
- Failure-injection checks (the corrupt-input analogue; the probe writes no cache): a template with an indentation nest (R2 message), a template whose file the analyzer refuses (child failure, exit 2), a truncated coverage JSON (exit 2), `--shape nest --n 600` (1200 levels: the analyzer refuses the depth at run time, child failure, exit 2; R3 checks bytes only), a child that writes no CPU file (exit 2).
- A/B of section 9 on both commits, ratios in the PR body. A/B per touched language: the 19 shapes at HEAD, table in the PR body.
- Prepush run on a branch that touches `src/analyzer/` (a scratch whitespace change, not committed): `complexity` runs after a build, stale-build message before it; old `prepush.json` fixture loads in `aidd-state.mjs`.
- Package: `npm run package && npm run package:verify`, zero `.map`, `vsce ls | grep complexity` empty.
- Not applicable, said so in the PR: `scripts/bench-e2e.mjs` A/B and fresh-clone corpus counts (no `src/` or analyzer change); visual outputs at >= 50 units (text only); corrupt cache input (no cache read or written); webview, E2E VS Code (no user-facing VS Code, CLI or MCP surface changes: tooling only).

## Changes in r1
| Julien item | Where |
|---|---|
| 4 floor on max, per-language constant, detection beyond TS/C#, run count | 4 (base = N=1 run, floor on max, 4 runs), 8 table, 9 per-language ratios |
| 5 deadline, aggregate cap, SIGINT, typed options | 5 (`RunProbeOptions`, deadline 600 s, 256 MiB aggregate, async spawn + signal) |
| 6 staleBuild | 6 (`newestMtimeMs` over `src/`, both dist files, typed, tests) |
| 8 same-name margin, chain n, time gate | 8 (same-name n=1600 >= 2.5, chain n=400 >= 3.0, total <= 120 s gate) |
| 9 argv and failing shape per old SHA | 9 (measured argv, ratios 3.22 and 3.91, template JSON) |
| 10 missing tests, verdict signature | 5 (`verdict(scripts, options)`), 10 (all rows added) |
| 11 notes: `callnest`, n/a lines | 3 (`call-nest` named, not shipped), 11 (n/a line) |
| r2 (main conversation): §3 depth cap, §8 margins, §10 timeout, notes | 3 (cap measured > 980 levels, n <= 392), 4 (headroom 1.99-2.03), 5 (`--cli` resolved), 6 (typed deps, no prepush signal accepted), 8 (same-name >= 2.5), 10 (150_000 ms per language), 11 (bench-e2e n/a) |
| r3 (human, after #945/#946): D1 fixed, D2 accepted as TypeScript limit | 2 (status), 3 (19 shapes, no `typescript/same-name`), 8 (all shapes pass at HEAD, D1 proof on 10c10cd7) |
| r3b (human, CPU criterion after the #945 blind spot) | 3 (`plain` shape, n up to 8000, 19 shapes), 4 (CPU signal: preload, floor 500 ms, max 2.5), 5 (`MeasureResult`, `Verdict.cpu*`, output line), 8 (CPU proof), 9 (10c10cd7 row), 10 (CPU tests) |
| r3c (julien r3 BLOCKs, human override) | 2/§1 stale text, 3 (R2/R3 on effective n), 4 (preload isMainThread, `<root>/cpu-<k>`, exit code first, HEAD CPU table), 5 (`Verdict.cause`, renderers), 8 (stop rule, plain row), 9 (Parent SHA), 10 (n 8000, CPU tests), 11 (exit 0, n=600, no CPU file) |
