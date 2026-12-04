import { ZodError } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { AppError } from '../lib/errors.js';

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export interface HttpError {
  statusCode: number;
  body: ErrorBody;
  /** true for 5xx: the original error must be logged, its message is not sent. */
  unexpected: boolean;
}

/**
 * Maps any thrown value to an HTTP response. Messages of unexpected errors never
 * reach the client: they may contain SQL, hostnames or credentials.
 */
export function toHttpError(err: unknown): HttpError {
  if (err instanceof AppError) {
    return reply(err.statusCode, err.code, err.message, err.details, err.statusCode >= 500);
  }

  if (err instanceof ZodError) {
    const issues = err.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));
    return reply(400, 'VALIDATION', 'Invalid request', { issues });
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case 'P2002':
        return reply(409, 'CONFLICT', 'A record with these values already exists', uniqueTarget(err));
      case 'P2025':
        return reply(404, 'NOT_FOUND', 'Record not found');
      case 'P2003':
        return reply(409, 'INVALID_REFERENCE', 'A referenced record does not exist or belongs to another client');
    }
  }

  // Fastify's own client errors (bad JSON, wrong content type, body too large).
  const status = (err as { statusCode?: unknown })?.statusCode;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    return reply(status, 'BAD_REQUEST', (err as Error).message);
  }

  return reply(500, 'INTERNAL', 'Internal server error', undefined, true);
}

function reply(statusCode: number, code: string, message: string, details?: unknown, unexpected = false): HttpError {
  return {
    statusCode,
    unexpected,
    body: { error: { code, message, ...(details !== undefined ? { details } : {}) } },
  };
}

function uniqueTarget(err: Prisma.PrismaClientKnownRequestError): { fields: string[] } | undefined {
  const meta = err.meta as Record<string, unknown> | undefined;
  const target = meta?.target ?? (meta?.driverAdapterError as { cause?: { constraint?: { fields?: unknown } } } | undefined)?.cause?.constraint?.fields;
  return Array.isArray(target) ? { fields: target.map(String) } : undefined;
}
