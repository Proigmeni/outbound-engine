import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeWebFetcher, WebFetchError, isBlockedAddress } from '../../src/adapters/web/index.js';

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function serve(handler: (req: import('node:http').IncomingMessage, body: string, res: import('node:http').ServerResponse) => void): Promise<number> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => handler(req, body, res));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

const allowLoopback = (ip: string) => ip !== '127.0.0.1' && isBlockedAddress(ip);

describe('SafeWebFetcher.postJson (webhook delivery)', () => {
  const poster = new SafeWebFetcher({ userAgent: 'OutboundWebhook/1.0', isBlocked: allowLoopback, allowAnyPort: true, timeoutMs: 1_000 });

  it('delivers the body and headers', async () => {
    let seen: { method?: string; type?: string; sig?: string; body?: string } = {};
    const port = await serve((req, body, res) => {
      seen = { method: req.method, type: req.headers['content-type'], sig: String(req.headers['x-outbound-signature']), body };
      res.writeHead(204);
      res.end();
    });
    const res = await poster.postJson(`http://127.0.0.1:${port}/hook`, '{"id":"e1"}', { 'x-outbound-signature': 't=1,v1=ab' });
    expect(res.status).toBe(204);
    expect(seen).toEqual({ method: 'POST', type: 'application/json', sig: 't=1,v1=ab', body: '{"id":"e1"}' });
  });

  it('does not follow redirects', async () => {
    let hits = 0;
    const port = await serve((_req, _body, res) => {
      hits++;
      res.writeHead(307, { location: '/elsewhere' });
      res.end();
    });
    expect((await poster.postJson(`http://127.0.0.1:${port}/hook`, '{}', {})).status).toBe(307);
    expect(hits).toBe(1);
  });

  it('refuses internal addresses with the default policy', async () => {
    const strict = new SafeWebFetcher({ userAgent: 'x' });
    const err = await strict.postJson('https://169.254.169.254/hook', '{}', {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WebFetchError);
    expect((err as WebFetchError).reason).toBe('blocked');
  });
});
