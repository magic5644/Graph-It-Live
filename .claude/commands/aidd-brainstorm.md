---
description: AIDD ideation before framing — explores a vague feature idea for Graph-It-Live and ends with a go/no-go and three options. No spec, no code. Use when the user has an unformed product idea and wants direction.
argument-hint: <idea>
allowed-tools: Read, Write, Agent
---

# /aidd-brainstorm — Ideation

Idea: $ARGUMENTS

## Sequence

1. **julie-requirements-analyst**: problem space — impacted actors, needs addressed, three phrasings of the value.
2. **julien-spec-devil** (its prompt starts `AD-HOC:` while another item is open): challenge the idea itself — why not do it, what already covers the need, scope-creep risk.
3. **ines-performance-analyst**: quick feasibility — fit with the layers, estimated WASM/performance impact.
4. The main conversation presents three options:
   - A: direct implementation (with estimate)
   - B: reduced version / MVP
   - C: do not implement (with reason)
5. **The human chooses.** Go → `/aidd-clarify` with the initial brief.

## Rule

No code, no spec. Output: go/no-go decision and initial brief.
