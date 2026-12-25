#!/usr/bin/env node
// Deterministic AIDD workflow state: step order, loop bounds, tier changes, human gates,
// agent handoffs and crash-safe resume. Used by the /aidd-* commands (.claude/commands/).
// Exit codes: 0 ok, 2 invalid use, 3 bound reached or gate refused (stop and ask the human).
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { itemsOfCheckouts, overlaps, planField } from './aidd-overlap.mjs';

export const WORKFLOWS = {
  epic: ['brief', 'GATE-0', 'stories', 'stories-review', 'design', 'design-review', 'ux', 'security', 'security-review', 'plan', 'plan-review', 'GATE-4'],
  feature: ['classify', 'plan', 'plan-review', 'GATE-PLAN', 'spec', 'spec-review', 'GATE-5', 'branch', 'acceptance', 'implement', 'checks', 'qa', 'review', 'package', 'docs', 'pr', 'ci', 'demo', 'GATE-6', 'merge'],
  'quick-win': ['branch', 'plan', 'plan-review', 'GATE-PLAN', 'implement', 'checks', 'qa', 'review', 'pr', 'ci', 'GATE-6', 'merge'],
  bugfix: ['diagnose', 'branch', 'plan', 'plan-review', 'GATE-PLAN', 'implement', 'checks', 'qa', 'review', 'pr', 'ci', 'GATE-6', 'merge'],
  'bug-hunt': ['investigate', 'report'],
  'leak-check': ['audit', 'report'],
  optimize: ['analyze', 'baseline', 'plan', 'plan-review', 'GATE-PLAN', 'implement', 'measure', 'report'],
  'security-audit': ['threat-model', 'attack', 'harden', 'report'],
  adr: ['options', 'challenge', 'write', 'GATE-ADR'],
};
export const OPTIONAL_STEPS = new Set(['classify', 'spec', 'spec-review', 'acceptance', 'ux', 'package', 'docs', 'demo', 'security', 'security-review']);
// total = code rounds (implement onwards); design = rounds before implement (spec, stories, design reviews), counted apart
// so spec work never leaves the code without a round (2026-12-15 retro: spec spill caused most overrides).
export const LIMITS = { perStep: 2, total: 3, design: 3, ci: 2, diagnostic: 1 };
const DIAGNOSTIC_STEPS = new Set(['investigate', 'audit', 'measure']);
const HANDOFF_FIELDS = ['CONTEXT', 'PHASE', 'BLOCKERS', 'PRIOR OUTPUTS', 'ACTION'];
export const ACTION_MAX_CHARS = 800;
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export class AiddError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

const isGate = (step) => step.startsWith('GATE-');
const now = () => new Date().toISOString();

// Steps added after items already ran: a state written before (no version) never gets them, so its next step stays put.
const ADDED_IN_V2 = new Set(['acceptance']);
const PLAN_STEPS = new Set(['plan', 'plan-review', 'GATE-PLAN']);
export const STATE_VERSION = 3;

const hasPlanGate = (state) => WORKFLOWS[state.tier].includes('GATE-PLAN'); // an epic's plan is approved at GATE-4
// An item whose code was started before the plan step existed goes on without one; read from the history, because a round reopens implement.
const startedUnplanned = (state) => (state.version ?? 1) < 3 && state.history.some(({ event, detail }) => ['begin', 'done'].includes(event) && detail.split(' ')[0] === 'implement');

function steps(state) {
  let list = WORKFLOWS[state.tier];
  if ((state.version ?? 1) < 2) list = list.filter((step) => !ADDED_IN_V2.has(step));
  if (hasPlanGate(state) && state.skipped.spec) list = list.filter((step) => step !== 'GATE-5'); // no spec written: GATE-PLAN approved it all
  if (state.qaLast) list = list.flatMap((step) => ({ qa: [], review: ['review', 'qa'] })[step] ?? [step]);
  return hasPlanGate(state) && startedUnplanned(state) ? list.filter((step) => !PLAN_STEPS.has(step)) : list;
}

export function nextStep(state) {
  return steps(state).find((step) => !state.done.includes(step)) ?? null;
}

// Step the rework restarts from when a check, review or devil blocks.
export function rewindTarget(tier, step) {
  const list = WORKFLOWS[tier];
  if (['checks', 'qa', 'review', 'measure'].includes(step) && list.includes('implement')) return 'implement';
  if (step === 'ci' || DIAGNOSTIC_STEPS.has(step)) return step;
  if (step === 'GATE-PLAN') return 'plan';
  if (step.endsWith('-review') || isGate(step)) return list[list.indexOf(step) - 1];
  if (['attack', 'challenge'].includes(step)) return list[list.indexOf(step) - 1];
  throw new AiddError(`Step "${step}" cannot raise a correction round in tier ${tier}.`);
}

// Reopens target and every later step. What those steps recorded goes with them: a reopened gate needs a
// new human decision (the merge hook reads state.gates), a reopened pr or ci a new head and commit count.
function rewind(state, target) {
  const list = steps(state);
  const from = list.indexOf(target);
  const reopened = state.done.filter((step) => list.indexOf(step) >= from);
  state.done = state.done.filter((step) => list.indexOf(step) < from);
  for (const step of reopened) {
    delete state.skipped[step];
    delete state.gates[step];
  }
  if (reopened.includes('pr')) for (const key of ['prHead', 'prBase']) delete state.artifacts[key];
  if (reopened.includes('review')) delete state.artifacts.reviewHead;
  if (reopened.includes('ci')) delete state.ciCommits;
  return reopened;
}

function log(state, event, detail = '', extra = {}) {
  state.history.push({ at: now(), event, detail, ...extra });
  state.updatedAt = now();
}

export function createState(id, tier, parent = null, goal = null) {
  if (!ID_PATTERN.test(id)) throw new AiddError(`Invalid id "${id}": use letters, digits, ".", "_" or "-" (max 64).`);
  if (!WORKFLOWS[tier]) throw new AiddError(`Unknown tier "${tier}". Known: ${Object.keys(WORKFLOWS).join(', ')}.`);
  const state = { id, tier, parent, goal, version: STATE_VERSION, done: [], skipped: {}, rounds: {}, totalRounds: 0, designRounds: 0, ciFixes: 0, overrides: 0, tierChanges: 0, gates: {}, running: null, artifacts: {}, handoffs: {}, history: [], closed: false };
  log(state, 'start', tier);
  return state;
}

function expectNext(state, step) {
  if (state.closed) throw new AiddError(`${state.id} is closed.`);
  const next = nextStep(state);
  if (next !== step) throw new AiddError(`Out of order: next step of ${state.id} is "${next}", not "${step}".`);
}

// Agents running now. Several agents may run one step in parallel (reviews); a state written before
// that stored a single object.
export function runningAgents(state) {
  if (!state.running) return [];
  return Array.isArray(state.running) ? state.running : [state.running];
}

// Review lines are "path:line: PASS|BLOCK|NOTE: <finding>. Fix: <action>" (.claude/rules/agent-workflow.md); a NOTE never blocks.
const REVIEW_LINE = /^(\S+:\d+): (PASS|BLOCK):/;
const reviewLines = (text) => text.split('\n').flatMap((line) => {
  const match = REVIEW_LINE.exec(line.trim());
  return match ? [{ key: match[1], verdict: match[2] }] : [];
});
const sameSha = (short, full) => /^[0-9a-f]{7,40}$/.test(short) && full.startsWith(short);

// A blocker proves its re-review with a report: "DIFF: <reviewBase>..<HEAD>" first, then one PASS line per BLOCK it raised.
export function verifyRereview(state, artifacts, readText, head) {
  const { step, base, blocks } = state.rerun;
  if (head === base) throw new AiddError(`HEAD is still ${base.slice(0, 12)}, the reviewed commit: commit the fix before the re-review.`);
  for (const name of state.rerun.agents) {
    const file = artifacts[`rereview-${name}`];
    const range = `${base.slice(0, 12)}..${head.slice(0, 12)}`;
    if (!file) throw new AiddError(`"${step}" needs the re-review of ${name} on git diff ${range}: "done ${state.id} ${step} --artifact rereview-${name}=<report>".`);
    let text;
    try {
      text = readText(file);
    } catch (error) {
      throw new AiddError(`Re-review ${file} unreadable (${error.message}).`);
    }
    const first = text.trim().split('\n')[0].trim();
    const diff = first.startsWith('DIFF: ') ? first.slice(6).split('..') : [];
    if (diff.length !== 2 || !sameSha(diff[0], base) || !sameSha(diff[1], head)) throw new AiddError(`Re-review ${file} must start with "DIFF: ${range}" (the delta since the BLOCK, up to HEAD).`);
    const lines = reviewLines(text);
    const unanswered = blocks[name].filter((key) => !lines.some((line) => line.key === key));
    if (unanswered.length > 0) throw new AiddError(`Re-review ${file} does not answer the BLOCK at ${unanswered.join(', ')}: answer each with its own "path:line" and PASS or BLOCK.`);
    const still = lines.filter((line) => line.verdict === 'BLOCK').map((line) => line.key);
    if (still.length > 0) throw new AiddError(`Re-review ${file} still blocks at ${still.join(', ')}: record a new round, not "done".`);
  }
}

// QA and reviews prove themselves like checks do: a report for HEAD with a verdict. Before, both were recorded done on
// a word alone (audit of 2026-12-22: an item merged with six fix commits no reviewer had read).
const VERDICTS = { qa: 'PASS', review: 'APPROVED', 'plan-review': 'PASS' };

function readReport(file, readText) {
  try {
    return readText(file).trim();
  } catch (error) {
    throw new AiddError(`Report ${file} unreadable (${error.message}).`);
  }
}

/** The commit a review or QA report covers: "HEAD: <sha>", or the end of "DIFF: <base>..<head>" for a re-review. */
function reviewedCommit(file, readText, repo) {
  const sha = /^(?:HEAD: |DIFF: [0-9a-f]{7,40}\.\.)([0-9a-f]{7,40})\s*$/.exec(readReport(file, readText).split('\n')[0])?.[1];
  if (!sha) throw new AiddError(`Report ${file} must start with "HEAD: <sha>" or "DIFF: <base>..<sha>": the commit it reviewed.`);
  try {
    return repo.commit(sha);
  } catch {
    throw new AiddError(`Report ${file} names the commit ${sha}, which this checkout does not have.`);
  }
}

/** The commit a re-review starts from. The fix may be committed before the round is recorded: the reports say what was reviewed, not HEAD. */
function reviewedBase(step, reports, readText, repo) {
  if (reports.length === 0) return null;
  if (step !== 'qa' && step !== 'review') return repo.head(); // the reports of the other steps name no commit
  return reports
    .map((file) => reviewedCommit(file, readText, repo))
    .reduce((oldest, sha) => (repo.commitsSince(sha) > repo.commitsSince(oldest) ? sha : oldest));
}

/** A QA or review report: "HEAD: <sha>" first, no BLOCK line, "VERDICT: PASS|APPROVED" on a line of its own. */
export function verifyVerdict(file, step, readText, head, label = 'HEAD') {
  const text = readReport(file, readText);
  const [first] = text.split('\n');
  if (!first.startsWith(`${label}: `) || !sameSha(first.slice(6).trim(), head)) throw new AiddError(`Report ${file} must start with "${label}: ${head.slice(0, 12)}" (${label === 'HEAD' ? 'the commit it covers, which must be HEAD' : 'git hash-object of the plan it covers'}).`);
  const blocks = reviewLines(text).filter((line) => line.verdict === 'BLOCK').map((line) => line.key);
  if (blocks.length > 0) throw new AiddError(`Report ${file} blocks at ${blocks.join(', ')}: record a round, not "done".`);
  if (!text.split('\n').some((line) => line.trim() === `VERDICT: ${VERDICTS[step]}`)) throw new AiddError(`Report ${file} needs the line "VERDICT: ${VERDICTS[step]}".`);
}

function verifyReports(state, step, artifacts, repo) {
  const keys = Object.keys(artifacts).filter((key) => (step === 'qa' ? key === 'qa' : key.startsWith('review-')));
  const rerun = state.rerun?.step === step; // the rereview reports of the blockers replace Sophie's
  if (step === 'review' && !rerun && !artifacts['review-sophie']) throw new AiddError(`"review" needs one report per reviewer, Sophie's included: "done ${state.id} review --artifact review-sophie=<report> [--artifact review-nathan=<report>]".`);
  if (step === 'qa' && !rerun && !artifacts.qa) throw new AiddError(`"qa" needs its report: "done ${state.id} qa --artifact qa=<report>".`);
  for (const key of keys) verifyVerdict(artifacts[key], step, repo.readText, repo.head());
}

// Source changed after the review (a CI or Sonar fix) is read before the human decides on it.
function verifyReviewedDelta(state, artifacts, repo) {
  const base = state.artifacts.reviewHead;
  if (!base) return;
  const head = repo.head();
  const changed = base === head ? [] : repo.sourceChanged(base);
  if (changed.length === 0) return;
  const range = `${base.slice(0, 12)}..${head.slice(0, 12)}`;
  const file = artifacts.delta;
  if (!file) throw new AiddError(`${changed.length} source file(s) changed since the review (${changed.slice(0, 3).join(', ')}): have sophie-code-reviewer read git diff ${range}, then "gate ${state.id} GATE-6 approve --artifact delta=<report>", with its other --artifact flags.`);
  verifyVerdict(file, 'review', repo.readText, head);
}

// The plan the human approves before any code. "# Short plan": one changed line, five fields, no plan-review.
const SHORT_FIELDS = ['Goal', 'Cause or need', 'Files', 'Callers', 'Tests'];
export const PLAN_FIELDS = [...SHORT_FIELDS, 'Edge cases', 'Risks', 'Out of scope', 'Questions'];
export const PLAN_LIMITS = { lines: 25, shortLines: 6, shortAdded: 3 }; // title included; shortAdded = lines added or deleted outside tests and docs
const planFile = (id) => path.join(stateDir(), id, 'plan.md');

/** Files a plan cites: `path/with.ext` or `path/with.ext:12`, "(new)" after the ones it creates. */
export function citedFiles(text) {
  const parts = text.split('`');
  return parts.flatMap((part, at) => (at % 2 === 1 && /^[^\s/]*\/\S*\.\w+(?::[\d-]+)?$/.test(part) ? [{ file: part.replace(/:[\d-]+$/, ''), isNew: /^\s*\(new\)/.test(parts[at + 1] ?? '') }] : []));
}

export function verifyPlan(state, repo) {
  const file = planFile(state.id);
  const lines = readReport(file, repo.readText).split(/\r?\n/).filter((line) => line.trim());
  const refuse = (why) => {
    throw new AiddError(`Plan ${file} ${why}.`);
  };
  const short = lines[0] === '# Short plan';
  if (!short && lines[0] !== '# Plan') refuse('must start with "# Plan" (or "# Short plan" for a one-line change)');
  if (short && !['quick-win', 'bugfix'].includes(state.tier)) refuse(`cannot be short in tier ${state.tier}`);
  const max = short ? PLAN_LIMITS.shortLines : PLAN_LIMITS.lines;
  if (lines.length > max) refuse(`has ${lines.length} lines (limit ${max})`);
  const fieldAt = (name) => lines.findIndex((line) => line.startsWith(`**${name}:**`));
  const empty = (short ? SHORT_FIELDS : PLAN_FIELDS).filter((name) => {
    const at = fieldAt(name);
    return at === -1 || (lines[at].trim() === `**${name}:**` && /^(?:\*\*|$)/.test(lines[at + 1] ?? ''));
  });
  const unfilled = empty.map((name) => `"**${name}:**"`).join(', ');
  if (unfilled) refuse(`misses ${unfilled} (write "none" when there is nothing to say)`);
  const cited = citedFiles(lines.join('\n'));
  const created = new Set(cited.filter(({ isNew }) => isNew).map((entry) => entry.file));
  const names = [...new Set(cited.map((entry) => entry.file))];
  const missing = names.filter((name) => !created.has(name) && repo.hashFile(name) === null);
  if (names.length === 0) refuse('cites no file: `path/file.ext`, or `./package.json` at the root');
  if (missing.length > 0) refuse(`cites ${missing.join(', ')}, not found: fix the path, or write "(new)" after a file to create`);
  if (short && (created.size > 0 || names.filter((name) => !name.startsWith('tests/')).length !== 1)) refuse('is short: it changes one existing file besides tests; write the full plan');
  const files = [...new Set(citedFiles(planField(lines.join('\n'), 'Files')).map((entry) => path.posix.normalize(entry.file)))];
  if (files.length === 0) refuse('names no file under "**Files:**": the other tickets of this machine must know what this one changes');
  return { hash: repo.hashFile(file), short, files };
}

// Exit 3: the human decides which ticket waits.
function refuseOverlap(state, files, repo) {
  const found = overlaps(state, files, repo.otherItems());
  if (found.length === 0) return;
  const list = found.map((other) => `${other.files.join(', ')} (ticket ${other.id}, ${other.checkout})`).join('; ');
  throw new AiddError(`Another open ticket already holds: ${list}. Wait for its merge (an abandoned ticket: "close <id> --reason <text>" in its checkout), or ask the human, then "share ${state.id} ${[...new Set(found.flatMap((other) => other.files))].join(',')} --reason <text>".`, 3);
}

/** The human lets this item change files another open ticket holds; a third ticket is still refused. */
export function share(state, list, reason, repo) {
  const files = (list ?? '').split(',').map((name) => path.posix.normalize(name.trim().replaceAll('\\', '/'))).filter((name) => name !== '.');
  if (files.length === 0 || list.startsWith('--')) throw new AiddError(`share needs files: "share ${state.id} src/a.ts,src/b.ts --reason <text>".`);
  if (!reason) throw new AiddError('share needs --reason <text>: why the human lets two open tickets change these files.');
  const found = overlaps(state, files, repo.otherItems());
  const free = files.filter((file) => !found.some((other) => other.files.includes(file)));
  if (free.length > 0) throw new AiddError(`No other open ticket holds ${free.join(', ')}: check the path, relative to the repository.`);
  state.shared ??= {};
  for (const file of files) state.shared[file] = [...(state.shared[file] ?? []), ...found.filter((other) => other.files.includes(file)).map((other) => other.id)];
  log(state, 'share', `${files.join(', ')} with ${found.map((other) => other.id).join(', ')}: ${reason}`);
}

// Compared before it is recorded: a refused ticket must not hold the file against the one that had it first.
function holdChanged(state, repo) {
  const changed = repo.changedFiles();
  refuseOverlap(state, changed, repo);
  state.changed = changed;
}

// The human decides, and the merge happens, on code tried with the source merged meanwhile by the other tickets.
function verifyUpToDate(state, artifacts, repo) {
  const behind = repo.behindMain();
  if (behind.length > 0) throw new AiddError(behindMessage(state.id, behind));
  if (rebasedSincePrepush(state, repo)) verifyPrepush(state, 'GATE-6', artifacts, repo.readText, repo.head(), repo.headTree());
}

/** The branch sits on another main than the one its last prepush ran on. */
export const rebasedSincePrepush = (state, repo, ref) => Boolean(state.artifacts.prBase) && state.artifacts.prBase !== repo.mergeBase(ref);

export const behindMessage = (id, behind) => `main has ${behind.length} changed file(s) this branch does not have (${behind.slice(0, 3).join(', ')}): git rebase origin/main, prepush, push, wait for the CI, then "gate ${id} GATE-6 approve --artifact prepush=<report>".`;

/** Approval holds for the content recorded at "plan": any later step refuses a plan file that differs. */
export function planChanged(state, repo) {
  if (!state.plan || !state.done.includes('plan') || repo.hashFile(planFile(state.id)) === state.plan.hash) return null;
  return `${planFile(state.id)} changed since "plan", so its approval no longer holds: restore it, or "undo ${state.id} plan" and pass plan-review and GATE-PLAN again.`;
}

function refusePlanChanged(state, repo) {
  const changed = planChanged(state, repo);
  if (changed) throw new AiddError(changed);
}

function verifyShortChange(state, repo) {
  const added = state.plan?.short ? repo.added() : [];
  if (added.length > 1 || added.some((count) => count > PLAN_LIMITS.shortAdded)) throw new AiddError(`The change outgrew its short plan (one file, ${PLAN_LIMITS.shortAdded} changed lines outside tests and docs): "undo ${state.id} plan" and write the full plan.`);
}

// Steps a recorded plan settles: a short one needs no devil, one its parent item had approved needs no second approval.
function settlePlan(state) {
  const parent = state.parent && existsSync(fileOf(state.parent)) ? load(state.parent) : null;
  const inherited = parent?.gates['GATE-PLAN']?.decision === 'approve' && parent.plan?.hash === state.plan.hash;
  if (!inherited && !state.plan.short) return;
  state.done.push('plan-review');
  state.skipped['plan-review'] = inherited ? `approved in ${state.parent}` : 'short plan';
  log(state, 'skip', `plan-review: ${state.skipped['plan-review']}`);
  if (!inherited) return;
  state.done.push('GATE-PLAN');
  state.gates['GATE-PLAN'] = { ...parent.gates['GATE-PLAN'], from: state.parent };
  log(state, 'gate', `GATE-PLAN approved in ${state.parent}`);
}

export function begin(state, step, agent, repo = null) {
  expectNext(state, step);
  if (repo) refusePlanChanged(state, repo);
  state.running = [...runningAgents(state).filter((entry) => entry.agent !== agent), { step, agent, at: now() }];
  log(state, 'begin', `${step} ${agent}`);
}

const stopRunning = (state, step) => {
  state.running = runningAgents(state).filter((entry) => entry.step !== step);
};

// checks (after implementation) and pr (the commit pushed) pass only on a green scripts/aidd-prepush.mjs report for HEAD.
export const PREPUSH_STEPS = new Set(['checks', 'pr']);
const REPORT_STEPS = new Set(['qa', 'review']);
// Every check of scripts/aidd-prepush.mjs: a report missing one (a --only run) cannot complete a step.
export const PREPUSH_CHECKS = ['layers', 'private', 'review', 'tests', 'coverage', 'complexity', 'sonar', 'duplication', 'windows', 'bidi', 'e2e'];
// `complexity` is optional in a loaded report: one written before #938 never had it (a present one failing still lands in `failed`).
export const REQUIRED_CHECKS = PREPUSH_CHECKS.filter((name) => name !== 'complexity');

// The checks a step may skip, with the accepted reasons. "runs-before-the-push" is a promise that "pr" collects: the whole
// unit suite then runs once, after the reviews; `coverage` still runs the tests related to the touched sources.
export const SKIPS = {
  checks: { e2e: ['no-file-event-code', 'runs-on-the-PR-CI', 'runs-before-the-push'], tests: ['runs-before-the-push'] },
  pr: { e2e: ['no-file-event-code', 'runs-on-the-PR-CI'] },
  'GATE-6': { e2e: ['no-file-event-code', 'runs-on-the-PR-CI'] }, // after a rebase on main
};

/** True in a Claude Code cloud session. */
export const isCloud = (env = process.env) => env.CLAUDE_CODE_REMOTE === 'true';

// A cloud machine has 4 cores, no Sonar login and no list of private names: the pull request runs the first two.
export const CLOUD_SKIPS = { tests: 'runs-on-the-PR-CI', sonar: 'runs-on-the-PR-CI', private: 'no-private-code-in-the-cloud' };

function verifySkips(file, checks, step) {
  const skipped = Object.entries(checks).filter(([, check]) => check.skipped);
  const allowed = { ...SKIPS[step] };
  if (isCloud()) for (const [name, reason] of Object.entries(CLOUD_SKIPS)) allowed[name] = [...(allowed[name] ?? []), reason];
  const other = skipped.filter(([name]) => !Object.hasOwn(allowed, name)).map(([name]) => name);
  if (other.length > 0) throw new AiddError(`Report ${file} skips ${other.join(', ')}: "${step}" lets only ${Object.keys(allowed).join(', ')} be skipped.`);
  for (const [name, { skipped: reason }] of skipped) {
    if (!allowed[name].includes(reason)) throw new AiddError(`Report ${file} skips ${name} for "${reason}": "${step}" accepts ${allowed[name].join(', ')}.`);
  }
}

export function verifyPrepush(state, step, artifacts, readText, head, headTree) {
  const file = artifacts.prepush;
  const record = isGate(step) ? `gate ${state.id} ${step} approve [--artifact delta=<report>]` : `done ${state.id} ${step}`;
  if (!file) throw new AiddError(`"${step}" needs a green report for HEAD: the hand-back report when HEAD has not moved since (--artifact prepush=.claude/aidd-state/${state.id}/handback.json), else npm run aidd:prepush -- --report .claude/aidd-state/${state.id}/prepush.json; then "${record} --artifact prepush=<report>".`);
  let report;
  try {
    report = JSON.parse(readText(file));
  } catch (error) {
    throw new AiddError(`Pre-push report ${file} unreadable (${error.message}).`);
  }
  const failed = Object.entries(report.checks ?? {}).filter(([, check]) => !check.ok).map(([name]) => name);
  const missing = REQUIRED_CHECKS.filter((name) => !report.checks?.[name]);
  if (missing.length > 0) throw new AiddError(`Pre-push report ${file} misses checks: ${missing.join(', ')}. Run every check (no --only).`);
  if (!report.ok || failed.length > 0) throw new AiddError(`Pre-push report ${file} has failed checks: ${failed.join(', ') || 'ok is false'}.`);
  verifySkips(file, report.checks, step);
  if (report.tree && report.tree !== headTree) throw new AiddError(`Pre-push report ${file} checked files that differ from HEAD's: commit what it checked, or rerun it.`);
  // Files checked before their commit are the same files after it; a push also checks the commit messages, so it needs HEAD itself.
  if (report.head !== head && (step === 'pr' || !report.tree)) throw new AiddError(`Pre-push report ${file} is for ${String(report.head).slice(0, 8)}, HEAD is ${head.slice(0, 8)}: rerun it.`);
}

// The developer's hand-back: every pre-push check but the Linux E2E run (local E2E instead) on the working tree as handed back.
export function verifyHandback(state, artifacts, readText, tree) {
  const file = artifacts.handback;
  const command = `npm run aidd:prepush -- --handback --report .claude/aidd-state/${state.id}/handback.json`;
  if (!file) throw new AiddError(`"implement" needs the hand-back report: ${command}, then "done ${state.id} implement --artifact handback=<report>".`);
  let report;
  try {
    report = JSON.parse(readText(file));
  } catch (error) {
    throw new AiddError(`Hand-back report ${file} unreadable (${error.message}).`);
  }
  const missing = REQUIRED_CHECKS.filter((name) => !report.checks?.[name]);
  const failed = Object.entries(report.checks ?? {}).filter(([, check]) => !check.ok).map(([name]) => name);
  if (missing.length > 0) throw new AiddError(`Hand-back report ${file} misses checks: ${missing.join(', ')}. Run: ${command}`);
  if (failed.length > 0) throw new AiddError(`Hand-back report ${file} has failed checks: ${failed.join(', ')}: back to the developer.`);
  verifySkips(file, report.checks, 'checks');
  if (report.tree !== tree) throw new AiddError(`Hand-back report ${file} is for another working tree (edited since): rerun it.`);
}

/** Tests of a vitest JSON report (--reporter=json): workspace-relative file, full name and status. */
export function reportTests(report, root) {
  return (report.testResults ?? []).flatMap((file) => {
    const name = path.relative(root, file.name ?? '').replaceAll('\\', '/');
    const results = file.assertionResults ?? [];
    return results.length ? results.map((test) => ({ file: name, name: test.fullName ?? test.title, status: test.status })) : [{ file: name, name: null, status: file.status ?? 'failed' }];
  });
}

// Tests first: a fresh agent writes the spec's tests before the implementer; they must all fail on an assertion.
export function verifyAcceptance(state, artifacts, repo) {
  const file = artifacts.red;
  const command = `npx vitest run <acceptance test files> --reporter=json --outputFile=.claude/aidd-state/${state.id}/red.json`;
  if (!file) throw new AiddError(`"acceptance" needs the red report: ${command}, then "done ${state.id} acceptance --artifact red=<report>".`);
  let report;
  try {
    report = JSON.parse(repo.readText(file));
  } catch (error) {
    throw new AiddError(`Red report ${file} unreadable (${error.message}).`);
  }
  const tests = reportTests(report, repo.root);
  if (tests.length === 0) throw new AiddError(`Red report ${file} holds no test: write the spec's "## Tests" first.`);
  const broken = tests.filter((test) => test.name === null).map((test) => test.file);
  if (broken.length > 0) throw new AiddError(`Red report ${file}: ${broken.join(', ')} ran no test (compile or import error): a test must fail on an assertion, not on loading.`);
  const green = tests.filter((test) => test.status !== 'failed').map((test) => test.name);
  if (green.length > 0) throw new AiddError(`Red report ${file}: ${green.length} test(s) already pass or skip (${green.slice(0, 3).join('; ')}): an acceptance test must fail before the implementation.`);
  const files = [...new Set(tests.map((test) => test.file))];
  const edited = files.filter((name) => repo.mtime(name) > (report.startTime ?? 0));
  if (edited.length > 0) throw new AiddError(`Red report ${file} is older than ${edited.join(', ')} (edited, missing, or no startTime): rerun it.`);
  return Object.fromEntries(files.map((name) => [name, repo.hashFile(name)]));
}

// The implementer keeps the acceptance tests as written, unless the hand-back declares the deviation.
function verifyAcceptanceKept(state, artifacts, repo) {
  const changed = Object.entries(state.acceptance ?? {}).filter(([name, hash]) => repo.hashFile(name) !== hash).map(([name]) => name);
  if (changed.length === 0) return;
  let why = '';
  try {
    why = artifacts.deviation ? repo.readText(artifacts.deviation).trim() : '';
  } catch {
    // an unreadable deviation file declares nothing
  }
  if (!why) throw new AiddError(`Acceptance tests changed since "acceptance": ${changed.join(', ')}. Restore them, or declare why with "--artifact deviation=<file>" (a non-empty file).`);
}

function verifyCi(state, repo) {
  // Local Sonar misses rules SonarCloud raises (848 S5906, 894 S4782, 924 S6606): the PR analysis decides.
  const findings = repo.sonarFindings();
  if (findings.length > 0) throw new AiddError(`SonarCloud reports on the PR: ${findings.join('; ')}. Fix them (a CI fix round) before "done ${state.id} ci".`);
  if (state.artifacts.prHead) state.ciCommits = repo.commitsSince(state.artifacts.prHead);
}

function verifyPlanReview(state, artifacts, repo) {
  if (!artifacts['plan-review']) throw new AiddError(`"plan-review" needs Julien's report: "done ${state.id} plan-review --artifact plan-review=<report>".`);
  verifyVerdict(artifacts['plan-review'], 'plan-review', repo.readText, state.plan.hash, 'PLAN');
}

function verifyImplement(state, artifacts, repo) {
  if (steps(state).includes('checks')) verifyHandback(state, artifacts, repo.readText, repo.tree());
  verifyAcceptanceKept(state, artifacts, repo);
  verifyShortChange(state, repo);
  holdChanged(state, repo);
}

// The evidence a step needs before it counts as done; returns the artifacts to record.
function verifyStep(state, step, artifacts, repo) {
  if (state.rerun?.step === step) verifyRereview(state, artifacts, repo.readText, repo.head());
  refusePlanChanged(state, repo);
  if (step === 'plan' && hasPlanGate(state)) state.plan = verifyPlan(state, repo);
  if (step === 'plan-review' && hasPlanGate(state)) verifyPlanReview(state, artifacts, repo);
  if (REPORT_STEPS.has(step)) verifyReports(state, step, artifacts, repo);
  if (step === 'implement') verifyImplement(state, artifacts, repo);
  if (step === 'acceptance') state.acceptance = verifyAcceptance(state, artifacts, repo);
  if (PREPUSH_STEPS.has(step)) verifyPrepush(state, step, artifacts, repo.readText, repo.head(), repo.headTree());
  if (step === 'branch' && !artifacts.branch) throw new AiddError(`"branch" needs its name, which the merge hook reads: "done ${state.id} branch --artifact branch=<name>".`);
  if (step === 'review') return { ...artifacts, reviewHead: repo.head() };
  // Commits pushed after the PR opened = CI fixes, counted from git rather than from recorded rounds.
  if (step === 'pr') return { ...artifacts, prHead: repo.head(), prBase: repo.mergeBase() };
  if (step === 'ci') verifyCi(state, repo);
  return artifacts;
}

export function complete(state, step, artifacts = {}, repo = null) {
  expectNext(state, step);
  if (isGate(step)) throw new AiddError(`${step} is a human gate: use "gate ${state.id} ${step} approve|reject".`);
  if (repo) artifacts = verifyStep(state, step, artifacts, repo);
  state.done.push(step);
  Object.assign(state.artifacts, artifacts);
  if (state.rerun?.step === step) delete state.rerun;
  stopRunning(state, step);
  log(state, 'done', step);
  if (step === 'plan' && state.plan) settlePlan(state);
  closeWhenFinished(state);
}

/** steps: one optional step, or several in a row ("spec,spec-review"), so a run of skips is one command. */
export function skip(state, steps, reason) {
  for (const step of steps.split(',')) skipOne(state, step, reason);
}

function skipOne(state, step, reason) {
  expectNext(state, step);
  if (!OPTIONAL_STEPS.has(step)) throw new AiddError(`"${step}" is mandatory and cannot be skipped.`);
  if (!reason) throw new AiddError('A skip needs --reason.');
  state.done.push(step);
  stopRunning(state, step);
  state.skipped[step] = reason;
  log(state, 'skip', `${step}: ${reason}`);
  closeWhenFinished(state);
}

export function gate(state, step, decision, artifacts = {}, repo = null) {
  // Approved again while the merge waits: the branch was rebased on main since.
  const again = step === 'GATE-6' && decision === 'approve' && !state.closed && nextStep(state) === 'merge';
  if (!again) expectNext(state, step);
  if (!isGate(step)) throw new AiddError(`"${step}" is not a human gate.`);
  if (decision === 'approve') {
    if (repo) refusePlanChanged(state, repo);
    if (step === 'GATE-PLAN' && repo) refuseOverlap(state, state.plan?.files ?? [], repo);
    if (step === 'GATE-6' && repo) {
      verifyUpToDate(state, artifacts, repo);
      verifyReviewedDelta(state, artifacts, repo);
      holdChanged(state, repo);
      state.artifacts.prBase = repo.mergeBase();
    }
    if (!again) state.done.push(step);
    state.gates[step] = { decision, at: now() };
    log(state, 'gate', `${step} approved`);
    closeWhenFinished(state);
    return;
  }
  if (decision !== 'reject') throw new AiddError('Gate decision must be "approve" or "reject".');
  state.gates[step] = { decision, at: now() };
  round(state, step, 'human rejected the gate');
}

// A round raised before implement (spec, stories, design, their gates) is a design round; a tier with no implement has only those.
export function isDesignRound(tier, step) {
  const list = WORKFLOWS[tier];
  const implement = list.indexOf('implement');
  return implement === -1 ? !DIAGNOSTIC_STEPS.has(step) && step !== 'ci' : list.indexOf(step) < implement;
}

function budgetLeft(state, step) {
  let perStep = LIMITS.perStep;
  if (step === 'ci') perStep = LIMITS.ci;
  else if (DIAGNOSTIC_STEPS.has(step)) perStep = LIMITS.diagnostic;
  const used = state.rounds[step] ?? 0;
  if (used >= perStep + state.overrides) return `${used} correction round(s) already used on "${step}" (limit ${perStep})`;
  if (step === 'ci') return null;
  if (isDesignRound(state.tier, step)) {
    const design = state.designRounds ?? 0;
    return design >= LIMITS.design + state.overrides ? `${design} design correction rounds already used on ${state.id} (limit ${LIMITS.design})` : null;
  }
  if (state.totalRounds >= LIMITS.total + state.overrides) return `${state.totalRounds} code correction rounds already used on ${state.id} (limit ${LIMITS.total})`;
  return null;
}

const AGENT_NAME = /^[a-z][a-z0-9-]{0,63}$/;

// QA passed before the reviewer blocked: it runs once more, after the last review. A QA block brings it back first.
function placeQa(state, blocked) {
  if (blocked === 'review') state.qaLast = true;
  else if (blocked === 'qa') delete state.qaLast;
}

// by: the agents that blocked, blocks: the "path:line" of each one's BLOCK lines; only they re-review,
// on git diff base..HEAD (base = the oldest commit they reviewed).
export function round(state, step, reason = '', by = [], base = null, blocks = {}) {
  if (state.closed) throw new AiddError(`${state.id} is closed.`);
  const bad = by.filter((name) => !AGENT_NAME.test(name));
  if (bad.length > 0) throw new AiddError(`Invalid --by agent "${bad[0]}": use agent names separated by commas (sophie,nathan).`);
  if (step === 'plan-review' && by.length > 0) throw new AiddError('A plan-review round takes no --by: the plan is not in git, so the whole plan is reviewed again.');
  const empty = by.filter((name) => !blocks[name]?.length);
  if (step === 'review' && by.length === 0) throw new AiddError('A review round names who blocked: --by <agent> --blocks <agent>=<review>.');
  if (empty.length > 0) throw new AiddError(`--by ${empty[0]} needs its review: --blocks ${empty[0]}=<file> with its "path:line: BLOCK: ..." lines.`);
  const target = rewindTarget(state.tier, step);
  const exhausted = budgetLeft(state, step);
  if (exhausted) {
    log(state, 'bound', `${step}: ${exhausted}`);
    throw new AiddError(`Loop bound reached: ${exhausted}. Stop and ask the human (then "override ${state.id} --reason <text>").`, 3);
  }
  state.rounds[step] = (state.rounds[step] ?? 0) + 1;
  if (step === 'ci') state.ciFixes += 1;
  else if (isDesignRound(state.tier, step)) state.designRounds = (state.designRounds ?? 0) + 1;
  else state.totalRounds += 1;
  rewind(state, target);
  placeQa(state, step);
  state.running = [];
  // A new round on the same step replaces its rerun; without --by, every reviewer reads the whole change again.
  if (by.length > 0) state.rerun = { step, agents: by, base, blocks: Object.fromEntries(by.map((name) => [name, blocks[name]])) };
  else if (state.rerun?.step === step) delete state.rerun;
  log(state, 'round', reason ? `${step} → ${target}: ${reason}` : `${step} → ${target}`, by.length > 0 ? { by } : {});
  return target;
}

// Classes never deferred to an issue (closed list): they are fixed in the item, through rounds.
export const NEVER_DEFERRED = [
  'secur', 'sécurit', 'vulnerab', 'cwe', 'injection', 'traversal', 'xss', 'leak', 'escape', 'bypass', 'untrusted', 'saniti', 'overflow', 'out of memory', 'oom', 'hang', 'crash',
  'complex', 'quadratic', 'cubic', 'exponential', 'unbounded',
  'layer', 'couche', 'architecture', 'coverage', 'couverture', 'regress', 'régress',
];
// A term counts at a word start: "secure" and "CWE-400" match, "insecurely" too, "unsecured" does not.
const neverDeferred = (reason) => NEVER_DEFERRED.find((term) => new RegExp(String.raw`(?:^|[^\p{L}\d])${term}`, 'iu').test(reason));

// A heuristic-accuracy finding below the spec's Definition of Done threshold becomes a tracked issue, not a round.
export function defer(state, issue, reason) {
  if (state.closed) throw new AiddError(`${state.id} is closed.`);
  if (!/^\d+$/.test(issue ?? '')) throw new AiddError('defer needs --issue <number>: the GitHub issue that tracks the finding.');
  if (!reason) throw new AiddError('defer needs --reason <text>.');
  const banned = neverDeferred(reason);
  if (banned) throw new AiddError(`"${banned}" is never deferred (security, complexity, layers, coverage, regression): fix it in a round.`, 3);
  state.deferred = [...(state.deferred ?? []), { issue: Number(issue), reason, at: now() }];
  log(state, 'defer', `#${issue}: ${reason}`);
}

export function retier(state, tier) {
  if (!WORKFLOWS[tier]) throw new AiddError(`Unknown tier "${tier}".`);
  if (state.tierChanges >= 1) {
    log(state, 'bound', `tier change to ${tier} refused`);
    throw new AiddError(`${state.id} already changed tier once (${state.tier}). Stop and ask the human.`, 3);
  }
  const kept = state.done.filter((step) => WORKFLOWS[tier].includes(step) && ['branch', 'diagnose', 'classify'].includes(step));
  log(state, 'retier', `${state.tier} → ${tier}`);
  Object.assign(state, { tier, version: STATE_VERSION, done: kept, gates: {}, tierChanges: state.tierChanges + 1, running: [] });
  delete state.rerun;
  delete state.qaLast;
  delete state.acceptance;
  delete state.plan;
}

// A step recorded done by mistake: reopen it and every later step. Not a correction round, so no bound.
export function undo(state, step) {
  if (state.closed) throw new AiddError(`${state.id} is closed.`);
  if (!state.done.includes(step)) throw new AiddError(`"${step}" is not done on ${state.id}.`);
  if (isGate(step)) throw new AiddError(`${step} is a human decision: reject it with "gate ${state.id} ${step} reject".`);
  const reopened = rewind(state, step);
  state.running = []; // a running step is always the next one, so it lies after the step undone
  log(state, 'undo', reopened.join(', '));
}

/** Goal mode of this item: the Stop hook keeps it going to its next human gate. */
export function setGoal(state, value) {
  if (!['on', 'off'].includes(value)) throw new AiddError(`goal needs on or off: "goal ${state.id} on".`);
  state.goal = value === 'on';
  log(state, 'goal', value);
}

export function override(state, reason) {
  if (!reason) throw new AiddError('override needs --reason <text>: what the human granted the round for.');
  state.overrides += 1;
  log(state, 'override', reason);
}

export function recordHandoff(state, agent, text) {
  // A field may name its target before the colon: "ACTION (lucas): ...".
  const missing = HANDOFF_FIELDS.filter((field) => !new RegExp(String.raw`^${field}(?: \([^)\n]*\))?:`, 'm').test(text));
  const format = HANDOFF_FIELDS.map((field) => field + ': ...').join(' / ');
  if (missing.length > 0) throw new AiddError(`Handoff misses: ${missing.join(', ')}. Format: ${format}.`);
  const priorLines = (/^PRIOR OUTPUTS(?: \([^)\n]*\))?:([\s\S]*?)^ACTION(?: \([^)\n]*\))?:/m.exec(text)?.[1] ?? '').split('\n').filter((line) => line.trim()).length;
  if (priorLines > 2) throw new AiddError('PRIOR OUTPUTS holds at most two lines: point to artifacts instead of pasting output.');
  const nextField = HANDOFF_FIELDS.filter((field) => field !== 'ACTION').join('|');
  const action = (new RegExp(String.raw`^ACTION(?: \([^)\n]*\))?:([\s\S]*?)(?=^(?:${nextField})(?: \([^)\n]*\))?:|(?![\s\S]))`, 'm').exec(text)?.[1] ?? '').trim();
  if (action.length > ACTION_MAX_CHARS) {
    throw new AiddError(`ACTION holds at most ${ACTION_MAX_CHARS} characters (got ${action.length}): move the checks to the spec's "## Hand-back checks" section and cite the spec path.`);
  }
  state.handoffs[agent] = { at: now(), text: text.trim() };
  log(state, 'handoff', agent);
}

// Completing the last step (merge, report or a final gate) closes the item, so a finished item never stays listed as open.
function closeWhenFinished(state) {
  if (!nextStep(state)) close(state);
}

// A reason closes an item with steps left (abandoned, superseded or split into other items).
export function close(state, reason) {
  if (state.closed) return;
  const next = nextStep(state);
  if (next && !reason) throw new AiddError(`${state.id} still has step "${next}" to do: finish it, or abandon it with "close ${state.id} --reason <text>".`);
  state.closed = true;
  state.running = [];
  log(state, next ? 'abandon' : 'close', reason ?? '');
}

function interruptedText(state) {
  const running = runningAgents(state);
  if (running.length === 0) return null;
  const list = running.map((entry) => `${entry.step} (${entry.agent}) since ${entry.at}`).join(', ');
  return `${list}: if no agent is working on it now, check the branch with git status, then rerun it with a fresh agent`;
}

export function summary(state) {
  const next = nextStep(state);
  return {
    id: state.id,
    tier: state.tier,
    parent: state.parent,
    closed: state.closed,
    goal: state.goal ?? null,
    next,
    nextIsHumanGate: next ? isGate(next) : false,
    interrupted: interruptedText(state),
    done: state.done,
    skipped: state.skipped,
    rounds: state.rounds,
    designRounds: `${state.designRounds ?? 0}/${LIMITS.design + state.overrides}`,
    totalRounds: `${state.totalRounds}/${LIMITS.total + state.overrides}`,
    ciFixes: `${state.ciFixes}/${LIMITS.ci + state.overrides}`,
    ciCommits: state.ciCommits ?? null,
    tierChanges: state.tierChanges,
    gates: state.gates,
    deferred: state.deferred ?? [],
    rerun: state.rerun ? { step: state.rerun.step, agents: state.rerun.agents, reviewBase: state.rerun.base } : null,
    artifacts: state.artifacts,
    handoffs: Object.fromEntries(Object.entries(state.handoffs).map(([agent, h]) => [agent, h.text])),
  };
}

// Storage: one JSON file per item, written atomically so a crash never leaves a half-written state.
export function stateDir() {
  return process.env.AIDD_STATE_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.claude', 'aidd-state');
}

function fileOf(id) {
  if (!ID_PATTERN.test(id)) throw new AiddError(`Invalid id "${id}".`);
  return path.join(stateDir(), `${id}.json`);
}

export function load(id) {
  const file = fileOf(id);
  if (!existsSync(file)) throw new AiddError(`No AIDD state for "${id}": start it with "start ${id} <tier>".`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new AiddError(`State file ${file} is corrupt (${error.message}): restore it or start again.`);
  }
}

export function save(state) {
  mkdirSync(stateDir(), { recursive: true });
  const file = fileOf(state.id);
  const temp = `${file}.${process.pid}.tmp`; // per process: hooks of agents started together save at once
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, file);
}

export function listOpen() {
  if (!existsSync(stateDir())) return [];
  // One corrupt file must not hide the other items from a resume.
  return readdirSync(stateDir())
    .filter((name) => name.endsWith('.json'))
    .flatMap((name) => {
      try {
        const state = load(name.slice(0, -5));
        return state.closed ? [] : [{ id: state.id, tier: state.tier, next: nextStep(state), goal: state.goal ?? null, branch: state.artifacts?.branch ?? null, bound: state.history.at(-1)?.event === 'bound', interrupted: runningAgents(state).length > 0, updatedAt: state.updatedAt }];
      } catch (error) {
        return [{ id: name.slice(0, -5), corrupt: error.message }];
      }
    });
}

const median = (values) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/** Metrics of one item, computed from its state: what a retro used to rebuild by hand. */
export function itemMetrics(state) {
  const started = state.history[0]?.at ?? null;
  const ended = state.closed ? state.history.at(-1)?.at : null;
  const rounds = state.history.filter((entry) => entry.event === 'round');
  return {
    id: state.id,
    tier: state.tier,
    closed: state.closed,
    started,
    hours: started && ended ? Math.round((Date.parse(ended) - Date.parse(started)) / 36e5 * 10) / 10 : null,
    roundsByStep: state.rounds,
    designRounds: state.designRounds ?? 0,
    codeRounds: state.totalRounds,
    overrides: state.overrides,
    ciFixes: state.ciFixes,
    ciCommits: state.ciCommits ?? null,
    agentCalls: state.history.filter((entry) => entry.event === 'begin').length,
    // Without --by, the step names its check: "qa", "checks", "ci".
    blockedBy: rounds.flatMap((entry) => entry.by ?? [entry.detail.split(' ')[0]]),
    deferred: (state.deferred ?? []).length,
  };
}

/** Totals over items started on or after since (ISO date), for the retro. */
export function report(states, since = null) {
  const items = states.filter((state) => !since || (state.history[0]?.at ?? '') >= since).map(itemMetrics);
  const sum = (key) => items.reduce((total, item) => total + item[key], 0);
  const roundsByStep = {};
  const blockedBy = {};
  for (const item of items) {
    for (const [step, count] of Object.entries(item.roundsByStep)) roundsByStep[step] = (roundsByStep[step] ?? 0) + count;
    for (const agent of item.blockedBy) blockedBy[agent] = (blockedBy[agent] ?? 0) + 1;
  }
  return {
    since,
    items: items.length,
    itemsWithOverride: `${items.filter((item) => item.overrides > 0).length}/${items.length}`,
    overrides: sum('overrides'),
    medianCodeRounds: median(items.map((item) => item.codeRounds)),
    medianDesignRounds: median(items.map((item) => item.designRounds)),
    medianAgentCalls: median(items.map((item) => item.agentCalls)),
    medianHours: median(items.flatMap((item) => (item.hours === null ? [] : [item.hours]))),
    ciFixes: sum('ciFixes'),
    deferred: sum('deferred'),
    roundsByStep,
    blockedBy,
    perItem: items,
  };
}

/** Every readable state file; a corrupt one is listed, never silently dropped. */
export function loadAll() {
  if (!existsSync(stateDir())) return { states: [], corrupt: [] };
  const states = [];
  const corrupt = [];
  for (const name of readdirSync(stateDir()).filter((file) => file.endsWith('.json'))) {
    try {
      states.push(load(name.slice(0, -5)));
    } catch (error) {
      corrupt.push(`${name}: ${error.message}`);
    }
  }
  return { states, corrupt };
}

/** Words of the prompts (AGENTS.md, rules, commands, agents): the retro's rule budget. */
export function promptWords(root = ROOT) {
  const files = ['AGENTS.md', ...['rules', 'commands', 'agents'].flatMap((dir) => {
    const full = path.join(root, '.claude', dir);
    return existsSync(full) ? readdirSync(full).filter((file) => file.endsWith('.md')).map((file) => path.join('.claude', dir, file)) : [];
  })];
  return files.reduce((total, file) => total + (existsSync(path.join(root, file)) ? readFileSync(path.join(root, file), 'utf8').split(/\s+/).filter(Boolean).length : 0), 0);
}

function option(args, name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

const artifactsOf = (args) => Object.fromEntries(args.flatMap((arg, i) => (args[i - 1] === '--artifact' ? [arg.split('=')] : [])));

const USAGE = `Usage: node scripts/aidd-state.mjs <command>
  start <id> <tier> [--parent <id>] [--goal]   tiers: ${Object.keys(WORKFLOWS).join(', ')}
  status [<id>]                         no id: list open items (resume after a stop or crash)
  begin <id> <step> <agent>             mark a step running before invoking its agent
                                        (again for each agent running the same step in parallel)
  done <id> <step> [--artifact k=path]  complete the next step ("acceptance" needs --artifact red=<vitest json report> where every test fails,
                                        "implement" refuses changed acceptance tests without --artifact deviation=<file>; "implement" needs --artifact handback=<aidd-prepush --handback report>
                                        for the working tree, "checks" and "pr" --artifact prepush=<report> for HEAD,
                                        "qa" --artifact qa=<report> and "review" --artifact review-<agent>=<report> each:
                                        "HEAD: <sha>" first, no BLOCK, "VERDICT: PASS" (qa) or "VERDICT: APPROVED" (review);
                                        "ci" a SonarCloud PR analysis with a passed gate and no open issue)
                                        "plan" reads .claude/aidd-state/<id>/plan.md (# Plan: ${PLAN_FIELDS.join(', ')}; at most ${PLAN_LIMITS.lines} lines.
                                        # Short plan, one-line change: ${SHORT_FIELDS.join(', ')}), whose content must not change afterwards;
                                        "plan-review" needs --artifact plan-review=<report>, like qa
  goal <id> on|off                      goal mode for this item: go on to each human gate without stopping
  undo <id> <step>                      reopen a step recorded done by mistake, and every later step (no round counted)
  skip <id> <step>[,<step>] --reason <text>
                                        skip one or several optional steps in a row
  gate <id> <GATE-n> approve|reject     record the human decision; GATE-6 needs --artifact delta=<report> when src/
                                        changed since the review
  round <id> <step> [--reason <text>] [--by <agents>]
                                        <step> = the step whose check, review or devil blocked (not the step to
                                        redo): rewinds to the step to redo, printed as "redo", and counts a round;
                                        [--by sophie,nathan --blocks sophie=<review> --blocks nathan=<review>]
                                        the agents that blocked and their reviews: only they re-review, on
                                        git diff <HEAD now>..HEAD; "done <step>" then needs --artifact
                                        rereview-<agent>=<report>: "DIFF: <base>..<HEAD>", a PASS per BLOCK
  defer <id> --issue <n> --reason <text>
                                        a heuristic-accuracy finding under the spec's Definition of Done threshold
                                        goes to issue <n>, not a round; refused for security, complexity, layers,
                                        coverage or regression
  share <id> <file>[,<file>] --reason <text>
                                        human lets this item change files another open ticket of this machine holds
  retier <id> <tier>                    change tier once
  override <id> --reason <text>         human grants one more correction round
  handoff <id> <agent> <file>           store a five-field handoff for an agent
  report [--since <YYYY-MM-DD>]         retro metrics over every item (rounds, overrides, CI fixes, agent calls,
                                        duration, who blocked) and the prompt word count
  close <id> [--reason <text>]          all steps done (the last done, skip or gate approve closes it already);
                                        with a reason, abandon an item that still has steps (superseded, split)`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// git, gh and curl are developer tools found on the developer's PATH, by design of a local workflow script.
const tool = (command, args, options = {}) => execFileSync(command, args, { cwd: ROOT, encoding: 'utf8', ...options }).trim(); // NOSONAR: S4036
const git = (...args) => tool('git', args);

/** Tree id of the working tree as it is (tracked, staged and untracked files, ignored ones excepted), without touching the real index. */
export function worktreeTree(cwd = ROOT) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aidd-tree-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
  try {
    for (const args of [['read-tree', 'HEAD'], ['add', '-A']]) execFileSync('git', args, { cwd, env, stdio: 'ignore' }); // NOSONAR: S4036
    return execFileSync('git', ['write-tree'], { cwd, env, encoding: 'utf8' }).trim(); // NOSONAR: S4036
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Open SonarCloud issues of the current branch's pull request, and a failed quality gate, one line each. */
export function sonarFindings(issues, gateStatus) {
  const lines = issues.map((issue) => `${String(issue.component).split(':').pop()}:${issue.line ?? '?'} ${issue.rule} ${issue.message}`);
  return gateStatus === 'OK' ? lines : [`quality gate ${gateStatus}`, ...lines];
}

function readPrSonar() {
  const key = /sonar\.projectKey=(\S+)/.exec(readFileSync(path.join(ROOT, 'sonar-project.properties'), 'utf8'))?.[1];
  const pr = tool('gh', ['pr', 'view', '--json', 'number', '-q', '.number']);
  if (!key || !/^\d+$/.test(pr)) throw new AiddError(`Cannot read the SonarCloud analysis (project key ${key ?? 'missing'}, PR ${pr || 'none'}).`);
  const api = (query) => JSON.parse(tool('curl', ['-sfS', `https://sonarcloud.io/api/${query}`]));
  const gate = api(`qualitygates/project_status?projectKey=${key}&pullRequest=${pr}`).projectStatus?.status ?? 'NONE';
  return sonarFindings(api(`issues/search?componentKeys=${key}&pullRequest=${pr}&resolved=false&ps=100`).issues ?? [], gate);
}

// The source change of the branch at ref, whatever main it sits on. No pager or external diff: git patch-id reads it.
function branchPatch(ref) {
  const patch = git('diff', '--no-ext-diff', '--no-color', git('merge-base', 'origin/main', ref), ref, '--', 'src');
  return patch && tool('git', ['patch-id', '--verbatim'], { input: `${patch}\n` }).split(' ')[0];
}

export const gitRepo = {
  root: ROOT,
  // A deleted file hashes as null, so removing an acceptance test counts as a change.
  hashFile: (file) => (existsSync(path.resolve(ROOT, file)) ? git('hash-object', '--', file) : null),
  mtime: (file) => (existsSync(path.join(ROOT, file)) ? statSync(path.join(ROOT, file)).mtimeMs : Infinity),
  head: () => git('rev-parse', 'HEAD'),
  headTree: () => git('rev-parse', 'HEAD^{tree}'),
  // A rebase alone brings the source of other tickets, already reviewed: only a different change of this branch counts.
  sourceChanged: (sha) => (branchPatch(sha) === branchPatch('HEAD') ? [] : git('diff', '--name-only', `${sha}..HEAD`, '--', 'src').split('\n').filter(Boolean)),
  mergeBase: (ref = 'HEAD') => git('merge-base', 'origin/main', ref),
  commit: (sha) => git('rev-parse', '--verify', '--quiet', `${sha}^{commit}`),
  otherItems: () => itemsOfCheckouts(git('worktree', 'list', '--porcelain')),
  // Files changed since main, uncommitted, renamed-from and deleted ones included.
  changedFiles: () => git('diff', '--name-only', '--no-renames', git('merge-base', 'origin/main', 'HEAD'), worktreeTree()).split('\n').filter(Boolean),
  /** Files merged on main that ref does not have; documentation alone breaks no ticket. */
  behindMain: (ref = 'HEAD') => {
    git('fetch', '--quiet', 'origin', 'main');
    return git('diff', '--name-only', `${ref}...origin/main`, '--', '.', ':(exclude)*.md').split('\n').filter(Boolean);
  },
  commitsSince: (sha) => Number(git('rev-list', '--count', `${sha}..HEAD`)),
  tree: () => worktreeTree(),
  // Added lines per changed file since main, uncommitted ones included, tests and docs excluded.
  // The working tree, so that a file not yet committed counts; a deleted line counts like an added one.
  added: () => git('diff', '--numstat', git('merge-base', 'origin/main', 'HEAD'), worktreeTree(), '--', '.', ':!tests', ':!docs', ':!*.md').split('\n').filter(Boolean).map((line) => Math.max(...line.split('\t', 2).map((count) => Number.parseInt(count, 10) || 0))),
  sonarFindings: readPrSonar,
};

export function run(argv, readText = (file) => readFileSync(file, 'utf8'), repo = gitRepo) {
  const [command, id, ...rest] = argv;
  if (command === 'status' && !id) return listOpen();
  if (command === 'report') {
    const since = option(argv, '--since') ?? null;
    if (argv.includes('--since') && !/^\d{4}-\d{2}-\d{2}/.test(since ?? '')) throw new AiddError('--since needs a date: --since 2026-12-01.');
    const { states, corrupt } = loadAll();
    return { ...report(states, since), promptWords: promptWords(), corrupt };
  }
  if (!command || !id) throw new AiddError(USAGE);
  if (command === 'start') {
    if (existsSync(fileOf(id))) throw new AiddError(`State for "${id}" already exists: use "status ${id}" to resume.`);
    const state = createState(id, rest[0], option(rest, '--parent') ?? null, rest.includes('--goal') || process.env.AIDD_GOAL === '1' || null);
    save(state);
    return summary(state);
  }
  const state = load(id);
  const actions = {
    status: () => {},
    begin: () => begin(state, rest[0], rest[1] ?? 'main', repo),
    goal: () => setGoal(state, rest[0]),
    done: () => complete(state, rest[0], artifactsOf(rest), { ...repo, readText }),
    skip: () => skip(state, rest[0], option(rest, '--reason')),
    gate: () => gate(state, rest[0], rest[1], artifactsOf(rest), { ...repo, readText }),
    round: () => {
      const by = option(rest, '--by');
      if (rest.includes('--by') && !by) throw new AiddError('--by needs agent names: --by sophie,nathan.');
      const agents = by ? by.split(',').map((name) => name.trim()).filter(Boolean) : [];
      const reports = [];
      const blocks = Object.fromEntries(rest.flatMap((arg, i) => {
        if (rest[i - 1] !== '--blocks') return [];
        const [name, file] = arg.split('=');
        if (!name || !file) throw new AiddError(`--blocks needs <agent>=<review file>, not "${arg}".`);
        if (agents.includes(name)) reports.push(file);
        return [[name, reviewLines(readText(file)).filter((line) => line.verdict === 'BLOCK').map((line) => line.key)]];
      }));
      round(state, rest[0], option(rest, '--reason'), agents, reviewedBase(rest[0], reports, readText, repo), blocks);
    },
    share: () => share(state, rest[0], option(rest, '--reason'), repo),
    retier: () => retier(state, rest[0]),
    defer: () => defer(state, option(rest, '--issue'), option(rest, '--reason')),
    undo: () => undo(state, rest[0]),
    override: () => override(state, option(rest, '--reason')),
    handoff: () => recordHandoff(state, rest[0], readText(rest[1])),
    close: () => close(state, option(rest, '--reason')),
  };
  if (!actions[command]) throw new AiddError(USAGE);
  try {
    actions[command]();
  } finally {
    if (command !== 'status') save(state); // keep bound and rejection events even when the command fails
  }
  return summary(state);
}

export function briefLine(command, s) {
  let next = 'closed';
  if (!s.closed) next = s.nextIsHumanGate ? `${s.next} (human gate)` : s.next;
  let redo = command === 'round' ? `; redo from ${s.next}` : '';
  if (command === 'round' && s.rerun) redo += `; ${s.rerun.step} rerun: ${s.rerun.agents.join(', ')} on git diff ${s.rerun.reviewBase.slice(0, 12)}..HEAD`;
  const ask = command === 'start' && s.goal === null && !isCloud() && WORKFLOWS[s.tier].includes('implement') ? `; ask the human once whether to turn goal mode on (work on to each human gate), then "goal ${s.id} on|off"` : '';
  return `${s.id} [${s.tier}] ${command} ok${redo}; next: ${next}${ask}; design rounds ${s.designRounds}, code rounds ${s.totalRounds}, CI fixes ${s.ciFixes}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const argv = process.argv.slice(2);
    const result = run(argv);
    // status prints the whole state; a change prints one line, so a handoff never echoes back into the chat.
    console.log(['status', 'report'].includes(argv[0]) ? JSON.stringify(result, null, 2) : briefLine(argv[0], result));
  } catch (error) {
    console.error(error.message);
    process.exit(error instanceof AiddError ? error.code : 1);
  }
}
