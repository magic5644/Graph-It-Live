---
description: AIDD reduced loop for a trivial S story — short spec, implementation with tests, QA, review, PR, light GATE-6. Use only for one-layer stories with no new MCP tool and no architecture change. Otherwise use /aidd-feature.
argument-hint: <issue number or story>
disable-model-invocation: true
allowed-tools: Read, Write, Agent, Bash(graph-it *), Bash(npx vitest run *), Bash(npm run build), Bash(npm run aidd:prepush *), Bash(npm run lint), Bash(npm run check:types), Bash(gh issue view *), Bash(git status), Bash(git diff *), Bash(node scripts/aidd-state.mjs *)
hooks:
  PreToolUse:
    - matcher: "Agent"
      hooks:
        - type: command
          command: 'node "${CLAUDE_PROJECT_DIR}/scripts/aidd-hook.mjs" agent'
    - matcher: "Bash"
      hooks:
        - type: command
          command: 'node "${CLAUDE_PROJECT_DIR}/scripts/aidd-hook.mjs" merge'
---

# /aidd-quick-win — Trivial story

Story: $ARGUMENTS

State: tier `quick-win` in `scripts/aidd-state.mjs` — resume with `status <id>`, record every step, `round` on BLOCK; exit 3 = stop and ask the human (`.claude/rules/agent-workflow.md` § State and Resume).

## Eligibility (all required, else `/aidd-feature`)

- Size S, confirmed by marc-orchestrator
- One layer
- No new MCP tool (else Nathan is needed)
- No architecture change (else Antoine is needed)

Follow `.claude/rules/agent-workflow.md` (five-line handoff, fresh agent per round, loop bounds). Any BLOCK in steps 3–7 → back to step 4 as one correction round; three rounds on the story → stop and ask the human. Found ineligible mid-way → `/aidd-feature` once; it never routes back here. If the change fits in 1–2 files, the main conversation implements it directly and skips steps 2–4.

## Sequence

1. Branch from up-to-date `main` (`feat/`, `fix/`, `docs/` or `chore/`); never commit on `main`. Record it: `done <id> branch --artifact branch=<name>` (the merge hook checks it).
2. **paul-spec-writer**: one paragraph plus a TypeScript interface if needed, with hand-back checks.
3. **julien-spec-devil**: contradictions only.
4. Developer of the layer (lucas / emma / marco / kevin): implementation with tests; black-box failure cases for user-facing changes. Hand-back: `npm run aidd:prepush -- --handback --report .claude/aidd-state/<id>/handback.json` green on the tree handed back; `done <id> implement --artifact handback=<report>` refuses anything else.
5. `npm run build`, then `npm run aidd:prepush -- --skip e2e=runs-before-the-push --report .claude/aidd-state/<id>/prepush.json` (layer isolation and `check-architecture`, Review Gate risk vs `fail-on-risk`, touched-file coverage ≥ 80%, Sonar on every changed file including tests with a control file, Windows-illegal test file names); `done <id> checks --artifact prepush=<report>` refuses a failed report or one for another commit.
6. **hugo-qa-engineer**: targeted tests and edge cases.
7. **sophie-code-reviewer**: diff review (critical checklist, user contract). **theo-code-review-devil** only when the diff changes output or classification logic (what an analysis reports or omits, risk or verdict computation, formatters), or when the verdict is doubtful. **nathan-security-analyst** if the change touches untrusted input (CLI args, MCP payload, webview messages, paths). A BLOCK is `round <id> review --by <blockers>`: only they re-review, on the delta (`.claude/rules/agent-workflow.md` § State and Resume).
8. `npm run build`, lint, typecheck, then `npm run aidd:prepush -- --report .claude/aidd-state/<id>/prepush.json` on the commit to push, E2E included: file-event or E2E code needs a green `e2e-os.yml` run on Linux for that commit (the script prints the push and run commands). `done <id> pr --artifact prepush=<report>` refuses anything else. Then `git push -u origin <branch> && gh pr create --milestone <current milestone>` in one call; wait for CI green and SonarCloud 0 new issues (at most two fix pushes, then stop and report).
9. **Light GATE-6**: the human approves; then `gh pr merge --rebase --delete-branch`.

## Not needed

julie, romain, antoine, clara, marine, adrien, camille, ines, eva, noa.
