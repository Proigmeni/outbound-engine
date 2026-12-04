import type { LlmClient, LlmRequest, LlmResponse } from './types.js';

type Handler = (req: LlmRequest<unknown>) => unknown | Promise<unknown>;

/**
 * Scripted LLM. Register a handler per task; its return value is validated
 * against the request schema exactly as a real reply would be.
 */
export class MockLlmClient implements LlmClient {
  readonly provider = 'mock';
  readonly calls: Array<LlmRequest<unknown>> = [];
  private readonly handlers = new Map<string, Handler>();

  on(task: string, handler: Handler): this {
    this.handlers.set(task, handler);
    return this;
  }

  async generate<T>(req: LlmRequest<T>): Promise<LlmResponse<T>> {
    this.calls.push(req as LlmRequest<unknown>);
    const handler = this.handlers.get(req.task);
    if (!handler) throw new Error(`MockLlmClient: no handler for task "${req.task}"`);
    const data = req.schema.parse(await handler(req as LlmRequest<unknown>));
    return { data, provider: 'mock', model: 'mock-1', usage: { inputTokens: 0, outputTokens: 0 } };
  }
}
