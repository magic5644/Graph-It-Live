---
paths:
  - ".claude/commands/aidd-*.md"
---

# AIDD delivery chain

The steps every delivery tier shares, from the plan to the merge. Each command adds only what is its own. `<dir>` is `.claude/aidd-state/<id>`. Rounds, re-reviews and handoffs: `.claude/rules/agent-workflow.md`.

Record a step in the same command as what proves it (`npm run build && npm run aidd:prepush ... && node scripts/aidd-state.mjs done ...`).

| Step | Work | Proof given to `done <id> <step>` |
|---|---|---|
| `branch` | From up-to-date `main`: `feat/`, `fix/`, `docs/` or `chore/`. Never commit on `main`. | `--artifact branch=<name>` |
| `plan` | **antoine-system-architect** writes `<dir>/plan.md`: `# Plan`, 25 lines at most, the fields `aidd-state.mjs` lists, files in backticks, `(new)` after a file to create. One changed line in one file: the main conversation writes `# Short plan`, and `plan-review` passes by itself. | none |
| `plan-review` | **julien-spec-devil** looks for what the plan forgets: callers, edge cases, tests. | `--artifact plan-review=<dir>/plan-review.md`, first line `PLAN: <git hash-object of plan.md>` |
| `GATE-PLAN` | **Ask the human**, the whole plan shown. No code before, goal mode and cloud included. Every handoff cites the plan. | `gate <id> GATE-PLAN approve` |
| `implement` | Developer of the layer (lucas `src/analyzer/`, emma `src/webview/`, marco `src/mcp/`, kevin `src/extension/` and `src/cli/`), tests with the code, one batch per call (below). The code must leave the plan: stop and say so (`undo <id> plan`, new GATE-PLAN). Verdict or untrusted input: the cases first (below). The developer commits, then ends with `npm run aidd:prepush -- --handback --skip tests=runs-before-the-push --report <dir>/handback.json`: the related tests, or the whole suite when the change goes beyond sources and tests. | `--artifact handback=<dir>/handback.json` |
| `checks` | The hand-back report when nothing changed since, else `npm run build && npm run aidd:prepush -- --skip e2e=<reason> --skip tests=runs-before-the-push --report <dir>/prepush.json`. Analyzer output changed: `node scripts/qa-compare.mjs --main <main checkout>/dist/graph-it.js --delta <dir>/delta.json <corpus>...` (exit 1 = a delta to judge, or a compare error); reviewers judge this delta, not guesses from the code. | `--artifact prepush=<report> [--artifact delta=<file>]` |
| `qa` | **hugo-qa-engineer**: coverage, edge cases, the reproducing test of a bug. After a review BLOCK, the script moves this step behind `review`. | `--artifact qa=<dir>/qa.md` |
| `review` | In parallel: **sophie-code-reviewer** always; **nathan-security-analyst** when untrusted input is touched (CLI argument, MCP payload, webview message, file read, path); then **theo-code-review-devil** when output or classification logic changes; **adrien-security-devil** when a Nathan BLOCK is disputed. | `--artifact review-<name>=<dir>/<name>.md`, one per reviewer |
| `pr` | `npm run build && npm run lint && npm run check:types`, then `npm run aidd:prepush -- --report <dir>/prepush.json` on the commit to push, then `git push -u origin <branch> && gh pr create --milestone <current>` in one call. File-event or E2E code needs a green `e2e-os.yml` run (the script prints how). | `--artifact prepush=<dir>/prepush.json` |
| `ci` | CI green, SonarCloud gate passed with no open issue. Fix root causes, never rerun. | read from the PR |
| `GATE-6` | **Ask the human**, review NOTEs listed. Source changed since the review (a CI fix): Sophie reads that delta first. | `gate <id> GATE-6 approve [--artifact delta=<report>]` |
| `merge` | `gh pr merge --rebase --delete-branch`; the merge hook checks GATE-6. | none |

- **Cases before code.** When the change touches a verdict (what an analysis reports, omits or classifies) or reads untrusted input (a file, cache or path included), **nathan-security-analyst** writes `<dir>/cases.md` and `<dir>/cases.mjs`, which runs them on the build given as argument (exit 1 = a red case), before `implement` (at `diagnose`, `plan-review` or `spec-review`): input classes, one line per hostile or odd case with the expected result, and the target risk level. Run it on `main` first, then on each batch. The developer turns the cases into a table test; reviewers judge against them.
- **Small batches.** One batch = one behavior, its tests, its cases green, one commit, a fresh agent. The next batch starts only when the previous one is green.
- QA and review reports are files (`.claude/rules/agent-workflow.md` § Output Contract, § Blocking Bar). The main conversation saves what a read-only agent returns.
- Local tests are mandatory: the `pr` run holds the whole unit suite, once, after the reviews; it is the only macOS run that blocks. E2E suites run only when the change touches what they drive (`src/extension/`, `Spider`, watchers, `tests/vscode-e2e/`, `tests/fixtures/`).
- Skips: `e2e` (`no-file-event-code`, `runs-on-the-PR-CI`); until `pr`, `e2e` and `tests` (`runs-before-the-push`).
- A BLOCK is a round; a 1-2 file fix is made by the main conversation.
