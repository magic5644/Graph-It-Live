// One heavy run at a time per machine and repository: parallel worktrees wait for each other instead of slowing
// down each other's timed tests and complexity ratios.
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

function holderOf(file) {
  try {
    return Number(readFileSync(file, 'utf8')) || 0; // NaN would never equal itself below
  } catch {
    return 0;
  }
}

function alive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// The pid of a killed run may belong to another program by now: no run lasts this long.
const MAX_HOLD_MS = 2 * 60 * 60 * 1000;

function expired(file) {
  const held = statSync(file, { throwIfNoEntry: false });
  return held !== undefined && Date.now() - held.mtimeMs > MAX_HOLD_MS;
}

function tryLock(file) {
  try {
    writeFileSync(file, String(process.pid), { flag: 'wx' });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  }
}

/** Runs work() while holding file; waits for a live holder, takes over from a dead one. */
export async function withLock(file, work, { pollMs = 5000, log = console.log } = {}) {
  let told = false;
  while (!tryLock(file)) {
    const holder = holderOf(file);
    if (!alive(holder) || expired(file)) {
      // Asked twice: a holder writes its pid just after it creates the file.
      await sleep(Math.min(pollMs, 200));
      if (holderOf(file) === holder) rmSync(file, { force: true });
      continue;
    }
    if (!told) log(`Waiting for another checkout's run (process ${holder})...`);
    told = true;
    await sleep(pollMs);
  }
  try {
    return await work();
  } finally {
    rmSync(file, { force: true });
  }
}
