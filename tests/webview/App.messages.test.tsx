// @vitest-environment happy-dom

import React, { type ComponentType } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

type Callbacks = Record<string, (...args: unknown[]) => void>;

const postMessage = vi.hoisted(() => vi.fn());
const captured = vi.hoisted(() => ({
  flow: {} as Record<string, unknown>,
  cards: [] as Record<string, unknown>[],
  arch: {} as Record<string, unknown>,
  cyto: {} as Record<string, unknown>,
}));

vi.mock("../../src/webview/components/ReactFlowGraph", () => ({
  default: (props: Record<string, unknown>) => {
    captured.flow = props;
    const data = props.data as { nodes: string[] } | null;
    const expansion = props.expansionState as { status: string } | null;
    const notice = props.expansionNotice as { status: string } | null;
    return (
      <output data-testid="rf">
        {JSON.stringify({
          nodes: data?.nodes,
          showParents: props.showParents,
          expandAll: props.expandAll,
          status: expansion?.status ?? null,
          notice: notice?.status ?? null,
          layout: props.layout,
          mode: props.mode,
          auto: props.autoExpandNodeId,
        })}
      </output>
    );
  },
}));
vi.mock("../../src/webview/components/AtomicSymbolGraph", () => ({
  AtomicSymbolGraph: () => <output data-testid="atomic" />,
}));
vi.mock("../../src/webview/components/cytoscape/CytoscapeGraph", () => ({
  CytoscapeGraph: (props: { postMessage: (m: unknown) => void }) => {
    captured.cyto = props;
    return null;
  },
}));
vi.mock("../../src/webview/components/SymbolCardView", () => ({
  default: (props: Record<string, unknown>) => {
    captured.cards.push(props);
    return <output data-testid="cards" />;
  },
}));
vi.mock("../../src/webview/components/architecture/ArchitectureGraph", () => ({
  ArchitectureGraph: (props: Record<string, unknown>) => {
    captured.arch = props;
    return <output data-testid="arch" />;
  },
}));

let App: ComponentType;
let EXPANSION_MESSAGE_MS: number;
beforeAll(async () => {
  Object.defineProperty(globalThis, "acquireVsCodeApi", { configurable: true, value: () => ({ postMessage }) });
  ({ default: App, EXPANSION_MESSAGE_MS } = await import("../../src/webview/App"));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  postMessage.mockClear();
  captured.cards = [];
});

const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent("message", { data })); });
const flow = (name: string, ...args: unknown[]) => act(() => { (captured.flow as Callbacks)[name](...args); });
const state = () => JSON.parse(screen.getByTestId("rf").textContent ?? "{}") as Record<string, unknown>;
const lastCards = () => captured.cards.at(-1) as Callbacks;
const cardCall = (name: string, ...args: unknown[]) => act(() => { lastCards()[name](...args); });

const graph = { nodes: ["/p/a.ts", "/p/b.ts"], edges: [{ source: "/p/a.ts", target: "/p/b.ts" }] };
const symbolMsg = (extra: Record<string, unknown> = {}) => ({
  command: "symbolGraph",
  filePath: "/p/a.ts",
  data: {
    ...graph,
    symbolData: { symbols: [], dependencies: [] },
    referencingFiles: ["/p/r.ts"],
    incomingDependencies: [],
  },
  ...extra,
});
const open = () => {
  render(React.createElement(App));
  send({ command: "updateGraph", filePath: "/p/a.ts", data: graph });
};

describe("App webview to extension messages", () => {
  it("announces readiness on mount and posts node actions from the graph", () => {
    open();
    expect(postMessage).toHaveBeenCalledWith({ command: "ready" });

    flow("onNodeClick", "/p/b.ts");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "openFile", path: "/p/b.ts", line: undefined });
    flow("onDrillDown", "/p/b.ts");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "drillDown", filePath: "/p/b.ts" });
    flow("onSwitchToSymbol");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "switchMode", mode: "symbol" });
    flow("onRefresh");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "refreshGraph" });
    flow("onHighlight", "sym");
    flow("onLayoutChange", "force");
    expect(state().layout).toBe("force");
  });

  it("expandNode sends normalized node ids with every known node", () => {
    open();
    flow("onExpandNode", "/p/B.ts");
    const msg = postMessage.mock.lastCall?.[0] as { command: string; nodeId: string; knownNodes: string[] };
    expect(msg.command).toBe("expandNode");
    expect(msg.knownNodes).toEqual(expect.arrayContaining(["/p/a.ts", "/p/b.ts"]));
  });

  it("expandAll toggles post setExpandAll and show then clear the global overlay", () => {
    vi.useFakeTimers();
    open();
    flow("onExpandAllChange", true);
    expect(postMessage).toHaveBeenLastCalledWith({ command: "setExpandAll", expandAll: true });
    expect(state().expandAll).toBe(true);
    expect(state().status).toBe("in-progress");
    act(() => { vi.advanceTimersByTime(2100); });
    expect(state().status).toBeNull();
    flow("onExpandAllChange", false);
    expect(postMessage).toHaveBeenLastCalledWith({ command: "setExpandAll", expandAll: false });
  });

  it("cancelling an expansion posts the cancel and marks the state cancelled", () => {
    open();
    send({ command: "expansionProgress", nodeId: "/p/b.ts", status: "in-progress", processed: 1, total: 4 });
    expect(state().status).toBe("in-progress");
    flow("onCancelExpand", "/p/b.ts");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "cancelExpandNode", nodeId: "/p/b.ts" });
    expect(state().status).toBe("cancelled");
  });
});

describe("App extension to webview messages", () => {
  it("clears a completed expansion after its delay, and a new progress cancels the pending clear", () => {
    vi.useFakeTimers();
    open();
    send({ command: "expansionProgress", nodeId: "n", status: "completed" });
    expect(EXPANSION_MESSAGE_MS).toBe(3000);
    act(() => { vi.advanceTimersByTime(EXPANSION_MESSAGE_MS - 1); });
    expect(state().status).toBe("completed");
    send({ command: "expansionProgress", nodeId: "n", status: "cancelled" });
    act(() => { vi.advanceTimersByTime(EXPANSION_MESSAGE_MS - 1); });
    expect(state().status).toBe("cancelled");
    act(() => { vi.advanceTimersByTime(1); });
    expect(state().status).toBeNull();
  });

  it.each(["error", "skipped"])("keeps a %s notice past the delay until Dismiss, a new progress of its node or Collapse All (#960)", (status) => {
    vi.useFakeTimers();
    open();
    send({ command: "expansionProgress", nodeId: "n", status: "completed" });
    send({ command: "expansionProgress", nodeId: "n", status, message: "why" });
    act(() => { vi.advanceTimersByTime(EXPANSION_MESSAGE_MS * 10); });
    expect(state().notice).toBe(status);
    flow("onDismissExpansion");
    expect(state().notice).toBeNull();

    send({ command: "expansionProgress", nodeId: "n", status });
    send({ command: "expansionProgress", nodeId: "m", status: "started" });
    expect(state()).toMatchObject({ notice: status, status: "started" });
    send({ command: "expansionProgress", nodeId: "n", status: "started" });
    expect(state()).toMatchObject({ notice: null, status: "started" });

    send({ command: "expansionProgress", nodeId: "n", status });
    send({ command: "setExpandAll", expandAll: false });
    expect(state()).toMatchObject({ notice: null, status: null });
  });

  it("a skipped notice survives another node's completed progress and its clear timer (#960)", () => {
    vi.useFakeTimers();
    open();
    send({ command: "expansionProgress", nodeId: "/p/big.ts", status: "skipped", message: "too large" });
    send({ command: "expansionProgress", nodeId: "/p/mid.ts", status: "completed" });
    act(() => { vi.advanceTimersByTime(EXPANSION_MESSAGE_MS); });
    expect(state()).toMatchObject({ notice: "skipped", status: null });
    expect((captured.flow.expansionNotice as { message: string }).message).toBe("too large");
    flow("onDismissExpansion");
    expect(state().notice).toBeNull();
  });

  it("setExpandAll message drives the overlay both ways", () => {
    open();
    send({ command: "setExpandAll", expandAll: true });
    expect(state().expandAll).toBe(true);
    expect(state().status).toBe("in-progress");
    send({ command: "setExpandAll", expandAll: false });
    expect(state().status).toBeNull();
  });

  it("merges referencing files into the file graph and toggles parents without refetching", () => {
    open();
    send({
      command: "referencingFiles",
      nodeId: "/p/a.ts",
      data: { nodes: ["/p/a.ts", "/p/r.ts"], edges: [], parentCounts: { "/p/a.ts": 1 }, nodeMetadata: { "/p/r.ts": { communityId: 1 } }, unusedEdges: [] },
    });
    expect(state().nodes).toEqual(["/p/a.ts", "/p/b.ts", "/p/r.ts"]);
    expect(state().showParents).toBe(true);

    flow("onFindReferences", "/p/a.ts");
    expect(state().showParents).toBe(false);
    postMessage.mockClear();
    flow("onToggleParents", "/p/a.ts");
    expect(state().showParents).toBe(true);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("re-shows parents already fetched, and clearReverseDependencies resets and refreshes", () => {
    open();
    send({ command: "referencingFiles", nodeId: "/p/a.ts", data: { nodes: ["/p/a.ts", "/p/r.ts"], edges: [] } });
    flow("onFindReferences", "/p/a.ts");
    flow("onFindReferences", "/p/a.ts");
    expect(state().showParents).toBe(true);
    send({ command: "clearReverseDependencies" });
    expect(state().showParents).toBe(false);
    expect(postMessage).toHaveBeenLastCalledWith({ command: "refreshGraph" });
  });

  it("expandedGraph merges into the graph and records the expanded node", () => {
    open();
    send({ command: "expandedGraph", nodeId: "/p/b.ts", data: { nodes: ["/p/c.ts"], edges: [] } });
    expect(state().nodes).toEqual(expect.arrayContaining(["/p/a.ts", "/p/c.ts"]));
    expect(state().auto).toBe("/p/b.ts");
  });

  it("an expansion clears its node from the unexpanded ones, even when it brings no dependency (#958)", () => {
    render(React.createElement(App));
    send({ command: "updateGraph", filePath: "/p/a.ts", data: { ...graph, unexpandedNodes: ["/p/b.ts", "/p/c.ts"] } });
    const unexpanded = () => (captured.flow.data as { unexpandedNodes?: string[] }).unexpandedNodes;
    send({ command: "expandedGraph", nodeId: "/p/b.ts", data: { nodes: [], edges: [] } });
    expect(unexpanded()).toEqual(["/p/c.ts"]);
    send({ command: "expandedGraph", nodeId: "/p/c.ts", data: { nodes: ["/p/d.ts"], edges: [{ source: "/p/c.ts", target: "/p/d.ts" }], unexpandedNodes: ["/p/d.ts"] } });
    expect(unexpanded()).toEqual(["/p/d.ts"]);
  });

  it("Find References keeps the unexpanded nodes of the graph (#958)", () => {
    render(React.createElement(App));
    send({ command: "updateGraph", filePath: "/p/a.ts", data: { ...graph, unexpandedNodes: ["/p/b.ts"] } });
    send({ command: "referencingFiles", nodeId: "/p/a.ts", data: { nodes: ["/p/a.ts", "/p/r.ts"], edges: [] } });
    const data = captured.flow.data as { nodes: string[]; unexpandedNodes?: string[] };
    expect(data.nodes).toContain("/p/r.ts");
    expect(data.unexpandedNodes).toEqual(["/p/b.ts"]);
  });

  it("an expansion also clears a listed node it analysed on the way, compared normalized (#958)", () => {
    render(React.createElement(App));
    send({ command: "updateGraph", filePath: "/p/a.ts", data: { ...graph, unexpandedNodes: ["/p/b.ts", "C:\\p\\c.ts", "/p/e.ts"] } });
    // Expanding b reaches the drawn c (Windows spelling, other drive case) and analyses it: c leaves its dependency.
    send({ command: "expandedGraph", nodeId: "/p/b.ts", data: { nodes: ["/p/d.ts"], edges: [{ source: "/p/b.ts", target: "c:/p/c.ts" }, { source: "c:/p/c.ts", target: "/p/d.ts" }] } });
    expect((captured.flow.data as { unexpandedNodes?: string[] }).unexpandedNodes).toEqual(["/p/e.ts"]);
  });

  it("fileGraphControls clicks the expand button of the named node only (#958 E2E driver)", () => {
    open();
    const clicked: string[] = [];
    document.body.insertAdjacentHTML("beforeend", '<div class="react-flow__node" data-id="/p/b.ts"><button aria-label="Expand node"></button></div><div class="react-flow__node" data-id="/p/a.ts"><button aria-label="Collapse node"></button></div>');
    for (const button of document.querySelectorAll<HTMLButtonElement>(".react-flow__node button")) button.addEventListener("click", () => clicked.push(button.closest<HTMLElement>(".react-flow__node")!.dataset.id!));
    send({ command: "fileGraphControls", expand: "/p/a.ts" });
    expect(postMessage).toHaveBeenLastCalledWith({ command: "fileGraphControlsResult", expand: "/p/a.ts", clicked: false });
    send({ command: "fileGraphControls", expand: "/p/b.ts" });
    expect(postMessage).toHaveBeenLastCalledWith({ command: "fileGraphControlsResult", expand: "/p/b.ts", clicked: true });
    expect(clicked).toEqual(["/p/b.ts"]);
    for (const node of document.querySelectorAll(".react-flow__node")) node.remove();
  });

  it("applies filter settings from updateGraph and keeps navigation state on refresh", () => {
    open();
    send({
      command: "updateGraph", filePath: "/p/a.ts", data: graph, expandAll: true, unusedDependencyMode: "dim",
      filterUnused: true, showCommunities: false, hideTypeOnly: true, communityMode: "folder",
    });
    expect(captured.flow).toMatchObject({
      expandAll: true, unusedDependencyMode: "dim", filterUnused: true, showCommunities: false, hideTypeOnly: true, communityMode: "folder",
    });
    send({ command: "updateFilter", filterUnused: false, unusedDependencyMode: "hide", hideTypeOnly: false });
    expect(captured.flow).toMatchObject({ filterUnused: false, unusedDependencyMode: "hide", hideTypeOnly: false });
    send({ command: "updateGraph", filePath: "/p/a.ts", data: graph, isRefresh: true, refreshReason: "manual" });
    expect(state().auto).toBeNull();
  });

  it("empty state keeps the graph when no file is open and drops it otherwise", () => {
    open();
    send({ command: "emptyState", reason: "no-file-open" });
    expect(screen.getByText("No file is currently open")).toBeTruthy();
    expect(state().nodes).toEqual(graph.nodes);
    send({ command: "emptyState", reason: "no-workspace", message: "Open a folder" });
    expect(screen.queryByTestId("rf")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("Open a folder");
  });

  it("ignores the legacy symbol-list message and unknown formats, and switches to the call graph on indexing start", () => {
    open();
    send({ type: "showSymbolList" });
    send({ foo: 1 });
    expect(state().mode).toBe("file");
    send({ type: "callGraphIndexing", status: "progress" });
    expect(screen.getByTestId("rf")).toBeTruthy();
    send({ type: "callGraphIndexing", status: "started" });
    expect(screen.queryByTestId("rf")).toBeNull();
    send({ command: "updateGraph", filePath: "/p/c.ts", data: graph });
    expect(screen.queryByTestId("rf")).toBeNull();
  });

  it("switchViewMode reaches list, symbol, file and architecture views, and ignores an unknown mode", () => {
    open();
    send(symbolMsg({ isRefresh: true }));
    send({ command: "switchViewMode", mode: "list" });
    expect(screen.getByTestId("cards")).toBeTruthy();
    send({ command: "switchViewMode", mode: "symbol" });
    expect(state().mode).toBe("symbol");
    send({ command: "switchViewMode", mode: "bogus" });
    expect(state().mode).toBe("symbol");
    send({ command: "switchViewMode", mode: "file" });
    expect(state().mode).toBe("file");
    send({ command: "switchViewMode", mode: "architecture" });
    expect(screen.getByTestId("arch")).toBeTruthy();
    expect(screen.queryByTestId("rf")).toBeNull();
    (captured.arch.postMessage as (m: unknown) => void)({ command: "ping" });
    expect(postMessage).toHaveBeenLastCalledWith({ command: "ping" });
  });

  it("forwards call graph messages to the extension", () => {
    open();
    (captured.cyto.postMessage as (m: unknown) => void)({ command: "probe" });
    expect(postMessage).toHaveBeenLastCalledWith({ command: "probe" });
  });

  it("architecture view renders without any file graph", () => {
    render(React.createElement(App));
    send({ command: "switchViewMode", mode: "architecture" });
    expect(screen.getByTestId("arch")).toBeTruthy();
  });
});

describe("App symbol views", () => {
  it("a fresh symbolGraph enters symbol mode with the atomic view", () => {
    open();
    send(symbolMsg());
    expect(screen.getByTestId("atomic")).toBeTruthy();
    expect(screen.queryByTestId("rf")).toBeNull();
  });

  it("targetViewMode list shows cards wired to the extension", () => {
    open();
    send(symbolMsg({ targetViewMode: "list", graph: { nodes: [{ id: "x" }], edges: [] } }));
    expect(captured.cards.at(-1)).toMatchObject({ referencingFiles: ["/p/r.ts"], filterUnused: false, showTypes: true });

    cardCall("onSymbolClick", "/p/a.ts", 7);
    expect(postMessage).toHaveBeenLastCalledWith({ command: "openFile", path: "/p/a.ts", line: 7 });
    cardCall("onNavigateToFile", "/p/b.ts");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "drillDown", filePath: "/p/b.ts" });
    cardCall("onToggleFilterUnused");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "enableUnusedFilter" });
    send({ command: "updateFilter", filterUnused: true });
    cardCall("onToggleFilterUnused");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "disableUnusedFilter" });
    cardCall("onShowTypesChange", false);
    expect(lastCards().onShowTypesChange).toBeTypeOf("function");
    cardCall("onRefresh");
    expect(postMessage).toHaveBeenLastCalledWith({ command: "refreshGraph" });
    cardCall("onSwitchToGraphView");
    expect(screen.getByTestId("rf").textContent).toContain('"mode":"symbol"');
    cardCall("onBack");
    expect(state().mode).toBe("file");
  });

  it("symbol mode in list sub-view offers a way back to the graph and to file mode", () => {
    open();
    send(symbolMsg({ targetViewMode: "symbol" }));
    flow("onSwitchToListView");
    expect(screen.getByTestId("cards")).toBeTruthy();
    cardCall("onSwitchToGraphView");
    expect(state().mode).toBe("symbol");
    flow("onSwitchToListView");
    cardCall("onBack");
    expect(state().mode).toBe("file");
  });

  it("a refreshed symbolGraph keeps the mode; one without symbol data renders no symbol view", () => {
    open();
    send({ command: "symbolGraph", filePath: "/p/a.ts", isRefresh: true, graph: { nodes: [], edges: [] } });
    expect(state().mode).toBe("file");
    send({ command: "symbolGraph", filePath: "/p/a.ts", data: { ...graph, incomingDependencies: [{ source: "s", target: "t" }] } });
    expect(screen.queryByTestId("rf")).toBeNull();
    expect(screen.queryByTestId("atomic")).toBeNull();
  });
});
