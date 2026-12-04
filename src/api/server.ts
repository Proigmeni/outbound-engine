import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { buildApp } from './app.js';

const app = buildApp({ operatorApiKey: env().OPERATOR_API_KEY });

app
  .listen({ port: env().API_PORT, host: '0.0.0.0' })
  .then((address) => logger.info({ address }, 'operator API listening'))
  .catch((err) => {
    logger.fatal({ err }, 'API failed to start');
    process.exit(1);
  });
