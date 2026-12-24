---
paths:
  - ".claude/agents/**/*.md"
  - ".claude/commands/**/*.md"
  - ".claude/agent-memory/**/*.md"
  - ".claude/FRAMEWORK.md"
---

# AIDD Agent Workflow

Apply this file by explicit routing for AIDD orchestration tasks, even when no matched file is open. The steps from code to merge are in `.claude/rules/aidd-delivery.md`.

## Orchestration

- The main conversation runs the `/aidd-*` commands, invokes agents, holds human gates and arbitrates. Run it on `opus`. marc-orchestrator classifies and routes only; agents never spawn agents.
- One item per session, and a new session or `/clear` between items: the main conversation cost three times what all the agents together did, most of it a long context resent at every call. The project compacts it at 200k tokens (`autoCompactWindow` in `.claude/settings.json`).
- Send independent calls in one message, and chain a state command to the command that proves it.
- Every agent sets `model` and `effort`: `opus` for architecture, security and root cause; `sonnet` for specs, implementation and reviews; `haiku` for checklists. The aliases follow new model versions, whose default effort may differ, so the effort is never left out. After a new version, compare its items with the previous ones (`aidd-state.mjs report --since <date>`: rounds, duration, agent calls) before changing a model or an effort.
- Never override a model upward, except lucas-analyzer-developer on `opus` for an L story in `src/analyzer/` and for work that adds a guard, a cap or an algorithm or touches untrusted input. Downward only for a review or re-check (nathan-security-analyst on a diff: `sonnet`).

## Mode Boundary

- Plan mode produces analysis, requirements, ADRs, and specifications only. No code changes.
- Implementation starts only after explicit implementation request and required human gate.
- Never cross GATE-0, GATE-4, GATE-5, GATE-6, or GATE-7 without explicit human approval.

## Output Contract

- Agent outputs are compact structured data, not narrative. TOON for graphs above 50 nodes.
- Reviews and QA use one item per line: `path:line: PASS|BLOCK|NOTE: <finding>. Fix: <required action>`, under a first line `HEAD: <sha>` and above a last line `VERDICT: APPROVED|CHANGES_REQUIRED` (QA: `PASS|BLOCK`). The state script reads these lines.

## Rounds and Handoffs

- A handoff contains exactly CONTEXT, PHASE, BLOCKERS, PRIOR OUTPUTS (at most two lines), ACTION (at most 800 characters); `handoff` refuses more. It cites artifacts by path and never pastes a previous agent's output.
- Each correction round goes to a fresh agent with such a handoff. Never resume a finished agent with a new round: it reloads its whole history. Resume a running agent only for a short clarification.
- Split an L story into one developer call per spec section: in past runs a quarter of the developer calls, those past 200 tool calls, made two thirds of the cost.
- The orchestrator makes one- or two-file fixes itself.
- Hand-back checks, the one list (the spec's `## Hand-back checks` keeps those that apply; the first handoff cites it by path): tests with the code, black-box failure cases, A/B benchmark `scripts/bench-e2e.mjs` on every touched language corpus, visual outputs opened at ≥ 50 units, corrupt or truncated cache input, a complexity probe per new loop over input (one key repeated many times, deep nesting; work count or time ratio ≤ ~2x when the input doubles), Sonar, duplication.
- A change to analyzer output for a language with a QA corpus: the developer runs the CLI on a fresh clone of each corpus before handing back (the handoff states the expected file count; a different count means a stale copy) and gives the counts of projects or units, `partial` facts and warnings. An unexplained rise blocks the move to checks. This does not replace QA.

## Blocking Bar

- BLOCK only: a regression against `main`; a case of `cases.md`, the spec or the issue not met or not tested; a defect of MEDIUM risk or more that the change introduces; a changed branch without its test; a broken `AGENTS.md` rule or user contract.
- Everything else is a NOTE, a defect `main` already has included. Notes start no round: the main conversation lists them at GATE-6 and the human decides (fix here, issue, or nothing).
- After a BLOCK, fix the family, not the line: list the sibling inputs and callers of the same cause, add them to `cases.md`, and test each. For persisted data, one test compares the answer before save and after load.

## Devil Escalation

- Devil verdict is explicit `PASS` or `BLOCK`, with evidence and required correction. `BLOCK` goes back to the challenged agent; after two rounds the main conversation arbitrates or asks the human.
- Never arbitrate away layer isolation violation, demonstrated security bypass, or touched-file coverage below 80%.
- A heuristic-accuracy finding (a false positive or negative) on an item whose spec meets its `## Definition of Done` thresholds is not a round: open an issue, then `defer <id> --issue <n> --reason <text>`. Never deferred, whatever the thresholds: security, complexity, layers, coverage, regression against `main` (`defer` refuses them, exit 3).

## Loop Bounds

- Every return to a developer or spec writer is one correction round, whatever gate raised it (deterministic check, QA, review, security, devil).
- At most two rounds per gate. Per story or bug, three design rounds (spec, stories, design reviews and their gates, before implement) and three code rounds (implement onwards), counted apart. Next failure: stop, report state, open BLOCKs and options to the human.
- CI or SonarCloud failures on a PR: at most two fix pushes, then stop and report.
- An item changes tier at most once (`/aidd-quick-win` ↔ `/aidd-feature`, `/aidd-bug-hunt` ↔ `/aidd-bugfix`, `/aidd-bugfix` → `/aidd-feature`, diagnostic → delivery). A second change goes to the human.
- Diagnostics (`/aidd-bug-hunt`, `/aidd-leak-check`, `/aidd-optimize`) get one follow-up investigation or iteration, then the human decides.
- Never lower a bound to finish faster or raise it to keep going: `override` is the human's, and needs `--reason`.

## On-demand Tiers

Start them on a signal:

| Tier | Signal | When |
|---|---|---|
| `/aidd-optimize` (cost budget) | L story in `src/analyzer/` (about 1000 added lines); indexing, cache or WASM loading | before GATE-5, in the spec |
| `/aidd-adr` | a persisted format or its version, an identity key, a layer rule changes | before GATE-5 |
| `/aidd-leak-check` | a new worker, timer, watcher or long-lived listener | before GATE-6, and at a release |
| `/aidd-bug-hunt` | a bug nobody reproduced; a second failed fix of one bug | before `/aidd-bugfix` |
| `/aidd-opportunities` (Iris), `/aidd-competitive-scan` (Diane) | a minor release is published | before the next milestone is filled |

`npm run aidd:signals [-- --base <ref>]` reads the first three from the diff (`--base <last tag>` at a release).

## State and Resume

- `scripts/aidd-state.mjs` holds each item's state in `.claude/aidd-state/<id>.json` (local): tier, steps, correction rounds, gate decisions, artifacts, handoffs, running step. It enforces step order, evidence and the loop bounds above; exit code 3 = stop and ask the human.
- Start of any stateful command: `node scripts/aidd-state.mjs status <id>`. If the item exists, resume at `next`; an `interrupted` step is rerun with a fresh agent after checking the branch with `git status`. Otherwise `start <id> <tier> [--parent <epic id>]`. `status` without id lists open items.
- `done <id> <step> --artifact k=path` completes a step, `skip <id> <step>[,<step>] --reason` skips optional ones, `gate <id> GATE-n approve|reject` records a human decision, `undo <id> <step>` reopens a step recorded by mistake, `close <id> --reason` ends a superseded item, `retier` changes tier.
- A fix round after a report whose `e2e` passed (Sonar, lint or refactor fixes, no change to what a suite drives) reruns with `--skip e2e=runs-on-the-PR-CI`.
- A BLOCK is `round <id> <step> --reason <text>`, `<step>` being the step whose check, review or devil blocked: it rewinds to the step printed as `redo from`. At `review` it names the blockers and their saved reports: `--by sophie,nathan --blocks sophie=<report> --blocks nathan=<report>`. Only they re-review `git diff <reviewBase>..HEAD`, and `done <id> review` then needs `--artifact rereview-<agent>=<report>` per blocker (the script prints the format). Nathan re-reviews anyway when the delta touches untrusted input or adds a loop over input. QA reruns the tests of the delta's files.
- Hooks in `.claude/settings.json` (`scripts/aidd-hook.mjs`) apply to every session. Calling an AIDD agent begins its step when one open item waits for it, and is blocked when the step is out of order; `begin <id> <step> <agent>` settles which item when two are ready; a prompt starting `AD-HOC:` is work outside an item. A merge of more than two source files needs an item with GATE-6 approved.

## Agent Memory Scope

A memory exists to change what the agent does on its next task. Three scopes, from private to shared:

- Agent memory, `.claude/agent-memory/<agent>/` (local, git-ignored): working notes of one agent. The only place a private corpus, customer or codebase may be named.
- Project knowledge, `.claude/knowledge/project.md` (versioned, public): Graph-It-Live facts and traps that more than one agent needs.
- Method knowledge, `.claude/knowledge/method.md` (versioned, public, project-agnostic): spec, review and security pitfalls that hold in any codebase.

Writing:

- At task end, at most three bullets, only facts that would have saved time today: a trap, a command that works, a false positive, a surprising tool behaviour. Nothing learned: write nothing. Never an activity log, a verdict, a run's numbers or what the code already says.
- File a bullet under its topic, never under a ticket or a date, and merge it into the bullet it extends. A fact that contradicts a bullet replaces it.
- `MEMORY.md` loads at every start: at most 150 lines and 16 KB. Rare detail goes to a topic file (8 KB at most), linked with when to open it. 64 KB per agent.
- `npm run aidd:memory` checks this; the hook runs it after each memory edit and at session start. Over budget: merge and cut, never raise the limit. `npm run aidd:memory -- usage` lists the topic files nobody opened: read each, keep a fact that still holds in `MEMORY.md`, delete the file.
- A trap seen twice leaves memory: a test, lint rule or script when it can be checked, otherwise a knowledge bullet, rewritten without private names, issue numbers or dates (`npm run aidd:prepush` refuses names of the local `.claude/private-denylist.txt`).
- Write-capable agents load their memory through `memory: project`. Read-only agents read it and return a `MEMORY:` block, which the main conversation files at once: a context summary or a pause loses blocks held back.
- paul-spec-writer, julien-spec-devil and nathan-security-analyst read both knowledge files at start; a handoff to another agent cites the relevant section.
