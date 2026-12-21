import React from 'react';
import { Handle, Position, type NodeProps } from 'reactflow';
import { LANGUAGE_COLORS } from '../../../shared/constants';
import type { GroupNodeData } from './groupContains';

/** Texts of the folder group node (#960). */
export const GROUP_TEXT = {
  ariaLabel: (label: string, files: number, expanded: boolean): string =>
    `${label.replace(/\/$/, '')} folder, ${files} compiled files, ${expanded ? 'expanded' : 'collapsed'}`,
  title: (label: string, files: number): string => `${label} · ${files} files`,
} as const;

/** A folder of compiled files: one click, Enter or Space shows or hides them; no drill-down. */
export const GroupNode = React.memo<NodeProps<GroupNodeData>>(function GroupNode({ data }) {
  const border = LANGUAGE_COLORS.csharp;
  const text = GROUP_TEXT.title(data.label, data.fileCount);
  return (
    <button
      type="button"
      data-group-id={data.groupId}
      data-group-label={data.label}
      data-file-count={data.fileCount}
      aria-expanded={data.expanded}
      aria-label={GROUP_TEXT.ariaLabel(data.label, data.fileCount, data.expanded)}
      title={text}
      onClick={(event) => { event.stopPropagation(); data.onToggle(); }}
      onDoubleClick={(event) => event.stopPropagation()}
      className="gil-group-node"
      style={{
        position: 'relative',
        width: '100%',
        height: '100%',
        padding: '0 10px',
        textAlign: 'left',
        cursor: 'pointer',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        fontSize: 12,
        color: 'var(--vscode-editor-foreground)',
        background: 'var(--vscode-editor-background)',
        border: `2px dashed ${border}`,
        borderRadius: 6,
        boxShadow: `4px 4px 0 ${border}`,
      }}
    >
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
      {data.expanded ? '▾' : '▸'} {text}
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
    </button>
  );
});
