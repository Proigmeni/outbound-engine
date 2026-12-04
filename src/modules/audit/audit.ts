import type { Prisma } from '../../generated/prisma/client.js';
import { REDACTED, isSecretKey } from '../../lib/redact.js';

export type ActorType = 'OPERATOR' | 'SYSTEM';

export interface Actor {
  type: ActorType;
  /** Operator label or API key id; worker/module name for SYSTEM. */
  id?: string;
}

export interface AuditEntry {
  actor: Actor;
  /** Dotted verb: "mailbox.paused", "draft.approved", "lead.suppressed". */
  action: string;
  entityType: string;
  entityId?: string;
  /** Required on a base (system) transaction; filled in automatically on a tenant-scoped one. */
  clientId?: string;
  reason?: string;
  before?: unknown;
  after?: unknown;
  metadata?: unknown;
}

/**
 * Anything with an auditLog delegate that is NOT a root client. Both a plain
 * Prisma transaction client and a tenant-scoped one satisfy it.
 */
export interface AuditWriter {
  auditLog: { create(args: { data: Prisma.AuditLogUncheckedCreateInput }): PromiseLike<unknown> };
}

const ACTION_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const MAX_DEPTH = 8;

/**
 * Writes one append-only audit row. Must be called with the caller's transaction
 * client so the audit row commits or rolls back together with the change it records.
 */
export async function recordAudit(tx: AuditWriter, entry: AuditEntry): Promise<void> {
  // A root client (scoped or not) has $connect; a transaction client does not.
  // ($transaction is not a usable marker: Prisma 7 exposes it on transaction clients too.)
  if ('$connect' in tx) {
    throw new Error('recordAudit must be called with a transaction client, inside the transaction that makes the change');
  }
  if (!ACTION_RE.test(entry.action)) {
    throw new Error(`Invalid audit action "${entry.action}": use a dotted lower-case verb like "mailbox.paused"`);
  }

  await tx.auditLog.create({
    data: {
      ...(entry.clientId !== undefined ? { clientId: entry.clientId } : {}),
      actorType: entry.actor.type,
      actorId: entry.actor.id ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      reason: entry.reason ?? null,
      before: toAuditJson(entry.before),
      after: toAuditJson(entry.after),
      metadata: toAuditJson(entry.metadata),
    },
  });
}

/**
 * Returns only the fields whose values differ between two snapshots, for the
 * before/after columns. Pass `fields` to restrict the comparison.
 */
export function changedFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  fields?: readonly string[],
): { before: Record<string, unknown>; after: Record<string, unknown> } {
  const keys = fields ?? [...new Set([...Object.keys(before), ...Object.keys(after)])];
  const b: Record<string, unknown> = {};
  const a: Record<string, unknown> = {};
  for (const key of keys) {
    if (!sameValue(before[key], after[key])) {
      b[key] = before[key];
      a[key] = after[key];
    }
  }
  return { before: b, after: a };
}

function sameValue(x: unknown, y: unknown): boolean {
  if (x instanceof Date && y instanceof Date) return x.getTime() === y.getTime();
  if (typeof x === 'object' && x !== null && typeof y === 'object' && y !== null) {
    return JSON.stringify(toJsonValue(x, 0)) === JSON.stringify(toJsonValue(y, 0));
  }
  return x === y;
}

/** Sanitises a value for a Json column: redacts secrets, stringifies bigint/Date/binary. */
export function toAuditJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  return toJsonValue(value, 0) as Prisma.InputJsonValue;
}

function toJsonValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return '[binary]';
  if (typeof value !== 'object') return typeof value === 'function' ? undefined : value;
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => toJsonValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    out[k] = isSecretKey(k) ? REDACTED : toJsonValue(v, depth + 1);
  }
  return out;
}
