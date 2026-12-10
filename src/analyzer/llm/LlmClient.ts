/**
 * LlmClient — abstract interface for LLM completions.
 *
 * NO vscode import — pure Node.js analyzer layer.
 */

import type { LlmProviderName } from '@/shared/query-types';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmCompletionOptions {
  maxTokens?: number;    // default: 256
  temperature?: number;  // default: 0.0
  /** JSON Schema the reply must match; providers without structured outputs ignore it. */
  jsonSchema?: Record<string, unknown>;
}

export interface LlmCompletionResult {
  text: string;
  tokensUsed?: number;
}

export interface LlmClient {
  readonly providerName: LlmProviderName;
  isAvailable(): Promise<boolean>;
  /** Throws a one-line, user-readable error when the provider fails, refuses, or cuts the reply. */
  complete(messages: LlmMessage[], options?: LlmCompletionOptions): Promise<LlmCompletionResult>;
}

/** One-line HTTP error: the API's own `error.message` when the body has one, never the raw JSON. */
export async function httpErrorMessage(api: string, response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  let detail: unknown = body;
  try {
    detail = (JSON.parse(body) as { error?: { message?: unknown } }).error?.message ?? '';
  } catch {
    // Not JSON: keep the first line of the text body.
  }
  const line = typeof detail === 'string' ? detail.split('\n')[0].trim().slice(0, 200) : '';
  const suffix = line ? `: ${line}` : '';
  return `${api} error ${response.status}${suffix}`;
}
