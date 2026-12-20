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
  ] as const)("names the %s status in English, with the file name", (status, label) => {
    const { getByText } = overlay({ status });
    expect(getByText(label)).toBeTruthy();
    expect(getByText("Program.cs")).toBeTruthy();
    expect(getByText(EXPANSION_TEXT.cancel)).toBeTruthy();
  });

  it("says it is discovering while running without totals, and cancels the node", () => {
    const onCancel = vi.fn();
    const { getByText } = overlay({ status: "started" }, onCancel);
    expect(getByText(EXPANSION_TEXT.discovering)).toBeTruthy();
    fireEvent.click(getByText(EXPANSION_TEXT.cancel));
    expect(onCancel).toHaveBeenCalledWith("C:\\w\\Program.cs");
  });

  it("shows the completion message of an empty expansion and disables Cancel (#958)", () => {
    const { getByText, queryByText } = overlay({ status: "completed", message: NO_DEPENDENCIES_FOUND });
    expect(getByText(NO_DEPENDENCIES_FOUND)).toBeTruthy();
    expect(queryByText(EXPANSION_TEXT.discovering)).toBeNull();
    expect((getByText(EXPANSION_TEXT.cancel) as HTMLButtonElement).disabled).toBe(true);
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
