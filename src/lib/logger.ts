import { pino } from 'pino';
import { REDACTED, SECRET_KEYS } from './redact.js';

/** Secrets must never reach logs. The key list lives in ./redact.ts. */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: SECRET_KEYS.flatMap((k) => [k, `*.${k}`, `*.*.${k}`]).concat([
      'req.headers.authorization',
      'req.headers["x-api-key"]',
    ]),
    censor: REDACTED,
  },
});

export type Logger = typeof logger;
