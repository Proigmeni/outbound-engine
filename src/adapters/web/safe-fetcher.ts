import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import { Agent, request } from 'undici';
import { isBlockedAddress } from './ip-policy.js';
import { WebFetchError, type FetchOptions, type FetchedPage, type WebFetcher, type WebhookPoster } from './types.js';

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;
type LookupFn = (hostname: string, options: LookupOptions, callback: LookupCallback) => void;

export interface SafeWebFetcherOptions {
  userAgent: string;
  timeoutMs?: number;
  maxRedirects?: number;
  defaultMaxBytes?: number;
  /** Test hooks: replace the address policy or the DNS lookup, or allow any port. */
  isBlocked?: (address: string) => boolean;
  lookup?: LookupFn;
  allowAnyPort?: boolean;
}

const ALLOWED_PORTS = new Set(['', '80', '443']);

/**
 * Fetches public web pages for lead research without being usable for SSRF:
 *   - only http/https on ports 80/443;
 *   - IP-literal hosts are checked directly;
 *   - hostnames are checked inside the socket's DNS lookup, so the address that is
 *     vetted is the address connected to (no DNS-rebinding window), on every
 *     redirect hop;
 *   - redirects are followed by hand (max 3), bodies are capped, everything times out.
 */
export class SafeWebFetcher implements WebFetcher, WebhookPoster {
  readonly userAgent: string;
  private readonly agent: Agent;
  private readonly isBlocked: (address: string) => boolean;

  constructor(private readonly opts: SafeWebFetcherOptions) {
    this.userAgent = opts.userAgent;
    this.isBlocked = opts.isBlocked ?? isBlockedAddress;
    const baseLookup: LookupFn = opts.lookup ?? (dnsLookup as unknown as LookupFn);
    const isBlocked = this.isBlocked;

    const safeLookup = (hostname: string, options: LookupOptions, callback: LookupCallback) => {
      baseLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return callback(err, []);
        const list = (addresses as LookupAddress[]) ?? [];
        const bad = list.find((a) => isBlocked(a.address));
        if (bad || list.length === 0) {
          const e = new WebFetchError(`${hostname} resolves to a non-public address`, 'blocked') as unknown as NodeJS.ErrnoException;
          return callback(e, []);
        }
        if (options.all) return callback(null, list);
        return callback(null, list[0]!.address, list[0]!.family);
      });
    };

    this.agent = new Agent({
      connect: { lookup: safeLookup as never, timeout: opts.timeoutMs ?? 10_000 },
      headersTimeout: opts.timeoutMs ?? 10_000,
      bodyTimeout: opts.timeoutMs ?? 10_000,
    });
  }

  async fetch(url: string, opts: FetchOptions = {}): Promise<FetchedPage> {
    const maxBytes = opts.maxBytes ?? this.opts.defaultMaxBytes ?? 1_000_000;
    let current = this.check(url);

    for (let hop = 0; hop <= (this.opts.maxRedirects ?? 3); hop++) {
      let res;
      try {
        res = await request(current, {
          method: 'GET',
          dispatcher: this.agent,
          // undici does not decompress: ask for an uncompressed body.
          headers: { 'user-agent': this.userAgent, accept: 'text/html,text/plain;q=0.9,*/*;q=0.5', 'accept-encoding': 'identity' },
          signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
        });
      } catch (err) {
        throw toFetchError(err, current);
      }

      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        await res.body.dump();
        const location = Array.isArray(res.headers.location) ? res.headers.location[0]! : res.headers.location;
        current = this.check(new URL(location, current).toString());
        continue;
      }

      const contentType = String(res.headers['content-type'] ?? '');
      const { text, truncated } = await readCapped(res.body, maxBytes, contentType);
      return { url, finalUrl: current.toString(), status: res.statusCode, contentType, body: text, truncated };
    }
    throw new WebFetchError(`Too many redirects from ${url}`, 'too_many_redirects');
  }

  /**
   * Webhook delivery: same SSRF rules, redirects are not followed (a 3xx is
   * reported as the status), the response body is discarded.
   */
  async postJson(url: string, body: string, headers: Record<string, string>): Promise<{ status: number }> {
    const target = this.check(url);
    try {
      const res = await request(target, {
        method: 'POST',
        dispatcher: this.agent,
        headers: { 'user-agent': this.userAgent, 'content-type': 'application/json', ...headers },
        body,
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 10_000),
      });
      await res.body.dump();
      return { status: res.statusCode };
    } catch (err) {
      throw toFetchError(err, target);
    }
  }

  private check(raw: string): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new WebFetchError(`Invalid URL: ${raw}`, 'invalid_url');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new WebFetchError(`Unsupported scheme: ${url.protocol}`, 'blocked');
    if (url.username || url.password) throw new WebFetchError('URLs with credentials are not fetched', 'blocked');
    if (!this.opts.allowAnyPort && !ALLOWED_PORTS.has(url.port)) throw new WebFetchError(`Port ${url.port} is not allowed`, 'blocked');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && this.isBlocked(host)) throw new WebFetchError(`${host} is not a public address`, 'blocked');
    return url;
  }
}

async function readCapped(
  body: AsyncIterable<Buffer> & { destroy(): void },
  maxBytes: number,
  contentType: string,
): Promise<{ text: string; truncated: boolean }> {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  for await (const chunk of body) {
    const room = maxBytes - size;
    if (chunk.length >= room) {
      chunks.push(chunk.subarray(0, room));
      truncated = true;
      body.destroy();
      break;
    }
    chunks.push(chunk);
    size += chunk.length;
  }
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  let decoder: TextDecoder;
  try {
    decoder = new TextDecoder(charset);
  } catch {
    decoder = new TextDecoder('utf-8');
  }
  return { text: decoder.decode(Buffer.concat(chunks)), truncated };
}

function toFetchError(err: unknown, url: URL): WebFetchError {
  if (err instanceof WebFetchError) return err;
  const e = err as { cause?: unknown; name?: string; code?: string; message?: string };
  if (e.cause instanceof WebFetchError) return e.cause;
  if (e.name === 'TimeoutError' || e.name === 'AbortError' || /TIMEOUT/i.test(e.code ?? '')) {
    return new WebFetchError(`Timed out fetching ${url.host}`, 'timeout');
  }
  return new WebFetchError(`Could not fetch ${url.host}: ${e.message ?? String(err)}`, 'network');
}
