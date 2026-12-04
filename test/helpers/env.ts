/**
 * Integration tests use their own database, which is truncated before every test.
 * Default matches docker-compose.yml; override with TEST_DATABASE_URL.
 */
export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL ?? 'postgresql://outbound:outbound@localhost:5433/outbound_test';
  const name = new URL(url).pathname.slice(1);
  if (!/^[a-z0-9_]+_test$/.test(name)) {
    throw new Error(`Refusing to use "${name}" as the test database: its name must end in _test (it is truncated)`);
  }
  return url;
}
