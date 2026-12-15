/**
 * PreToolUse hint hook (.claude/hooks/graph-it-hint.mjs): one reminder per session,
 * only for code reads or raw searches, only when the graph-it index is stale.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CODE_EXTENSIONS, HINT, isIndexStale, isRelevant, run } from '../../.claude/hooks/graph-it-hint.mjs';
import { SUPPORTED_FILE_EXTENSIONS } from '../../src/shared/constants';

let root: string;
const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' });
const writeMeta = (mtimeSec: number) => {
  const meta = path.join(root, '.graph-it', 'cache', 'meta.json');
  mkdirSync(path.dirname(meta), { recursive: true });
  writeFileSync(meta, '{}');
  utimesSync(meta, mtimeSec, mtimeSec);
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'graph-it-hint-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('graph-it-hint', () => {
  it('lists exactly the extensions the analyzer supports', () => {
    expect([...CODE_EXTENSIONS].sort()).toEqual([...SUPPORTED_FILE_EXTENSIONS].sort());
  });

  it('is relevant for code reads and raw searches only', () => {
    expect(isRelevant({ tool_name: 'Read', tool_input: { file_path: 'src/a.mts' } })).toBe(true);
    expect(isRelevant({ tool_name: 'Glob', tool_input: { pattern: 'src\\**\\*.{ts,tsx}' } })).toBe(true);
    expect(isRelevant({ tool_name: 'Bash', tool_input: { command: 'cd src && rg foo' } })).toBe(true);
    expect(isRelevant({ tool_name: 'Read', tool_input: { file_path: 'README.md' } })).toBe(false);
    expect(isRelevant({ tool_name: 'Bash', tool_input: { command: 'npm test' } })).toBe(false);
    expect(isRelevant({ tool_name: 'Bash', tool_input: {} })).toBe(false);
  });

  it('treats a missing index as stale, even outside git', () => {
    expect(isIndexStale(root)).toBe(true);
    writeMeta(Date.now() / 1000);
    expect(isIndexStale(root)).toBe(false);
  });

  it('is stale when a changed code file is newer than the index', () => {
    git('init', '-q');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    writeMeta(Date.now() / 1000 + 60);
    writeFileSync(path.join(root, 'a.ts'), '');
    expect(isIndexStale(root)).toBe(false);
    utimesSync(path.join(root, 'a.ts'), Date.now() / 1000 + 120, Date.now() / 1000 + 120);
    expect(isIndexStale(root)).toBe(true);
  });

  it('hints once per session, then stays silent', () => {
    const input = { tool_name: 'Read', tool_input: { file_path: 'a.ts' }, session_id: `t-${path.basename(root)}` };
    expect(run(input, root)?.hookSpecificOutput.additionalContext).toBe(HINT);
    expect(run(input, root)).toBeUndefined();
    rmSync(path.join(tmpdir(), `graph-it-hint-${input.session_id.replaceAll(/[^\w-]/g, '_')}`), { force: true });
  });

  it('stays silent when the call is not relevant or the index is fresh', () => {
    expect(run({ tool_name: 'Read', tool_input: { file_path: 'a.md' }, session_id: 'x' }, root)).toBeUndefined();
    writeMeta(Date.now() / 1000);
    expect(run({ tool_name: 'Read', tool_input: { file_path: 'a.ts' }, session_id: `f-${path.basename(root)}` }, root)).toBeUndefined();
  });
});
