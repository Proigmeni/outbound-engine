import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SecretBox } from '../../src/lib/crypto.js';

const creds = { smtpPassword: 'smtp-secret', imapPassword: 'imap-secret' };

describe('SecretBox', () => {
  it('round-trips a value without leaking plaintext', () => {
    const box = new SecretBox(new Map([[1, randomBytes(32)]]), 1);
    const sealed = box.seal(creds);
    expect(JSON.stringify(sealed)).not.toContain('smtp-secret');
    expect(box.open(sealed)).toEqual(creds);
  });

  it('uses a fresh IV for every encryption', () => {
    const box = new SecretBox(new Map([[1, randomBytes(32)]]), 1);
    expect(box.seal(creds).iv).not.toEqual(box.seal(creds).iv);
  });

  it('rejects tampered ciphertext', () => {
    const box = new SecretBox(new Map([[1, randomBytes(32)]]), 1);
    const sealed = box.seal(creds);
    const bytes = Buffer.from(sealed.ciphertext, 'base64');
    bytes[0] = bytes[0]! ^ 0xff;
    expect(() => box.open({ ...sealed, ciphertext: bytes.toString('base64') })).toThrow();
  });

  it('still opens old secrets after key rotation', () => {
    const v1 = randomBytes(32);
    const sealed = new SecretBox(new Map([[1, v1]]), 1).seal(creds);
    const rotated = new SecretBox(new Map([[1, v1], [2, randomBytes(32)]]), 2);
    expect(rotated.open(sealed)).toEqual(creds);
    expect(rotated.seal(creds).keyVersion).toBe(2);
  });
});
