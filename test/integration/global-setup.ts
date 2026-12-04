import { execFileSync } from 'node:child_process';
import pg from 'pg';
import { testDatabaseUrl } from '../helpers/env.js';

/** Creates the test database if needed and applies all migrations, once per run. */
export default async function setup(): Promise<void> {
  const url = new URL(testDatabaseUrl());
  const name = url.pathname.slice(1);
  const admin = new URL(url);
  admin.pathname = '/postgres';

  const conn = new pg.Client({ connectionString: admin.toString() });
  try {
    await conn.connect();
  } catch (err) {
    throw new Error(
      `Cannot reach the test Postgres at ${url.host} (${(err as Error).message}). ` +
        'Start it with `npm run db:up`, or set TEST_DATABASE_URL.',
    );
  }
  try {
    const exists = await conn.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount === 0) await conn.query(`CREATE DATABASE "${name}"`);
  } finally {
    await conn.end();
  }

  execFileSync('node_modules/.bin/prisma', ['migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() },
    stdio: 'pipe',
  });
}
