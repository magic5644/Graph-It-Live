// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactFlowProps } from 'reactflow';
import type { GraphData, GraphEdge } from '../../../src/shared/types';

const flow = vi.hoisted(() => ({ props: {} as ReactFlowProps, fitView: vi.fn() }));
vi.mock('reactflow', async (importOriginal) => {
  const actual = await importOriginal<typeof import('reactflow')>();
  return {
    ...actual,
    default: (props: ReactFlowProps) => { flow.props = props; return <div data-testid="pane" />; },
    useReactFlow: () => ({ fitView: flow.fitView }),
    useNodesInitialized: () => true,
  };
});
vi.mock('reactflow/dist/style.css', () => ({ default: '' }));
import ReactFlowGraph, { groupBannerText } from '../../../src/webview/components/ReactFlowGraph';

const P = '/w/QuikGraph/QuikGraph.csproj';
const contains = (target: string, source = P): GraphEdge => ({ source, target, relationType: 'containment' });
const edges = Array.from({ length: 15 }, (_, d) => Array.from({ length: 17 }, (_, i) => contains(`/w/QuikGraph/D${d}/f${i}.cs`))).flat();
const data: GraphData = { nodes: [P, ...edges.map(e => e.target)], edges };
const props = {
  data, currentFilePath: P, expandAll: false, onExpandAllChange: vi.fn(),
  onNodeClick: vi.fn(), onDrillDown: vi.fn(), onFindReferences: vi.fn(),
};
const groups = () => flow.props.nodes!.filter(n => n.type === 'folderGroup');
const banner = () => screen.getByTestId('group-banner');

afterEach(() => { cleanup(); vi.useRealTimers(); flow.fitView.mockClear(); });

describe('banner and groups (#960)', () => {
  it('names the grouped project, offers Show all, then Group by folder, and redraws both ways', () => {
    render(<ReactFlowGraph {...props} />);
    expect(groups()).toHaveLength(15);
    expect(banner().textContent).toBe('Grouped 255 compiled files of QuikGraph.csproj into 15 folders. Click a folder to show its files. Show all 255 files');
    fireEvent.click(screen.getByRole('button', { name: 'Show all 255 files' }));
    expect(groups()).toHaveLength(0);
    expect(flow.props.nodes!).toHaveLength(256);
    expect(banner().textContent).toBe('Showing all 255 compiled files of QuikGraph.csproj. Group by folder');
    fireEvent.click(screen.getByRole('button', { name: 'Group by folder' }));
    expect(groups()).toHaveLength(15);
  });

  it('words several projects and hides the banner when nothing is grouped', () => {
    expect(groupBannerText({ active: true, available: true, projects: 2, files: 412, groups: 23, project: P }, true))
      .toBe('Grouped 412 compiled files of 2 projects into 23 folders. Click a folder to show its files.');
    expect(groupBannerText({ active: false, available: true, projects: 1, files: 9, groups: 2, project: 'C:\\w\\A.csproj' }, false))
      .toBe('Showing all 9 compiled files of A.csproj.');
    render(<ReactFlowGraph {...props} data={{ nodes: [P, '/w/QuikGraph/a.cs'], edges: [contains('/w/QuikGraph/a.cs')] }} />);
    expect(screen.queryByTestId('group-banner')).toBeNull();
  });

  it('a group toggles its files and frames the group with its files after an expand only', () => {
    vi.useFakeTimers();
    render(<ReactFlowGraph {...props} />);
    const id = groups()[0].id;
    act(() => groups()[0].data.onToggle());
    expect(flow.props.nodes!.filter(n => n.type === 'file')).toHaveLength(1 + 17);
    act(() => { vi.advanceTimersByTime(400); });
    const fit = flow.fitView.mock.calls.find(([options]) => options?.nodes)?.[0];
    expect(fit.nodes[0]).toEqual({ id });
    expect(fit.nodes).toHaveLength(18);
    expect(fit.duration).toBe(300);
    flow.fitView.mockClear();
    act(() => flow.props.nodes!.find(n => n.id === id)!.data.onToggle());
    act(() => { vi.advanceTimersByTime(400); });
    expect(flow.fitView.mock.calls.some(([options]) => options?.nodes)).toBe(false);
    expect(flow.props.nodes!.filter(n => n.type === 'file')).toHaveLength(1);
  });

  it('clicking a group never opens it as a file', () => {
    render(<ReactFlowGraph {...props} />);
    flow.props.onNodeClick!({} as React.MouseEvent, groups()[0]);
    expect(props.onNodeClick).not.toHaveBeenCalled();
  });

  it('a new reset token folds the groups back and regroups', () => {
    const view = render(<ReactFlowGraph {...props} />);
    act(() => groups()[0].data.onToggle());
    fireEvent.click(screen.getByRole('button', { name: 'Show all 255 files' }));
    view.rerender(<ReactFlowGraph {...props} resetToken={1} />);
    expect(groups()).toHaveLength(15);
    expect(flow.props.nodes!.filter(n => n.type === 'file')).toHaveLength(1);
  });
});

describe('layout style contract (#960)', () => {
  const state = { nodeId: '/w/Big.cs', status: 'skipped' as const, message: 'Skipped: Big.cs is too large' };

  it('right column sits under the top bar, stacks overlay above legend, legend scrolls on its own', () => {
    const cyclic: GraphData = { nodes: ['/p/a.ts', '/p/b.ts'], edges: [{ source: '/p/a.ts', target: '/p/b.ts' }, { source: '/p/b.ts', target: '/p/a.ts' }] };
    render(<ReactFlowGraph {...props} data={cyclic} currentFilePath="/p/a.ts" expansionState={state} onDismissExpansion={vi.fn()} />);
    const column = screen.getByTestId('right-column');
    expect(column.style).toMatchObject({ position: 'absolute', top: '48px', right: '8px', bottom: '8px', display: 'flex', flexDirection: 'column', pointerEvents: 'none' });
    expect(column.style.maxWidth).toBe('min(360px, calc(100% - 16px))');
    const legend = screen.getByTestId('legend-column');
    expect(legend.style).toMatchObject({ marginTop: 'auto', minHeight: '0', overflowY: 'auto', pointerEvents: 'auto' });
    expect([...column.children].map(child => child.getAttribute('data-testid') ?? child.getAttribute('role'))).toEqual(['alert', 'legend-column']);
    expect(legend.contains(screen.getByTestId('cycles-badge'))).toBe(true);
    expect(column.contains(screen.getByRole('alert'))).toBe(true);
  });

  it('the Dismiss button of the card calls onDismissExpansion', () => {
    const onDismiss = vi.fn();
    render(<ReactFlowGraph {...props} expansionState={state} onDismissExpansion={onDismiss} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('left notices stack in one flex column under the top bar, none absolutely positioned on its own', () => {
    render(<ReactFlowGraph {...props} />);
    const stack = banner().parentElement as HTMLElement;
    expect(stack.style).toMatchObject({ position: 'absolute', top: '48px', left: '10px', display: 'flex', flexDirection: 'column', gap: '8px', pointerEvents: 'none' });
    expect(banner().style.position).toBe('');
    expect(banner().style.top).toBe('');
  });
});
