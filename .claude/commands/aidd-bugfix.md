---
description: AIDD bug loop — cause, plan, GATE-PLAN, fix with a regression test, QA, review, security, PR, light GATE-6. Use for a confirmed, reproducible bug with known scope. For a suspected bug use /aidd-bug-hunt; for a systemic cross-layer issue use /aidd-feature.
argument-hint: <issue number or bug description>
disable-model-invocation: true
allowed-tools: Read, Write, Agent, Bash(graph-it *), Bash(npx vitest run *), Bash(npm run build), Bash(npm run aidd:prepush *), Bash(npm run aidd:signals *), Bash(npm run lint), Bash(npm run check:types), Bash(gh issue view *), Bash(git status), Bash(git diff *), Bash(node scripts/aidd-state.mjs *)
---

# /aidd-bugfix — Bug loop

Bug: $ARGUMENTS

State: tier `bugfix` in `scripts/aidd-state.mjs`; resume with `status <id>`; exit 3 = stop and ask the human.

1. `diagnose`: **diego-bug-investigator** gives the cause, or the `/aidd-bug-hunt` report does; the plan takes it as is:
   - Not reproduced yet: `/aidd-bug-hunt` first, unless the bug already came from it; then ask the human.
   - Every caller of the faulty function (`graph-it path-in`, `graph-it trace`): one fix, in shared code.
   - Compare the surfaces that answer the same question (CLI, MCP, VS Code; impact and call graph).
   - Verdict or untrusted input: **nathan-security-analyst** writes `cases.md` and `cases.mjs`.
   - Name the layer. Systemic: `/aidd-feature` (the one tier change).
2. `branch` to `merge`: `.claude/rules/aidd-delivery.md`, with these additions:
   - The test that reproduces the bug ships with the fix, and fails without it.
   - Windows cases when the fix touches paths, Sets or Maps; black-box failure cases when the bug is user-facing.
