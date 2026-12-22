#!/usr/bin/env node
// Keeps agent memories (.claude/agent-memory/, local) small and useful.
//   node scripts/aidd-memory.mjs          problems, one per line; exit 1 when there is one
//   node scripts/aidd-memory.mjs usage    how often agents opened each topic file, from the local session transcripts
// The PostToolUse hook (scripts/aidd-hook.mjs memory) returns an agent's problems to it at the write that causes them.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const memoryDir = () => process.env.AIDD_MEMORY_DIR ?? path.join(ROOT, '.claude', 'agent-memory');

// Claude Code loads the first 200 lines or 25 KB of MEMORY.md, whichever comes first: the rest is lost in silence.
export const LIMITS = { lines: 150, indexBytes: 16_000, topicBytes: 8_000, agentBytes: 64_000 };
// A section named after a ticket or a date is a log: nobody finds the trap again by its number.
const LOG_HEADING = /^#+ .*(?:#\d{2,}|\b\d{4}-\d{2}-\d{2}\b)/;

const markdown = (dir) => readdirSync(dir).filter((name) => name.endsWith('.md'));

function checkIndex(agent, text) {
  const lines = text.trimEnd().split('\n');
  const bytes = Buffer.byteLength(text);
  const logs = lines.filter((line) => LOG_HEADING.test(line)).length;
  return [
    ...(lines.length > LIMITS.lines ? [`${agent}/MEMORY.md: ${lines.length} lines (max ${LIMITS.lines}): merge bullets of one topic, drop what the code, a test or a rule now says.`] : []),
    ...(bytes > LIMITS.indexBytes ? [`${agent}/MEMORY.md: ${bytes} bytes (max ${LIMITS.indexBytes}): move details to a topic file.`] : []),
    ...(logs > 0 ? [`${agent}/MEMORY.md: ${logs} section(s) named after a ticket or date: file the bullets under the topic they help with.`] : []),
  ];
}

function checkAgent(dir, agent) {
  const files = Object.fromEntries(markdown(path.join(dir, agent)).map((name) => [name, readFileSync(path.join(dir, agent, name), 'utf8')]));
  const { 'MEMORY.md': index = '', ...topics } = files;
  const total = Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  return [
    ...(index.trim().split('\n').length < 2 ? [`${agent}/MEMORY.md: empty.`] : checkIndex(agent, index)),
    ...Object.entries(topics).flatMap(([name, text]) => [
      ...(Buffer.byteLength(text) > LIMITS.topicBytes ? [`${agent}/${name}: ${Buffer.byteLength(text)} bytes (max ${LIMITS.topicBytes}): split it by topic or trim it.`] : []),
      ...(index.includes(name) ? [] : [`${agent}/${name}: not linked from MEMORY.md, so no agent will open it.`]),
    ]),
    ...(total > LIMITS.agentBytes ? [`${agent}/: ${total} bytes in all (max ${LIMITS.agentBytes}): delete topic files "usage" shows unread.`] : []),
  ];
}

/** Problems of every agent memory, "<agent>/<file>: <problem>", or none. */
export function checkMemory(dir = memoryDir(), agentsDir = path.join(ROOT, '.claude', 'agents')) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap(({ name }) => (
    existsSync(path.join(agentsDir, `${name}.md`)) ? checkAgent(dir, name) : [`${name}/: no such agent in .claude/agents: move what still holds, then delete the folder.`]
  ));
}

function* transcripts(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith('.jsonl')) yield path.join(entry.parentPath, entry.name);
  }
}

/** Sessions that opened each topic file: { "<agent>/<file>": count }. */
export function usage(dir = memoryDir(), logs = path.join(os.homedir(), '.claude', 'projects', ROOT.replaceAll(/[^A-Za-z0-9]/g, '-'))) {
  const topics = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .flatMap(({ name }) => markdown(path.join(dir, name)).filter((file) => file !== 'MEMORY.md').map((file) => `${name}/${file}`));
  const counts = Object.fromEntries(topics.map((topic) => [topic, 0]));
  for (const file of existsSync(logs) ? transcripts(logs) : []) {
    // Reads only: a file written, or named in an index or a result, was not opened.
    const calls = readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('"type":"tool_use"') && !/"name":"(?:Write|Edit)"/.test(line)).join('\n');
    for (const topic of topics) if (calls.includes(topic)) counts[topic] += 1;
  }
  return counts;
}

export function main(argv, dir = memoryDir()) {
  if (argv[0] === 'usage') {
    const rows = Object.entries(usage(dir, argv[1])).sort((a, b) => a[1] - b[1]);
    return { code: 0, out: rows.map(([topic, count]) => `${count}\t${topic}`).join('\n') };
  }
  if (argv[0]) return { code: 2, out: 'Usage: node scripts/aidd-memory.mjs [usage [<transcripts folder>]]' };
  const problems = checkMemory(dir);
  return problems.length > 0 ? { code: 1, out: problems.join('\n') } : { code: 0, out: 'Agent memories within budget.' };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { code, out } = main(process.argv.slice(2));
  console.log(out);
  process.exitCode = code;
}
