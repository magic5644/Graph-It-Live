# #925 C# missing-attribute check (spec, #880 part 2)
Status: round 1 (design correction after julien-spec-devil and nathan r1), spec pending devil review. Class L (classification said M: see section 14). Schema 24 -> 25. Review r1 items: section 16.
Design: `docs/architecture/ADR-414-decorator-applications.md` addendum A1-A4 (#868) and Addendum #924 (C1-C8). This spec adds what they do not say; the ADR addendum #925 (leo) records sections 4.4, 4.6 and 4.7.
Developers: lucas (analyzer), marco (MCP), kevin (CLI, LM tool, E2E, black-box), leo (ADR, CHANGELOG, docs). Line numbers on main b7812f87: re-grep by symbol.
Out: struct, record struct, interface, enum, delegate as "class" targets; properties, fields, parameters, constructors, operators, indexers, accessors as "method" targets; attributes of base classes outside the workspace; project scope (#898); generated-file exclusion; `--target property`.

## 1. AC map
| AC | Where |
|---|---|
| #880 AC3 check on C# classes and methods, same rule format as TS (example: every public method of an `[ApiController]` class carries an `[Http*]` attribute) | 4 (rule), 4.3 (wildcard, needed by the example), 9 (change map), 10.1 (U1-U58) |
| #880 AC6 (check part): unit success/edge/failure, LM tool or VS Code E2E, black-box CLI and MCP on a public ASP.NET Core project with failure cases | 10.1, 10.2 (E2E), 10.3 (black-box) |
| Retro rule (implicit forms) | 8 |
| Bounds, bench, hand-back | 7, 11, 12 |

## 2. What the #924 data carries (verified in code, not from the classification)
| Needed by `judgeAll` | In the DB today | Verdict |
|---|---|---|
| Application on a class or method: target, name, identity kind, module, `resolvedType`, reason | yes: `decorator_applications` rows (`csharpAttributes.ts` `OWNER_RULES`; `[method:]` and `[type:]` land on method/class, `[return:]` is `return`) | none |
| Declaration position of the application | yes: `declaration_line/col` = `site.at.row + 1`, `site.at.column + 1` of the NAME node (`csharpAttributes.ts:228`) | none |
| Visibility incl. C# defaults (type `internal`, member `private`, interface member `public`) | yes on rows: `visibilityOf` | none |
| Every eligible class and method, decorated or not | **NO.** `class_members` has no C# row: `readAttributes` returns `members: []` (`csharpAttributes.ts:325`), `writeMembers` skips empty | schema 25: C# members written (4.1) |
| Class-of-method join, `partial` facts, enclosing namespaces, generic arity, method signature, `override` | **NO.** class row has no container, partial flag or arity; method row has no signature or override flag | 4 additive columns (3) |
| Base list of a class | **NO (r1).** `edges` `INHERITS` cannot be the source: `csharp.scm:74-75` captures only `identifier` and `qualified_name` children of `base_list`, so `: Entity<TId>` (`generic_name`) and a record primary-constructor base (`record R(int X) : B(X)`, wrapped in `primary_constructor_base_type`) give no edge; `resolveExternalEdges` (`CallGraphIndexer.ts:864-865`) deletes unresolved `@@external:` stubs, so an external base leaves nothing to count; edges bind by simple name (`pickBestCandidate`, nearest path), not by namespace | base list stored at index time (`class_bases`, 3), resolved by namespace and container at check time (4.6) |
| Identity of framework attributes (`Authorize`, `HttpGet`, `Fact`) | `global` with reason NULL (CleanArchitecture copy: 11 of 62 rows; all reasons NULL). Today `isMatch` needs `local`/`imported`, so every framework attribute would be `incomplete` | rule G (4.4) |

`class_members.visibility` is plain TEXT (no CHECK): no DDL for C# visibility words. DDL change only for the two columns of section 3.

Grammar facts, probed 2026-12-15 on the SHIPPED wasm (`node_modules/tree-sitter-c-sharp` 0.24.0, `esbuild.js:119`; not tree-sitter-wasms), all `hasError` false unless said:
| Source | Tree |
|---|---|
| `record struct S(int X) {}`, `readonly record struct S {}` | `record_declaration` with anonymous `struct` child (and `modifier readonly`). **There is no `record_struct_declaration` node.** `record class C(int X)` = `record_declaration` + anonymous `class` child |
| `class A : B, IC` / `: N.B` / `: global::N.B` / `: Entity<TId>` | `base_list` > `identifier`, `qualified_name` (left part may be `alias_qualified_name`), `generic_name` (`identifier` + `type_argument_list`) |
| `class A(int x) : Base(x), I {}` | FLAT `base_list`: `identifier Base`, `argument_list`, `identifier I` (edge exists today) |
| `record R(int X) : Base(X), I;` | `base_list` > `primary_constructor_base_type` (field `type`, child `argument_list`), `identifier I` (no edge today). `record R(int X) : Base;` is flat |
| `class A { void M() { class L {} } }` | syntax error (`hasError`): C# has no local classes, nothing to extract; the file is `incomplete` (4.8) |
| `file class F {}` | `modifier file` |
| `partial void M(int a);` | `method_declaration`, `modifier partial`, `;` body. `void IFoo.Bar()` has `explicit_interface_specifier` and name `Bar` |

## 3. Interfaces
All in `src/analyzer/callgraph/` (leaf; no `vscode`, no webview type). Everything additive: TS rows and TS JSON unchanged.

```ts
// decoratorTypes.ts:83 ClassMemberRow
export interface CsharpBaseRef {
  /** Written qualifier without the simple name: "A.B", "global::A.B" (rooted), "M" (alias); null when none. <= 512 chars. */
  qualifier: string | null;
  /** Simple name as written, `@` removed. <= 512 chars. */
  name: string;
  /** Type argument count: `Entity<TId>` is 1. */
  arity: number;
}
export interface ClassMemberRow {
  /* existing fields unchanged */
  visibility: DecoratorApplicationRow["visibility"];  // widened from the 4 TS words; C# adds internal/protected internal/private protected
  /** C# class only. `csharpContainer(node)`, equals `nodes.owner`; "" = none. */
  container?: string;
  /** C# class only. Type parameter count. */
  arity?: number;
  /** C# partial class or partial method (4.5). JSON.stringify([container, name, arity]) for a class, JSON.stringify([container, className, classArity, name, methodArity, signature]) for a method. <= 2048 chars. */
  partialKey?: string;
  /** C# method with the `override` modifier. */
  override?: true;
  /** C# class only. Source order, at most MAX_CSHARP_BASES_PER_TYPE (64): `: B, I<int>, N.C`. Primary-constructor arguments are no part of it. */
  bases?: readonly CsharpBaseRef[];
}
// decoratorQuery.ts StoredMember: + ordinal: number; container: string | null; arity: number | null; partialKey: string | null; override: boolean
// NEW callgraph/decoratorClassIndex.ts: the SQL readers of 3.1, pure functions over a Database
export interface WorkspaceClass { path: string; ordinal: number; name: string; container: string; arity: number; partialKey: string | null; line: number; col: number }
export interface WorkspaceBase { path: string; classOrdinal: number; ordinal: number; qualifier: string | null; name: string; arity: number }
// decoratorCheck.ts
export interface IncompleteDeclaration extends CheckedDeclaration {
  reason: "unresolved-identity" | "partial-part-unread" | "base-class" | "assembly-attribute";   // three values added; TS only emits the first
  decorators: string[];
  /** `base-class`: the workspace base class that carries a candidate, "Ns.Base" (<= 256 chars, escapeInvisible); omitted when the chain is cut or an override's base is outside the workspace.
      `assembly-attribute`: workspace-relative file of the `[assembly: X]` / `[module: X]` application (<= 256 chars, escapeInvisible). Omitted otherwise. */
  via?: string;
}
export interface CheckDecoratorsResult {
  /* existing fields unchanged */
  /** Omitted when empty. The fixed sentences LIM1-LIM4 of section 5, counts only. */
  limitations?: string[];
}
```
Schema 25 DDL (`CallGraphIndexer.ts:223`). `class_members` gains:
```sql
container   TEXT,                        -- C# class: csharpContainer; NULL for TS rows and methods
arity       INTEGER,                     -- C# class: type parameter count
partial_key TEXT,                        -- C# partial class or method (4.5); NULL otherwise
is_override INTEGER NOT NULL DEFAULT 0   -- C# method with `override`
```
```sql
CREATE INDEX IF NOT EXISTS idx_class_members_csclass ON class_members(path) WHERE kind = 'class' AND container IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_class_members_partial ON class_members(partial_key) WHERE partial_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS class_bases (
    path TEXT NOT NULL, class_ordinal INTEGER NOT NULL, ordinal INTEGER NOT NULL,
    qualifier TEXT, name TEXT NOT NULL, arity INTEGER NOT NULL,
    PRIMARY KEY (path, class_ordinal, ordinal),
    FOREIGN KEY (path) REFERENCES file_index(path) ON DELETE CASCADE
);
```
`writeMembers` (`CallGraphIndexer.ts:587`) writes the 4 columns and the `class_bases` rows in the same transaction as the member rows (rows die with the file by cascade, as `class_members`). `CURRENT_SCHEMA_VERSION = 25`, comment `v25: C# class and method declarations and class base lists are stored per file for the attribute check (#925)`. Data alone would need the bump (mtime-fresh files are skipped); `matchesSchemaReference` also sees the DDL. One rebuild for every language: CHANGELOG line shared with #924 (24 is unreleased: users go 23 -> 25 once). `DecoratorQuery`: no new field. `CHECK_ONLY_OPTIONS` unchanged.

### 3.1 SQL read statements (new or changed; every value bound, none interpolated; no JOIN, so no join order to get wrong)
Why written here: sql.js has no `ANALYZE`; Nathan measured on the schema-24 DDL that a path+name lookup of class nodes picked `idx_nodes_type` (1.09 s vs 28 ms for 5,000 lookups on 20k classes) and that an `edges JOIN nodes` level query took 91.9 s vs 26 ms. This design has no per-class or per-name lookup: the class and base tables are read once per check call, in bulk, lazily, and every partial-index statement names its index. Plans measured on a scratch sql.js 3.54.1 with the schema-25 DDL, 20,000 C# classes (5 methods each, 5% partial) plus 20,000 TS classes: S2 16 ms, S3 7 ms (a proxy: real values in the PR).
`?` = `scope.sqlGlob` (superset, each path confirmed by `scope.compiled.matches()` as today). `.cs` test = `path GLOB '*.[cC][sS]'` (SQL GLOB is case sensitive; `CSHARP_ATTRIBUTE_FILE` is not).
| # | Statement | When | Expected plan (U54 asserts it) | On cap |
|---|---|---|---|---|
| S1 | existing member select + `AND NOT (path GLOB '*.[cC][sS]')` (TS rows, bytes unchanged) | always | `SEARCH class_members USING INDEX sqlite_autoindex_class_members_1` | - |
| S1c | `SELECT substr(path,1,4097), ordinal, kind, substr(name,1,513), substr(class_name,1,513), visibility, line, col, class_line, class_col, substr(container,1,1025), arity, substr(partial_key,1,2049), is_override FROM class_members WHERE path GLOB ? AND path GLOB '*.[cC][sS]' AND ordinal < 2000 ORDER BY path, line, col` | scope holds `.cs` | same index | over-cap text: row dropped, file incomplete (E8) |
| S1b | `SELECT DISTINCT substr(path,1,4097) FROM class_members WHERE path GLOB ? AND path GLOB '*.[cC][sS]' AND ordinal >= 2000 LIMIT 1001` | scope holds `.cs` | same index | each path: file incomplete (E8) |
| S2 | `SELECT substr(path,1,4097), ordinal, substr(name,1,513), substr(container,1,1025), arity, substr(partial_key,1,2049), line, col FROM class_members INDEXED BY idx_class_members_csclass WHERE kind = 'class' AND container IS NOT NULL LIMIT 200001` | first need of a class fact (4.5, 4.6): `--target class`, `--classSatisfies`, `--inClassDecorator`, or a partial class | `SCAN class_members USING INDEX idx_class_members_csclass` | 200,001 rows: `classIndexOver` (LIM4) |
| S3 | `SELECT substr(path,1,4097), class_ordinal, ordinal, substr(qualifier,1,513), substr(name,1,513), arity FROM class_bases LIMIT 400001` | first inheritance walk (a would-be `missing` that 4.6 applies to, or a selector miss) | `SCAN class_bases` | 400,001 rows: inheritance unread (LIM4) |
| S4 | `SELECT substr(path,1,4097), ordinal, substr(partial_key,1,2049), line, col FROM class_members INDEXED BY idx_class_members_partial WHERE partial_key IS NOT NULL AND kind = 'method' LIMIT 100001` | S1c holds a method with `partialKey` | `SEARCH class_members USING INDEX idx_class_members_partial` | 100,001 rows: partial methods unread (LIM4) |
`INDEXED BY` on a partial index needs the index predicate spelled in the WHERE (probed: valid, no "no query solution"). A row of S2/S3/S4 whose path is outside the workspace (`relativePath` null) is dropped, never printed. Counts per check call: each of S1c, S1b, S2, S3, S4 at most once (memoised in the call), so the number of statements is constant in the number of classes (B5).

## 4. Rule format and semantics
### 4.1 Eligible declarations (C# member rows, written by `extractCsharpClassMembers`)
| Kind | C# nodes | Name | Notes |
|---|---|---|---|
| `class` | `class_declaration`; `record_declaration` without an anonymous `struct` child (`record`, `record class`) | name field | nested, static, abstract, generic, partial, file-scoped namespace, `file` type: eligible. `visibility` = `visibilityOf` (written word, else `internal` top-level / `private` nested; `file` is no access word, so `internal`: out of `--publicOnly`). Row carries `container`, `arity`, `partialKey` (partial only), `bases` |
| `method` | `method_declaration` whose NEAREST enclosing type node is an eligible class | name field (`Bar` for `void IFoo.Bar()`) | abstract, override, extension, expression-bodied, generic, partial, explicit interface implementation (private): eligible. `className` = enclosing type simple name; `classLine/classCol` = its NAME position; `override` flag; `partialKey` when `partial` |
`isEligibleClass(node)`: `class_declaration`, or `record_declaration` with no child of type `struct`. The grammar has no `record_struct_declaration` (probed, section 2): a `record struct` is a `record_declaration` with a `struct` token, so without that test it would be stored as a class. The nearest enclosing type (any key of `TYPE_DECLARATIONS`, through `nearestScope`) is taken FIRST and eligibility second: a method of a struct, record struct, interface or enum nested in an eligible class gets no row and is never attributed to the outer class (U40).
Not eligible, not stored, one test each: struct, `record struct`, interface (and its methods), enum, delegate, constructor, destructor, operator, conversion operator, indexer, property, event, field, accessor, local function, methods of a struct or interface. Their attributes stay in the inventory. A class in a method body is a syntax error in the grammar: the file is `incomplete` (4.8), no row.
Positions and fields come from the existing `siteOf(source, owner, null)` (export it, plus `Site`; add `classAt` = enclosing type NAME position to `Site`): the member row and the application row are built by the same code, so the join key (`path`, line, col) cannot drift. A member in an inactive `#if` branch is not stored (same `inactiveTest` as attributes) and counts into the file flag `INACTIVE_NOT_LISTED` when the file defines symbols.
Bases (class rows): for each child of `base_list` (read with `leafText`/`nameSegments` of `csharpSyntax.ts`, never `.text` of a node that may hold comments):
| Child | Entry `{qualifier, name, arity}` |
|---|---|
| `identifier` | `{null, text, 0}` |
| `generic_name` | `{null, first identifier, type_argument_list named children}` |
| `qualified_name` | `{left operand as dotted identifiers, `@` removed, "global::" prefix kept when rooted; last segment (a `generic_name` gives its name and arity)}` |
| `alias_qualified_name` (`global::X`) | `{"global::", X}` |
| `primary_constructor_base_type` | its `type` field, as above; its `argument_list` is skipped |
| `argument_list` (flat class primary-constructor form), `comment` | skipped |
| any other node type | `{null, text (<= 512), 0}`: resolves to nothing, counted as external, never dropped |
More than 64 entries, a name over 512 chars or a qualifier over `MAX_CSHARP_NAME_SEGMENTS` segments: file `parseError` `base type list too long; not checked` (B13).
Method `partialKey` signature = parameters in order, each `modifiers` (`ref`, `out`, `in`, `params`, `this`, `scoped`) as written + type text with all whitespace removed, joined by `,`, names omitted; over 1024 chars or key over 2048: file `parseError` `partial method signature too long; not checked`.
Extraction cost: ONE `root.descendantsOfType(["class_declaration","record_declaration","method_declaration"])` per tree, run on every `.cs` (also files without `[`: the early exit of `readAttributes` stays for attributes only), no new capture in `csharp.scm` (`MAX_EXTRACT_CAPTURES`), no `.parent` climb (`nearestScope` is byte-range based). The member count is tested BEFORE `siteOf`/`csharpContainer` run for a node: stop at `MAX_MEMBERS_PER_FILE` (2000) = `TOO_MANY_MEMBERS` in `parseError`.
### 4.2 Same flags as TS
`--require`, `--requireModule`, `--scope`, `--target class|method`, `--inClassDecorator`, `--inClassDecoratorModule`, `--classSatisfies`, `--publicOnly`, `--excludeName`, `--limit`, `--offset`, same on MCP and LM tool. No new flag.
- `--publicOnly`: TS unchanged (methods only). C# applies to class AND method: `visibility === "public"` (own accessibility; a public method of an internal class is still checked). Reason: the C# default for a type is `internal`; "every controller" means public ones.
- `--excludeName Class.method`: `className` is the simple enclosing type name (nested types: simple name; documented).
- `--requireModule` for C#: a workspace file path (`Security/RequireRoleAttribute.cs`) or a namespace (`Microsoft.AspNetCore.Authorization`). Both already work through `matchesModule` (`row.module` file path, `row.importedFrom` owner namespace; a name written qualified or aliased has the namespace as `module`). A `global` row has no module: with `--requireModule` it is a candidate, never a match (4.4).
- The required name is normalised per row language: C# rows match through the parsed form of the input (`parseCsharpInput`, `matchesParsedCsharpName`, `decoratorQuery.ts`, exported; the existing `matchesCsharpName` becomes a wrapper): `Authorize` = `AuthorizeAttribute` = `@Authorize`, qualified input (`Ns.Foo`, `global::Ns.Foo`) pins the namespace on proved rows. TS rows keep `row.name === required.name`. So `--require X` means the same on the inventory (`--decorator X`) and the check. The check parses `--require` and `--inClassDecorator` ONCE into a `Requirement` (`{name, module, wildcardPrefix, csharp}`) before any loop: the one-entry `lastInput` memo of the inventory path would thrash with two alternating names (about 1M `isMatch` on 500 attributes x 2000 methods) and is not used by the check.
### 4.3 Wildcard (needed by the AC example)
`--require "Http*"`: ONE trailing `*` after a non-empty prefix. Normalisation: one leading `@` is stripped (as the exact path does). Refused, before any read (E4): `*` alone; `*` not last or more than one (`Http**`); `?` or `[` anywhere; `.`, `::` or whitespace in the prefix (a wildcard prefix is a simple name: `Ns.Http*` and `global::Http*` are refused, no half-qualified match); prefix over `MAX_CSHARP_NAME_CHARS`. Match, one function for both languages (`Requirement.matches(name)`), used by BOTH `isMatch` and `isCandidate`:
- Resolved row: `row.name.startsWith(prefix)`; C# also `(row.name + "Attribute").startsWith(prefix)` (a row stores `HttpGet` for `[HttpGetAttribute]`, so `HttpGetAttr*` still finds it). Case-sensitive, no regex, no SQL `GLOB`/`LIKE` of user text.
- Candidate: the same test on `row.name` and `row.spelled` for `global`/`unresolved` rows and for `imported` rows with a reason (the exact-name rule of `isCandidate`, `decoratorCheck.ts:201-203`, with `startsWith`), so an unresolved `[HttpGet]` under `Http*` is `incomplete`, never `missing` (U49). A TS name never holds `*`: no existing input changes meaning.
- Typo test: at least one application in the scope's languages whose `name` has the prefix (else the usual typo error, closest names); no `isDeclared` SQL for a wildcard. The ambiguity step (`rejectAmbiguity`) is skipped (several modules are legitimate: `HttpGet`, `HttpPost`); `--requireModule` still narrows.
- `--inClassDecorator`: exact name only (E4e). Open question Q1.
### 4.4 Matching of one C# row (`isMatch` / `isCandidate`, `decoratorCheck.ts:194,199`)
| Row | Match? |
|---|---|
| `local` / `imported`, name matches (and module when given) | **match** (reason ignored, as TS) |
| `global`, reason NULL, name matches, no `--requireModule`, qualifier none or spelled-equal | **match (rule G)**: the resolver (#924 C3) walked every scope level, alias, `using`, `global using` and found no workspace type; the name binds to a referenced assembly (`[Authorize]`, `[HttpGet]`, `[Fact]`). Limit: two external types of one simple name are not told apart; stated in help, docs, tool description |
| `global`, reason set (`using static not read`, `extern alias not read`, `global usings of N C# files not read`) | candidate (unproven) |
| `unresolved` (ambiguous, name too long, `identity not resolved yet`, unreadable cache) | candidate |
| qualified require, row without proved qualifier (`resolvedType` NULL and not spelled-equal) | candidate, never a match |
| `target` other than the member's kind (`[return: X]` on a method, `[assembly:]`, `[property:]`, `[field:]`, `[param:]`) | not an application of the member (existing `row.target === member.kind` filter) |
A name-only match is spoofable: any referenced package type with the same simple name satisfies rule G. Docs and help say a security gate on a workspace attribute should add `--requireModule <path>` (a workspace file: proved rows only); for framework attributes no proof of the assembly is possible.
`[assembly: X]` and `[module: X]` are not applications of a member (row above) but apply to every declaration of the assembly: a would-be `missing` is `incomplete` `assembly-attribute` (4.7 step 4b).
When `--requireModule` or a qualified `--require` leaves reasonless `global` rows of the required name as candidates (they can never be proved to come from that module or namespace), the result carries LIM3 (section 5) and the help says "match a framework attribute by name, without a module or qualifier" (U51).
Rule G tests (U28): (a) a workspace `Authorize` AND the framework `Authorize` both in scope: each file satisfied by its own (`rejectAmbiguity` sees resolved rows only, so no E5); (b) a file without `using` for a framework attribute still `satisfied` (the `global` row is reasonless); (c) rule G applies to C# rows only: a TS `global` row never matches.
`rejectTypo` / `isDeclared` (`:156`, `:144`): the C# name is searched as `N` and `NAttribute` (`nodes.name`). `workspaceRows` (`:383`, used for typo, ambiguity and hints) holds the rows of the languages present in `data.files` only (r1): a TS-only scope in a mixed workspace keeps its typo error and its hints free of C# names, byte-identical (U48). `.cs` rows are included for a scope that holds `.cs` (`isSourceFile`, `decoratorQuery.ts:488`). `rejectAmbiguity` (`:169`) groups rows by language first: a TS `Auth` and a C# `Auth` are never one ambiguity.
### 4.5 Partial types and methods
A partial type is ONE declaration: attributes of all its parts count (C# merges them). Keys are the stored `partialKey` (4.1): class = (`container`, `name`, `arity`), so `partial class Foo<T>` and `partial class Foo` are two types; method = (class key, method `name`, method arity, `signature`), so `[HttpGet]` on `partial void M(int)` never satisfies `partial void M(string)`.
Merge ONCE per key, before judging (Nathan: re-uniting per method costs parts x rows x methods, about 8e9 checks at 64 parts x 499 attributes x 1,999 methods): one pass over S1c (parts in scope), S2 (class parts outside scope) and S4 (method parts outside scope) builds `Map<key, Merged>`; `Merged = { parts: {path, line, col, inScope, clean}[], rows: StoredRow[], unread: boolean, report: part }`. `rows` = the class- or method-target applications at each part position, read from the application rows of the whole workspace (already loaded for the typo test). Per class node the facts `match`, `candidates`, `selectorMatch`, `selectorCandidates` are computed ONCE (memo by node id) and every method of the class reads them in O(1); the same memo serves TS classes (result identical, work linear instead of attributes x methods).
- `unread` = any part outside `--scope`, any part in an uncheckable file (4.8), a key over 64 parts (counting stops at the 65th row, no more rows kept), a class key with S2 over its cap, a method key with S4 over its cap, or (methods) exactly ONE part found: a defining part with no counterpart is a source-generated implementation (`[GeneratedRegex]`) or a differently spelled type, and cannot be proved complete.
- A would-be `missing` with `unread` is `incomplete` `partial-part-unread` (never `missing`). `satisfied`/`satisfiedByClass` need no outside read: a match in any part read counts.
- Reported ONCE per key, on the FIRST in-scope clean part by (path, line, col). Parts outside scope or unclean only set `unread`. Other in-scope parts are not listed and not counted. Part rows whose `relativePath` is null (outside the workspace, forged) are dropped; no path is ever printed unrelativised (the existing `relativePath(...) ?? member.path` fallback of `toDeclaration` stays out of the new rows: U53).
- Known limit (no project scope in this check, #898 owns it): `public partial class Program` in two projects of one namespace merges into one type. Said in docs/decorators.md; U47 pins the behaviour.
### 4.6 Inheritance (decision, not a gap)
C# attributes can be inherited (`AttributeUsage(Inherited = true)` is the default) but whether a framework attribute is inherited needs assembly metadata (`[Serializable]` no, `[Authorize]` yes): a "satisfied by base" would be a guess. Rule: a declaration that would be `missing` reads its class's chain of WORKSPACE base classes; a base that carries the required name (or a candidate), or a chain that is cut, makes it `incomplete`.
Data (r1, replaces the `INHERITS` edges, section 2): `class_bases` rows written at index time from the tree, so the chain exists right after `indexFile`, with no dependence on `resolveExternalEdges` (U41 checks a freshly indexed file). Read once per check call by S2 (classes) and S3 (bases), kept in memory.
Resolution of one base entry `ref` written in a class of container `K` (pure, `decoratorInheritance.ts`):
1. Candidates = S2 classes with `name == ref.name` and `arity == ref.arity`, indexed once per call as `Map<name|arity, Map<container, node[]>>` (r2: each level of step 3 is one `Map.get`, never a scan of the candidate list). Resolution is memoised per call by (`K`, qualifier, name, arity).
2. Levels = `K`, then `K` without its last `.segment`, ... , `""` (a nested class's `K` is `Ns.Outer`; the class's own members are not in scope of its base list, as in C#). Wanted container at level `L`: `L` with no qualifier; with a qualifier `L + "." + qualifier` (just the qualifier at `""`); a rooted qualifier (`global::`) only at level `""` with the qualifier without the prefix.
3. First level with a candidate of the wanted container: those nodes, `external = false`.
4. No level hits but candidates exist (a `using` may have bound the name; `using` facts exist only for files with attributes): up to 8 candidates (`MAX_BASE_FANOUT`, in S2 order), `external = true` (the name may bind to a type outside the workspace); carry results are the union. Over 8 candidates: no node, `external = true` and `cut = true` (no fan-out). A namespace-scoped `using` (`namespace A.B { using X; }`) can bind a name that step 3 resolves to `A.Base`: documented limit, the walk may then miss an inherited attribute (this concludes `missing` only under the Q8 decision; test U56).
5. No candidate: no node, `external = true`.
Node id = `partialKey` or `path#ordinal` (parts of one partial class are ONE node; base lists and applications are the union over its parts, so a base written in part B is seen from part A). A class is `external` when the FIRST entry of any of its parts is `external` (only the first entry of a part can be a class; later entries resolve for `carries` but never set `external`, which keeps interface lists out of the count).
Walk (iterative, explicit stack, no recursion: a 20,000-class chain must not overflow): `outcome(node, requirement) = { carries: string | null, cut: boolean, external: boolean }` over the node's bases in source order. For a base `B`: if `B`'s class-target applications match or are candidates for the requirement, `carries = display(B)` (first wins, "Ns.Base") and the walk of that branch stops; else join `outcome(B)`. A node already on the stack (cycle), a class with an unreadable `class_bases` row or over 64 parts, or S2/S3 over their cap give `cut = true`. Memo by (requirement, node id) for ONE check call (never module-level; two requirements at most: `--require`, `--inClassDecorator`): each node expanded once. Edge work (base entries resolved plus candidate nodes joined) is counted against one per-call budget `MAX_BASE_EDGE_VISITS` = 1,000,000; over it, every outcome not yet computed is `cut = true` and LIM4 is set (r2, Nathan and Julien: node memo alone left refs x same-name candidates unbounded, about 205 s modelled for 100,000 x 100,000). `cut` propagates up and only ever yields `incomplete`, never `satisfied`. No depth cap (r0's depth 16 is dropped: a legitimate 17-deep hierarchy would otherwise be `cut`).
Uses: (1) class-target or `--classSatisfies` would-be `missing` (4.7 step 4d); (2) selector `--inClassDecorator X`: a class with no own `X` and `outcome(X).carries` or `.cut` stays IN the selection and its would-be `missing` becomes `incomplete` `base-class`; `.external` (or an `[assembly: X]` application in the workspace) leaves it OUT of the selection and is counted in LIM2 (Julien: an `[ApiController]` on an external base is inherited and was silently dropped); (3) the limitation LIM1 counts a `missing` declaration whose walk ran (4.7 step 4d: class target or `--classSatisfies`) and whose outcome is `external`; a method target without `--classSatisfies` never counts (U57). A first base entry that resolves to no class and is written `I` + uppercase letter (`IDisposable`) is treated as an interface and never sets `external` (U58).
External base classes (`ControllerBase`) are not read. A would-be `missing` with an `external` outcome becomes `incomplete` `base-class` (GATE-5 Q8 option (b)), except when every external base of the chain is in the closed list `CSHARP_KNOWN_FRAMEWORK_BASES` (Q8 row: `ControllerBase`, `Controller`, `PageModel`, `ComponentBase`, `object`, each with its inheritable attributes, verified against the ASP.NET Core sources before code) and the required name is not one of their listed attributes: then it stays `missing` with LIM1. One test per list entry, plus an unlisted external base (`incomplete`) and a listed base with a listed attribute required (`[Controller]` on `ControllerBase`: `incomplete`). `AttributeUsage(Inherited = false)` of a workspace attribute is not read (conservative: `incomplete`). Override methods: 4.7 step 4c.
### 4.7 Verdict order for a C# declaration (extends `judge`, `:269`)
1. own applications (merged parts) match -> `satisfied`. 2. `classSatisfies` and the merged class matches -> `satisfiedByClass`. 3. candidates (own, class under `classSatisfies`, selector) -> `incomplete` `unresolved-identity` (existing). 4. Would be `missing`; the FIRST that applies gives the reason, all are `incomplete`:
 a. `unread` partial key (4.5) -> `partial-part-unread`.
 b. an `[assembly: X]` / `[module: X]` application of the required name (match or candidate, any file of the workspace rows of C#) -> `assembly-attribute`, `via` = its file.
 c. the method has `override` (a base or overridden member may carry the attribute; judging its own text would conclude `missing` from a documented limit) -> `base-class`, `via` = the first resolved workspace base of its class, omitted when none.
 d. class target, or method under `classSatisfies`: `outcome(required).carries` -> `base-class` `via`; `.cut` -> `base-class`, no `via`.
 e. else `missing` (LIM1 counts it when `outcome.external`).
TS path: steps 1-3 and `missing` only, byte-identical (U1).
### 4.8 Files
`uncheckableFiles` (`:283`) uses `isSourceFile`: a `.cs` with `index_error` (`file-not-indexed`: over 1 MiB, nesting, captures, unreadable) or a `parse_error` other than `ARGUMENTS_OVER_BUDGET` (`syntax error at line N`, `more than 500 attributes`, `more than 2000 class members`, `attribute in inactive #if branch not listed`, `decorators not extracted`, `base type list too long`, `partial method signature too long`) gets no verdict and is listed in `incompleteFiles` (reason `parse-error` / `file-not-indexed`). Never counted as checked. `ARGUMENTS_OVER_BUDGET` alone only drops argument VALUES: names, targets and positions are intact, so the file is checked (r1). `parseError` is one string with a precedence: new order syntax, too many attributes, too many members, base/signature too long, inactive, arguments over budget; when arguments-over-budget AND another reason hold, the strings are joined with `; ` so the other reason is never masked (U52). Unreadable `.cs` member or base rows: E8. `sourceFiles` (`:395`) and `nothingToCheck` (`:339`) count `.cs`.

## 5. Error contract (CLI exit 1, MCP tool error, LM tool error; messages identical, only option names via `QueryStyle`)
The refusal (`decoratorCheck.ts:378-382`) is DELETED. No fallback to TS-only, no empty pass.
| # | Situation | Result |
|---|---|---|
| E1 | scope with C# and nothing eligible | `No eligible class in "<scope>" (N files, M classes, K files could not be checked). ... Next: widen --scope.` (existing wording, `.cs` counted) |
| E2 | `.cs` file uncheckable | `status` unaffected by it, file in `incompleteFiles` (reason 4.8), exit code unchanged. Gate contract (Q7): a CI gate that must not be bypassed also fails on `counts.incomplete > 0`, `incompleteFiles.count > 0` or a `limitations` entry LIM2/LIM4 (classes left out of the selection, index over its read limit); a PR can make a file uncheckable cheaply (`#define X` plus the attribute in an inactive `#if`, padding past 1 MiB, 501 attributes) and the TS check has the same property. Help, the three tool descriptions and docs/decorators.md "CI gate" say it (a JSON example); black-box 10.3.2 shows the inactive-`#if` case exiting 0 with the file listed |
| E3 | `--require` name never applied or declared | existing typo error with closest names (C# `N`/`NAttribute` tried) |
| E4 | bad wildcard or name | (a) `Name "<x>" has a wildcard that is not the last character; use a prefix such as Http*.` (`*` not last, or two) (b) `Name "<x>" contains "?" or "[", which are not name characters; use a prefix such as Http*.` (c) `A wildcard needs a prefix; use a name such as Http*.` (d) `Wildcard prefix "<x>" is a simple name; drop the qualifier or use the exact name.` (`.`, `::`, whitespace) (e) `--inClassDecorator takes one name, no wildcard.` (f) over 512 chars: `Name too long`. `<x>` goes through `escapeInvisible` AFTER the length check (existing pattern, `decoratorCheck.ts:163`; U49 with U+202E). On MCP the Zod `SymbolNameSchema` (`mcp/types.ts:192`, 500) answers 501-512 chars first with its own message: documented gap, one test each side |
| E5 | `--require` over several workspace types of one name | `AMBIGUOUS_REFERENCE` existing message; C# module shown as file path, accepted by `--requireModule` |
| E6 | `--requireModule` matching no file or applied module (C# path typo) | existing `Module "<x>" of --requireModule matches no indexed file or applied module. Closest: ...` (hint list uses `isSourceFile`); a dotted namespace never applied is a package specifier (as TS): all declarations are then `missing`/`incomplete`, never `pass` |
| E7 | check option without `--require`, missing scope/target, `--classSatisfies` with `--target class` | existing |
| E8 | corrupt or foreign `.cs` rows: non-string path or kind; a name, `class_name`, `container`, `partial_key`, `qualifier` over its read cap (B11); non-integer position; `ordinal >= 2000` (S1b); a `class_bases` row over cap or with `ordinal >= 64` | the row is dropped AND its file is listed in `incompleteFiles` (`parse-error`, detail `index cannot be read; rebuild with <reindex>`) whatever applications it holds: a dropped declaration must never turn into `pass` (r0's "only files with applications" failed open). A `class_bases` row of a class `cut`s that class. A row with no usable path: `The decorator index cannot be read; rebuild it with <reindex>` thrown (existing catch wording). TS rows: unchanged |
| E9 | rows still `identity not resolved yet` (resolver pending) | candidates -> `incomplete`; no error |
| E10 | `ARGUMENTS_OVER_BUDGET` only | not an error, file checked (4.8) |
Limitations (`CheckDecoratorsResult.limitations`, fixed sentences, counts only, omitted when 0, option names via `QueryStyle`, text and markdown render them as one line each):
| # | Sentence |
|---|---|
| LIM1 | `{n} missing C# declarations may have a base class outside the workspace or matched by simple name only; attributes inherited from it are not read.` |
| LIM2 | `{n} C# classes were left out of the selection of --inClassDecorator {name} and may carry it through a base class outside the workspace or an [assembly: {name}] attribute.` (`{name}` through `escapeInvisible`, <= 256) |
| LIM3 | `{n} declarations are incomplete because an attribute from a referenced assembly cannot be proved to come from "{module}"; match it by name without --requireModule or a qualifier.` |
| LIM4 | `C# class index over its read limit; inheritance or partial parts not read for some declarations.` (S2, S3 or S4 over cap, a dropped S2/S3/S4 row, a cumulative text budget of 64 MB per bulk read exceeded, or `MAX_BASE_EDGE_VISITS` reached; a partial S2 result is never used) |
Refusal removal: the 6 tests of section 10.1 R1-R6 go in the same commit as the code, each replaced by one success and one failure case.

## 6. Mixed TS + C# scope
One run judges both languages with the same flags; each declaration uses the rows of its own language (4.2, 4.4). `counts`, `total`, paging, `missing`/`incomplete` lists, `incompleteFiles` span both (order unchanged: path, line). `requireModule` is read per language (a TS path never matches a C# row and the reverse: a name valid for one language only is not an error, the other language's declarations are `missing`). `inClassDecorator` applies per language. TS-only scope: output byte-identical (golden U1). A C#-only scope never touches TS rows. The typo test, hints and ambiguity read the rows of the languages present in the scope only (4.4), so a TS-only scope in a mixed workspace gives the same error and hints as before (U48).

## 7. Work bounds, one per input class
| # | Input | Bound | On hit | Test |
|---|---|---|---|---|
| B1 | members per file | 2000 (existing `MAX_MEMBERS_PER_FILE`), tested BEFORE `siteOf`/`csharpContainer` build a row | `parseError` `TOO_MANY_MEMBERS`, file `incomplete` | 2000 ok; 2001 and 20,000 methods: reason, no verdict |
| B2 | attributes per file / per member | 500 per file (existing); per member <= 500 | `TOO_MANY_ATTRIBUTES` | 501 `[Foo]` on one class: file incomplete; 500 on one class + 2000 methods: probe P2 |
| B3 | partial parts per key | 64; counting stops at the 65th row, no more rows kept | `incomplete` `partial-part-unread` | 64 ok; 65; a part outside scope; a part in an uncheckable file; probe P3 |
| B4 | inheritance | edge visits (base entries resolved + candidate nodes joined) <= `MAX_BASE_EDGE_VISITS` 1,000,000 per call; same-name fan-out <= `MAX_BASE_FANOUT` 8; no depth cap; iterative walk, memo by (requirement, node) and by (`K`, qualifier, name, arity); cycle = `cut`; S2 200,000 classes, S3 400,000 entries | `incomplete` `base-class` (cut), LIM4 | chain of 20,000; chain of 17; cycle `A : B`, `B : A`; diamond ladder; 9 same-name candidates (cut); budget hit (LIM4, no `satisfied`); forged DB over the caps; probe P7 |
| B5 | SQL statements per check call | constant: S1, S1c, S1b, S2, S3, S4 at most once each, plus the existing ones; plan asserted | none | U54 (EXPLAIN QUERY PLAN per statement) and a statement spy over a 20,000-class workspace |
| B6 | container length | `MAX_CSHARP_CONTAINER_CHARS` / `MAX_CSHARP_CONTAINER_SEGMENTS` (#924, `csharpLimits.ts`) | class not stored, file `parseError` `type nested too deep; not checked` | container over cap: file listed, no verdict, no throw |
| B7 | required name | `MAX_CSHARP_NAME_CHARS` (512, #912), `csharpAttributeName` is linear, no regex. MCP `SymbolNameSchema` stops at 500 first (documented) | CLI/LM `Name too long`; MCP Zod message | 100,000-char name: error under 100 ms; 513 on CLI; 501 on MCP |
| B8 | wildcard prefix | same cap as B7; `startsWith`, no regex, no `GLOB` of user text | E4 | prefix with `[`, `?`, `.`, `::`: refused; 512-char prefix ok |
| B9 | page bytes | `PAGE_BYTE_BUDGET` existing; `via` <= 256 chars | `nextOffset` | existing page test with a C# `incomplete` list |
| B10 | `applicationsByPosition` | replace `[...old, row]` (`:214`) by `push`: quadratic on 500 rows per position | none | probe P2 |
| B11 | text read from `.cs` rows | `substr(col, 1, cap + 1)` in SQL: path 4096, name/class_name/qualifier 512, container 1024, partial_key 2048; JS drops a row over the cap | row dropped, file incomplete (E8) | U33: 1 MB container, `partial_key` 1 MB, `is_override` = 'x'/2, 10,000 member rows for one path, `ordinal` 2000, forged cycle in `class_bases` |
| B12 | partial method signature | 1024 chars, key 2048 | file `parseError` `partial method signature too long; not checked` | 1024 ok, 1025 |
| B13 | bases per class | 64 (`MAX_CSHARP_BASES_PER_TYPE`), name 512, qualifier `MAX_CSHARP_NAME_SEGMENTS` | file `parseError` `base type list too long; not checked` | 64 ok, 65, 100,000-char base name |
| B14 | S4 partial method rows | 100,000 | `partial-part-unread`, LIM4 | forged DB 1M rows of one key: bounded by the cap, not the rows |
Complexity probe (hand-back, section 12): each input at N and 2N; work counted by spy (`judge` calls, `isMatch` calls, SQL statements, rows scanned, node expansions) or median of 5 runs. Doubling N must stay <= 2.6x in time and <= 2x + constant in counted work. Record the numbers in the PR.
| # | Input (N / 2N) | Counted work that must stay linear |
|---|---|---|
| P1 | one class with 1,000 / 2,000 methods | `judge` calls = methods |
| P2 | one class with 250 / 500 distinct class attributes x 2,000 methods, with `--classSatisfies` and with `--inClassDecorator` (about 1M `isMatch` if the class is re-judged per method) | `isMatch` calls <= 2 x (attributes + methods) + c |
| P3 | partial class with 32 / 64 parts, each part 1 class (499 attributes) + 1,999 methods | merge builds == number of keys; `isMatch` calls <= 2 x rows + c; `judge` calls = methods |
| P4 | base chain of 10,000 / 20,000 classes, `--target class`, every class would be `missing` | node expansions == N; statements constant (<= 6); no recursion (no stack overflow) |
| P5 | diamond ladder: 2,500 / 5,000 levels, 2 bases per class | expansions <= 2 x N (memo) |
| P6 | forged `partial_key` / `class_bases`: 500,000 / 1,000,000 rows of one key | time bounded by the S2/S3/S4 caps, not by the rows |
| P7 | N / 2N classes named `Foo` in distinct namespaces (N = 10,000) plus N / 2N classes in other namespaces written `: Foo`, `--target class` | candidate visits <= 8 x refs + c; resolutions memoised (one per distinct key); time ratio <= 2.6x; budget never silently truncates (LIM4 when hit) |

## 8. Implicit forms: each covered or a documented limit, one test each (unit on a `.cs` fixture, checked through `checkDecoratorsInDb`)
Every tolerance that can conclude `missing` is listed; the rest is stated as out of the check.
| # | Form | Result | Test |
|---|---|---|---|
| IF1 | `[Authorize]` / `[AuthorizeAttribute]` / `[@Authorize]` for `--require Authorize`, and `--require AuthorizeAttribute` | all `satisfied`; `[@AuthorizeAttribute]` binds `AuthorizeAttribute` | U5 |
| IF2 | `[A, B]` and two lists `[A][B]` | each is its own row: `--require B` satisfied | U6 |
| IF3 | `[return: X]`, `[property: X]`, `[field: X]`, `[param: X]`, `[event: X]` | NOT an application of the member: `missing` (proven: the text says another target); `[method: X]` and `[type: X]` count. `[assembly: X]` / `[module: X]` apply to every declaration of the assembly: a would-be `missing` is `incomplete` `assembly-attribute` (`via` = the file); with `--inClassDecorator` the classes left out are counted in LIM2 | U7, U8, U36 |
| IF4 | `using A = Ns.FooAttribute; [A]` | `imported`, name rewritten to `Foo`: `satisfied` | U9 |
| IF5 | `global using Ns;` in another file, `[Foo]` | `imported`/`global` by #924; `satisfied` when proved; reason with unread files -> candidate | U10 |
| IF6 | generic `[Foo<int>]` (C# 11) | name `Foo`: `satisfied` | U11 |
| IF7 | `[global::Ns.Foo]`, `[Ns.Foo]` | qualified require pins the namespace on proved rows; `--require Foo` accepts | U12 |
| IF8 | file-scoped namespace (`namespace A;`) | container `A` on class rows and lookups; `satisfied`/`missing` as block-scoped | U13 |
| IF9 | attribute inside `#if` | active branch listed; inactive: file `incomplete` (`attribute in inactive #if branch not listed`) when the file defines symbols; member in inactive branch not stored | U14 |
| IF10 | partial class, attribute on another part; partial generic arity; partial method parts and overloads | `satisfied` (merged once per key); part outside scope or in an uncheckable file + would be missing -> `incomplete` `partial-part-unread`; `partial class Foo<T>` and `partial class Foo` stay two types; partial method parts merge by (class key, name, arity, signature), `M(int)` and `M(string)` stay apart; a partial method with ONE part found (generator, other spelling) -> `partial-part-unread`; listed once, on the first in-scope clean part | U15, U16, U37, U38, U39 |
| IF11 | `record Foo(int X)`; `record struct`; `readonly record struct` | record: class eligible; `[property: X]` on the primary parameter is not a class attribute; synthesized members absent. `record struct` (a `record_declaration` with a `struct` token) and its methods: no row, never attributed to an outer class | U17, U40 |
| IF12 | property vs method | `[X] public int P { get; }` is `property`: not a method, not checked; a method of the same class is | U18 |
| IF13 | interface member, explicit interface implementation, override | interface methods not eligible; explicit impl is eligible (private: out of `--publicOnly`); an `override` that would be `missing` is `incomplete` `base-class` (never `missing`; `via` omitted when its base is outside the workspace) | U19, U20, U22 |
| IF14 | inherited attribute (`[ApiController]` on a workspace base): plain, qualified, generic (`: Entity<TId>`), record primary-constructor (`: Base(x)`), class primary-constructor, base written in another partial part, nested base | derived class `incomplete` `base-class` with `via`, never `missing`, never `satisfied`; external base: `missing` + LIM1; selector: kept in the selection (carried or cut) or counted in LIM2 (external); checked right after `indexFile`, before any resolver pass | U21, U23, U41, U43, U44, U50 |
| IF15 | nested class and method of a nested class | both eligible; `--excludeName Outer.method` uses the simple enclosing name | U24 |
| IF16 | constructors, operators, indexers, extension methods, `using static`, `foreach`/`await`/`using`, attribute shorthand | the check reads attribute text and declarations only: constructors, operators, indexers are not eligible (no member row); an extension method is a normal `method_declaration` (eligible); no call or consumer conclusion is drawn, so no implicit call form can turn into `missing` | U25 |
| IF17 | struct / interface / enum / delegate | not "class": no member row, `No eligible class` when alone | U26 |
| IF18 | `[AttributeUsage]` class and a custom attribute declared in the workspace | custom: `imported`, `satisfied`; two same-name workspace types in two namespaces: `AMBIGUOUS_REFERENCE` | U27 |
| IF19 | generated code (`*.g.cs`, `obj/`, `Migrations`) | not excluded (documented: narrow `--scope`/`--excludeName`) | docs only |
| IF20 | file-scoped type (`file class F`) | eligible class, visibility `internal` (out of `--publicOnly`) | U45 |
| IF21 | class declared in a method body | not C# (syntax error): the file is `incomplete`, no verdict, no row | U46 |
| IF22 | two workspace types `Base` in namespaces `A` and `B`, only `B.Base` carries the attribute, `class C : Base` in `A`; the same from a third namespace with a `using` | `A`: scoped to `A.Base`, `missing`, no `via` from `B.Base`; third namespace: no scope level hits, union of both candidates: `B.Base` carries -> `incomplete` `base-class` via `B.Base`; with no carrier `missing` + LIM1 | U42 |
| IF23 | `public partial class Program` in two projects of one namespace | merged into one type (documented limit: no project scope here, #898); behaviour pinned | U47 |
| IF24 | `using` in a namespace body (block or after a file-scoped `namespace A;`, plain, alias or static) written in a class's namespace chain | read before every outer namespace level: a base hit at a level strictly outside the deepest such namespace is not trusted (the name list is the candidate set, `external`, never `satisfied`); a base declared at the level of the using still wins; a compilation-unit using (before the namespace) binds last and changes nothing. Stored per class in `class_members.using_ns` (a v25 cache without the column is rebuilt) | U1-a to U1-h (`csharpAttributeUsingLevel.test.ts`, `csharpAttributeCheckBounds.test.ts`) |

## 9. Change map
**Lucas (analyzer)**
| # | Place | Change |
|---|---|---|
| L1 | `decoratorTypes.ts:83` | `ClassMemberRow` visibility widened, `container?`, `arity?`, `partialKey?`, `override?`, `bases?`, `CsharpBaseRef` (section 3) |
| L2 | `csharpAttributes.ts:98 Site`, `:134 siteOf`, `:255 extractCsharpAttributes`, `:325`; NEW `callgraph/csharpClassMembers.ts` | export `siteOf`/`Site`, add `classAt`; `members: []` becomes `extractCsharpClassMembers(root, source)` (pure: one `descendantsOfType`, same `inactive` skip, `isEligibleClass`, nearest-enclosing-type first, `csharpContainer`, `modifiersOf` for `partial`/`override`, bases (4.1), signature, count before build); the member walk runs even when `readAttributes` early-exits for attributes; `parseError` precedence of 4.8 (join with `; ` when arguments-over-budget meets another reason) |
| L3 | `CallGraphIndexer.ts:223,260-273,587-601` | DDL (4 columns, `class_bases`, 2 partial indexes), schema 25 comment, `writeMembers` writes the columns (`is_override` 0 and NULLs for TS) and the `class_bases` rows |
| L4 | `decoratorQuery.ts:203-232 (StoredMember/toStoredMember), :257 (readScope), :397-430, :488 isSourceFile` | S1 gains `NOT .cs`; S1c/S1b readers with read caps and the dropped-row -> incomplete-file path (E8); export `parseCsharpInput`/`matchesParsedCsharpName`; `workspaceRows` limited to the scope's languages |
| L5 | `decoratorCheck.ts:128-182,194-204,209-226,269-322,339,373-430` | delete refusal `:378-382` and the `CSHARP_ATTRIBUTE_FILE` import; `Requirement` pre-parsed (C# matching 4.2-4.4, wildcard in `isMatch` AND `isCandidate`); per-class facts memo (4.5) shared with TS; `isSourceFile` in `workspaceRows`, `uncheckableFiles` (minus arguments-over-budget), `sourceFiles`, `readModule` hints; `rejectAmbiguity` per language; `judge`/`judgeAll` verdict order 4.7, `publicOnly` rule 4.2; report site = first in-scope clean part (4.5); `applicationsByPosition` push (B10); `limitations` LIM1-LIM4; `IncompleteDeclaration.via/reason` |
| L6 | NEW `callgraph/decoratorClassIndex.ts` (S2, S3, S4 readers, caps, pure over a `Database`, no vscode) and NEW `callgraph/decoratorInheritance.ts` (partial merge 4.5, base resolution and walk 4.6; `Map`/`Set` only, no `Database`) | 4.5 and 4.6 with B3-B5, B11, B14 |
| L7 | `GraphExtractor.ts` (`readDecorators` C# branch) | no change expected: members ride the existing `FileDecorators`; verify `noDecorators` and the catch return `members: []` for `.cs` and that such a file is `incomplete` (4.8), not "checked with 0 classes" |
**Marco (MCP)**: `mcp/types.ts` (`FindDecoratorsParams` descriptions: `require` wildcard and C# name rule; result type: `reason` union, `via`, `limitations`), `mcp/toolDescriptions.ts:392-399` (delete "Check mode does not read C# yet", add: C# classes and methods, attribute written on the declaration and its partial parts, inherited attributes of workspace bases listed as `incomplete`, external bases not read, framework attributes matched by name, wildcard; `mcp` and `lm` variants, then `npm run sync:tool-descriptions`), `mcp/markdownViews.ts` (`reason` column: new values, `via`; `limitations` line), contract test `tests/mcp/contract.e2e.test.ts:433` (R3), `tests/mcp/decorators.test.ts:264` (R4). r1: the `reason` enum gains `partial-part-unread`, `base-class`, `assembly-attribute`; descriptions add the CI-gate sentence (E2), the `--requireModule` hint (4.4) and that framework attributes are matched by name; the markdown view renders LIM1-LIM4; `SymbolNameSchema` stays 500 against the analyzer's 512 (E4).
**Kevin (CLI, LM tool, E2E, black-box)**: `cli/commandHelp.ts:254` (replace "Check mode does not read C# yet" by the C# rule, wildcard, `--publicOnly` C# meaning, limits), `cli/commandSpec.ts` (`--require` description; help-vs-declaration test exists), `cli/commands/decoratorsReport.ts:141 renderCheckText` (new reasons, `via`, `limitations`), `tests/cli/decorators.test.ts:233` (R2), LM tool (`extension/services/LmToolsService.ts` description via `sync:tool-descriptions`; `tests/extension/services/LmToolsService.csharpDecorators.test.ts:86` R5), `tests/vscode-e2e/suite/lmTools.test.ts:323` (R6), black-box 10.3, E2E 10.2. r1: help adds the CI-gate sentence and the `--requireModule` hint; the text renderer prints `via` and the limitations; black-box items of 10.3.
**Leo (docs)**: `docs/architecture/ADR-414-decorator-applications.md` new `Addendum #925` (schema 25 columns, rule G, wildcard, partial, inheritance, 6 error rows; replace the C7 text at the C# refusal, line ~989, and the `CheckDecoratorsResult` shape at ~719-724), `docs/decorators.md:96` (verdicts, C# section, limits list of 4.4/4.6/IF19), `docs/CLI.md`, `docs/ai-integrations.md`, `README.md` only if it states "check does not read C#" (<= 220 lines), `CHANGELOG.md` (check reads C#, wildcard `Http*`, schema 25 rebuild shared with #924, `--publicOnly` C# classes). r1: the addendum also records `class_bases`, the `assembly-attribute` and override rules and the CI-gate contract (Q7); docs/decorators.md states the partial-merge-across-projects limit and the advice to add `--requireModule <path>` to a security gate on a workspace attribute.

## 10. Test plan
### 10.1 Unit (success + edge + failure), `tests/analyzer/callgraph/csharpAttributeCheck.test.ts` (new) unless noted
| # | Case |
|---|---|
| U1 | golden: TS-only fixtures give byte-identical `CheckDecoratorsResult` JSON before/after (decoratorCheck.test.ts existing cases + a stored JSON of the TS corpora in `tests/fixtures`) |
| U2 | success: `[ApiController]` class, every public method with `[HttpGet]`: `pass`, `counts` exact |
| U3 | failure: one public method without it: `fail`, listed at exact line/column; private method out with `--publicOnly` |
| U4 | AC example: `--require "Http*" --target method --inClassDecorator ApiController --publicOnly`: GET, POST satisfied, an undecorated method missing, a class without `[ApiController]` out of the selection |
| U5-U27 | one per IF1-IF19 (section 8, including failure side); IF20-IF23 are U45, U46, U42, U47 |
| U28 | rule G: framework attribute `global` reason NULL matches; same with reason set -> `incomplete`; with `--requireModule` -> not a match; plus the three cases (a), (b), (c) of 4.4 |
| U29 | wildcard: `Http*` typo (`Htp*`) error with closest names; `*`, `a*b`, `Http?` refused; wildcard in TS fixture works; the full wildcard matrix is U49 |
| U30 | member/application join invariant: every application with target class/method and a declaration position has a member at the same (path, line, col) over a fixture holding every owner kind of `OWNER_RULES` |
| U31 | extraction bounds B1, B6, B12, B13 (2001 methods, deep container, signature 1025 chars, 65 bases); B2 501 attributes |
| U32 | bounds B3-B5, B7-B10, B14 and the probes P1-P6 (counts, not wall time, in unit; time ratio in hand-back) |
| U33 | corrupt cache (E8, B11): `partial_key` garbage ('x', a 1 MB string), `is_override` = 'x' or 2, non-string `class_members.name`, kind `struct`, NULL position, 10,000 member rows for one path, `ordinal` 2000, 1 MB container, a 1 MB `class_bases` row, a forged cycle in `class_bases`, a dropped row in a file with NO applications: no throw, no hang, each file `incomplete`, never `pass` (a row with no usable path: the rebuild error) |
| U34 | mixed TS + C# scope (section 6): counts add up, per-language `requireModule`, ambiguity not shared across languages |
| U35 | schema 25: a version-24 cache file is rebuilt (existing test pattern `matchesSchemaReference`); a C# file re-index replaces its member and `class_bases` rows (no duplicates, ordinal reset, cascade on file removal) |
| U36 | `[assembly: ApiController]` (and `[assembly: HttpGet]` under `--require "Http*"`): would-be `missing` becomes `incomplete` `assembly-attribute` with `via`; selector variant counted in LIM2; `[module:]` same |
| U37 | partial generic arity: `partial class Foo<T>` + `partial class Foo`, attribute on one: the other is `missing`; same arity different file: merged `satisfied` |
| U38 | partial method overloads: `[HttpGet]` on `partial void M(int)` does not satisfy `M(string)` (`missing` for the string key with its own two parts) |
| U39 | partial method with one part only (defining part, no implementation) and spelling mismatch (`List<int>` vs `System.Collections.Generic.List<int>`): `partial-part-unread`, never `missing` |
| U40 | record struct, readonly record struct, struct nested in a class, interface nested in a class, each with `[A]` methods: no member rows for them or their methods, the outer class's methods unaffected |
| U41 | generic base `: Entity<TId>` and `: Entity<int, string>` (arity), checked right after `indexFile` with no resolver pass: derived class `incomplete` `base-class` when `Entity<T>` carries the attribute, `missing` when it does not |
| U42 | scoped resolution: same-name `Base` in two namespaces (IF22), nested class base, qualified `N.Base`, `global::N.Base`, alias qualifier falls to the named fallback |
| U43 | primary-constructor bases: `record R(int X) : Base(X), I;` and `class A(int x) : Base(x), I`: both reach `Base` |
| U44 | base list split over partial parts (base in part B, class checked from part A); cycle `A : B`, `B : A` -> `cut`; diamond; chain of 20,000 (no stack overflow) |
| U45 | file-scoped type (`file class`): eligible, `internal`, out of `--publicOnly` |
| U46 | class in a method body: syntax error, file `incomplete`, no verdict |
| U47 | `public partial class Program` in two projects: merged (pins the documented limit) |
| U48 | mixed workspace, TS-only scope: byte-identical result and the typo error and hints hold no C# name |
| U49 | wildcard: `Http*` finds an unresolved `[HttpGet]` as a candidate (`incomplete`); `Http**`, `*`, `Ns.Http*`, `global::Http*`, `Http?`, `Http[` refused with the right sentence; `@Http*` accepted; `HttpGetAttr*` matches `HttpGet`; U+202E in `<x>` escaped; 512-char prefix ok |
| U50 | selector: class with an external base is out and counted in LIM2; class whose workspace base carries `ApiController` stays in as `incomplete` `base-class` |
| U51 | `--requireModule <namespace>` and a qualified `--require` against a framework attribute: `incomplete` for those declarations, LIM3 present, hint in help |
| U52 | `ARGUMENTS_OVER_BUDGET` alone: file checked; with an inactive `#if` attribute too: one joined string, file uncheckable |
| U53 | report site: a partial key with the first part outside `--scope` is reported on the first in-scope clean part; a part row outside the workspace root is dropped and no absolute path is printed |
| U54 | EXPLAIN QUERY PLAN of S1, S1c, S1b, S2, S3, S4 on the schema-25 DDL with 20,000 synthetic classes: plan text matches the table of 3.1 and never names `idx_nodes_type`; statement spy: each statement at most once per check call |
| U55 | fan-out and budget: 8 same-name candidates joined; 9 -> `cut`, `incomplete` `base-class`; `MAX_BASE_EDGE_VISITS` lowered by test seam to 10 -> LIM4, no declaration `satisfied` through a cut |
| U56 | namespace-scoped `using` (`namespace A.B { using X; class C : Base {} }` with `A.Base` and `X.Base` in the workspace): fixed by #925 U1 (IF24): C is incomplete `base-class@X.Base`, result pinned |
| U57 | method target, no `--classSatisfies`, class on an external base: `missing`, never counted in LIM1 |
| U58 | `class A : IDisposable` (no workspace class) and `class A : Foo` (no workspace class): first is not `external`, second is |
| R1 | `tests/analyzer/callgraph/csharpAttributeQuery.test.ts:92` refusal -> U2 + U3 |
| R2 | `tests/cli/decorators.test.ts:233` -> CLI success (exit 0 text/json) + failure (exit 1 text) |
| R3 | `tests/mcp/contract.e2e.test.ts:433` -> MCP check success `fail`/`pass` payload + E4 error |
| R4 | `tests/mcp/decorators.test.ts:264` -> schema accepts wildcard, rejects bad one |
| R5 | `tests/extension/services/LmToolsService.csharpDecorators.test.ts:86` -> LM success + failure |
| R6 | `tests/vscode-e2e/suite/lmTools.test.ts:323` -> 10.2 |
Existing tests rewritten in the same PR besides R1-R6: `tests/analyzer/callgraph/CallGraphIndexer.decorators.test.ts` (DDL columns, `class_bases` rows, no duplicates), the schema-version tests (24 -> 25 rebuild), `tests/analyzer/callgraph/csharpAttributeBounds.test.ts:84` (the `parseError` string of arguments-over-budget alone stays; the joined form is new), `tests/cli/workCounters.test.ts` (re-grep `class_members`). No test asserts `members: []` for C# at b7812f87 (grep `members: \[\]` in `csharpAttribute*`: only hand-built literals, which stay valid because the new fields are optional).
Touched files >= 80 % coverage; `graph-it check-architecture`: 0 violations, 0 unmatched (new files are in `src/analyzer/callgraph/`, existing element).
### 10.2 LM tool E2E (`tests/vscode-e2e/suite/lmTools.test.ts`, replaces the refusal at :323)
On a workspace fixture with an `[ApiController]` class: success (`status: fail`, the missing method at its line), `pass` case, wildcard, and the failure (`Name "Http*x"` and a typo). Context key read as the existing decorator E2E.
### 10.3 Black-box as a user (kevin), built `dist`, fresh clones
Cold (`rm -rf .graph-it`) and warm, CLI and MCP (`node dist/graph-it.js tool find_decorators`, stdio session), each with the exit code and counts in the PR:
1. CleanArchitecture (110 `.cs`, 2 templates, public ASP.NET Core): list first (`decorators`), then pick rules from what is there (class `Authorize`; controller template: `--require "Http*" --target method --inClassDecorator ApiController --publicOnly`; tests: `--require Test --target method`). Record: `pass`, a `fail` with the missing list, `incomplete` with `base-class` on controllers deriving from `ApiControllerBase`. Record the `limitations` lines and the reasons by count.
2. Failures: typo name, bad wildcard, `--scope` outside the workspace (exit 5), scope with no class, `--requireModule` typo, offset past the end, check option without `--require`, a `.cs` with a syntax error and one with a class in a method body (incomplete file), an attribute in an inactive `#if` (exit 0 with the file listed: the CI-gate contract, E2), `Http**` and `Ns.Http*`, a record struct with `[A]` methods (no row), a `.cs` over 1 MiB (`notIndexedFiles`), TS-only scope still passes.
3. serilog (823 `.cs`): check on `Serilog/**` classes: counts by verdict and by `incomplete` reason; unresolved rows 0 after a cold run; report the global-with-reason share (rows that stay candidates).
4. Private repo (expected 318 `.cs` and 7 project files on a fresh clone, 0 under `obj/` or `bin/`, counted 2026-12-15: an older note said 332, stale; report the count you read; clone fresh from the path in the handoff, never named in any repo file or PR): same counts, same zero-unresolved assertion.
5. TS golden control: `graph-it decorators --require ...` on a TS corpus before/after: identical stdout.
Per corpus (CleanArchitecture, serilog, private): `.cs` count, `incompleteFiles` by reason, rows with a `global` reason (partial facts), LIM1-LIM4 present or not, verdict counts.

## 11. Bench plan (ines step folded here)
`scripts/bench-e2e.mjs` (metric block `:300-322`): add `check_decorators.warm` (`decorators --require <name present in the corpus> --scope ** --target class --limit 1000`, `optionalMetric`) for `csharp` (serilog), `csharp-generated`, `csharp-split`; TS control corpus `generated` (no C#: the metric shows the TS path unchanged). The C# generators gain nothing: use the attribute the corpus already writes; if none, add one `[Serializable]`-like class attribute to `generateCsharpCorpus` (same edit in both baseline and branch run).
Thresholds vs main (median of 5, same machine): cold index/callGraph on csharp corpora <= +5 % (one extra `descendantsOfType` for members; #924 measured +3 %); warm query and TS/JS cold/warm within noise (<= +2 %, members TS unchanged); DB size <= +10 % on csharp (1 row per class/method); RSS <= +10 %; `check_decorators.warm` <= 1.0 s on serilog, <= 2.5 s on `csharp-generated`; stress file (50,000 lines, 2000+ methods, 20,000 attributes) < 1 s extra, < 100 MB RSS extra. Each number reported with its baseline in the PR; a miss is fixed in the PR (no follow-up). Real values, not a proxy: the spec's thresholds are inputs, not measurements.

## 12. Hand-back checks (developer, before handing back)
- `npm run build`, `npm run lint`, `npm run check:types`, targeted vitest, then `npm test`; `npm run test:coverage` (touched files >= 80 %); SonarQube on every modified file (S3776 <= 15, no await in loop, duplication < 3 %); `graph-it check-architecture`: 0/0.
- TS golden U1 byte-identical; U33 corrupt cache; E2E suite `lmTools` targeted (`npm run test:vscode` with the suite filter); `npm run package && npm run package:verify` (no new asset; zero `.map`).
- Black-box 10.3 with the exit codes, cold + warm, CLI + MCP; bench 11 with numbers; complexity probe of section 7 (three inputs, N and 2N, counted work or time ratio).
- Visual outputs >= 50 units: the CLI text and MCP markdown of a check with 60 `missing` and 60 `incomplete` (page cut, `nextOffset`), read as a user.
- Hand-back report: `npm run aidd:prepush -- --handback --report .claude/aidd-state/925/handback.json`.
- No private corpus name in any repo file, commit or PR text; `|` in a code span inside a table cell: `rg '\`[^\`]* \| [^\`]*\`' docs/specs/925-csharp-attribute-check.md docs/decorators.md` empty.
- r1 additions: U54 EXPLAIN plans and the statement spy (B5); U33 corrupt cache with a dropped row in a file with no applications; the seven probes P1-P7 of section 7 with counted work at N and 2N (20,000-class chain, 32/64 partial parts, 500 attributes x 2,000 methods); mixed-workspace TS-only byte-identical (U48); per corpus report: `.cs` count, `incompleteFiles` by reason, rows with a `global` reason (partial facts), LIM1-LIM4 present or not, verdict counts.

## 13. Required ADRs
`ADR-414` Addendum #925 (leo writes, antoine validates, marine challenges): schema 25 (4 columns, `class_bases`, 2 partial indexes, why the base list is stored and not read from `INHERITS` edges); rule G (framework attributes matched by name when the resolver found no workspace type, spoofable by a same-name package type); wildcard; partial merge keyed by arity and signature, once per key; inheritance by stored bases with namespace/container resolution, `external` and LIM1/LIM2; new reasons `base-class`, `partial-part-unread`, `assembly-attribute` (shared-contract change: external MCP clients see new `reason` values, additive); override never `missing`; `publicOnly` on C# classes; the CI-gate contract on `incomplete` (Q7); refusal C7 text replaced. No new ADR file. `graphit.architecture.json` unchanged (new files sit in `src/analyzer/callgraph/`, an existing element).

## 14. Estimate
**L.** Classification said M: the C# member data does not exist (new extractor with bases, signatures, partial keys; schema 25 with a new table and 4 columns), four surfaces, six refusal tests, black-box on three corpora, bench and six complexity probes. Analyzer part is L (lucas: extractor, DDL, four bulk readers, in-memory resolution and walk, judge restructure), marco S, kevin M, leo M. r1 moved cost from "edges and per-class SQL" to "extraction and in-memory graph": no XL, but the analyzer part alone is near the top of L; a miss on the probes P3-P5 or the bench is fixed in the PR (no follow-up).

## 15. Open questions (each with a recommendation)
**GATE-5 decisions (human, 2026-12-15):** Q1-Q7 and Q9 as recommended; Q8 = option (b), closed list of framework bases.
**Q10 (human, 2026-12-15, after the NorthwindTraders black-box):** a closed list `CSHARP_INHERITED_FRAMEWORK_ATTRIBUTES` of framework attributes whose `AttributeUsage(Inherited = true)` is verified in the ASP.NET Core sources (candidates: `ApiController`, `Authorize`, `AllowAnonymous`, `Route`, `Produces*`; each entry cites its source). When a workspace base carries a listed attribute (rule G identity), inheritance is certain: the `--inClassDecorator` selection keeps the derived class without the `base-class` downgrade, and `--classSatisfies` / class-target `carries` through it gives `satisfiedByClass`/`satisfied`, so a method without `[Http*]` in a controller deriving from an `[ApiController]` workspace base is a real `missing`. Any other attribute keeps the Q5 behaviour (`incomplete` `base-class`). One test per list entry, plus an unlisted attribute on a base (unchanged) and a workspace type shadowing a listed name (not rule G: unchanged).
| Q | Question | Recommendation |
|---|---|---|
| Q1 | The AC example `[Http*]` needs "one of". Wildcard prefix in `--require` (both languages) vs repeatable `--require` | Trailing-`*` prefix: one token, no schema shape change (`require` stays a string), no TS input changes meaning. Repeatable `--require` changes every surface schema |
| Q2 | Rule G treats a reasonless `global` row as a match (external type by name). Stricter: framework attributes always `incomplete` | Rule G: otherwise the check cannot say anything about `[Authorize]`, `[HttpGet]`, `[Fact]`, the main use; the limit (two external types of one name) is documented |
| Q3 | Is struct eligible as "class"? | No (`class`/`record` only); listed in help; revisit on a user report |
| Q4 | `--publicOnly` also filters C# classes (TS filters methods only) | Yes (default accessibility `internal`) |
| Q5 | Inheritance: `incomplete base-class` (this spec) vs ignore | `incomplete` for a workspace base that carries the name or a cut chain: inherited attributes need metadata for framework types, ignoring would give a false `missing` on every derived controller. External bases: Q8 |
| Q6 | Partial parts out of scope: read them (extra query of rows) or `incomplete` | `incomplete` `partial-part-unread`: cheaper, never wrong; `satisfied` needs no outside read |
| Q7 | CI gate: today a `.cs` file made uncheckable (inactive `#if`, over 1 MiB, 501 attributes) leaves `status: pass` and exit 0, as TS does. (a) document that a strict gate also fails on `counts.incomplete > 0` / `incompleteFiles.count > 0`; (b) exit non-zero on `incomplete` for C# only; (c) a new `--failOnIncomplete` flag | (a) now: no behaviour change, TS goldens untouched, no new surface (a flag touches CLI, MCP and LM schemas and the user contract). Revisit (c) on a user report. Needs the human's decision because it is a contract question |
| Q8 | HUMAN GATE (retro rule: a documented limit must not conclude `missing`). A class-target or `--classSatisfies` would-be `missing` whose base chain reaches a base outside the workspace (`ControllerBase`). (a) `missing` + LIM1 count; (b) `incomplete` `base-class` by default, except a closed list of framework bases whose inheritable attributes are listed with them (`ControllerBase` and `Controller`: `[Controller]` only; `PageModel`, `ComponentBase`, `object`: none; to verify against the ASP.NET Core sources before code); a required name in that list gives `incomplete`, any other keeps `missing` + LIM1; (c) `incomplete` for every external base | (b): the AC case (`[ApiController]` controller on `ControllerBase`, methods without `[Http*]`) stays a real `missing` because method targets do not walk; class targets on a custom external base become `incomplete`, not a guessed `missing`; the closed list is one array with one test per entry. (a) keeps the retro-rule violation; (c) flags every controller on class targets |
| Q9 | Partial types with the same key in two projects merge (no project scope here) | Document + pin with U47; project scoping of the check belongs with #898 |

## 16. Review r1 resolution (julien-spec-devil 8 BLOCK, nathan 6 BLOCK, notes)
| Item | Resolution | Section |
|---|---|---|
| J1 external-base count impossible (stubs deleted) | base list stored at index time (`class_bases`); LIM1 counted from it | 2, 3, 4.6, 5 |
| J2 generic and primary-ctor bases have no edge | bases read from the tree (`generic_name`, `primary_constructor_base_type`, flat class form probed on the shipped wasm); U41, U43 | 2, 4.1, 10.1 |
| J3 name-only resolution, partial part B base, pre-resolution | namespace+container levels, rooted/qualified, named fallback, union over parts, no resolver dependence; U42, U44 | 4.6, IF14, IF22 |
| J4 selector drops class with an external `[ApiController]` base | out of selection counted in LIM2; carried/cut bases stay in; U50 | 4.6, 5 |
| J5 `[assembly: X]` applies to all | would-be `missing` -> `incomplete` `assembly-attribute`; selector variant LIM2; U36 | 4.4, 4.7, IF3 |
| J6 override concluded `missing` | `is_override` stored; `incomplete` `base-class`, never `missing` | 3, 4.7, IF13 |
| J7 partial methods, overload and arity merge | `partialKey` with arity and signature, S4 reads method parts; single part = unread; U37-U39 | 3, 4.5, IF10 |
| J8 record struct enclosing type | no `record_struct_declaration` exists in 0.24 (probed): `record struct` is a `record_declaration` with a `struct` token; nearest type first, eligibility second; U40 | 2, 4.1, IF11 |
| J NB mixed-workspace TS-only rows | `workspaceRows` limited to the scope's languages; U48 | 4.4, 6 |
| J NB wildcard in `isCandidate`, `Http**` | `Requirement.matches` in both; E4a/b; U49 | 4.3 |
| J NB E4 wording, Zod 500 vs 512 | four sentences; gap documented, one test each side | 5, B7 |
| J NB `ARGUMENTS_OVER_BUDGET` uncheckable | not uncheckable; join with `; ` so nothing is masked; U52 | 4.8, E10 |
| J NB one SELECT per class | bulk S2/S3 once per call; constant statements | 3.1, B5 |
| J NB lastInput thrash, judge class once | pre-parsed `Requirement`, per-class facts memo; P2 | 4.2, 4.5, 7 |
| J NB Program partial across projects | documented limit, Q9, U47 | 4.5, IF23 |
| J NB private corpus count | fresh clone 2026-12-15: 318 `.cs`, 7 project files, 0 under `obj/`/`bin/` (an older note said 332: stale); per-corpus partial facts and warnings | 10.3, 12 |
| J NB file-scoped and local classes; rule G tests | U45, U46; U28 a-c | 4.4, IF20, IF21 |
| N1 planner picks the wrong index (HIGH) | no per-class lookup, no join; all new SQL written with `INDEXED BY` on partial indexes; EXPLAIN test U54 | 3.1, B5 |
| N2 partial union cost (HIGH) | merge once per key, per-class facts memo, 64-part cap; probes P2, P3 | 4.5, 7 |
| N3 partial key false `satisfied` | arity in the class key, signature in the method key; single part = unread | 4.5 |
| N4 E8 fails open | any dropped `.cs` row makes its file incomplete; `ordinal <= 2000`, `substr` caps; U33 | E8, B11 |
| N5 report site outside scope | first in-scope clean part; out-of-root rows dropped; U53 | 4.5 |
| N6 gate bypass | Q7 (recommendation a) + E2 gate contract in help, descriptions, docs, black-box | 5, 15 |
| N notes: partial rows cap, wildcard `./::/@/Attribute`, rule G spoofing, memo scope | stop at 65 rows, E4d, advice for `--requireModule <path>`, memo per check call | 4.3, 4.4, 4.5, 4.6 |
| r2 fan-out (julien + nathan BLOCK) | `Map<name|arity, Map<container, node[]>>`, resolution memo, `MAX_BASE_FANOUT` 8 -> cut, `MAX_BASE_EDGE_VISITS` 1,000,000 -> cut + LIM4, B4 reworded, probe P7 (orchestrator fix, gate round 2/2) | 4.6, 7 |
| r2 Q8 (julien BLOCK) | turned into a human gate with options (a)/(b)/(c); no spec default | 4.6, 15 |
| r2 notes | LIM1 'may have', interface first entry (U58), method target never in LIM1 (U57), namespace-scoped `using` limit (U56), LIM2/LIM4 in the gate contract, dropped S2/S3/S4 row and 64 MB text budget set LIM4, partial S2 never used, real EXPLAIN text for S1/S1b/S1c/S4 recorded in the PR before U54 asserts it, override share and assembly over-flag in the per-corpus report | 4.6, 5, 7, 10 |
