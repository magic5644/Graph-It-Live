import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendLine: vi.fn(),
  execute: vi.fn(),
  openText: vi.fn(),
  showText: vi.fn(),
  showError: vi.fn(),
}));

vi.mock("vscode", () => ({
  Uri: { file: (p: string) => ({ fsPath: p }) },
  Position: class { constructor(public line: number, public character: number) {} },
  Range: class { constructor(public start: unknown, public end: unknown) {} },
  window: { createOutputChannel: () => ({ appendLine: mocks.appendLine, dispose: vi.fn() }), showTextDocument: mocks.showText, showErrorMessage: mocks.showError },
  workspace: { getConfiguration: () => ({ get: (_key: string, fallback?: unknown) => fallback }), workspaceFolders: undefined, openTextDocument: mocks.openText },
  commands: { executeCommand: mocks.execute },
}));

import type { CallGraphIndexer } from "@/analyzer/callgraph/CallGraphIndexer";
import { CallGraphViewService } from "@/extension/services/CallGraphViewService";
import { REVIEW_CALL_GRAPH_MAX_DEPTH } from "@/shared/reviewTarget";
import { createTreeSitterHarness } from "../analyzer/callgraph/treeSitterHarness";

type Internals = {
  indexer: CallGraphIndexer | null;
  currentRootSymbolId: string | null;
  currentDepth: number;
  pendingGraph: unknown;
  callGraphRenderCount: number;
  callGraphNodeCount: number;
  trackOperation<T>(operation: Promise<T>): Promise<T>;
};

describe("CallGraphViewService webview messages", () => {
  let harness: Awaited<ReturnType<typeof createTreeSitterHarness>>;
  beforeAll(async () => {
    harness = await createTreeSitterHarness("gil-webview-msg-");
  });
  afterAll(() => harness.dispose());
  beforeEach(() => vi.clearAllMocks());

  const logged = () => mocks.appendLine.mock.calls.map(([line]) => String(line));
  const settle = (service: CallGraphViewService) => (service as unknown as Internals).trackOperation(Promise.resolve());

  async function service() {
    const indexer = await harness.newIndexer();
    await harness.indexInto(indexer, { "src/a.ts": "export function a() { return b(); }\nexport function b() { return 1; }\n" });
    const instance = new CallGraphViewService({ subscriptions: [] } as never, async () => []);
    const internals = instance as unknown as Internals;
    internals.indexer = indexer;
    const nodeId = indexer.getIndexSnapshot().nodes.find((n) => n.name === "a")!.id;
    const posted: unknown[] = [];
    instance.setSidebarWebview({ webview: { postMessage: (m: unknown) => { posted.push(m); return Promise.resolve(true); } }, visible: true, onDidDispose: () => ({ dispose: vi.fn() }) } as never);
    return { instance, internals, indexer, nodeId, posted };
  }

  it("records render metrics on callGraphReady and clears the buffered graph", async () => {
    const { instance, internals, indexer } = await service();
    try {
      internals.pendingGraph = {};
      instance.handleWebviewMessage({ command: "callGraphReady", nodeCount: 3, edgeCount: 2 } as never);

      expect(internals.pendingGraph).toBeNull();
      expect(internals.callGraphNodeCount).toBe(3);
      expect(internals.callGraphRenderCount).toBe(1);
      expect(mocks.execute).toHaveBeenCalledWith("setContext", "graph-it-live.callGraphEdgeCount", 2);
    } finally {
      indexer.dispose();
    }
  });

  it("replays the buffered graph once on callGraphMounted, and logs a filter change", async () => {
    const { instance, internals, indexer, nodeId, posted } = await service();
    try {
      instance.handleWebviewMessage({ command: "callGraphDepthChanged", depth: 2 } as never);
      internals.currentRootSymbolId = nodeId;
      instance.handleWebviewMessage({ command: "callGraphDepthChanged", depth: 2 } as never);
      const before = posted.length;
      instance.handleWebviewMessage({ command: "callGraphMounted" } as never);
      instance.handleWebviewMessage({ command: "callGraphMounted" } as never);
      instance.handleWebviewMessage({ command: "callGraphFilterChanged", filterType: "relation", value: "CALLS", visible: false } as never);

      expect(posted).toHaveLength(before + 1);
      expect(logged()).toContain("[CallGraph] Filter changed: relation=CALLS visible=false");
    } finally {
      indexer.dispose();
    }
  });

  it("clamps the depth and re-queries only when a root is set", async () => {
    const { instance, internals, indexer, nodeId, posted } = await service();
    try {
      instance.handleWebviewMessage({ command: "callGraphDepthChanged", depth: 99 } as never);
      expect(internals.currentDepth).toBe(REVIEW_CALL_GRAPH_MAX_DEPTH);
      expect(posted).toEqual([]);

      internals.currentRootSymbolId = nodeId;
      instance.handleWebviewMessage({ command: "callGraphDepthChanged", depth: 0 } as never);
      expect(internals.currentDepth).toBe(1);
      expect(posted).toHaveLength(1);
    } finally {
      indexer.dispose();
    }
  });

  it("opens a file at a position, refuses a relative URI, and reports a file that cannot be opened", async () => {
    const { instance, indexer } = await service();
    try {
      mocks.openText.mockResolvedValueOnce({ doc: true });
      instance.handleWebviewMessage({ command: "callGraphOpenFile", uri: "/repo/a.ts", line: 4, character: 2 } as never);
      await settle(instance);
      await vi.waitFor(() => expect(mocks.showText).toHaveBeenCalledTimes(1));

      instance.handleWebviewMessage({ command: "callGraphOpenFile", uri: "a.ts", line: 0, character: 0 } as never);
      await vi.waitFor(() => expect(logged()).toContain('[CallGraph] openFile: invalid URI "a.ts"'));
      expect(mocks.openText).toHaveBeenCalledTimes(1);

      mocks.openText.mockRejectedValueOnce(new Error("gone"));
      instance.handleWebviewMessage({ command: "callGraphOpenFile", uri: "/repo/gone.ts", line: 0, character: 0 } as never);
      await vi.waitFor(() => expect(mocks.showError).toHaveBeenCalledWith("Graph-It-Live: Could not open file: /repo/gone.ts"));
    } finally {
      indexer.dispose();
    }
  });

  it("recenters the graph on a clicked symbol and ignores messages once disposed", async () => {
    const { instance, internals, indexer, nodeId, posted } = await service();
    try {
      mocks.openText.mockResolvedValue({});
      instance.handleWebviewMessage({ command: "callGraphSymbolFocus", nodeId, path: "/repo/a.ts", startLine: 0, startCol: 0 } as never);
      await vi.waitFor(() => expect(internals.currentRootSymbolId).toBe(nodeId));
      expect(posted).toHaveLength(1);
      expect(logged().some((line) => line.startsWith('[CallGraph] Recentered on "a"'))).toBe(true);

      instance.dispose();
      instance.handleWebviewMessage({ command: "callGraphDepthChanged", depth: 3 } as never);
      expect(posted).toHaveLength(1);
    } finally {
      indexer.dispose();
    }
  });
});
