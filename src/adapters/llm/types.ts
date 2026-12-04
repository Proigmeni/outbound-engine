import type { ZodType } from 'zod';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LlmRequest<T> {
  /** Logical task name, used for model routing and logging: "icp-score" | "draft" | "classify-reply". */
  task: string;
  messages: LlmMessage[];
  /** The response is parsed and validated against this schema. */
  schema: ZodType<T>;
  temperature?: number;
  maxOutputTokens?: number;
}

export interface LlmResponse<T> {
  data: T;
  provider: string;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
  raw?: unknown;
}

/** Thrown for 429 / 5xx / network errors so the queue retries with backoff. */
export class LlmRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmRetryableError';
  }
}

/** Provider-agnostic: all LLM use is structured output, so one method is enough. */
export interface LlmClient {
  readonly provider: string;
  generate<T>(req: LlmRequest<T>): Promise<LlmResponse<T>>;
}
