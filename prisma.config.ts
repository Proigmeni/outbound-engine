import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Prisma 7: the datasource URL lives here, not in schema.prisma.
// The fallback matches docker-compose.yml so `prisma generate` works before .env exists.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: {
    url: process.env.DATABASE_URL ?? 'postgresql://outbound:outbound@localhost:5433/outbound',
  },
});
