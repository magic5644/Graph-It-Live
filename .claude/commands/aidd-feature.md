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

The main conversation orchestrates and holds the gates. Every agent call follows `.claude/rules/agent-workflow.md`: five-line handoff (CONTEXT, PHASE, BLOCKERS, PRIOR OUTPUTS ≤ 2 lines, ACTION ≤ 800 characters), fresh agent per correction round, loop bounds (two rounds per gate, three per story, then the human decides), 1–2 file fixes made directly without an agent. Announce the estimated cost before each heavy agent.

## GATE-5 — Spec

1. **marc-orchestrator**: classify the story (S/M/L, layers, add-on specialists). If S + one layer + no new MCP tool + no architecture change → stop and run `/aidd-quick-win`, unless the story already came from `/aidd-quick-win` (one tier change only).
2. Run `graph-it architecture --format toon` once; point later agents to the result.
3. **clara-frontend-architect** (UX spec) if `package.json` `contributes` or a webview panel changes; **ines-performance-analyst** if indexing, cache, WASM loading or > 1000 files/nodes is involved.
4. **paul-spec-writer**: spec with interfaces, estimate and the developer's hand-back checks.
5. **julien-spec-devil**: PASS/BLOCK per spec. If the story reads files from the workspace (source, project, solution or cache files) or adds untrusted input, **nathan-security-analyst** reviews the spec in the same step: the spec names one work bound per input class (file count, items, nesting depth, work per file) with its test, decided before code. Step 11 then checks the code keeps those bounds; it does not design new ones. In an analyzer story, every tolerance that can conclude "no consumer" (confirmed zero, narrowing to nothing, an empty text search) lists the language's implicit call forms, the callers that never write the name (C#: extension methods, `using static`, foreach/await/using, operators, indexers, constructors, attribute shorthand), each with a test; the devils check that list, not only the rule. A second round of fixes is made by the main conversation, not a new Paul.
6. **Ask the human → GATE-5.**

## Implementation (after GATE-5)

7. Create the branch from up-to-date `main` (`feat/<issue>-<slug>`); never commit on `main`. Record it: `done <id> branch --artifact branch=<name>` (the merge hook checks it).
   Tests first (optional, M/L stories): a fresh developer agent of the layer, never the implementer, writes only the spec's `## Tests`; `done <id> acceptance` needs a vitest JSON report where each fails (the script prints the command), else `skip`. The implementer keeps them unless `done <id> implement` gets `--artifact deviation=<file>`.
8. Developers by layer, in parallel when independent: **lucas-analyzer-developer** (`src/analyzer/`), **emma-webview-developer** (`src/webview/`), **marco-mcp-developer** (`src/mcp/`), **kevin-extension-cli-developer** (`src/extension/`, `src/cli/`). The first handoff cites the spec's `## Hand-back checks`; `done <id> implement --artifact handback=<report>` refuses a hand-back without a green `npm run aidd:prepush -- --handback --report .claude/aidd-state/<id>/handback.json` for the tree handed back.
9. Deterministic checks (no agent):
   - `graph-it review-pr --base main --format toon` (breaking changes, impact, missing test candidates)
   - `npm run build`, then `npm run aidd:prepush -- --skip e2e=runs-before-the-push --report .claude/aidd-state/<id>/prepush.json` (every check of `scripts/aidd-prepush.mjs`, printed as it runs); `done <id> checks --artifact prepush=<report>` refuses a failed report or one for another commit.
   - Analyzer output changed (`src/analyzer/**`): `node scripts/qa-compare.mjs --main <main checkout>/dist/graph-it.js --delta .claude/aidd-state/<id>/delta.json <corpus>...` lists the edges added and lost per corpus and kind (exit 1 = a delta or a compare error, not a failed script); record it with `done <id> checks --artifact prepush=<report> --artifact delta=<file>`. Reviewers judge this delta instead of guessing false positives from the code.
   - Any BLOCK → back to step 8 with a fresh agent (one correction round).
10. **hugo-qa-engineer**: coverage and edge cases (after a review round: targeted tests of the delta's files). BLOCK → step 8.
11. In parallel: **sophie-code-reviewer** (reads the pre-push report and the output delta, if any), then **theo-code-review-devil** when output or classification logic changes; **nathan-security-analyst** on the diff (against the bounds set in the spec) (+ **adrien-security-devil** if a BLOCK is disputed). BLOCK → step 8 (one correction round), recorded with `round <id> review --by <blockers>`: only they re-review, on the delta (`.claude/rules/agent-workflow.md` § State and Resume). After three code rounds on this story, stop and ask the human.
12. Package: `npm run package && npm run package:verify` (no agent; 0 `.map`, WASM and query assets, size below 20 MB). **alex-devops-engineer** only when dependencies, scripts, `esbuild.js`, `.vscodeignore` or a workflow changed; dependencies changed → **sam-dependency-auditor** first.
13. **leo-documentation-writer** if a public API, CLI command, MCP tool, setting or VS Code command changed.

## Delivery

14. `npm run build`, lint, typecheck, then `npm run aidd:prepush -- --report .claude/aidd-state/<id>/prepush.json` on the commit to push, E2E included: file-event or E2E code needs a green `e2e-os.yml` run on Linux for that commit (the script prints the push and run commands). `done <id> pr --artifact prepush=<report>` refuses anything else.
15. Push and open the PR in the same call: `git push -u origin <branch> && gh pr create --milestone <current milestone>`; the PR body contains the *User-facing check* evidence.
16. Wait for CI green; `done <id> ci` then reads the SonarCloud PR analysis itself (gate passed, no open issue). Fix root causes, never rerun. At most two fix pushes, then stop and report.
17. **eva-release-manager**: demo script and release notes.
18. **Ask the human → GATE-6 (demo).** After approval: `gh pr merge --rebase --delete-branch`.

Record gate decisions in marc-orchestrator memory; append each `MEMORY:` block returned by a read-only agent to its `.claude/agent-memory/<agent>/MEMORY.md` as soon as that agent hands back, not at the end of the loop (`.claude/rules/agent-workflow.md` § Agent Memory Scope).
