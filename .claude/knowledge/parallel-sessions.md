# Parallel Sessions

One ticket = one session = one checkout = one branch = one AIDD item. Several tickets then move at the same time, on this machine or in the cloud.

## A wave, step by step

1. **Choose** at most 3 tickets in different areas of the code. Two tickets of the call graph never run together: they change the same files and the same index version.
2. **Launch** one session per ticket (below).
3. **Plans**: each session stops at `GATE-PLAN` and shows its plan. Approving a plan compares its files with those the other open tickets of this machine hold (plan approved, or code changed), in every worktree. A shared file refuses the approval and names the ticket: the second ticket waits for the merge of the first, or you allow it with `node scripts/aidd-state.mjs share <id> <file> --reason <text>`. The end of `implement` compares again, with the files really changed. Two tickets can still clash without a shared file (one changes a function the other calls): step 8 catches that. Cloud sessions do not see each other: compare their plans yourself.
4. **Approve** each plan in its own session, or ask for a change. Nothing is coded before.
5. **Code**: the sessions work at the same time. Heavy validations of one machine wait for each other (`scripts/aidd-lock.mjs`).
6. **Pull requests**: each session opens its own and reports the CI.
7. **GATE-6**: approve one pull request at a time.
8. **Merge** one by one. After each merge that changes more than Markdown, `GATE-6` and the merge refuse the other branches until they run `git rebase origin/main` and `npm run aidd:prepush` again, then `gate <id> GATE-6 approve --artifact prepush=<report>`.
9. **Clean up** the worktrees.

## Local

| Action | Command |
|---|---|
| Launch and stay in the session | `claude --worktree <ticket>` then `/aidd-bugfix <ticket>` |
| Launch in the background | `claude --bg --worktree <ticket> "/aidd-bugfix <ticket>, goal on"` |
| Follow every session | `claude agents` |
| Answer one (plan, GATE-6) | `claude attach <id>` |
| Stop one | `claude stop <id>` |
| Remove a merged worktree | `git worktree remove .claude/worktrees/<ticket>` |

- `scripts/aidd-setup.mjs` prepares the worktree when the session starts: packages, build, shared agent memories.
- Goal mode: say `goal on` or `goal off` at launch. If you say nothing, the session asks once. A background session would wait for that answer.
- VS Code E2E tests cannot start from a deep folder such as a worktree: pass `--skip e2e=runs-on-the-PR-CI` to `aidd:prepush`.
- `git worktree remove` refuses a worktree with uncommitted files. Look at them; never add `--force` blindly.

## Cloud

Once per Claude account: connect the GitHub account of this project (`AIDD_GITHUB_ACCOUNT` in `.claude/settings.json`) at claude.ai/code, and install the Claude GitHub App on the repository. The connection is shared by every cloud session of the account.

If the same Claude account also serves projects of another GitHub account, switch before launching: `gh auth switch --user <account>`, then `/web-setup` in Claude Code, and check that it prints `Connected as <account>`. The switch applies to every cloud session, so finish the sessions of one GitHub account before moving to the other.

| Action | How |
|---|---|
| Launch | `claude --cloud "/aidd-bugfix <ticket>"`, or claude.ai/code |
| Approve the plan | in the session, at claude.ai/code or on a phone |
| Continue on this machine | `claude --teleport` |

For the session itself:

- Goal mode is always on: work without asking up to `GATE-PLAN`, then up to the open pull request.
- "Checkout setup FAILED" at the start: fix that first. A wrong or unknown GitHub account: commit and push nothing, tell the human.
- `npm run aidd:prepush` skips the whole unit suite, SonarQube and the private names check: the CI of the pull request runs the first two. The private names list exists only on the human's machine, so use neutral names everywhere.
- `gh pr` and `gh issue` do not work there. Use the built-in GitHub tools, or `gh api repos/<owner>/<repo>/...`.
- Set the milestone on the pull request, then stop. The human reads the CI, gives GATE-6 and merges on GitHub: the AIDD item stays in the cloud session.
- A security finding never goes into a public issue, commit or pull request: describe it in the session only.
