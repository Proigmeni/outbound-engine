import { z } from 'zod';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import { FREE_MAIL_DOMAINS, emailDomainOf, normalizeEmail, registrableDomain } from '../../lib/email.js';
import { NotFoundError } from '../../lib/errors.js';
import { recordAudit, type Actor } from '../audit/index.js';

export type SuppressionType = 'EMAIL' | 'DOMAIN';
export type SuppressionReason = 'CLIENT_EXCLUSION' | 'UNSUBSCRIBE' | 'NOT_INTERESTED' | 'HARD_BOUNCE' | 'MANUAL';

export const suppressionReasonSchema = z.enum(['CLIENT_EXCLUSION', 'UNSUBSCRIBE', 'NOT_INTERESTED', 'HARD_BOUNCE', 'MANUAL']);

export const addSuppressionSchema = z.object({
  /** Detected from the value when omitted: contains "@" → EMAIL, otherwise DOMAIN. */
  type: z.enum(['EMAIL', 'DOMAIN']).optional(),
  value: z.string().min(1).max(500),
  reason: suppressionReasonSchema.default('MANUAL'),
  note: z.string().max(1000).optional(),
});

export const bulkSuppressionSchema = z.object({
  values: z.array(z.string().max(500)).min(1).max(10_000),
  type: z.enum(['EMAIL', 'DOMAIN']).optional(),
  reason: suppressionReasonSchema.default('MANUAL'),
  note: z.string().max(1000).optional(),
});

export const listSuppressionsQuery = z.object({
  type: z.enum(['EMAIL', 'DOMAIN']).optional(),
  reason: suppressionReasonSchema.optional(),
  /** Prefix match on the stored (normalised) value. */
  q: z.string().trim().toLowerCase().max(254).optional(),
});

export interface SuppressionInput {
  type?: SuppressionType;
  value: string;
  note?: string;
}

export interface InvalidSuppression {
  value: string;
  error: string;
}

export interface AddSuppressionsResult {
  added: number;
  /** Already on the list, or repeated within the input. */
  skipped: number;
  invalid: InvalidSuppression[];
}

/** Normalises one value to what is stored: a lower-case email, or a registrable domain. */
export function normalizeSuppression(
  input: SuppressionInput,
): { type: SuppressionType; value: string } | { error: string } {
  const raw = input.value.trim();
  const type = input.type ?? (raw.includes('@') ? 'EMAIL' : 'DOMAIN');

  if (type === 'EMAIL') {
    const email = normalizeEmail(raw);
    return email ? { type, value: email } : { error: 'not a valid email address' };
  }

  const domain = registrableDomain(raw);
  if (!domain) return { error: 'not a valid domain' };
  if (FREE_MAIL_DOMAINS.has(domain)) {
    return { error: `${domain} is a consumer mail provider; suppress individual addresses instead` };
  }
  return { type, value: domain };
}

/**
 * Adds entries to a client's suppression list. Values are normalised, invalid ones
 * reported, and existing entries skipped (the first reason recorded wins).
 * Runs in the caller's transaction when given one.
 */
export async function addSuppressions(
  t: Tenant,
  inputs: SuppressionInput[],
  opts: { reason: SuppressionReason; sourceLeadId?: string },
  actor: Actor,
): Promise<AddSuppressionsResult> {
  const invalid: InvalidSuppression[] = [];
  const rows = new Map<string, { type: SuppressionType; value: string; note: string | null }>();
  for (const input of inputs) {
    const n = normalizeSuppression(input);
    if ('error' in n) invalid.push({ value: input.value, error: n.error });
    else rows.set(`${n.type}|${n.value}`, { ...n, note: input.note ?? null });
  }

  if (rows.size === 0) return { added: 0, skipped: 0, invalid };

  return inTenantTx(t, async ({ db, clientId }) => {
    const { count } = await db.suppressionEntry.createMany({
      data: [...rows.values()].map((r) => ({
        clientId,
        type: r.type,
        value: r.value,
        reason: opts.reason,
        note: r.note,
        sourceLeadId: opts.sourceLeadId ?? null,
      })),
      skipDuplicates: true,
    });
    const skipped = inputs.length - invalid.length - count;

    if (count > 0) {
      const sample = [...rows.values()].slice(0, 20).map((r) => `${r.type}:${r.value}`);
      await recordAudit(db, {
        actor,
        action: 'suppression.added',
        entityType: 'SuppressionEntry',
        reason: opts.reason,
        metadata: { added: count, skipped, invalid: invalid.length, sample },
      });
    }
    return { added: count, skipped, invalid };
  });
}

export async function removeSuppression(t: Tenant, id: string, actor: Actor): Promise<void> {
  await inTenantTx(t, async ({ db }) => {
    const entry = await db.suppressionEntry.findUnique({ where: { id } });
    if (!entry) throw new NotFoundError('Suppression entry');
    await db.suppressionEntry.delete({ where: { id } });
    await recordAudit(db, {
      actor,
      action: 'suppression.removed',
      entityType: 'SuppressionEntry',
      entityId: id,
      before: { type: entry.type, value: entry.value, reason: entry.reason },
    });
  });
}

export interface SuppressionMatch {
  suppressed: boolean;
  entry?: { id: string; type: SuppressionType; value: string; reason: SuppressionReason };
}

/** Is this address blocked for this client, by its own entry or its domain's? */
export async function isSuppressed(t: Tenant, email: string): Promise<SuppressionMatch> {
  const normalized = normalizeEmail(email);
  if (!normalized) return { suppressed: false };
  const domain = registrableDomain(emailDomainOf(normalized));

  const entry = await t.db.suppressionEntry.findFirst({
    where: {
      OR: [
        { type: 'EMAIL', value: normalized },
        ...(domain ? [{ type: 'DOMAIN' as const, value: domain }] : []),
      ],
    },
    // Prefer the address-level entry when both exist.
    orderBy: { type: 'asc' },
    select: { id: true, type: true, value: true, reason: true },
  });
  return entry ? { suppressed: true, entry } : { suppressed: false };
}

/**
 * Batch form for the lead pipeline: returns the subset of `emails` (normalised)
 * that are suppressed for this client. Invalid addresses are ignored.
 */
export async function findSuppressed(t: Tenant, emails: string[]): Promise<Set<string>> {
  return findSuppressedLeads(t, emails.map((email) => ({ email })));
}

/**
 * Like `findSuppressed`, but DOMAIN entries also match each lead's company
 * domain: an excluded customer's employee may write from another domain.
 */
export async function findSuppressedLeads(
  t: Tenant,
  leads: Array<{ email: string; companyDomain?: string | null }>,
): Promise<Set<string>> {
  const byDomain = new Map<string, Set<string>>();
  const normalized: string[] = [];
  const index = (domain: string | null, email: string) => {
    if (!domain) return;
    const set = byDomain.get(domain) ?? new Set<string>();
    set.add(email);
    byDomain.set(domain, set);
  };
  for (const lead of leads) {
    const n = normalizeEmail(lead.email);
    if (!n) continue;
    normalized.push(n);
    index(registrableDomain(emailDomainOf(n)), n);
    if (lead.companyDomain) index(registrableDomain(lead.companyDomain), n);
  }
  if (normalized.length === 0) return new Set();

  const hits = await t.db.suppressionEntry.findMany({
    where: {
      OR: [
        { type: 'EMAIL', value: { in: normalized } },
        { type: 'DOMAIN', value: { in: [...byDomain.keys()] } },
      ],
    },
    select: { type: true, value: true },
  });

  const out = new Set<string>();
  for (const hit of hits) {
    if (hit.type === 'EMAIL') out.add(hit.value);
    else for (const e of byDomain.get(hit.value) ?? []) out.add(e);
  }
  return out;
}
