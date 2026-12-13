import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Checks the files `vsce ls` would package: only known top-level entries, no source maps,
// the extension icon, and the runtime WASM and Tree-sitter query assets.
// A Node script, not a shell one-liner: npm runs scripts with cmd.exe on Windows.
// Usage: node scripts/verify-package.mjs

const ICON = 'media/Graph-It-Live-Logo-256.png';

/**
 * Top-level files and folders the VSIX may contain. `.vscodeignore` only lists what to exclude, so a new local
 * folder (tool output, a scratch directory) would be packaged silently: this list catches it.
 * A new runtime file or folder at the repository root: add it here, in the same change.
 */
export const PACKAGED_ROOTS = [
  '.claude-plugin', 'changelog.md', 'dist', 'docs', 'LICENSE', 'media', 'node_modules', 'package.json',
  'plugins', 'README.md', 'schemas', 'SECURITY.md', 'THIRD_PARTY_NOTICES.md',
];

/** WASM files the runtime loads from dist/wasm/ (esbuild.js `wasmFiles`). */
export const REQUIRED_WASM = [
  'tree-sitter.wasm',
  'tree-sitter-typescript.wasm',
  'tree-sitter-tsx.wasm',
  'tree-sitter-python.wasm',
  'tree-sitter-rust.wasm',
  'tree-sitter-c_sharp.wasm',
  'tree-sitter-go.wasm',
  'tree-sitter-java.wasm',
  'sqljs.wasm',
];

/** dist/ paths of every required WASM file, of every query in resources/queries/ and of every bundled skill file. */
export function requiredAssets(root = path.resolve(import.meta.dirname, '..')) {
  const queries = readdirSync(path.join(root, 'resources', 'queries')).filter((file) => file.endsWith('.scm'));
  const skillsDir = path.join(root, 'plugins', 'graph-it-live', 'skills');
  const skills = readdirSync(skillsDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `dist/skills/${path.relative(skillsDir, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/')}`);
  return [
    ...REQUIRED_WASM.map((file) => `dist/wasm/${file}`),
    ...queries.map((file) => `dist/queries/${file}`),
    ...skills,
  ];
}

/** Returns one error message per failed check of the packaged file list. */
export function packageErrors(listing, assets = requiredAssets()) {
  const files = listing.split(/\r?\n/).map((line) => line.trim().replaceAll('\\', '/')).filter(Boolean);
  const errors = [];
  const unexpected = [...new Set(files.map((file) => file.split('/')[0]))].filter((root) => !PACKAGED_ROOTS.includes(root));
  if (unexpected.length > 0) {
    errors.push(`unexpected top-level entries in package: ${unexpected.join(', ')}. Exclude each in .vscodeignore, or, if the runtime needs it, add it to PACKAGED_ROOTS in scripts/verify-package.mjs`);
  }
  const maps = files.filter((file) => file.endsWith('.map'));
  if (maps.length > 0) errors.push(`.map files found in package: ${maps.join(', ')}`);
  if (!files.includes(ICON)) errors.push(`extension icon missing from package: ${ICON}`);
  const missing = assets.filter((asset) => !files.includes(asset));
  if (missing.length > 0) errors.push(`runtime assets missing from package: ${missing.join(', ')}`);
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  // The local vsce through this Node binary: no PATH lookup, no shell.
  const vsce = createRequire(import.meta.url).resolve('@vscode/vsce/vsce');
  const errors = packageErrors(execFileSync(process.execPath, [vsce, 'ls'], { encoding: 'utf8' }));
  for (const error of errors) console.error(`❌ ERROR: ${error}`);
  if (errors.length > 0) process.exit(1);
  console.log('✅ Only known top-level entries in package');
  console.log('✅ No .map files in package');
  console.log('✅ Extension icon in package');
  console.log('✅ WASM, query and skill assets in package');
}
