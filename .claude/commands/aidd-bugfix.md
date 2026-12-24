---
description: AIDD bug loop without design phase — reproduce, fix with a regression test, QA, review, security, PR, light GATE-6. Use for a confirmed, reproducible bug with known scope. For a suspected bug use /aidd-bug-hunt; for a systemic cross-layer issue use /aidd-feature.
argument-hint: <issue number or bug description>
disable-model-invocation: true
allowed-tools: Read, Write, Agent, Bash(graph-it *), Bash(npx vitest run *), Bash(npm run build), Bash(npm run aidd:prepush *), Bash(npm run aidd:signals *), Bash(npm run lint), Bash(npm run check:types), Bash(gh issue view *), Bash(git status), Bash(git diff *), Bash(node scripts/aidd-state.mjs *)
---

# /aidd-bugfix — Bug loop

Bug: $ARGUMENTS

State: tier `bugfix` in `scripts/aidd-state.mjs`; resume with `status <id>`; exit 3 = stop and ask the human.

1. `diagnose` (main conversation):
   - Not reproduced yet: `/aidd-bug-hunt` first, unless the bug already came from it; then ask the human.
   - Reproduce: exact steps, error message, `file:line`.
   - Find every caller of the faulty function (`graph-it path-in`, `graph-it trace`) and fix the root cause once, in shared code.
   - Compare the surfaces that answer the same question (CLI, MCP, VS Code; impact and call graph): a wrong answer on one is often wrong on its twin.
   - Untrusted input: **nathan-security-analyst** writes `cases.md`.
   - Name the layer. Systemic: `/aidd-feature` (the one tier change).
2. `branch` to `merge`: `.claude/rules/aidd-delivery.md`, with these additions:
   - The test that reproduces the bug ships with the fix, and fails without it.
   - Windows cases when the fix touches paths, Sets or Maps; black-box failure cases when the bug is user-facing.
