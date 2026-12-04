import type { DnsRecord } from '../../adapters/infra-provider/types.js';
import type { DnsResolver } from '../../adapters/dns/types.js';
import { expectedRecords } from '../../adapters/infra-provider/manual.js';
import { registrableDomain } from '../../lib/email.js';

export interface DnsCheck {
  ok: boolean;
  /** Records found that are relevant to this check. */
  found: string[];
  problem?: string;
}

export interface DnsReport {
  domain: string;
  checkedAt: string;
  /** SPF, DKIM, DMARC and MX all pass. This is the activation gate; the redirect is informational. */
  ok: boolean;
  /**
   * A lookup failed (timeout, SERVFAIL) rather than returning an answer. An
   * inconclusive report blocks activation but never pauses a live domain.
   */
  inconclusive: boolean;
  checks: { spf: DnsCheck; dkim: DnsCheck; dmarc: DnsCheck; mx: DnsCheck; redirect: DnsCheck | null };
  /** Records to add or fix, for each failing gate check. */
  missing: DnsRecord[];
}

export interface DomainDnsTarget {
  name: string;
  dkimSelector: string | null;
  redirectUrl: string | null;
}

const GOOGLE_SPF_INCLUDE = 'include:_spf.google.com';
const GOOGLE_MX = /(^|\.)(google|googlemail)\.com\.?$/i;

/**
 * Verifies a sending domain's records for Google Workspace (the only mailbox
 * provider supported in v1, see ARCHITECTURE.md § Known risks).
 */
export async function verifyDomainDns(resolver: DnsResolver, target: DomainDnsTarget, now: Date): Promise<DnsReport> {
  const domain = target.name.toLowerCase();
  const selector = target.dkimSelector ?? 'google';
  let inconclusive = false;

  const lookup = async <T>(fn: () => Promise<T>, fallback: T): Promise<{ value: T; error?: string }> => {
    try {
      return { value: await fn() };
    } catch (err) {
      inconclusive = true;
      return { value: fallback, error: `lookup failed: ${(err as Error).message}` };
    }
  };

  const [root, dkimTxt, dmarcTxt, mx] = await Promise.all([
    lookup(() => resolver.resolveTxt(domain), [] as string[]),
    lookup(() => resolver.resolveTxt(`${selector}._domainkey.${domain}`), [] as string[]),
    lookup(() => resolver.resolveTxt(`_dmarc.${domain}`), [] as string[]),
    lookup(() => resolver.resolveMx(domain), [] as Array<{ exchange: string; priority: number }>),
  ]);

  const spf = checkSpf(root.value, root.error);
  const dkim = checkDkim(dkimTxt.value, dkimTxt.error, selector);
  const dmarc = checkDmarc(dmarcTxt.value, dmarcTxt.error);
  const mxCheck = checkMx(mx.value, mx.error);
  const redirect = target.redirectUrl ? await checkRedirect(resolver, domain, target.redirectUrl) : null;

  const expected = expectedRecords({ domainName: domain }).map((r) =>
    r.host.includes('._domainkey.') ? { ...r, host: `${selector}._domainkey.${domain}` } : r,
  );
  const missing = [
    ...(spf.ok ? [] : expected.filter((r) => r.type === 'TXT' && r.host === domain)),
    ...(dkim.ok ? [] : expected.filter((r) => r.host.includes('._domainkey.'))),
    ...(dmarc.ok ? [] : expected.filter((r) => r.host.startsWith('_dmarc.'))),
    ...(mxCheck.ok ? [] : expected.filter((r) => r.type === 'MX')),
  ];

  return {
    domain,
    checkedAt: now.toISOString(),
    ok: spf.ok && dkim.ok && dmarc.ok && mxCheck.ok,
    inconclusive,
    checks: { spf, dkim, dmarc, mx: mxCheck, redirect },
    missing,
  };
}

function checkSpf(txt: string[], error?: string): DnsCheck {
  const found = txt.filter((t) => /^v=spf1(\s|$)/i.test(t.trim()));
  if (error) return { ok: false, found, problem: error };
  if (found.length === 0) return { ok: false, found, problem: 'no SPF record' };
  if (found.length > 1) return { ok: false, found, problem: 'more than one SPF record (SPF permerror)' };
  const record = found[0]!.toLowerCase();
  if (/\s\+all\b/.test(record)) return { ok: false, found, problem: 'SPF ends in +all, which authorises every sender' };
  if (!record.includes(GOOGLE_SPF_INCLUDE)) return { ok: false, found, problem: `SPF does not include ${GOOGLE_SPF_INCLUDE}` };
  return { ok: true, found };
}

function checkDkim(txt: string[], error: string | undefined, selector: string): DnsCheck {
  if (error) return { ok: false, found: txt, problem: error };
  const withKey = txt.filter((t) => /(^|;)\s*p=[A-Za-z0-9+/=]+/.test(t));
  if (withKey.length === 0) {
    return { ok: false, found: txt, problem: `no DKIM public key at ${selector}._domainkey` };
  }
  return { ok: true, found: withKey };
}

function checkDmarc(txt: string[], error?: string): DnsCheck {
  const found = txt.filter((t) => /^v=DMARC1\s*(;|$)/i.test(t.trim()));
  if (error) return { ok: false, found, problem: error };
  if (found.length === 0) return { ok: false, found, problem: 'no DMARC record' };
  if (found.length > 1) return { ok: false, found, problem: 'more than one DMARC record' };
  if (!/(^|;)\s*p=(none|quarantine|reject)\b/i.test(found[0]!)) return { ok: false, found, problem: 'DMARC record has no valid p= policy' };
  return { ok: true, found };
}

function checkMx(mx: Array<{ exchange: string; priority: number }>, error?: string): DnsCheck {
  const found = mx.map((m) => `${m.priority} ${m.exchange}`);
  if (error) return { ok: false, found, problem: error };
  if (mx.length === 0) return { ok: false, found, problem: 'no MX record' };
  if (!mx.some((m) => GOOGLE_MX.test(m.exchange))) return { ok: false, found, problem: 'MX does not point at Google Workspace' };
  return { ok: true, found };
}

async function checkRedirect(resolver: DnsResolver, domain: string, redirectUrl: string): Promise<DnsCheck> {
  const target = registrableDomain(redirectUrl);
  let lastError = 'no response';
  for (const url of [`https://${domain}/`, `http://${domain}/`]) {
    try {
      const { status, location } = await resolver.probeRedirect(url);
      const found = [`${url} → ${status}${location ? ` ${location}` : ''}`];
      if (status !== 301 && status !== 308) return { ok: false, found, problem: `expected a permanent redirect (301), got ${status}` };
      if (!location || registrableDomain(location) !== target) {
        return { ok: false, found, problem: `redirects to ${location ?? 'nowhere'}, expected ${redirectUrl}` };
      }
      return { ok: true, found };
    } catch (err) {
      lastError = (err as Error).message;
    }
  }
  return { ok: false, found: [], problem: `could not reach ${domain}: ${lastError}` };
}
