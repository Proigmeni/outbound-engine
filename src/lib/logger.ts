import { pino } from 'pino';

/** Secrets must never reach logs. Add any new secret-bearing field name here. */
const REDACTED_KEYS = [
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
  'webhookSecretEnc',
];

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: REDACTED_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]).concat([
      'req.headers.authorization',
      'req.headers["x-api-key"]',
    ]),
    censor: '[REDACTED]',
  },
});
