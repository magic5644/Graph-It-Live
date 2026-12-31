import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { ignoredFilesOf, SourceFileCollector } from '../../src/analyzer/SourceFileCollector';

async function createTempWorkspace(structure: Record<string, string | null>): Promise<string> {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'collector-'));
  await Promise.all(
    Object.entries(structure).map(async ([relativePath, content]) => {
      const absolute = path.join(root, relativePath);
      await fs.mkdir(path.dirname(absolute), { recursive: true });
      if (content === null) {
        await fs.mkdir(absolute, { recursive: true });
      } else {
        await fs.writeFile(absolute, content);
      }
    })
  );
  return root;
}

describe('SourceFileCollector', () => {
  const noopYield = async () => {};
  const toRelativePosix = (files: string[], root: string): string[] =>
    files
      .map(f => path.relative(root, f).split(path.sep).join('/'))
      .sort();

  it('collects supported files while skipping ignored directories', async () => {
    const root = await createTempWorkspace({
      'src/index.ts': '',
      'src/component.jsx': '',
      'notes.txt': '',
      'node_modules/pkg/index.ts': '',
      '.git/ignored.ts': '',
    });

    try {
      const collector = new SourceFileCollector({
        excludeNodeModules: true,
        yieldIntervalMs: 1,
        yieldCallback: noopYield,
        isCancelled: () => false,
      });

      const files = await collector.collectAllSourceFiles(root);
      expect(toRelativePosix(files, root)).toEqual(['src/component.jsx', 'src/index.ts']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    ['a complete walk', false, ['gen.ts']],
    ['a cancelled walk', true, undefined],
  ])('gives the ignored source files of %s', async (_, cancelled, expected) => {
    const root = await createTempWorkspace({ '.gitignore': 'gen.*\nout/\n', 'main.ts': '', 'gen.ts': '', 'gen.txt': '', 'out/inside.ts': '' });

    try {
      const collector = new SourceFileCollector({ excludeNodeModules: true, yieldIntervalMs: 1, yieldCallback: noopYield, isCancelled: () => cancelled });
      const ignored = ignoredFilesOf(await collector.collectAllSourceFiles(root));

      expect(ignored && toRelativePosix([...ignored], root)).toEqual(expected);
      expect(ignoredFilesOf([])).toBeUndefined();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('can include node_modules when exclusion is disabled at runtime', async () => {
    const root = await createTempWorkspace({
      'node_modules/pkg/index.ts': '',
      'main.ts': '',
    });

    try {
      const collector = new SourceFileCollector({
        excludeNodeModules: true,
        yieldIntervalMs: 1,
        yieldCallback: noopYield,
        isCancelled: () => false,
      });

      const initial = await collector.collectAllSourceFiles(root);
      expect(toRelativePosix(initial, root)).toEqual(['main.ts']);

      collector.updateOptions({ excludeNodeModules: false });
      const updated = await collector.collectAllSourceFiles(root);
      expect(toRelativePosix(updated, root)).toEqual(['main.ts', 'node_modules/pkg/index.ts']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('skips paths listed in .gitignore and default ignore patterns', async () => {
    const root = await createTempWorkspace({
      '.gitignore': 'out-webview\n/wiki/\n',
      'src/index.ts': '',
      'src/wiki/page.ts': '',
      'wiki/generated.ts': '',
      'out-webview/types.d.ts': '',
      'out-test/suite.js': '',
      'tests/fixtures/sample.ts': '',
      'tests/unit.test.ts': '',
    });

    try {
      const collector = new SourceFileCollector({ excludeNodeModules: true, yieldCallback: noopYield });
      const files = await collector.collectAllSourceFiles(root);
      expect(toRelativePosix(files, root)).toEqual(['src/index.ts', 'src/wiki/page.ts', 'tests/unit.test.ts']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('keeps node_modules included when gitignored and exclusion is disabled', async () => {
    const root = await createTempWorkspace({
      '.gitignore': 'node_modules/\n',
      'node_modules/pkg/index.ts': '',
      'main.ts': '',
    });

    try {
      const collector = new SourceFileCollector({ excludeNodeModules: false, yieldCallback: noopYield });
      const files = await collector.collectAllSourceFiles(root);
      expect(toRelativePosix(files, root)).toEqual(['main.ts', 'node_modules/pkg/index.ts']);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  describe('collectIndexedFiles (#958)', () => {
    const files = {
      'src/App.cs': '',
      'src/App.csproj': '',
      'Shop.sln': '',
      'src/Directory.Build.props': '',
      'src/Common/Common.projitems': '',
      'src/Common/Common.shproj': '',
      'src/app.targets': '',
      'src/obj/App.nuget.g.props': '',
      'src/bin/Debug/x.targets': '',
      'src/obj/Gen.cs': '',
      'tools/Tools.fsproj': '',
    };

    it('adds project-family files, drops the ones under bin and obj, and keeps code first in walk order', async () => {
      const root = await createTempWorkspace(files);
      try {
        const collector = new SourceFileCollector({ excludeNodeModules: true, yieldCallback: noopYield });
        const code = await collector.collectAllSourceFiles(root);
        const indexed = await collector.collectIndexedFiles(root);
        expect(indexed.slice(0, code.length)).toEqual(code);
        expect(toRelativePosix(indexed.slice(code.length), root)).toEqual([
          'Shop.sln',
          'src/Common/Common.projitems',
          'src/Common/Common.shproj',
          'src/Directory.Build.props',
          'src/app.targets',
        ]);
        // Code collection is unchanged: a .cs under obj stays, the six never appear.
        expect(toRelativePosix(code, root)).toEqual(['src/App.cs', 'src/App.csproj', 'src/obj/Gen.cs']);
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  });
});

