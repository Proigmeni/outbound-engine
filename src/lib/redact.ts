/**
 * Field names that may carry secrets. Shared by the logger's redaction paths and the
 * audit-log sanitiser. Matching is case-insensitive on the exact key name.
 * Add any new secret-bearing field name here.
 */
export const SECRET_KEYS = [
  'password',
  'pass',
  'smtpPassword',
  'imapPassword',
  'credentials',
  'credCiphertext',
  'credIv',
  'credAuthTag',
  'apiKey',
  'authorization',
  'webhookSecret',
  'webhookSecretEnc',
  'secret',
  'token',
] as const;

const SECRET_KEY_SET = new Set(SECRET_KEYS.map((k) => k.toLowerCase()));

export const REDACTED = '[REDACTED]';

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_SET.has(key.toLowerCase());
}
