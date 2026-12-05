import type { PrismaClient } from '../../generated/prisma/client.js';

/**
 * Mailboxes to poll: ACTIVE and PAUSED (replies keep arriving after a pause), except
 * those paused because the login was rejected: retrying a bad password every 2
 * minutes helps nobody. Rotating the credentials resets that.
 */
export async function listPollableMailboxes(db: PrismaClient): Promise<Array<{ clientId: string; mailboxId: string }>> {
  const rows = await db.mailbox.findMany({
    where: { OR: [{ status: 'ACTIVE' }, { status: 'PAUSED', pauseReason: { not: 'AUTH_FAILURE' } }] },
    select: { id: true, clientId: true },
  });
  return rows.map((r) => ({ clientId: r.clientId, mailboxId: r.id }));
}
