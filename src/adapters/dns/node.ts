import { Resolver } from 'node:dns/promises';
import type { DnsResolver } from './types.js';

const NOT_FOUND = new Set(['ENODATA', 'ENOTFOUND', 'NXDOMAIN']);

/** node:dns against public resolvers, so results do not depend on the host's DNS setup. */
export class NodeDnsResolver implements DnsResolver {
  private readonly resolver: Resolver;

  constructor(servers: string[] = ['1.1.1.1', '8.8.8.8']) {
    this.resolver = new Resolver({ timeout: 5_000, tries: 2 });
    this.resolver.setServers(servers);
  }

  async resolveTxt(hostname: string): Promise<string[]> {
    try {
      return (await this.resolver.resolveTxt(hostname)).map((chunks) => chunks.join(''));
    } catch (err) {
      if (NOT_FOUND.has((err as NodeJS.ErrnoException).code ?? '')) return [];
      throw err;
    }
  }

  async resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>> {
    try {
      return await this.resolver.resolveMx(hostname);
    } catch (err) {
      if (NOT_FOUND.has((err as NodeJS.ErrnoException).code ?? '')) return [];
      throw err;
    }
  }

  async probeRedirect(url: string): Promise<{ status: number; location?: string }> {
    const res = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(8_000) });
    await res.body?.cancel();
    const location = res.headers.get('location');
    return { status: res.status, ...(location ? { location } : {}) };
  }
}
