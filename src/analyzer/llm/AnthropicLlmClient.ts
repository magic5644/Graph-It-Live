/**
 * AnthropicLlmClient — uses native fetch to call Anthropic Messages API.
 *
 * NO vscode import — pure Node.js analyzer layer.
 * Uses fetch (Node 22 native) — no SDK dependency required.
 */

import { httpErrorMessage, type LlmClient, type LlmCompletionOptions, type LlmCompletionResult, type LlmMessage } from './LlmClient';
import { sessionStats } from '@/shared/sessionStats';

const DEFAULT_MODEL = 'claude-haiku-5-5';
// Keyword extraction is a short, simple route. Measured on Haiku 5.5 over 30 real
// questions: no thinking blocks, at most 46 output tokens, so `max_tokens` 256 holds;
// `low` cut p90 latency from 2.2 s to 1.3 s with the same keywords as the default effort.
const EFFORT = 'low';
const API_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

interface AnthropicResponseBody {
  content: Array<{ type: string; text?: string }>;
  stop_reason?: string;
  usage?: { input_tokens: number; output_tokens: number };
  error?: { message: string };
}

export class AnthropicLlmClient implements LlmClient {
  readonly providerName = 'anthropic' as const;

  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey?: string, model?: string) {
    this.apiKey = apiKey ?? process.env.ANTHROPIC_API_KEY ?? '';
    this.model = model ?? DEFAULT_MODEL;
  }

  async isAvailable(): Promise<boolean> {
    return this.apiKey.length > 0;
  }

  async complete(
    messages: LlmMessage[],
    options?: LlmCompletionOptions,
  ): Promise<LlmCompletionResult> {
    const maxTokens = options?.maxTokens ?? 256;

    // Separate system message from user/assistant messages
    const systemMessages = messages.filter(m => m.role === 'system');
    const chatMessages = messages.filter(m => m.role !== 'system');

    // No sampling parameters: newer Claude models and API versions reject `temperature` (400).
    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: maxTokens,
      messages: chatMessages.map(m => ({ role: m.role, content: m.content })),
    };

    if (systemMessages.length > 0) {
      body.system = systemMessages.map(m => m.content).join('\n');
    }

    body.output_config = options?.jsonSchema
      ? { format: { type: 'json_schema', schema: options.jsonSchema }, effort: EFFORT }
      : { effort: EFFORT };

    const response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': this.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(await httpErrorMessage('Anthropic API', response));
    }

    const data = (await response.json()) as AnthropicResponseBody;

    const textBlock = data.content?.find(c => c.type === 'text' && c.text);
    const text = textBlock?.text ?? '';
    const tokensUsed = data.usage
      ? data.usage.input_tokens + data.usage.output_tokens
      : undefined;

    if (tokensUsed !== undefined) {
      sessionStats.recordLlmUsage({ provider: 'anthropic', tokensUsed, timestamp: Date.now() });
    }

    // A reply cut by max_tokens (thinking counts toward it) or refused holds no usable answer.
    if (data.stop_reason !== 'end_turn') {
      throw new Error(`Anthropic API reply stopped with ${data.stop_reason ?? 'no stop_reason'}`);
    }

    return { text, tokensUsed };
  }
}
