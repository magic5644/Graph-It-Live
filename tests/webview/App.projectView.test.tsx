// @vitest-environment happy-dom

import React, { type ComponentType } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PROJECT_FILE_VIEW_TEXT } from "../../src/shared/constants";
import { PROJECT_VIEW_TEXT } from "../../src/webview/components/ProjectFileCard";

const postMessage = vi.hoisted(() => vi.fn());
vi.mock("../../src/webview/components/ReactFlowGraph", () => ({ default: () => <output data-testid="rf" /> }));
vi.mock("../../src/webview/components/AtomicSymbolGraph", () => ({ AtomicSymbolGraph: () => <output data-testid="atomic" /> }));
vi.mock("../../src/webview/components/cytoscape/CytoscapeGraph", () => ({ CytoscapeGraph: () => null }));
vi.mock("../../src/webview/components/SymbolCardView", () => ({ default: () => <output data-testid="cards">0 symbols</output> }));

let App: ComponentType;
beforeAll(async () => {
  Object.defineProperty(globalThis, "acquireVsCodeApi", { configurable: true, value: () => ({ postMessage }) });
  ({ default: App } = await import("../../src/webview/App"));
});
afterEach(() => { cleanup(); postMessage.mockClear(); });

const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent("message", { data })); });
const project = "/p/App/App.csproj";
const message = PROJECT_FILE_VIEW_TEXT("App/App.csproj");
const unsupported = (requestedMode: "list" | "symbol") => ({ command: "viewUnsupported", filePath: project, requestedMode, message });
const open = () => {
  render(React.createElement(App));
  send({ command: "updateGraph", filePath: project, data: { nodes: [project], edges: [] } });
};

describe("App viewUnsupported (#960)", () => {
  it.each(["list", "symbol"] as const)("shows the card in %s view with the message, never the symbol list", (mode) => {
    open();
    send(unsupported(mode));
    expect(screen.getByText(PROJECT_VIEW_TEXT.title)).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByTestId("cards")).toBeNull();
    expect(screen.queryByTestId("rf")).toBeNull();
    expect(document.body.textContent).not.toContain("0 symbols");
    expect(document.body.textContent).not.toContain("No exported symbols found");
  });

  it("shows the card even when no graph arrived before it", () => {
    render(React.createElement(App));
    send(unsupported("list"));
    expect(screen.getByText(PROJECT_VIEW_TEXT.title)).toBeTruthy();
  });

  it("Show File View asks the extension for the file view and leaves the card", () => {
    open();
    send(unsupported("list"));
    fireEvent.click(screen.getByText(PROJECT_VIEW_TEXT.showFileView));
    expect(postMessage).toHaveBeenLastCalledWith({ command: "switchMode", mode: "file" });
    expect(screen.queryByText(PROJECT_VIEW_TEXT.title)).toBeNull();
    expect(screen.getByTestId("rf")).toBeTruthy();
  });

  it.each([
    ["the next symbolGraph", { command: "symbolGraph", filePath: "/p/a.cs", graph: { nodes: [], edges: [], cycles: [] }, breadcrumb: { segments: [] }, data: { nodes: ["/p/a.cs"], edges: [], symbolData: { symbols: [], dependencies: [] } } }],
    ["a navigating updateGraph", { command: "updateGraph", filePath: "/p/a.cs", data: { nodes: ["/p/a.cs"], edges: [] } }],
    ["switchViewMode", { command: "switchViewMode", mode: "file" }],
  ])("clears the card on %s", (_name, next) => {
    open();
    send(unsupported("symbol"));
    send(next);
    expect(screen.queryByText(PROJECT_VIEW_TEXT.title)).toBeNull();
  });

  it("keeps the card through a watcher refresh of the same file", () => {
    open();
    send(unsupported("list"));
    send({ command: "updateGraph", filePath: project, isRefresh: true, refreshReason: "fileChange", data: { nodes: [project], edges: [] } });
    expect(screen.getByText(PROJECT_VIEW_TEXT.title)).toBeTruthy();
  });
});

describe("App fileGraphControls toggleGroup (#960)", () => {
  const groupButton = (id: string) => {
    const button = document.createElement("button");
    button.dataset.groupId = id;
    button.dataset.groupLabel = "Algorithms/";
    button.dataset.fileCount = "80";
    button.setAttribute("aria-expanded", "false");
    button.addEventListener("click", () => button.setAttribute("aria-expanded", "true"));
    document.body.append(button);
    return button;
  };
  afterEach(() => { document.body.querySelectorAll("button[data-group-id]").forEach((b) => b.remove()); vi.useRealTimers(); });

  it("clicks the group and acks with the read-out; an unknown id is acked clicked:false and nothing is clicked", () => {
    vi.useFakeTimers();
    open();
    const button = groupButton("group:/p/App/Algorithms");
    send({ command: "fileGraphControls", toggleGroup: "group:/nope" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ command: "fileGraphControlsResult", toggleGroup: "group:/nope", clicked: false }));
    expect(button.getAttribute("aria-expanded")).toBe("false");

    send({ command: "fileGraphControls", toggleGroup: "group:/p/App/Algorithms" });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(postMessage).toHaveBeenLastCalledWith({
      command: "fileGraphControlsResult", toggleGroup: "group:/p/App/Algorithms", clicked: true,
      groups: [{ label: "Algorithms/", files: 80, expanded: true }], visibleFileNodes: 0,
    });
  });
});
