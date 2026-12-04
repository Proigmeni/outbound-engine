import { describe, expect, it } from 'vitest';
import { recordAudit } from '../../src/modules/audit/index.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeClient, makeMailbox } from '../helpers/factories.js';

describe('recordAudit', () => {
  it('writes inside a tenant-scoped transaction with clientId filled in', async () => {
    const client = await makeClient(testDb());
    const mailbox = await makeMailbox(testDb(), { clientId: client.id });

    await scoped(client.id).$transaction(async (tx) => {
      const before = await tx.mailbox.findUniqueOrThrow({ where: { id: mailbox.id } });
      const after = await tx.mailbox.update({ where: { id: mailbox.id }, data: { status: 'PAUSED', pauseReason: 'MANUAL' } });
      await recordAudit(tx, {
        actor: { type: 'OPERATOR', id: 'sam' },
        action: 'mailbox.paused',
        entityType: 'Mailbox',
        entityId: mailbox.id,
        reason: 'manual pause',
        before: { status: before.status, credCiphertext: before.credCiphertext },
        after: { status: after.status, imapCursors: { INBOX: { lastUid: 42n } } },
      });
    });

    const [row] = await testDb().auditLog.findMany();
    expect(row).toMatchObject({
      clientId: client.id,
      actorType: 'OPERATOR',
      actorId: 'sam',
      action: 'mailbox.paused',
      entityId: mailbox.id,
      before: { status: 'PENDING', credCiphertext: '[REDACTED]' },
      after: { status: 'PAUSED', imapCursors: { INBOX: { lastUid: '42' } } },
    });
  });

  it('rolls back with the transaction it belongs to', async () => {
    const client = await makeClient(testDb());
    await expect(
      scoped(client.id).$transaction(async (tx) => {
        await recordAudit(tx, { actor: { type: 'SYSTEM', id: 'test' }, action: 'client.updated', entityType: 'Client' });
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await testDb().auditLog.count()).toBe(0);
  });

  it('accepts a system-wide entry without a client on a base transaction', async () => {
    await testDb().$transaction(async (tx) => {
      await recordAudit(tx, { actor: { type: 'SYSTEM', id: 'maintenance' }, action: 'system.started', entityType: 'System' });
    });
    expect(await testDb().auditLog.findFirst()).toMatchObject({ clientId: null, action: 'system.started' });
  });

  it('refuses a root client, so audit rows cannot be written outside the change’s transaction', async () => {
    const client = await makeClient(testDb());
    await expect(
      recordAudit(scoped(client.id), { actor: { type: 'SYSTEM' }, action: 'client.updated', entityType: 'Client' }),
    ).rejects.toThrow(/transaction/);
    await expect(
      recordAudit(testDb(), { actor: { type: 'SYSTEM' }, action: 'client.updated', entityType: 'Client' }),
    ).rejects.toThrow(/transaction/);
  });
});
