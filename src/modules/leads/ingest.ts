import { randomUUID } from 'node:crypto';
import type { RawLead } from '../../adapters/lead-source/types.js';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { NotFoundError, PreconditionError } from '../../lib/errors.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { findSuppressedLeads } from '../suppression/index.js';
import { normalizeLead, type NormalizedLead } from './normalize.js';

export type LeadSource = 'CSV' | 'SCRAPER' | 'APOLLO' | 'MANUAL';

export interface ImportResult {
  importBatchId: string;
  received: number;
  inserted: number;
  /** Already a lead for this client, or repeated within the import. */
  duplicates: number;
  /** On the client's suppression list; not stored. */
  suppressed: number;
  invalid: number;
  /** First 100 rejected rows; `row` is 1-based within the import. */
  errors: Array<{ row: number; email: string | null; reason: string }>;
  /** New lead ids, for the caller to queue for verification. */
  insertedIds: string[];
}

/**
 * Normalises, de-duplicates (per client, by email) and suppression-filters raw
 * leads, then stores the survivors as NEW. Suppressed and invalid rows are
 * counted, not stored. Safe to re-run: existing leads are skipped, never updated.
 */
export async function ingestLeads(
  t: Tenant,
  batches: AsyncIterable<RawLead[]> | Iterable<RawLead[]>,
  opts: { source: LeadSource; importBatchId?: string; targetCampaignId?: string },
  actor: Actor,
): Promise<ImportResult> {
  const client = await t.db.client.findFirstOrThrow({ select: { status: true } });
  if (client.status === 'CHURNED') throw new PreconditionError('Cannot import leads for a churned client');
  if (opts.targetCampaignId) {
    const campaign = await t.db.campaign.findUnique({ where: { id: opts.targetCampaignId }, select: { status: true } });
    if (!campaign) throw new NotFoundError('Campaign');
    if (campaign.status === 'COMPLETED' || campaign.status === 'ARCHIVED') {
      throw new PreconditionError(`Cannot target a ${campaign.status} campaign`);
    }
  }

  const importBatchId = opts.importBatchId ?? randomUUID();
  const result: ImportResult = {
    importBatchId,
    received: 0,
    inserted: 0,
    duplicates: 0,
    suppressed: 0,
    invalid: 0,
    errors: [],
    insertedIds: [],
  };
  const seen = new Set<string>();

  for await (const batch of batches) {
    const candidates: NormalizedLead[] = [];
    for (const raw of batch) {
      const row = ++result.received;
      const n = normalizeLead(raw);
      if ('error' in n) {
        result.invalid++;
        if (result.errors.length < 100) result.errors.push({ row, email: raw.email || null, reason: n.error });
        continue;
      }
      if (seen.has(n.lead.email)) {
        result.duplicates++;
        continue;
      }
      seen.add(n.lead.email);
      candidates.push(n.lead);
    }

    const suppressed = await findSuppressedLeads(t, candidates);
    const keep = candidates.filter((c) => !suppressed.has(c.email));
    result.suppressed += candidates.length - keep.length;
    if (keep.length === 0) continue;

    const created = await t.db.lead.createManyAndReturn({
      data: keep.map((l) => ({
        clientId: t.clientId,
        email: l.email,
        emailDomain: l.emailDomain,
        firstName: l.firstName,
        lastName: l.lastName,
        title: l.title,
        companyName: l.companyName,
        companyDomain: l.companyDomain,
        companyWebsite: l.companyWebsite,
        linkedinUrl: l.linkedinUrl,
        industry: l.industry,
        timezone: l.timezone,
        source: opts.source,
        importBatchId,
        targetCampaignId: opts.targetCampaignId ?? null,
        status: 'NEW' as const,
        ...(l.raw !== undefined ? { rawPayload: l.raw as Prisma.InputJsonValue } : {}),
      })),
      skipDuplicates: true,
      select: { id: true },
    });
    result.inserted += created.length;
    result.duplicates += keep.length - created.length;
    result.insertedIds.push(...created.map((c) => c.id));
  }

  const { insertedIds: _ids, ...summary } = result;
  await inTenantTx(t, async ({ db }) => {
    await recordAudit(db, {
      actor,
      action: 'leads.imported',
      entityType: 'Lead',
      reason: opts.source,
      metadata: { ...summary, errors: summary.errors.slice(0, 10) },
    });
  });
  return result;
}
