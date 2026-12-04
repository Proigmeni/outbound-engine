import { describe, expect, it } from 'vitest';
import { TenantScopeError } from '../../src/db/tenant.js';
import { scoped, testDb } from '../helpers/db.js';
import { makeCampaign, makeClient, makeDomain, makeEnrollment, makeLead, makeMailbox } from '../helpers/factories.js';

async function twoTenants() {
  const db = testDb();
  const a = await makeClient(db);
  const b = await makeClient(db);
  const domainA = await makeDomain(db, { clientId: a.id });
  const domainB = await makeDomain(db, { clientId: b.id });
  const leadA = await makeLead(db, { clientId: a.id });
  const leadB = await makeLead(db, { clientId: b.id });
  return { a, b, domainA, domainB, leadA, leadB };
}

describe('tenant scope: client B cannot read client A', () => {
  it('lists only its own rows', async () => {
    const { b, domainB, leadB } = await twoTenants();
    const asB = scoped(b.id);
    expect((await asB.domain.findMany()).map((d) => d.id)).toEqual([domainB.id]);
    expect((await asB.lead.findMany()).map((l) => l.id)).toEqual([leadB.id]);
  });

  it('cannot fetch another client’s row by id', async () => {
    const { b, domainA, leadA } = await twoTenants();
    const asB = scoped(b.id);
    expect(await asB.domain.findUnique({ where: { id: domainA.id } })).toBeNull();
    expect(await asB.lead.findFirst({ where: { email: leadA.email } })).toBeNull();
    await expect(asB.lead.findUniqueOrThrow({ where: { id: leadA.id } })).rejects.toThrow();
  });

  it('cannot fetch another client’s row through a compound unique key', async () => {
    const { a, b, leadA } = await twoTenants();
    const asB = scoped(b.id);
    const found = await asB.lead.findUnique({ where: { clientId_email: { clientId: a.id, email: leadA.email } } });
    expect(found).toBeNull();
  });

  it('scopes counts, aggregates and groupBy', async () => {
    const { b } = await twoTenants();
    const asB = scoped(b.id);
    expect(await asB.lead.count()).toBe(1);
    expect((await asB.lead.aggregate({ _count: { _all: true } }))._count._all).toBe(1);
    const groups = await asB.lead.groupBy({ by: ['clientId'], _count: { _all: true } });
    expect(groups).toEqual([{ clientId: b.id, _count: { _all: 1 } }]);
  });

  it('sees only its own Client row', async () => {
    const { a, b } = await twoTenants();
    const asB = scoped(b.id);
    // On Client the id is the scope key, so naming another client's id is a scope violation.
    await expect(asB.client.findUnique({ where: { id: a.id } })).rejects.toThrow(TenantScopeError);
    expect(await asB.client.findFirst({ where: { slug: a.slug } })).toBeNull();
    expect((await asB.client.findMany()).map((c) => c.id)).toEqual([b.id]);
  });

  it('refuses an explicit clientId for another client', async () => {
    const { a, b } = await twoTenants();
    const asB = scoped(b.id);
    await expect(asB.lead.findMany({ where: { clientId: a.id } })).rejects.toThrow(TenantScopeError);
  });
});

describe('tenant scope: client B cannot write client A', () => {
  it('cannot update or delete another client’s row', async () => {
    const { b, leadA } = await twoTenants();
    const asB = scoped(b.id);
    await expect(asB.lead.update({ where: { id: leadA.id }, data: { title: 'hacked' } })).rejects.toMatchObject({ code: 'P2025' });
    await expect(asB.lead.delete({ where: { id: leadA.id } })).rejects.toMatchObject({ code: 'P2025' });
    expect((await asB.lead.updateMany({ where: { id: leadA.id }, data: { title: 'hacked' } })).count).toBe(0);
    expect((await asB.lead.deleteMany({ where: { id: leadA.id } })).count).toBe(0);

    const untouched = await testDb().lead.findUniqueOrThrow({ where: { id: leadA.id } });
    expect(untouched.title).toBe('Head of Sales');
  });

  it('cannot update or delete another client’s Client row', async () => {
    const { a, b } = await twoTenants();
    const asB = scoped(b.id);
    await expect(asB.client.update({ where: { id: a.id }, data: { name: 'hacked' } })).rejects.toThrow(TenantScopeError);
    expect((await asB.client.updateMany({ where: { slug: a.slug }, data: { name: 'hacked' } })).count).toBe(0);
    expect((await testDb().client.findUniqueOrThrow({ where: { id: a.id } })).name).not.toBe('hacked');
    await expect(asB.client.delete({ where: { id: b.id } })).rejects.toThrow(TenantScopeError);
    await expect(
      asB.client.create({ data: { id: a.id, name: 'x', slug: 'x', offer: 'x', icpCriteria: {}, senderPersona: {} } }),
    ).rejects.toThrow(TenantScopeError);
    // A scope may only create its own client row, which already exists here.
    await expect(
      asB.client.create({ data: { name: 'x', slug: 'x', offer: 'x', icpCriteria: {}, senderPersona: {} } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('creates rows under its own client and refuses another clientId', async () => {
    const { a, b } = await twoTenants();
    const asB = scoped(b.id);
    const created = await asB.suppressionEntry.create({
      data: { type: 'EMAIL', value: 'x@example.org', reason: 'MANUAL' } as never,
    });
    expect(created.clientId).toBe(b.id);

    await expect(
      asB.suppressionEntry.create({ data: { clientId: a.id, type: 'EMAIL', value: 'y@example.org', reason: 'MANUAL' } }),
    ).rejects.toThrow(TenantScopeError);
    await expect(
      asB.suppressionEntry.createMany({
        data: [
          { clientId: b.id, type: 'EMAIL', value: 'ok@example.org', reason: 'MANUAL' },
          { clientId: a.id, type: 'EMAIL', value: 'bad@example.org', reason: 'MANUAL' },
        ],
      }),
    ).rejects.toThrow(TenantScopeError);
    expect(await testDb().suppressionEntry.count({ where: { clientId: a.id } })).toBe(0);
  });

  it('cannot move its own row to another client', async () => {
    const { a, b, leadB } = await twoTenants();
    const asB = scoped(b.id);
    await expect(asB.lead.update({ where: { id: leadB.id }, data: { clientId: a.id } })).rejects.toThrow(TenantScopeError);
    await expect(asB.lead.update({ where: { id: leadB.id }, data: { clientId: { set: a.id } } })).rejects.toThrow(TenantScopeError);
  });

  it('scopes upsert: an id from another client creates under its own client, never updates', async () => {
    const { b, leadA } = await twoTenants();
    const asB = scoped(b.id);
    const row = await asB.lead.upsert({
      where: { id: leadA.id },
      update: { title: 'hacked' },
      create: { email: 'new@example.net', emailDomain: 'example.net', source: 'MANUAL' } as never,
    });
    expect(row.clientId).toBe(b.id);
    expect((await testDb().lead.findUniqueOrThrow({ where: { id: leadA.id } })).title).toBe('Head of Sales');
  });

  it('the database rejects a cross-tenant link even outside the scope helper', async () => {
    const db = testDb();
    const { b, domainA } = await twoTenants();
    await expect(makeMailbox(db, { clientId: b.id, domainId: domainA.id })).resolves.toMatchObject({ clientId: domainA.clientId });
    // Factory follows the domain; a hand-written insert with a mismatched clientId must fail:
    await expect(
      db.mailbox.create({
        data: {
          clientId: b.id,
          domainId: domainA.id,
          email: 'x@cross.example.com',
          displayName: 'x',
          provider: 'GOOGLE_WORKSPACE',
          smtpHost: 'h',
          smtpPort: 465,
          imapHost: 'h',
          username: 'x',
          credCiphertext: 'x',
          credIv: 'x',
          credAuthTag: 'x',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });

  it('a nested connect to another client’s row is rejected by the database', async () => {
    const db = testDb();
    const { a, b } = await twoTenants();
    const campaignB = await makeCampaign(db, { clientId: b.id });
    const enrollmentA = await makeEnrollment(db, { clientId: a.id });
    await expect(
      scoped(b.id).campaign.update({
        where: { id: campaignB.id },
        data: { enrollments: { connect: { id: enrollmentA.id } } },
      }),
    ).rejects.toThrow();
    expect((await db.campaignEnrollment.findUniqueOrThrow({ where: { id: enrollmentA.id } })).campaignId).not.toBe(campaignB.id);
  });
});

describe('tenant scope: rows can never move between clients', () => {
  it('refuses relation writes through the Client model, so B cannot pull in A’s rows', async () => {
    const db = testDb();
    const { a, b, leadA } = await twoTenants();
    const campaignA = await makeCampaign(db, { clientId: a.id });
    const asB = scoped(b.id);

    for (const data of [
      { leads: { connect: { id: leadA.id } } },
      { campaigns: { connect: { id: campaignA.id } } },
      { leads: { create: { email: 'x@y.com', emailDomain: 'y.com', source: 'MANUAL' } } },
      { auditLogs: { connect: { id: '00000000-0000-4000-8000-000000000000' } } },
    ]) {
      await expect(asB.client.update({ where: { id: b.id }, data: data as never })).rejects.toThrow(TenantScopeError);
    }
    expect((await db.lead.findUniqueOrThrow({ where: { id: leadA.id } })).clientId).toBe(a.id);
    expect((await db.campaign.findUniqueOrThrow({ where: { id: campaignA.id } })).clientId).toBe(a.id);
  });

  it('the database refuses to change clientId even through the unscoped client', async () => {
    const db = testDb();
    const { b, leadA } = await twoTenants();
    await expect(db.lead.update({ where: { id: leadA.id }, data: { clientId: b.id } })).rejects.toThrow(/tenant violation/);
    await expect(db.client.update({ where: { id: b.id }, data: { leads: { connect: { id: leadA.id } } } })).rejects.toThrow(/tenant violation/);
    await expect(
      db.client.update({ where: { id: b.id }, data: { id: '33333333-3333-4333-8333-333333333333' } }),
    ).rejects.toThrow(/tenant violation/);
    expect((await db.lead.findUniqueOrThrow({ where: { id: leadA.id } })).clientId).not.toBe(b.id);
  });

  it('still allows ordinary updates that leave clientId alone', async () => {
    const { b, leadB } = await twoTenants();
    await expect(scoped(b.id).lead.update({ where: { id: leadB.id }, data: { clientId: b.id, title: 'CRO' } })).resolves.toMatchObject({ title: 'CRO' });
  });
});

describe('tenant scope inside transactions', () => {
  it('keeps the scope in an interactive transaction', async () => {
    const { b, leadA, leadB } = await twoTenants();
    const ids = await scoped(b.id).$transaction(async (tx) => {
      expect(await tx.lead.findUnique({ where: { id: leadA.id } })).toBeNull();
      return (await tx.lead.findMany()).map((l) => l.id);
    });
    expect(ids).toEqual([leadB.id]);
  });
});
