// @vitest-environment happy-dom

import React, { type ComponentType } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../src/webview/components/ReactFlowGraph", () => ({ default: () => null }));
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
const symbolGraph = (filePath: string, incomingScan?: unknown) => ({
  command: "symbolGraph",
  filePath,
  graph: { nodes: [], edges: [], cycles: [] },
  breadcrumb: { segments: [] },
  data: { nodes: [filePath], edges: [], symbolData: { symbols: [], dependencies: [] }, incomingScan },
});
const ID = "incoming-scan-notice";

describe("App incoming scan notice (#912)", () => {
  it("shows the line when present, hides it when absent, clears it on the next file", () => {
    render(React.createElement(App));
    send({ command: "updateGraph", filePath: "/p/a.cs", data: { nodes: ["/p/a.cs"], edges: [] } });
    expect(screen.queryByTestId(ID)).toBeNull();
    send(symbolGraph("/p/a.cs", { scanned: 200, total: 250, failed: 1 }));
    expect(screen.getByTestId(ID).textContent).toBe("Incoming links: scanned 200 of 250 referencing files (1 failed)");
    expect(screen.getByTestId(ID).tagName).toBe("OUTPUT"); // implicit role=status
    send(symbolGraph("/p/b.cs"));
    expect(screen.queryByTestId(ID)).toBeNull();
  });
});
