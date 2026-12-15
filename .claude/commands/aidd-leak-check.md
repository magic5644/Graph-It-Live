---
description: AIDD read-only memory leak audit — Ines checks caches, listeners, WASM instances and workers and returns CONFIRMED/SUSPECTED/NONE per component with evidence. Use when the user suspects a memory leak or growing memory in the extension, CLI, MCP server or workers.
argument-hint: [component or area]
allowed-tools: Read, Agent, Bash(node scripts/aidd-state.mjs *)
hooks:
  PreToolUse:
    - matcher: "Agent"
      hooks:
        - type: command
          command: 'node "${CLAUDE_PROJECT_DIR}/scripts/aidd-hook.mjs" agent'
---

# /aidd-leak-check — Memory audit

Scope: $ARGUMENTS (default: whole product)

State: tier `leak-check` in `scripts/aidd-state.mjs` — resume with `status <id>`, record every step, `round` on BLOCK; exit 3 = stop and ask the human (`.claude/rules/agent-workflow.md` § State and Resume).

## Sequence

1. **ines-performance-analyst** (leak audit):
   - Targets: caches (ReverseIndex, spider cache, symbol cache), webview listeners, WASM instances, workers, timers
   - Method: skill `memory-leak-audit`
   - Look for: unsubscribed listeners, closures holding references, Maps/Sets never purged, workers never terminated
   - Reproduce when possible (heap snapshot, `node --inspect`)
2. Report: verdict per component (CONFIRMED / SUSPECTED / NONE) with `file:line` evidence.
3. SUSPECTED only: one follow-up reproduction round, then report to the human. Confirmed leak → `/aidd-bugfix` (isolated fix) or `/aidd-feature` (structural fix).

## Rule

Read-only: no fix in this command.
