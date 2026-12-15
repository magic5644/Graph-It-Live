# Method pitfalls (spec, review, security)

## Specs

- Cite symbols, not line numbers: re-grep every cited helper, file and anchor before approving, because anchors drift and named helpers may not exist.
- Read the code before writing "keep the guard" or copying a handoff's reference; confirm the guard or helper really exists.
- List every test, consumer and caller touched by a renamed or changed field, message or return type; grep the message text to find every test site. A renamed output field is a breaking contract change.
- Make every decision appended after the spec body reappear in the interfaces, change rows and test list; sweep stale open-question text after each round.
- Name one work bound per input class (size, count, depth, output) with its test, and give its scope and unit (per build, per file, per project).
- Over-bound input yields a visible cap reason, never a silent partial drop that turns "proved" into "unknown".
- A documented limit must never conclude "missing"; use an explicit incomplete state, and ask a human when the spec would pick the default.
- A fallback that yields a partial or unknown result must not score as safe; set an explicit floor and test the catch paths.
- State parity when two classifications can diverge (edge-level vs cycle-level, capped vs uncapped); over-warning is acceptable, under-warning is not, and the user needs a visible reason.
- When a scope derives from a producer queried for one language, check that other languages in a mixed workspace keep their old output.
- Replace "absent means X or Y" metadata with explicit values so unknown and not-applicable stay distinct.
- Measure parse-error or failure rates on public corpora with the shipped grammar before accepting an "any error refuses" contract; scope the refusal and state what was not compared.
- Price every new per-call or per-save cost in the spec by measurement; a pre-implementation measure is only a proxy, so require the real value in the PR.
- When replacing an algorithm, specify self-exclusion, equal-range rules and a differential test across every language that has a query.
- Prefer optional fields on shared types (omitted means old meaning); check display mappers that spread objects for leaks and add an exact-JSON golden test.
- Grep for an existing helper before adding a reader or resolver; one parameterised helper in the lowest shared layer beats a second copy.
- Keep private corpora and code out of committed specs; escape `|` inside code spans in table cells.

## Reviews

- Pass a revised spec only after checking each fix in the real code, not on the writer's word; compare the fix with the previous code, then probe the shape the fix newly allows.
- Review bounds in four steps: list every bound, read the enforcing line, find its test, probe the shape just outside the test.
- A test line listing "X, Y, Z" is honest only if each has its own test; check each test number against the real constant and each cap's failure direction (keep vs drop).
- Block on one-word ambiguities that decide whether a cap trips; pass only after a measured probe of the worst-case shape.
- State the failure direction of every heuristic: conservative false positives are acceptable, false negatives are not.
- A new renderer or output surface needs sanitizer parity with the existing ones.
- When module state is per-thread (host, worker, server), ask which thread produces a derived fact.
- For dirty-state or cache designs, list every input of every stored output, reason texts included, and every trigger that changes them (new file, marker row, failed file).

## Security and bounds

- Every loop over input-controlled counts must be linear and charged to an existing budget; a fix that adds a walk without charging it is the usual regression.
- Cap before the walk and before intersections; re-check caps after merging partial parts.
- Bound output as well as input: charge every built string, as emitted after escaping, to a per-file budget, and cap members and parameters.
- Sets or arrays rebuilt or copied per item are quadratic: hoist them, use parent links, and probe wide siblings as well as deep nesting.
- Probe worst-case shapes per input class and per language; parse cost depends on the shape, including error-recovery repetition.
- Recursive builders over parse trees need depth and node caps, per-item try/catch and null-prototype keys; a throw that drops a file is an evasion.
- Read files with stat-first, no-follow, non-blocking opens, a size-plus-one buffer and regular-file checks; special files bypass a size check.
- Treat committed caches and stored rows as untrusted at read: try/catch parse, shape and count checks, monotonic parent indexes, re-sanitize, drop paths outside the root; use Map or `Object.hasOwn` for identifier-keyed data.
- A cap that throws inside a shared worker loses the file silently; carry an error code across the worker boundary and cache it as overflow.
- Never show absolute paths, child-process stderr or raw error text to users; use a fixed reason vocabulary and compose path-bearing reasons at view time from structured columns.
- Sanitize at one mapper (control, format, line-separator and variation characters, length cap first), per source of text, and check every helper that returns raw text feeding a key.
- Escape every string for its output syntax (Markdown, SVG, shell hints, CI log commands); make attributes enum-only and shell-quote suggested commands.
- A text search returning zero is never proof; mark it partial.
- Refuse git refs with a leading `-`, pass `--` or `--end-of-options`, and shell-quote refs in copy-paste commands.
- A wall-clock deadline makes results non-deterministic: cut a sorted tail and never cache the truncated result; over-budget reads must fail closed or cache a derived set.
