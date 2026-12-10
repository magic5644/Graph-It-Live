/**
 * CopilotCliLlmClient — uses the local GitHub Copilot CLI as an LLM provider.
 *
 * NO vscode import — pure Node.js analyzer layer.
 *
 * Relies on the user's existing Copilot subscription instead of an API key:
 * no ANTHROPIC_API_KEY / OPENAI_API_KEY needed, just `copilot` on PATH and a
 * signed-in session (`copilot` then `/login`).
 *
 * Opt-in only: each call consumes Copilot premium request credits, so this
 * provider is never auto-detected — set GRAPH_IT_LLM_PROVIDER=copilot-cli.
 *
 * Note: GitHub Models (models.github.ai) was retired on 2026-07-30, so a plain
 * GITHUB_TOKEN is no longer a usable inference credential. For a hosted
 * OpenAI-compatible endpoint (Azure AI Foundry, OpenAI, Ollama, LM Studio…),
 * use OpenAiCompatibleLlmClient via OPENAI_BASE_URL instead.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { LlmClient, LlmCompletionOptions, LlmCompletionResult, LlmMessage } from './LlmClient';

const execFileAsync = promisify(execFile);

const DEFAULT_BINARY = 'copilot';
/** Copilot CLI carries a large system prompt; keyword extraction still takes seconds. */
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * The CLI injects the working directory's repository context — AGENTS.md,
 * CLAUDE.md, .github/copilot-instructions.md, repo skills and agents — into its
 * system prompt. Measured on this repo that is ~4k extra input tokens per call,
 * and keyword extraction needs none of it, so every invocation runs from an
 * empty scratch directory instead of the caller's cwd.
 */
let _neutralCwd: string | undefined;

function neutralCwd(): string {
  if (_neutralCwd === undefined) {
    // Not under a git root, so no repository instructions are discovered.
    _neutralCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-it-copilot-'));
  }
  return _neutralCwd;
}

/**
 * Trailing session report the CLI appends after the answer, e.g.
 *   Changes    +0 -0
 *   AI Credits 2.47 (5s)
 *   Tokens     ↑ 20.7k • ↓ 310
 *   Resume     copilot --resume=<id>
 */
const TRAILER_LINE = /^\s*(Changes|AI Credits|Tokens|Resume|Total duration)\b/;

/** Strip the CLI session trailer and surrounding markdown code fences. */
export function cleanCopilotOutput(raw: string): string {
  const kept: string[] = [];
  for (const line of raw.split('\n')) {
    if (TRAILER_LINE.test(line)) {
      continue;
    }
    kept.push(line);
  }
  return kept
    .join('\n')
    .replaceAll(/^\s*```[a-zA-Z]*\s*$/gm, '')
    .trim();
}

/** Flatten chat messages into the single prompt the CLI accepts. */
export function buildCopilotPrompt(messages: LlmMessage[]): string {
  return messages
    .map(m => (m.role === 'user' ? m.content : `[${m.role}] ${m.content}`))
    .join('\n\n')
    .trim();
}

/** One-line reason for a failed CLI run; never the raw `Command failed: copilot -p <prompt>` message. */
export function copilotFailure(error: unknown, timeoutMs: number): string {
  const e = error as { code?: unknown; killed?: boolean; signal?: string | null; stderr?: unknown };
  if (e.killed || e.signal === 'SIGTERM') return `Copilot CLI timed out after ${Math.round(timeoutMs / 1000)} s`;
  if (e.code === 'ENOENT') return 'Copilot CLI not found: install it or set GRAPH_IT_COPILOT_BIN';
  const firstLine = typeof e.stderr === 'string' ? (e.stderr.split('\n').find(line => line.trim()) ?? '').trim().slice(0, 200) : '';
  const exit = typeof e.code === 'number' ? ` with code ${e.code}` : '';
  const detail = firstLine ? `: ${firstLine}` : '';
  return `Copilot CLI failed${exit}${detail}`;
}

export class CopilotCliLlmClient implements LlmClient {
  readonly providerName = 'copilot-cli' as const;

  private readonly binary: string;
  private readonly timeoutMs: number;

  constructor(binary?: string, timeoutMs?: number) {
    this.binary = binary ?? process.env.GRAPH_IT_COPILOT_BIN ?? DEFAULT_BINARY;
    this.timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async isAvailable(): Promise<boolean> {
    try {
      await execFileAsync(this.binary, ['--version'], { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  async complete(
    messages: LlmMessage[],
    _options?: LlmCompletionOptions,
  ): Promise<LlmCompletionResult> {
    const prompt = buildCopilotPrompt(messages);

    // `--available-tools` with no value disables every tool: the CLI only answers.
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(
        this.binary,
        ['-p', prompt, '--available-tools', '--no-color'],
        { timeout: this.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES, cwd: neutralCwd() },
      ));
    } catch (error) {
      throw new Error(copilotFailure(error, this.timeoutMs), { cause: error });
    }

    // Token usage is only printed in the human-readable trailer, not machine-readable.
    return { text: cleanCopilotOutput(stdout) };
  }
}
