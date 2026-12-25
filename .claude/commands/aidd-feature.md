---
description: AIDD full feature loop for one story — plan, GATE-PLAN, spec, GATE-5, implementation with tests, QA, review, security, package, PR, demo, GATE-6. Use for M/L stories, cross-layer work, a new MCP tool or an architecture change. Not for S one-layer stories (/aidd-quick-win) or bugs (/aidd-bugfix).
argument-hint: <issue number or story>
disable-model-invocation: true
allowed-tools: Read, Write, Agent, Bash(graph-it *), Bash(npx vitest run *), Bash(npm run build), Bash(npm run aidd:prepush *), Bash(npm run aidd:signals *), Bash(npm run lint), Bash(npm run check:types), Bash(gh issue view *), Bash(git status), Bash(git diff *), Bash(node scripts/aidd-state.mjs *)
---

# /aidd-feature — Feature loop

Story: $ARGUMENTS

State: tier `feature` in `scripts/aidd-state.mjs`; resume with `status <id>`; exit 3 = stop and ask the human. The main conversation orchestrates and holds the gates under `.claude/rules/agent-workflow.md`. Announce the estimated cost before each heavy agent.

## Plan and spec

1. `classify`: **marc-orchestrator** gives size, layers, add-on specialists. S, one layer, no new MCP tool, no architecture change: `/aidd-quick-win` instead, unless the story came from it.
2. Run `graph-it architecture --format toon` once; point later agents to the result. Then `plan` to GATE-PLAN: `.claude/rules/aidd-delivery.md`.
3. `spec`, when the approved plan is not enough (else `skip <id> spec,spec-review`, which drops GATE-5): **paul-spec-writer** details it, never repeats it: interfaces, estimate and `## Hand-back checks`, after the specialists the story needs:
   - **clara-frontend-architect** when `package.json` `contributes` or a webview panel changes;
   - **antoine-system-architect** then **marine-architecture-devil** when a persisted format, an identity key or a layer rule changes (an ADR or its addendum, as in `/aidd-adr`);
   - **ines-performance-analyst** when the story is L in `src/analyzer/` (about 1000 added lines or more), or touches indexing, cache or WASM loading: the cost budget of `/aidd-optimize`, written into the spec (each new loop over input, its expected work, the probe that proves it).
4. `spec-review`: **julien-spec-devil**, PASS or BLOCK. In the same step **nathan-security-analyst** when the story changes a verdict, reads workspace files or adds untrusted input, to write `cases.md` and `cases.mjs`; the spec names one work bound per input class (file count, items, nesting depth, work per file) with its test; the later review checks the code keeps them and designs no new one. In an analyzer story, every rule that can conclude "no consumer" lists the call forms that never write the name (C#: extension methods, `using static`, foreach/await/using, operators, indexers, constructors, attribute shorthand), each with a test. The main conversation makes a second round of fixes, not a new Paul.
5. **Ask the human: GATE-5.**

## Code, to GATE-6

6. `branch` to `review`: `.claude/rules/aidd-delivery.md`. Developers of independent layers run in parallel. Optional for an M/L story, `acceptance` before `implement`: a developer who is not the implementer writes the spec's `## Tests`, all failing (`done` prints the report command); the implementer keeps them unless `--artifact deviation=<file>` says why. Otherwise `skip` it.
7. At `checks`, `npm run aidd:signals` names an on-demand tier the diff calls for (`/aidd-leak-check`, `/aidd-optimize`, `/aidd-adr`): run it, or tell the human at GATE-6 why not.
8. `package`: `npm run package && npm run package:verify`. **alex-devops-engineer** only when dependencies, scripts, `esbuild.js`, `.vscodeignore` or a workflow changed, after **sam-dependency-auditor** when dependencies did.
9. `docs`: **leo-documentation-writer** when a public API, CLI command, MCP tool, setting or VS Code command changed.
10. `pr` and `ci`: `.claude/rules/aidd-delivery.md`; the PR body holds the *User-facing check* evidence.
11. `demo`: **eva-release-manager** prepares the demo script and release notes. **Ask the human: GATE-6**, then `merge`.
