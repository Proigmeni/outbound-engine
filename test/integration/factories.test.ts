import { describe, expect, it } from 'vitest';
import { testDb } from '../helpers/db.js';
import * as f from '../helpers/factories.js';

describe('factories', () => {
  it('create a consistent graph for one client', async () => {
    const db = testDb();
    const client = await f.makeClient(db);
    const mailbox = await f.makeMailbox(db, { clientId: client.id });
    const campaign = await f.makeCampaign(db, { clientId: client.id });
    await f.makeSequenceStep(db, { campaignId: campaign.id });
    const enrollment = await f.makeEnrollment(db, { clientId: client.id, campaignId: campaign.id });
    const draft = await f.makeDraft(db, { enrollmentId: enrollment.id });
    const sent = await f.makeSentEmail(db, { enrollmentId: enrollment.id, mailboxId: mailbox.id, draftId: draft.id });
    await f.makeInboundMessage(db, { mailboxId: mailbox.id, sentEmailId: sent.id, enrollmentId: enrollment.id });
    await f.makeMailboxDailyStat(db, { mailboxId: mailbox.id });
    await f.makeSuppression(db, { clientId: client.id });

    for (const model of ['domain', 'mailbox', 'campaign', 'sequenceStep', 'lead', 'campaignEnrollment', 'emailDraft', 'sentEmail', 'inboundMessage', 'mailboxDailyStat', 'suppressionEntry'] as const) {
      const rows = await (db[model] as unknown as { findMany(): Promise<Array<{ clientId: string }>> }).findMany();
      expect(rows.length, model).toBeGreaterThan(0);
      expect(rows.every((r) => r.clientId === client.id), model).toBe(true);
    }
  });

  it('seal mailbox credentials so they can be opened again', async () => {
    const mailbox = await f.makeMailbox(testDb());
    const opened = f.testSecretBox.open({
      ciphertext: mailbox.credCiphertext,
      iv: mailbox.credIv,
      authTag: mailbox.credAuthTag,
      keyVersion: mailbox.credKeyVersion,
    });
    expect(opened).toEqual(f.TEST_CREDENTIALS);
  });
});
