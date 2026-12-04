import { describe, expect, it } from 'vitest';
import { normalizeEmail, registrableDomain } from '../../src/lib/email.js';
import { normalizeSuppression } from '../../src/modules/suppression/index.js';

describe('normalizeEmail', () => {
  it('trims and lower-cases', () => {
    expect(normalizeEmail('  Jane.Doe@Acme.COM ')).toBe('jane.doe@acme.com');
  });

  it('rejects implausible addresses', () => {
    for (const bad of ['', 'jane', 'jane@', '@acme.com', 'jane@acme', 'ja ne@acme.com', 'jane@-acme.com', `${'a'.repeat(65)}@acme.com`]) {
      expect(normalizeEmail(bad), bad).toBeNull();
    }
  });
});

describe('registrableDomain', () => {
  it('reduces hosts, URLs and emails to eTLD+1', () => {
    expect(registrableDomain('eu.mail.acme.co.uk')).toBe('acme.co.uk');
    expect(registrableDomain('https://www.Acme.com/about')).toBe('acme.com');
    expect(registrableDomain('jane@sales.acme.com')).toBe('acme.com');
  });

  it('returns null for IPs and bare labels', () => {
    expect(registrableDomain('10.0.0.1')).toBeNull();
    expect(registrableDomain('localhost')).toBeNull();
  });
});

describe('normalizeSuppression', () => {
  it('detects the type from the value', () => {
    expect(normalizeSuppression({ value: 'Jane@Acme.com' })).toEqual({ type: 'EMAIL', value: 'jane@acme.com' });
    expect(normalizeSuppression({ value: 'https://www.acme.com' })).toEqual({ type: 'DOMAIN', value: 'acme.com' });
  });

  it('turns an email given as a DOMAIN into its registrable domain', () => {
    expect(normalizeSuppression({ type: 'DOMAIN', value: 'jane@eu.acme.com' })).toEqual({ type: 'DOMAIN', value: 'acme.com' });
  });

  it('refuses consumer mail providers as domains', () => {
    expect(normalizeSuppression({ value: 'gmail.com' })).toMatchObject({ error: expect.stringContaining('consumer mail provider') });
    expect(normalizeSuppression({ value: 'someone@gmail.com' })).toEqual({ type: 'EMAIL', value: 'someone@gmail.com' });
  });

  it('reports invalid values', () => {
    expect(normalizeSuppression({ type: 'EMAIL', value: 'nope' })).toEqual({ error: 'not a valid email address' });
    expect(normalizeSuppression({ type: 'DOMAIN', value: 'localhost' })).toEqual({ error: 'not a valid domain' });
  });
});
