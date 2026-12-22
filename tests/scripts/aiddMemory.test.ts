/** Budget and usefulness checks of agent memories (scripts/aidd-memory.mjs). */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { LIMITS, checkMemory, main, usage } from '../../scripts/aidd-memory.mjs';

const AGENT = 'sophie-code-reviewer';
let dir: string;
const write = (file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aidd-memory-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('agent memory check', () => {
  it('passes a small memory filed by topic with its topic files linked', () => {
    write(`${AGENT}/MEMORY.md`, '# Memory\n## Paths\n- a fact [#12]\n- [paths.md](paths.md): open it for Windows paths\n');
    write(`${AGENT}/paths.md`, 'x');
    expect(main([], dir)).toEqual({ code: 0, out: 'Agent memories within budget.' });
  });

  it('names each excess: lines, bytes, ticket or date headings', () => {
    write(`${AGENT}/MEMORY.md`, `# M\n## #919 round 5\n## 2026-12-01 notes\n${'- fact\n'.repeat(LIMITS.lines)}`);
    expect(checkMemory(dir)).toEqual([expect.stringContaining(`${LIMITS.lines + 3} lines`), expect.stringContaining('2 section(s) named after a ticket')]);
    write(`${AGENT}/MEMORY.md`, `# M\n- ${'é'.repeat(LIMITS.indexBytes / 2)}\n`);
    expect(checkMemory(dir)).toEqual([expect.stringContaining('bytes (max 16000)')]);
  });

  it('names an unlinked or oversized topic file, an oversized folder, an empty memory and an unknown agent', () => {
    write(`${AGENT}/MEMORY.md`, `# M\n${Array.from({ length: 9 }, (_, i) => `- [t${i}.md](t${i}.md)`).join('\n')}\n`);
    for (let i = 0; i < 9; i += 1) write(`${AGENT}/t${i}.md`, 'x'.repeat(i === 0 ? LIMITS.topicBytes + 1 : LIMITS.topicBytes));
    write(`${AGENT}/lost.md`, 'x');
    write('hugo-qa-engineer/MEMORY.md', '# M\n');
    write('nobody/MEMORY.md', '# M\n- x\n');
    const problems = checkMemory(dir).join('\n');
    for (const text of [`${AGENT}/t0.md: 8001 bytes`, `${AGENT}/lost.md: not linked`, `${AGENT}/: `, 'hugo-qa-engineer/MEMORY.md: empty', 'nobody/: no such agent']) expect(problems).toContain(text);
    expect(main([], dir).code).toBe(1);
  });

  it('finds nothing without a memory folder (a fresh clone) and refuses an unknown command', () => {
    expect(checkMemory(path.join(dir, 'none'))).toEqual([]);
    expect(main(['prune'], dir).code).toBe(2);
  });
});

describe('usage of topic files', () => {
  it('counts the sessions that read a file, not those that wrote or listed it', () => {
    write(`mem/${AGENT}/paths.md`, 'x');
    write(`mem/${AGENT}/unread.md`, 'x');
    const call = (name: string, file: string) => `{"type":"tool_use","name":"${name}","input":{"file_path":"/r/${AGENT}/${file}"}}`;
    write('logs/a.jsonl', `${call('Read', 'paths.md')}\n${call('Read', 'paths.md')}\n`);
    write('logs/s/subagents/b.jsonl', `${call('Bash', 'paths.md')}\n{"type":"tool_result","content":"${AGENT}/unread.md"}\n${call('Write', 'unread.md')}\n`);
    expect(usage(path.join(dir, 'mem'), path.join(dir, 'logs'))).toEqual({ [`${AGENT}/paths.md`]: 2, [`${AGENT}/unread.md`]: 0 });
    expect(main(['usage', path.join(dir, 'logs')], path.join(dir, 'mem')).out.split('\n')[0]).toBe(`0\t${AGENT}/unread.md`);
    expect(usage(path.join(dir, 'mem'), path.join(dir, 'nologs'))[`${AGENT}/paths.md`]).toBe(0);
  });
});
