#!/usr/bin/env node
// Prepares a fresh checkout for work: a cloud session, or a git worktree made for one ticket. Runs at session start
// (.claude/settings.json) and by hand ("npm run aidd:setup"). Does nothing in the main checkout.
//   worktree: links the agent memories and the private names of the main checkout, clones its node_modules.
//   cloud:    puts Node.js 24 and the built graph-it CLI on the PATH of the session.
// AIDD state stays in each checkout: one ticket, one worktree, one state.
import { execFileSync } from 'node:child_process';
import { appendFileSync, constants, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isCloud } from './aidd-state.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUD_NODE = '/opt/node24/bin';

const runTool = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }); // NOSONAR S4036: developer tool, trusted PATH

/** The main checkout when root is a linked worktree of it, else null. */
export function mainCheckout(root, tool = runTool) {
  const [gitDir, commonDir] = tool('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], root).trim().split('\n');
  return path.resolve(gitDir) === path.resolve(commonDir) ? null : path.dirname(commonDir);
}

function shareLocalFiles(root, main) {
  const memory = path.join('.claude', 'agent-memory');
  if (existsSync(path.join(main, memory)) && !existsSync(path.join(root, memory))) symlinkSync(path.join(main, memory), path.join(root, memory), 'junction');
  const names = path.join('.claude', 'private-denylist.txt');
  if (existsSync(path.join(main, names)) && !existsSync(path.join(root, names))) copyFileSync(path.join(main, names), path.join(root, names));
}

const sameLock = (root, main) => readFileSync(path.join(root, 'package-lock.json'), 'utf8') === readFileSync(path.join(main, 'package-lock.json'), 'utf8');

/** A real copy, not a link: tests that recreate workspace package links fail on a linked node_modules. */
function installPackages(root, main, tool) {
  if (existsSync(path.join(root, 'node_modules'))) return null;
  if (main && existsSync(path.join(main, 'node_modules')) && sameLock(root, main)) {
    cpSync(path.join(main, 'node_modules'), path.join(root, 'node_modules'), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE });
    return 'node_modules copied from the main checkout';
  }
  tool('npm', ['ci', '--ignore-scripts'], root);
  return 'npm ci';
}

function cloudPath(root, env) {
  const bin = path.join(root, '.claude', 'bin');
  mkdirSync(bin, { recursive: true });
  // A script, not a link: it exists before the build does, and needs no executable bit on the build output.
  writeFileSync(path.join(bin, 'graph-it'), `#!/bin/sh\nexec node "${path.join(root, 'dist', 'graph-it.js')}" "$@"\n`, { mode: 0o755 });
  if (env.CLAUDE_ENV_FILE) appendFileSync(env.CLAUDE_ENV_FILE, `export PATH="${CLOUD_NODE}:${bin}:$PATH"\n`);
}

/** Cloud: commits carry the account the project expects, or the session is told to stop before it commits anything. */
function checkAccount(root, env, tool) {
  const expected = env.AIDD_GITHUB_ACCOUNT;
  let user = {};
  try {
    // The account that pushes is the connected one, whatever GH_TOKEN the environment sets: ask with the proxy's own placeholder.
    user = JSON.parse(tool('env', ['GH_TOKEN=proxy-injected', 'gh', 'api', 'user'], root));
  } catch {
    // Unknown account: refused below.
  }
  if (!expected || user.login !== expected) {
    throw new Error(`this repository expects the GitHub account "${expected ?? '(AIDD_GITHUB_ACCOUNT is not set)'}", the session uses "${user.login ?? 'unknown'}". Do not commit or push. Tell the human, and wait`);
  }
  tool('git', ['config', 'user.name', user.login], root);
  tool('git', ['config', 'user.email', `${user.id}+${user.login}@users.noreply.github.com`], root);
  return `commits as ${user.login}`;
}

/** What was done, one entry per action; empty in the main checkout. */
export function setup(root = ROOT, { env = process.env, tool = runTool } = {}) {
  const cloud = isCloud(env);
  const main = cloud ? null : mainCheckout(root, tool);
  if (!cloud && !main) return [];
  if (cloud) {
    cloudPath(root, env); // first: a failed install must not leave the session without Node.js 24
    env.PATH = `${CLOUD_NODE}${path.delimiter}${env.PATH}`;
  }
  if (main) shareLocalFiles(root, main);
  const done = [installPackages(root, main, tool)];
  if (!existsSync(path.join(root, 'dist', 'graph-it.js'))) {
    tool('npm', ['run', 'build'], root);
    done.push('npm run build');
  }
  if (cloud) done.push(checkAccount(root, env, tool));
  return done.filter(Boolean);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    const done = setup();
    if (done.length > 0) console.log(`Checkout ready: ${done.join(', ')}.`);
  } catch (error) {
    // Standard output reaches Claude at session start: it must know the checkout is not ready.
    console.log(`Checkout setup FAILED, fix it and run "npm run aidd:setup" before any other command: ${String(error.stderr || error.message).slice(-600)}`);
    process.exitCode = process.env.CLAUDE_ENV_FILE ? 0 : 1;
  }
}
