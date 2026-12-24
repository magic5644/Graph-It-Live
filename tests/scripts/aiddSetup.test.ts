import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { withLock } from '../../scripts/aidd-lock.mjs';
import { setup } from '../../scripts/aidd-setup.mjs';

let base: string;
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'aidd-setup-')));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function write(file: string, text = '') {
  mkdirSync(path.dirname(path.join(base, file)), { recursive: true });
  writeFileSync(path.join(base, file), text);
}

/** Records each command; git and gh answer as told. */
function fakeTool({ gitDir = 'main/.git/worktrees/w', user = '' } = {}) {
  const calls: string[] = [];
  const tool = (command: string, args: string[]) => {
    const line = [command, ...args].join(' ');
    calls.push(line);
    if (line.startsWith('git rev-parse')) return `${path.join(base, gitDir)}\n${path.join(base, 'main/.git')}\n`;
    if (command === 'env' && !user) throw new Error('not connected');
    return user;
  };
  return { calls, tool };
}

describe('checkout setup', () => {
  beforeEach(() => {
    write('w/package-lock.json', 'lock');
    write('w/.claude/x');
    write('main/package-lock.json', 'lock');
    write('main/node_modules/a/index.js', 'a');
    write('main/.claude/agent-memory/lucas/MEMORY.md', 'note');
    write('main/.claude/private-denylist.txt', 'name');
  });

  it('does nothing in the main checkout', () => {
    const { calls, tool } = fakeTool({ gitDir: 'main/.git' });
    expect(setup(path.join(base, 'main'), { env: {}, tool })).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('gives a worktree the packages, the shared memories and a build, once', () => {
    const { calls, tool } = fakeTool();
    const root = path.join(base, 'w');
    expect(setup(root, { env: {}, tool })).toEqual(['node_modules copied from the main checkout', 'npm run build']);
    expect(readFileSync(path.join(root, 'node_modules/a/index.js'), 'utf8')).toBe('a');
    expect(readFileSync(path.join(root, '.claude/private-denylist.txt'), 'utf8')).toBe('name');
    writeFileSync(path.join(root, '.claude/agent-memory/lucas/MEMORY.md'), 'new note');
    expect(readFileSync(path.join(base, 'main/.claude/agent-memory/lucas/MEMORY.md'), 'utf8')).toBe('new note');
    expect(calls).not.toContain('npm ci --ignore-scripts');
    write('w/dist/graph-it.js');
    expect(setup(root, { env: {}, tool })).toEqual([]);
  });

  it('installs the packages when the lockfile differs', () => {
    write('w/package-lock.json', 'other');
    const { calls, tool } = fakeTool();
    setup(path.join(base, 'w'), { env: {}, tool });
    expect(calls).toContain('npm ci --ignore-scripts');
  });

  describe('in the cloud', () => {
    const cloud = () => ({ CLAUDE_CODE_REMOTE: 'true', CLAUDE_ENV_FILE: path.join(base, 'env'), PATH: '/bin', AIDD_GITHUB_ACCOUNT: 'octo' });

    it('commits as the expected account and puts graph-it on the PATH', () => {
      write('w/dist/graph-it.js');
      const { calls, tool } = fakeTool({ user: '{"login":"octo","id":7}' });
      expect(setup(path.join(base, 'w'), { env: cloud(), tool })).toEqual(['npm ci', 'commits as octo']);
      expect(calls).toContain('env GH_TOKEN=proxy-injected gh api user');
      expect(calls).toContain('git config user.email 7+octo@users.noreply.github.com');
      expect(existsSync(path.join(base, 'w/.claude/bin/graph-it'))).toBe(true);
      expect(readFileSync(path.join(base, 'env'), 'utf8')).toContain(path.join('.claude', 'bin'));
    });

    it.each([
      ['another account', '{"login":"else","id":8}', 'octo', '"else"'],
      ['no connected account', '', 'octo', '"unknown"'],
      ['no expected account', '{"login":"octo","id":7}', undefined, 'is not set'],
    ])('refuses %s', (_name, user, expected, text) => {
      const { calls, tool } = fakeTool({ user });
      expect(() => setup(path.join(base, 'w'), { env: { ...cloud(), AIDD_GITHUB_ACCOUNT: expected }, tool })).toThrow(text);
      expect(calls.filter((call) => call.startsWith('git config'))).toEqual([]);
    });
  });
});

describe('one heavy run at a time', () => {
  const lock = () => path.join(base, 'run.lock');
  const quick = { pollMs: 5, log: () => {} };

  it('runs two works one after the other', async () => {
    const steps: string[] = [];
    const work = (name: string) => async () => {
      steps.push(`${name} in`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      steps.push(`${name} out`);
    };
    await Promise.all([withLock(lock(), work('a'), quick), withLock(lock(), work('b'), quick)]);
    expect(steps).toEqual(['a in', 'a out', 'b in', 'b out']);
  });

  it('frees the lock when the work fails', async () => {
    await expect(withLock(lock(), () => Promise.reject(new Error('red')), quick)).rejects.toThrow('red');
    expect(existsSync(lock())).toBe(false);
  });

  it.each([
    ['a dead process', '999999999', 0],
    ['an unreadable owner', 'x', 0],
    ['a live process that took it hours ago (reused pid)', String(process.pid), 3 * 3600],
  ])('takes over from %s', async (_name, owner, ageSeconds) => {
    writeFileSync(lock(), owner);
    const at = Date.now() / 1000 - ageSeconds;
    utimesSync(lock(), at, at);
    expect(await withLock(lock(), async () => 'done', quick)).toBe('done');
  });
});
