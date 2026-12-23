---
paths:
  - "src/**/*.{ts,tsx,js,mjs}"
  - "tests/**/*.{ts,tsx,js,mjs}"
  - "esbuild.js"
  - "package*.json"
---

# SonarQube Quality Gate

After modifying first-party source, analyze every modified file with configured SonarQube tooling and editor diagnostics. Fix every new issue and re-run until none is left, or its suppression is justified.

Security focus:

- Treat paths derived from module specifiers, imports, MCP payloads, or user input as untrusted.
- Resolve the path and verify it stays inside the workspace root before file I/O (CWE-22).
- Never pass unsanitized source-derived input to filesystem APIs.

If SonarQube tooling is unavailable, say so and run the other checks. Never claim SonarQube passed.

## Duplication

SonarCloud fails above 3 % of copied new lines, tests included. Reuse the mocks, setups and fixtures of `tests/**` through helpers. Same-shape tests: one `it.each`. Measure: `npm run aidd:prepush -- --only duplication`.

## Every SonarCloud finding becomes a rule

The same fix adds a check to `scripts/aidd-prepush.mjs` if a script can see it, else one line here, and one line in the author agent's memory.

## Dependency Security

- After adding or updating dependencies, run `npm audit` and configured Snyk analysis when available.
- Fix findings introduced by change, rescan, and report unresolved findings.
- Never run automatic audit fixes blindly: they can introduce breaking upgrades.
