import type { PrismaClient } from '../../generated/prisma/client.js';
import { scopeToClient, type Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import { logger } from '../../lib/logger.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { checkDomainDns } from './domains.js';

const SYSTEM: Actor = { type: 'SYSTEM', id: 'maintenance' };

const tenant = (db: PrismaClient, clientId: string): Tenant => ({ db: scopeToClient(db, clientId), clientId });

/** WARMING mailboxes whose warmup has ended, on ACTIVE domains, become ACTIVE. */
export async function promoteWarmedMailboxes(db: PrismaClient, deps: Pick<Deps, 'now'>): Promise<number> {
  const now = deps.now();
  const due = await db.mailbox.findMany({
    where: { status: 'WARMING', warmupEndsAt: { lte: now }, domain: { status: 'ACTIVE' } },
    select: { id: true, clientId: true },
  });

  let promoted = 0;
  for (const m of due) {
    await tenant(db, m.clientId).db.$transaction(async (tx) => {
      // Conditional update: a concurrent pause wins.
      const res = await tx.mailbox.updateMany({
        where: { id: m.id, status: 'WARMING', warmupEndsAt: { lte: now } },
        data: { status: 'ACTIVE', activatedAt: now },
      });
      if (res.count === 0) return;
      promoted++;
      await recordAudit(tx, { actor: SYSTEM, action: 'mailbox.warmup_completed', entityType: 'Mailbox', entityId: m.id, after: { status: 'ACTIVE' } });
    });
  }
  return promoted;
}

/**
 * Re-verifies DNS on live domains. A domain whose records broke is paused
 * (DNS_FAILURE) and the operator alerted; one paused for DNS_FAILURE whose records
 * are fixed is resumed. Inconclusive lookups (resolver outage) change nothing.
 */
export async function recheckDomains(
  db: PrismaClient,
  deps: Pick<Deps, 'resolver' | 'now' | 'notifier'>,
): Promise<{ checked: number; paused: number; resumed: number }> {
  const domains = await db.domain.findMany({
    where: { OR: [{ status: 'ACTIVE' }, { status: 'PAUSED', pauseReason: 'DNS_FAILURE' }] },
    select: { id: true, clientId: true, name: true, status: true },
  });

  const result = { checked: 0, paused: 0, resumed: 0 };
  for (const d of domains) {
    const t = tenant(db, d.clientId);
    let report;
    try {
      ({ report } = await checkDomainDns(t, deps, d.id));
    } catch (err) {
      logger.warn({ err, domainId: d.id }, 'dns recheck failed');
      continue;
    }
    result.checked++;
    if (report.inconclusive) continue;

    const to = d.status === 'ACTIVE' && !report.ok ? 'PAUSED' : d.status === 'PAUSED' && report.ok ? 'ACTIVE' : null;
    if (!to) continue;

    await t.db.$transaction(async (tx) => {
      await tx.domain.update({
        where: { id: d.id },
        data: to === 'PAUSED' ? { status: 'PAUSED', pauseReason: 'DNS_FAILURE' } : { status: 'ACTIVE', pauseReason: null },
      });
      await recordAudit(tx, {
        actor: SYSTEM,
        action: to === 'PAUSED' ? 'domain.paused' : 'domain.resumed',
        entityType: 'Domain',
        entityId: d.id,
        reason: to === 'PAUSED' ? 'DNS_FAILURE' : 'DNS records fixed',
        metadata: { missing: report.missing.map((r) => `${r.type} ${r.host}`) },
      });
    });

    if (to === 'PAUSED') result.paused++;
    else result.resumed++;
    await deps.notifier.notify({
      severity: to === 'PAUSED' ? 'critical' : 'info',
      action: to === 'PAUSED' ? 'domain.paused' : 'domain.resumed',
      clientId: d.clientId,
      title: to === 'PAUSED' ? `Domain ${d.name} paused: DNS records broke` : `Domain ${d.name} resumed: DNS records fixed`,
      ...(to === 'PAUSED' ? { detail: report.missing.map((r) => `${r.type} ${r.host} → ${r.value}`).join('\n') } : {}),
    });
  }
  return result;
}
