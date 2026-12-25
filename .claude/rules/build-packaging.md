---
paths:
  - "esbuild.js"
  - "package.json"
  - "package-lock.json"
  - ".vscodeignore"
  - "scripts/**/*"
  - ".github/workflows/**/*.{yml,yaml}"
---

# Build, Dependencies, and Packaging

- `esbuild.js` builds extension, CLI, MCP, workers, and two webviews; verify every target after build changes.
- WASM and Tree-sitter query files are copied assets, not normal bundled JavaScript. Keep required files in `dist/wasm/` and `dist/queries/`.
- The VSIX may contain only the top-level entries listed in `PACKAGED_ROOTS` (`scripts/verify-package.mjs`); `package:verify` fails on any other. A change that adds a runtime file or folder at the repository root adds it to `PACKAGED_ROOTS` in the same change; a local tool folder goes in `.vscodeignore` instead.
- Production VSIX must contain zero `.map` files. `.vscodeignore` excludes `**/*.map`, again after any inclusion rule, avoids broad `node_modules` re-inclusions, and includes only runtime-required files.
- Bundle pure JS/TS dependencies unless runtime architecture explicitly requires externalization. Add no dependency when standard library or installed package suffices.

## Mandatory Verification Workflow

After build config or dependency changes:

1. Run `npm run build -- --production`.
2. Run `npm run package`.
3. Run `npm run package:verify`; direct `npx vsce ls | grep "\.map$"` must return empty.
4. Inspect package size and investigate unexpected growth or size above 20 MB.
5. Inspect `npx vsce ls` for all required `.wasm` and `.scm` assets.
6. After runtime asset changes, install generated VSIX and verify extension activation.

If a step fails: stop commit/release, fix the exclusion or copy rules, repackage, and repeat verification.
