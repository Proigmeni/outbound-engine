import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { db } from './client.js';

/**
 * Tenant scoping.
 *
 * `forClient(clientId)` returns a Prisma client whose every model operation is
 * restricted to one client:
 *   - reads, updates, deletes, counts and aggregates get `clientId` added to `where`;
 *   - creates get `clientId` filled in;
 *   - an explicit `clientId` for a different client throws TenantScopeError;
 *   - an update that tries to change `clientId` throws;
 *   - on the `Client` model the scope is `id`: a scope can create only its own client row
 *     (the id is filled in) and can never delete or bulk-create clients.
 *
 * Unknown operations fail closed.
 *
 * Nested relation writes are not rewritten. They are safe because:
 *   - writes on the `Client` model may only set its scalar columns, so its plain
 *     clientId relations (leads, campaigns, ...) can never be used to connect or
 *     create rows through it;
 *   - every other relation between tenant tables is a composite (id, clientId)
 *     foreign key, so the database rejects a link to another client's row;
 *   - a trigger on every tenant table makes clientId immutable (migration
 *     20261204010000_tenant_rows_immutable), so no path can move a row between clients.
 *
 * Not covered: `$queryRaw` / `$executeRaw`. Raw SQL must filter by clientId itself
 * and belongs only in `*.system.ts` files (see CLAUDE.md).
 */
export class TenantScopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TenantScopeError';
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const WHERE_OPS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
  'update',
  'updateMany',
  'updateManyAndReturn',
  'delete',
  'deleteMany',
]);
const UPDATE_OPS = new Set(['update', 'updateMany', 'updateManyAndReturn']);
const CREATE_OPS = new Set(['create', 'createMany', 'createManyAndReturn']);

type Args = Record<string, unknown>;

/** Columns a tenant scope may write on the Client model: scalars only, never relations. */
const CLIENT_WRITABLE = new Set<string>(Object.values(Prisma.ClientScalarFieldEnum));

/** Exported for unit tests; use `forClient` / `scopeToClient` in application code. */
export function applyTenantScope(model: string, operation: string, args: unknown, clientId: string): Args {
  const isClient = model === 'Client';
  const key = isClient ? 'id' : 'clientId';
  const scoped: Args = { ...((args ?? {}) as Args) };

  if (isClient && operation !== 'create' && (CREATE_OPS.has(operation) || operation === 'delete' || operation === 'deleteMany' || operation === 'upsert')) {
    throw new TenantScopeError(`Client.${operation} is not allowed through a tenant scope; use the unscoped admin path`);
  }

  if (isClient) {
    for (const data of [scoped.data, scoped.create, scoped.update]) checkClientColumns(data);
  }

  if (WHERE_OPS.has(operation)) {
    scoped.where = scopeWhere(model, scoped.where, key, clientId);
    if (UPDATE_OPS.has(operation)) checkData(model, scoped.data, key, clientId);
    return scoped;
  }

  if (CREATE_OPS.has(operation)) {
    scoped.data = Array.isArray(scoped.data)
      ? scoped.data.map((row) => fillData(model, row, key, clientId))
      : fillData(model, scoped.data, key, clientId);
    return scoped;
  }

  if (operation === 'upsert') {
    scoped.where = scopeWhere(model, scoped.where, key, clientId);
    scoped.create = fillData(model, scoped.create, key, clientId);
    checkData(model, scoped.update, key, clientId);
    return scoped;
  }

  throw new TenantScopeError(`Operation ${model}.${operation} is not supported through a tenant scope`);
}

function scopeWhere(model: string, where: unknown, key: string, clientId: string): Args {
  const w: Args = { ...((where ?? {}) as Args) };
  const given = w[key];
  if (given !== undefined && given !== clientId) {
    throw new TenantScopeError(`${model} query names ${key}=${describe(given)} outside the tenant scope`);
  }
  w[key] = clientId;
  return w;
}

function fillData(model: string, data: unknown, key: string, clientId: string): Args {
  const d: Args = { ...((data ?? {}) as Args) };
  if ('client' in d) {
    throw new TenantScopeError(`${model} create through a tenant scope must use the scalar clientId, not a client relation`);
  }
  const given = d[key];
  if (given !== undefined && given !== clientId) {
    throw new TenantScopeError(`${model} create names ${key}=${describe(given)} outside the tenant scope`);
  }
  d[key] = clientId;
  return d;
}

function checkData(model: string, data: unknown, key: string, clientId: string): void {
  const d = (data ?? {}) as Args;
  if ('client' in d) {
    throw new TenantScopeError(`${model} update through a tenant scope cannot change the client relation`);
  }
  const given = d[key];
  if (given === undefined) return;
  const value = typeof given === 'object' && given !== null && 'set' in given ? (given as Args).set : given;
  if (value !== clientId) {
    throw new TenantScopeError(`${model} update cannot move a row to ${key}=${describe(value)}`);
  }
}

function checkClientColumns(data: unknown): void {
  if (data === undefined || data === null) return;
  for (const row of Array.isArray(data) ? data : [data]) {
    for (const field of Object.keys(row as Args)) {
      if (!CLIENT_WRITABLE.has(field)) {
        throw new TenantScopeError(`Client.${field} cannot be written through a tenant scope (only scalar columns can)`);
      }
    }
  }
}

function describe(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export function scopeToClient(base: PrismaClient, clientId: string) {
  if (!UUID_RE.test(clientId)) throw new TenantScopeError(`Invalid clientId: ${clientId}`);
  return base.$extends({
    name: 'tenant-scope',
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          return query(applyTenantScope(model, operation, args, clientId) as typeof args);
        },
      },
    },
  });
}

export type TenantDb = ReturnType<typeof scopeToClient>;

/** The client handed to a `TenantDb.$transaction` callback. A TenantDb is assignable to it. */
export type TenantTx = Parameters<Parameters<TenantDb['$transaction']>[0]>[0];

/**
 * What module functions take: a scoped client plus the id it is scoped to.
 * `db` may be a root TenantDb or a transaction; use `inTenantTx` to get a transaction.
 */
export interface Tenant {
  db: TenantTx;
  clientId: string;
}

/** A tenant-scoped client over the process-wide Prisma client. */
export function forClient(clientId: string): TenantDb {
  return scopeToClient(db(), clientId);
}

export function tenantFor(clientId: string): Tenant {
  return { db: forClient(clientId), clientId };
}

/**
 * Runs `fn` in a transaction: a new one when `t.db` is a root client, or the
 * caller's existing one when `t.db` is already a transaction client.
 */
export async function inTenantTx<T>(t: Tenant, fn: (tx: Tenant) => Promise<T>): Promise<T> {
  if ('$connect' in t.db) {
    return (t.db as unknown as TenantDb).$transaction((tx) => fn({ db: tx, clientId: t.clientId }));
  }
  return fn(t);
}
