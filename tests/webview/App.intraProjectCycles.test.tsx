// @vitest-environment happy-dom

import React, { type ComponentType } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/webview/components/ReactFlowGraph", () => ({
  default: ({ showIntraProjectCycles }: { showIntraProjectCycles?: boolean }) => (
    <output data-testid="intra">{String(showIntraProjectCycles)}</output>
  ),
}));
vi.mock("../../src/webview/components/AtomicSymbolGraph", () => ({ AtomicSymbolGraph: () => null }));
vi.mock("../../src/webview/components/cytoscape/CytoscapeGraph", () => ({ CytoscapeGraph: () => null }));
vi.mock("../../src/webview/components/SymbolCardView", () => ({ default: () => null }));

let App: ComponentType;
beforeAll(async () => {
  Object.defineProperty(globalThis, "acquireVsCodeApi", { configurable: true, value: () => ({ postMessage: vi.fn() }) });
  ({ default: App } = await import("../../src/webview/App"));
});
afterEach(cleanup);

const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent("message", { data })); });
const graph = { nodes: ["/p/a.cs"], edges: [] };

/** #899: the setting reaches the graph from both messages; absent keeps the last value, the default is false. */
describe("App showIntraProjectCycles", () => {
  it("defaults to false, follows updateGraph and updateFilter, and ignores a message without the field", () => {
    render(React.createElement(App));
    send({ command: "updateGraph", filePath: "/p/a.cs", data: graph });
    expect(screen.getByTestId("intra").textContent).toBe("false");
    send({ command: "updateGraph", filePath: "/p/a.cs", data: graph, showIntraProjectCycles: true });
    expect(screen.getByTestId("intra").textContent).toBe("true");
    send({ command: "updateFilter", filterUnused: false, showIntraProjectCycles: false });
    expect(screen.getByTestId("intra").textContent).toBe("false");
    send({ command: "updateFilter", filterUnused: false, showIntraProjectCycles: true });
    send({ command: "updateFilter", filterUnused: false });
    expect(screen.getByTestId("intra").textContent).toBe("true");
  });
});
