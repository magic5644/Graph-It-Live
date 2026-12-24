// Two tickets worked on at the same time on this machine must not change the same file. A ticket holds the files of its
// plan once the human approved it, plus the files its code really changed; the first approved wins. Used by aidd-state.mjs.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

/** Text of one "**Name:**" field of a plan, up to the next field. */
export function planField(text, name) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(`**${name}:**`));
  if (start === -1) return '';
  const length = lines.slice(start + 1).findIndex((line) => line.startsWith('**'));
  return lines.slice(start, length === -1 ? undefined : start + 1 + length).join('\n');
}

/** Files an item keeps the others away from. */
export function heldFiles(state) {
  if (state.closed) return [];
  const gate = state.gates?.['GATE-PLAN'];
  // A sub-ticket inherits the whole plan of its parent, which holds it: its siblings only avoid what it changed.
  const planned = gate?.decision === 'approve' && !gate.from ? (state.plan?.files ?? []) : [];
  return [...new Set([...planned, ...(state.changed ?? [])])];
}

/** The other open items that hold one of these files: [{ id, checkout, files }]. A file the human let two items share (state.shared: file to ids) counts for the others only. */
export function overlaps(state, files, others) {
  const wanted = new Set(files);
  const isShared = (file, other) => state.shared?.[file]?.includes(other.id) || other.shared?.[file]?.includes(state.id);
  return others
    .filter((other) => other.state.id !== state.id && other.state.id !== state.parent && other.state.parent !== state.id)
    .map((other) => ({ id: other.state.id, checkout: other.checkout, files: heldFiles(other.state).filter((file) => wanted.has(file) && !isShared(file, other.state)) }))
    .filter((other) => other.files.length > 0);
}

/** The items of every checkout of the repository, from "git worktree list --porcelain". An unreadable one throws: it may hold files. */
export function itemsOfCheckouts(porcelain) {
  const checkouts = porcelain.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
  return checkouts.flatMap((checkout) => {
    const dir = path.join(checkout, '.claude', 'aidd-state');
    if (!existsSync(dir)) return []; // no item there, or a worktree folder deleted by hand
    return readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => {
      const file = path.join(dir, name);
      try {
        return { checkout, state: JSON.parse(readFileSync(file, 'utf8')) };
      } catch (error) {
        throw new Error(`Cannot read the ticket ${file} (${error.message}), so its files are unknown: restore or delete it.`);
      }
    });
  });
}
