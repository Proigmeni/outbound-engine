import { env } from '../config/env.js';
import { db } from '../db/client.js';
import { depsFromEnv } from '../deps.js';
import { logger } from '../lib/logger.js';
import { buildApp } from './app.js';
import { routes, tenantRoutes } from './routes/index.js';

async function main(): Promise<void> {
  const app = await buildApp({ operatorApiKey: env().OPERATOR_API_KEY, prisma: db(), deps: depsFromEnv(), routes, tenantRoutes });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down API');
    await app.close();
    await db().$disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: env().API_PORT, host: '0.0.0.0' });
}

main().catch((err) => {
  logger.fatal({ err }, 'API failed to start');
  process.exit(1);
});
