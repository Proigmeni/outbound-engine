import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { env } from '../config/env.js';

let client: PrismaClient | undefined;

/**
 * Every connection's session runs in UTC. @prisma/adapter-pg parses timestamptz
 * values by replacing the offset Postgres sends with +00:00, so in any other session
 * time zone, database-generated times (`@default(now())`, `now()` in SQL) come back
 * shifted. Pinning the session avoids depending on the server's TimeZone setting.
 * Note: some transaction-mode poolers (e.g. PgBouncer) reject startup `options`;
 * behind one, set the database's TimeZone to UTC instead (ALTER DATABASE … SET TimeZone = 'UTC').
 */
export const PG_SESSION_OPTIONS = '-c TimeZone=UTC';

export function createPrismaClient(connectionString: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString, options: PG_SESSION_OPTIONS }) });
}

/** Single shared client per process. Prisma 7 connects through a driver adapter. */
export function db(): PrismaClient {
  client ??= createPrismaClient(env().DATABASE_URL);
  return client;
}

export type { PrismaClient };
