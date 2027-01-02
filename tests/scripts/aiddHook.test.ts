/**
 * AIDD hooks (scripts/aidd-hook.mjs): agent calls start their step or are out of order, a merge
 * needs GATE-6 approved, a memory over budget goes back to its agent, session start lists what is open.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { STEP_AGENTS, checkStop, cli, createTarget, main, mergeTarget } from '../../scripts/aidd-hook.mjs';
import { PLAN_FIELDS, PREPUSH_CHECKS, WORKFLOWS, run } from '../../scripts/aidd-state.mjs';

// The scripts read them, and so would the tests run by such a session.
delete process.env.CLAUDE_CODE_REMOTE;
delete process.env.AIDD_GOAL;

let dir: string;
let agentsDir: string;
const HEAD = 'a'.repeat(40);
const TREE = 'b'.repeat(40);
const GREEN = JSON.stringify({ head: HEAD, tree: TREE, ok: true, checks: Object.fromEntries(PREPUSH_CHECKS.map((name) => [name, { ok: true }])) });
const FILES: Record<string, string> = { 'green.json': GREEN, 'qa.md': `HEAD: ${HEAD}\nVERDICT: PASS`, 'review.md': `HEAD: ${HEAD}\nVERDICT: APPROVED`, 'julien.md': `PLAN: ${'d'.repeat(40)}\nVERDICT: PASS` };
const planHash = { value: 'd'.repeat(40) };
const repo = { head: () => HEAD, commitsSince: () => 0, tree: () => TREE, headTree: () => TREE, sonarFindings: () => [], hashFile: () => planHash.value, added: () => [], mergeBase: () => HEAD, behindMain: (): string[] => [], otherItems: () => [], changedFiles: () => [] };
const PLAN = ['# Plan', ...PLAN_FIELDS.map((name) => `**${name}:** \`src/a.ts\``)].join('\n');
const state = (...args: string[]) => run(args, (file) => (file.endsWith('plan.md') ? PLAN : (FILES[file] ?? '')), repo);
const approvePlan = (id: string) => {
  state('done', id, 'plan');
  state('done', id, 'plan-review', '--artifact', 'plan-review=julien.md');
  state('gate', id, 'GATE-PLAN', 'approve');
};
const agentCall = (subagent_type: string) => JSON.stringify({ tool_name: 'Agent', tool_input: { subagent_type, prompt: 'x' } });
const bash = (command: string) => JSON.stringify({ tool_name: 'Bash', tool_input: { command } });
const toGate6 = (id: string) => {
  for (let next = state('status', id).next; next !== 'GATE-6'; next = state('status', id).next) {
    if (next === 'branch') state('done', id, 'branch', '--artifact', 'branch=fix/42-cache');
    else if (next === 'plan') approvePlan(id);
    else if (next === 'acceptance') state('skip', id, next, '--reason', 'no tests-first run');
    else if (next === 'qa') state('done', id, next, '--artifact', 'qa=qa.md');
    else if (next === 'review') state('done', id, next, '--artifact', 'review-sophie=review.md');
    else if (['checks', 'pr'].includes(next)) state('done', id, next, '--artifact', 'prepush=green.json');
    else if (next === 'implement') state('done', id, next, '--artifact', 'handback=green.json');
    else state('done', id, next);
  }
};

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'aidd-hook-'));
  process.env.AIDD_STATE_DIR = path.join(dir, 'state');
  process.env.AIDD_MEMORY_DIR = path.join(dir, 'memory');
  agentsDir = path.join(dir, 'agents');
  mkdirSync(agentsDir);
  for (const name of ['lucas-analyzer-developer', 'nathan-security-analyst', 'sophie-code-reviewer', 'sam-dependency-auditor']) writeFileSync(path.join(agentsDir, `${name}.md`), `---\nname: ${name}\n---\n`);
});
afterEach(() => {
  delete process.env.AIDD_STATE_DIR;
  delete process.env.AIDD_MEMORY_DIR;
  rmSync(dir, { recursive: true, force: true });
});
const readdirNames = () => readdirSync(path.join(process.cwd(), '.claude', 'agents')).map((file) => file.split('-')[0]);

describe('agent hook', () => {
  const call = (name: string, prompt = 'x') => main('agent', JSON.stringify({ tool_input: { subagent_type: name, prompt } }), { agentsDir, repo });

  it('starts the step of the one open item the agent works on, for each agent of a parallel step', () => {
    state('start', '42', 'bugfix');
    expect(call('nathan-security-analyst').code).toBe(0);
    expect(state('status', '42').interrupted).toContain('diagnose (nathan-security-analyst)');
    state('done', '42', 'diagnose');
    state('done', '42', 'branch', '--artifact', 'branch=fix/42-cache');
    expect(call('lucas-analyzer-developer').code).toBe(2);
    approvePlan('42');
    planHash.value = 'e'.repeat(40);
    expect(call('lucas-analyzer-developer').err).toContain('changed since "plan"');
    planHash.value = 'd'.repeat(40);
    expect(call('lucas-analyzer-developer').code).toBe(0);
    expect(state('status', '42').interrupted).toContain('implement (lucas-analyzer-developer)');
    for (const step of [['implement', 'handback=green.json'], ['checks', 'prepush=green.json'], ['qa', 'qa=qa.md']]) state('done', '42', step[0], '--artifact', step[1]);
    expect([call('sophie-code-reviewer').code, call('nathan-security-analyst').code]).toEqual([0, 0]);
    expect(state('status', '42').interrupted).toMatch(/review \(sophie-code-reviewer\).*review \(nathan-security-analyst\)/);
  });

  it('blocks an agent called before its step and says what to do', () => {
    state('start', '42', 'bugfix');
    const result = call('sophie-code-reviewer');
    expect(result.code).toBe(2);
    expect(result.err).toContain('sophie-code-reviewer is out of order');
    expect(result.err).toContain('42 (next: diagnose)');
    expect(state('status', '42').interrupted).toBeNull();
  });

  it('asks which item when two are ready, and accepts an explicit begin', () => {
    for (const id of ['1', '2']) {
      state('start', id, 'bugfix');
      state('done', id, 'diagnose');
      state('done', id, 'branch', '--artifact', 'branch=fix/x');
      approvePlan(id);
    }
    expect(call('lucas-analyzer-developer').err).toContain('fits several open items');
    state('begin', '2', 'implement', 'lucas-analyzer-developer');
    expect(call('lucas-analyzer-developer').code).toBe(0);
  });

  it('lets through ad-hoc work, agents no open item needs, other agents and a call without a type', () => {
    expect(call('lucas-analyzer-developer').code).toBe(0); // nothing open
    state('start', '42', 'bugfix');
    expect(call('lucas-analyzer-developer', 'AD-HOC: explain the cache').code).toBe(0);
    expect(call('sam-dependency-auditor').code).toBe(0);
    expect(main('agent', agentCall('Explore'), { agentsDir }).code).toBe(0);
    expect(main('agent', JSON.stringify({ tool_input: {} }), { agentsDir }).code).toBe(0);
  });

  it('ignores corrupt state files when checking', () => {
    state('start', '42', 'bugfix');
    writeFileSync(path.join(dir, 'state', 'bad.json'), '{');
    expect(call('lucas-analyzer-developer').err).toContain('42 (next: diagnose)');
  });

  it('maps only steps that exist and agents that exist', () => {
    const steps = new Set(Object.values(WORKFLOWS).flat());
    const names = Object.values(STEP_AGENTS).flat();
    expect(Object.keys(STEP_AGENTS).filter((step) => !steps.has(step))).toEqual([]);
    const agents = readdirNames();
    expect(names.filter((name) => !agents.includes(name))).toEqual([]);
  });
});

describe('create hook', () => {
  const from = (branch: string, ...files: string[]) => ({ lookup: () => ({ repo: 'Graph-It-Live', branch, files }), repo });
  const create = bash('git push -u origin fix/42-cache && gh pr create --fill');

  it('finds the branch and the repository a command opens a pull request from', () => {
    expect(createTarget('git push && gh pr create --fill')).toEqual({ head: undefined, repo: undefined, cwd: undefined });
    expect(createTarget('cd "/a b" && GH_TOKEN=x gh pr create -H me:fix/x -R o/skills')).toEqual({ head: 'fix/x', repo: 'skills', cwd: '/a b' });
    expect(createTarget('gh pr create --head=fix/x --repo=o/skills --title "a; b"')).toEqual({ head: 'fix/x', repo: 'skills', cwd: undefined });
  });

  it('reads the options after a line break, for a new pull request and for a merge', () => {
    expect(createTarget('gh pr create \\\n  --head docs/x \\\n  --repo o/skills')).toEqual({ head: 'docs/x', repo: 'skills', cwd: undefined });
    expect(createTarget('gh pr create \\\n  --help')).toBeNull();
    expect(mergeTarget('gh pr merge \\\n  7 \\\n  --repo o/skills')).toMatchObject({ pr: '7', repo: 'skills' });
  });

  it('ignores a command that opens no pull request', () => {
    for (const command of ['gh pr create --help', 'gh pr view 1', 'gh issue create', 'grep -rn "gh pr create" .claude', 'git commit -m "docs: gh pr create"', '']) expect(createTarget(command), command).toBeNull();
    expect(main('create', '{}', from('fix/x', 'src/a.ts')).code).toBe(0);
  });

  it('blocks a source change no open item records, and lets a change outside src/ through', () => {
    const blocked = main('create', create, from('fix/42-cache', 'README.md', 'src/a.ts'));
    expect(blocked.code).toBe(2);
    expect(blocked.err).toContain('branch "fix/42-cache", which changes 1 file(s)');
    expect(blocked.err).toContain('ask the human to open the pull request');
    expect(main('create', create, from('chore/x', 'scripts/a.mjs', 'tests/src/a.test.ts')).code).toBe(0);
  });

  it('lets a source change through before GATE-6 once an open item records the branch, in this worktree or another', () => {
    state('start', '42', 'bugfix');
    state('done', '42', 'diagnose');
    expect(main('create', create, from('fix/42-cache', 'src/a.ts')).code).toBe(2);
    state('done', '42', 'branch', '--artifact', 'branch=fix/42-cache');
    expect(main('create', create, from('fix/42-cache', 'src/a.ts')).code).toBe(0);
    expect(main('create', create, from('fix/other', 'src/a.ts')).code).toBe(2);
    const elsewhere = (closed: boolean) => ({ ...from('fix/7', 'src/a.ts'), repo: { ...repo, otherItems: () => [{ state: { id: '7', closed, artifacts: { branch: 'fix/7' } }, checkout: '/w' }] } });
    expect(main('create', create, elsewhere(false)).code).toBe(0);
    expect(main('create', create, elsewhere(true)).code).toBe(2);
  });

  it('lets another repository through, and warns without blocking when the branch cannot be read', () => {
    const offline = { lookup: () => { throw new Error('not a git repository'); }, repo };
    expect(main('create', bash('gh pr create -R o/skills'), offline).code).toBe(0);
    expect(main('create', create, { lookup: () => ({ repo: 'skills', branch: 'x', files: ['src/a.ts'] }), repo }).code).toBe(0);
    expect(() => main('create', create, offline)).toThrow('not a git repository');
  });

  it('reads the branch and its commits from the folder of the command', () => {
    const work = path.join(dir, 'work');
    mkdirSync(path.join(work, 'src'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: work, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    git('remote', 'add', 'origin', 'https://github.com/o/Graph-It-Live.git');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    git('checkout', '-q', '-b', 'fix/x');
    const call = (command: string) => main('create', JSON.stringify({ cwd: dir, tool_input: { command } }), { repo });
    expect(call('cd work && gh pr create').code).toBe(0);
    writeFileSync(path.join(work, 'src', 'a.ts'), 'export {};');
    git('add', '.');
    git('commit', '-q', '-m', 'change');
    expect(call('cd work && gh pr create').err).toContain('branch "fix/x", which changes 1 file(s)');
    expect(call('cd work && gh pr create --head main').code).toBe(0);
  });
});

describe('merge hook', () => {
  const pr = (branch: string, ...files: string[]) => ({ lookup: () => ({ branch, files }), repo });
  const SOURCE = ['src/a.ts', 'src/b.ts', 'src/c.ts'];

  it('finds the pull request a command merges', () => {
    const found = (command: string) => mergeTarget(command);
    expect(found('gh pr merge 838 --rebase')).toMatchObject({ pr: '838' });
    expect(found("export GH_TOKEN=$(printf 'a\\nb' | git-credential-manager get | sed -n 's/^password=//p'); gh pr merge --rebase --delete-branch")).toMatchObject({ pr: '' });
    expect(found('npm test && GH_TOKEN=x gh pr merge --rebase 12 2>&1 | tail -1')).toMatchObject({ pr: '12' });
    expect(found('gh pr merge --rebase > out.txt')).toMatchObject({ pr: '' });
    expect(found('gh pr merge --match-head-commit abc --body "a b; c" 5')).toMatchObject({ pr: '5' });
    expect(found('cd ~/x && gh pr merge 3')).toMatchObject({ pr: '3', cwd: '~/x' });
    expect(found('gh pr merge 12 --repo magic5644/skills')).toMatchObject({ pr: '12', repo: 'skills' });
    expect(found('gh pr merge 5 --repo=o/x')).toMatchObject({ pr: '5', repo: 'x' });
    expect(found('gh api -X PUT repos/o/x/pulls/12/merge')).toMatchObject({ pr: '12', repo: 'x' });
    expect(found('gh api -X PUT repos/{owner}/{repo}/pulls/5/merge')).toMatchObject({ pr: '5', repo: undefined });
  });

  it('ignores a command that only names a merge', () => {
    for (const command of ['grep -rn "gh pr merge" .claude', 'git commit -m "docs: gh pr merge 3 flow"', "echo 'x; gh pr merge 3'", 'gh pr merge --help', 'gh pr view 1', 'git merge main', '']) expect(mergeTarget(command), command).toBeNull();
  });

  it('lets a merge in another repository through, named or reached by cd', () => {
    const elsewhere = { lookup: () => ({ repo: 'skills', branch: 'x', files: SOURCE }) };
    expect(main('merge', bash('gh pr merge 1 -R o/skills'), { lookup: () => { throw new Error('not read'); } }).code).toBe(0);
    expect(main('merge', bash('cd ~/skills && gh pr merge 1'), elsewhere).code).toBe(0);
    let read = '';
    main('merge', JSON.stringify({ cwd: '/work', tool_input: { command: 'cd sub && gh pr merge 1' } }), { lookup: (_pr: string, cwd: string) => { read = cwd; return { branch: 'x', files: [] }; } });
    expect(read).toBe(path.resolve('/work', 'sub'));
  });

  it('lets a change outside src/ merge without an item, and blocks any source change', () => {
    expect(main('merge', bash('gh pr merge 1'), pr('docs/x', 'README.md')).code).toBe(0);
    expect(main('merge', bash('gh pr merge 1'), pr('fix/x', 'README.md', 'src/a.ts')).code).toBe(2);
    const result = main('merge', bash('gh pr merge 1'), pr('feat/x', ...SOURCE));
    expect(result.code).toBe(2);
    expect(result.err).toContain('branch "feat/x", which changes 3 file(s)');
  });

  it('never merges from a cloud session', () => {
    process.env.CLAUDE_CODE_REMOTE = 'true';
    try {
      expect(main('merge', bash('gh api -X PUT repos/magic5644/Graph-It-Live/pulls/1/merge'), pr('docs/x', 'README.md')).err).toContain('never merges');
    } finally {
      delete process.env.CLAUDE_CODE_REMOTE;
    }
  });

  it("follows the pull request's branch, blocks before GATE-6 and allows after approval", () => {
    state('start', '42', 'bugfix');
    toGate6('42');
    const before = main('merge', bash('gh pr merge 7 --rebase'), pr('fix/42-cache', 'src/a.ts'));
    expect(before.code).toBe(2);
    expect(before.err).toContain('gate 42 GATE-6 approve');
    state('gate', '42', 'GATE-6', 'approve');
    expect(main('merge', bash('gh pr merge 7 --rebase'), pr('fix/42-cache', ...SOURCE)).code).toBe(0);
    // Another ticket merged since the approval, then a comparison that fails: neither may pass.
    const merge = (behindMain: () => string[]) => main('merge', bash('gh pr merge 7'), { ...pr('fix/42-cache', ...SOURCE), repo: { ...repo, behindMain } });
    expect(merge(() => ['src/x.ts'])).toMatchObject({ code: 2, err: expect.stringContaining('gate 42 GATE-6 approve --artifact prepush') });
    expect(main('merge', bash('gh pr merge 7'), { ...pr('fix/42-cache', ...SOURCE), repo: { ...repo, mergeBase: () => TREE } })).toMatchObject({ code: 2, err: expect.stringContaining('rebased on main since GATE-6') });
    expect(merge(() => { throw new Error('offline'); })).toMatchObject({ code: 2, err: expect.stringContaining('(offline): retry when online, with the branch fix/42-cache') });
  });

  it("finds the item in the ticket's own worktree and compares its branch, not the HEAD of this checkout", () => {
    state('start', '42', 'bugfix');
    toGate6('42');
    const file = path.join(dir, 'state', '42.json');
    const inWorktree = () => JSON.parse(readFileSync(file, 'utf8'));
    const pending = inWorktree();
    state('gate', '42', 'GATE-6', 'approve');
    const approved = inWorktree();
    rmSync(file); // this checkout records nothing
    const refs: unknown[] = [];
    const merge = (...states: unknown[]) => main('merge', bash('gh pr merge 7'), { ...pr('fix/42-cache', 'src/a.ts'), repo: { ...repo, otherItems: () => states.map((item) => ({ checkout: '/w', state: item })), behindMain: (ref?: string) => { refs.push(ref); return []; }, mergeBase: (ref?: string) => { refs.push(ref); return HEAD; } } });
    expect(merge(approved)).toEqual({ code: 0 });
    expect(refs).toEqual(['refs/heads/fix/42-cache', 'refs/heads/fix/42-cache']);
    expect(merge(pending).err).toMatch(/GATE-6 is not approved.*Run it in \/w, where/); // the command fails in any other checkout
    expect(merge(approved, pending).err).toContain('GATE-6 is not approved'); // a stale copy does not approve
    expect(merge({ ...approved, closed: true }).err).toContain('No AIDD item records');
    const unreadable = main('merge', bash('gh pr merge 7'), { ...pr('fix/42-cache', 'src/a.ts'), repo: { ...repo, otherItems: () => { throw new Error('Cannot read the ticket x'); } } });
    expect(unreadable).toMatchObject({ code: 2, err: expect.stringContaining('Cannot read the ticket x') });
  });

  it('blocks when the pull request cannot be read, and lets a call without a command through', () => {
    const result = main('merge', bash('gh pr merge 7'), { lookup: () => { throw new Error('offline\nmore'); } });
    expect(result).toEqual({ code: 2, err: expect.stringContaining('(offline)') });
    expect(main('merge', JSON.stringify({ tool_input: {} })).code).toBe(0);
  });
});

describe('memory hook', () => {
  it('returns the problems of the memory just written, of no other, and nothing for other files', () => {
    for (const agent of ['lucas-analyzer-developer', 'sophie-code-reviewer']) {
      mkdirSync(path.join(dir, 'memory', agent), { recursive: true });
      writeFileSync(path.join(dir, 'memory', agent, 'MEMORY.md'), '# M\n## #12 round 3\n- x\n');
    }
    const write = (file: string) => main('memory', JSON.stringify({ tool_input: { file_path: file } }));
    const result = write(path.join(dir, 'memory', 'sophie-code-reviewer', 'MEMORY.md'));
    expect(result.code).toBe(2);
    expect(result.err).toContain('sophie-code-reviewer/MEMORY.md: 1 section(s) named after a ticket');
    expect(result.err).not.toContain('lucas');
    expect(write(path.join(dir, 'other.md')).code).toBe(0);
    expect(main('memory', JSON.stringify({ tool_input: {} })).code).toBe(0);
  });
});

describe('session hook and modes', () => {
  it('prints nothing without open items, then lists them with resume hints and memory problems', () => {
    expect(main('session', '').out).toBe('');
    state('start', '42', 'bugfix');
    state('begin', '42', 'diagnose', 'main');
    writeFileSync(path.join(dir, 'state', 'bad.json'), '{');
    mkdirSync(path.join(dir, 'memory', 'nobody'), { recursive: true });
    const out = main('session', '').out;
    expect(out).toContain('- 42 [bugfix] next: diagnose (interrupted step');
    expect(out).toContain('- bad: corrupt state');
    expect(out).toContain('Agent memory: 1 problem(s)');
  });

  it('rejects an unknown mode and warns, never blocks, on malformed input', () => {
    expect(main('nope', '{}')).toEqual({ code: 1, err: expect.stringContaining('Unknown hook mode') });
    for (const mode of ['agent', 'create', 'merge', 'memory', 'stop']) expect(cli([mode], () => '{bad')).toEqual({ code: 1, err: expect.stringContaining('aidd-hook:') });
    expect(cli(['session'], () => { throw new Error('stdin must not be read'); }).code).toBe(0);
  });

  it('is wired in .claude/settings.json for every mode', () => {
    const settings = readFileSync(path.join(process.cwd(), '.claude', 'settings.json'), 'utf8');
    for (const mode of ['agent', 'create', 'merge', 'memory', 'session', 'stop']) expect(settings).toContain(`aidd-hook.mjs\\" ${mode}`);
    expect(existsSync(path.join(process.cwd(), 'scripts', 'aidd-hook.mjs'))).toBe(true);
  });
});

describe('goal mode', () => {
  const stop = (env = {}, session_id = 's1', branch = 'fix/x') => checkStop({ session_id }, env, () => branch);

  it('goes on only for an item with goal on, three times per step and session, and stops at a human gate', () => {
    state('start', '42', 'bugfix');
    expect(stop()).toBeNull();
    expect(stop({ AIDD_GOAL: '1' })).toContain('42 is at "diagnose"');
    state('goal', '42', 'off');
    expect(stop({ AIDD_GOAL: '1' })).toBeNull();
    state('goal', '42', 'on');
    expect([stop({}, 'a'), stop({}, 'b'), stop({}, 'a'), stop({}, 'b'), stop({}, 'a'), stop({}, 'a')].map(Boolean)).toEqual([true, true, true, true, true, false]);
    state('done', '42', 'diagnose');
    expect(stop({}, 'a')).toContain('"branch"');
    state('done', '42', 'branch', '--artifact', 'branch=fix/x');
    expect(stop({}, 'e', 'fix/other')).toBeNull();
    expect(stop({}, 'e')).toContain('"plan"');
    state('done', '42', 'plan');
    state('done', '42', 'plan-review', '--artifact', 'plan-review=julien.md');
    expect(stop({}, 'c')).toBeNull();
    expect(checkStop({ session_id: 'd', background_tasks: [{}] }, {})).toBeNull();
  });
});
