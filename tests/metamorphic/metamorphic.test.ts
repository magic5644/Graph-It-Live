import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizePath } from '@/shared/path';
import {
  INVARIANT_NAMES, INVARIANTS, type Scenario, canonicalGraph, cliReader, disposeWorkspaces,
  makeWorkspace, neutralityControl, permuteStems, readTree, readdirOrderDiffs,
} from './harness';
import { COMMENT_PREFIX } from './languages';
import { MUTANTS } from './mutants';

const root = normalizePath(path.resolve(__dirname, '../..'));
const cli = path.resolve(root, 'dist/graph-it.js');
const fixtures = path.resolve(root, 'tests/fixtures/metamorphic');
const read = cliReader(cli);

// First output line of each mutant, per mutant name (same shape in every language).
const FIRST_LINE: Record<string, RegExp> = {
  commentAsCode: /^neutrality import: \+15 -0: \+ /,
  readsFirstLinesOnly: /^neutrality import: \+0 -15: - /,
  dropsLateNames: /^order import: \+\d+ -\d+: \+ /,
  basenameKeyed: /^isolation import: \+\d+ -\d+: \+ \S+ -> zz_iso\//,
  neverReindexes: /^incremental vs full import: \+1 -1: \+ \S+m03\.\w+ -> \S+m04\.\w+, - \S+m03\.\w+ -> \S+m10\.\w+$/,
  keepsGhostEdges: /^roundtrip import: \+1 -0: \+ \S+m03\.\w+ -> \S+m10\.\w+$/,
  warmLosesLastEdge: /^cold vs warm import: \+0 -1: - /,
  leaksAcrossPrefix: /^duplication import: \+1 -0: \+ zzdup\/\S+ -> (?!zzdup)\S+$/,
};
// Measured on dist/graph-it.js: scanned files, nodes, edges, and K = max import line.
const MEASURED: Record<string, { scanned: number; nodes: number; edges: number; k: number }> = {
  typescript: { scanned: 15, nodes: 15, edges: 15, k: 1 },
  python: { scanned: 17, nodes: 17, edges: 15, k: 1 },
  rust: { scanned: 17, nodes: 17, edges: 15, k: 1 },
};

const distExists = fs.existsSync(cli);
const CASE = { timeout: 120_000 };

// In CI a missing build must fail (the CLI call throws), never skip silently.
describe.skipIf(!distExists && !process.env.CI)('metamorphic', () => {
  afterEach(disposeWorkspaces);

  describe.each(Object.keys(COMMENT_PREFIX))('%s', (language) => {
    const scenario = (): Scenario => ({
      read,
      files: readTree(path.resolve(fixtures, language, 'base')),
      edit: readTree(path.resolve(fixtures, language, 'edit')),
      comment: COMMENT_PREFIX[language],
    });

    describe.each(INVARIANT_NAMES)('%s', (name) => {
      it('holds on the real indexer', CASE, () => {
        expect(INVARIANTS[name](scenario())).toEqual([]);
      });

      for (const [mutant, decorate] of Object.entries(MUTANTS[name])) {
        it(`fails on ${mutant}: non-empty delta`, CASE, () => {
          const out = INVARIANTS[name]({ ...scenario(), read: decorate(read) });
          expect(out.length).toBeGreaterThan(0);
          console.info(`${language} ${mutant}: ${out[0].slice(0, 160)}`);
          expect(out[0]).toMatch(FIRST_LINE[mutant]);
        });
      }
    });

    it('neutrality control: uncommented NEUTRAL_TEXT makes an edge', CASE, () => {
      const edges = neutralityControl(read, scenario().files);
      expect(edges.length).toBeGreaterThanOrEqual(1);
      console.info(`${language} control: ${edges.join(' | ')}`);
    });

    it('fixture prints K, nodes and scanned files and matches the measured values', CASE, () => {
      const { files } = scenario();
      const json = read(makeWorkspace(files), 'cold').json;
      const k = Math.max(...json.edges.map((e) => e.line));
      const edgeCount = canonicalGraph(json).get('import')?.size;
      console.info(`${language} files=${files.size} scanned=${json.scannedFiles} nodes=${json.nodes.length} edges=${edgeCount} K=${k}`);
      expect({ scanned: json.scannedFiles, nodes: json.nodes.length, edges: edgeCount, k }).toEqual(MEASURED[language]);
      // The permutation must reorder the real readdir, on this filesystem.
      const permuted = permuteStems(files);
      const inverse = new Map([...permuted.map].map(([from, to]) => [to, from]));
      const diffs = readdirOrderDiffs(makeWorkspace(files), makeWorkspace(permuted.files), inverse);
      console.info(`${language} readdir order differs in ${diffs.length} folder(s): ${diffs.join(' ; ')}`);
      expect(diffs.length).toBeGreaterThan(0);
    });
  });
});
