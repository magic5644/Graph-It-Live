---
description: AIDD performance analysis — Ines analyzes complexity and caching and measures a baseline, then the gain is measured after the change. Use when the user asks whether a path, command or indexing step can be made faster or lighter.
argument-hint: <file, command or hot path>
allowed-tools: Read, Write, Agent, Bash(node scripts/aidd-state.mjs *)
hooks:
  PreToolUse:
    - matcher: "Agent"
      hooks:
        - type: command
          command: 'node "${CLAUDE_PROJECT_DIR}/scripts/aidd-hook.mjs" agent'
---

# /aidd-optimize — Performance analysis

Target: $ARGUMENTS

State: tier `optimize` in `scripts/aidd-state.mjs`; resume with `status <id>`; exit 3 = stop and ask the human.

## Sequence

1. Confirm the target (file, query, hot path, observed volume, cold or warm run).
2. **ines-performance-analyst**: complexity, bottlenecks, caching strategy, benchmark plan.
3. **ines-performance-analyst**: BEFORE baseline (measured, never estimated; corpora of `scripts/bench-corpora.json`, cold and warm).
4. Net gain likely → `plan` to GATE-PLAN (`.claude/rules/aidd-delivery.md`), then implementation as a separate item (`start <new id> quick-win|feature --parent <id>`) through `/aidd-quick-win` (isolated change) or `/aidd-feature` (structural or cross-layer); copy `plan.md` into its folder: same text, no second approval.
5. After implementation: **ines-performance-analyst** measures AFTER with the same command.
6. Final report: measured delta (ms, MB, req/s), regressions if any. "Iterate" allows one more change-and-measure round; then the human decides to merge or drop.

## Rule

No code change without a measured baseline.
