import type { ZodType } from 'zod';
import { ValidationError } from '../lib/errors.js';

export type RequestPart = 'body' | 'query' | 'params';

export interface FieldIssue {
  path: string;
  message: string;
}

/**
 * Validates one part of a request against a Zod schema. On failure throws a
 * ValidationError (HTTP 400) whose details list every failing field.
 */
export function parse<T>(schema: ZodType<T>, value: unknown, part: RequestPart = 'body'): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issues: FieldIssue[] = result.error.issues.map((issue) => ({
    path: [part, ...issue.path.map(String)].join('.'),
    message: issue.message,
  }));
  throw new ValidationError(`Invalid request ${part}`, { issues });
}
