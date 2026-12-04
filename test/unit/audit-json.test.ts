import { describe, expect, it } from 'vitest';
import { changedFields, toAuditJson } from '../../src/modules/audit/index.js';

describe('toAuditJson', () => {
  it('redacts secret keys at any depth, case-insensitively', () => {
    expect(
      toAuditJson({ smtpPassword: 'p', nested: { Password: 'q', list: [{ apiKey: 'k', ok: 1 }] } }),
    ).toEqual({ smtpPassword: '[REDACTED]', nested: { Password: '[REDACTED]', list: [{ apiKey: '[REDACTED]', ok: 1 }] } });
  });

  it('makes bigint, Date and binary values JSON-safe', () => {
    expect(toAuditJson({ uid: 5n, at: new Date('2026-01-01T00:00:00Z'), raw: Buffer.from('x') })).toEqual({
      uid: '5',
      at: '2026-01-01T00:00:00.000Z',
      raw: '[binary]',
    });
  });

  it('drops undefined and returns undefined for empty input', () => {
    expect(toAuditJson({ a: undefined, b: 1 })).toEqual({ b: 1 });
    expect(toAuditJson(undefined)).toBeUndefined();
    expect(toAuditJson(null)).toBeUndefined();
  });
});

describe('changedFields', () => {
  it('keeps only the fields that changed', () => {
    const at = new Date('2026-01-01');
    expect(
      changedFields(
        { status: 'ACTIVE', quota: 30, at, meta: { a: 1 } },
        { status: 'PAUSED', quota: 30, at: new Date(at), meta: { a: 1 } },
      ),
    ).toEqual({ before: { status: 'ACTIVE' }, after: { status: 'PAUSED' } });
  });

  it('can be limited to named fields', () => {
    expect(changedFields({ a: 1, b: 1 }, { a: 2, b: 2 }, ['a'])).toEqual({ before: { a: 1 }, after: { a: 2 } });
  });
});
