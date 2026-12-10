import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  executeCrawlDependencyGraph: vi.fn(),
}));

vi.mock('../../src/mcp/tools', () => ({
  executeCrawlDependencyGraph: mocks.executeCrawlDependencyGraph,
}));

import { run } from '../../src/cli/commands/cycles.js';
import { workerState } from '../../src/mcp/shared/state';

/** A real workspace holding the target files: the command refuses a missing file. */
function tempWorkspace(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cli-target-')));
  for (const file of ['src/index.ts', 'src/impl/one.ts']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), '');
  }
  return root;
}

describe('cycles command', () => {
  beforeEach(() => {
    mocks.executeCrawlDependencyGraph.mockReset();
  });

  it('returns confirmed cycles that include the target file', async () => {
    const workspaceRoot = tempWorkspace();
    const target = path.resolve(workspaceRoot, 'src/index.ts');
    const fileB = path.resolve(workspaceRoot, 'src/b.ts');

    mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({
      circularDependencies: [
        [target, fileB, target],
        [fileB, target],
      ],
      cycleKinds: ['runtime', 'type-only'],
    });

    const runtime = {
      workspaceRoot,
      ensureIndexed: vi.fn().mockResolvedValue(undefined),
    };

    const output = await run(['src/index.ts'], runtime as never, 'json');
    const parsed = JSON.parse(output) as {
      cycleCount: number;
      confirmedCycles: string[][];
      cycleKinds: string[];
      typeOnlyCycleCount: number;
    };

    expect(parsed.cycleCount).toBe(2);
    expect(parsed.cycleKinds).toEqual(['runtime', 'type-only']);
    expect(parsed.typeOnlyCycleCount).toBe(1);
    expect(parsed.confirmedCycles[0][0]).toBe('src/index.ts');
  });

  it('finds the cycles of the target whatever the separators of the crawl nodes (Windows paths)', async () => {
    const workspaceRoot = tempWorkspace();
    const target = path.resolve(workspaceRoot, 'src/index.ts');
    const other = path.resolve(workspaceRoot, 'src/b.ts');
    const windowsForm = (file: string) => file.replaceAll('/', '\\');
    mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({
      circularDependencies: [[windowsForm(target), windowsForm(other), windowsForm(target)]],
      cycleKinds: ['runtime'],
    });
    const out = JSON.parse(await run(['src/index.ts'], { workspaceRoot, ensureIndexed: vi.fn().mockResolvedValue(undefined) } as never, 'json'));
    expect(out.cycleCount).toBe(1);
  });

  describe('scope (#899)', () => {
    const rt = (workspaceRoot: string) => ({ workspaceRoot, ensureIndexed: vi.fn().mockResolvedValue(undefined) }) as never;
    const crawl = (root: string, extra: Record<string, unknown>) => {
      const a = path.resolve(root, 'src/index.ts');
      const b = path.resolve(root, 'src/b.ts');
      const c = path.resolve(root, 'src/impl/one.ts');
      mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({
        // The third cycle does not go through the target: its scope must not leak into the counts.
        circularDependencies: [[a, b, a], [a, c, a], [b, c, b]],
        cycleKinds: ['runtime', 'runtime', 'runtime'],
        ...extra,
      });
    };

    it('picks the scope entries of the cycles through the target and counts over them', async () => {
      const root = tempWorkspace();
      crawl(root, {
        cycleScopes: ['intra-project', 'cross-project', 'cross-project'],
        cycleProjects: [['src/P'], ['src/P', 'src/Q'], ['src/Q']],
        cycleUnownedFiles: [null, null, null],
        cycleProjectsTruncated: [false, false, false],
        intraProjectCycleCount: 1,
        crossProjectCycleCount: 2,
      });
      const out = JSON.parse(await run(['src/index.ts'], rt(root), 'json'));
      expect(out.cycleScopes).toEqual(['intra-project', 'cross-project']);
      expect(out.cycleProjects).toEqual([['src/P'], ['src/P', 'src/Q']]);
      expect(out.intraProjectCycleCount).toBe(1);
      expect(out.crossProjectCycleCount).toBe(1);
      expect(out.cycleScopesTruncated).toBeUndefined();
    });

    it('prints a tagged line per cycle and a summary naming both kinds', async () => {
      const root = tempWorkspace();
      crawl(root, {
        cycleScopes: ['intra-project', 'unowned', null],
        cycleProjects: [['src/P'], [], null],
        cycleUnownedFiles: [null, ['src/impl/one.ts'], null],
        cycleProjectsTruncated: [false, false, false],
      });
      const text = await run(['src/index.ts'], rt(root), 'text');
      expect(text.split('\n')).toEqual([
        'src/index.ts: 2 cycles: 1 intra-project (legal in C#), 1 owner unknown',
        'src/index.ts -> src/b.ts -> src/index.ts  [runtime, intra-project: src/P]',
        'src/index.ts -> src/impl/one.ts -> src/index.ts  [runtime, owner unknown: src/impl/one.ts (no .csproj)]',
      ]);
    });

    it('never says 0 cycles when only intra-project cycles exist', async () => {
      const root = tempWorkspace();
      crawl(root, { cycleScopes: ['intra-project', 'intra-project', null], cycleProjects: [['P'], ['P'], null], cycleUnownedFiles: [null, null, null], cycleProjectsTruncated: [false, false, false] });
      expect(await run(['src/index.ts'], rt(root), 'text')).toContain('src/index.ts: 0 cross-project cycles, 2 intra-project (legal in C#)');
    });

    it('lists the first 5 projects then +N more, and marks a list cut upstream', async () => {
      const root = tempWorkspace();
      crawl(root, {
        cycleScopes: ['cross-project', 'cross-project', null],
        cycleProjects: [['a', 'b', 'c', 'd', 'e', 'f', 'g'], ['a', 'b'], null],
        cycleUnownedFiles: [null, null, null],
        cycleProjectsTruncated: [false, true, false],
      });
      const lines = (await run(['src/index.ts'], rt(root), 'text')).split('\n');
      expect(lines[1]).toContain('[runtime, cross-project: a, b, c, d, e, +2 more]');
      expect(lines[2]).toContain('[runtime, cross-project: a, b, +more]');
    });

    it('adds the truncation notes only when the crawl says so', async () => {
      const root = tempWorkspace();
      crawl(root, {
        cycleScopes: ['intra-project', 'intra-project', null], cycleProjects: [['P'], ['P'], null], cycleUnownedFiles: [null, null, null], cycleProjectsTruncated: [false, false, false],
        cyclesTruncated: true, cycleScopesTruncated: true,
        edges: [{ source: path.resolve(root, 'src/index.ts'), target: path.resolve(root, 'src/b.ts') }, { source: path.resolve(root, 'src/b.ts'), target: path.resolve(root, 'src/index.ts') }],
      });
      const text = await run(['src/index.ts'], rt(root), 'text');
      expect(text).toContain('Note: bounded cycle listing, more cycles exist than are listed.');
      expect(text).toContain('Note: scope computed for the first 1000 cycles.');
      crawl(root, { cyclesTruncated: true, edges: [{ source: path.resolve(root, 'src/index.ts'), target: path.resolve(root, 'src/b.ts') }, { source: path.resolve(root, 'src/b.ts'), target: path.resolve(root, 'src/index.ts') }] });
      const json = JSON.parse(await run(['src/index.ts'], rt(root), 'json'));
      expect(json.cyclesTruncated).toBe(true);
      expect(json.cycleScopes).toBeUndefined();
    });

    it('sanitizes names in text and in json: control characters never reach the terminal', async () => {
      const root = tempWorkspace();
      const hostile = 'a|b\n::error::x\u001b[31m';
      crawl(root, { cycleScopes: ['intra-project', null, null], cycleProjects: [[hostile], null, null], cycleUnownedFiles: [null, null, null], cycleProjectsTruncated: [false, false, false] });
      const text = await run(['src/index.ts'], rt(root), 'text');
      expect(text.split('\n')).toHaveLength(3);
      expect(text).not.toContain('\u001b');
      expect(text).toContain('a|b\uFFFD::error::x\uFFFD[31m');
      crawl(root, { cycleScopes: ['intra-project', null, null], cycleProjects: [[hostile], null, null], cycleUnownedFiles: [null, null, null], cycleProjectsTruncated: [false, false, false] });
      expect(JSON.parse(await run(['src/index.ts'], rt(root), 'json')).cycleProjects[0][0]).toBe('a|b\uFFFD::error::x\uFFFD[31m');
    });

    it('words each unowned reason and exposes cycleUnownedReasons', async () => {
      const root = tempWorkspace();
      const extra = { cycleScopes: ['unowned', 'unowned', null], cycleProjects: [[], [], null], cycleUnownedFiles: [['src/b.ts'], ['src/impl/one.ts', 'src/x.cs'], null], cycleUnownedReasons: [['unreadable-csproj'], ['too-many-owners', 'no-csproj'], null], cycleProjectsTruncated: [false, false, false] };
      crawl(root, extra);
      const lines = (await run(['src/index.ts'], rt(root), 'text')).split('\n');
      expect(lines[1]).toContain('src/b.ts (no readable .csproj (one above it was skipped, see warnings))');
      expect(lines[2]).toContain('src/impl/one.ts (more than 32 owning projects), src/x.cs (no .csproj)');
      crawl(root, extra);
      expect(JSON.parse(await run(['src/index.ts'], rt(root), 'json')).cycleUnownedReasons).toEqual([['unreadable-csproj'], ['too-many-owners', 'no-csproj']]);
    });

    it('prints every unreadable project once on stderr, only when the workspace has scope fields', async () => {
      const root = tempWorkspace();
      const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      const saved = workerState.spider;
      workerState.spider = { getUnreadableProjects: () => [{ file: 'a/A.csproj', reason: 'truncated' }, { file: 'b/B.csproj', reason: 'bad\nxml' }] } as never;
      try {
        crawl(root, {});
        await run(['src/index.ts'], rt(root), 'json');
        expect(write).not.toHaveBeenCalled();
        crawl(root, { cycleScopes: [null, null, null] });
        await run(['src/index.ts'], rt(root), 'json');
        expect(write.mock.calls.map(([line]) => line)).toEqual(['warning: a/A.csproj: truncated\n', 'warning: b/B.csproj: bad\uFFFDxml\n']);
      } finally {
        workerState.spider = saved;
        write.mockRestore();
      }
    });

    it('keeps the exact count when the listing is bounded, scope counts over the listed cycles, and says so', async () => {
      const root = tempWorkspace();
      const a = path.resolve(root, 'src/index.ts');
      const hub = (i: number) => path.resolve(root, `src/h${i}.ts`);
      const edges = Array.from({ length: 5 }, (_, i) => [{ source: a, target: hub(i) }, { source: hub(i), target: a }]).flat();
      mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({
        circularDependencies: [[a, hub(0), a], [a, hub(1), a]], cycleKinds: ['runtime', 'runtime'], cyclesTruncated: true, entryCycleCount: 5, edges,
        cycleScopes: ['intra-project', 'cross-project'], cycleProjects: [['P'], ['P', 'Q']], cycleUnownedFiles: [null, null], cycleProjectsTruncated: [false, false],
      });
      const text = await run(['src/index.ts'], rt(root), 'text');
      expect(text.split('\n')[0]).toBe('src/index.ts: 5 cycles: 1 intra-project (legal in C#), 1 cross-project');
      expect(text).toContain('Note: the scope counts cover 2 of 5 cycles.');
    });

    it('says 1 cycle, and answers a zero-cycle file of a .NET workspace with the fields present and zero counts', async () => {
      const root = tempWorkspace();
      crawl(root, { cycleScopes: ['intra-project', null, null], cycleProjects: [['P'], null, null], cycleUnownedFiles: [null, null, null], cycleProjectsTruncated: [false, false, false] });
      expect(await run(['src/index.ts'], rt(root), 'text')).toContain('src/index.ts: 0 cross-project cycles, 1 intra-project');
      crawl(root, { cycleScopes: [null, null, null], cycleProjects: [null, null, null] });
      expect(await run(['src/index.ts'], rt(root), 'text')).toContain('src/index.ts: 2 cycles\n');
      mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({ circularDependencies: [], cycleKinds: [], cycleScopes: [] });
      const out = JSON.parse(await run(['src/index.ts'], rt(root), 'json'));
      expect(out).toMatchObject({ cycleCount: 0, cycleScopes: [], intraProjectCycleCount: 0, crossProjectCycleCount: 0 });
      mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({ circularDependencies: [], cycleKinds: [], cycleScopes: [] });
      expect(await run(['src/index.ts'], rt(root), 'text')).toBe('src/index.ts: 0 cycles');
      mocks.executeCrawlDependencyGraph.mockResolvedValueOnce({ circularDependencies: [[path.resolve(root, 'src/index.ts'), path.resolve(root, 'src/b.ts'), path.resolve(root, 'src/index.ts')]], cycleKinds: ['runtime'], cycleScopes: [null] });
      expect(await run(['src/index.ts'], rt(root), 'text')).toContain('src/index.ts: 1 cycle\n');
    });

    it('keeps the non-.NET result free of every scope key', async () => {
      const root = tempWorkspace();
      crawl(root, {});
      const out = JSON.parse(await run(['src/index.ts'], rt(root), 'json'));
      expect(Object.keys(out)).toEqual(['filePath', 'relativePath', 'cycleCount', 'typeOnlyCycleCount', 'confirmedCycles', 'cycleKinds']);
    });
  });
});
