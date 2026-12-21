import React from "react";

/** Texts of the card the List and Symbol views show for a .NET project file (#960). */
export const PROJECT_VIEW_TEXT = {
  title: "No symbols to list for a project file",
  showFileView: "Show File View",
} as const;

/** Empty state of the List and Symbol views on a project file: says why, offers the File View, never switches silently. */
export const ProjectFileCard: React.FC<{ message: string; onShowFileView: () => void }> = ({ message, onShowFileView }) => (
  <div
    data-testid="project-file-card"
    style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 10, padding: 24, maxWidth: 560, overflowWrap: "anywhere" }}
  >
    <h2 style={{ margin: 0, fontSize: 16 }}>{PROJECT_VIEW_TEXT.title}</h2>
    <p style={{ margin: 0, color: "var(--vscode-descriptionForeground)" }}>{message}</p>
    <button
      type="button"
      onClick={onShowFileView}
      style={{
        padding: "6px 12px",
        borderRadius: 4,
        border: "1px solid var(--vscode-button-border, transparent)",
        background: "var(--vscode-button-background)",
        color: "var(--vscode-button-foreground)",
        cursor: "pointer",
        fontSize: 12,
        fontWeight: 600,
      }}
    >
      {PROJECT_VIEW_TEXT.showFileView}
    </button>
  </div>
);
