/**
 * Package verification tests
 *
 * scripts/verify-package.mjs checks the `vsce ls` listing: only known top-level entries, no source maps,
 * the extension icon still packaged although media/ is excluded, and the
 * runtime WASM and query assets.
 */

import { describe, expect, it } from 'vitest';
import { packageErrors, PACKAGED_ROOTS, REQUIRED_WASM, requiredAssets } from '../../scripts/verify-package.mjs';

const ICON = 'media/Graph-It-Live-Logo-256.png';
const ASSETS = ['dist/wasm/tree-sitter-tsx.wasm', 'dist/queries/tsx.scm'];

describe('packageErrors', () => {
  it('accepts a listing with the icon, the assets and no source maps', () => {
    expect(packageErrors(['package.json', 'dist/extension.js', ICON, ...ASSETS, ''].join('\n'), ASSETS)).toEqual([]);
  });

  it('accepts Windows separators and line endings', () => {
    expect(packageErrors(['dist\\extension.js', String.raw`media\Graph-It-Live-Logo-256.png`, String.raw`dist\wasm\tree-sitter-tsx.wasm`, String.raw`dist\queries\tsx.scm`].join('\r\n'), ASSETS)).toEqual([]);
  });

  it('accepts a file under every allowed top-level entry', () => {
    expect(packageErrors([ICON, ...ASSETS, ...PACKAGED_ROOTS.map((root) => `${root}/x`)].join('\n'), ASSETS)).toEqual([]);
  });

  it('reports every top-level entry outside the allowed list once, and says where to add or exclude it', () => {
    const errors = packageErrors(['dist/extension.js', ICON, ...ASSETS, '.archify/run/index.html', '.archify/run/a.svg', 'site/index.html'].join('\n'), ASSETS);
    expect(errors).toEqual([
      'unexpected top-level entries in package: .archify, site. Exclude each in .vscodeignore, or, if the runtime needs it, add it to PACKAGED_ROOTS in scripts/verify-package.mjs',
    ]);
  });

  it('reports a missing icon, every source map and every missing asset', () => {
    expect(packageErrors(['dist/extension.js', 'dist/extension.js.map', 'dist/mcpServer.mjs.map', 'dist/queries/tsx.scm'].join('\n'), ASSETS)).toEqual([
      '.map files found in package: dist/extension.js.map, dist/mcpServer.mjs.map',
      `extension icon missing from package: ${ICON}`,
      'runtime assets missing from package: dist/wasm/tree-sitter-tsx.wasm',
    ]);
  });
});

describe('requiredAssets', () => {
  it('lists every grammar, the tsx one included, and every query of resources/queries', () => {
    const assets = requiredAssets();
    expect(REQUIRED_WASM).toContain('tree-sitter-tsx.wasm');
    expect(assets).toEqual(expect.arrayContaining([
      'dist/wasm/tree-sitter-tsx.wasm',
      'dist/wasm/tree-sitter-typescript.wasm',
      'dist/wasm/sqljs.wasm',
      'dist/queries/typescript.scm',
      'dist/queries/tsx.scm',
      'dist/queries/python.scm',
    ]));
  });

  it('lists every bundled skill file under dist/skills, references included (#837)', () => {
    const skills = requiredAssets().filter((asset) => asset.startsWith('dist/skills/'));
    expect(skills).toEqual(expect.arrayContaining([
      'dist/skills/pr-review/SKILL.md',
      'dist/skills/pr-review/references/github-actions-gate.md',
      'dist/skills/graph-it-live/references/commands.md',
    ]));
    expect(skills.filter((asset) => asset.endsWith('/SKILL.md'))).toHaveLength(5);
  });
});
