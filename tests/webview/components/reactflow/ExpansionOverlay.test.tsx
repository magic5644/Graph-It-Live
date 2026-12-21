// @vitest-environment happy-dom

import { cleanup, fireEvent, render } from "@testing-library/react";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPANSION_TEXT, ExpansionOverlay, type ExpansionState } from "../../../../src/webview/components/reactflow/ExpansionOverlay";
import { NO_DEPENDENCIES_FOUND } from "../../../../src/shared/constants";

afterEach(() => cleanup());

const overlay = (state: Partial<ExpansionState>, onCancel = vi.fn()) =>
  render(React.createElement(ExpansionOverlay, { state: { nodeId: "C:\\w\\Program.cs", status: "started", ...state }, onCancel }));

describe("ExpansionOverlay", () => {
  it.each([
    ["started", EXPANSION_TEXT.running],
    ["in-progress", EXPANSION_TEXT.running],
    ["completed", EXPANSION_TEXT.completed],
    ["cancelled", EXPANSION_TEXT.cancelled],
    ["error", EXPANSION_TEXT.error],
    ["skipped", EXPANSION_TEXT.skipped],
  ] as const)("names the %s status in English, with the file name", (status, label) => {
    const { getByText } = overlay({ status });
    expect(getByText(label)).toBeTruthy();
    expect(getByText("Program.cs")).toBeTruthy();
  });

  it("says it is discovering while running without totals, and cancels the node", () => {
    const onCancel = vi.fn();
    const { getByText } = overlay({ status: "started" }, onCancel);
    expect(getByText(EXPANSION_TEXT.discovering)).toBeTruthy();
    fireEvent.click(getByText(EXPANSION_TEXT.cancel));
    expect(onCancel).toHaveBeenCalledWith("C:\\w\\Program.cs");
  });

  it("shows the completion message of an empty expansion and no button (#958, #960)", () => {
    const { getByText, queryByText, queryByRole } = overlay({ status: "completed", message: NO_DEPENDENCIES_FOUND });
    expect(getByText(NO_DEPENDENCIES_FOUND)).toBeTruthy();
    expect(queryByText(EXPANSION_TEXT.discovering)).toBeNull();
    expect(queryByRole("button")).toBeNull();
  });

  it.each(["completed", "cancelled"] as const)("%s has no button", (status) => {
    expect(overlay({ status }).queryByRole("button")).toBeNull();
  });

  it("running has Cancel only, role status and polite", () => {
    const { getByRole, queryByText } = overlay({ status: "started" });
    expect(getByRole("button").textContent).toBe(EXPANSION_TEXT.cancel);
    expect(queryByText(EXPANSION_TEXT.dismiss)).toBeNull();
    expect(getByRole("status").getAttribute("aria-live")).toBe("polite");
  });

  it.each(["error", "skipped"] as const)("%s has Dismiss, role alert, and Dismiss does not cancel (#960)", (status) => {
    const onCancel = vi.fn();
    const onDismiss = vi.fn();
    const { getByRole } = render(React.createElement(ExpansionOverlay, { state: { nodeId: "/w/Big.cs", status, message: "Skipped: Big.cs is too large" }, onCancel, onDismiss }));
    expect(getByRole("alert")).toBeTruthy();
    fireEvent.click(getByRole("button", { name: EXPANSION_TEXT.dismiss }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("skipped shows title, message and warning colour; error uses the error colour", () => {
    const skipped = overlay({ status: "skipped", message: "Skipped: Big.cs is too large to analyse" });
    expect(skipped.getByText("Skipped: Big.cs is too large to analyse").style.color).toBe("var(--vscode-editorWarning-foreground)");
    cleanup();
    expect(overlay({ status: "error", message: "boom" }).getByText("boom").style.color).toBe("var(--vscode-errorForeground)");
  });

  it("is an in-flow card that wraps long text and a hostile name instead of clipping (style contract, #960)", () => {
    const long = `Skipped: ${"x".repeat(300)}\u202E.cs`;
    const { getByRole, getByText } = overlay({ status: "skipped", message: long });
    const card = getByRole("alert");
    expect(card.style.position).toBe("");
    expect(card.style.maxWidth).toBe("100%");
    expect(card.style.minWidth).toBe("min(260px, 100%)");
    expect(card.style.flexWrap).toBe("wrap");
    const column = getByText(long).parentElement as HTMLElement;
    expect(column.style.minWidth).toBe("0");
    expect(column.style.overflowWrap).toBe("anywhere");
    expect(getByText(long).style.whiteSpace).not.toBe("nowrap");
    expect(getByRole("button").style.flexShrink).toBe("0");
  });

  it.each([
    ["started", true], ["in-progress", true], ["completed", false], ["cancelled", false], ["error", false],
  ] as const)("shows the spinner only while running (%s) (#958)", (status, running) => {
    expect(overlay({ status }).queryByTestId("expansion-spinner") !== null).toBe(running);
  });

  it("counts processed nodes over the total", () => {
    expect(overlay({ status: "in-progress", processed: 3, total: 9 }).getByText("3 / 9")).toBeTruthy();
  });
});
