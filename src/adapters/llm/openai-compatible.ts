import { z } from 'zod';
import { LlmRetryableError, type LlmClient, type LlmMessage, type LlmRequest, type LlmResponse } from './types.js';

export interface OpenAiCompatibleOptions {
  /** e.g. https://api.openai.com/v1 or https://generativelanguage.googleapis.com/v1beta/openai */
  baseUrl: string;
  apiKey: string;
  /** No default on purpose: model names change often. */
  model: string;
  /**
   * "json_object" sends response_format {type: "json_object"} (OpenAI). "none"
   * relies on the prompt alone, for endpoints that do not document JSON mode.
   * Either way the output is validated against the request's schema.
   */
  jsonMode?: 'json_object' | 'none';
  timeoutMs?: number;
  provider?: string;
}

/** Non-retryable: bad key, unknown model, malformed request. */
export class LlmRequestError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'LlmRequestError';
  }
}

/** The model did not return valid JSON for the schema, even after one repair attempt. */
export class LlmOutputError extends LlmRetryableError {
  constructor(message: string) {
    super(message);
    this.name = 'LlmOutputError';
  }
}

interface ChatResponse {
  model?: string;
  choices?: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/**
 * One client for any OpenAI-compatible chat completions endpoint (OpenAI, and
 * Gemini through its OpenAI compatibility layer). All output is structured: the
 * JSON Schema of the request's Zod schema goes in the system prompt, and the
 * reply is validated, with one repair round-trip on failure.
 */
export class OpenAiCompatibleClient implements LlmClient {
  readonly provider: string;
  private readonly url: string;

  constructor(private readonly opts: OpenAiCompatibleOptions) {
    this.provider = opts.provider ?? 'openai-compatible';
    this.url = `${opts.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  }

  async generate<T>(req: LlmRequest<T>): Promise<LlmResponse<T>> {
    const schemaText = JSON.stringify(z.toJSONSchema(req.schema as z.ZodType));
    const messages: LlmMessage[] = [
      ...req.messages,
      { role: 'system', content: `Reply with one JSON object and nothing else. It must match this JSON Schema:\n${schemaText}` },
    ];

    const usage = { inputTokens: 0, outputTokens: 0 };
    let last: ChatResponse | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      last = await this.call(messages, req.temperature);
      usage.inputTokens += last.usage?.prompt_tokens ?? 0;
      usage.outputTokens += last.usage?.completion_tokens ?? 0;
      const content = last.choices?.[0]?.message?.content ?? '';
      const parsed = parseJson(content);
      const result = parsed.ok ? req.schema.safeParse(parsed.value) : undefined;
      if (result?.success) {
        return { data: result.data, provider: this.provider, model: last.model ?? this.opts.model, usage, raw: last };
      }
      const problem = parsed.ok ? z.prettifyError(result!.error) : parsed.error;
      messages.push(
        { role: 'assistant', content },
        { role: 'user', content: `That reply was not valid: ${problem}\nReply again with only the corrected JSON object.` },
      );
    }
    throw new LlmOutputError(`${req.task}: model output did not match the schema after a repair attempt`);
  }

  private async call(messages: LlmMessage[], temperature?: number): Promise<ChatResponse> {
    let res: Response;
    try {
      res = await fetch(this.url, {
        method: 'POST',
        headers: { authorization: `Bearer ${this.opts.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.opts.model,
          messages,
          ...(temperature !== undefined ? { temperature } : {}),
          ...((this.opts.jsonMode ?? 'json_object') === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 60_000),
      });
    } catch (err) {
      throw new LlmRetryableError(`LLM request failed: ${(err as Error).message}`);
    }
    if (res.status === 429 || res.status >= 500) {
      throw new LlmRetryableError(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    if (!res.ok) throw new LlmRequestError(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`, res.status);
    return (await res.json()) as ChatResponse;
  }
}

/** Accepts bare JSON or JSON wrapped in a Markdown code fence. */
function parseJson(content: string): { ok: true; value: unknown } | { ok: false; error: string } {
  const fenced = /^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i.exec(content);
  try {
    return { ok: true, value: JSON.parse(fenced ? fenced[1]! : content) };
  } catch (err) {
    return { ok: false, error: `not JSON (${(err as Error).message})` };
  }
}
