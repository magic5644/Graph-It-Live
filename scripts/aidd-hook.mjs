#!/usr/bin/env node
// Claude Code hooks (.claude/settings.json) that make AIDD work follow scripts/aidd-state.mjs, however it was started.
//   agent   (PreToolUse Agent):      starts the step of the open item an AIDD agent works on; blocks one out of order.
//   create  (PreToolUse Bash):       a pull request that changes src/ opens only for a branch an open item records.
//   merge   (PreToolUse Bash):       a pull request merges with GATE-6 approved, or without an item when it is small.
//   memory  (PostToolUse Edit|Write): an agent memory over its budget goes back to the agent that wrote it.
//   session (SessionStart):          lists open items and over-budget memories.
//   stop    (Stop):                  goal mode (cloud session, or an item with goal on): keeps an open item going to its next human gate.
// Exit 2 blocks the call (or, after it, hands stderr to Claude); a broken hook warns (exit 1), it never blocks.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkMemory, memoryDir } from './aidd-memory.mjs';
import { begin, behindMessage, gitRepo, isCloud, listOpen, load, nextStep, planChanged, rebasedSincePrepush, runningAgents, save, stateDir, WORKFLOWS } from './aidd-state.mjs';

const STATE = 'node scripts/aidd-state.mjs';
const DEVELOPERS = ['lucas', 'kevin', 'marco', 'emma', 'alex', 'leo'];

// Who works on a step, by first name. An agent runs without a "begin" call when its item is obvious.
export const STEP_AGENTS = {
  brief: ['julie'], stories: ['julie'], 'stories-review': ['julien'], design: ['antoine', 'clara'], 'design-review': ['marine'],
  ux: ['clara', 'marine'], security: ['nathan'], 'security-review': ['adrien'], plan: ['antoine', 'paul'], 'plan-review': ['julien', 'nathan'],
  classify: ['marc'], spec: ['paul', 'antoine', 'marine', 'clara', 'ines'], 'spec-review': ['julien', 'nathan', 'marine', 'adrien', 'ines'],
  acceptance: DEVELOPERS, implement: DEVELOPERS, qa: ['hugo'], review: ['sophie', 'nathan', 'theo', 'adrien', 'ines'],
  package: ['alex'], docs: ['leo'], ci: [...DEVELOPERS, 'sophie'], demo: ['eva', 'sophie'], 'GATE-6': ['sophie'], diagnose: ['diego', 'nathan'], investigate: ['diego'], audit: ['ines'],
  analyze: ['ines'], baseline: ['ines'], measure: ['ines'], 'threat-model': ['nathan'], attack: ['adrien'], harden: ['nathan'],
  options: ['antoine'], challenge: ['marine'], write: ['antoine'],
};
const worksOn = (agent, step) => STEP_AGENTS[step]?.includes(agent.split('-')[0]) ?? false;

function openStates() {
  return listOpen().flatMap((item) => (item.corrupt ? [] : [load(item.id)]));
}

/** Agent work outside every item (a dependency audit, a docs fix) says so: a prompt starting with "AD-HOC:". */
export function checkAgent(input, agentsDir, repo = gitRepo) {
  const agent = input.tool_input?.subagent_type;
  if (!agent || !existsSync(path.join(agentsDir, `${agent}.md`))) return null; // not an AIDD agent
  if (/^\s*AD-HOC:/.test(input.tool_input.prompt ?? '')) return null;
  const states = openStates();
  if (states.some((state) => runningAgents(state).some((entry) => entry.agent === agent))) return null;
  const ready = states.filter((state) => worksOn(agent, nextStep(state) ?? ''));
  if (ready.length === 1) {
    const changed = planChanged(ready[0], repo);
    if (changed) return changed;
    begin(ready[0], nextStep(ready[0]), agent);
    save(ready[0]);
    return null;
  }
  // An agent no open item ever calls for is not skipping a step.
  if (!states.some((state) => WORKFLOWS[state.tier].some((step) => worksOn(agent, step)))) return null;
  const open = states.map((state) => `${state.id} (next: ${nextStep(state)})`).join(', ');
  const why = ready.length > 1 ? 'fits several open items' : 'is out of order';
  return `AIDD agent ${agent} ${why}. Open items: ${open}. Finish the step before it, run "${STATE} begin <id> <step> ${agent}", or start its prompt with "AD-HOC:" for work outside these items.`;
}

/** The simple commands of a shell line, as word lists. Quoted text is one word, so text that names a command is not one. */
export function shellCommands(line) {
  const quoted = [];
  const bare = line.replaceAll('\0', '').replaceAll('\\\n', ' ').replaceAll(/'[^']*'|"[^"]*"/g, (text) => `\0${quoted.push(text.slice(1, -1)) - 1}\0`);
  const restore = (word) => word.split('\0').map((part, at) => (at % 2 === 1 ? quoted[Number(part)] : part)).join('');
  return bare
    .split(/(?<!>)[;|&()\n]/) // ">&" is a redirection, not a separator
    .map((command) => command.split(/\s/).filter(Boolean).map(restore))
    .filter((words) => words.length > 0);
}

const VALUE_FLAGS = new Set(['-R', '--repo', '-b', '--body', '-F', '--body-file', '-t', '--subject', '-A', '--author-email', '--match-head-commit', '>', '>>', '<', '2>', '&>']);

/** The pull request and the repository named by the words after "gh pr merge"; null when it only prints its help. */
function mergeArguments(words) {
  if (words.includes('--help') || words.includes('-h')) return null;
  const isValue = (at) => VALUE_FLAGS.has(words[at - 1]);
  const pr = words.find((word, at) => !isValue(at) && !/^(?:-|\d*[<>])/.test(word));
  const inline = words.find((word) => word.startsWith('--repo='));
  const repo = inline ?? words.find((word, at) => ['-R', '--repo'].includes(words[at - 1]));
  return { pr: pr ?? '', repo: repo?.split(/[/=]/).pop() };
}

/** The merge one simple command makes: "gh pr merge ..." or the API call behind it. */
function mergeOf([program, group, action, ...rest]) {
  if (program !== 'gh') return null;
  if (group === 'pr') return action === 'merge' ? mergeArguments(rest) : null;
  const api = group === 'api' && [action, ...rest].map((word) => /^\/?repos\/[^/]+\/([^/]+)\/pulls\/(\d+)\/merge$/.exec(word)).find(Boolean);
  return api ? { pr: api[2], repo: api[1] === '{repo}' ? undefined : api[1] } : null;
}

/** What one "gh pr create" opens: { head, repo } (head undefined = the current branch); null when it only prints its help. */
function createOf([program, group, action, ...rest]) {
  if (program !== 'gh' || group !== 'pr' || action !== 'create' || rest.includes('--help')) return null;
  const valueOf = (...flags) => rest.find((word, at) => flags.includes(rest[at - 1])) ?? rest.find((word) => word.startsWith(`${flags[0]}=`))?.slice(flags[0].length + 1);
  return { head: valueOf('--head', '-H')?.split(':').pop(), repo: valueOf('--repo', '-R')?.split('/').pop() };
}

/** What `match` finds in the commands of a line, with the folder a "cd" before it leads to; null without a match. */
function findCommand(line, match) {
  let cwd;
  for (const all of shellCommands(line)) {
    const words = all.slice(all.findIndex((word) => !/^\w+=/.test(word))); // after VAR=value
    if (words[0] === 'cd') cwd = words[1];
    const found = match(words);
    if (found) return { ...found, cwd };
  }
  return null;
}

/** The pull request a command line merges: { pr, repo, cwd } (pr '' = the current branch's), or null. */
export const mergeTarget = (line) => findCommand(line, mergeOf);
/** The pull request a command line opens: { head, repo, cwd }, or null. */
export const createTarget = (line) => findCommand(line, createOf);

const folderOf = (input, target) => path.resolve(input.cwd ?? process.cwd(), (target.cwd ?? '').replace(/^~(?=\/|$)/, homedir()));

// An item lives in the ticket's own worktree, while this script may be the one of the main checkout.
const openItemsOf = (branch, repo) => [...openStates().map((state) => ({ state })), ...repo.otherItems()].filter(({ state }) => !state.closed && state.artifacts?.branch === branch);

/** No code without an approved plan, whatever the size: only an item proves it. Null when the change leaves src/ alone. */
function sourceWithoutItem({ branch, files }, otherwise) {
  const source = files.filter((file) => file.startsWith('src/')).length;
  return source === 0 ? null : `No AIDD item records branch "${branch}", which changes ${source} file(s) of src/. Record it with "${STATE} done <id> branch --artifact branch=${branch}"${otherwise}`;
}

/** Before the CI runs, what checkMerge refuses after it. An unreadable branch only warns (main throws): checkMerge still runs. */
export function checkCreate(input, { repoName, lookup, repo = gitRepo }) {
  const target = createTarget(input.tool_input?.command ?? '');
  if (!target || (target.repo && target.repo !== repoName)) return null; // another repository
  const view = lookup(target.head, folderOf(input, target));
  if (view.repo !== repoName) return null; // reached through "cd"
  const reason = sourceWithoutItem(view, ', or ask the human to open the pull request.');
  return reason && openItemsOf(view.branch, repo).length === 0 ? reason : null;
}

// Another ticket may have been merged since GATE-6.
function checkUpToDate(item, repo) {
  const ref = `refs/heads/${item.artifacts.branch}`; // not HEAD: the session may run from another checkout
  try {
    const behind = repo.behindMain(ref);
    if (behind.length > 0) return behindMessage(item.id, behind);
    return rebasedSincePrepush(item, repo, ref) ? `${item.id}: rebased on main since GATE-6. Run the prepush again, then "${STATE} gate ${item.id} GATE-6 approve --artifact prepush=<report>".` : null;
  } catch (error) {
    return `Cannot compare the branch with main (${error.message.split('\n')[0]}): retry when online, with the branch ${item.artifacts.branch} in this repository.`;
  }
}

export function checkMerge(input, { repoName, lookup, repo = gitRepo }) {
  const target = mergeTarget(input.tool_input?.command ?? '');
  if (!target || (target.repo && target.repo !== repoName)) return null; // another repository
  if (isCloud()) return 'A cloud session never merges: the human reads the pull request and merges it.';
  let view;
  try {
    view = lookup(target.pr, folderOf(input, target));
  } catch (error) {
    return `Cannot read the pull request to merge (${error.message.split('\n')[0]}): check it with "gh pr view", then retry.`; // unchecked must not pass
  }
  if (view.repo && view.repo !== repoName) return null; // reached through "cd"
  let items;
  try {
    items = openItemsOf(view.branch, repo);
  } catch (error) {
    return `Cannot read the AIDD items of every checkout: ${error.message}`;
  }
  const item = items.find(({ state }) => state.gates?.['GATE-6']?.decision !== 'approve') ?? items[0];
  if (item) {
    const { state, checkout } = item;
    const reason = state.gates?.['GATE-6']?.decision === 'approve' ? checkUpToDate(state, repo) : `${state.id}: GATE-6 is not approved. Ask the human, then run "${STATE} gate ${state.id} GATE-6 approve".`;
    return reason && checkout ? `${reason} Run it in ${checkout}, where this item is recorded.` : reason;
  }
  return sourceWithoutItem(view, ' and pass GATE-6, or ask the human to merge it.');
}

/** After a write to an agent memory: its problems, for the agent to fix now, while it knows what the bullets mean. */
export function checkMemoryWrite(input, dir = memoryDir()) {
  const file = input.tool_input?.file_path ?? '';
  const [agent, ...rest] = path.relative(dir, file).split(path.sep);
  if (!file || agent === '..' || rest.length === 0) return null;
  const problems = checkMemory(dir).filter((line) => line.startsWith(`${agent}/`));
  return problems.length > 0 ? `Agent memory needs a cleanup before you finish:\n${problems.join('\n')}` : null;
}

export function sessionContext(dir = memoryDir()) {
  const items = listOpen().map((item) => {
    if (item.corrupt) return `- ${item.id}: corrupt state (${item.corrupt})`;
    const resume = item.interrupted ? ' (interrupted step: check git status, rerun with a fresh agent)' : '';
    return `- ${item.id} [${item.tier}] next: ${item.next}${resume}`;
  });
  const problems = checkMemory(dir);
  return [
    ...(isCloud() ? ['Cloud session: read .claude/knowledge/parallel-sessions.md (section Cloud) first. The work ends at an open pull request; never merge.'] : []),
    ...(items.length > 0 ? [`Open AIDD items (${STATE} status <id>):`, ...items] : []),
    ...(problems.length > 0 ? [`Agent memory: ${problems.length} problem(s), see "npm run aidd:memory".`] : []),
  ].join('\n');
}

const GOAL_TRIES = 3;
// AIDD_GOAL=1 starts a session on an item that never got an answer; the answer stored in the item wins.
const goalMode = (item, env) => isCloud(env) || (item.goal ?? env.AIDD_GOAL === '1');
// Cloud: gh cannot read a pull request there, so the item ends once the pull request is open.
const goalEnds = (step, env) => step.startsWith('GATE-') || step === 'merge' || (isCloud(env) && step === 'ci');

function currentBranch() {
  try {
    return execFileSync('git', ['branch', '--show-current'], { cwd: process.env.CLAUDE_PROJECT_DIR, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); // NOSONAR S4036: developer tool, trusted PATH
  } catch {
    return '';
  }
}

/** Goal mode: why the turn must go on, or null. Three tries on one step without progress hand it back to the human. */
export function checkStop(input, env = process.env, branchOf = currentBranch) {
  if ((input.background_tasks ?? []).length > 0) return null;
  const wanted = listOpen().filter((open) => !open.corrupt && !open.bound && goalMode(open, env) && !goalEnds(open.next, env));
  // An item of another branch is another session's work.
  const branch = wanted.some((open) => open.branch) ? branchOf() : '';
  const item = wanted.find((open) => !open.branch || open.branch === branch);
  if (!item) return null;
  const file = path.join(stateDir(), 'goal', `${String(input.session_id ?? 'none').replaceAll(/[^\w-]/g, '_')}.json`);
  const last = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const at = `${item.id} ${item.next}`;
  const tries = last.at === at ? last.tries + 1 : 1;
  if (tries > GOAL_TRIES) return null;
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ at, tries }));
  return `Goal mode: ${item.id} is at "${item.next}". Go on to its next human gate${isCloud(env) ? ' or its open pull request' : ''}. If only the human can unblock it, say what you need and stop (try ${tries} of ${GOAL_TRIES}).`;
}

function lookupPr(pr, cwd) {
  const args = ['pr', 'view', ...(pr ? [pr] : []), '--json', 'headRefName,files,url'];
  const view = JSON.parse(execFileSync('gh', args, { cwd, encoding: 'utf8', timeout: 15_000 })); // NOSONAR S4036: developer tool, trusted PATH
  return { repo: new URL(view.url).pathname.split('/')[2], branch: view.headRefName, files: view.files.map((file) => file.path) };
}

/** The branch a pull request opens from, read offline: its commits since origin/main. */
function localBranch(head, cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', timeout: 15_000 }).trim(); // NOSONAR S4036: developer tool, trusted PATH
  return {
    repo: path.posix.basename(git('remote', 'get-url', 'origin'), '.git'),
    branch: head ?? git('branch', '--show-current'),
    files: git('diff', '--name-only', '--no-renames', `origin/main...${head ?? 'HEAD'}`).split('\n'),
  };
}

export function main(mode, stdinText, { agentsDir, lookup, memory, repo } = {}) {
  const input = stdinText ? JSON.parse(stdinText) : {};
  if (mode === 'session') return { code: 0, out: sessionContext(memory) };
  const projectDir = process.env.CLAUDE_PROJECT_DIR ?? process.cwd();
  let reason;
  if (mode === 'agent') reason = checkAgent(input, agentsDir ?? path.join(projectDir, '.claude', 'agents'), repo);
  else if (mode === 'create') reason = checkCreate(input, { repoName: 'Graph-It-Live', lookup: lookup ?? localBranch, repo });
  else if (mode === 'merge') reason = checkMerge(input, { repoName: 'Graph-It-Live', lookup: lookup ?? lookupPr, repo });
  else if (mode === 'memory') reason = checkMemoryWrite(input, memory);
  else if (mode === 'stop') reason = checkStop(input);
  else return { code: 1, err: `Unknown hook mode "${mode}": use agent, create, merge, memory, session or stop.` };
  return reason ? { code: 2, err: reason } : { code: 0 };
}

export function cli(argv, readStdin) {
  try {
    return main(argv[0], argv[0] === 'session' ? '' : readStdin());
  } catch (error) {
    return { code: 1, err: `aidd-hook: ${error.message}` };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const result = cli(process.argv.slice(2), () => readFileSync(0, 'utf8'));
  if (result.out) console.log(result.out);
  if (result.err) console.error(result.err);
  process.exitCode = result.code;
}
