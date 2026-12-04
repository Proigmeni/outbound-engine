import { describe, expect, it } from 'vitest';
import { MockDnsResolver } from '../../src/adapters/dns/index.js';
import { verifyDomainDns } from '../../src/modules/dns/index.js';

const NOW = new Date('2026-03-02T00:00:00Z');
const target = (o: Partial<{ name: string; dkimSelector: string | null; redirectUrl: string | null }> = {}) => ({
  name: 'tryacme.com',
  dkimSelector: null,
  redirectUrl: null,
  ...o,
});

function google(o: { selector?: string; redirectTo?: string } = {}) {
  const r = new MockDnsResolver();
  r.configureGoogle('tryacme.com', o);
  return r;
}

describe('verifyDomainDns', () => {
  it('passes a correct Google Workspace setup', async () => {
    const report = await verifyDomainDns(google(), target(), NOW);
    expect(report).toMatchObject({ ok: true, inconclusive: false, missing: [] });
    expect(report.checks.redirect).toBeNull();
  });

  it('lists every missing record when nothing is set', async () => {
    const report = await verifyDomainDns(new MockDnsResolver(), target(), NOW);
    expect(report.ok).toBe(false);
    expect(report.missing.map((r) => `${r.type} ${r.host}`)).toEqual([
      'TXT tryacme.com',
      'TXT google._domainkey.tryacme.com',
      'TXT _dmarc.tryacme.com',
      'MX tryacme.com',
    ]);
  });

  it('flags SPF problems', async () => {
    const r = google();
    r.txt.set('tryacme.com', ['v=spf1 include:_spf.google.com ~all', 'v=spf1 include:sendgrid.net ~all']);
    expect((await verifyDomainDns(r, target(), NOW)).checks.spf.problem).toContain('more than one');
    r.txt.set('tryacme.com', ['v=spf1 include:sendgrid.net ~all']);
    expect((await verifyDomainDns(r, target(), NOW)).checks.spf.problem).toContain('_spf.google.com');
    r.txt.set('tryacme.com', ['v=spf1 include:_spf.google.com +all']);
    expect((await verifyDomainDns(r, target(), NOW)).checks.spf.problem).toContain('+all');
  });

  it('uses the configured DKIM selector', async () => {
    const r = google({ selector: 's2026' });
    expect((await verifyDomainDns(r, target(), NOW)).checks.dkim.ok).toBe(false);
    const report = await verifyDomainDns(r, target({ dkimSelector: 's2026' }), NOW);
    expect(report.checks.dkim.ok).toBe(true);
  });

  it('rejects a DKIM record with an empty (revoked) key and a DMARC record without a policy', async () => {
    const r = google();
    r.txt.set('google._domainkey.tryacme.com', ['v=DKIM1; k=rsa; p=']);
    r.txt.set('_dmarc.tryacme.com', ['v=DMARC1; rua=mailto:x@tryacme.com']);
    const report = await verifyDomainDns(r, target(), NOW);
    expect([report.checks.dkim.ok, report.checks.dmarc.ok]).toEqual([false, false]);
  });

  it('requires MX at Google', async () => {
    const r = google();
    r.mx.set('tryacme.com', [{ exchange: 'mx.zoho.com', priority: 10 }]);
    expect((await verifyDomainDns(r, target(), NOW)).checks.mx.problem).toContain('Google');
    r.mx.set('tryacme.com', [{ exchange: 'ASPMX.L.GOOGLE.COM', priority: 1 }]);
    expect((await verifyDomainDns(r, target(), NOW)).checks.mx.ok).toBe(true);
  });

  it('marks the report inconclusive when a lookup errors', async () => {
    const r = google();
    r.resolveTxt = async () => {
      throw new Error('queryTxt ESERVFAIL');
    };
    const report = await verifyDomainDns(r, target(), NOW);
    expect(report).toMatchObject({ ok: false, inconclusive: true });
    expect(report.checks.spf.problem).toContain('lookup failed');
  });

  it('checks the 301 redirect without gating on it', async () => {
    const ok = await verifyDomainDns(google({ redirectTo: 'https://www.acme.com/' }), target({ redirectUrl: 'https://acme.com' }), NOW);
    expect(ok.checks.redirect?.ok).toBe(true);

    const r = google();
    r.redirects.set('https://tryacme.com/', { status: 302, location: 'https://acme.com/' });
    const temp = await verifyDomainDns(r, target({ redirectUrl: 'https://acme.com' }), NOW);
    expect(temp.checks.redirect).toMatchObject({ ok: false, problem: expect.stringContaining('302') });
    expect(temp.ok).toBe(true);

    const none = await verifyDomainDns(google(), target({ redirectUrl: 'https://acme.com' }), NOW);
    expect(none.checks.redirect?.problem).toContain('could not reach');
  });
});
