---
paths:
  - ".claude/commands/aidd-*.md"
---

# AIDD delivery chain

The steps every delivery tier shares, from the code to the merge. `/aidd-feature`, `/aidd-quick-win` and `/aidd-bugfix` add only what is theirs. `<dir>` is `.claude/aidd-state/<id>`. Rounds, re-reviews and handoffs: `.claude/rules/agent-workflow.md`.

Record a step in the same command as what proves it (`npm run build && npm run aidd:prepush ... && node scripts/aidd-state.mjs done ...`). Calling the agent of the next step begins that step: no `begin` call.

| Step | Work | Proof given to `done <id> <step>` |
|---|---|---|
| `branch` | From up-to-date `main`: `feat/`, `fix/`, `docs/` or `chore/`. Never commit on `main`. | `--artifact branch=<name>` |
| `implement` | Developer of the layer (lucas `src/analyzer/`, emma `src/webview/`, marco `src/mcp/`, kevin `src/extension/` and `src/cli/`), tests with the code, one call per spec section for an L story. The developer commits, then ends with `npm run aidd:prepush -- --handback --report <dir>/handback.json`. | `--artifact handback=<dir>/handback.json` |
| `checks` | The hand-back report when nothing changed since, else `npm run build && npm run aidd:prepush -- --skip e2e=<reason> --report <dir>/prepush.json`. Analyzer output changed: `node scripts/qa-compare.mjs --main <main checkout>/dist/graph-it.js --delta <dir>/delta.json <corpus>...` (exit 1 = a delta to judge, or a compare error); reviewers judge this delta, not guesses from the code. | `--artifact prepush=<report> [--artifact delta=<file>]` |
| `qa` | **hugo-qa-engineer**: coverage, edge cases, the reproducing test of a bug. | `--artifact qa=<dir>/qa.md` |
| `review` | In parallel: **sophie-code-reviewer** always; **nathan-security-analyst** when untrusted input is touched (CLI argument, MCP payload, webview message, file read, path); then **theo-code-review-devil** when output or classification logic changes; **adrien-security-devil** when a Nathan BLOCK is disputed. | `--artifact review-<name>=<dir>/<name>.md`, one per reviewer |
| `pr` | `npm run build && npm run lint && npm run check:types`, then `npm run aidd:prepush -- --report <dir>/prepush.json` on the commit to push, then `git push -u origin <branch> && gh pr create --milestone <current>` in one call. File-event or E2E code needs a green `e2e-os.yml` run (the script prints how). | `--artifact prepush=<dir>/prepush.json` |
| `ci` | CI green, SonarCloud gate passed with no open issue. Fix root causes, never rerun. | read from the PR |
| `GATE-6` | **Ask the human.** Source changed since the review (a CI fix): Sophie reads that delta first. | `gate <id> GATE-6 approve [--artifact delta=<report>]` |
| `merge` | `gh pr merge --rebase --delete-branch`; the merge hook checks GATE-6. | none |

- QA and review reports are files: `HEAD: <sha>` first, one `path:line: PASS|BLOCK: <finding>. Fix: <action>` per finding, then `VERDICT: PASS` (QA) or `VERDICT: APPROVED` (review). The main conversation saves what a read-only agent returns.
- Local tests are mandatory: `aidd:prepush` runs the whole unit suite on this machine, the only macOS run that blocks (the CI's own is a warning). E2E suites run only when the change touches what they drive (`src/extension/`, `Spider`, watchers, `tests/vscode-e2e/`, `tests/fixtures/`).
- `e2e` is the only check that may be skipped: `no-file-event-code`, `runs-on-the-PR-CI`, or at `checks` only `runs-before-the-push`.
- A BLOCK is a round, back to `implement` with a fresh agent; a 1-2 file fix is made by the main conversation.
- Append each returned `MEMORY:` block to its agent's memory at once.
