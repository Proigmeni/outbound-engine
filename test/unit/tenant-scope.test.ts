import { describe, expect, it } from 'vitest';
import { TenantScopeError, applyTenantScope, scopeToClient } from '../../src/db/tenant.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

describe('applyTenantScope', () => {
  it('adds clientId to where for reads, updates and deletes', () => {
    for (const op of ['findMany', 'findFirst', 'findUnique', 'count', 'aggregate', 'groupBy', 'update', 'updateMany', 'delete', 'deleteMany']) {
      expect(applyTenantScope('Lead', op, { where: { email: 'x' } }, A).where).toEqual({ email: 'x', clientId: A });
    }
  });

  it('adds a where clause when none is given', () => {
    expect(applyTenantScope('Lead', 'findMany', undefined, A)).toEqual({ where: { clientId: A } });
  });

  it('scopes the Client model by id', () => {
    expect(applyTenantScope('Client', 'findMany', {}, A).where).toEqual({ id: A });
    expect(() => applyTenantScope('Client', 'findUnique', { where: { id: B } }, A)).toThrow(TenantScopeError);
    for (const op of ['createMany', 'createManyAndReturn', 'delete', 'deleteMany', 'upsert']) {
      expect(() => applyTenantScope('Client', op, { data: {} }, A)).toThrow(TenantScopeError);
    }
    expect(applyTenantScope('Client', 'create', { data: { name: 'x' } }, A).data).toEqual({ name: 'x', id: A });
    expect(() => applyTenantScope('Client', 'create', { data: { id: B } }, A)).toThrow(TenantScopeError);
  });

  it('fills clientId on create and createMany and refuses a different one', () => {
    expect(applyTenantScope('Lead', 'create', { data: { email: 'x' } }, A).data).toEqual({ email: 'x', clientId: A });
    expect(applyTenantScope('Lead', 'createMany', { data: [{ email: 'x' }, { email: 'y', clientId: A }] }, A).data).toEqual([
      { email: 'x', clientId: A },
      { email: 'y', clientId: A },
    ]);
    expect(() => applyTenantScope('Lead', 'create', { data: { clientId: B } }, A)).toThrow(TenantScopeError);
    expect(() => applyTenantScope('Lead', 'create', { data: { client: { connect: { id: A } } } }, A)).toThrow(TenantScopeError);
  });

  it('refuses filters on clientId other than the scope’s own id', () => {
    expect(() => applyTenantScope('Lead', 'findMany', { where: { clientId: { in: [A, B] } } }, A)).toThrow(TenantScopeError);
    expect(applyTenantScope('Lead', 'findMany', { where: { clientId: A } }, A).where).toEqual({ clientId: A });
  });

  it('refuses to move rows between clients', () => {
    expect(() => applyTenantScope('Lead', 'update', { where: { id: 'x' }, data: { clientId: B } }, A)).toThrow(TenantScopeError);
    expect(() => applyTenantScope('Lead', 'updateMany', { where: {}, data: { clientId: { set: B } } }, A)).toThrow(TenantScopeError);
    expect(() => applyTenantScope('Lead', 'upsert', { where: { id: 'x' }, create: {}, update: { clientId: B } }, A)).toThrow(TenantScopeError);
  });

  it('scopes both halves of an upsert', () => {
    const args = applyTenantScope('Lead', 'upsert', { where: { id: 'x' }, create: { email: 'x' }, update: { title: 't' } }, A);
    expect(args.where).toEqual({ id: 'x', clientId: A });
    expect(args.create).toEqual({ email: 'x', clientId: A });
  });

  it('allows only scalar columns in Client writes', () => {
    expect(applyTenantScope('Client', 'update', { where: { id: A }, data: { name: 'x', icpCriteria: { a: 1 } } }, A).data).toEqual({
      name: 'x',
      icpCriteria: { a: 1 },
    });
    for (const data of [{ leads: { connect: { id: 'x' } } }, { auditLogs: { create: {} } }, { notAColumn: 1 }]) {
      expect(() => applyTenantScope('Client', 'update', { where: { id: A }, data }, A)).toThrow(TenantScopeError);
      expect(() => applyTenantScope('Client', 'updateMany', { where: {}, data }, A)).toThrow(TenantScopeError);
    }
    expect(() => applyTenantScope('Client', 'create', { data: { domains: { create: {} } } }, A)).toThrow(TenantScopeError);
  });

  it('fails closed on operations it does not know', () => {
    expect(() => applyTenantScope('Lead', 'someFutureOperation', {}, A)).toThrow(TenantScopeError);
  });

  it('does not mutate the caller’s arguments', () => {
    const args = { where: { email: 'x' } };
    applyTenantScope('Lead', 'findMany', args, A);
    expect(args).toEqual({ where: { email: 'x' } });
  });
});

describe('scopeToClient', () => {
  it('rejects a malformed client id', () => {
    expect(() => scopeToClient({} as PrismaClient, 'not-a-uuid')).toThrow(TenantScopeError);
  });
});
