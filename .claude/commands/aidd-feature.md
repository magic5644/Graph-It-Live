---
description: AIDD full feature loop for one story — spec, GATE-5, implementation with tests, QA, review, security, package, PR, demo, GATE-6. Use for M/L stories, cross-layer work, a new MCP tool or an architecture change. Not for S one-layer stories (/aidd-quick-win) or bugs (/aidd-bugfix).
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

# /aidd-feature — Feature loop

Story: $ARGUMENTS

State: tier `feature` in `scripts/aidd-state.mjs` — resume with `status <id>`, record every step, `round` on BLOCK; exit 3 = stop and ask the human (`.claude/rules/agent-workflow.md` § State and Resume).

The main conversation orchestrates and holds the gates. Every agent call follows `.claude/rules/agent-workflow.md`: five-line handoff (CONTEXT, PHASE, BLOCKERS, PRIOR OUTPUTS ≤ 2 lines, ACTION ≤ 800 characters citing the spec's `## Hand-back checks`), fresh agent per correction round, loop bounds (two rounds per gate, three per story, then the human decides), 1–2 file fixes made directly without an agent. Announce the estimated cost before each heavy agent.

## GATE-5 — Spec

1. **marc-orchestrator**: classify the story (S/M/L, layers, add-on specialists). If S + one layer + no new MCP tool + no architecture change → stop and run `/aidd-quick-win`, unless the story already came from `/aidd-quick-win` (one tier change only).
2. Run `graph-it architecture --format toon` once; point later agents to the result.
3. **clara-frontend-architect** (UX spec) if `package.json` `contributes` or a webview panel changes; **ines-performance-analyst** if indexing, cache, WASM loading or > 1000 files/nodes is involved.
4. **paul-spec-writer**: spec with interfaces, estimate and the developer's hand-back checks.
5. **julien-spec-devil**: PASS/BLOCK per spec. If the story reads files from the workspace (source, project, solution or cache files) or adds untrusted input, **nathan-security-analyst** reviews the spec in the same step: the spec names one work bound per input class (file count, items, nesting depth, work per file) with its test, decided before code. Step 11 then checks the code keeps those bounds; it does not design new ones. In an analyzer story, every tolerance that can conclude "no consumer" (confirmed zero, narrowing to nothing, an empty text search) lists the language's implicit call forms, the callers that never write the name (C#: extension methods, `using static`, foreach/await/using, operators, indexers, constructors, attribute shorthand), each with a test; the devils check that list, not only the rule. A second round of fixes is made by the main conversation, not a new Paul.
6. **Ask the human → GATE-5.**

## Implementation (after GATE-5)

7. Create the branch from up-to-date `main` (`feat/<issue>-<slug>`); never commit on `main`. Record it: `done <id> branch --artifact branch=<name>` (the merge hook checks it).
8. Developers by layer, in parallel when independent: **lucas-analyzer-developer** (`src/analyzer/`), **emma-webview-developer** (`src/webview/`), **marco-mcp-developer** (`src/mcp/`), **kevin-extension-cli-developer** (`src/extension/`, `src/cli/`). The first handoff lists every check they must pass before handing back: tests with the code, black-box failure cases (`.claude/rules/user-contract.md`), A/B bench `scripts/bench-e2e.mjs` on each touched language corpus, visual outputs at ≥ 50 units, corrupt/truncated cache input, a cheap complexity probe for each new loop over input (one key repeated many times, deep nesting, and a work count or time ratio when the input doubles: at most ~2x; 886, 896, 898, 913, 919 and 924 escaped spec review on exactly this), and `npm run aidd:prepush -- --handback --report .claude/aidd-state/<id>/handback.json` green on the tree handed back (E2E as local VS Code suites when file-event or E2E code changed); `done <id> implement --artifact handback=<report>` refuses anything else, and for a language with a QA corpus a fresh clone of each corpus with the expected file count written in the handoff.
9. Deterministic checks (no agent):
   - `graph-it review-pr --base main --format toon` (breaking changes, impact, missing test candidates)
   - `npm run build`, then `npm run aidd:prepush -- --skip e2e=runs-before-the-push --report .claude/aidd-state/<id>/prepush.json` (layer isolation and `check-architecture` 0 violations / 0 unmatched, Review Gate risk vs `fail-on-risk`, touched-file coverage ≥ 80%, Sonar on every changed file including tests with a control file, Windows-illegal test file names); `done <id> checks --artifact prepush=<report>` refuses a failed report or one for another commit.
   - Any BLOCK → back to step 8 with a fresh agent (one correction round).
10. **hugo-qa-engineer**: coverage and edge cases (after a review round: targeted tests of the delta's files). BLOCK → step 8.
11. In parallel: **sophie-code-reviewer** (reads the pre-push report), then **theo-code-review-devil** only when the diff changes output or classification logic (what an analysis reports or omits, risk or verdict computation, formatters); **nathan-security-analyst** on the diff (against the bounds set in the spec) (+ **adrien-security-devil** if a BLOCK is disputed). BLOCK → step 8 (one correction round), recorded with `round <id> review --by <blockers>`: only they re-review, on the delta (`.claude/rules/agent-workflow.md` § State and Resume). After three code rounds on this story, stop and ask the human.
12. Package: `npm run package && npm run package:verify` (no agent; 0 `.map`, WASM and query assets, size below 20 MB). **alex-devops-engineer** only when dependencies, scripts, `esbuild.js`, `.vscodeignore` or a workflow changed; dependencies changed → **sam-dependency-auditor** first.
13. **leo-documentation-writer** if a public API, CLI command, MCP tool, setting or VS Code command changed.

## Delivery

14. `npm run build`, lint, typecheck, then `npm run aidd:prepush -- --report .claude/aidd-state/<id>/prepush.json` on the commit to push, E2E included: file-event or E2E code needs a green `e2e-os.yml` run on Linux for that commit (the script prints the push and run commands). `done <id> pr --artifact prepush=<report>` refuses anything else.
15. Push and open the PR in the same call: `git push -u origin <branch> && gh pr create --milestone <current milestone>`; the PR body contains the *User-facing check* evidence.
16. Wait for CI green; `done <id> ci` then reads the SonarCloud PR analysis itself (gate passed, no open issue). Fix root causes, never rerun. At most two fix pushes, then stop and report.
17. **eva-release-manager**: demo script and release notes.
18. **Ask the human → GATE-6 (demo).** After approval: `gh pr merge --rebase --delete-branch`.

Record gate decisions in marc-orchestrator memory; append each `MEMORY:` block returned by a read-only agent to its `.claude/agent-memory/<agent>/MEMORY.md` as soon as that agent hands back, not at the end of the loop (`.claude/rules/agent-workflow.md` § Agent Memory Scope).
