import type { Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { findSuppressedLeads } from '../suppression/index.js';

export interface VerifyOutcome {
  verified: string[];
  invalid: number;
  suppressed: number;
  /** No longer NEW (already processed by another job). */
  skipped: number;
  /** The verifier gave no answer; these stay NEW and should be retried. */
  unanswered: string[];
}

/**
 * Lead pipeline stage 2, for leads that are still NEW:
 *   1. re-check suppression (the list may have changed since import);
 *   2. local MX check per domain: no MX → INVALID; a lookup error defers to the verifier;
 *   3. the bulk verifier. Only VALID becomes VERIFIED; INVALID, CATCH_ALL, RISKY and
 *      UNKNOWN are all dropped (status INVALID, verdict kept in verificationStatus).
 * Every write is conditional on status NEW, so overlapping jobs cannot double-process.
 * The Lead_progress_requires_valid_email constraint backs this up in the database.
 */
export async function verifyLeads(
  t: Tenant,
  deps: Pick<Deps, 'verifier' | 'resolver' | 'now'>,
  leadIds: string[],
): Promise<VerifyOutcome> {
  const leads = await t.db.lead.findMany({
    where: { id: { in: leadIds }, status: 'NEW' },
    select: { id: true, email: true, emailDomain: true, companyDomain: true },
  });
  const outcome: VerifyOutcome = { verified: [], invalid: 0, suppressed: 0, skipped: leadIds.length - leads.length, unanswered: [] };
  const now = deps.now();

  const settle = async (id: string, data: Prisma.LeadUncheckedUpdateManyInput) =>
    (await t.db.lead.updateMany({ where: { id, status: 'NEW' }, data })).count === 1;

  const suppressed = await findSuppressedLeads(t, leads);
  for (const lead of leads.filter((l) => suppressed.has(l.email))) {
    if (await settle(lead.id, { status: 'SUPPRESSED', statusReason: 'on the suppression list' })) outcome.suppressed++;
  }
  const remaining = leads.filter((l) => !suppressed.has(l.email));

  const mx = new Map<string, 'none' | 'ok' | 'unknown'>();
  await Promise.all(
    [...new Set(remaining.map((l) => l.emailDomain))].map(async (domain) => {
      try {
        mx.set(domain, (await deps.resolver.resolveMx(domain)).length > 0 ? 'ok' : 'none');
      } catch {
        mx.set(domain, 'unknown');
      }
    }),
  );

  const toVerify: typeof remaining = [];
  for (const lead of remaining) {
    if (mx.get(lead.emailDomain) !== 'none') {
      toVerify.push(lead);
      continue;
    }
    const done = await settle(lead.id, {
      status: 'INVALID',
      statusReason: `no MX record for ${lead.emailDomain}`,
      verificationStatus: 'INVALID',
      verificationProvider: 'local',
      verifiedAt: now,
    });
    if (done) outcome.invalid++;
  }

  for (let i = 0; i < toVerify.length; i += deps.verifier.maxBatchSize) {
    const chunk = toVerify.slice(i, i + deps.verifier.maxBatchSize);
    const results = new Map((await deps.verifier.verify(chunk.map((l) => l.email))).map((r) => [r.email, r]));
    for (const lead of chunk) {
      const r = results.get(lead.email);
      if (!r) {
        outcome.unanswered.push(lead.id);
        continue;
      }
      const verdict = r.verdict;
      const ok = verdict === 'VALID';
      const done = await settle(lead.id, {
        status: ok ? 'VERIFIED' : 'INVALID',
        statusReason: ok ? null : `verifier: ${verdict}`,
        verificationStatus: verdict,
        verificationProvider: deps.verifier.provider,
        verifiedAt: now,
        ...(r.raw !== undefined ? { verificationPayload: r.raw as Prisma.InputJsonValue } : {}),
      });
      if (!done) continue;
      if (ok) outcome.verified.push(lead.id);
      else outcome.invalid++;
    }
  }
  return outcome;
}
