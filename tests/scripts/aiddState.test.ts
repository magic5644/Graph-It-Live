/**
 * AIDD workflow state machine (scripts/aidd-state.mjs): step order, loop bounds,
 * tier changes, human gates, handoffs and crash-safe resume.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { itemsOfCheckouts } from '../../scripts/aidd-overlap.mjs';
import {
  ACTION_MAX_CHARS,
  AiddError,
  LIMITS,
  PLAN_FIELDS,
  PREPUSH_CHECKS,
  REQUIRED_CHECKS,
  briefLine,
  createState,
  nextStep,
  rewindTarget,
  isDesignRound,
  load,
  run,
  sonarFindings,
  summary,
  verifyPrepush,
  worktreeTree,
} from '../../scripts/aidd-state.mjs';

// The scripts read them, and so would the tests run by such a session.
delete process.env.CLAUDE_CODE_REMOTE;
delete process.env.AIDD_GOAL;

const HANDOFF = [
  'CONTEXT: issue 42, Spider cache',
  'PHASE: implement',
  'BLOCKERS: none',
  'PRIOR OUTPUTS: spec docs/specs/42.md',
  'ACTION: implement section 2, tests with the code',
].join('\n');

let dir: string;
const HEAD = 'a'.repeat(40);
const ALL_GREEN = { layers: { ok: true }, private: { ok: true }, review: { ok: true }, tests: { ok: true }, coverage: { ok: true }, sonar: { ok: true }, duplication: { ok: true }, windows: { ok: true }, bidi: { ok: true }, e2e: { ok: true, skipped: 'runs-on-the-PR-CI' } };
const GREEN = JSON.stringify({ head: HEAD, ok: true, checks: ALL_GREEN });
const TREE = 'b'.repeat(40);
const sonar = { findings: [] as string[] };
const source = { changed: [] as string[] };
const PLAN = ['# Plan', ...PLAN_FIELDS.map((name) => `**${name}:** ${name === 'Files' ? '`src/a.ts:12`, `src/gone/new.ts` (new)' : 'none'}`)].join('\n');
const SHORT = '# Short plan\n**Goal:** x\n**Cause or need:** y\n**Files:** `src/a.ts`\n**Callers:** none\n**Tests:** `tests/a.test.ts`';
const plan = { text: PLAN, hash: 'd'.repeat(40), added: [] as number[] };
const main = { base: 'e'.repeat(40), behind: [] as string[] };
const others = { items: [] as { checkout: string; state: Record<string, unknown> }[], changed: [] as string[] };
const repo = { head: () => HEAD, commit: (sha: string) => sha.padEnd(40, sha[0]), sourceChanged: () => source.changed, commitsSince: (sha: string) => (sha === HEAD ? 4 : -1), tree: () => TREE, headTree: () => TREE, sonarFindings: () => sonar.findings, mergeBase: () => main.base, behindMain: () => main.behind, otherItems: () => others.items, changedFiles: () => others.changed, hashFile: (file: string) => (file.endsWith('plan.md') ? plan.hash : file.startsWith('src/gone') ? null : 'c'.repeat(40)), added: () => plan.added };
const HANDBACK = JSON.stringify({ head: HEAD, tree: TREE, ok: true, checks: ALL_GREEN });
const reports: Record<string, string> = { 'green.json': GREEN, 'handback.json': HANDBACK, 'block.md': `HEAD: ${HEAD}\nsrc/a.ts:1: BLOCK: x. Fix: y`, 'qa.md': `HEAD: ${HEAD}\nVERDICT: PASS`, 'sophie.md': `HEAD: ${HEAD}\nsrc/a.ts:3: PASS: read\nVERDICT: APPROVED` };
const EVIDENCE: Record<string, string> = { branch: 'branch=feat/x', checks: 'prepush=green.json', pr: 'prepush=green.json', qa: 'qa=qa.md', review: 'review-sophie=sophie.md', 'plan-review': 'plan-review=julien.md' };
const readText = (file: string) => (file.endsWith('plan.md') ? plan.text : file === 'julien.md' ? `PLAN: ${plan.hash}\nplan.md:3: NOTE: x\nVERDICT: PASS` : (reports[file] ?? HANDOFF));
const cli = (...args: string[]) => run(args, readText, repo);
const errorOf = (fn: () => unknown): AiddError => {
  try {
    fn();
  } catch (error) {
    return error as AiddError;
  }
  throw new Error('expected an AiddError');
};
const REVIEW_BLOCK = ['--by', 'sophie', '--blocks', 'sophie=block.md'];
const advanceTo = (id: string, step: string) => {
  for (let next = cli('status', id).next; next !== step; next = cli('status', id).next) {
    if (next.startsWith('GATE-')) cli('gate', id, next, 'approve');
    else if (next === 'acceptance') cli('skip', id, next, '--reason', 'no tests-first run');
    else if (EVIDENCE[next] && !(next === 'plan-review' && cli('status', id).tier === 'epic')) cli('done', id, next, '--artifact', EVIDENCE[next]);
    else if (next === 'implement' && cli('status', id).tier !== 'optimize') cli('done', id, next, '--artifact', 'handback=handback.json');
    else cli('done', id, next);
  }
};

beforeEach(() => {
  sonar.findings = [];
  Object.assign(plan, { text: PLAN, hash: 'd'.repeat(40), added: [] });
  source.changed = [];
  dir = mkdtempSync(path.join(tmpdir(), 'aidd-state-'));
  process.env.AIDD_STATE_DIR = dir;
});
afterEach(() => {
  delete process.env.AIDD_STATE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

describe('step order', () => {
  it('starts at the first step and refuses out-of-order completion', () => {
    expect(cli('start', '42', 'bugfix').next).toBe('diagnose');
    const error = errorOf(() => cli('done', '42', 'implement'));
    expect(error.code).toBe(2);
    expect(error.message).toContain('next step of 42 is "diagnose"');
  });

  it('runs a full bugfix to close, with the human gate recorded', () => {
    cli('start', '42', 'bugfix');
    advanceTo('42', 'GATE-6');
    expect(cli('status', '42').nextIsHumanGate).toBe(true);
    expect(errorOf(() => cli('done', '42', 'GATE-6')).message).toContain('human gate');
    cli('gate', '42', 'GATE-6', 'approve');
    expect(cli('done', '42', 'merge').closed).toBe(true);
    expect(cli('status')).toEqual([]);
    expect(cli('close', '42').closed).toBe(true);
  });

  it('closes on a final gate, not on a skip mid-flow', () => {
    cli('start', 'adr1', 'adr');
    advanceTo('adr1', 'GATE-ADR');
    expect(cli('status')).toHaveLength(1);
    expect(cli('gate', 'adr1', 'GATE-ADR', 'approve').closed).toBe(true);
    cli('start', 'e1', 'epic');
    advanceTo('e1', 'security');
    expect(cli('skip', 'e1', 'security', '--reason', 'no new input').closed).toBe(false);
    expect(cli('status').map((item: { id: string }) => item.id)).toEqual(['e1']);
  });

  it('stays open after a rejected final gate', () => {
    cli('start', 'adr2', 'adr');
    advanceTo('adr2', 'GATE-ADR');
    expect(cli('gate', 'adr2', 'GATE-ADR', 'reject').closed).toBe(false);
  });

  it('skips only optional steps, with a reason', () => {
    cli('start', 'qw', 'quick-win');
    cli('done', 'qw', 'branch', '--artifact', 'branch=feat/x');
    for (const step of ['plan', 'plan-review', 'GATE-PLAN']) {
      expect(errorOf(() => cli('skip', 'qw', step, '--reason', 'x')).code).toBe(2);
      if (step === 'GATE-PLAN') cli('gate', 'qw', step, 'approve');
      else cli('done', 'qw', step, ...(step === 'plan' ? [] : ['--artifact', EVIDENCE[step]]));
    }
    expect(errorOf(() => cli('skip', 'qw', 'implement', '--reason', 'x')).message).toContain('mandatory');
  });

  it('refuses to close an unfinished item and to act on a closed one', () => {
    cli('start', 'h', 'bug-hunt');
    expect(errorOf(() => cli('close', 'h')).message).toContain('investigate');
    cli('done', 'h', 'investigate');
    cli('done', 'h', 'report');
    cli('close', 'h');
    expect(errorOf(() => cli('done', 'h', 'report')).message).toContain('closed');
    expect(errorOf(() => cli('round', 'h', 'investigate')).message).toContain('closed');
  });

  it('stores artifacts passed with done', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'spec');
    expect(cli('done', 'f', 'spec', '--artifact', 'spec=docs/specs/f.md').artifacts).toMatchObject({ spec: 'docs/specs/f.md' });
  });
});

describe('loop bounds', () => {
  it('rewinds a QA or review block to implement', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'qa');
    expect(cli('round', 'f', 'qa', '--reason', 'coverage 70%').next).toBe('implement');
    expect(cli('status', 'f').totalRounds).toBe('1/3');
  });

  it('stops after two rounds on one step and three in total (exit code 3)', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'review');
    cli('round', 'f', 'review', ...REVIEW_BLOCK);
    advanceTo('f', 'review');
    cli('round', 'f', 'review', ...REVIEW_BLOCK);
    advanceTo('f', 'review');
    const perStep = errorOf(() => cli('round', 'f', 'review', ...REVIEW_BLOCK));
    expect(perStep.code).toBe(3);
    expect(perStep.message).toContain('limit 2');
    cli('round', 'f', 'qa');
    advanceTo('f', 'checks');
    const total = errorOf(() => cli('round', 'f', 'checks'));
    expect(total.code).toBe(3);
    expect(total.message).toContain(`limit ${LIMITS.total}`);
  });

  it('counts spec rounds apart from code rounds, so spec work leaves the code its three rounds', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'spec-review');
    cli('round', 'f', 'spec-review');
    advanceTo('f', 'spec-review');
    cli('round', 'f', 'spec-review');
    advanceTo('f', 'GATE-5');
    cli('gate', 'f', 'GATE-5', 'reject');
    const status = cli('status', 'f');
    expect([status.designRounds, status.totalRounds]).toEqual([`3/${LIMITS.design}`, `0/${LIMITS.total}`]);
    advanceTo('f', 'GATE-5');
    const design = errorOf(() => cli('gate', 'f', 'GATE-5', 'reject'));
    expect(design.code).toBe(3);
    expect(design.message).toContain(`design correction rounds already used on f (limit ${LIMITS.design})`);
    cli('gate', 'f', 'GATE-5', 'approve');
    for (const step of ['checks', 'qa', 'review']) {
      advanceTo('f', step);
      cli('round', 'f', step, ...(step === 'review' ? REVIEW_BLOCK : []));
    }
    expect(cli('status', 'f').totalRounds).toBe(`3/${LIMITS.total}`);
  });

  it('classifies rounds before implement as design, and every round of a tier without implement as design', () => {
    expect(['spec-review', 'GATE-5', 'checks', 'review', 'ci'].map((step) => isDesignRound('feature', step))).toEqual([true, true, false, false, false]);
    expect(isDesignRound('epic', 'design-review')).toBe(true);
    expect(isDesignRound('bug-hunt', 'investigate')).toBe(false);
  });

  it('keeps the bound event on disk even though the command failed', () => {
    cli('start', 'h', 'bug-hunt');
    cli('done', 'h', 'investigate');
    cli('round', 'h', 'investigate');
    expect(errorOf(() => cli('round', 'h', 'investigate')).code).toBe(3);
    const reloaded = cli('status', 'h');
    expect(reloaded.rounds).toEqual({ investigate: 1 });
  });

  it('bounds CI fix pushes separately from correction rounds', () => {
    cli('start', 'b', 'bugfix');
    advanceTo('b', 'ci');
    cli('round', 'b', 'ci');
    cli('round', 'b', 'ci');
    expect(errorOf(() => cli('round', 'b', 'ci')).code).toBe(3);
    expect(cli('status', 'b').totalRounds).toBe('0/3');
  });

  it('lets the human grant one more round', () => {
    cli('start', 'h', 'bug-hunt');
    cli('round', 'h', 'investigate');
    expect(errorOf(() => cli('round', 'h', 'investigate')).code).toBe(3);
    expect(errorOf(() => cli('override', 'h')).message).toContain('override needs --reason');
    cli('override', 'h', '--reason', 'one more look');
    expect(cli('round', 'h', 'investigate').rounds).toEqual({ investigate: 2 });
  });

  it('treats a rejected gate as a bounded round back to the previous step', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'GATE-5');
    expect(cli('gate', 'f', 'GATE-5', 'reject').next).toBe('spec-review');
    expect(errorOf(() => cli('gate', 'f', 'GATE-5', 'maybe')).message).toContain('spec-review');
  });

  it('maps devil steps back to the challenged step and refuses unknown ones', () => {
    expect(rewindTarget('epic', 'design-review')).toBe('design');
    expect(rewindTarget('security-audit', 'attack')).toBe('threat-model');
    expect(rewindTarget('adr', 'challenge')).toBe('options');
    expect(rewindTarget('optimize', 'measure')).toBe('implement');
    expect(() => rewindTarget('feature', 'branch')).toThrow('cannot raise');
  });
});

describe('delta re-review (round --by)', () => {
  const BASE = HEAD;
  const NOW = 'c'.repeat(40);
  const files: Record<string, string> = {
    'sophie.txt': `HEAD: ${BASE.slice(0, 12)}\nsrc/a.ts:10: BLOCK: wrong edge. Fix: x\nsrc/b.ts:3: PASS: ok`,
    'nathan.txt': `HEAD: ${BASE}\nsrc/mcp/t.ts:7: BLOCK: no bound. Fix: y`,
    'pass.txt': `HEAD: ${BASE}\nsrc/a.ts:1: PASS: ok`,
    'sophie-ok.txt': `DIFF: ${BASE.slice(0, 12)}..${NOW.slice(0, 7)}\nsrc/a.ts:10: PASS: fixed`,
    'nathan-ok.txt': `DIFF: ${BASE}..${NOW}\nsrc/mcp/t.ts:7: PASS: bounded`,
    'stale.txt': `DIFF: ${BASE.slice(0, 12)}..${BASE.slice(0, 12)}\nsrc/a.ts:10: PASS: fixed`,
    'nodiff.txt': 'src/a.ts:10: PASS: fixed',
    'skipped.txt': `DIFF: ${BASE.slice(0, 12)}..${NOW.slice(0, 12)}\nsrc/b.ts:3: PASS: ok`,
    'still.txt': `DIFF: ${BASE.slice(0, 12)}..${NOW.slice(0, 12)}\nsrc/a.ts:10: PASS: fixed\nsrc/c.ts:2: BLOCK: new. Fix: z`,
  };
  const head = { value: BASE };
  const rcli = (...args: string[]) => run(args, (file) => files[file] ?? readText(file), { ...repo, head: () => head.value });
  const blockReview = () => {
    head.value = BASE;
    rcli('start', 'f', 'feature');
    advanceTo('f', 'review');
    const result = rcli('round', 'f', 'review', '--reason', 'output wrong', '--by', 'sophie,nathan', '--blocks', 'sophie=sophie.txt', '--blocks', 'nathan=nathan.txt');
    advanceTo('f', 'review');
    head.value = NOW;
    return result;
  };
  const doneWith = (...reports: string[]) => rcli('done', 'f', 'review', ...reports.flatMap((r) => ['--artifact', r]));
  const message = (...reports: string[]) => errorOf(() => doneWith(...reports)).message;

  it('records the blockers, their BLOCK lines and the reviewed HEAD', () => {
    const result = blockReview();
    expect(result.rerun).toEqual({ step: 'review', agents: ['sophie', 'nathan'], reviewBase: BASE });
    expect(load('f').rerun.blocks).toEqual({ sophie: ['src/a.ts:10'], nathan: ['src/mcp/t.ts:7'] });
    expect(briefLine('round', result)).toContain(`review rerun: sophie, nathan on git diff ${BASE.slice(0, 12)}..HEAD`);
    expect(load('f').history.find((entry: { event: string }) => entry.event === 'round')).toMatchObject({ by: ['sophie', 'nathan'] });
  });

  it('starts the re-review at the commit the reports name, even when the fix is already committed', () => {
    const OLD = 'b'.repeat(40);
    const block = (header: string) => `${header}\nsrc/a.ts:10: BLOCK: x. Fix: y`;
    const roundWith = (headers: Record<string, string>) => {
      const id = 'late';
      rmSync(path.join(process.env.AIDD_STATE_DIR ?? '', `${id}.json`), { force: true });
      cli('start', id, 'feature');
      advanceTo(id, 'review');
      const names = Object.keys(headers);
      const late = { ...repo, head: () => NOW, commitsSince: (sha: string) => ({ [NOW]: 0, [BASE]: 1, [OLD]: 2 })[sha] ?? -1, commit: (sha: string) => { if (sha.startsWith('f')) throw new Error('unknown'); return repo.commit(sha); } };
      return run(['round', id, 'review', '--by', names.join(','), ...names.flatMap((name) => ['--blocks', `${name}=${name}`])], (file) => (headers[file] ? block(headers[file]) : readText(file)), late).rerun.reviewBase;
    };
    expect(roundWith({ sophie: `HEAD: ${BASE.slice(0, 7)}` })).toBe(BASE);
    expect(roundWith({ sophie: `DIFF: ${OLD}..${BASE.slice(0, 12)}` })).toBe(BASE); // a re-review that blocks again
    expect(roundWith({ sophie: `HEAD: ${BASE}`, nathan: `HEAD: ${OLD}` })).toBe(OLD); // the oldest covers both
    expect(errorOf(() => roundWith({ sophie: 'no header' })).message).toContain('must start with "HEAD: <sha>"');
    expect(errorOf(() => roundWith({ sophie: 'HEAD: fffffff' })).message).toContain('which this checkout does not have');
    expect(cli('status', 'late').totalRounds).toBe('0/3');
  });

  it('completes review once every blocker answers each BLOCK with PASS on the delta, then clears the rerun', () => {
    blockReview();
    const done = doneWith('rereview-sophie=sophie-ok.txt', 'rereview-nathan=nathan-ok.txt');
    expect(done.rerun).toBeNull();
    expect(done.done).toContain('review');
  });

  it('refuses a missing, stale, unanchored, incomplete or still-blocking re-review', () => {
    blockReview();
    expect(message('rereview-sophie=sophie-ok.txt')).toContain('needs the re-review of nathan');
    expect(message('rereview-sophie=stale.txt', 'rereview-nathan=nathan-ok.txt')).toContain('must start with "DIFF:');
    expect(message('rereview-sophie=nodiff.txt', 'rereview-nathan=nathan-ok.txt')).toContain('must start with "DIFF:');
    expect(message('rereview-sophie=skipped.txt', 'rereview-nathan=nathan-ok.txt')).toContain('does not answer the BLOCK at src/a.ts:10: answer each with its own "path:line"');
    expect(message('rereview-sophie=still.txt', 'rereview-nathan=nathan-ok.txt')).toContain('still blocks at src/c.ts:2');
    expect(message('rereview-sophie=missing.json', 'rereview-nathan=nathan-ok.txt')).toContain('must start with "DIFF:');
    expect(rcli('status', 'f').done).not.toContain('review');
  });

  it('checks the report of another reviewer given with the re-reviews', () => {
    blockReview();
    expect(message('rereview-sophie=sophie-ok.txt', 'rereview-nathan=nathan-ok.txt', 'review-theo=still.txt')).toContain('HEAD: ');
    expect(rcli('status', 'f').done).not.toContain('review');
  });

  it('refuses a re-review while HEAD is still the reviewed commit', () => {
    blockReview();
    head.value = BASE;
    expect(message('rereview-sophie=sophie-ok.txt', 'rereview-nathan=nathan-ok.txt')).toContain('commit the fix before the re-review');
  });

  it('runs QA once, after the last review, when a reviewer blocked; first again when QA itself blocked', () => {
    blockReview();
    expect(rcli('status', 'f').done).not.toContain('qa');
    expect(doneWith('rereview-sophie=sophie-ok.txt', 'rereview-nathan=nathan-ok.txt').next).toBe('qa');
    rcli('undo', 'f', 'review');
    expect(rcli('status', 'f').next).toBe('review');
    rcli('round', 'f', 'qa', '--reason', 'missing case');
    advanceTo('f', 'qa');
    expect(rcli('status', 'f').done).not.toContain('review');
  });

  it('a tier change drops the pending re-review', () => {
    blockReview();
    rcli('retier', 'f', 'quick-win');
    expect(rcli('status', 'f').rerun).toBeNull();
    advanceTo('f', 'qa');
    expect(rcli('status', 'f').done).not.toContain('review'); // QA is first again
  });

  it('a review round names who blocked; a round on another step keeps the rerun', () => {
    blockReview();
    rcli('undo', 'f', 'checks');
    expect(rcli('round', 'f', 'checks').rerun.agents).toEqual(['sophie', 'nathan']);
    advanceTo('f', 'review');
    expect(errorOf(() => rcli('round', 'f', 'review')).message).toContain('names who blocked');
  });

  it('rejects --by without names, an invalid name, a blocker without BLOCK lines or a malformed --blocks, and counts no round', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'review');
    expect(errorOf(() => rcli('round', 'f', 'review', '--by')).message).toContain('--by needs agent names');
    expect(errorOf(() => rcli('round', 'f', 'review', '--by', '--reason')).message).toContain('Invalid --by agent "--reason"');
    expect(errorOf(() => rcli('round', 'f', 'review', '--by', 'Sophie;rm')).message).toContain('Invalid --by agent');
    expect(errorOf(() => rcli('round', 'f', 'review', '--by', 'sophie')).message).toContain('--blocks sophie=<file>');
    expect(errorOf(() => rcli('round', 'f', 'review', '--by', 'sophie', '--blocks', 'sophie=pass.txt')).message).toContain('--blocks sophie=<file>');
    expect(errorOf(() => rcli('round', 'f', 'review', '--by', 'sophie', '--blocks', 'sophie')).message).toContain('--blocks needs <agent>=<review file>');
    expect(cli('status', 'f').totalRounds).toBe('0/3');
  });

  it('reads a state written before --by existed', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'review');
    const old = load('f');
    delete old.rerun;
    writeFileSync(path.join(dir, 'f.json'), JSON.stringify(old));
    expect(cli('status', 'f').rerun).toBeNull();
    advanceTo('f', 'review');
    expect(cli('done', 'f', 'review', '--artifact', EVIDENCE.review).done).toContain('review');
  });
});

describe('acceptance (tests first)', () => {
  const ROOT_DIR = path.join(tmpdir(), 'repo');
  const hashes: Record<string, string | null> = {};
  const file = (name: string, tests: { fullName: string; status: string }[]) => ({ name: path.join(ROOT_DIR, name), status: 'failed', assertionResults: tests });
  const red = (...files: unknown[]) => JSON.stringify({ numTotalTests: 1, startTime: 100, testResults: files });
  const reportsA: Record<string, string> = {
    'red.json': red(file('tests/a.test.ts', [{ fullName: 'a > finds x', status: 'failed' }, { fullName: 'a > refuses y', status: 'failed' }])),
    'half.json': red(file('tests/a.test.ts', [{ fullName: 'a > finds x', status: 'failed' }, { fullName: 'a > refuses y', status: 'passed' }])),
    'broken.json': red(file('tests/a.test.ts', [])),
    'empty.json': red(),
    'bad.json': '{',
    'why.md': 'the spec named the wrong export',
    'blank.md': '  \n',
    'stale.json': JSON.stringify({ startTime: 10, testResults: [file('tests/a.test.ts', [{ fullName: 'a > finds x', status: 'failed' }])] }),
  };
  const arepo = { ...repo, root: ROOT_DIR, hashFile: (name: string) => (name.endsWith('plan.md') ? plan.hash : name in hashes ? hashes[name] : 'h0'), mtime: () => 50 };
  const acli = (...args: string[]) => run(args, (f) => {
    if (f === 'nofile.md') throw new Error('ENOENT');
    return reportsA[f] ?? readText(f);
  }, arepo);
  const toAcceptance = () => {
    acli('start', 'f', 'feature');
    advanceTo('f', 'acceptance');
  };
  beforeEach(() => {
    for (const key of Object.keys(hashes)) delete hashes[key];
  });

  it('comes after branch for a new item and can be skipped', () => {
    toAcceptance();
    expect(acli('status', 'f').next).toBe('acceptance');
    expect(acli('skip', 'f', 'acceptance', '--reason', 'S story').next).toBe('implement');
  });

  it('never appears in an item started before it existed', () => {
    acli('start', 'f', 'feature');
    const old = load('f');
    delete old.version;
    writeFileSync(path.join(dir, 'f.json'), JSON.stringify(old));
    advanceTo('f', 'implement');
    expect(acli('status', 'f').done).not.toContain('acceptance');
  });

  it('needs a red report where every test fails on an assertion, and records the test files', () => {
    toAcceptance();
    const message = (report?: string) => errorOf(() => acli('done', 'f', 'acceptance', ...(report ? ['--artifact', `red=${report}`] : []))).message;
    expect(message()).toContain('needs the red report');
    expect(message('bad.json')).toContain('unreadable');
    expect(message('empty.json')).toContain('holds no test');
    expect(message('broken.json')).toContain('tests/a.test.ts ran no test (compile or import error)');
    expect(message('half.json')).toContain('1 test(s) already pass or skip (a > refuses y)');
    expect(message('stale.json')).toContain('is older than tests/a.test.ts');
    expect(acli('done', 'f', 'acceptance', '--artifact', 'red=red.json').next).toBe('implement');
    expect(load('f').acceptance).toEqual({ 'tests/a.test.ts': 'h0' });
  });

  it('refuses implement when an acceptance test changed or vanished, unless a deviation is declared', () => {
    toAcceptance();
    acli('done', 'f', 'acceptance', '--artifact', 'red=red.json');
    hashes['tests/a.test.ts'] = 'h1';
    expect(errorOf(() => acli('done', 'f', 'implement', '--artifact', 'handback=handback.json')).message).toContain('Acceptance tests changed since "acceptance": tests/a.test.ts');
    hashes['tests/a.test.ts'] = null;
    expect(errorOf(() => acli('done', 'f', 'implement', '--artifact', 'handback=handback.json')).message).toContain('--artifact deviation=<file>');
    expect(errorOf(() => acli('done', 'f', 'implement', '--artifact', 'handback=handback.json', '--artifact', 'deviation=blank.md')).message).toContain('a non-empty file');
    expect(errorOf(() => acli('done', 'f', 'implement', '--artifact', 'handback=handback.json', '--artifact', 'deviation=nofile.md')).message).toContain('a non-empty file');
    expect(acli('done', 'f', 'implement', '--artifact', 'handback=handback.json', '--artifact', 'deviation=why.md').done).toContain('implement');
  });

  it('lets implement through when the acceptance tests are unchanged', () => {
    toAcceptance();
    acli('done', 'f', 'acceptance', '--artifact', 'red=red.json');
    expect(acli('done', 'f', 'implement', '--artifact', 'handback=handback.json').done).toContain('implement');
  });
});

describe('evidence of QA, reviews and skipped checks', () => {
  const at = (step: string) => {
    cli('start', 'f', 'feature');
    advanceTo('f', step);
  };
  const refusal = (step: string, artifact?: string) => errorOf(() => cli('done', 'f', step, ...(artifact ? ['--artifact', artifact] : []))).message;
  const temp = (name: string, text: string) => {
    reports[name] = text;
    return name;
  };

  it('refuses qa without a report, for another commit, with a BLOCK or without a verdict', () => {
    at('qa');
    expect(refusal('qa')).toContain('--artifact qa=<report>');
    expect(refusal('qa', `qa=${temp('t', `HEAD: ${'c'.repeat(40)}\nVERDICT: PASS`)}`)).toContain('must be HEAD');
    expect(refusal('qa', `qa=${temp('t', `HEAD: ${HEAD}\nsrc/a.ts:4: BLOCK: x. Fix: y\nVERDICT: PASS`)}`)).toContain('blocks at src/a.ts:4');
    expect(refusal('qa', `qa=${temp('t', `HEAD: ${HEAD}\nVERDICT: FAIL`)}`)).toContain('VERDICT: PASS');
    expect(cli('done', 'f', 'qa', '--artifact', 'qa=qa.md').done).toContain('qa');
  });

  it("needs Sophie's review and checks every other reviewer's report too", () => {
    at('review');
    expect(refusal('review', 'review-nathan=sophie.md')).toContain("Sophie's included");
    temp('nathan', `HEAD: ${HEAD}\nVERDICT: CHANGES_REQUIRED`);
    expect(errorOf(() => cli('done', 'f', 'review', '--artifact', 'review-sophie=sophie.md', '--artifact', 'review-nathan=nathan')).message).toContain('VERDICT: APPROVED');
    expect(cli('done', 'f', 'review', '--artifact', 'review-sophie=sophie.md').artifacts.reviewHead).toBe(HEAD);
  });

  it('GATE-6 needs a review of the source changed after the review', () => {
    at('GATE-6');
    const moved = 'd'.repeat(40);
    const later = { ...repo, head: () => moved, sourceChanged: () => ['src/a.ts'] };
    const approve = (...extra: string[]) => run(['gate', 'f', 'GATE-6', 'approve', ...extra], readText, later);
    expect(errorOf(() => approve()).message).toContain('1 source file(s) changed since the review (src/a.ts)');
    temp('delta', `HEAD: ${moved}\nVERDICT: APPROVED`);
    expect(approve('--artifact', 'delta=delta').gates['GATE-6'].decision).toBe('approve');
  });

  it('GATE-6 asks for nothing when only docs or tests moved', () => {
    at('GATE-6');
    expect(run(['gate', 'f', 'GATE-6', 'approve'], readText, { ...repo, head: () => 'd'.repeat(40) }).gates['GATE-6'].decision).toBe('approve');
  });

  it('accepts only a listed reason for the skipped e2e and unit suite, and no other skipped check', () => {
    const report = (checks: object) => temp('skip.json', JSON.stringify({ head: HEAD, ok: true, checks: { ...ALL_GREEN, ...checks } }));
    at('checks');
    expect(refusal('checks', `prepush=${report({ sonar: { ok: true, skipped: 'down' } })}`)).toContain('skips sonar');
    expect(refusal('checks', `prepush=${report({ e2e: { ok: true, skipped: 'later' } })}`)).toContain('skips e2e for "later"');
    expect(refusal('checks', `prepush=${report({ tests: { ok: true, skipped: 'slow' } })}`)).toContain('skips tests for "slow"');
    const late = { ok: true, skipped: 'runs-before-the-push' };
    const promised = report({ e2e: late, tests: late });
    cli('done', 'f', 'checks', '--artifact', `prepush=${promised}`);
    advanceTo('f', 'pr');
    expect(refusal('pr', `prepush=${promised}`)).toContain('skips tests: "pr" lets only e2e');
    expect(refusal('pr', `prepush=${report({ e2e: late })}`)).toContain('"pr" accepts');
  });

  it('skips several optional steps in one command and stops at a mandatory one', () => {
    cli('start', 'f', 'feature');
    expect(cli('skip', 'f', 'classify', '--reason', 'size known').next).toBe('plan');
    advanceTo('f', 'spec');
    expect(cli('skip', 'f', 'spec,spec-review', '--reason', 'the plan is enough').next).toBe('branch');
    advanceTo('f', 'acceptance');
    expect(errorOf(() => cli('skip', 'f', 'acceptance,implement', '--reason', 'x')).message).toContain('"implement" is mandatory');
  });
});

describe('report', () => {
  const finish = (id: string) => {
    cli('start', id, 'quick-win');
    advanceTo(id, 'GATE-6');
    cli('gate', id, 'GATE-6', 'approve');
    cli('done', id, 'merge');
  };

  it('computes rounds, overrides, CI fixes, agent calls and who blocked, with and without --by', () => {
    cli('start', 'a', 'feature');
    advanceTo('a', 'review');
    cli('begin', 'a', 'review', 'sophie-code-reviewer');
    run(['round', 'a', 'review', '--by', 'sophie', '--blocks', 'sophie=sophie.txt'], (file) => (file === 'sophie.txt' ? reports['block.md'] : readText(file)), repo);
    cli('round', 'a', 'qa');
    cli('override', 'a', '--reason', 'close to done');
    cli('defer', 'a', '--issue', '7', '--reason', 'recall 0.9');
    finish('b');
    const result = cli('report');
    expect(result).toMatchObject({ items: 2, itemsWithOverride: '1/2', overrides: 1, deferred: 1, roundsByStep: { review: 1, qa: 1 }, blockedBy: { sophie: 1, qa: 1 }, corrupt: [] });
    expect(result.medianCodeRounds).toBe(1);
    const a = result.perItem.find((item: { id: string }) => item.id === 'a');
    expect(a).toMatchObject({ codeRounds: 2, agentCalls: 1, closed: false, hours: null });
    expect(result.perItem.find((item: { id: string }) => item.id === 'b')).toMatchObject({ closed: true, codeRounds: 0 });
    expect(result.promptWords).toBeGreaterThan(1000);
  });

  it('filters by start date and lists corrupt files instead of dropping them', () => {
    finish('b');
    writeFileSync(path.join(dir, 'bad.json'), '{');
    expect(cli('report', '--since', '2999-01-01')).toMatchObject({ items: 0, medianCodeRounds: null, corrupt: [expect.stringContaining('bad.json')] });
    expect(cli('report', '--since', '2000-01-01').items).toBe(1);
    expect(errorOf(() => cli('report', '--since', 'yesterday')).message).toContain('--since needs a date');
    expect(errorOf(() => cli('report', '--since')).message).toContain('--since needs a date');
  });

  it('works on an empty state folder', () => {
    rmSync(dir, { recursive: true, force: true });
    expect(cli('report')).toMatchObject({ items: 0, itemsWithOverride: '0/0', corrupt: [] });
  });
});

describe('defer', () => {
  it('records a heuristic finding as a tracked issue without a round, visible in status', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'review');
    const result = cli('defer', 'f', '--issue', '931', '--reason', 'precision 0.93 on corpus B, DoD floor 0.95');
    expect(result.deferred).toMatchObject([{ issue: 931, reason: 'precision 0.93 on corpus B, DoD floor 0.95' }]);
    expect(result.next).toBe('review');
    expect(result.totalRounds).toBe('0/3');
    expect(cli('defer', 'f', '--issue', '932', '--reason', 'recall 0.8').deferred).toHaveLength(2);
  });

  it.each([
    'security: path escapes the workspace',
    'CWE-400 on repeated keys',
    'quadratic complexity on nesting',
    'pairBases cubic cost on wide inputs',
    'unbounded walk over imports',
    'layers: analyzer imports vscode',
    'architecture rule broken',
    'touched-file coverage 70%',
    'regression against main on corpus A',
    'Régression sur le corpus A',
    'XSS in the SVG label',
    'listener leak on reload',
  ])('refuses to defer "%s" (exit 3)', (reason) => {
    cli('start', 'f', 'feature');
    const error = errorOf(() => cli('defer', 'f', '--issue', '1', '--reason', reason));
    expect(error.code).toBe(3);
    expect(error.message).toContain('is never deferred');
    expect(cli('status', 'f').deferred).toEqual([]);
  });

  it('needs a numeric issue and a reason, and an open item', () => {
    cli('start', 'f', 'feature');
    expect(errorOf(() => cli('defer', 'f', '--reason', 'x')).message).toContain('--issue <number>');
    expect(errorOf(() => cli('defer', 'f', '--issue', '#12', '--reason', 'x')).message).toContain('--issue <number>');
    expect(errorOf(() => cli('defer', 'f', '--issue', '12')).message).toContain('--reason');
    cli('close', 'f', '--reason', 'split');
    expect(errorOf(() => cli('defer', 'f', '--issue', '12', '--reason', 'x')).message).toContain('closed');
  });
});

describe('tier changes', () => {
  it('allows one tier change, keeps the branch, refuses a second (no ping-pong)', () => {
    cli('start', 'q', 'quick-win');
    cli('done', 'q', 'branch', '--artifact', 'branch=feat/x');
    const moved = cli('retier', 'q', 'feature');
    expect(moved.tier).toBe('feature');
    expect(moved.done).toEqual(['branch']);
    expect(moved.next).toBe('classify');
    expect(errorOf(() => cli('retier', 'q', 'quick-win')).code).toBe(3);
  });

  it('rejects unknown tiers', () => {
    expect(errorOf(() => cli('start', 'x', 'epicc')).message).toContain('Unknown tier');
    cli('start', 'x', 'bugfix');
    expect(errorOf(() => cli('retier', 'x', 'nope')).message).toContain('Unknown tier');
  });
});

describe('handoffs', () => {
  it('stores a five-field handoff per agent and returns it in status', () => {
    cli('start', 'f', 'feature');
    cli('handoff', 'f', 'lucas-analyzer-developer', 'handoff.txt');
    expect(cli('status', 'f').handoffs['lucas-analyzer-developer']).toContain('ACTION: implement');
  });

  it('rejects a handoff with a missing field or pasted output', () => {
    cli('start', 'f', 'feature');
    const missing = errorOf(() => run(['handoff', 'f', 'emma', 'x'], () => 'CONTEXT: a\nACTION: b'));
    expect(missing.message).toContain('PHASE, BLOCKERS, PRIOR OUTPUTS');
    const pasted = HANDOFF.replace('PRIOR OUTPUTS: spec docs/specs/42.md', 'PRIOR OUTPUTS: a\nb\nc');
    expect(errorOf(() => run(['handoff', 'f', 'emma', 'x'], () => pasted)).message).toContain('at most two lines');
  });

  it('caps ACTION at ACTION_MAX_CHARS and points to the spec hand-back checks', () => {
    cli('start', 'f', 'feature');
    const withAction = (body: string, head = 'ACTION:') => HANDOFF.replace('ACTION: implement section 2, tests with the code', `${head} ${body}`);
    expect(run(['handoff', 'f', 'emma', 'x'], () => withAction('a'.repeat(ACTION_MAX_CHARS))).handoffs.emma).toContain('a'.repeat(ACTION_MAX_CHARS));
    const long = errorOf(() => run(['handoff', 'f', 'emma', 'x'], () => withAction('a'.repeat(ACTION_MAX_CHARS + 1))));
    expect(long.message).toContain(`at most ${ACTION_MAX_CHARS} characters (got ${ACTION_MAX_CHARS + 1})`);
    expect(long.message).toContain('## Hand-back checks');
    expect(errorOf(() => run(['handoff', 'f', 'emma', 'x'], () => withAction('a'.repeat(ACTION_MAX_CHARS + 1), 'ACTION (lucas):'))).message).toContain('at most');
  });

  it('counts only the ACTION body when another field follows it', () => {
    cli('start', 'f', 'feature');
    const reordered = ['ACTION: implement section 2', 'CONTEXT: ' + 'c'.repeat(ACTION_MAX_CHARS * 2), 'PHASE: implement', 'BLOCKERS: none', 'PRIOR OUTPUTS: spec'].join('\n');
    expect(run(['handoff', 'f', 'emma', 'x'], () => reordered).handoffs.emma).toContain('ACTION: implement section 2');
  });

  it('accepts a field that names its target before the colon', () => {
    cli('start', 'f', 'feature');
    const named = HANDOFF.replace('ACTION:', 'ACTION (fresh agent):').replace('PRIOR OUTPUTS:', 'PRIOR OUTPUTS (r1):');
    expect(run(['handoff', 'f', 'emma', 'x'], () => named).handoffs.emma).toContain('ACTION (fresh agent):');
    const pasted = named.replace('PRIOR OUTPUTS (r1): spec docs/specs/42.md', 'PRIOR OUTPUTS (r1): a\nb\nc');
    expect(errorOf(() => run(['handoff', 'f', 'emma', 'x'], () => pasted)).message).toContain('at most two lines');
    expect(errorOf(() => run(['handoff', 'f', 'emma', 'x'], () => HANDOFF.replace('ACTION:', 'ACTION (x:'))).message).toContain('misses: ACTION');
  });
});

describe('parallel agents, undo and abandon', () => {
  it('keeps every agent started on the same step until the step is done', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'review');
    cli('begin', 'f', 'review', 'sophie-code-reviewer');
    cli('begin', 'f', 'review', 'nathan-security-analyst');
    cli('begin', 'f', 'review', 'sophie-code-reviewer');
    const status = cli('status', 'f');
    expect(status.interrupted).toContain('sophie-code-reviewer');
    expect(status.interrupted).toContain('nathan-security-analyst');
    expect(status.interrupted.match(/sophie/g)).toHaveLength(1);
    expect(cli('done', 'f', 'review', '--artifact', EVIDENCE.review).interrupted).toBeNull();
  });

  it('clears running agents on a round', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'review');
    cli('begin', 'f', 'review', 'sophie-code-reviewer');
    expect(cli('round', 'f', 'review', '--reason', 'BLOCK', ...REVIEW_BLOCK).interrupted).toBeNull();
  });

  it('reads a state written with a single running object', () => {
    cli('start', 'old', 'bugfix');
    const state = { ...createState('old', 'bugfix'), running: { step: 'diagnose', agent: 'diego', at: 't' } };
    writeFileSync(path.join(dir, 'old.json'), JSON.stringify(state));
    expect(cli('status', 'old').interrupted).toContain('diagnose (diego) since t');
    expect(cli('done', 'old', 'diagnose').interrupted).toBeNull();
  });

  it('reopens a step done by mistake and every later step, without a round', () => {
    cli('start', 'f', 'feature');
    cli('skip', 'f', 'classify', '--reason', 'small');
    advanceTo('f', 'branch');
    const undone = cli('undo', 'f', 'classify');
    expect(undone).toMatchObject({ next: 'classify', done: [], skipped: {}, totalRounds: `0/${LIMITS.total}` });
    expect(undone.gates).toEqual({});
  });

  it('needs a new GATE-6 approval after a round rewinds past it', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'merge');
    expect(cli('status', 'f').gates['GATE-6'].decision).toBe('approve');
    const rewound = cli('round', 'f', 'ci', '--reason', 'red after approval');
    expect(rewound.next).toBe('ci');
    expect(rewound.gates['GATE-6']).toBeUndefined();
    expect(rewound.gates['GATE-5'].decision).toBe('approve');
  });

  it('forgets the PR head and CI commits of reopened steps, and their running agents', () => {
    cli('start', 'q', 'quick-win');
    advanceTo('q', 'GATE-6');
    expect(cli('status', 'q')).toMatchObject({ ciCommits: 4, artifacts: { prHead: HEAD } });
    cli('begin', 'q', 'GATE-6', 'main');
    const undone = cli('undo', 'q', 'pr');
    expect(undone).toMatchObject({ next: 'pr', ciCommits: null, interrupted: null });
    expect(undone.artifacts.prHead).toBeUndefined();
  });

  it('drops gate decisions on a tier change', () => {
    cli('start', 'w', 'quick-win');
    cli('done', 'w', 'branch', '--artifact', 'branch=feat/x');
    expect(cli('retier', 'w', 'feature').gates).toEqual({});
  });

  it('refuses to undo a step not done, a human gate or a closed item', () => {
    cli('start', 'f', 'feature');
    expect(errorOf(() => cli('undo', 'f', 'spec')).message).toContain('not done');
    advanceTo('f', 'branch');
    expect(errorOf(() => cli('undo', 'f', 'GATE-5')).message).toContain('gate f GATE-5 reject');
    cli('close', 'f', '--reason', 'split into 898 and 899');
    expect(errorOf(() => cli('undo', 'f', 'spec')).message).toContain('closed');
  });

  it('abandons an item with steps left only with a reason', () => {
    cli('start', 'f', 'feature');
    expect(errorOf(() => cli('close', 'f')).message).toContain('close f --reason');
    expect(cli('close', 'f', '--reason', 'superseded by 894').closed).toBe(true);
    expect(cli('status')).toEqual([]);
  });
});

describe('one-line output of a change', () => {
  it('prints the next step, the gate and the step to redo', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'GATE-5');
    expect(briefLine('done', cli('status', 'f'))).toBe(`f [feature] done ok; next: GATE-5 (human gate); design rounds 0/${LIMITS.design}, code rounds 0/${LIMITS.total}, CI fixes 0/2`);
    advanceTo('f', 'review');
    expect(briefLine('round', cli('round', 'f', 'review', ...REVIEW_BLOCK))).toMatch(/round ok; redo from implement;.* next: implement/);
    expect(briefLine('close', cli('close', 'f', '--reason', 'x'))).toContain('next: closed');
  });
});

describe('resume after a stop or crash', () => {
  it('reports the interrupted agent step and the next step', () => {
    cli('start', 'f', 'feature');
    advanceTo('f', 'implement');
    cli('begin', 'f', 'implement', 'lucas-analyzer-developer');
    const resumed = cli('status', 'f');
    expect(resumed.next).toBe('implement');
    expect(resumed.interrupted).toContain('lucas-analyzer-developer');
    expect(cli('status')).toEqual([expect.objectContaining({ id: 'f', next: 'implement', interrupted: true })]);
    expect(cli('done', 'f', 'implement', '--artifact', 'handback=handback.json').interrupted).toBeNull();
  });

  it('refuses to start an item twice and points to status', () => {
    cli('start', 'f', 'feature');
    expect(errorOf(() => cli('start', 'f', 'feature')).message).toContain('status f');
  });

  it('reports a missing or corrupt state file clearly', () => {
    expect(errorOf(() => cli('status', 'nope')).message).toContain('start nope <tier>');
    writeFileSync(path.join(dir, 'bad.json'), '{"id": "bad",');
    expect(errorOf(() => cli('status', 'bad')).message).toContain('corrupt');
  });

  it('still lists the other open items when one state file is corrupt', () => {
    cli('start', 'ok', 'bugfix');
    writeFileSync(path.join(dir, 'bad.json'), '{"id": "bad",');
    expect(cli('status')).toEqual([
      expect.objectContaining({ id: 'bad', corrupt: expect.stringContaining('corrupt') }),
      expect.objectContaining({ id: 'ok', next: 'diagnose' }),
    ]);
  });

  it('lists nothing when no state folder exists', () => {
    rmSync(dir, { recursive: true, force: true });
    expect(cli('status')).toEqual([]);
  });
});

describe('input validation', () => {
  it('rejects path-like ids and unknown commands', () => {
    expect(errorOf(() => cli('start', '../etc', 'bugfix')).message).toContain('Invalid id');
    expect(errorOf(() => cli('status', '../x')).message).toContain('Invalid id');
    cli('start', 'f', 'feature');
    expect(errorOf(() => cli('frobnicate', 'f')).message).toContain('Usage');
    expect(errorOf(() => cli('done')).message).toContain('Usage');
  });

  it('builds a summary from a fresh state', () => {
    const state = createState('s', 'adr', 'epic-1');
    expect(nextStep(state)).toBe('options');
    expect(summary(state)).toMatchObject({ parent: 'epic-1', nextIsHumanGate: false, ciFixes: '0/2' });
  });
});

describe('pre-push report and CI commits', () => {
  it('refuses checks without a report, then accepts a green one for HEAD', () => {
    cli('start', 'p', 'feature');
    advanceTo('p', 'checks');
    expect(errorOf(() => cli('done', 'p', 'checks')).message).toContain('aidd:prepush');
    expect(cli('done', 'p', 'checks', '--artifact', 'prepush=green.json').next).toBe('qa');
  });

  it.each([
    ['a failed check', JSON.stringify({ head: HEAD, ok: false, checks: { ...ALL_GREEN, sonar: { ok: false } } }), 'failed checks: sonar'],
    ['ok true but a failed check', JSON.stringify({ head: HEAD, ok: true, checks: { ...ALL_GREEN, e2e: { ok: false } } }), 'failed checks: e2e'],
    ['another commit', JSON.stringify({ head: 'b'.repeat(40), ok: true, checks: ALL_GREEN }), 'rerun it'],
    ['a check missing (--only run)', JSON.stringify({ head: HEAD, ok: true, checks: { sonar: { ok: true } } }), 'misses checks: layers, private, review, tests, coverage, duplication, windows, bidi, e2e'],
    ['unreadable JSON', '{', 'unreadable'],
  ])('refuses a report with %s', (_name, text, message) => {
    reports['bad.json'] = text;
    cli('start', 'r', 'bugfix');
    advanceTo('r', 'checks');
    const error = errorOf(() => cli('done', 'r', 'checks', '--artifact', 'prepush=bad.json'));
    expect(error.message).toContain(message);
    expect(cli('status', 'r').next).toBe('checks');
  });

  it('loads a report written before the complexity check and refuses one with it failed', () => {
    reports['old.json'] = JSON.stringify({ head: HEAD, ok: true, checks: ALL_GREEN });
    cli('start', 'x', 'bugfix');
    advanceTo('x', 'checks');
    reports['red-complexity.json'] = JSON.stringify({ head: HEAD, ok: false, checks: { ...ALL_GREEN, complexity: { ok: false } } });
    expect(errorOf(() => cli('done', 'x', 'checks', '--artifact', 'prepush=red-complexity.json')).message).toContain('failed checks: complexity');
    expect(cli('done', 'x', 'checks', '--artifact', 'prepush=old.json').next).toBe('qa');
  });

  it('loads a hand-back without complexity and refuses it failed', () => {
    cli('start', 'y', 'feature');
    advanceTo('y', 'implement');
    reports['hb-red.json'] = JSON.stringify({ head: HEAD, tree: TREE, ok: false, checks: { ...ALL_GREEN, complexity: { ok: false } } });
    expect(errorOf(() => cli('done', 'y', 'implement', '--artifact', 'handback=hb-red.json')).message).toContain('failed checks: complexity');
    expect(cli('done', 'y', 'implement', '--artifact', 'handback=handback.json').next).toBe('checks');
  });

  it('takes the green hand-back report as the checks report while HEAD has not moved', () => {
    cli('start', 'r', 'feature');
    advanceTo('r', 'implement');
    cli('done', 'r', 'implement', '--artifact', 'handback=handback.json');
    expect(cli('done', 'r', 'checks', '--artifact', 'prepush=handback.json').next).toBe('qa');
  });

  it('lists complexity as a check but does not require it', () => {
    expect(PREPUSH_CHECKS).toContain('complexity');
    expect(REQUIRED_CHECKS).not.toContain('complexity');
    expect(REQUIRED_CHECKS).toHaveLength(PREPUSH_CHECKS.length - 1);
  });

  it('counts the commits pushed after the PR opened when CI completes', () => {
    cli('start', 'c', 'quick-win');
    advanceTo('c', 'pr');
    expect(errorOf(() => cli('done', 'c', 'pr')).message).toContain('"pr" needs a green report for HEAD: the hand-back report when HEAD has not moved');
    expect(cli('done', 'c', 'pr', '--artifact', 'prepush=green.json').artifacts.prHead).toBe(HEAD);
    expect(cli('done', 'c', 'ci').ciCommits).toBe(4);
  });

  it('refuses implement without a green hand-back report for the working tree as it is now', () => {
    cli('start', 'h', 'feature');
    advanceTo('h', 'implement');
    expect(errorOf(() => cli('done', 'h', 'implement')).message).toContain('--handback --report');
    reports['edited.json'] = JSON.stringify({ head: HEAD, tree: 'c'.repeat(40), ok: true, checks: ALL_GREEN });
    expect(errorOf(() => cli('done', 'h', 'implement', '--artifact', 'handback=edited.json')).message).toContain('edited since');
    reports['red.json'] = JSON.stringify({ head: HEAD, tree: TREE, ok: false, checks: { ...ALL_GREEN, coverage: { ok: false } } });
    expect(errorOf(() => cli('done', 'h', 'implement', '--artifact', 'handback=red.json')).message).toContain('failed checks: coverage');
    reports['part.json'] = JSON.stringify({ head: HEAD, tree: TREE, ok: true, checks: { sonar: { ok: true } } });
    expect(errorOf(() => cli('done', 'h', 'implement', '--artifact', 'handback=part.json')).message).toContain('misses checks: layers, private, review');
    expect(cli('done', 'h', 'implement', '--artifact', 'handback=handback.json').next).toBe('checks');
  });

  it('needs no hand-back report where the tier has no checks step (optimize)', () => {
    cli('start', 'o', 'optimize');
    advanceTo('o', 'implement');
    expect(cli('done', 'o', 'implement').next).toBe('measure');
  });

  it('refuses ci while SonarCloud reports issues or a failed gate on the PR', () => {
    cli('start', 's', 'quick-win');
    advanceTo('s', 'ci');
    sonar.findings = ['src/a.ts:3 typescript:S6606 Prefer using nullish coalescing'];
    const error = errorOf(() => cli('done', 's', 'ci'));
    expect(error.message).toContain('S6606');
    expect(cli('status', 's').next).toBe('ci');
    sonar.findings = [];
    expect(cli('done', 's', 'ci').next).toBe('GATE-6');
  });

  it('fingerprints the working tree (edits and untracked files) without touching the real index', () => {
    const repoDir = mkdtempSync(path.join(tmpdir(), 'aidd-tree-'));
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repoDir, encoding: 'utf8' }).trim();
    try {
      git('init', '-q');
      writeFileSync(path.join(repoDir, 'a.txt'), 'one');
      git('add', 'a.txt');
      git('commit', '-qm', 'init');
      const clean = worktreeTree(repoDir);
      expect(clean).toBe(git('rev-parse', 'HEAD^{tree}'));
      writeFileSync(path.join(repoDir, 'b.txt'), 'new');
      const untracked = worktreeTree(repoDir);
      writeFileSync(path.join(repoDir, 'a.txt'), 'two');
      expect(new Set([clean, untracked, worktreeTree(repoDir)]).size).toBe(3);
      expect(git('status', '--porcelain')).toBe('M a.txt\n?? b.txt');
    } finally {
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it('formats SonarCloud issues one line each, with the failed gate first', () => {
    const issue = { component: 'org_project:src/a.ts', line: 3, rule: 'typescript:S6606', message: 'Prefer ??' };
    expect(sonarFindings([issue], 'OK')).toEqual(['src/a.ts:3 typescript:S6606 Prefer ??']);
    expect(sonarFindings([{ ...issue, line: undefined }], 'ERROR')).toEqual(['quality gate ERROR', 'src/a.ts:? typescript:S6606 Prefer ??']);
    expect(sonarFindings([], 'OK')).toEqual([]);
  });

  it('leaves ciCommits null when the PR head was never recorded', () => {
    expect(summary(createState('n', 'feature')).ciCommits).toBeNull();
  });
});

describe('evidence for the files that ship', () => {
  const state = { id: 'x', tier: 'bugfix' };
  const verify = (step: string, report: object, head: string, headTree: string) => () =>
    verifyPrepush(state, step, { prepush: 'r.json' }, () => JSON.stringify({ ...JSON.parse(GREEN), ...report }), head, headTree);

  it('accepts a report made before the commit at checks, not at pr, whose commit messages are unchecked', () => {
    expect(verify('checks', { head: 'old', tree: 't' }, 'new', 't')).not.toThrow();
    expect(verify('pr', { head: 'old', tree: 't' }, 'new', 't')).toThrow('rerun it');
  });

  it('refuses a report on files that were never committed', () => {
    for (const step of ['checks', 'pr']) expect(verify(step, { head: 'h', tree: 'worktree' }, 'h', 'committed')).toThrow("differ from HEAD's");
  });

  it('refuses a branch step without the branch name', () => {
    cli('start', 'b', 'quick-win');
    expect(errorOf(() => cli('done', 'b', 'branch')).message).toContain('--artifact branch=<name>');
  });
});

describe('plan before code', () => {
  const done = (id: string, step = 'plan') => cli('done', id, step, ...(EVIDENCE[step] ? ['--artifact', EVIDENCE[step]] : []));
  const at = (tier: string, step: string) => {
    cli('start', 'p', tier);
    advanceTo('p', step);
  };

  it.each(['feature', 'quick-win', 'bugfix', 'optimize'])('stops %s at GATE-PLAN, and no code step starts before it', (tier) => {
    at(tier, 'GATE-PLAN');
    expect(cli('status', 'p').nextIsHumanGate).toBe(true);
    expect(errorOf(() => cli('begin', 'p', 'implement', 'lucas-analyzer-developer')).message).toContain('"GATE-PLAN"');
  });

  it.each([
    ['no title', PLAN.replace('# Plan', 'Plan'), 'must start with'],
    ['a missing field', PLAN.replace('**Risks:** none\n', ''), 'misses "**Risks:**"'],
    ['an empty field', PLAN.replace('**Risks:** none', '**Risks:**'), 'misses "**Risks:**"'],
    ['too many lines', `${PLAN}\n${'- x\n'.repeat(16)}`, 'has 26 lines'],
    ['no cited file', PLAN.replaceAll('`', ''), 'cites no file'],
    ['a file not found', PLAN.replace(' (new)', ''), 'cites src/gone/new.ts, not found'],
  ])('refuses a plan with %s', (_name, text, message) => {
    at('bugfix', 'plan');
    plan.text = text;
    expect(errorOf(() => done('p')).message).toContain(message);
    expect(cli('status', 'p').next).toBe('plan');
  });

  it('takes a field continued on the next lines, CRLF ends and exactly 25 lines', () => {
    at('bugfix', 'plan');
    plan.text = `${PLAN.replace('**Risks:** none', '**Risks:**\n- a')}\n${'- x\n'.repeat(14)}`.replaceAll('\n', '\r\n');
    expect(done('p').next).toBe('plan-review');
  });

  it('refuses a review that covers another plan, blocks, or is missing', () => {
    at('bugfix', 'plan-review');
    expect(errorOf(() => cli('done', 'p', 'plan-review')).message).toContain("Julien's report");
    for (const text of [`HEAD: ${HEAD}\nVERDICT: PASS`, `PLAN: ${'e'.repeat(40)}\nVERDICT: PASS`, `PLAN: ${plan.hash}\nplan.md:1: BLOCK: x\nVERDICT: PASS`]) {
      expect(errorOf(() => run(['done', 'p', 'plan-review', '--artifact', 'plan-review=r.md'], () => text, repo)).code).toBe(2);
    }
  });

  it('drops the approval when the plan changes, and takes it back when the text is restored', () => {
    at('bugfix', 'implement');
    const { hash } = plan;
    plan.hash = 'e'.repeat(40);
    for (const command of [['begin', 'p', 'implement', 'x'], ['done', 'p', 'implement', '--artifact', EVIDENCE.implement ?? 'handback=handback.json']]) expect(errorOf(() => cli(...command)).message).toContain('changed since "plan"');
    plan.hash = hash;
    expect(cli('begin', 'p', 'implement', 'x').next).toBe('implement');
    expect(cli('undo', 'p', 'plan').next).toBe('plan');
    expect(load('p').gates['GATE-PLAN']).toBeUndefined();
  });

  it('sends a rejected plan back to plan, as a design round', () => {
    at('bugfix', 'GATE-PLAN');
    expect(cli('gate', 'p', 'GATE-PLAN', 'reject', '--reason', 'forgot the MCP').next).toBe('plan');
    expect(cli('status', 'p').totalRounds).toBe('0/3');
  });

  it('takes a short plan without plan-review, only for one existing file and a small change', () => {
    at('quick-win', 'plan');
    plan.text = SHORT.replace('`src/a.ts`', '`src/a.ts`, `src/b.ts`');
    expect(errorOf(() => done('p')).message).toContain('one existing file');
    plan.text = SHORT;
    expect(done('p').next).toBe('GATE-PLAN');
    cli('gate', 'p', 'GATE-PLAN', 'approve');
    plan.added = [4];
    expect(errorOf(() => cli('done', 'p', 'implement', '--artifact', 'handback=handback.json')).message).toContain('outgrew its short plan');
    plan.added = [1];
    expect(cli('done', 'p', 'implement', '--artifact', 'handback=handback.json').next).toBe('checks');
  });

  it('refuses --by on a plan-review round: no git range shows the plan', () => {
    at('bugfix', 'GATE-PLAN');
    expect(errorOf(() => cli('round', 'p', 'plan-review', '--by', 'julien', '--blocks', 'julien=julien.md')).message).toContain('takes no --by');
  });

  it('refuses a short plan in a feature', () => {
    at('feature', 'plan');
    plan.text = SHORT;
    expect(errorOf(() => done('p')).message).toContain('cannot be short');
  });

  it('asks once for one plan shared by an optimize item and its child', () => {
    at('optimize', 'implement');
    cli('start', 'c', 'quick-win', '--parent', 'p');
    cli('done', 'c', 'branch', '--artifact', 'branch=feat/c');
    expect(done('c').next).toBe('implement');
    cli('start', 'd', 'quick-win', '--parent', 'p');
    cli('done', 'd', 'branch', '--artifact', 'branch=feat/d');
    plan.hash = 'e'.repeat(40);
    expect(done('d').next).toBe('plan-review');
  });

  it('leaves an epic plan alone', () => {
    cli('start', 'e', 'epic');
    plan.text = 'free text';
    advanceTo('e', 'GATE-4');
    expect(load('e').plan).toBeUndefined();
  });

  it('lets an item whose code started before version 3 go on, and asks a plan of one that had not', () => {
    const old = (id: string, done: string[], events: string[]) => writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({ ...createState(id, 'bugfix'), version: 2, done, history: events.map((detail) => ({ at: '', event: 'done', detail })) }));
    old('o1', ['diagnose', 'branch', 'implement', 'checks', 'qa'], ['diagnose', 'branch', 'implement', 'checks', 'qa']);
    expect(cli('status', 'o1').next).toBe('review');
    expect(cli('round', 'o1', 'review', ...REVIEW_BLOCK, '--reason', 'x').next).toBe('implement');
    old('o2', ['diagnose', 'branch'], ['diagnose', 'branch']);
    expect(cli('status', 'o2').next).toBe('plan');
    expect(cli('retier', 'o1', 'feature').next).toBe('classify');
    advanceTo('o1', 'GATE-PLAN');
  });

  it('stores goal mode in the item and asks once at a local start', () => {
    delete process.env.AIDD_GOAL;
    const started = cli('start', 'g', 'bugfix');
    if (process.env.CLAUDE_CODE_REMOTE !== 'true') expect(briefLine('start', started)).toContain('goal g on|off');
    expect(cli('goal', 'g', 'on').goal).toBe(true);
    expect(cli('goal', 'g', 'off').goal).toBe(false);
    expect(errorOf(() => cli('goal', 'g', 'maybe')).message).toContain('on or off');
    const set = cli('start', 'g2', 'bugfix', '--goal');
    expect(briefLine('start', set)).not.toContain('goal mode');
    expect(briefLine('start', cli('start', 'g3', 'bug-hunt'))).not.toContain('goal mode');
  });
});

describe('tickets worked on at the same time', () => {
  const PLANNED = { id: 'other', plan: { files: ['src/a.ts', 'src/z.ts'] }, gates: { 'GATE-PLAN': { decision: 'approve' } } };
  const other = (state: Record<string, unknown> = {}) => { others.items = [{ checkout: '/w/other', state: { ...PLANNED, ...state } }]; };
  const at = (step: string) => {
    cli('start', 'p', 'bugfix');
    advanceTo('p', step);
  };
  const approve = () => cli('gate', 'p', 'GATE-PLAN', 'approve');
  const implement = () => cli('done', 'p', 'implement', '--artifact', 'handback=handback.json');

  afterEach(() => {
    Object.assign(others, { items: [], changed: [] });
    Object.assign(main, { base: 'e'.repeat(40), behind: [] });
  });

  it('refuses the plan that names a file another ticket holds, with the ticket and the file', () => {
    at('GATE-PLAN');
    other();
    const error = errorOf(approve);
    expect(error.code).toBe(3);
    expect(error.message).toContain('src/a.ts (ticket other, /w/other)');
    expect(error.message).not.toContain('src/z.ts');
    expect(cli('status', 'p').next).toBe('GATE-PLAN');
  });

  it.each([
    ['no shared file', { plan: { files: ['src/z.ts'] } }],
    ['a finished ticket', { closed: true }],
    ['a plan not approved yet', { gates: {} }],
    ['its parent', { id: 'epic' }],
    ['a file the human let the other ticket share with it', { shared: { 'src/a.ts': ['p'] } }],
    ['a sub-ticket that only inherited the plan', { gates: { 'GATE-PLAN': { decision: 'approve', from: 'epic2' } } }],
    ['itself in another checkout', { id: 'p' }],
  ])('approves next to %s', (name, state) => {
    cli('start', 'p', 'bugfix', ...(name === 'its parent' ? ['--parent', 'epic'] : []));
    advanceTo('p', 'GATE-PLAN');
    other(state);
    expect(approve().next).toBe('implement');
  });

  it('checks again the files really changed, when the code outgrew its plan', () => {
    at('implement');
    other({ plan: { files: ['src/c.ts'] } });
    others.changed = ['src/a.ts', 'src/c.ts'];
    expect(errorOf(implement)).toMatchObject({ code: 3, message: expect.stringContaining('src/c.ts (ticket other') });
    expect(load('p').changed).toBeUndefined(); // refused: the ticket that had the file first is not blocked in turn
    others.changed = ['src/a.ts'];
    expect(implement().next).toBe('checks');
    expect(load('p')).toMatchObject({ changed: ['src/a.ts'] });
  });

  it('sees the files a ticket changed outside its plan', () => {
    at('GATE-PLAN');
    other({ plan: { files: [] }, changed: ['src/a.ts'] });
    expect(errorOf(approve).message).toContain('src/a.ts');
  });

  it('lets the human share a file, with a recorded reason', () => {
    at('GATE-PLAN');
    other();
    expect(errorOf(() => cli('share', 'p', 'src/a.ts')).message).toContain('--reason');
    expect(errorOf(() => cli('share', 'p', '--reason', 'x')).message).toContain('needs files');
    expect(errorOf(() => cli('share', 'p', 'src/typo.ts', '--reason', 'x')).message).toContain('No other open ticket holds src/typo.ts');
    cli('share', 'p', String.raw`.\src\a.ts`, '--reason', 'two far apart functions');
    expect(load('p').shared).toEqual({ 'src/a.ts': ['other'] });
    others.items.push({ checkout: '/w/third', state: { ...PLANNED, id: 'third' } });
    expect(errorOf(approve).message).toContain('ticket third');
    others.items.pop();
    expect(approve().next).toBe('implement');
    expect(load('p').history.some((entry: { event: string; detail: string }) => entry.event === 'share' && entry.detail.includes('two far apart functions'))).toBe(true);
  });

  it('refuses GATE-6 while main has source this branch lacks, then asks a report for the rebased commit', () => {
    at('GATE-6');
    main.behind = ['src/x.ts'];
    expect(errorOf(() => cli('gate', 'p', 'GATE-6', 'approve')).message).toContain('git rebase origin/main');
    Object.assign(main, { behind: [], base: 'f'.repeat(40) });
    expect(errorOf(() => cli('gate', 'p', 'GATE-6', 'approve')).message).toContain('needs a green report');
    expect(cli('gate', 'p', 'GATE-6', 'approve', '--artifact', 'prepush=green.json').next).toBe('merge');
    expect(load('p').artifacts.prBase).toBe(main.base);
    // Rebased once more while the merge waits: approved again, without a round.
    main.base = '1'.repeat(40);
    expect(errorOf(() => cli('gate', 'p', 'GATE-6', 'approve')).message).toContain('gate p GATE-6 approve [--artifact delta=<report>] --artifact prepush');
    expect(cli('gate', 'p', 'GATE-6', 'approve', '--artifact', 'prepush=green.json').next).toBe('merge');
    expect(load('p').done.filter((step: string) => step === 'GATE-6')).toHaveLength(1);
    expect(cli('status', 'p').totalRounds).toBe('0/3');
  });

  it('refuses a plan whose Files field names no file', () => {
    at('plan');
    plan.text = PLAN.replace('`src/a.ts:12`, `src/gone/new.ts` (new)', 'some').replace('**Callers:** none', '**Callers:** `src/a.ts`');
    expect(errorOf(() => cli('done', 'p', 'plan')).message).toContain('names no file under');
  });

  it('reads the items of every checkout, skips a deleted one, stops on an unreadable one', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'aidd-overlap-'));
    try {
      const dir = path.join(root, 'one', '.claude', 'aidd-state');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, '7.json'), '{"id":"7"}');
      const list = ['one', 'gone'].map((name) => `worktree ${path.join(root, name)}\nHEAD x\n`).join('\n');
      expect(itemsOfCheckouts(list)).toEqual([{ checkout: path.join(root, 'one'), state: { id: '7' } }]);
      writeFileSync(path.join(dir, '8.json'), '{');
      expect(() => itemsOfCheckouts(list)).toThrow('8.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
