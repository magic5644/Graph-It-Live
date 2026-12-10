import React from 'react';
import { createRoot } from 'react-dom/client';
import ReactFlowGraph from '../../../src/webview/components/ReactFlowGraph';
import type { GraphData } from '../../../src/shared/types';

/** #899: a C# graph with an intra-project cycle, a cross-project cycle and a TypeScript cycle, in a real webview. */
declare function acquireVsCodeApi(): { postMessage(message: unknown): void };
const vscode = acquireVsCodeApi();
const root = createRoot(document.getElementById('root')!);
const [hub, a, b, x, y, t1, t2] = ['hub', 'a', 'b', 'x', 'y', 't1', 't2'].map(name => `/p/${name}.cs`);
const P = ['src/P'];
const graph: GraphData = {
  nodes: [hub, a, b, x, y, t1, t2],
  edges: [
    { source: hub, target: a }, { source: hub, target: x }, { source: hub, target: t1 }, { source: hub, target: t2 },
    { source: a, target: b }, { source: b, target: a },
    { source: x, target: y }, { source: y, target: x },
    { source: t1, target: t2 }, { source: t2, target: t1 },
  ],
  nodeMetadata: { [hub]: { projectOwners: P }, [a]: { projectOwners: P }, [b]: { projectOwners: P }, [x]: { projectOwners: P }, [y]: { projectOwners: ['src/Q'] } },
};
function show(showIntraProjectCycles: boolean) {
  root.render(React.createElement(ReactFlowGraph, {
    key: String(showIntraProjectCycles), data: graph, currentFilePath: hub, expandAll: true, showIntraProjectCycles,
    onExpandAllChange: () => {}, onNodeClick: () => {}, onDrillDown: () => {}, onFindReferences: () => {},
  }));
}
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
async function until(condition: () => boolean, message: string, deadline = performance.now() + 10000): Promise<void> {
  if (condition()) return;
  check(performance.now() < deadline, message);
  await new Promise(resolve => setTimeout(resolve, 25));
  return until(condition, message, deadline);
}
const edge = (source: string, target: string) => document.querySelector<SVGGElement>(`[data-testid="rf__edge-${source}->${target}"]`);
const label = (source: string, target: string) => edge(source, target)?.querySelector('.react-flow__edge-text')?.textContent;
const dash = (source: string, target: string) => edge(source, target)?.querySelector<SVGPathElement>('.react-flow__edge-path')?.style.strokeDasharray.replaceAll(',', '');
const badge = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function run() {
  show(false);
  await until(() => !!edge(a, b) && !!edge(x, y) && !!edge(t1, t2), 'The graph did not render');
  check(label(a, b) === undefined, `Hidden intra edge is labelled: ${label(a, b)}`);
  check(dash(a, b) !== '2 3', 'Hidden intra edge is dotted');
  check(label(x, y) === 'cycle' && label(t1, t2) === 'cycle', 'Cross-project or TypeScript cycle lost its red label');
  check(badge('cycles-badge')?.textContent?.includes('4 files in analyzed graph'), `Defect count wrong: ${badge('cycles-badge')?.textContent}`);
  check(!badge('intra-cycles-badge'), 'Intra row shown while the setting is off');

  show(true);
  await until(() => label(a, b) === 'in project', 'Shown intra edge is not labelled `in project`');
  check(dash(a, b) === '2 3', `Shown intra edge is not dotted: ${dash(a, b)}`);
  check(label(x, y) === 'cycle' && label(t1, t2) === 'cycle', 'Cross-project or TypeScript cycle lost its red label when intra is shown');
  check(badge('cycles-badge')?.textContent?.includes('4 files in analyzed graph'), 'Defect count changed with the setting');
  check(badge('intra-cycles-badge')?.textContent === 'Intra-project cycle, legal in C# (2 files)', `Intra row wrong: ${badge('intra-cycles-badge')?.textContent}`);
  await new Promise(resolve => setTimeout(resolve, 300));
  vscode.postMessage({ ok: true, theme: document.body.className });
}
// The fixture is bundled as an IIFE (_webviewFixture.ts), where top-level await is not available.
run().catch(error => vscode.postMessage({ ok: false, error: String(error) })); // NOSONAR
