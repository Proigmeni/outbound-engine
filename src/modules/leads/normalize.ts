import type { RawLead } from '../../adapters/lead-source/types.js';
import { FREE_MAIL_DOMAINS, emailDomainOf, normalizeEmail, registrableDomain } from '../../lib/email.js';
import { isValidTimeZone } from '../../lib/time.js';

export interface NormalizedLead {
  email: string;
  emailDomain: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  companyName: string | null;
  companyDomain: string | null;
  companyWebsite: string | null;
  linkedinUrl: string | null;
  industry: string | null;
  timezone: string | null;
  raw: unknown;
}

const text = (v: string | undefined, max = 200): string | null => {
  const s = v?.replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, max) : null;
};

function website(v: string | undefined): string | null {
  const s = v?.trim();
  if (!s) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`);
    return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.protocol}//${url.host}` : null;
  } catch {
    return null;
  }
}

/**
 * Cleans one raw lead. The company domain comes from an explicit domain, else the
 * website, else the email domain unless that is a consumer mail provider.
 */
export function normalizeLead(raw: RawLead): { lead: NormalizedLead } | { error: string } {
  const email = normalizeEmail(raw.email ?? '');
  if (!email) return { error: raw.email ? 'invalid email address' : 'missing email address' };
  const emailDomain = emailDomainOf(email);
  const companyWebsite = website(raw.companyWebsite ?? raw.companyDomain);
  const emailRegistrable = registrableDomain(emailDomain);
  const companyDomain =
    registrableDomain(raw.companyDomain ?? '') ??
    (companyWebsite ? registrableDomain(companyWebsite) : null) ??
    (emailRegistrable && !FREE_MAIL_DOMAINS.has(emailRegistrable) ? emailRegistrable : null);
  const tz = text(raw.timezone, 64);

  return {
    lead: {
      email,
      emailDomain,
      firstName: text(raw.firstName, 100),
      lastName: text(raw.lastName, 100),
      title: text(raw.title),
      companyName: text(raw.companyName),
      companyDomain,
      companyWebsite: companyWebsite ?? (companyDomain ? `https://${companyDomain}` : null),
      linkedinUrl: text(raw.linkedinUrl, 500),
      industry: text(raw.industry, 100),
      timezone: tz && isValidTimeZone(tz) ? tz : null,
      raw: raw.raw,
    },
  };
}
