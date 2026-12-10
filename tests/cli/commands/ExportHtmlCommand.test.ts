import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mockRenderHtmlPage = vi.hoisted(() => vi.fn((_config: Record<string, any>) => '<html></html>'));
const mockWrite = vi.hoisted(() => vi.fn());
const mockArchitectureRun = vi.hoisted(() => vi.fn());
const mockComputeNodeMetadata = vi.hoisted(() => vi.fn());

vi.mock('../../../src/analyzer/export/HtmlExporter', () => ({
  renderHtmlPage: mockRenderHtmlPage,
}));

vi.mock('../../../src/cli/workspaceFiles', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  writeWorkspaceFile: mockWrite,
}));

vi.mock('../../../src/cli/commands/architecture.js', () => ({
  run: mockArchitectureRun,
}));

vi.mock('../../../src/analyzer/NodeMetadataBuilder', () => ({
  computeNodeMetadata: mockComputeNodeMetadata,
}));

import { runExportHtml } from '../../../src/cli/commands/ExportHtmlCommand';
import { normalizePath } from '../../../src/shared/path';
import { workerState } from '../../../src/mcp/shared/state';
import type { CliRuntime } from '../../../src/cli/runtime';
import { CliProgress } from "@/cli/progress";

const fakeRuntime = {
  workspaceRoot: '/workspace/my-project',
  progress: new CliProgress(false),
  loadState: () => ({ lastScanTimestamp: '2026-10-15T09:10:38.000Z' }),
} as unknown as CliRuntime;

const architectureJsonOutput = JSON.stringify({
  nodes: [
    { id: '/workspace/my-project/src/a.ts', path: '/workspace/my-project/src/a.ts' },
    { id: '/workspace/my-project/src/b.ts', path: '/workspace/my-project/src/b.ts' },
  ],
  edges: [
    { source: '/workspace/my-project/src/a.ts', target: '/workspace/my-project/src/b.ts' },
  ],
});

/** A runtime on a real workspace with a src folder: scopes must exist. */
function realRuntime(): CliRuntime {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'export-scope-'));
  fs.mkdirSync(path.join(root, 'src'));
  return { ...fakeRuntime, workspaceRoot: root } as unknown as CliRuntime;
}

describe('runExportHtml', () => {
  beforeEach(() => {
    mockRenderHtmlPage.mockClear();
    mockWrite.mockReset();
    mockArchitectureRun.mockReset();
    mockComputeNodeMetadata.mockReset();
    mockArchitectureRun.mockResolvedValue(architectureJsonOutput);
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  it('writes graph.html at the workspace root when no --output is given', async () => {
    await runExportHtml(fakeRuntime, 'my-project', []);

    expect(mockWrite).toHaveBeenCalledOnce();
    expect(mockWrite).toHaveBeenCalledWith('/workspace/my-project', 'graph.html', '<html></html>');
  });

  it('accepts an absolute --output inside the workspace, and -o', async () => {
    await runExportHtml(fakeRuntime, 'my-project', ['--output', '/workspace/my-project/out/graph.html']);
    await runExportHtml(fakeRuntime, 'my-project', ['-o', 'short.html']);

    expect(mockWrite.mock.calls.map((call) => call[1])).toEqual(['/workspace/my-project/out/graph.html', 'short.html']);
  });

  it.each([['../g.html'], ['/custom/output.html']])('refuses --output %s outside the workspace (exit 5), before any work', async (output) => {
    await expect(runExportHtml(fakeRuntime, 'my-project', ['--output', output])).rejects.toMatchObject({
      exitCode: 5,
      message: `Refusing to write ${output}: it is outside the workspace, or behind a link that leaves it.`,
    });
    expect(mockArchitectureRun).not.toHaveBeenCalled();
  });

  it('refuses an --output whose extension is not .html (exit 1)', async () => {
    await expect(runExportHtml(fakeRuntime, 'my-project', ['--output', 'graph.svg'])).rejects.toMatchObject({
      exitCode: 1,
      message: '--output graph.svg does not match --format html: name it *.html.',
    });
  });

  it('writes the page to stdout with --output -, and no file', async () => {
    await runExportHtml(fakeRuntime, 'my-project', ['--output', '-']);

    expect(mockWrite).not.toHaveBeenCalled();
    expect(mockRenderHtmlPage).toHaveBeenCalledOnce();
    expect(process.stdout.write).toHaveBeenCalledWith('<html></html>');
  });

  it('writes a relative --output under the workspace root, reported workspace-relative', async () => {
    await runExportHtml(fakeRuntime, 'my-project', ['--output', 'relative/graph.html']);

    expect(mockWrite).toHaveBeenCalledWith('/workspace/my-project', 'relative/graph.html', '<html></html>');
    expect(process.stdout.write).toHaveBeenCalledWith('Graph exported to relative/graph.html\n');
  });

  it('passes workspaceName to exportHtml', async () => {
    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.workspaceName).toBe('my-project');
  });

  it('passes the scoped graph and header context to exportHtml', async () => {
    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.nodes).toEqual(['/workspace/my-project/src/a.ts', '/workspace/my-project/src/b.ts']);
    expect(config.graphData.edges).toEqual([
      { source: '/workspace/my-project/src/a.ts', target: '/workspace/my-project/src/b.ts' },
    ]);
    expect(config.context).toEqual({
      scope: 'workspace',
      revision: '2026-10-15T09:10:38.000Z',
      communityMode: 'path',
      failedFiles: 0,
    });
    expect(config.workspaceRoot).toBe('/workspace/my-project');
  });

  it('states a relative scope, the community mode and failed files', async () => {
    mockArchitectureRun.mockResolvedValue(JSON.stringify({
      ...JSON.parse(architectureJsonOutput),
      failedFiles: [{ filePath: '/workspace/my-project/src/x.ts' }],
    }));

    await runExportHtml(realRuntime(), 'my-project', ['src', '--communities', 'louvain']);

    expect(mockRenderHtmlPage.mock.calls[0][0].context).toMatchObject({ scope: 'src', communityMode: 'louvain', failedFiles: 1 });
  });

  it('names a scope equal to the workspace root "." and tolerates a missing state', async () => {
    const runtime = { ...realRuntime(), loadState: () => null } as unknown as CliRuntime;
    await runExportHtml(runtime, 'my-project', ['.']);

    expect(mockRenderHtmlPage.mock.calls[0][0].context).toMatchObject({ scope: '.', revision: undefined });
  });

  it('refuses a missing scope with the closest names (exit 1), never an empty graph', async () => {
    await expect(runExportHtml(realRuntime(), 'my-project', ['sr'])).rejects.toMatchObject({
      exitCode: 1,
      message: 'Scope not found: sr. Did you mean: src? Pass a file or folder of the workspace.',
    });
    await expect(runExportHtml(realRuntime(), 'my-project', ['nope'])).rejects.toThrow('Scope not found: nope. Pass a file or folder of the workspace.');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('refuses a scope outside the workspace (exit 5)', async () => {
    await expect(runExportHtml(realRuntime(), 'my-project', ['..'])).rejects.toMatchObject({ exitCode: 5, message: 'Scope outside the workspace: ..' });
  });

  it('calls architecture run with json format', async () => {
    await runExportHtml(fakeRuntime, 'my-project', []);

    expect(mockArchitectureRun).toHaveBeenCalledWith([], fakeRuntime, 'json');
  });

  it('writes success message to stdout', async () => {
    await runExportHtml(fakeRuntime, 'my-project', []);

    expect(process.stdout.write).toHaveBeenCalledWith(
      expect.stringContaining('Graph exported to')
    );
  });

  it('handles empty architecture output gracefully', async () => {
    mockArchitectureRun.mockResolvedValue(JSON.stringify({ nodes: [], edges: [] }));

    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.nodes).toHaveLength(0);
    expect(config.graphData.edges).toHaveLength(0);
  });

  it('falls back to empty arrays when nodes/edges are not arrays', async () => {
    mockArchitectureRun.mockResolvedValue(JSON.stringify({ nodes: null, edges: 'bad' }));

    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.nodes).toHaveLength(0);
    expect(config.graphData.edges).toHaveLength(0);
  });

  it('falls back to path when node id is absent', async () => {
    mockArchitectureRun.mockResolvedValue(
      JSON.stringify({
        nodes: [{ path: '/workspace/my-project/src/c.ts' }],
        edges: [],
      })
    );

    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.nodes).toEqual(['/workspace/my-project/src/c.ts']);
  });

  it('falls back to empty string when both node id and path are absent', async () => {
    mockArchitectureRun.mockResolvedValue(
      JSON.stringify({
        nodes: [{}],
        edges: [],
      })
    );

    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.nodes).toEqual(['']);
  });

  it('falls back to empty string when edge source or target are absent', async () => {
    mockArchitectureRun.mockResolvedValue(
      JSON.stringify({
        nodes: [],
        edges: [{}],
      })
    );

    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.edges).toEqual([{ source: '', target: '' }]);
  });

  it('calls computeNodeMetadata with graphData after parentCounts reconstruction', async () => {
    const nodeId = '/workspace/my-project/src/a.ts';
    mockArchitectureRun.mockResolvedValue(
      JSON.stringify({
        nodes: [{ id: nodeId, path: nodeId, dependentCount: 5 }],
        edges: [],
      })
    );

    await runExportHtml(fakeRuntime, 'my-project', []);

    expect(mockComputeNodeMetadata).toHaveBeenCalledOnce();
    const graphDataArg = mockComputeNodeMetadata.mock.calls[0][0];
    expect(graphDataArg.parentCounts).toEqual({ [nodeId]: 5 });
    expect(graphDataArg.nodes).toEqual([nodeId]);
  });

  it('passes the project owners of the file nodes to computeNodeMetadata (#899)', async () => {
    const owners = { '/workspace/my-project/src/a.cs': ['src/App'] };
    const getFileOwners = vi.fn().mockReturnValue(owners);
    const saved = workerState.spider;
    workerState.spider = { getFileOwners, getIndexedReferencingFiles: () => [] } as never;
    try {
      await runExportHtml(fakeRuntime, 'my-project', []);
    } finally {
      workerState.spider = saved;
    }
    expect(getFileOwners).toHaveBeenCalledWith(['/workspace/my-project/src/a.ts', '/workspace/my-project/src/b.ts']);
    expect(mockComputeNodeMetadata.mock.calls[0][3]).toBe(owners);
  });

  it('passes --communities to computeNodeMetadata without reading its value as the scope', async () => {
    await runExportHtml(fakeRuntime, 'my-project', ['--communities', 'louvain']);

    expect(mockComputeNodeMetadata).toHaveBeenCalledWith(expect.anything(), fakeRuntime.workspaceRoot, 'louvain', undefined);
    expect(mockRenderHtmlPage.mock.calls[0][0].graphData.nodes).toHaveLength(2);
  });

  it('uses path communities by default and rejects an unknown mode', async () => {
    await runExportHtml(fakeRuntime, 'my-project', []);
    expect(mockComputeNodeMetadata).toHaveBeenCalledWith(expect.anything(), fakeRuntime.workspaceRoot, undefined, undefined);

    await expect(runExportHtml(fakeRuntime, 'my-project', ['--communities', 'folders'])).rejects.toThrow(
      '--communities must be path or louvain, got "folders"',
    );
  });

  it('passes the nodeMetadata computed before the scope filter to exportHtml', async () => {
    const nodeId = '/workspace/my-project/src/a.ts';
    mockArchitectureRun.mockResolvedValue(
      JSON.stringify({
        nodes: [{ id: nodeId, path: nodeId, dependentCount: 3 }],
        edges: [],
      })
    );
    // Simulate computeNodeMetadata populating communityId on graphData
    mockComputeNodeMetadata.mockImplementation(
      (graphData: { nodeMetadata?: Record<string, { hubScore: number; communityId?: number }> }) => {
        graphData.nodeMetadata = { [nodeId]: { hubScore: 0.75, communityId: 2 } };
      }
    );

    await runExportHtml(fakeRuntime, 'my-project', []);

    const config = mockRenderHtmlPage.mock.calls[0][0];
    expect(config.graphData.nodeMetadata[nodeId]).toEqual({ hubScore: 0.75, communityId: 2 });
  });
});
