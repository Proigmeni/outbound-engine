import { createPrismaClient } from '../../src/db/client.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { scopeToClient } from '../../src/db/tenant.js';
import { testDatabaseUrl } from './env.js';

let client: PrismaClient | undefined;

export function testDb(): PrismaClient {
  client ??= createPrismaClient(testDatabaseUrl());
  return client;
}

export function scoped(clientId: string) {
  return scopeToClient(testDb(), clientId);
}

/** Empties every application table. */
export async function resetDb(): Promise<void> {
  const rows = await testDb().$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (rows.length === 0) return;
  const tables = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
  await testDb().$executeRawUnsafe(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}

export async function closeDb(): Promise<void> {
  await client?.$disconnect();
  client = undefined;
}
