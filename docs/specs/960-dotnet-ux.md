# #960 Technical spec (GATE-5 step 4) - Paul

Status: spec pending devil review (Julien; Marine for the shared message and the analyzer option). Not submitted to GATE-5.
Input: issue #960 comments 1-8, `ux.md` (Clara, option A), code read at `70efd6b7`. Items = issue numbering: 1 toast hides command, 2 toast assumes CLI, 3 large project graph + legend, 4 too-large/timeout shown as "No dependencies", 5 error shown 3 s, 6 overlays overlap, 7 error card clips, 8 List/Symbol on project file.

Real values read from code (differ from the UX examples): `FileReader` limit `DEFAULT_MAX_SIZE` = 5 MiB, read timeout `DEFAULT_TIMEOUT` = 30 s, sizes formatted by `FileReader.formatSize` (`6.3MB`, `5.0MB`). Overlay texts below use these, never a hard-coded 2 MB / 10 s: the numbers come from the error.

## 1. Shared (Kevin lands this first, one commit; Emma and Lucas build on it)
`src/shared/constants.ts` (next to `MAX_PROJECT_LINKS_SHOWN`, l.69):
```ts
export const CONTAINS_GROUP_THRESHOLD = 30;   // contains links of one project above which compiled files are grouped
export const CONTAINS_GROUP_MAX_DEPTH = 8;    // deeper folders merge into their depth-8 ancestor group (bounds the work)
```
`src/shared/messages.ts`:
```ts
ExpansionProgressMessage.status: "started" | "in-progress" | "completed" | "cancelled" | "error" | "skipped"   // l.129
export interface ViewUnsupportedMessage {              // new, added to ExtensionToWebviewMessage (l.245 union)
  command: "viewUnsupported";
  filePath: string;                                    // absolute, as symbolGraph.filePath
  requestedMode: "list" | "symbol";
  message: string;                                     // the sentence of the toast, workspace-relative file name
}
FileGraphControlsMessage { expand?: string; toggleGroup?: string }       // E2E driver; `expand` becomes optional, one of the two is set
FileGraphControlsResultMessage { expand?: string; toggleGroup?: string; clicked: boolean;
  groups?: { label: string; files: number; expanded: boolean }[]; visibleFileNodes?: number }   // read-out on every ack
```
Do not reuse `symbolEmptyState`/`emptyState`: the first is declared and never sent, the second is a text-only banner without button. Grep every `status` switch / `ExpansionProgressMessage` consumer (GraphProvider l.651, l.1448, App.tsx l.615) when widening the union.
ADR: none. Changelog line: `analyze_dependencies` (MCP, CLI `tool`, LM tool) now fails on a too-large or timed-out file instead of returning 0 dependencies (breaking for clients that relied on the empty success).

## 2. Analyzer - item 4 (Lucas; S)
Root cause: `SpiderDependencyAnalyzer.analyzeAll` catch (`src/analyzer/spider/SpiderDependencyAnalyzer.ts:68-72`) returns `[]` on `FILE_TOO_LARGE`/`TIMEOUT`; `SpiderGraphCrawler.ts:295` (depth 0 throws `expansionFailure`) never sees it. Remaining callers (indexing, reverse lookup, depth > 0 of a crawl) keep the lenient behaviour: they record skips elsewhere (`skipReason`).
```ts
// src/analyzer/types.ts - SpiderError options gain (all optional; set only where the value is known)
options?: { filePath?; cause?; sizeBytes?: number; limitBytes?: number; timeoutMs?: number }
readonly sizeBytes?: number; readonly limitBytes?: number; readonly timeoutMs?: number;
// FileReader.readFile l.96-101 passes { filePath, sizeBytes: stats.size, limitBytes: maxSize }; l.108-113 passes { filePath, timeoutMs: timeout }
// FileReader.formatSize (private, l.188) -> exported `formatByteSize(bytes)`, same output; FileReader keeps calling it.

// src/analyzer/spider/SpiderDependencyAnalyzer.ts
analyze(filePath, options?: { projectLinks?: boolean; strict?: boolean }): Promise<Dependency[]>
// strict: the catch rethrows the SpiderError (code kept, sizes kept) for FILE_TOO_LARGE/TIMEOUT instead of `return []`; default false = today.
// A cache hit returns first (a skipped file is never cached, so no stale success is possible).

// src/analyzer/utils/skippedFiles.ts
export function isSkipError(error: unknown): error is SpiderError;            // code FILE_TOO_LARGE | TIMEOUT
export function skipSentence(error: SpiderError, name: string): string;
//  too large + sizes : `${name} is too large to analyse (6.3MB, limit 5.0MB)`
//  too large, no size : `${name} is too large to analyse`            (EFBIG, workspaceText 2 MiB errors carry no sizes: never invent a number)
//  timeout + ms       : `${name} took longer than 30 s to read`      (ms >= 1000 -> `${ms/1000} s`, else `${ms} ms`)
//  timeout, no ms     : `${name} timed out while being read`
```
Vocabulary parity (`REASONS` in the same file): add `'timed out'`; `skipReason` returns it for `TIMEOUT` (today `unreadable`). `describeSkippedFiles` then says `timed out` on index status (CLI/MCP/extension), same words as the new messages. Test impact: grep `'unreadable'` assertions that feed a TIMEOUT.

`Spider.analyze(filePath, options?: { strict?: boolean })` (Spider.ts:532) and `Spider.getProjectLinks(filePath, options?: { strict?: boolean })` (Spider.ts:1069, passes to the `analyze` call at l.1070) forward the option.

`SpiderGraphCrawler.ts:278`: `analyze(filePath, { projectLinks, strict: depth === 0 })`. `expansionFailure` (l.58): when `isSkipError(reason)` return `new Error(\`Skipped: ${skipSentence(reason, basename)}. Its dependencies are not shown.\`, { cause: reason })` (basename only, no absolute path, existing rule), without the "Could not analyse" prefix. `failureReason` unchanged. The rest of the crawl (depth > 0) is lenient: a large file deeper in the crawl is reported in `notes` (A2).
Root crawl (`SpiderGraphCrawler.ts:135`): see A2.

## 3. MCP / LM / CLI - item 4 on the other surfaces (Marco S; Kevin for the LM tool and `src/cli/errors.ts`)
`src/mcp/tools/analysis.ts:29,38`: `spider.getProjectLinks(filePath, { strict: true })` and `spider.analyze(filePath, { strict: true })`; catch `isSkipError` -> `throw new SpiderError(\`Cannot analyse dependencies: ${skipSentence(e, relativePath)}.\`, e.code, { filePath, sizeBytes, limitBytes, timeoutMs })` (workspace-relative file, no absolute path). Result shape unchanged on success.
Same for `src/extension/services/LmToolsService.ts:542` (LM analyze_dependencies). Lines 1103 and 1170 of LmToolsService: Kevin reads them and applies `strict` only if the tool reports one file's dependency list to the user; note the decision in the PR.
`src/cli/errors.ts classifyError`: before the substring sniffing, `isSkipError(error)` -> `GENERAL_ERROR` with the message untouched (a file named `outside workspace.cs` must not read as a security violation). Exit code 1.
`npm run sync:tool-descriptions -- --check`: add one line to the `analyze_dependencies` description ("fails when the file is over the size limit or times out") and re-sync the LM mirror.

## 4. Extension (Kevin; M)
Files: `GraphProvider.ts`, `GraphViewService.ts`, `graphProviderServiceContainer.ts`, new `services/projectProblemsNotifier.ts`, `CommandRegistrationService.ts` (E2E commands), LM tool lines of section 3. `NodeInteractionService.ts` needs no change (errors from `crawlFrom` already reach `handleExpandNode`).

### 4.1 Items 1, 2 - toast and channel
```ts
// GraphViewService.ts (ctor arg 6, l.177 of the container)
export interface ProjectProblemsReport { file: string /* workspace-relative, `/` */; problems: readonly string[]; cli: string }
type WarnProjectProblems = (message: string, report: ProjectProblemsReport) => void;
// projectProblemsMessage(filePath, problems): `Graph-It-Live: 3 problems in the project links of App/App.csproj. First: file not found: Foo.cs`
//   (`1 problem`; first problem without trailing dot; `shown()` escaping kept; no command in the text). `cli` keeps the SHELL_SAFE_PATH / `<path>` + basename rule.
// projectProblemsNotifier.ts
export const SHOW_ALL_PROBLEMS = 'Show all problems';
export function createProjectProblemsNotifier(deps: { channel: { warn(line: string): void; show(): void }; showWarning: typeof vscode.window.showWarningMessage }):
  { notify(message: string, report: ProjectProblemsReport): void; readonly last?: { message: string; buttons: string[]; channelLines: string[]; picked: boolean }; pick(): Promise<boolean> };
```
`notify` writes the channel block when the toast is raised (not on click), one `warn` per line: `[Graph-It-Live] 3 problems in the project links of App/App.csproj:` / `  - <problem>` x N / `  CLI (needs the graph-it CLI on PATH, run from the workspace root): <cli>`; then `showWarning(message, SHOW_ALL_PROBLEMS).then(p => p === SHOW_ALL_PROBLEMS && channel.show())`. `channel.show()` already swallows a disposed channel (`extensionLogger.ts:97,164`); if `options.logger` has no `show`, add it to the logger type the container receives, not a new channel. Dedup per (root, problem set) stays in `GraphViewService.recordProjectProblems` (l.118-130). E2E command `graph-it-live.e2eProjectProblems` (arg `'pick'` runs `pick()`) returns `last`; no native toast is read.

### 4.2 Item 4 and 5 - skipped status
`GraphProvider.handleExpandNode` (l.629-705): `sendProgress` status type widened; in the catch, before the `error` branch: `if (isSkipError(e.cause)) return sendProgress('skipped', undefined, undefined, this.relativize(e.message))`, and `_lastExpansion` (l.100, l.688) gains `status: 'completed' | 'skipped' | 'error'` so E2E reads it from the existing context key. The `abort` check stays first. A skipped expansion draws nothing and does not mark the node expanded (the expand button stays; a second click re-reads the file).

### 4.3 Item 8 - project file in List/Symbol
Guard in `performDrillDown` right after `_resolveDrillDownTarget` (`GraphProvider.ts:820-822`): the resolve step already stores the requested mode and the current file (so a refresh re-shows the card); the guard runs before `_trySymbolGraphFromCache`, so no LSP call, no `_symbolGraphCache` write, no symbol history:
```ts
if (isProjectFamilyFile(resolvedFilePath)) { await this.refuseProjectFile(resolvedFilePath, targetViewMode ?? 'symbol'); return; }
// refuseProjectFile: posts ViewUnsupportedMessage { message: PROJECT_FILE_VIEW_TEXT(name) }, shows the information toast
// (`Show File View` -> executeCommand('graph-it-live.setViewModeFile')) once per (file, mode) until the active file changes, records `_lastViewUnsupported` for E2E.
```
Entry paths (all end in `performDrillDown`): `setViewModeList` l.1280, `setViewModeSymbol` l.1306, refresh l.1086 and l.1175, `_refreshAfterIndexing` l.514, router `handleDrillDown` l.457/484. Kevin runs `graph-it callers` on `handleDrillDown` and `performDrillDown` and lists any path that builds a file graph while mode is list/symbol (active-editor change): that path must reach the guard too; black-box case below. No `package.json` change (command exists). Text constant `PROJECT_FILE_VIEW_TEXT` lives in `src/shared/constants.ts` (used by toast and message, one wording).

## 5. Webview (Emma; L)
### 5.1 Items 5, 6, 7 - overlay and layout
`ExpansionOverlay.tsx`: `ExpansionState.status` + `'skipped'`; `EXPANSION_TEXT.skipped = 'Expansion skipped'`, `dismiss: 'Dismiss'`; props `onDismiss?: () => void`; buttons: running `Cancel`, completed/cancelled none, error/skipped `Dismiss`; roles and colours per ux.md 6; card `minWidth: min(260px,100%)`, `maxWidth:100%`, text column `minWidth:0`, `overflowWrap:'anywhere'`, no `nowrap`, button `flexShrink:0` wrapping below the text under 300 px. The overlay loses its own `position` (in-flow child of the right column).
`App.tsx:615-635` `handleExpansionProgress`: the 3 s timer (`EXPANSION_MESSAGE_MS`) only for `completed|cancelled`; `error|skipped` sticky, cleared by `onDismiss` (`setExpansionState(null)`), a new `expansionProgress`, or the existing reset sites (l.358, l.610). Pass `onDismiss` through `ReactFlowGraph`.
`ReactFlowGraph.tsx`: replace the absolute `ExpansionOverlay` (l.1113) and the legend box (l.1368-1376) by one right column (ux.md 7: `top:48; right:8; bottom:8`, flex column, `maxWidth: min(360px, calc(100% - 16px))`, `pointerEvents:none`, children `auto`, legend `marginTop:auto; minHeight:0; overflowY:auto`). Left notices (l.1115-1175: nodes truncated, edges truncated, render-edges truncated) plus the new group banner become one flex column container `top: NOTICE_TOP (48); left:10; gap:8`; this removes the `isTruncated ? 56 : 12` arithmetic. `NOTICE_TOP` is kept (a left banner at `top:12` sits under the left toolbar at `top:10`, l.1183-1190); it is a local const, not shared.

### 5.2 Item 3 - folder groups (render-only)
New `reactflow/groupContains.ts` (pure, no React) and `reactflow/GroupNode.tsx` (`<button>`, Enter and Space toggle, `aria-expanded`, `aria-label` per ux.md 3; registered in `nodeTypes`, ReactFlowGraph l.445 as `group`).
```ts
export interface GroupingSummary { active: boolean; projects: number; files: number; groups: number }   // banner texts of ux.md 4
export interface GroupNodeData { label: string; groupId: string; fileCount: number; expanded: boolean; onToggle: () => void }
export function groupContainsEdges(input: {
  edges: readonly GraphEdge[];                 // after getEdgesForProcessing, normalizePath'd
  expandedGroups: ReadonlySet<string>;         // group ids
  enabled: boolean;                            // false = "Show all N files"
}): { edges: GraphEdge[]; groupNodes: Map<string, { label: string; fileCount: number; project: string }>; summary: GroupingSummary };
// groupId = 'group:' + normalizePath(projectId + '/' + relDir)  (never a real path; excluded from hub scores, parent counts, metadata, find-references)
```
Rules (all in `groupContainsEdges`, one pass + a trie of folder segments; no per-group rescans):
- Candidate = edge `relationType === 'containment'` whose source `isProjectFamilyFile` (Rust `mod` edges are containment too and are left alone). Per source project, group only when its candidates exceed `CONTAINS_GROUP_THRESHOLD`.
- relDir = folder of the target relative to the project folder, `/` separated, `normalizePath` first (UNC `//server` kept). Target outside the project folder, directly in it, or alone in its folder: stays a single node.
- A file that is source or target of any non-containment edge stays a single node (never hidden behind a collapsed group: a hidden endpoint would silently drop its edge).
- Nested: descend into a group's sub-folders only if that group id is in `expandedGroups` and still holds > threshold files, up to `CONTAINS_GROUP_MAX_DEPTH`; deeper folders merge into the depth-8 group (`shortcut: depth cap 8, raise if a real project needs it`).
- Collapsed: project -> group edge (`containment`). Expanded: project -> group, group -> files. Files of a collapsed group are not visible nodes.
Wiring in `buildGraph.ts`: new params `groupContains?: boolean` (default true) and `expandedGroups?: ReadonlySet<string>`; the call sits after `getEdgesForProcessing` (l.483) and BEFORE `buildRelationshipMaps` (l.524), so `findVisibleNodesBFS` counts groups, not files (otherwise a 1000-link project hits `MAX_RENDER_NODES` = 400 first and shows "Graph too large"). Cycles (`cycleEdgesByKind`, `scopeCycleEdges`, l.493-505) keep the ungrouped `normalizedEdges`. `createVisibleEdges` and node creation read the grouped edges; group nodes use `type:'group'`, `style.width` 200, height 40; `layout.ts` unchanged. `BuildGraphResult.grouping: GroupingSummary`. `ReactFlowGraph` holds `groupsOn` and `expandedGroups` state, reset with `resetToken`/root change like `expandedNodes`; after an expand `fitView({ nodes: [group, ...children], duration: 300 })`, none after a collapse; the banner shows only when `summary.active`. "N compiled files not listed (limit 1000)" stays in the extension toast.
Windows: ids through `normalizePath`; labels always `/`; a folder name over 40 chars is cut in the node, whole in `title`/`aria-label`. Case differences between two spellings of one folder split a group (Windows case-insensitive paths): known, same as file keys elsewhere.

### 5.3 Item 8 - card
`App.tsx` handles `viewUnsupported`: sets the view mode from `requestedMode` with the setter `handleSymbolGraphMessage` uses for `targetViewMode`, stores `{filePath, requestedMode, message}`; cleared by the next `symbolGraph`, `showGraph` or `switchViewMode`. While set and `viewMode` is list/symbol, render `ProjectFileCard` (new, in `SymbolCardView.tsx`'s folder; texts in exported `PROJECT_VIEW_TEXT`): title `No symbols to list for a project file`, body = `message`, button `Show File View` posting `switchViewMode {mode:'file'}`. `SymbolCardView` is not rendered, so `0 symbols` / `No exported symbols found` (l.173, l.330) cannot appear for these files.

## Definition of Done
Not an analysis story (no heuristic output). Gates: `strict` off = analyzer output unchanged except the TIMEOUT skip reason (`unreadable` -> `timed out`; tests asserting `unreadable` for a timeout change in this PR); coverage >= 80% on touched files; Sonar new-code 0 issues, duplication < 3%.

## Tests (`file > describe > it`, AC = item number)
tests/analyzer/FileReader.test.ts > FileReader > too large error carries sizeBytes and limitBytes (4) / timeout error carries timeoutMs (4)
tests/analyzer/skippedFiles.test.ts > skipSentence > names size and limit; no-size and no-ms fallbacks never invent a number; ms under 1000 prints ms (4)
tests/analyzer/skippedFiles.test.ts > skipReason > TIMEOUT is 'timed out'; describeSkippedFiles words it (4)
tests/analyzer/SpiderDependencyAnalyzer.test.ts > strict > FILE_TOO_LARGE and TIMEOUT rethrow with their fields; default still returns [] (4)
tests/analyzer/SpiderGraphCrawler.test.ts > crawlFrom > start file too large throws "Skipped: ... too large"; start file timeout throws "Skipped: ... longer than"; root and depth-1 large file reported in `notes` (A2); message holds no absolute path (4)
tests/analyzer/Spider.test.ts > getProjectLinks > strict propagates (4)
tests/mcp/analysis.test.ts > analyze_dependencies > too large file is a tool error naming size and limit; timeout error; project file too large; ok path unchanged (4)
tests/extension/LmToolsService.test.ts > analyze_dependencies LM tool > too large file returns the tool error result (4, A3)
tests/cli/checkDependencies.test.ts > check-dependencies > too large file exits 1 with the skip sentence (4, A3)
tests/extension/GraphProvider.projectFileViews.test.ts > active editor change > switch to .csproj in list mode hits the guard, one viewUnsupported; mode already File: no refusal (8, A8)
tests/cli/errors.test.ts > classifyError > skip error is exit 1 even with "outside workspace" in the file name (4)
tests/extension/GraphProvider.expandNode.test.ts > handleExpandNode > skip error posts status 'skipped' with the message; plain failure stays 'error'; abort stays 'cancelled' (4)
tests/extension/GraphViewService.test.ts > projectProblemsMessage > first problem and count, no command, `1 problem` singular, no trailing dot (1)
tests/extension/projectProblemsNotifier.test.ts > notifier > channel block written at raise time; CLI line names the CLI requirement; Show all problems opens the channel; dismiss does nothing; disposed channel swallowed (1, 2)
tests/extension/GraphProvider.projectFileViews.test.ts > performDrillDown > .csproj and .sln refused for setViewModeList, setViewModeSymbol, refresh, indexing refresh, drill-down message: no buildSymbolGraph call, no cache write, one viewUnsupported, toast once per (file, mode); .cs path unchanged (8)
tests/webview/components/reactflow/ExpansionOverlay.test.tsx > ExpansionOverlay > skipped shows title, message, Dismiss, role alert; error has Dismiss; completed has no button; long title wraps (5, 7)
tests/webview/App.messages.test.tsx > expansionProgress > error still shown after 3 s and closed by Dismiss; completed cleared after 3 s; a new progress replaces a sticky error (5)
tests/webview/components/reactflow/groupContains.test.ts > groupContains > 265 links -> 15 groups; 30 links flat; non-project containment untouched; outside-folder and single-file folders stay single; node with an import edge stays single; nested regroup on expand; depth cap; empty project; UNC and Windows separators; `enabled:false` flat (3)
tests/webview/components/reactflow/groupContains.perf.test.ts > groupContains > 1000 links in one folder and a 50-level nested path: work count at 2x input <= 2.2x (3)
tests/webview/components/reactflow/buildGraph.test.ts > buildReactFlowGraph > 1000-link project is not truncated when grouped; cycles computed on ungrouped edges; summary counts (3)
tests/webview/components/reactflow/GroupNode.test.tsx > GroupNode > Enter and Space toggle; double-click does nothing; aria-expanded and label (3)
tests/webview/components/ReactFlowGraph.test.tsx > banner and layout > banner texts and both buttons; right column stacks overlay above legend at 300 px; left notices stack without overlap (3, 6)
tests/webview/App.projectView.test.tsx > viewUnsupported > card shown in list and symbol, button posts switchViewMode file, cleared by next symbolGraph, no "0 symbols" text (8)
tests/vscode-e2e/suite/projectProblems.test.ts > project problems > missing ProjectReference raises toast info; `e2eProjectProblems pick` shows the channel with the problem and the CLI hint; failure: pick with the channel gone does not throw (1, 2)
tests/vscode-e2e/suite/dotnetLargeProject.test.ts > large project > generated 265-file .csproj (15 folders): 15 group nodes, `visibleFileNodes` < 30, `toggleGroup` by command shows its files, second toggle hides them (3)
tests/vscode-e2e/suite/projectLinks.test.ts > expansion > .cs over 5 MiB (generated sparse file): `_lastExpansion.status === 'skipped'` with "too large" and "limit 5.0MB", never "No dependencies found" (4)
tests/vscode-e2e/suite/projectFileViews.test.ts > list and symbol on project files > .csproj and .sln in list mode and symbol mode: viewUnsupported, view mode unchanged, no switch; `Show File View` command switches; `.cs` list success path still lists symbols (8)
Not reachable by E2E (DOM): sticky error after 3 s, overlay clipping, group focus ring: vitest (above) plus the screenshots below.

## Hand-back checks (`.claude/rules/agent-workflow.md` Rounds and Token Budget)
- All tests above in the same commits as the code; `npm run check:types`, `lint`, `graph-it check-architecture` (0 violations, 0 unmatched), targeted `test:vscode` suites above, `npm run build` before push.
- Black box as a user, failure cases included: QuikGraph at `9cd6b49` (fresh clone): `.csproj` opens grouped, banner both ways, toast + `Show all problems`; a `.cs` over 5 MiB expanded; `graph-it tool analyze_dependencies --filePath` on it (exit 1, message); List and Symbol on `QuikGraph.csproj` and a `.sln`. Test solution `App.sln` -> `App/App.csproj` -> `Lib/Lib.csproj` (issue comment 8).
- Visual outputs at >= 50 units, opened and screenshotted: QuikGraph grouped (15 groups) and one group expanded; 250+ fixture; default bottom panel (~300 px) with error card + cycles badge + legend; group focused by keyboard. Every node labelled; dashed border + glyph, colour never the only key.
- Complexity probe on `groupContains`: one folder with 1000 files, one 50-level path, one key repeated; time or work ratio <= ~2x when input doubles.
- A/B bench: not required (analyzer output identical with `strict` off); run `scripts/bench-e2e.mjs` only if `SpiderDependencyAnalyzer` default path changes. Corrupt cache input: n/a (no cache format change). `npm run sync:tool-descriptions -- --check`.
- Sonar on every touched file; coverage >= 80% on each; no private corpus names in tests or the PR.

## Estimate and ownership
| Layer | Size | Reason | Owner and files |
|---|---|---|---|
| shared | S | 2 constants, 2 message edits | Kevin: `src/shared/constants.ts`, `messages.ts` (first) |
| analyzer | S | option + 3 error fields + 1 helper, 4 call sites | Lucas: `types.ts`, `FileReader.ts`, `utils/skippedFiles.ts`, `spider/SpiderDependencyAnalyzer.ts`, `spider/SpiderGraphCrawler.ts`, `Spider.ts` |
| mcp / cli | S | 2 tool call sites, 1 classifier branch, description line | Marco: `mcp/tools/analysis.ts`, `codemap.ts`, `mcp/toolDescriptions.ts`; Kevin: `cli/errors.ts` |
| extension | M | notifier, guard, skipped status, E2E drivers | Kevin: `GraphProvider.ts`, `services/GraphViewService.ts`, `graphProviderServiceContainer.ts`, `projectProblemsNotifier.ts`, `CommandRegistrationService.ts`, `LmToolsService.ts` |
| webview | L | grouping algorithm + node + banner + right column + overlay states + card | Emma: `App.tsx`, `ReactFlowGraph.tsx`, `reactflow/{ExpansionOverlay,buildGraph,groupContains,GroupNode}.tsx/ts`, `SymbolCardView.tsx` |
Overall L, one PR. Order: Kevin shared commit -> Lucas -> Marco / Kevin / Emma in parallel. Each owner writes the tests of their files.

## Open points for Julien / Marine
1. MCP/CLI/LM `analyze_dependencies` now error on a skipped file (section 3): breaking by design, matches the issue's "state it the same way on every surface"; confirm.
2. Depth > 0 of a crawl still drops a large file silently (out of #960 scope): confirm it is acceptable or open an issue.
3. `timed out` added to the skip vocabulary changes index-status wording for TIMEOUT (was `unreadable`).

## Amendments, GATE-5 round 1 (main conversation; override the sections above where they differ)
A1 (Julien 4a) `handleExpandNode` skip branch sets `_lastExpansion = { nodeId, nodes: [], edges: [], status: 'skipped', message }` before `sendProgress('skipped', …)`; unit test asserts both.
A2 (Julien open point 2, replaces "known limit" in §2 l.56-57) Depth > 0 and the root crawl (`SpiderGraphCrawler.ts:135`) also call `analyze(…, { strict: true })`; a caught `isSkipError` is collected as `{ file, reason }` and reported in the crawl `notes` through `describeSkippedFiles` ("1 file skipped: Foo.cs (too large)"), never dropped. Depth 0 of an expansion still throws (§2). Root graph shows the notice (existing notes channel). Tests: crawler root skip, depth-1 skip, both in `notes`.
A3 (Julien 4c) One test per caller whose behaviour changes: MCP `analyze_dependencies`, LM analyze tool error result, CLI `check-dependencies` exit 1. `codemap.ts:135`: no strict change (it already reads the file bounded first); drop it from §3.
A4 (Julien 4d) DoD: "strict off = analyzer output unchanged except the TIMEOUT skip reason (`unreadable` → `timed out`)". Leo updates docs/CLI.md, docs/ai-integrations.md (skip reasons, `analyze_dependencies` errors) and CHANGELOG.
A5 (Julien 4e) Hand-back adds `node dist/graph-it.js index status` counts on fresh QuikGraph (9cd6b49) before/after.
A6 (Julien 5) `App.tsx:289` inline status union widened with `'skipped'`; App.messages test for sticky skipped; `setExpandAll(false)` (l.610) clearing a sticky error is intended (new action), tested.
A7 (Julien 6/7) Layout tests are style-contract tests (top/right/bottom, flex column, `marginTop:auto`, `overflowY:auto`, `pointerEvents`, `overflowWrap`, `minWidth:0`, no `nowrap`). Proof of no overlap / no clipping = hand-back screenshots at the default bottom panel (QuikGraph, expansion error, cycles badge).
A8 (Julien 8) Tests: active editor switches to a `.csproj` while mode is list → guard hit, one `viewUnsupported`; mode already File → no refusal, file graph.
A9 (Nathan) `skipSentence` applies `visibleText` and caps the name at 200 chars itself (one place for 5 surfaces); tests: ESC, U+202E, newline, 5,000-char name; overlay `skipped` with a U+202E name.
A10 (Nathan) Notifier: `MAX_CHANNEL_PROBLEMS = 25` then `  - +N more`, each line capped at 400 chars and passed through `visibleText`; `warnedProblems` pruned (cleared) above 256 keys. `report.file = shown(relative)`; `cli` carries a path only if `SHELL_SAFE_PATH`, else `<path>` and the basename on its own `warn` line. Tests: 1,000 × 10 KB problems ≤ 28 lines with `+N more`; names with quote, `$()`, newline, leading `-` never in the CLI line.
A11 (Nathan) `PROJECT_FILE_VIEW_TEXT(name)` formats only; caller passes `shown(relative)`; test U+202E in toast and message.
A12 (Nathan) `MAX_GROUPS_PER_PROJECT = 100`: above it, the smallest folders merge into one `Other folders · N files` group (expandable like any group), never dropped; banner counts real files. Probe shapes at N and 2N: 500 folders × 2 files, 50 projects × 1000 links; trie walk stops at segment 8 (O(links × 8)).
A13 (Nathan) Strict rethrow only when the caught error is already a `SpiderError` with code FILE_TOO_LARGE/TIMEOUT (set by FileReader), never a code sniffed by `fromError`. Same for `isSkipError` in `classifyError`. Opposite tests: `Error("File path is outside workspace: /ws/timeout/a.cs")` exit 3; `SpiderError(PERMISSION_DENIED, …outside the workspace)` exit 3; skip error on `outside workspace.cs` exit 1. MCP rethrow options carry the workspace-relative path; test no absolute path in message/options.
A14 (Nathan LOW) `e2eProjectProblems` accepts only the exact string `'pick'`; `toggleGroup` accepts a string and the webview ignores ids that are not an existing group. Repeat expand clicks: the existing per-node abort (GraphProvider l.640) cancels the previous one, reads stay bounded by the 30 s FileReader timeout; test: second click while running aborts the first.
A15 (Nathan re-check LOWs, in the code round with tests) (a) Every cap slices before `visibleText`. (b) Toast "First: <problem>" capped at 400. (c) The `<path>` basename line goes through `visibleText`; hostile-name test. (d) `MAX_GROUPS_PER_PROJECT` applies per parent level (children of an expanded group <= 100 + one "Other folders"); expanding one flat folder of 1,000 files shows the existing truncation notice (test). (e) Crawl skip list capped at `MAX_REPORTED_FILES` (50) with a running count; `REASONS` gains `'timed out'`. (f) A13 clarified: errno-coded EFBIG/ETIMEDOUT still count as skips; only message-sniffed codes do not. Strict tests `error instanceof SpiderError` on the raw caught value before `fromError`.


---

# UX spec (Clara)

# #960 UX spec (GATE-5 step 3) - Clara

Option A approved. No `package.json` contributes change: `graph-it-live.setViewModeFile` already exists and no setting is added (threshold is a constant, see 2).
Measured: QuikGraph.csproj = 1 project + 265 contains links, ~15 first-level folders. `MAX_RENDER_NODES` = 400 (crash cap), `MAX_PROJECT_LINKS_SHOWN` = 1000 (Spider cut), node 180x40, `fastLayout` row step 64 px.

## 1. Root cause of #5/#6/#7 (both overlays clipped)
The top bar (`ReactFlowGraph.tsx` ~1180: `top:10`, `zIndex:1000`, right buttons) sits on top of `ExpansionOverlay` (`top:12`, `right:12`, `zIndex:20`) and the legend (`bottom:8`, `zIndex:1000`) has no shared box with it. At ~300 px high the three layers overlap. Fixing the card's width alone would not cure it: one flex column below the top bar is the fix.

## 2. Group threshold and rule
- `CONTAINS_GROUP_THRESHOLD = 30`, in `src/shared/constants.ts` next to `MAX_PROJECT_LINKS_SHOWN`. Not a setting (no one needs to tune it; the banner has an escape hatch).
- Why 30: 30 rows x 64 px = 1920 px = about 6 screens of a 300 px panel; below it fit-view stays legible; under the 50-unit readability floor of user-contract. QuikGraph (265) goes to 15 groups; a 20-file project stays flat.
- Applies per project node (`.csproj`, `.projitems`, ...) whose `contains` links exceed 30. Other link types (`reference`, `import`, `sdk`) are never grouped.
- Group key = first folder under the project dir. Files directly in the project dir, and a folder holding 1 file, stay single nodes. Rule is recursive on expand: a group opened with more than 30 files groups its own sub-folders the same way ("Algorithms/Search/ · 40 files"). Nothing to group (all files in the project dir) = no banner, flat graph.
- Cycle detection and `parentCounts` run on the ungrouped edges (`detectCycles` takes `{ source; target }[]`); grouping is a render-time view only.

## 3. Group node
- Label (always visible, ellipsis at 180 px, full text in `title`): collapsed `▸ Algorithms/ · 80 files`; expanded `▾ Algorithms/ · 80 files`. Path is relative to the project dir, `/` separators on every OS. Count is always >= 2, so "files" is always plural.
- Not colour only: dashed border + 4 px offset shadow ("stack") + the ▸/▾ glyph. Colour = the existing `.cs` border colour.
- Element: `<button>` like `FileNode`, so Enter and Space both toggle (FileNode handles Enter only; the group does not copy that). `aria-expanded`, `aria-label` = `Algorithms folder, 80 compiled files, collapsed` / `expanded`. Focus ring = `--vscode-focusBorder`, 2 px.
- Click, Enter, Space: toggle. Double-click: nothing (no drill-down, no "View symbols", no expand-dependencies or parents button on this node).
- Expanded: the group node stays as a header (project -> group -> files), so there is something to click to collapse. Expanded ids kept in a webview `Set` keyed `normalizePath(projectId + '/' + relDir)`, reset with `resetToken`/root change (same reset rule as `expandedNodes`, no new effect deps).
- After expand: `fitView` on the group and its children (duration 300 ms). After collapse: no viewport move.
- Edges project->group: same style as contains edges, no label.

## 4. Banner (left stack, same box style as "Graph too large")
- Grouped: `Grouped 265 compiled files of QuikGraph.csproj into 15 folders. Click a folder to show its files.` + button `Show all 265 files`.
- After the button: `Showing all 265 compiled files of QuikGraph.csproj.` + button `Group by folder`.
- Several projects grouped: `Grouped 412 compiled files of 2 projects into 23 folders. ...` and the button reads `Show all 412 files`.
- Toggle state is webview state, reset with the root. Banner hidden when nothing is grouped.
- Left stack offset `top:12` -> `top:48` for all three notices (truncation ones too: same overlap with the left top-bar button). One shared constant `NOTICE_TOP = 48`; the 56 and 44 offsets become `NOTICE_TOP + 44` chain unchanged.
- Cut by `MAX_PROJECT_LINKS_SHOWN`: the existing problem note ("N compiled files not listed (limit 1000)") stays in the toast; the banner does not repeat it.

## 5. Toast: project problems (`GraphViewService.projectProblemsMessage`, container line 177)
- Text: `Graph-It-Live: 3 problems in the project links of App/App.csproj. First: file not found: Foo.cs` (`1 problem` when 1; first problem without trailing dot; path workspace-relative, `shown()` escaping kept). No shell command in the toast any more.
- Button: `Show all problems` (always shown, 1 button, no modal). Click = `extensionLogger.show()` on the Graph-It-Live output channel.
- Channel content, written when the toast is raised (not on click), warn level, one line each:
  `[Graph-It-Live] 3 problems in the project links of App/App.csproj:` / `  - <problem>` x N / `  CLI: graph-it tool analyze_dependencies --filePath "App/App.csproj"`. The `<path>` + basename fallback for non-shell-safe paths stays, on the CLI line.
- Dedup per (root, problem set) unchanged: one toast, one channel block. Toast dismissed = nothing else happens. Channel shown but disposed (shutdown) = swallowed (existing `show()` try/catch).
- Callback becomes `(message, details) => void`; container does `showWarningMessage(message, 'Show all problems').then(pick => pick && show())`.

## 6. Expansion overlay (`ExpansionOverlay.tsx`, `App.tsx` ~629, `messages.ts`)
- New status `'skipped'` in `ExpansionProgressMessage` and `ExpansionState` (extension sends it when the start file is `FILE_TOO_LARGE`/`TIMEOUT`). Title `EXPANSION_TEXT.skipped = 'Expansion skipped'`; `error` keeps `'Expansion failed'`.
- Reason texts (in `message`, workspace-relative file): too large `Skipped: Foo.cs is too large to analyse (3.2 MB, limit 2 MB). Its dependencies are not shown.`; timeout `Skipped: Foo.cs took longer than 10 s to read. Its dependencies are not shown.` Size and time come from the thrown `SpiderError` (`formatSize`, configured timeout); never "No dependencies found" for these.
- Buttons by state: running = `Cancel`; completed/cancelled = none (the disabled Cancel is dropped, it only adds clutter); error/skipped = `Dismiss` (new `onDismiss` prop, `setExpansionState(null)`).
- Timers: completed/cancelled clear after `EXPANSION_MESSAGE_MS` (3000, unchanged). Error/skipped are sticky: cleared only by Dismiss, a new `expansionProgress` (existing code already replaces state and clears the timer), or a root/graph reset.
- Semantics: running `role="status"` `aria-live="polite"`; error/skipped `role="alert"`. Message in `--vscode-errorForeground` for error, `--vscode-editorWarning-foreground` for skipped; the title carries the state in words, so colour is not the only key.
- Card: `minWidth: min(260px, 100%)`, `maxWidth: 100%`; text column `minWidth:0`, `overflowWrap:anywhere`, no `whiteSpace:nowrap`; button `flexShrink:0`, below the text (wrap) under 300 px width. Title wraps, never cut.

## 7. Right column (`ReactFlowGraph.tsx`)
One container: `position:absolute; top:48; right:8; bottom:8; display:flex; flexDirection:column; gap:8; alignItems:flex-end; maxWidth:min(360px, calc(100% - 16px)); pointerEvents:none` (children `auto`). Replaces the absolute `ExpansionOverlay` box (becomes in-flow, drops its own `position`) and the legend box at ~1368.
```
 top bar  [buttons]                    y 10-40
 +--------------------------+  y 48
 | Expansion skipped        |  overlay, flex 0 0 auto, never scrolls
 | Skipped: Foo.cs is ...   |  (error card ~90 px)
 |              [Dismiss]   |
 +--------------------------+
        (free space)
 +--------------------------+  legend group: marginTop:auto,
 | FrameworkBadges, cycles, |  minHeight:0, overflowY:auto
 | intra cycles, communities|
 +--------------------------+  y 292 (panel 300)
```
Budget at 300 px: 244 px free; overlay 90 + gap 8 + 146 left for the legend. A taller legend scrolls inside its own box; the overlay is never clipped. Overlay absent = legend alone at the bottom as today.

## 8. List / Symbol View on a project-family file (`GraphProvider.performDrillDown`, `GraphProvider.ts:792`)
Guard at the top of `performDrillDown` (covers `setViewModeList`, `setViewModeSymbol`, refresh, drill-down) with `isProjectFamilyFile(filePath)`: no LSP call, no cache write, no history push.
- Toast (information, not warning: not a fault): `Graph-It-Live: List View and Symbol View list the symbols of source files. App.csproj is a project file: the File View shows its project links.` Button `Show File View` = `vscode.commands.executeCommand('graph-it-live.setViewModeFile')`. Dismiss = stay as is, no switch. Once per (file, requested mode) until the active file changes.
- In-view empty state (never blank, replaces "No exported symbols found" and `0 symbols`; `SymbolCardView.tsx` ~330 and the symbol graph): new ext->webview message `viewUnsupported { filePath, requestedMode: 'list' | 'symbol', message }`. Card: title `No symbols to list for a project file`, body = the toast sentence, button `Show File View` posting the existing `switchViewMode` (File). The view stays the one the user chose; no silent mode switch.
- Mode already File: no change.
- Wording check: one name per concept: "File View", "List View", "Symbol View" as in the commands' titles.

## 9. States
- Loading: unchanged ("Updating...", spinner in overlay; grouping is synchronous, no extra spinner). Group expand has no loading state (data already in the graph).
- Empty: project with 0 contains links = existing graph (project node only); no banner. Refusal card in 8 is the empty state of List/Symbol.
- Error: overlay sticky + Dismiss (6); toast + channel (5); refusal (8).

## 10. Files to touch
`src/shared/constants.ts`, `src/shared/messages.ts` (`'skipped'`, `viewUnsupported`), `src/extension/services/GraphViewService.ts`, `graphProviderServiceContainer.ts`, `src/extension/GraphProvider.ts`, `NodeInteractionService.ts` (skipped), `src/webview/App.tsx`, `ReactFlowGraph.tsx`, `reactflow/ExpansionOverlay.tsx`, `reactflow/buildGraph.ts` (grouping), new `reactflow/GroupNode.tsx` (registered in `nodeTypes` at ReactFlowGraph ~445), `reactflow/layout.ts` (group = normal node), `SymbolCardView.tsx`. Webview texts in exported tables (`EXPANSION_TEXT`, new `GROUP_TEXT`, `PROJECT_VIEW_TEXT`).

## 11. Edge cases and checks
- Windows: group keys via `normalizePath`; label always `/`; UNC project dirs keep `//server`. Project in workspace root: first-level folders are the folders at the root.
- Folder names with `:` `|` or very long (> 40 chars): ellipsis in node, full in title/aria-label.
- Screenshots required (acceptance 6/7): default bottom panel, error card + cycles badge + legend; QuikGraph grouped; one group expanded; group focused by keyboard.
- E2E: grouped `.csproj` (toggle by click and by keyboard, banner button), toast "Show all problems" opens the channel (command-level assertion, no native toast), List on `.csproj` and `.sln` (refusal, view unchanged) + `.cs` success path, sticky error after 3 s then Dismiss.
- MCP/CLI: unchanged shape for grouping (a view concern). The skipped reason must also be stated on CLI/MCP if they hide it (issue 4: check, same wording `too large` / `timed out`, in the existing `describeSkippedFiles` vocabulary).
