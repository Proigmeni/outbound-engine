import type { PrismaClient } from '../../generated/prisma/client.js';
import { scopeToClient } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import type { Actor } from '../audit/index.js';
import { pauseMailbox } from '../infra/mailboxes.js';

export interface BreakerOptions {
  windowDays: number;
  /** Pause above this bounce rate (0.04 = 4%). */
  threshold: number;
  /** Do not judge a mailbox on fewer sends than this in the window. */
  minSample: number;
}

export const DEFAULT_BREAKER: BreakerOptions = { windowDays: 7, threshold: 0.04, minSample: 50 };

const BREAKER: Actor = { type: 'SYSTEM', id: 'bounce-breaker' };

export interface BreakerResult {
  checked: number;
  paused: Array<{ mailboxId: string; rate: number; sent: number; bounced: number }>;
}

/**
 * The circuit breaker (every 15 minutes): an ACTIVE mailbox whose hard-bounce rate
 * over the last `windowDays` exceeds `threshold`, with at least `minSample` sends,
 * is paused (BOUNCE_RATE) and the operator alerted. Its pinned threads are then
 * HELD by the send tick, and new step 1 sends go to the client's other mailboxes.
 * Only days after the mailbox's latest activation count, so a resumed mailbox is
 * not re-tripped by the stats that paused it.
 */
export async function evaluateBounceRates(
  db: PrismaClient,
  deps: Pick<Deps, 'now' | 'notifier'>,
  opts: BreakerOptions = DEFAULT_BREAKER,
): Promise<BreakerResult> {
  const now = deps.now();
  const since = new Date(now.getTime() - opts.windowDays * 86_400_000);
  const sinceDay = new Date(`${since.toISOString().slice(0, 10)}T00:00:00.000Z`);
  const mailboxes = await db.mailbox.findMany({ where: { status: 'ACTIVE' }, select: { id: true, clientId: true, email: true, activatedAt: true } });

  const result: BreakerResult = { checked: mailboxes.length, paused: [] };
  for (const m of mailboxes) {
    // Judge only what happened after the latest activation: a mailbox resumed after a
    // pause starts clean instead of being re-tripped by the stats that paused it.
    const activationDay = m.activatedAt ? new Date(`${m.activatedAt.toISOString().slice(0, 10)}T00:00:00.000Z`) : null;
    const agg = await db.mailboxDailyStat.aggregate({
      where: { mailboxId: m.id, day: activationDay && activationDay >= sinceDay ? { gt: activationDay } : { gte: sinceDay } },
      _sum: { sentCount: true, bounceCount: true },
    });
    const sent = agg._sum.sentCount ?? 0;
    const bounced = agg._sum.bounceCount ?? 0;
    if (sent < opts.minSample) continue;
    const rate = bounced / sent;
    if (rate <= opts.threshold) continue;

    const detail = `${bounced} bounces in ${sent} sends over ${opts.windowDays} days (${(rate * 100).toFixed(1)}%, limit ${(opts.threshold * 100).toFixed(0)}%)`;
    const paused = await pauseMailbox({ db: scopeToClient(db, m.clientId), clientId: m.clientId }, m.id, 'BOUNCE_RATE', BREAKER, detail, now);
    if (!paused) continue;
    result.paused.push({ mailboxId: m.id, rate, sent, bounced });
    await deps.notifier
      .notify({ severity: 'critical', action: 'mailbox.paused', clientId: m.clientId, title: `Mailbox ${m.email} paused: bounce rate too high`, detail })
      .catch(() => undefined);
  }
  return result;
}
