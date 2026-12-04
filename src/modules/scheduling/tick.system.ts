import type { PrismaClient } from '../../generated/prisma/client.js';
import { scopeToClient } from '../../db/tenant.js';
import { logger } from '../../lib/logger.js';
import { isInSendWindow, localDay } from '../../lib/zoned.js';

export interface Reservation {
  clientId: string;
  enrollmentId: string;
  stepNumber: number;
  mailboxId: string;
}

export interface TickDeps {
  now: () => Date;
  /** Uniform [0, 1); injectable so tests can pin the jitter. */
  random?: () => number;
}

/** Spacing between two sends from one mailbox: 4–11 minutes, uniformly random. */
export const JITTER_MIN_MS = 4 * 60_000;
export const JITTER_MAX_MS = 11 * 60_000;

class Rollback extends Error {}

/**
 * The send tick (every minute). For each ACTIVE client and each of its ACTIVE
 * campaigns inside its send window, pairs due enrollments with free mailboxes and
 * reserves each pair atomically. Returns the reservations; the caller queues one
 * send job per reservation after this returns (never inside a transaction).
 *
 * Pairing: follow-ups only go to the mailbox that sent step 1 (threading); step 1
 * goes to the least recently used free mailbox across all the client's domains.
 * A step whose draft is not APPROVED is skipped (held) until it is.
 *
 * Safe to run concurrently: each reservation is one transaction of conditional
 * writes (mailbox pacing, daily quota, enrollment claim), so two ticks can never
 * book the same mailbox inside its jitter window, exceed its quota, or reserve
 * one enrollment twice.
 */
export async function runSendTick(db: PrismaClient, deps: TickDeps): Promise<Reservation[]> {
  const clients = await db.client.findMany({ where: { status: 'ACTIVE' }, select: { id: true, timezone: true } });
  const out: Reservation[] = [];
  for (const client of clients) {
    try {
      out.push(...(await tickClient(db, deps, client)));
    } catch (err) {
      logger.error({ err, clientId: client.id }, 'send tick failed for client');
    }
  }
  return out;
}

async function tickClient(db: PrismaClient, deps: TickDeps, client: { id: string; timezone: string }): Promise<Reservation[]> {
  const now = deps.now();
  const scoped = scopeToClient(db, client.id);

  // Pinned enrollments follow their mailbox: held while it is paused or retired, resumed when it is back.
  await scoped.campaignEnrollment.updateMany({
    where: { status: 'HELD', mailbox: { status: 'ACTIVE', domain: { status: 'ACTIVE' } } },
    data: { status: 'ACTIVE', statusReason: null },
  });
  await scoped.campaignEnrollment.updateMany({
    where: { status: 'ACTIVE', reservedAt: null, mailbox: { status: { in: ['PAUSED', 'RETIRED'] } } },
    data: { status: 'HELD', statusReason: 'sending mailbox is paused or retired' },
  });

  const campaigns = (await scoped.campaign.findMany({ where: { status: 'ACTIVE' } })).filter((c) => isInSendWindow(c, now));
  if (campaigns.length === 0) return [];

  const day = localDay(now, client.timezone);
  const mailboxes = (
    await scoped.mailbox.findMany({
      where: { status: 'ACTIVE', domain: { status: 'ACTIVE' }, OR: [{ nextAvailableAt: null }, { nextAvailableAt: { lte: now } }] },
      include: { dailyStats: { where: { day } } },
    })
  )
    .filter((m) => (m.dailyStats[0]?.sentCount ?? 0) < m.dailyQuota)
    .sort((a, b) => (a.lastSentAt?.getTime() ?? 0) - (b.lastSentAt?.getTime() ?? 0));
  if (mailboxes.length === 0) return [];

  // Campaign caps count the last 24 hours of claimed sends plus pending reservations.
  const capLeft = new Map<string, number>();
  for (const c of campaigns.filter((c) => c.dailySendCap)) {
    const [sent, reserved] = await Promise.all([
      scoped.sentEmail.count({
        where: { enrollment: { campaignId: c.id }, claimedAt: { gte: new Date(now.getTime() - 86_400_000) }, status: { not: 'FAILED' } },
      }),
      scoped.campaignEnrollment.count({ where: { campaignId: c.id, reservedAt: { not: null } } }),
    ]);
    capLeft.set(c.id, c.dailySendCap! - sent - reserved);
  }

  const free = [...mailboxes];
  const reservations: Reservation[] = [];
  // Page through due enrollments, oldest first, until every free mailbox is booked.
  // Blocked ones (draft not approved, pinned mailbox busy, campaign capped) are skipped,
  // so they can never starve newer sendable ones.
  for await (const e of dueEnrollments(scoped, now, campaigns.map((c) => c.id))) {
    if (free.length === 0) break;
    const cap = capLeft.get(e.campaignId);
    if (cap !== undefined && cap <= 0) continue;
    if (e.drafts.find((d) => d.stepNumber === e.nextStep)?.status !== 'APPROVED') continue;

    const mailbox = e.mailboxId ? free.find((m) => m.id === e.mailboxId) : free[0];
    if (!mailbox) continue;

    const jitter = JITTER_MIN_MS + Math.floor((deps.random ?? Math.random)() * (JITTER_MAX_MS - JITTER_MIN_MS));
    if (await reserve(db, client.id, e.id, mailbox.id, mailbox.dailyQuota, day, now, new Date(now.getTime() + jitter))) {
      free.splice(free.indexOf(mailbox), 1);
      if (cap !== undefined) capLeft.set(e.campaignId, cap - 1);
      reservations.push({ clientId: client.id, enrollmentId: e.id, stepNumber: e.nextStep, mailboxId: mailbox.id });
    }
  }
  return reservations;
}

const PAGE = 200;
const MAX_SCANNED = 5_000;

async function* dueEnrollments(scoped: ReturnType<typeof scopeToClient>, now: Date, campaignIds: string[]) {
  let cursor: string | undefined;
  for (let scanned = 0; scanned < MAX_SCANNED; scanned += PAGE) {
    const page = await scoped.campaignEnrollment.findMany({
      where: { status: 'ACTIVE', reservedAt: null, nextSendAt: { lte: now }, campaignId: { in: campaignIds } },
      orderBy: [{ nextSendAt: 'asc' }, { id: 'asc' }],
      take: PAGE,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: { drafts: { select: { stepNumber: true, status: true } } },
    });
    yield* page;
    if (page.length < PAGE) return;
    cursor = page.at(-1)!.id;
  }
}

/**
 * One reservation, all or nothing: push the mailbox's nextAvailableAt out by the
 * jitter (only if it is free now), take one unit of today's quota (only if any is
 * left), and claim the enrollment (only if still due and unreserved). Each step is
 * a conditional write, so concurrent ticks serialise on the rows and the loser rolls back.
 */
async function reserve(
  db: PrismaClient,
  clientId: string,
  enrollmentId: string,
  mailboxId: string,
  quota: number,
  day: Date,
  now: Date,
  nextAvailableAt: Date,
): Promise<boolean> {
  try {
    await db.$transaction(async (tx) => {
      const mailbox = await tx.$executeRaw`
        UPDATE "Mailbox" SET "nextAvailableAt" = ${nextAvailableAt}
        WHERE id = ${mailboxId}::uuid AND "clientId" = ${clientId}::uuid AND status = 'ACTIVE'
          AND ("nextAvailableAt" IS NULL OR "nextAvailableAt" <= ${now})`;
      if (mailbox !== 1) throw new Rollback();

      const stat = await tx.$queryRaw<Array<{ sentCount: number }>>`
        INSERT INTO "MailboxDailyStat" (id, "clientId", "mailboxId", day, "sentCount")
        VALUES (gen_random_uuid(), ${clientId}::uuid, ${mailboxId}::uuid, ${day}::date, 1)
        ON CONFLICT ("mailboxId", day) DO UPDATE SET "sentCount" = "MailboxDailyStat"."sentCount" + 1
        WHERE "MailboxDailyStat"."sentCount" < ${quota}
        RETURNING "sentCount"`;
      if (stat.length !== 1) throw new Rollback();

      const enrollment = await tx.$executeRaw`
        UPDATE "CampaignEnrollment" SET "reservedAt" = ${now}, "mailboxId" = ${mailboxId}::uuid
        WHERE id = ${enrollmentId}::uuid AND "clientId" = ${clientId}::uuid AND status = 'ACTIVE'
          AND "reservedAt" IS NULL AND "nextSendAt" <= ${now}
          AND ("mailboxId" IS NULL OR "mailboxId" = ${mailboxId}::uuid)`;
      if (enrollment !== 1) throw new Rollback();
    });
    return true;
  } catch (err) {
    if (err instanceof Rollback) return false;
    throw err;
  }
}
