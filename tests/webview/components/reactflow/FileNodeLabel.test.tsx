// @vitest-environment happy-dom
import { cleanup, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileNode, type FileNodeData } from '@/webview/components/reactflow/FileNode';

vi.mock('reactflow', () => ({ Handle: () => null, Position: { Left: 'left', Right: 'right' } }));
afterEach(cleanup);

const noop = () => {};
const data = (label: string, fullPath: string): FileNodeData => ({
  label, fullPath, isRoot: false, isParent: false, isInCycle: false, hasChildren: false, isExpanded: false,
  hasReferencingFiles: false, isParentsVisible: false, onNodeClick: noop,
  onDrillDown: noop, onFindReferences: noop, onToggle: noop, onExpandRequest: noop,
});

describe('FileNode label', () => {
  it.each(['a.ts', '@calcom/lib/bookings/getLabelValueMapFromResponses'])('stays inside its box, cut by an ellipsis, with the full path as tooltip: %s', (label) => {
    const fullPath = `/w/${label}`;
    render(<FileNode {...({ id: label, data: data(label, fullPath) } as unknown as React.ComponentProps<typeof FileNode>)} />);
    const text = screen.getByText(label);
    expect(text.style.overflow).toBe('hidden');
    expect(text.style.textOverflow).toBe('ellipsis');
    expect(text.style.whiteSpace).toBe('nowrap');
    expect(screen.getByTitle(fullPath).contains(text)).toBe(true);
  });
});
