import { getDomain } from 'tldts';

/**
 * Normalisation shared by lead ingestion, suppression and dedupe. Every stored
 * email and domain goes through these, so comparisons are plain string equality.
 */

const EMAIL_RE = /^[^\s@"<>()[\],;:]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** Trimmed and lower-cased, or null when it is not a plausible address. */
export function normalizeEmail(input: string): string | null {
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return null;
  const [local] = email.split('@');
  if (!local || local.length > 64) return null;
  return email;
}

export function emailDomainOf(email: string): string {
  return email.slice(email.lastIndexOf('@') + 1);
}

/**
 * The registrable domain ("eTLD+1", via the Public Suffix List) of a host, URL or
 * email address: "https://eu.Acme.co.uk/about" → "acme.co.uk". Null for IPs,
 * single-label hosts and anything unparseable.
 */
export function registrableDomain(input: string): string | null {
  const raw = input.trim().toLowerCase();
  const host = raw.includes('@') && !raw.includes('/') ? emailDomainOf(raw) : raw;
  return getDomain(host, { allowPrivateDomains: false }) ?? null;
}

/**
 * Consumer mailbox providers. A DOMAIN suppression on one of these would block
 * every lead using that provider, so it is refused.
 */
export const FREE_MAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'proton.me',
  'protonmail.com',
  'gmx.com',
  'gmx.net',
  'mail.com',
  'yandex.com',
  'yandex.ru',
  'zoho.com',
  'fastmail.com',
  'hey.com',
]);
