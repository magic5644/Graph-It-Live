// @vitest-environment happy-dom

import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { UNUSED_REFERENCE_NOTE, type ArchitectureUnit, type DotnetReferenceFindings } from "@/shared/architecture-model";
import { DotnetFindingsPanel, findingsCounter, FINDINGS_SHOWN } from "@/webview/components/architecture/DotnetFindings";

const units = [
  { key: "Web", name: "Web", folder: "Web", fileCount: 1, internalEdgeCount: 0, layer: 1, role: "library", confidence: "inferred", evidence: [] },
] as unknown as ArchitectureUnit[];

const undeclared = (index: number, extra: object = {}) => ({
  sourceProject: "Web", targetProject: `T${index}`, declaredIn: "Web/Web.csproj", fileEdgeCount: 2, confidence: "high" as const,
  example: { source: "Web/C.cs", target: `T${index}/A.cs`, line: 2 }, ...extra,
});
const unused = (index: number) => ({ sourceProject: "Web", targetProject: `U${index}`, declaredIn: "Web/Web.csproj", confidence: "low" as const });

describe("DotnetFindingsPanel (#898)", () => {
  afterEach(cleanup);

  it("renders nothing without findings: no .NET, undefined, or two empty lists", () => {
    for (const findings of [undefined, { undeclared: [], unused: [] }]) {
      const { container } = render(<DotnetFindingsPanel findings={findings} units={units} />);
      expect(container.innerHTML).toBe("");
    }
    expect(findingsCounter(undefined)).toEqual({ undeclared: 0, unused: 0 });
  });

  it("lists an undeclared finding with the sign, the words, the fix and the example; an example without a line prints no colon", () => {
    const findings: DotnetReferenceFindings = {
      undeclared: [undeclared(1), undeclared(2, { confidence: "medium", example: { source: "Web/D.cs", target: "T2/B.cs" } })], unused: [],
    };
    render(<DotnetFindingsPanel findings={findings} units={units} />);
    const items = document.querySelectorAll("[data-undeclared-finding]");
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toBe("! Web → T1: 2 file pairs, undeclared (high confidence). Fix: add a ProjectReference to T1 in Web/Web.csproj"
      + "e.g. Web/C.cs → T1/A.cs:2");
    expect(items[1].textContent).toContain("(a build file or import may already add it)");
    expect(items[1].textContent).toContain("e.g. Web/D.cs → T2/B.cs");
    expect(items[1].textContent).not.toContain("B.cs:");
    expect(screen.getByText(/2 undeclared · 0 unused/)).toBeTruthy();
    expect(document.querySelector("[data-unused-note]")).toBeNull();
  });

  it("lists unused references as low confidence with the note, never a fix", () => {
    render(<DotnetFindingsPanel findings={{ undeclared: [], unused: [unused(1)] }} units={units} />);
    expect(document.querySelector("[data-unused-note]")?.textContent).toBe(UNUSED_REFERENCE_NOTE);
    expect(screen.getByRole("list", { name: "Unused project references" }).textContent)
      .toBe("Web → U1: declared in Web/Web.csproj, no file uses it (unused?, low confidence)");
    expect(document.querySelector("[data-finding-fix]")).toBeNull();
    expect(screen.queryByRole("list", { name: "Undeclared project references" })).toBeNull();
  });

  it("past 50 findings shows 50 of each kind, then every one after Show all", () => {
    const many = { undeclared: Array.from({ length: FINDINGS_SHOWN + 1 }, (_, index) => undeclared(index)), unused: Array.from({ length: FINDINGS_SHOWN + 2 }, (_, index) => unused(index)) };
    render(<DotnetFindingsPanel findings={many} units={units} />);
    expect(document.querySelectorAll("[data-undeclared-finding]")).toHaveLength(FINDINGS_SHOWN);
    expect(document.querySelectorAll("[data-unused-finding]")).toHaveLength(FINDINGS_SHOWN);
    fireEvent.click(screen.getByRole("button", { name: "Show all (3 more)" }));
    expect(document.querySelectorAll("[data-undeclared-finding]")).toHaveLength(FINDINGS_SHOWN + 1);
    expect(document.querySelectorAll("[data-unused-finding]")).toHaveLength(FINDINGS_SHOWN + 2);
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });

  it("offers no Show all at exactly 50", () => {
    render(<DotnetFindingsPanel findings={{ undeclared: Array.from({ length: FINDINGS_SHOWN }, (_, index) => undeclared(index)), unused: [] }} units={units} />);
    expect(screen.queryByRole("button", { name: /Show all/ })).toBeNull();
  });
});
