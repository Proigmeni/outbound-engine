import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { SafeWebFetcher, WebFetchError, isBlockedAddress } from '../../src/adapters/web/index.js';

describe('isBlockedAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::10.0.0.1',
    'not an ip',
  ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows %s', (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );
});

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function serve(routes: Record<string, (res: import('node:http').ServerResponse) => void>): Promise<number> {
  const server = createServer((req, res) => {
    const handler = routes[req.url ?? '/'];
    if (!handler) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    handler(res);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as AddressInfo).port;
}

const html = (body: string) => (res: import('node:http').ServerResponse) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
};

/** Loopback allowed so the local test server is reachable; everything else uses the real policy. */
const allowLoopback = (ip: string) => !(ip === '127.0.0.1' || ip === '::1') && isBlockedAddress(ip);

async function failure(p: Promise<unknown>): Promise<WebFetchError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(WebFetchError);
  return err as WebFetchError;
}

describe('SafeWebFetcher with the default policy', () => {
  const fetcher = new SafeWebFetcher({ userAgent: 'TestBot/1.0', timeoutMs: 2_000 });

  it('refuses internal addresses, non-web schemes, odd ports and embedded credentials', async () => {
    for (const url of [
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://[::ffff:127.0.0.1]/',
      'file:///etc/passwd',
      'http://example.com:8080/',
      'http://user:pass@example.com/',
    ]) {
      expect((await failure(fetcher.fetch(url))).reason, url).toBe('blocked');
    }
  });

  it('refuses a hostname that resolves to a private address (checked at connect time)', async () => {
    const port = await serve({ '/': html('secret') });
    const rebinding = new SafeWebFetcher({
      userAgent: 'TestBot/1.0',
      allowAnyPort: true,
      lookup: (_host, _opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]),
    });
    expect((await failure(rebinding.fetch(`http://public-looking.example:${port}/`))).reason).toBe('blocked');
    expect((await failure(fetcher.fetch('http://localhost/'))).reason).toBe('blocked');
  });
});

describe('SafeWebFetcher behaviour', () => {
  const fetcher = new SafeWebFetcher({ userAgent: 'TestBot/1.0', timeoutMs: 1_000, isBlocked: allowLoopback, allowAnyPort: true });

  it('fetches a page with our user agent and follows redirects', async () => {
    let ua = '';
    const port = await serve({
      '/': (res) => {
        res.writeHead(301, { location: '/home' });
        res.end();
      },
      '/home': html('<title>Acme</title><p>Hello</p>'),
    });
    const server = servers.at(-1)!;
    server.prependListener('request', (req) => {
      ua = String(req.headers['user-agent']);
    });
    const page = await fetcher.fetch(`http://127.0.0.1:${port}/`);
    expect(page).toMatchObject({ status: 200, finalUrl: `http://127.0.0.1:${port}/home`, truncated: false });
    expect(page.body).toContain('Hello');
    expect(ua).toBe('TestBot/1.0');
  });

  it('fetches through a hostname: the DNS lookup hook passes public answers through', async () => {
    const port = await serve({ '/': html('<p>via hostname</p>') });
    const viaName = new SafeWebFetcher({
      userAgent: 'TestBot/1.0',
      allowAnyPort: true,
      isBlocked: allowLoopback,
      lookup: (host, _opts, cb) => (host === 'acme.test' ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }), [])),
    });
    const page = await viaName.fetch(`http://acme.test:${port}/`);
    expect(page).toMatchObject({ status: 200, finalUrl: `http://acme.test:${port}/` });
    expect(page.body).toContain('via hostname');
    expect((await failure(viaName.fetch(`http://unknown.test:${port}/`))).reason).toBe('network');
  });

  it('re-checks every redirect target', async () => {
    const port = await serve({
      '/': (res) => {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
      },
    });
    expect((await failure(fetcher.fetch(`http://127.0.0.1:${port}/`))).reason).toBe('blocked');
  });

  it('stops after too many redirects', async () => {
    const port = await serve({
      '/loop': (res) => {
        res.writeHead(302, { location: '/loop' });
        res.end();
      },
    });
    expect((await failure(fetcher.fetch(`http://127.0.0.1:${port}/loop`))).reason).toBe('too_many_redirects');
  });

  it('caps the body size', async () => {
    const port = await serve({ '/big': html('x'.repeat(50_000)) });
    const page = await fetcher.fetch(`http://127.0.0.1:${port}/big`, { maxBytes: 1_000 });
    expect(page.truncated).toBe(true);
    expect(page.body.length).toBe(1_000);
  });

  it('times out a server that never answers', async () => {
    const port = await serve({ '/slow': () => undefined });
    expect((await failure(fetcher.fetch(`http://127.0.0.1:${port}/slow`))).reason).toBe('timeout');
  });
});
