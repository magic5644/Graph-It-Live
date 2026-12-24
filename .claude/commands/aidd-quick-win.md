---
description: AIDD reduced loop for a trivial S story — short spec, implementation with tests, QA, review, PR, light GATE-6. Use only for one-layer stories with no new MCP tool and no architecture change. Otherwise use /aidd-feature.
argument-hint: <issue number or story>
disable-model-invocation: true
allowed-tools: Read, Write, Agent, Bash(graph-it *), Bash(npx vitest run *), Bash(npm run build), Bash(npm run aidd:prepush *), Bash(npm run aidd:signals *), Bash(npm run lint), Bash(npm run check:types), Bash(gh issue view *), Bash(git status), Bash(git diff *), Bash(node scripts/aidd-state.mjs *)
---

# /aidd-quick-win — Trivial story

Story: $ARGUMENTS

Eligible only when all hold, else `/aidd-feature` (once; it never routes back): size S confirmed by marc-orchestrator, one layer, no new MCP tool, no architecture change.

State: tier `quick-win` in `scripts/aidd-state.mjs`; resume with `status <id>`; exit 3 = stop and ask the human.

1. `branch` (`.claude/rules/aidd-delivery.md`).
2. `spec`: **paul-spec-writer**, one paragraph, a TypeScript interface if needed, hand-back checks.
3. `spec-review`: **julien-spec-devil**, contradictions only.
4. `implement` to `merge`: `.claude/rules/aidd-delivery.md`. GATE-6 is light: the human approves without a demo.

Untrusted input: **nathan-security-analyst** writes `cases.md` at `spec-review`, never skipped then.

Other changes of 1-2 files: `skip <id> spec,spec-review --reason "1-2 files"`, the main conversation implements it and runs the hand-back itself. Every later step still applies.
