---
description: AIDD sprint close — retro (3 KEEP / 3 DROP / 3 TRY), GATE-7, memory consolidation, milestone check. Use once per sprint when the user asks to close it.
argument-hint: [milestone]
disable-model-invocation: true
allowed-tools: Read, Write, Agent, Bash(gh pr list *), Bash(gh issue list *), Bash(gh api *), Bash(git log *)
---

# /aidd-sprint-end — GATE-7

Milestone: $ARGUMENTS

Work merges story by story through PRs (`gh pr merge --rebase --delete-branch` after GATE-6). This command never merges or pushes to `main`.

## Sequence

1. Check the sprint is closed: no open PR for the milestone (`gh pr list --search "milestone:<name>" --state open`); report any open PR or issue instead of continuing.
2. **noa-retrospective-facilitator**:
   - Metrics from `node scripts/aidd-state.mjs report --since <previous retro date>` (rounds per gate, overrides, CI fixes, agent calls, duration, `blockedBy` from `round --by`, prompt words), never rebuilt by hand; then, from the round reasons, CI failures by cause and the defect classes each gate caught or let escape
   - One retro per milestone, not per story: per-story retros each added a rule and the workflow kept growing. Rank changes that remove a step or turn a recurring escape into a script check above new prose rules; the rule budget of noa-retrospective-facilitator applies (net prompt words reported, never growing)
   - 3 KEEP / 3 DROP / 3 TRY
   - Archive in `.claude/agent-memory/noa-retrospective-facilitator/retro-YYYY-MM-DD.md`
3. Present the retro to the human.
4. **Ask the human → GATE-7.**
5. After GATE-7:
   - Apply the approved rule changes (`.claude/rules/*.md` is versioned: branch `chore/` + PR).
   - Record the final sprint state in marc-orchestrator memory.
   - **noa-retrospective-facilitator**: consolidate every `.claude/agent-memory/<agent>/` into its `MEMORY.md` and compress any file above 150 lines, and promote every trap seen twice to a check or a knowledge file (§ Agent Memory Scope). Retro archives stay.
6. Release is separate: follow `.claude/rules/release.md`.
