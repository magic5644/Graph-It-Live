import { useState } from "react";
import type { ArchitectureUnit, DotnetReferenceFindings } from "../../../shared/architecture-model";
import { UNUSED_REFERENCE_NOTE } from "../../../shared/architecture-model";
import { unitDisplayName } from "../../../shared/unitDisplayName";

/** Findings listed before "show all": the list stays readable on a solution with hundreds. */
export const FINDINGS_SHOWN = 50;

const nameOf = (units: readonly ArchitectureUnit[], key: string) => {
  const unit = units.find((entry) => entry.key === key);
  return unit === undefined ? key : unitDisplayName(unit);
};
const pairs = (count: number) => `${count} file pair${count === 1 ? "" : "s"}`;

/** The header counter's tail: ` · K undeclared · L unused refs`, only the kinds that exist; empty without findings. */
export function findingsCounter(findings: DotnetReferenceFindings | undefined): { undeclared: number; unused: number } {
  return { undeclared: findings?.undeclared.length ?? 0, unused: findings?.unused.length ?? 0 };
}

/**
 * C# project reference findings (#898), at the Units level: projects that use another with no ProjectReference path
 * (high or medium confidence, with the fix), then references no file uses (low confidence: never a verdict).
 * Words and a `!` sign carry the meaning, never colour alone.
 */
export function DotnetFindingsPanel({ findings, units }: Readonly<{ findings: DotnetReferenceFindings | undefined; units: readonly ArchitectureUnit[] }>) {
  const [all, setAll] = useState(false);
  const { undeclared, unused } = findingsCounter(findings);
  if (!findings || undeclared + unused === 0) return null;
  const cut = (items: readonly unknown[]) => (all ? items.length : FINDINGS_SHOWN);
  const hidden = Math.max(0, undeclared - FINDINGS_SHOWN) + Math.max(0, unused - FINDINGS_SHOWN);
  return (
    <details data-dotnet-findings style={{ margin: "4px 0", fontSize: 12 }}>
      <summary style={{ cursor: "pointer" }}>
        C# project references: {undeclared} undeclared · {unused} unused (low confidence)
      </summary>
      {undeclared > 0 && (
        <ul aria-label="Undeclared project references" style={{ margin: "2px 0", paddingLeft: 16 }}>
          {findings.undeclared.slice(0, cut(findings.undeclared)).map((finding) => (
            <li key={`${finding.sourceProject}>${finding.targetProject}`} data-undeclared-finding data-confidence={finding.confidence}>
              <span aria-hidden="true">! </span>
              {nameOf(units, finding.sourceProject)} → {nameOf(units, finding.targetProject)}: {pairs(finding.fileEdgeCount)}, undeclared ({finding.confidence} confidence).{" "}
              <span data-finding-fix>Fix: add a ProjectReference to {nameOf(units, finding.targetProject)} in {finding.declaredIn}</span>
              {finding.confidence === "medium" && " (a build file or import may already add it)"}
              <div style={{ color: "var(--vscode-descriptionForeground)" }}>
                e.g. {finding.example.source} → {finding.example.target}{finding.example.line === undefined ? "" : `:${finding.example.line}`}
              </div>
            </li>
          ))}
        </ul>
      )}
      {unused > 0 && (
        <>
          <div data-unused-note style={{ color: "var(--vscode-descriptionForeground)" }}>{UNUSED_REFERENCE_NOTE}</div>
          <ul aria-label="Unused project references" style={{ margin: "2px 0", paddingLeft: 16 }}>
            {findings.unused.slice(0, cut(findings.unused)).map((finding) => (
              <li key={`${finding.sourceProject}>${finding.targetProject}`} data-unused-finding>
                {nameOf(units, finding.sourceProject)} → {nameOf(units, finding.targetProject)}: declared in {finding.declaredIn}, no file uses it (unused?, low confidence)
              </li>
            ))}
          </ul>
        </>
      )}
      {hidden > 0 && !all && (
        <button type="button" data-findings-all onClick={() => setAll(true)} style={{ padding: 0, border: "none", background: "none", font: "inherit", color: "var(--vscode-textLink-foreground)", cursor: "pointer" }}>
          Show all ({hidden} more)
        </button>
      )}
    </details>
  );
}
