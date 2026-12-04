import type { DnsResolver } from './types.js';

/** Static DNS: set records per name; anything unset resolves to nothing. */
export class MockDnsResolver implements DnsResolver {
  readonly txt = new Map<string, string[]>();
  readonly mx = new Map<string, Array<{ exchange: string; priority: number }>>();
  readonly redirects = new Map<string, { status: number; location?: string }>();
  /** Answer for MX lookups of names with no explicit entry (null = no records). */
  mxFallback: Array<{ exchange: string; priority: number }> | null = null;

  async resolveTxt(hostname: string): Promise<string[]> {
    return this.txt.get(hostname.toLowerCase()) ?? [];
  }

  async resolveMx(hostname: string): Promise<Array<{ exchange: string; priority: number }>> {
    return this.mx.get(hostname.toLowerCase()) ?? this.mxFallback ?? [];
  }

  async probeRedirect(url: string): Promise<{ status: number; location?: string }> {
    const r = this.redirects.get(url);
    if (!r) throw new Error(`connect ECONNREFUSED ${url}`);
    return r;
  }

  /** A fully valid Google Workspace setup for `domain`. */
  configureGoogle(domain: string, opts: { selector?: string; redirectTo?: string } = {}): void {
    const d = domain.toLowerCase();
    this.txt.set(d, ['v=spf1 include:_spf.google.com ~all', 'google-site-verification=abc']);
    this.txt.set(`${opts.selector ?? 'google'}._domainkey.${d}`, ['v=DKIM1; k=rsa; p=MIIBIjANBgkqh']);
    this.txt.set(`_dmarc.${d}`, ['v=DMARC1; p=none; rua=mailto:dmarc@' + d]);
    this.mx.set(d, [{ exchange: 'smtp.google.com', priority: 1 }]);
    if (opts.redirectTo) this.redirects.set(`https://${d}/`, { status: 301, location: opts.redirectTo });
  }
}
