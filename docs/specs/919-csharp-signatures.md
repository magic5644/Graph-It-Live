# #919 C# signature comparison in `analyze_breaking_changes` (#879 part 1)

Status: spec r2 (correction round 1 applied, see the last table); pending devil re-review (Julien, Nathan). Not validated for GATE-5.
Base: main d9b9dc68. Layers: analyzer (lucas, lead), mcp + cli (marco), extension (kevin).
No ADR needed (decided in review r1): sync `SignatureAnalyzer` + one async init (1.3); the analyzer is one layer in `graphit.architecture.json`, so no architecture config change is expected (verify with `graph-it check-architecture`).

## 1. Decisions and scope

1.1 Input: `.cs` text of two sides (old, new), parsed with the C# tree-sitter grammar already shipped (`dist/wasm/tree-sitter-c_sharp.wasm`). No project model, no semantic binding: types are compared as canonical text (see 3.3).

1.2 File name test, one helper next to `isPythonFile` in `SignatureAnalyzer.ts`:
`const isCSharpFile = (p: string) => /\.cs(?:\.(?:old|new))?$/i.test(p);` (`.csproj`, `.csx` never match; `.cs.old`/`.cs.new` are the names the analyzer already builds for the two sides).

1.3 Init contract. `SignatureAnalyzer` stays synchronous.
- New module `src/analyzer/languages/csharpSignatureParser.ts` (analyzer layer, no `vscode`):
  `export async function initCSharpSignatures(extensionPath: string): Promise<void>` memoises one promise (reset to `null` on failure, like `CSharpParser.ensureInitialized`), uses `WasmParserFactory.getInstance().init(<ext>/dist/wasm/tree-sitter.wasm)` then `getParser("c_sharp", <ext>/dist/wasm/tree-sitter-c_sharp.wasm)`. On failure it throws the fixed message of 5.4 (the factory messages at `WasmParserFactory.ts:66` and `:183` embed the absolute wasm path, so they are kept only as `cause`).
  `export function parseCSharp(content: string): Tree` (sync; throws the 5.3 error if the parser is absent, never returns null/[]). The parser is module-level state, one per process/worker, and is NOT re-entrant across an `await`: `parseCSharp` is synchronous and the caller reads everything it needs from the tree before any `await` (there is none in `readCSharpApi`). `parser.parse` is called with `progressCallback` returning true once `MAX_CSHARP_PARSE_MS` (1_500 ms per side) has elapsed (one cast: the d.ts declares it `void`); a null tree after the deadline is `limitError('parse time')`, any other null throws `C# parser returned no tree for <old|new> content of <basename>` (fixed text, `visibleText` basename). Every null or throw path calls `parser.reset()` in a `finally`: after a cancelled parse the next parse on the same (factory-shared, per-language) Parser returns a corrupted tree otherwise (measured by Nathan, root `ERROR`).
  No new reader. The omitted-`newContent` path (5.1) reuses `readCacheFile(file, 1_048_576)` (`src/analyzer/cache/cacheRead.ts:46`: opens with `O_NOFOLLOW|O_NONBLOCK`, size from `fstat` on the opened descriptor, reads at most size + 1 bytes, `ECACHE_CHANGED` on growth), for EVERY language, not only `.cs` (round-2 decision 12.1).
- Pre-init message (fixed text, avoids `classifyError` substrings such as "outside workspace"): `C# signature analysis is not initialized: await initCSharpSignatures(extensionPath) before comparing .cs files`.
- Callers that await it once, before the first sync call, only when `isCSharpFile(filePath)`:
  - `src/analyzer/ast/AstWorker.ts` case `analyzeBreakingChanges` (l.205; copy of the `pythonSymbolAnalyzer.ensureInitialized()` pattern at l.141). `extensionPath` is `data.extensionPath ?? process.cwd()` (l.72): when the host passes none, the init runs against the cwd and fails with the 5.4 message unless the cwd happens to hold `dist/wasm`. Worker errors surface as the existing error response.
  - `LmToolsService.ts:1637`: `await initCSharpSignatures(this.extensionPath)` before `analyzer.analyzeBreakingChanges`; `extensionPath` is already `this.extensionPath` (l.283). An init error -> `errorResult(message)` (never an empty result).
- `ReviewGateAnalyzer`: decided (review r1): the init wiring happens in #920, with its first live caller (`.cs` is not in `SIGNATURE_ANALYSIS_EXTENSIONS`, l.40, so `analyzeSignatures` never sees `.cs` today; wiring now would be dead code). `extractTopLevelFunctions` (l.1094) still must not swallow the pre-init/syntax error for `.cs`: change `catch { return []; }` to `catch (error) { if (isCSharpFile(absolutePath)) throw error; return []; }`. This is a guard, not user-reachable until #920; one unit test calls it with a `.cs` path and no init and expects the throw.

## 2. Branch map in `SignatureAnalyzer.ts` (same places as `isPythonFile`)

| Line (main) | Method | `.cs` behaviour |
|---|---|---|
| 29 | helper | add `isCSharpFile` |
| 190 | `extractSignatures` | throw `Error("C# files are compared by analyzeBreakingChanges only: extractSignatures does not support .cs")`; never parse C# as TypeScript (ts-morph would return garbage silently today) |
| 260, 312 | `extractInterfaceMembers`, `extractTypeAliases` | same explicit throw |
| 607 | `exportsOf` in `analyzeBreakingChanges` | `[]` (C# has no export syntax) |
| 637 | `analyzeAllBreakingChanges` | `if (isCSharpFile(filePath)) return compareCSharpModules(filePath, oldContent, newContent);` |
| 701 | `exportedDeclarationNames` | names of types whose effective accessibility is on the API surface (3.2), nested types included |
| 724 | `compareMovedRemoval` / 739 `specifiersThatMayImport` / 780 `reexportsOf` / 845 `declaresTopLevel` / 872 | explicit throw "re-export resolution is not supported for C#" (C# has no re-exports; unreachable from the 3 callers, the throw is the guard) |
| 1157 | `declaredNames` | `csharpDeclaredNames(api)` (from the side's already-built `CSharpApi`, no second parse, 12.4): surface type display names (`Ns.Type`) plus `Ns.Type.Member`, so the `symbolName` filter (`matches()`, l.598) and the unknown-symbol error work unchanged |

`symbolName` filtering reuses `matches()` untouched: result `symbolName` = `Ns.Type` for type-level changes, `Ns.Type.Member` for members (overloads share it; the description carries the signature).

## 3. Interfaces

### 3.1 New module `src/analyzer/utils/csharpSignatures.ts` (pure, sync after init; no I/O)

```ts
export type CSharpAccessibility =
  'public' | 'protected internal' | 'protected' | 'internal' | 'private protected' | 'private' | 'file';

export interface CSharpParam {
  name: string;
  /** canonical text, 3.3 */
  type: string;
  refKind: '' | 'ref' | 'out' | 'in' | 'ref readonly';
  isParams: boolean;
  hasDefault: boolean;
  isThis: boolean;           // extension-method receiver
  isScoped: boolean;         // `scoped` modifier
}

export interface CSharpMember {
  kind: 'method' | 'constructor' | 'property' | 'indexer' | 'field' | 'event' | 'operator' | 'conversion' | 'enum-member';
  name: string;              // `Write`, `.ctor`, `this[]`, `operator +`, `implicit operator int`
  typeParamArity: number;
  params: CSharpParam[];     // methods, ctors, indexers, operators, delegate-like
  returnType: string;        // method/operator return, property/field/event/indexer type; '' for ctor
  accessibility: CSharpAccessibility;  // effective: min over declaring types (3.2)
  isStatic: boolean; isAbstract: boolean; isSealed: boolean; isReadonly: boolean;
  isVirtual: boolean; isOverride: boolean; isRequired: boolean;
  constraints: string[][];   // per type parameter (index = position): canonical `where` constraint texts, 3.3
  accessors?: { get?: CSharpAccessibility; set?: CSharpAccessibility; init?: boolean };
  hasBody: boolean;          // interface members: default implementation
  enumValue?: string;        // explicit initializer text only, <= MAX_CSHARP_ID_CHARS (6.4)
  line: number;
  identity: string;          // 3.4
}

export interface CSharpType {
  key: string;               // `Ns.Outer.Inner`1`: namespace + nesting + name + arity
  display: string;           // `Ns.Outer.Inner<T>` is NOT used; display = key without backtick arity
  kind: 'class' | 'struct' | 'interface' | 'enum' | 'record' | 'record struct' | 'delegate';
  accessibility: CSharpAccessibility;  // effective
  isStatic: boolean; isAbstract: boolean; isSealed: boolean; isReadonly: boolean;  // readonly struct
  constraints: string[][];   // per type parameter
  members: CSharpMember[];   // delegate: one 'method' member `Invoke`
  line: number;
}

export interface CSharpApi { types: CSharpType[]; notes: string[]; }  // notes: 3.7

export function readCSharpApi(content: string, filePath: string, rootDir?: string): CSharpApi;
```

`readCSharpApi` order of work, per side (the old side is fully read and its tree deleted before the new side is parsed): size cap and NUL check (6.1, no O(n) step before the size check) -> `parseCSharp` -> error scoping (5.2, only if `rootNode.hasError`) -> `assertNesting` (reuse, `limitError` flavour; native `descendantsOfType`, no recursion) -> walk. The walk is one iterative stack over declaration nodes only (type, namespace, member lists), never into method bodies, so expression depth costs nothing; the stack entry carries the declaring type's effective accessibility and its key (never a `.parent` loop, `.parent` costs O(depth)); every declaration is counted and every built string charged on creation (6). Reuse `TYPE_DECLARATIONS`, `NAMESPACES` (both in `csharpDeclarations.ts`), `inactiveTest`, `inactiveRanges`, `assertNesting` (already exported from `csharpSyntax.ts`); export `modifiersOf` (`csharpSyntax.ts:149`) and `typeParameterNames` (`:157`), both file-private today. `tree.delete()` runs in a `finally` per side: a throw on the new side must not leak the old tree (spy test, 8.1).

### 3.2 API surface and effective accessibility

Default accessibility when no modifier: top-level type `internal`; nested type and class/struct/record member `private`; interface member and enum member `public`. A member's effective accessibility = the narrowest of its own and all its declaring types'. Surface = effective in {`public`, `protected internal`, `protected`}, except `protected`/`protected internal` members of a `sealed` or `static` type or of a struct/record struct, which are not on the surface. Explicit interface implementations (`void IFoo.M()`) are never members of the surface. Nested types are types of their own (key `Ns.Outer.Inner`) and follow the same rule: a public nested type of an `internal` outer type is off-surface. Partial types: all parts present in the file are merged per key (members concatenated, modifiers unioned); adding or removing the `partial` modifier is not a change; parts in other files are a note (3.7).

Access sets (what may use the symbol): public ⊃ protected internal ⊃ {protected, internal} (incomparable) ; private protected ⊂ both protected and internal ; private smallest. A change is `narrowed` when the new access set is not a superset of the old one and the old effective accessibility was on the surface. `widened` when strictly a superset. `protected` <-> `internal` is therefore narrowed (both ways lose someone).

### 3.3 Canonical type text

`type` field text of the node, then: remove all whitespace, strip `global::`, map the 15 keyword aliases and their `System.X` / bare forms (`Int32`, `System.Int32` -> `int`; `String` -> `string`; `Object` -> `object`; bool, byte, sbyte, short, ushort, int, uint, long, ulong, float, double, decimal, char), replace whole-identifier occurrences of a declaring type's parameter by `!i` and a method's by `!!i` (renaming `T` -> `U` is not a change). A trailing `?` is kept. The text is rebuilt from the type node's leaf tokens, comment nodes skipped (`List<int /* c */>` = `List<int>`), never from `.text` of the node. The type-parameter rewrite is one tokenisation of the canonical text plus a `Map<string,string>` lookup per identifier token (never a regex per type parameter), so the cost per file is linear in the total type text. Constraint text: for each type parameter, the `where T : ...` clause split at top-level commas into canonical constraint texts (`class`, `struct`, `new()`, `notnull`, `unmanaged`, base/interface types, with the same rewrite). Types are not resolved: `List<int>` and `System.Collections.Generic.List<int>` differ (false positive, accepted; stated in the tool description, 7.1).

### 3.4 Overload identity (AC6)

`identity = name + '`' + typeParamArity + '(' + params.map(p => (p.refKind ? '&' : '') + p.type).join(',') + ')'`. `ref`, `out`, `in` all collapse to `&` (C# forbids overloads differing only by them), `params` and defaults are not part of identity, `this` is not part of it, parameter names are not part of it. Properties/fields/events identity = `name`. Indexer = `this[](types)`. Operator = `name(types)`. Constructor = `.ctor(types)` (static constructor `.cctor()` is never on the surface).

Matching of members of one type (old vs new), per (name, kind) group, deterministic by source order:
1. Equal identity -> compared field by field (3.5 rows M3-M10).
2. Left-over unmatched: if the group has exactly one unmatched old and exactly one unmatched new member of the same kind and typeParamArity, they are treated as the same method whose signature changed (compared like step 1, so a changed parameter type gives `parameter-type-changed`, a new parameter `parameter-added-required`). `// shortcut: 1-to-1 pairing is a guess when two unrelated overloads are swapped; upgrade to a parameter-similarity match if black-box shows false pairs.`
3. Otherwise every unmatched old overload is `member-removed` (description names the removed signature `Write(string,int)`, even when another overload remains) and every unmatched new overload is a non-breaking "overload added".

Duplicates of one identity on one side (invalid C# except across partial parts or inactive `#if` regions, but input is untrusted): members are grouped in `Map<identity, CSharpMember[]>` in source order; step 1 pairs the k-th old with the k-th new member of the same identity (no `find`, no overwrite, no loss); leftovers go to steps 2-3. Pairing is therefore deterministic and independent of side order for equal members. Complexity: O(members), one `Map` per (name, kind).

### 3.5 Rule table (type/severity per rule; error unless said)

Types come from the existing `BreakingChangeType` union (`SignatureAnalyzer.ts:97` AND the duplicate in `src/mcp/types.ts:1744`, kept identical). Checked against both unions: `parameter-added-required`, `parameter-removed` (+ `breaksCallsWithArgs`), `parameter-type-changed`, `parameter-optional-to-required`, `return-type-changed`, `visibility-reduced`, `member-removed`, `member-type-changed` and `member-added` already exist. Exactly two additive values are new:

```ts
| 'parameter-modifier-changed'   // ref/out/in/ref readonly/scoped/params/this added/removed/changed
| 'modifier-changed'             // static, abstract, sealed, virtual, required, readonly, type kind, generic constraints
// `member-added` already exists; for C# it is error severity on interface members without body
```

| Id | Rule | AC | BreakingChange `type` | severity |
|---|---|---|---|---|
| T1 | surface type absent in new (removed or renamed; a rename is a removal, no rename guess, so `member-renamed` is never emitted for C#) | AC1 | `member-removed`, symbol `Ns.Type`, description `Type Ns.Type removed (or renamed)` (same wording for M1/T7: `... removed (or renamed)`), asserted in the T1 and M1 tests | error |
| T2 | type kind changed (class -> struct, interface -> class...) | AC1 | `modifier-changed` | error |
| T3 | type accessibility narrowed (3.2) | AC1 | `visibility-reduced` | error |
| T4 | type `abstract` or `sealed` added; `static` added/removed | AC1 | `modifier-changed` | error |
| T5 | type gained generic parameters / lost them (key arity differs) | AC1 | `member-removed` on the old key + non-breaking "added" for the new key (identity includes arity) | error |
| T6 | surface type new | AC2 | non-breaking line | - |
| T7 | nested surface type absent: same as T1 with key `Ns.Outer.Inner`; when the outer type is removed only the outer is reported (T1), nested types and members are not repeated | AC1 | `member-removed` | error |
| T8 | `readonly struct` -> `struct` (readonly removed) | - | `modifier-changed` | warning |
| T9 | type parameter constraint added or changed so that the new set has a constraint the old set lacked (`where T : class` added, `: IFoo` added); removed or loosened = non-breaking line | - | `modifier-changed`, `oldValue`/`newValue` = constraint texts | error |
| M1 | surface member absent (all overloads handled by 3.4) | AC1/AC6 | `member-removed`, symbol `Ns.Type.Member` | error |
| M2 | member new (class/struct/record/enum, or interface member WITH body) | AC2 | non-breaking line | - |
| M2i | interface member added WITHOUT body (abstract, incl. `static abstract`) | AC1 | `member-added` | error |
| M3 | accessibility narrowed (3.2); also accessor narrowed (`set` public -> internal) | AC1 | `visibility-reduced` | error |
| M3w | accessibility widened | AC2 | non-breaking line | - |
| M4 | `static` added or removed | AC1 | `modifier-changed` | error |
| M5 | `abstract` added (member or type); `sealed` added (member override or type); `readonly` added to field | AC1 | `modifier-changed` | error |
| M5r | `abstract`/`sealed`/`readonly` removed; `abstract` -> `virtual` | AC2 | non-breaking line | - |
| M5v | `virtual` removed (overriders stop compiling) | AC1 | `modifier-changed` | error |
| M5o | `override` removed (derived overrides no longer reach this member) | - | `modifier-changed` | warning |
| M5q | `required` added to a property/field | AC1 | `modifier-changed` | error |
| M5g | method constraint added (same as T9, on a method's type parameter) | - | `modifier-changed` | error |
| M5d | interface member loses its default body (`hasBody` true -> false) | AC1 | `modifier-changed` | error |
| M6 | parameter count: new trailing parameter with no default and not `params` | AC1 | `parameter-added-required` | error |
| M6o | new trailing parameter with default or `params` | AC2 | non-breaking line | - |
| M7 | parameter removed (position-compared; ignorable one: default/`params`) | AC1 | `parameter-removed` (+ `breaksCallsWithArgs` when it had a default or was `params`) | error |
| M8 | parameter type changed at a position (canonical text differs) | AC1 | `parameter-type-changed`; severity `warning` when the texts differ only by a trailing `?` | error/warning |
| M9 | `ref`/`out`/`in`/`ref readonly`/`scoped` added, removed or changed; `params` removed; `this` added or removed (extension vs instance call). A receiver type change is M8 at position 0 | AC1 | `parameter-modifier-changed` | error |
| M9p | `params` added | AC2 | non-breaking line | - |
| M10 | default removed from a parameter | AC1 | `parameter-optional-to-required` | error |
| M10o | default added | AC2 | non-breaking line | - |
| M11 | return / property / field / event / indexer type changed | AC1 | `return-type-changed` (methods, operators, delegates) or `member-type-changed` (property, field, event, indexer) | error |
| M12 | property accessor removed (`get`/`set`/`init`) | AC1 | `member-removed`, symbol `Ns.Type.Prop.set` | error |
| M12o | accessor added | AC2 | non-breaking line | - |
| E1 | enum member removed | AC1 | `member-removed` | error |
| E2 | enum member added | - | `member-added` | warning (same as the existing TS enum rule: exhaustive switches) |
| E3 | enum explicit initializer text changed | - | `member-type-changed` with `oldValue`/`newValue` | error |
| P1 | primary constructor parameters | AC1 | handled as one constructor member `.ctor` with those parameters (M6-M10). `record`/`record struct`: each parameter is also a public init property member (M1/M11). `class`/`struct` primary-constructor parameters are NOT members (captured state, not API): removing one is M7 on `.ctor` only | - |

Every breaking row fills `oldValue`/`newValue` and `line` (the new declaration line, old line for removals). Parameter-level rows (M6-M10) carry only that parameter's canonical type text in `oldValue`/`newValue`; member-level rows (M1, M11) carry the member signature or type text. `symbolName` for the same overload set is shared; the description starts with the member signature (at most 4096 chars, 6.4), e.g. `Write(string,int): parameter 2 type changed int -> long`.

Parameter lists are compared by position (M6-M8): a parameter inserted in the middle of a list shifts every later position and reports one change per shifted parameter (a cascade). This is expected, not a bug; one test pins it (8.1).

Not detected (no AC, stated in 7.1 so the tool never claims completeness), each with its reason: parameter renames (break named arguments only) and default value changes (value, not shape); attributes; nullable annotations on reference types (warning only when `?` differs); a base that resolves only through type resolution (a simple name is matched through the file's `using N;` only when exactly one candidate fits, see 13); `new` (hiding, no consumer impact); `const` -> `static readonly` and back (needs constant-expression use, not syntax); `unsafe`/`extern`/`volatile` (no source-level contract change); an instance field added to a struct (layout only, source-compatible); records' synthesized members (`Equals`, `Deconstruct`, `Clone`, `PrintMembers`, copy constructor: not modelled); implicit enum ordinal shifts; members under `#if`; `partial` parts in other files.

### 3.6 Results

`compareCSharpModules(filePath, oldContent, newContent): SignatureComparisonResult[]` groups changes by `symbolName`, in sorted-by-line order (deterministic), one `SignatureComparisonResult` per symbol (`hasBreakingChanges`, `breakingChanges`, `nonBreakingChanges` as existing). Empty `oldContent` (trim === '') = new file: every surface type is non-breaking T6, never an error (same as TS). Both sides empty -> `[]` (nothing declared is a true answer, not a parse failure).

### 3.7 Notes (the "never silent" channel)

`CSharpApi.notes` are appended to the first result's `nonBreakingChanges` as lines starting `Not compared: `, so no change to `AnalyzeBreakingChangesResult` or the worker protocol is needed. Every source-derived string in a note, description, `symbolName`, `oldValue`/`newValue` or error (basename, type names, partial type names, type text, enum initializers) goes through `visibleText` (`src/analyzer/utils/skippedFiles.ts:46`) and the 512 (names, basename) / 4096 (type text, keys) caps of 6.4; the `symbolName` filter and `csharpDeclaredNames` use the same visible form, so they stay consistent. Emitted when: the file has inactive `#if` regions (`inactiveRanges` non-empty): `Not compared: N conditional-compilation (#if) region(s); only code active with no symbols defined was compared`; a `partial` type is present: `Not compared: partial type X may have parts in other files`; the scoped-refusal rule (5.2) lets a side with syntax errors only inside bodies/initializers through: `Not compared: N syntax error(s) in code outside the public surface (method bodies, initializers, non-public declarations) (first at line L in <old|new> content); only declarations were compared`. If the comparison has no result and a note exists, return one result `{ symbolName: <file basename>, hasBreakingChanges: false, breakingChanges: [], nonBreakingChanges: [note...] }`.

## 4. Layer work

### 4.1 analyzer (lucas)
- `csharpSignatureParser.ts`, `utils/csharpSignatures.ts`, `utils/csharpApiDiff.ts` (diff, <= 300 lines each; extract by rule group if S3776 > 15).
- `SignatureAnalyzer.ts` branch map (section 2); `BreakingChangeType` +2 values (3.5).
- `src/analyzer/ast/AstWorker.ts` init await (l.205); export `modifiersOf` and `typeParameterNames` from `csharpSyntax.ts`.
- `csharpLimits.ts`: new `MAX_CSHARP_SIGNATURE_SOURCE_CHARS`, `MAX_CSHARP_PARAMS_PER_MEMBER` (256), `MAX_CSHARP_TYPE_PARAMS` (64), `MAX_CSHARP_CHANGES_PER_FILE` (10_000: breaking lines, non-breaking lines and notes together), `MAX_CSHARP_CONSTRAINTS_PER_TYPE_PARAM` (64), `MAX_CSHARP_PARSE_MS` (1_500); reuse `MAX_PARTS_PER_TYPE` (64, `csharpLimits.ts:17`) for partial parts.
- `ReviewGateAnalyzer.ts:1094` rethrow for `.cs` (guard only, 1.3).
- Architecture: analyzer is one layer, so no `graphit.architecture.json` change is expected; verify with `graph-it check-architecture` (0 violations, 0 unmatched files), and add the relationship in the same change only if it does report one, never weaken a rule.

### 4.2 mcp + cli (marco)
- `src/mcp/types.ts` l.1744 `BreakingChangeType`: same two values (parity test: both unions equal, by `expectTypeOf` or a keys list compared in a unit test).
- `impact.ts executeAnalyzeBreakingChanges`: no code change expected (the worker does the init). Verify the message of a pre-init/syntax/limit error is passed through untouched (it is today, `The analyzer's message already names what is wrong`).
- `toolDescriptions.ts` `analyze_breaking_changes` (both `mcp` and `lm` DETECTS lines): add C# (visibility, static/abstract/sealed/virtual/required, ref/out/in/params, overloads by parameter list, interface member added, constraints) and the "Not detected" list of 3.5. Both descriptions say that clients must tolerate `type` values they do not know (two are new: `parameter-modifier-changed`, `modifier-changed`). Update `.claude/rules/user-contract.md`-driven docs: `docs/CLI.md`/`docs/ai-integrations.md` language list if they enumerate languages; README stays <= 220 lines (check with `wc -l`).
- CLI is the generic `graph-it tool analyze_breaking_changes`: no new command or option. The `--old-content`-style way of passing content is unchanged; document nothing new.
- Path validation for `filePath` is central (`PATH_PARAMS`, types.ts l.1123): do not add another check; black-box proves the outside-workspace case (6.4).

### 4.3 extension (kevin)
- `LmToolsService.ts:1632-1637`: when `.cs`, an omitted `newContent` is read with `readCacheFile` (5.1, all languages) instead of `fs.readFile`; `await initCSharpSignatures(this.extensionPath)` inside the existing try (the enclosing function is already async) so an init error becomes `errorResult(message)`. The LM path runs in process, without the worker: its time budget is in 8.2.5.
- Same `description` text parity with MCP `lm` lines.
- E2E (`tests/e2e`): one VS Code LM tool run on a `.cs` fixture (breaking + failure case).

## 5. Error contract (MCP, CLI, LM tool; all three show the thrown `message`)

| Case | Behaviour | Message starts with |
|---|---|---|
| 5.1 `newContent` omitted | all languages: `readCacheFile(file, 1_048_576)`; its messages embed the absolute path, so map `refusalOf(error)` to fixed texts and never pass them through: `ECACHE_TOO_LARGE` / `ECACHE_CHANGED` -> `File too large to compare: <relative path> is above 1 MiB.`; `ECACHE_NOT_REGULAR` (link, pipe, directory, device) -> `Cannot compare <relative path>: not a regular file.`; `ENOENT`/other -> the existing `Cannot read current file:` with the workspace-relative path. These errors are thrown before the callers' catch-alls (`impact.ts:112-116`, `LmToolsService.ts:1634`), which must not rewrap them. Never `breakingChangeCount: 0` | fixed texts above |
| 5.2 Syntax error (scoped, below) | refusal names the side and the first error line, never the node text | `C# syntax error in <old|new> content of <basename> at line N: <public declaration header|type or namespace level>` |
| 5.3 Pre-init sync call | throws, no `[]`/0 | `C# signature analysis is not initialized:` |
| 5.4 Init failure (missing or wrong wasm path, no/wrong `extensionPath`) | throws one fixed message, no path in it; the factory error is the `cause` | `Failed to initialize C# WASM parser: language files could not be loaded` |
| 5.5 Limit exceeded (6) | `limitError(...)` from `csharpLimits.ts` (workspace-relative name, control characters visible, code `ANALYSIS_LIMIT_EXCEEDED`); the worker keeps the message only, so tests assert the text and that it is bounded (< 1 KiB) | `C# analysis limit exceeded:` |
| 5.6 Binary content (NUL) | refused, after the size check (MCP schema already refuses NUL in `FileContent`; the analyzer checks for the LM path) | `<visibleText basename> is binary (NUL bytes), not C# source` |
| 5.7 File outside workspace | refused by the central path check (`PATH_PARAMS`); black-box proves it for a `.cs` path | existing wording |
| 5.8 `symbolName` unknown | existing `symbolNotFoundMessage`; close names come from the already-built `CSharpApi` of each side (no second parse or walk), `symbolName` capped at 500 chars in the analyzer for `.cs`; the suggestion pass is bounded (12.4) | existing |

5.2 scoped rule (replaces "any `hasError` refuses"). Measured with the SHIPPED grammar, `node_modules/tree-sitter-c-sharp` 0.24.0 (`esbuild.js:119`; `.claude/aidd-state/919/probe-errors-shipped.txt`; the first probes used the older tree-sitter-wasms 0.20 grammar and are void): `hasError` on 28 of 823 Serilog files (3.4 %; mostly `#if`/`#endif` splitting declarations at type level, plus protobuf-generated code), 2 of 110 CleanArchitecture files (`//#else` in templates), 2 of 332 files of the private C# repo (both inside method bodies). A strict refusal would refuse files whose only error is in a body, while a partial tree is only dangerous when it can hide a declaration. Every probe and test of this feature must load the shipped 0.24 wasm (`dist/wasm/tree-sitter-c_sharp.wasm`), never another grammar.

Only when `rootNode.hasError`, one iterative walk (explicit stack, no recursion, no `.parent`) over the tree finds every ERROR/MISSING node and carries the declaration context. It REFUSES (first such node, in document order) when an ERROR/MISSING node:
- (a) is, or is inside, a surface declaration header: modifiers, return/field type, name, type parameters, parameter list, accessor list, base list, enum members, primary-constructor parameters; a MISSING or ERROR modifier counts;
- (b) is a direct child of a type body, namespace body, enum body or the compilation unit (a swallowed declaration);
- (c) is the parent of a type, namespace or member declaration, or such a declaration is itself ERROR/MISSING.
Otherwise (errors only inside method bodies, accessor bodies, initializers, expression-bodied members, or in the header of a non-surface declaration) it COMPARES and adds the 3.7 note with the count and the first line. Refusal and note name the side (`old`/`new`) and a line, never node text. Risk: a construct the pinned grammar cannot parse in a header or at type level makes that file unusable; 8.3 measures refused vs noted counts per corpus, and every refusal must be explained by (a), (b) or (c).

## 6. Work bounds, one per input class (each with a test)

Each bound is checked before the work it limits, or incrementally during the walk, and a hit is an error, never a truncated result. New constants live in `csharpLimits.ts` next to the existing ones; `limitError(what, count, cap, filePath, rootDir)` builds every message.

| Input class | Bound | Reuse | Test |
|---|---|---|---|
| 6.1 file size, per side | `content.length` <= 1_048_576 (= `PAYLOAD_LIMITS.FILE_CONTENT`; the LM tool has no schema, so the analyzer enforces it). Checked FIRST, for both sides, before the NUL scan, trim or any other O(n) step. Omitted `newContent`: `readCacheFile` bounded read (5.1, 12.1) | new `MAX_CSHARP_SIGNATURE_SOURCE_CHARS` | 1 MiB passes, 1 MiB + 1 -> `C# analysis limit exceeded: source size` for old and for new, LM path included; a 1 MiB + 1 file of NUL bytes reports the size, not binary; omitted `newContent` on a 1 MiB + 1 file on disk -> the 5.1 too-large error, at most size + 1 bytes read. Both caps are bytes-equivalent by intent: the disk cap counts bytes (`fstat`), the inline cap counts UTF-16 units (`length`); the disk cap is a pre-read guard only, the char cap is authoritative after decoding (a 1.2 MB non-ASCII file of 700K chars is refused on disk, accepted inline: stated, tested once) |
| 6.2 declarations per side | `MAX_CSHARP_SYMBOLS_PER_FILE` = 10_000. Counted on every push to the walk stack: types, members, enum members and accessors count; parameters and type parameters do not (own caps, 6.4). The 10_001st push throws, mid-walk | existing constant | 10_000 passes; 10_001 -> limit error and the walk visited <= 10_001 declarations (counter spy: refusal during the walk, not after); time of the 10_000 case in the PR |
| 6.3 nesting of types/namespaces | `MAX_NESTING` = 128 via `assertNesting` | existing | 128 passes, 129 -> limit error (not a parse error), a dotted namespace counted per segment; the same with an ERROR inside a method body |
| 6.4 text length and counts | check `endIndex - startIndex` of the node BEFORE building `.text`/leaf text: names <= `MAX_CSHARP_NAME_CHARS` 512; canonical type text, enum initializer text (`enumValue`: limit error, never a silent marker or cut), member identity, type `key` and `symbolName` <= `MAX_CSHARP_ID_CHARS` 4096 (the key check runs when the parent key is extended, so a deep chain stops early); parameters per member <= `MAX_CSHARP_PARAMS_PER_MEMBER` 256; type parameters per declaration <= `MAX_CSHARP_TYPE_PARAMS` 64 | existing + 2 new | each at cap passes and cap + 1 -> limit error: 513-char name, 4097-char type, 4097-char enum initializer, 257 parameters, 65 type parameters, 4097-char key; a 128-deep chain of 512-char type names holding 9_000 members -> limit error in bounded time and memory (no 9_000 x 64 KiB keys) |
| 6.5 duplicates and overload groups | duplicates on one side per 3.4 (`Map<identity, member[]>`, k-th with k-th); canonical type rewrite = one tokenisation + `Map` lookup (3.3); cost per file O(members + total type text) | - | 10_000 identical signatures old vs new -> 0 changes and finishes < 1 s; same list reversed -> same result; 10_000 overloads of one name removed -> 10_000 `member-removed` rows accepted (at the 6.6 cap), 10_001 -> limit error, without quadratic time |
| 6.6 output | one `OutputBudget` per comparison: every built string is charged with its `length` AS EMITTED (after `visibleText`, which expands one character up to 8x) (keys, identities, canonical types, `symbolName`s, `oldValue`/`newValue`, descriptions, notes), cap `MAX_CSHARP_OUTPUT_BYTES` (8 MiB, existing); overflow -> `limitError('output size', ...)`, never a truncated list. Lines per file (breaking + non-breaking + notes) <= `MAX_CSHARP_CHANGES_PER_FILE` (10_000), same error (`impact.ts:148` `push(...lines)` throws RangeError past ~120k). Partial parts merged with `push`, never `concat`, capped by `MAX_PARTS_PER_TYPE`; one aggregated partial note (count + first names). Parameter rows carry only the parameter's type (3.5) | existing + 1 new | 1 MiB file of methods whose every parameter type changed -> limit error, worker message < 1 KiB; 10_001 non-breaking lines -> limit error; control-character names charged post-escape; 65 partial parts -> limit error; a file just under the budget is accepted and its result is complete |

Single tree lifetime: the old side is read to a `CSharpApi` and its tree deleted before the new side is parsed (3.1).

## 7. Documentation and tool text

7.1 `toolDescriptions.ts`: C# DETECTS line, and `LIMITS` line: "C# types are compared as written, not resolved; renamed parameters, default values, attributes, bases that need type resolution, records' synthesized members, `#if` branches and partial parts in other files are not compared; a rename is reported as a removal"; plus the unknown-`type`-values sentence (4.2).
7.2 CHANGELOG is written at release only; no entry now.

## 8. Tests and hand-back checks

### 8.1 Unit (vitest, one file per module, `tests/analyzer/`)
- One success and one failure/edge per row of 3.5 (all rows, sub-ids included: T1-T9, M1-M12o, M2i, M3w, M5x, E1-E3, P1), asserting `type`, `severity`, `symbolName`, `oldValue`/`newValue`.
- Overloads (AC6): remove one of two `Write` overloads -> M1 with the removed signature; swap two same-count overloads; add overload -> non-breaking; `Write(int)` -> `Write(long)` single overload -> `parameter-type-changed`; `ref` <-> `out` same identity -> `parameter-modifier-changed`; generic `T`->`U` rename -> no change; `int` <-> `Int32` -> no change; `List<int /* c */>` = `List<int>`; remove overload A and add overload B of the same arity -> documented 1-to-1 false pairing (reported as `parameter-type-changed`, the 3.4 shortcut); a parameter inserted mid-list -> the cascade of 3.5.
- Surface (3.2): `internal` class with `public` member is off-surface; nested public class in internal class off-surface; protected member of sealed class off-surface; explicit interface implementation ignored; nested public type removed (T7); partial type with `partial` added/removed -> no change, parts merged.
- Shapes: file-scoped and block namespaces, record positional (parameter = property) vs class primary constructor (parameter is not a property), indexer, operator pairs (`==` removed while `!=` stays -> one M1 each), conversion, event add/remove and event type change, delegate, static abstract interface member, default interface method gaining and losing its body (M5d), enum explicit values.
- New rows: `ref readonly`/`scoped`/`this` added and removed, receiver type change (position 0), constraint added/loosened on a type and a method (T9/M5g), `virtual` removed, `override` removed, `required` added, `readonly struct` -> `struct`, `new`/`const`/struct field added produce no change (documented as not detected).
- Errors (section 5): each row, including pre-init (call `compareCSharpModules` before init in an isolated module instance); init with a wrong `extensionPath` (via `AstWorker` data, as the worker gets it): message equals the 5.4 text and contains no `/` or `\\`; parse returning `null` throws; spy test: a throw while reading the new side still deletes the old tree; `.csproj` path not routed; `extractSignatures('x.cs')` throws; `ReviewGateAnalyzer.extractTopLevelFunctions` rethrows for `.cs` with no init.
- Scoped refusal (5.2), each on an old-only and a new-only error: ERROR in a header (a), at type level (b), parent of a declaration (c), MISSING/ERROR modifier -> refusal naming side and line; a raw string literal in a method body plus a really removed overload elsewhere -> M1 reported with the note; a run of garbage `{` -> refusal; an error inside a private method body or initializer -> comparison plus the note with count and first line; 100_000 nested `{` -> refusal without stack overflow; the 129-nesting file with an ERROR elsewhere -> limit error.
- Bounds 6.1-6.6 as listed there, plus a file name holding a control character: every message shows it as `\u{..}` and no raw control character reaches the output.
- Golden/regression: existing TS and Python signature tests untouched (run `tests/analyzer/SignatureAnalyzer*.test.ts`).
- Parity test of the two `BreakingChangeType` unions.
- Mutation-style: for each rule a case where flipping the comparison would fail the test (coverage >= 80% on touched files).
- Corrupt input: non-UTF-8 replacement chars, NUL (after the size check), 1 MiB of `{`, a file of only comments, BOM prefix.
- MCP: `tests/mcp/tools/impact.test.ts` extended with a `.cs` case through the real worker (wasm available) and the 5.x failure cases; CLI `tests/cli` `tool analyze_breaking_changes` on a `.cs` fixture.

### 8.2 Checks before hand-back (all by the developer, in this order)
1. `npx vitest run <touched test files>`; `npm run lint`; `npm run check:types`; `npm run build` (vitest does not bundle the worker; confirm the worker bundle still loads `tree-sitter-c_sharp.wasm` through `npm run package && npm run package:verify`: 0 `.map`, wasm present).
2. `graph-it check-architecture`: 0 violations, 0 unmatched files.
3. `npm run aidd:prepush -- --only sonar`: 0 open issues, S3776 <= 15, duplication < 3 %.
4. A/B `scripts/bench-e2e.mjs` on the C# corpus (`scripts/bench-corpora.json` "csharp", Serilog v4.2.0, edit `src/Serilog/Core/Logger.cs`), same machine, base main d9b9dc68 vs branch: report `analyze_breaking_changes` on the corpus edit file (cold and warm), and confirm no regression on the other languages' rows. The bench has no signature row for C# today: add the `analyze_breaking_changes` row for the C# corpus only if cheap, otherwise time it with a one-off script and quote the numbers (do not claim a bench result that does not exist).
5. Output at scale and time budget, named shapes: 1 MiB error-recovery garbage (`x y z; ) (` repeated, in a body and at top level; expect the parse-time limit error in < 2.5 s per side), 1 MiB `{` run, 1 MiB `;` in a body, the 10_000-declaration file (6.2) and 10_000 rows near the 6.6 budget, both sides, through the in-process LM tool path (`SignatureAnalyzer` called directly, warm) finish in < 3 s each, and through the MCP worker (cold init included) report the measured times; every case ends in a result or the limit error, never a hang. Numeric budget for the MCP path too (< 5 s per case, `responseFormatter` included). Quote the measured times in the PR. No visual output is touched.
6. Corrupt cache input: n/a (no cache added). Say so in the PR instead of skipping silently.

### 8.3 Black-box as a user (CLI and MCP), fresh clone, failure cases included
- Public repo: fresh clone of Serilog at the `bench-corpora.json` commit; make three real edits to `src/Serilog/Core/Logger.cs` and `src/Serilog/Configuration/LoggerSinkConfiguration.cs` (remove a public overload, add a required parameter, narrow `public` to `internal`), run `graph-it tool analyze_breaking_changes` with `oldContent` from `git show` and MCP over stdio (`tools/call`) on the same inputs; both outputs must agree. Also run over every `.cs` of Serilog and of CleanArchitecture (`scripts/bench-corpora.json`) with old = new: expect 0 breaking changes and 0 false results (any breaking row on an identical file is a bug). Report per corpus the counts compared clean / compared with a note (error only in bodies) / refused. Every refusal must be explained by 5.2 (a), (b) or (c) with its line; hand-check 20 noted files that the note is right and that no declaration was missed. The shipped-grammar measure (28/823, 2/110 and 2/332 files with `hasError`) is the ceiling for refusals; report the real number, do not claim a rate not measured.
- Private C# repo (the one used for #912/#913 checks): same runs on 2 real diffs from its history. Never name the repo, its files or symbols in any committed file, PR text or issue (public repo); put results in the chat/handoff only.
- Failure cases, each through CLI and MCP (and the LM tool in the E2E): missing file with `newContent` omitted; file with a syntax error on each side; path outside the workspace; `.cs` file with a 10_001-declaration body; 1 MiB + 1 file; omitted `newContent` on a 1 MiB + 1 file on disk; init against a wrong `extensionPath` (fixed message, no path); unknown `symbolName`; empty `oldContent`; first call after a fresh process start (init path) and a second call (memoised).
- Also on Serilog: remove overload A and add overload B of the same arity in one edit and record what is reported (the 3.4 shortcut).
- Check that no error becomes `breakingChangeCount: 0` and no absolute workspace path appears in a new message.

## 9. Estimate

| Dev | Work | Size | Reason |
|---|---|---|---|
| lucas | 4.1: grammar walk, scoped error rule, surface rules, overload matching, 3.5 table (about 45 rows), bounds and output budget, error contract, about 35 test groups | L (upper end) | most rules of the issue (AC1, AC2, AC6) are here; the scoped-refusal walk and the bounds add measurement and test cost; the C# grammar details (primary constructors, accessors, explicit interface impls, nested types) cost measurement time |
| marco | 4.2: types parity, tool text, docs, bounded omitted-`newContent` read, black-box CLI+MCP on two repos, refused-vs-noted counts, bench A/B | M | little code, but the real-repo black-box and the per-corpus counts are the bulk |
| kevin | 4.3: LM tool init, bounded read, E2E | S | one await, one read swap and one E2E case; the init path itself is lucas's |
Total: L (marc-orchestrator estimate confirmed). Critical path: lucas -> marco/kevin.

## 10. Decisions taken in review r1 (no longer open)

1. Scoped refusal instead of strict (5.2). 2. ReviewGate init wiring in #920 (1.3). 3. A rename is `member-removed`; the tool description says "removed (or renamed)". 4. No ADR: two additive `BreakingChangeType` values, no field rename; the tool description tells clients to tolerate unknown `type` values (4.2).

## 11. Changes in r1 (review items of `spec-review-r1.md`)

| # | Where addressed |
|---|---|
| 1 | 5.2 scoped rule (table row + text), 3.7 note, 8.1 "Scoped refusal" tests, 10 |
| 2 | 8.3 (old = new on Serilog and CleanArchitecture, refused vs noted counts, 20 hand-checked files); the "Risk:" sentence rewritten in 5.2 |
| 3 | 3.5 header (two truly new values, checked against both unions), 4.1, 4.2 (unknown-`type` sentence), 7.1 |
| 4 | Header (no config change), 1.3 (`AstWorker.ts` path and lines), 3.1 (`csharpDeclarations.ts`, `modifiersOf` + `typeParameterNames`, already-exported helpers), 4.1 |
| 5 | 1.3 AstWorker bullet, 5.4, 8.1 wrong-`extensionPath` test, 8.3 failure cases |
| 6 | 1.3 ReviewGate bullet (guard, #920, test with no init), 10 |
| 7 | 3.5 T1 (unchanged) + 7.1 "removed (or renamed)", 10 |
| 8 | 3.5 cascade paragraph, 3.4 shortcut, 8.1 tests, 8.3 Serilog false-pairing run |
| 9 | 3.1 fields, 3.2 (partial, nested), 3.3 (constraints), 3.5 rows T7-T9, M5v, M5o, M5q, M5g, M5d, M9, P1, "Not detected" list with reasons, 8.1 shapes/new rows |
| 10 | 6.1, 3.1 (order of work, per-side `finally`), 8.1 spy test |
| 11 | superseded by 12.1 (`readCacheFile`, all languages), 5.1, 6.1 test, 4.3 |
| 12 | 6.2 (what counts, mid-walk throw, spy test) |
| 13 | 6.4 (span check before text, `enumValue`, 256/64 caps, 4096 key/symbolName, 128-deep chain test), 4.1 constants |
| 14 | 3.4 duplicates, 3.3 single tokenisation, 6.5 |
| 15 | 6.6 and 3.5 (parameter rows carry the parameter type), 8.1 |
| 16 | 5.2 (iterative walk), 3.1 (accessibility carried on the stack), 8.1 (nesting and 100_000 `{` tests) |
| 17 | 1.3 (not re-entrant, null parse throws), 8.1 |
| 18 | 1.3, 5.4, 8.1 (no path separator in the message) |
| 19 | 3.3 (leaf tokens, comments skipped), 3.7 (`visibleText` on every string, caps), 5.2, 5.6, 8.1 (control-character file name, `List<int /* c */>`) |
| 20 | 8.2.5 (< 3 s, measured times in the PR), 6 intro (rewritten sentence) |

## 12. Round-2 decisions (review r2, applied by the orchestrator; authoritative where earlier text differs)

1. Bounded read for the omitted-`newContent` path in ALL languages (Nathan option, orchestrator decision): reuse `readCacheFile` (5.1), no `readCSharpSource`, no `.cs` branch. Consistent with the 1 MiB inline `FileContent` schema cap; a TS/Python file above 1 MiB on disk now gets the 5.1 error instead of an unbounded read. Docs wording: "bounded read (robustness)". Tests: file grown after the size check (at most size + 1 bytes read, `ECACHE_CHANGED` -> fixed text), FIFO (POSIX only, no hang), symbolic link inside the workspace (refused, `not a regular file`), directory, missing file keeps `Cannot read current file:`; no absolute path in any of these messages.
2. Parse time: `MAX_CSHARP_PARSE_MS` via `progressCallback` (3.1/1.3), `parser.reset()` in `finally` on every null/throw path. Tests: valid parse right after a cancelled one returns `compilation_unit` without ERROR; spy that `reset` was called; garbage shape of 8.2.5 hits the limit error.
3. Constraints (T9/M5g): `MAX_CSHARP_CONSTRAINTS_PER_TYPE_PARAM` (64), counted across duplicate `where` clauses for the same parameter, checked on `namedChildCount` before building text; comparison by `Set` of canonical constraint texts (breaking = new set has an element the old set lacks). Tests at 64 and 65, and 100_000 identical constraints -> limit error in < 1 s.
4. `symbolName` suggestions: close names derive from the `CSharpApi` already built per side (no second parse, same bounds and `visibleText`); `symbolName` capped at 500 chars for `.cs`; the suggestion pass is bounded (at most 2_000 candidates of at most 256 chars, else the fixed "No symbol with a similar name" text; the result stays an error). `closestNames` (`SymbolLookup.ts:47`) is shared with released paths: apply the candidate bound there, in this PR, neutral wording. Test: 10_000 names of 600 chars + a missing 500-char `symbolName` -> error in < 1 s.
5. Walk: reuse `traverse` (`csharpSyntax.ts:212`, cursor, enter/leave) and prune subtrees whose `hasError` is false during the error scan; outer type parameters of nested generic types resolved by push/pop on one shared `Map` (never a copy per type). Check `namedChildCount` of parameter and type-parameter lists before materialising them.
6. Tree lifetime test: spy that `delete` is called exactly once per tree, including a throw during the walk of the same side.
7. Sanitisation tests: control and bidi/format characters in a member name, namespace, type text, enum initializer, partial type name and note; the basename is capped AFTER `visibleText` so a 5.5 message stays < 1 KiB.

## 13. Round-4 decisions (human override, all fixed in this PR)
1. An abstract member added to an abstract class is an error only when outside code can derive from the class: the type is open to derived types (`public`, `protected`, `protected internal`) and it has no declared constructor (the implicit one is protected) or at least one constructor that is `public`, `protected` or `protected internal`. The interface rule is unchanged.
2. `const` values compare by key: integer literals by value (`1` = `0x1` = `1L` = `1_0`... as the enum path), plain and verbatim string literals by decoded value (`"a"` = `@"a"`, escapes decoded); anything else by its tokens. The text shown is the literal as written. Above 4096 characters the digest path stays.
3. A removed member or base of a type that is `partial` in the new content is a warning whose description says it may sit in another part. A type no longer `partial` has no other part: its removals stay errors. Additions are unchanged.
4. Bases: a base written simply on one side and qualified on the other (`List<int>` with `using System.Collections.Generic;`) is the same base when exactly one base of the other side fits the file's plain `using N;` namespaces (aliases and `using static` left out), and no type of the file has that simple name (a local type shadows the import). Otherwise the comparison is unchanged: a removal is reported (no false negative). A base shows the type parameter names of the type that lists it (`B<T>`, never `B<!0>`).
5. An enum underlying type change reports `underlying type changed byte -> int` (error), not a lost base.
6. The workspace root reaches `compareCSharpModules` on every production path (`SignatureAnalyzer(rootDir)`: AST worker `workerData.rootDir`, `ReviewGateAnalyzer`, `LmToolsService`), so limit and refusal messages name the workspace-relative path (5.5), never an absolute one.

## 14. Round-6 decisions (human override, last round)
1. Base pairing is bounded. The plain `using N;` namespaces of a side are a set (at most 2000, else the limit error `using directives`); a pair costs one lookup, with no per-pair rebuild. The removed x added pairs of a file are budgeted (500 000, `MAX_CSHARP_BASE_PAIRS`): past it nothing is paired, so the removal and the addition both stay (no false negative). The bases of a partial type are capped after the merge of its parts (64, limit error `bases per type`).
2. A type stores only the type parameter names it declares and a link to its declaring type (`scopeParamNames`); the names in scope are resolved when a base is shown, so a sibling of a deep generic type costs no copy.
3. An abstract member added to an abstract class that outside code can derive from, with an accessibility outside code cannot reach (`internal`, `private protected`), is an error: "abstract member not accessible outside the assembly: derived types cannot implement it" (CS0534). `public`, `protected`, `protected internal` keep the item 1 rule of section 13; a class nobody can derive from stays silent.
4. A type the file declares shadows an imported base by simple name and type argument count (`X` does not hide `X<T>`).
5. The "partial type may have parts in other files" note covers the types still partial in the new content, plus the partial types of the old content that are gone from the new one. A type no longer partial gets no note.
6. `const` keys: a character literal by its value (`'a'` = `'\x61'` = `'a'`); a real literal by suffix class and numeric value (`1f` = `1.0F`, `1d` = `1.0` = `1e0`); `decimal` and every other text unchanged. The text shown for a signed literal has no inner space (`-1`).

## 15. Round-7 decisions (human override, last round)
1. A `const` of declared type `float` or `double` compares by the value it stores: any numeric literal (integer, hex, binary, real, `f`/`d` suffix, digit separators) is read as a number, `float` rounded to single precision (`Math.fround`). `double A = 1` = `1.0` = `1d` = `0x1`, `float 0.1f` = `0.10000000149011612f`, `16777216f` = `16777217f`. Other types are unchanged; `decimal` stays text (`1m` differs from `1.0m`, scale).
2. Redundant parentheses around a numeric literal or a signed one are dropped for comparison and display (`(-1)` = `-1`, `((1))` = `1`). Any other parenthesised expression keeps its text comparison.
3. A class that already declared (old content) an abstract member outside code cannot implement (`internal`, `private protected`) was not derivable outside the assembly: adding another abstract member is no error. The plain-abstract rule agrees (`isDerivable` is false for such a type).
4. A declared type shadows an imported base only when it is visible by simple name from the deriving type: a top-level type, or a nested type of the deriving type or of one of its enclosing types. A nested type of an unrelated type does not.

## 16. Round-8 decisions (human override)
1. An abstract member added to an abstract class breaks only when the old class was derivable outside the assembly (type and a constructor open to derived types, no `internal` / `private protected` abstract member) and the new one still is. A class that drops its blocking member and adds a public abstract one in the same edit breaks nobody: no outside type could derive from the old one.
2. The shadow lookup walks the deriving type's enclosing chain (at most the nesting cap) over sets built once per file; nothing is copied per type, so many nested siblings cost linear time.
3. A nested type of a class some base list of the file names may be inherited, so it shadows an imported base of the same name everywhere in the file (no base resolution: errs toward keeping a removal, never a false negative).
4. A `float` or `double` zero keeps its sign: `-0.0` and `0.0` store different values (`1 / x` tells them apart). An integer zero has no sign.
