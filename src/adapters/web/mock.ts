import { WebFetchError, type FetchOptions, type FetchedPage, type WebFetcher } from './types.js';

/** Serves canned pages by exact URL. Unknown paths on a configured site are 404; other hosts are unreachable. */
export class MockWebFetcher implements WebFetcher {
  readonly userAgent = 'OutboundResearchBot/1.0';
  readonly pages = new Map<string, { status?: number; body: string; contentType?: string }>();
  readonly requested: string[] = [];
  private readonly origins = new Set<string>();

  async fetch(url: string, _opts?: FetchOptions): Promise<FetchedPage> {
    this.requested.push(url);
    const page = this.pages.get(url) ?? (this.origins.has(new URL(url).origin) ? { status: 404, body: 'not found' } : undefined);
    if (!page) throw new WebFetchError(`connect ECONNREFUSED ${url}`, 'network');
    return {
      url,
      finalUrl: url,
      status: page.status ?? 200,
      contentType: page.contentType ?? 'text/html; charset=utf-8',
      body: page.body,
      truncated: false,
    };
  }

  reset(): void {
    this.pages.clear();
    this.origins.clear();
    this.requested.length = 0;
  }

  site(origin: string, pages: Record<string, string>, robots = ''): void {
    this.origins.add(origin);
    this.pages.set(`${origin}/robots.txt`, robots ? { body: robots, contentType: 'text/plain' } : { status: 404, body: '' });
    for (const [path, html] of Object.entries(pages)) this.pages.set(`${origin}${path}`, { body: html });
  }
}

/** Records webhook deliveries; answers with `status` (default 200). */
export class MockWebhookPoster {
  readonly posts: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
  status = 200;
  async postJson(url: string, body: string, headers: Record<string, string>): Promise<{ status: number }> {
    this.posts.push({ url, body, headers });
    return { status: this.status };
  }
}
