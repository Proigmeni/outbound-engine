import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';
import { env } from '../config/env.js';

let client: PrismaClient | undefined;

/** Single shared client per process. Prisma 7 connects through a driver adapter. */
export function db(): PrismaClient {
  client ??= new PrismaClient({
    adapter: new PrismaPg({ connectionString: env().DATABASE_URL }),
  });
  return client;
}

export type { PrismaClient };
