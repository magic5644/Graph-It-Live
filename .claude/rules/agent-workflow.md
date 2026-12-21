---
paths:
  - ".agents/agents/**/*.md"
  - ".github/agents/**/*.md"
  - ".github/prompts/**/*.md"
  - ".claude/agents/**/*.md"
  - ".claude/commands/**/*.md"
  - ".claude/agent-memory/**/*.md"
  - ".claude/FRAMEWORK.md"
---

# AIDD Agent Workflow

Apply this file by explicit routing for AIDD orchestration tasks, even when no matched file is open.

## Orchestration

- The main conversation runs the `/aidd-*` commands, invokes agents and holds human gates. marc-orchestrator classifies and routes only; agents never spawn agents.
- Run the `/aidd-*` commands from an `opus` session: the main conversation holds the gates, arbitrates the devils and judges `defer`, so it never runs on a smaller model than the agents it invokes.
- Every agent sets `model` explicitly: `opus` for architecture, security and root cause; `sonnet` for specs, implementation and reviews; `haiku` for checklists.
- The orchestrator keeps that model when it invokes the agent. It never overrides upward (eva-release-manager stays `haiku`; noa-retrospective-facilitator is `sonnet` because its process changes feed the rules); one exception upward: lucas-analyzer-developer runs on `opus` for an L story in `src/analyzer/` (as marc-orchestrator's classification states) and for any work that touches untrusted input or adds a guard, a cap or an algorithm; it stays on `sonnet` for a targeted fix or a test conversion with a precise spec (sec127: a `sonnet` guard change came back with 4 QA blocks, the `opus` binder work with none). It overrides downward only for a review or re-check (nathan-security-analyst on a diff → `sonnet`).

## Mode Boundary

- Plan mode produces analysis, requirements, ADRs, and specifications only. No code changes.
- Implementation starts only after explicit implementation request and required human gate.
- Never cross GATE-0, GATE-4, GATE-5, GATE-6, or GATE-7 without explicit human approval.

## Output Contract

- Agent outputs are compact structured data, not narrative dumps.
- Use TOON for graphs above 50 nodes and preserve schema/key meanings.
- Reviews use one item per line: `path:line: PASS|BLOCK: <finding>. Fix: <required action>`.
- Final review verdict is explicit `APPROVED` or `CHANGES_REQUIRED`.

## Context Compression

- Handoffs contain exactly: CONTEXT, PHASE, BLOCKERS, PRIOR OUTPUTS (maximum two lines), ACTION (maximum 800 characters); `handoff` refuses more.
- Never paste complete prior-agent output into next prompt.
- Compress large reports before handoff.
- Generate workspace architecture snapshot once per feature, then reuse it.

## Rounds and Token Budget

- Each correction round goes to a fresh agent with a five-line handoff (CONTEXT, PHASE, BLOCKERS, PRIOR OUTPUTS, ACTION; the item, owned files, criteria, test commands and branch state go inside them). Never resume a finished agent with a new round: it reloads its whole history, so every round costs more than the last.
- Resume a running agent only for a short clarification.
- Hand-back checks, the one list (the spec's `## Hand-back checks` keeps those that apply; the first handoff cites it by path): tests with the code, black-box failure cases, A/B benchmark `scripts/bench-e2e.mjs` on every touched language corpus, visual outputs opened at ≥ 50 units, corrupt or truncated cache input, a complexity probe per new loop over input (one key repeated many times, deep nesting; work count or time ratio ≤ ~2x when the input doubles), Sonar. The developer passes them before handing back.
- A change to analyzer output for a language with a QA corpus: the developer runs the CLI on a fresh clone of each corpus before handing back (never a local copy: the orchestrator's handoff states the expected file count per corpus, and a different count means a stale copy, so the run is redone), and the handoff gives the counts of projects or units, `partial` facts and warnings. An unexplained rise blocks the move to checks. This does not replace QA.
- The orchestrator makes one- or two-file fixes itself. Reviews and mechanical fixes use a smaller model.

## Devil Escalation

- Devil verdict is explicit `PASS` or `BLOCK`, with evidence and required correction.
- Route `BLOCK` back to challenged agent.
- Maximum two devil↔agent correction rounds; persistent disagreement is arbitrated by the main conversation or escalated to the human.
- Never arbitrate away layer isolation violation, demonstrated security bypass, or touched-file coverage below 80%.
- A heuristic-accuracy finding (a false positive or negative) on an item whose spec meets its `## Definition of Done` thresholds is not a round: open an issue, then `defer <id> --issue <n> --reason <text>`. Never deferred, whatever the thresholds: security, complexity, layers, coverage, regression against `main` (`defer` refuses them, exit 3).

## Loop Bounds

- Every return to a developer or spec writer is one correction round, whatever gate raised it (deterministic check, QA, review, security, devil).
- At most two rounds per gate. Per story or bug, three design rounds (spec, stories, design reviews and their gates, before implement) and three code rounds (implement onwards), counted apart so spec work never leaves the code without a round. Next failure: stop, report state, open BLOCKs and options to the human.
- CI or SonarCloud failures on a PR: at most two fix pushes, then stop and report.
- An item changes tier at most once (`/aidd-quick-win` ↔ `/aidd-feature`, `/aidd-bug-hunt` ↔ `/aidd-bugfix`, `/aidd-bugfix` → `/aidd-feature`, diagnostic → delivery). A second change goes to the human.
- Diagnostics (`/aidd-bug-hunt`, `/aidd-leak-check`, `/aidd-optimize`) get one follow-up investigation or iteration, then the human decides.
- Never lower a bound to finish faster or raise it to keep going; report instead.

## State and Resume

- `scripts/aidd-state.mjs` holds each item's state in `.claude/aidd-state/<id>.json` (local, written atomically): tier, step order, done and skipped steps, correction rounds, human gate decisions, artifacts, last handoff per agent, running step. It enforces step order and the loop bounds above; exit code 3 = stop and ask the human.
- Start of any stateful command: `node scripts/aidd-state.mjs status <id>`. If the item exists, resume at `next`; an `interrupted` step is rerun with a fresh agent after checking the branch with `git status`. Otherwise `start <id> <tier> [--parent <epic id>]`. `status` without id lists open items after a stop or crash.
- Per step: `begin <id> <step> <agent>` before invoking the agent (once per agent when several run the same step in parallel, such as the reviews), `done <id> <step> [--artifact k=path]` (or `skip <id> <step> --reason`) after it; human gates only through `gate <id> GATE-n approve|reject`. A change prints one line; `status <id>` prints the whole state.
- A step recorded done by mistake: `undo <id> <step>` reopens it and every later step, gate decisions included, without counting a round. An item superseded or split: `close <id> --reason <text>`.
- `done <id> checks` and `done <id> pr` need `--artifact prepush=<report>` from `npm run aidd:prepush` (`scripts/aidd-prepush.mjs`), green, for HEAD, with every check; a green hand-back report whose `head` is still HEAD is that report (never rerun the checks on an unchanged HEAD) (`complexity` runs the probe only when `src/analyzer/**` changes). Developers hand back with `npm run aidd:prepush -- --handback --report .claude/aidd-state/<id>/handback.json` (every check on the uncommitted tree, local E2E suites); `done <id> implement` refuses a missing, failed or stale report. A fix round after a report whose `e2e` passed (Sonar, lint or refactor fixes, no change to what a suite drives) reruns with `--skip e2e=<reason>`: the PR CI runs the E2E suites. `done <id> ci` refuses while SonarCloud reports an open issue or a failed gate on the PR (local Sonar misses some of its rules), and records `ciCommits`, the commits pushed after the PR opened, counted from git.
- A BLOCK is `round <id> <step> --reason <text>`, `<step>` being the step whose check, review or devil blocked (`review`, not `implement`): it rewinds to the step to redo, printed as `redo from`, and counts against the bounds. Tier changes go through `retier`; extra rounds only through a human `override`.
- A review BLOCK names its blockers and their reviews: `round <id> review --by sophie,nathan --blocks sophie=<review> --blocks nathan=<review> --reason <text>` (reviews saved under `.claude/aidd-state/<id>/`) records their `path:line: BLOCK` lines and the reviewed HEAD (`rerun.reviewBase` in `status`). After the fix, only they re-review `git diff <reviewBase>..HEAD`; `done <id> review` needs `--artifact rereview-<agent>=<report>` per blocker (`DIFF: <reviewBase>..<HEAD>` first, a `PASS` per BLOCK; the script prints the format). Nathan re-reviews anyway when the delta touches untrusted input (`src/mcp/**`, `src/cli/**`, `src/shared/**`, file readers and parsers in `src/analyzer/**`) or adds a loop over input. QA reruns the targeted tests of the delta's files; the pre-push report stays complete. A round without `--by` sends every reviewer back to the whole change.
- Hooks in the stateful commands' frontmatter enforce it (`scripts/aidd-hook.mjs`): an AIDD agent call is blocked unless its step was started with `begin`; `gh pr merge` is blocked unless the item recording the current branch has GATE-6 approved. A local SessionStart hook (`aidd-hook.mjs session`) lists open items.
- State passed between agents = artifacts (spec, ADR, report paths) plus the five-field handoff stored with `handoff <id> <agent> <file>`; the next agent gets the handoff and artifact paths, never a previous agent's raw output.

## Agent Memory Scope

Three scopes, from private to shared:

- Agent memory, `.claude/agent-memory/<agent>/` (local, git-ignored): working notes of one agent on this checkout. The only place a private corpus, customer or codebase may be named.
- Project knowledge, `.claude/knowledge/project.md` (versioned, public): Graph-It-Live facts and traps (a file, class, grammar quirk, CLI or MCP contract) that more than one agent needs.
- Method knowledge, `.claude/knowledge/method.md` (versioned, public, project-agnostic): spec, review and security pitfalls that hold in any codebase, so the harness carries them to another repository unchanged.
- paul-spec-writer, julien-spec-devil and nathan-security-analyst read both knowledge files at start; a handoff to another agent cites the relevant section instead of copying it.
- A trap seen twice leaves memory: a test, lint rule or script when it can be checked, otherwise a knowledge bullet (method if it names nothing of this project, project otherwise), rewritten without private names, issue numbers or dates. `npm run aidd:prepush` refuses a changed file or commit message holding a name of the local `.claude/private-denylist.txt`.

- Each agent uses only `.claude/agent-memory/<agent-name>/MEMORY.md`, not sprint or history files. Write-capable agents load it through `memory: project`; read-only agents read it and return a `MEMORY:` block that the main conversation appends as soon as the agent hands back, never batched for the end: a context summary or a pause loses blocks held back. Before a pause or a session end, check every agent of the session has its block.
- At task end, add 3–6 factual bullets: durable decision, verified pattern, or recurring trap. Never activity logs. Keep each file under 150 lines.
- marc-orchestrator stores gate decisions and arbitration only, not every micro-decision.
- Handoff references relevant memory file rather than copying its contents.
