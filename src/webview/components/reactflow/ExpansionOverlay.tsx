import React from 'react';

export interface ExpansionState {
  nodeId: string;
  status: 'started' | 'in-progress' | 'completed' | 'cancelled' | 'error' | 'skipped';
  processed?: number;
  total?: number;
  message?: string;
}

/** User-facing texts of the expansion overlay. */
export const EXPANSION_TEXT = {
  running: 'Expanding',
  completed: 'Expansion complete',
  cancelled: 'Expansion cancelled',
  error: 'Expansion failed',
  skipped: 'Expansion skipped',
  dismiss: 'Dismiss',
  idle: 'Expansion',
  discovering: 'Discovering dependencies…',
  cancel: 'Cancel',
  expandingAll: 'Expanding all nodes…',
} as const;

const messageColor = (status: ExpansionState['status']): string => {
  if (status === 'error') return 'var(--vscode-errorForeground)';
  if (status === 'skipped') return 'var(--vscode-editorWarning-foreground)';
  return 'var(--vscode-descriptionForeground)';
};

export const ExpansionOverlay: React.FC<{
  state: ExpansionState;
  onCancel?: (nodeId?: string) => void;
  onDismiss?: () => void;
}> = ({ state, onCancel, onDismiss }) => {
  const isRunning = state.status === 'started' || state.status === 'in-progress';
  const processed = typeof state.processed === 'number' ? state.processed : undefined;
  const total = typeof state.total === 'number' ? state.total : undefined;
  const showTotals = (typeof processed === 'number' && processed > 0) || (typeof total === 'number' && total > 0);

  const statusLabel: string = (() => {
    switch (state.status) {
      case 'started':
      case 'in-progress':
        return EXPANSION_TEXT.running;
      case 'completed':
        return EXPANSION_TEXT.completed;
      case 'cancelled':
        return EXPANSION_TEXT.cancelled;
      case 'error':
        return EXPANSION_TEXT.error;
      case 'skipped':
        return EXPANSION_TEXT.skipped;
      default:
        return EXPANSION_TEXT.idle;
    }
  })();

  const fileLabel = state.nodeId.split(/[/\\]/).pop() || state.nodeId;

  const isSticky = state.status === 'error' || state.status === 'skipped';

  return (
    <div
      role={isSticky ? 'alert' : 'status'}
      aria-live={isSticky ? undefined : 'polite'}
      style={{
        flex: '0 0 auto',
        pointerEvents: 'auto',
        boxSizing: 'border-box',
        flexWrap: 'wrap',
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        padding: '10px 12px',
        borderRadius: 6,
        background: 'var(--vscode-editor-background)',
        border: '1px solid var(--vscode-focusBorder)',
        boxShadow: '0 6px 18px rgba(0,0,0,0.25)',
        minWidth: 'min(260px, 100%)',
        maxWidth: '100%',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flex: 1, minWidth: 0 }}>
        {isRunning && (
          <div
            data-testid="expansion-spinner"
            style={{
              width: 14,
              height: 14,
              borderRadius: '50%',
              border: '2px solid var(--vscode-editor-foreground)',
              borderTopColor: 'transparent',
              animation: 'gil-spin 0.9s linear infinite',
            }}
          />
        )}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, overflowWrap: 'anywhere' }}>
          <span style={{ fontWeight: 600 }}>{statusLabel}</span>
          <span style={{ fontSize: 12, color: 'var(--vscode-descriptionForeground)' }}>{fileLabel}</span>
          {showTotals && (
            <span style={{ fontSize: 12, color: 'var(--vscode-descriptionForeground)' }}>
              {typeof processed === 'number' ? processed : '?'}
              {typeof total === 'number' ? ` / ${total}` : ''}
            </span>
          )}
          {!showTotals && isRunning && (
            <span style={{ fontSize: 12, color: 'var(--vscode-descriptionForeground)' }}>
              {EXPANSION_TEXT.discovering}
            </span>
          )}
          {state.message && (
            <span
              style={{
                fontSize: 12,
                color: messageColor(state.status),
              }}
            >
              {state.message}
            </span>
          )}
        </div>
      </div>
      {(isRunning || isSticky) && (
        <button
          type="button"
          onClick={() => (isRunning ? onCancel?.(state.nodeId) : onDismiss?.())}
          style={{
            flexShrink: 0,
            padding: '6px 10px',
            borderRadius: 4,
            border: '1px solid var(--vscode-button-border, transparent)',
            background: isRunning ? 'var(--vscode-button-background)' : 'var(--vscode-button-secondaryBackground)',
            color: isRunning ? 'var(--vscode-button-foreground)' : 'var(--vscode-button-secondaryForeground)',
            cursor: 'pointer',
            fontSize: 12,
            fontWeight: 600,
          }}
        >
          {isRunning ? EXPANSION_TEXT.cancel : EXPANSION_TEXT.dismiss}
        </button>
      )}
    </div>
  );
};

