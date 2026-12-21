// @vitest-environment happy-dom
import { cleanup, fireEvent, render } from "@testing-library/react";
import React from "react";
import { ReactFlowProvider } from "reactflow";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupNode } from "../../../../src/webview/components/reactflow/GroupNode";
import type { GroupNodeData } from "../../../../src/webview/components/reactflow/groupContains";

afterEach(cleanup);

const view = (over: Partial<GroupNodeData> = {}) => {
  const onToggle = vi.fn();
  const data: GroupNodeData = { label: "Algorithms/", groupId: "group:/w/A.csproj/Algorithms", fileCount: 80, expanded: false, onToggle, ...over };
  const props = { id: data.groupId, data } as unknown as React.ComponentProps<typeof GroupNode>;
  const utils = render(<ReactFlowProvider><GroupNode {...props} /></ReactFlowProvider>);
  return { ...utils, onToggle, button: utils.getByRole("button") };
};

describe("GroupNode", () => {
  it("is a button that toggles on click; Enter and Space activate it natively", () => {
    const { button, onToggle } = view();
    fireEvent.click(button);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(button.tagName).toBe("BUTTON");
    expect((button as HTMLButtonElement).type).toBe("button");
  });

  it("double-click does nothing beyond the two clicks it contains", () => {
    const { button, onToggle } = view();
    fireEvent.doubleClick(button);
    expect(onToggle).not.toHaveBeenCalled();
  });

  it("says collapsed or expanded in text glyph, aria-expanded and aria-label (colour is not the only key)", () => {
    const closed = view();
    expect(closed.button.getAttribute("aria-expanded")).toBe("false");
    expect(closed.button.getAttribute("aria-label")).toBe("Algorithms folder, 80 compiled files, collapsed");
    expect(closed.button.textContent).toContain("▸ Algorithms/ · 80 files");
    expect(closed.button.title).toBe("Algorithms/ · 80 files");
    expect(closed.button.style.border).toContain("dashed");
    cleanup();
    const open = view({ expanded: true });
    expect(open.button.getAttribute("aria-expanded")).toBe("true");
    expect(open.button.getAttribute("aria-label")).toContain("expanded");
    expect(open.button.textContent).toContain("▾");
  });

  it("keeps a long folder name whole in title and aria-label while the visible text is cut by CSS", () => {
    const label = `${"x".repeat(80)}/`;
    const { button } = view({ label });
    expect(button.title).toContain(label);
    expect(button.getAttribute("aria-label")).toContain("x".repeat(80));
    expect(button.style.textOverflow).toBe("ellipsis");
    expect(button.style.overflow).toBe("hidden");
  });

  it("exposes its id, label and count for the E2E read-out", () => {
    const { button } = view();
    expect(button.dataset).toMatchObject({ groupId: "group:/w/A.csproj/Algorithms", groupLabel: "Algorithms/", fileCount: "80" });
  });
});
