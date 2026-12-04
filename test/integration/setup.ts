import { afterAll, beforeEach } from 'vitest';
import { closeDb, resetDb } from '../helpers/db.js';

beforeEach(async () => {
  await resetDb();
});

afterAll(async () => {
  await closeDb();
});
