/** The AIDD prompts agree with the repository: counts, cited files, commands, agents, and a size that does not grow. */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { promptWords } from '../../scripts/aidd-state.mjs';

const ROOT = process.cwd();
const list = (dir: string) => readdirSync(path.join(ROOT, '.claude', dir)).filter((file) => file.endsWith('.md'));
const agents = list('agents').map((file) => file.slice(0, -3));
const commands = list('commands').map((file) => file.slice(0, -3));
const files = ['AGENTS.md', '.claude/FRAMEWORK.md', ...['agents', 'commands', 'rules'].flatMap((dir) => list(dir).map((file) => `.claude/${dir}/${file}`))];
const texts = Object.fromEntries(files.map((file) => [file, readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n')])); // Windows checkouts end lines with CRLF
const missing = (pattern: RegExp, known: (name: string) => boolean) =>
  files.flatMap((file) => [...texts[file].matchAll(pattern)].filter((match) => !known(match[1])).map((match) => `${file}: ${match[1]}`));

/** Lower it when the prompts shrink. Growing past it means replacing text, not adding some. */
const PROMPT_WORDS_MAX = 19_000;

describe('AIDD prompts', () => {
  it('name only commands, npm scripts, and versioned files that exist', () => {
    const scripts = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).scripts;
    expect(missing(/`\/(aidd-[a-z-]+)/g, (name) => commands.includes(name))).toEqual([]);
    expect(missing(/npm run ([a-z][a-z0-9:-]*)(?![a-z0-9:*-])/g, (name) => name in scripts)).toEqual([]);
    expect(missing(/`((?:\.claude\/(?:rules|knowledge|commands|agents)|scripts)\/[\w./-]+\.(?:md|mjs|sh))`/g, (name) => existsSync(path.join(ROOT, name)))).toEqual([]);
  });

  it('list every agent once in FRAMEWORK.md, with its real model and count', () => {
    const framework = texts['.claude/FRAMEWORK.md'];
    expect(framework).toContain(`${agents.length} agents`);
    expect(framework).toContain(`${commands.length} /aidd-* commands`);
    for (const agent of agents) {
      const model = /^model: (\w+)$/m.exec(texts[`.claude/agents/${agent}.md`])?.[1];
      expect(framework.match(new RegExp(`^\\| ${agent} \\|[^|]*\\| ${model}\\b`, 'gm')), agent).toHaveLength(1);
    }
  });

  it('give every agent an explicit model, effort and tool list, without the Agent tool', () => {
    for (const agent of agents) {
      const frontmatter = texts[`.claude/agents/${agent}.md`].split('---\n')[1];
      for (const key of ['model', 'effort', 'tools']) expect(frontmatter, agent).toMatch(new RegExp(`^${key}: `, 'm'));
      expect(frontmatter, agent).not.toMatch(/^tools:.*\bAgent\b/m);
    }
  });

  it('stay within their size budget', () => {
    expect(promptWords(ROOT)).toBeLessThanOrEqual(PROMPT_WORDS_MAX);
  });
});
