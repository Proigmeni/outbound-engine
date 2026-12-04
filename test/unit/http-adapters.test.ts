import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmOutputError, LlmRequestError, LlmRetryableError, OpenAiCompatibleClient } from '../../src/adapters/llm/index.js';
import { MillionVerifier, VerifierConfigError } from '../../src/adapters/verification/index.js';

/** The HTTP adapters against local servers that speak the providers' wire formats. */

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

type Handler = (req: IncomingMessage, body: string, res: ServerResponse) => void;

async function serve(handler: Handler): Promise<string> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, body, res));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const completion = (content: string) => ({
  model: 'test-model-001',
  choices: [{ message: { role: 'assistant', content } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

const schema = z.object({ score: z.number().min(0).max(1), reason: z.string() });
const request = { task: 'icp-score', schema, messages: [{ role: 'user' as const, content: 'score this' }] };

describe('OpenAiCompatibleClient', () => {
  it('sends a JSON-mode request with the schema and parses a fenced reply', async () => {
    let seen: { auth?: string; body?: Record<string, unknown>; path?: string } = {};
    const base = await serve((req, body, res) => {
      seen = { auth: req.headers.authorization, body: JSON.parse(body), path: req.url };
      json(res, 200, completion('```json\n{"score": 0.8, "reason": "fits"}\n```'));
    });
    const client = new OpenAiCompatibleClient({ baseUrl: `${base}/v1/`, apiKey: 'sk-test', model: 'm' });
    const out = await client.generate(request);

    expect(out).toMatchObject({ data: { score: 0.8, reason: 'fits' }, model: 'test-model-001', usage: { inputTokens: 10, outputTokens: 5 } });
    expect(seen.path).toBe('/v1/chat/completions');
    expect(seen.auth).toBe('Bearer sk-test');
    expect(seen.body).toMatchObject({ model: 'm', response_format: { type: 'json_object' } });
    const system = (seen.body!.messages as Array<{ role: string; content: string }>).at(-1)!;
    expect(system.content).toContain('"score"');
  });

  it('omits response_format in jsonMode none', async () => {
    let body: Record<string, unknown> = {};
    const base = await serve((_req, b, res) => {
      body = JSON.parse(b);
      json(res, 200, completion('{"score": 0.1, "reason": "no"}'));
    });
    await new OpenAiCompatibleClient({ baseUrl: base, apiKey: 'k', model: 'm', jsonMode: 'none' }).generate(request);
    expect(body).not.toHaveProperty('response_format');
  });

  it('repairs one invalid reply by showing the model its error', async () => {
    const replies = ['{"score": 7, "reason": "too high"}', '{"score": 0.7, "reason": "fixed"}'];
    const bodies: Array<{ messages: Array<{ content: string }> }> = [];
    const base = await serve((_req, b, res) => {
      bodies.push(JSON.parse(b));
      json(res, 200, completion(replies.shift()!));
    });
    const out = await new OpenAiCompatibleClient({ baseUrl: base, apiKey: 'k', model: 'm' }).generate(request);
    expect(out.data.score).toBe(0.7);
    expect(out.usage.inputTokens).toBe(20);
    expect(bodies[1]!.messages.at(-1)!.content).toContain('not valid');
  });

  it('gives up after the repair attempt', async () => {
    const base = await serve((_req, _b, res) => json(res, 200, completion('not json at all')));
    await expect(new OpenAiCompatibleClient({ baseUrl: base, apiKey: 'k', model: 'm' }).generate(request)).rejects.toBeInstanceOf(LlmOutputError);
  });

  it('separates retryable (429, 5xx) from permanent (401) failures', async () => {
    const statuses = [429, 503, 401];
    const base = await serve((_req, _b, res) => json(res, statuses.shift()!, { error: { message: 'x' } }));
    const client = new OpenAiCompatibleClient({ baseUrl: base, apiKey: 'k', model: 'm' });
    await expect(client.generate(request)).rejects.toBeInstanceOf(LlmRetryableError);
    await expect(client.generate(request)).rejects.toBeInstanceOf(LlmRetryableError);
    const permanent = await client.generate(request).catch((e) => e);
    expect(permanent).toBeInstanceOf(LlmRequestError);
    expect(permanent).not.toBeInstanceOf(LlmRetryableError);
  });
});

describe('MillionVerifier', () => {
  it('maps results in input order and passes the key, email and timeout', async () => {
    const results: Record<string, string> = {
      'a@x.com': 'ok',
      'b@x.com': 'catch_all',
      'c@x.com': 'invalid',
      'd@x.com': 'disposable',
      'e@x.com': 'unknown',
      'f@x.com': 'something_new',
    };
    const seen: URLSearchParams[] = [];
    const base = await serve((req, _b, res) => {
      const params = new URL(req.url!, 'http://x').searchParams;
      seen.push(params);
      json(res, 200, { email: params.get('email'), result: results[params.get('email')!], quality: 'good', error: '' });
    });
    const verifier = new MillionVerifier({ apiKey: 'key-1', baseUrl: base, timeoutSeconds: 10, concurrency: 3 });
    const out = await verifier.verify(Object.keys(results));

    expect(out.map((r) => [r.email, r.verdict])).toEqual([
      ['a@x.com', 'VALID'],
      ['b@x.com', 'CATCH_ALL'],
      ['c@x.com', 'INVALID'],
      ['d@x.com', 'INVALID'],
      ['e@x.com', 'UNKNOWN'],
      ['f@x.com', 'UNKNOWN'],
    ]);
    expect(seen[0]!.get('api')).toBe('key-1');
    expect(seen[0]!.get('timeout')).toBe('10');
  });

  it('returns the answered addresses when some calls fail, and throws only when none succeed', async () => {
    const base = await serve((req, _b, res) => {
      const email = new URL(req.url!, 'http://x').searchParams.get('email');
      if (email === 'c@x.com' || email?.startsWith('down')) return json(res, 200, { result: '', resultcode: 4, error: 'Internal error' });
      json(res, 200, { result: 'ok', resultcode: 1, error: '' });
    });
    const verifier = new MillionVerifier({ apiKey: 'k', baseUrl: base, concurrency: 2 });
    const out = await verifier.verify(['a@x.com', 'b@x.com', 'c@x.com', 'd@x.com', 'e@x.com']);
    expect(out.map((r) => r.email)).toEqual(['a@x.com', 'b@x.com', 'd@x.com', 'e@x.com']);
    await expect(verifier.verify(['down1@x.com', 'down2@x.com'])).rejects.toThrow(/Internal error/);
  });

  it('treats an error field as a failure, and key/credit errors as configuration errors', async () => {
    // Shapes observed from MillionVerifier's demo keys: HTTP 200 with resultcode 4 and an error string.
    const errors = ['Insufficient credits', 'Apikey not found', 'temporary glitch'];
    const base = await serve((_req, _b, res) => json(res, 200, { result: '', resultcode: 4, error: errors.shift() }));
    const verifier = new MillionVerifier({ apiKey: 'k', baseUrl: base });
    await expect(verifier.verify(['a@x.com'])).rejects.toBeInstanceOf(VerifierConfigError);
    await expect(verifier.verify(['a@x.com'])).rejects.toBeInstanceOf(VerifierConfigError);
    const other = await verifier.verify(['a@x.com']).catch((e) => e);
    expect(other).not.toBeInstanceOf(VerifierConfigError);
    expect(other.message).toContain('temporary glitch');
  });

  it('fails on an HTTP error status', async () => {
    const base = await serve((_req, _b, res) => json(res, 500, {}));
    await expect(new MillionVerifier({ apiKey: 'k', baseUrl: base }).verify(['a@x.com'])).rejects.toThrow(/HTTP 500/);
  });
});
