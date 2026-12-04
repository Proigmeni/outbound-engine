import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { AppError } from '../lib/errors.js';

export interface AppOptions {
  operatorApiKey: string;
}

/** Internal operator API. Every route except /health requires the operator key. */
export function buildApp(opts: AppOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const expected = Buffer.from(opts.operatorApiKey);

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    const given = Buffer.from(String(req.headers['x-api-key'] ?? ''));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } });
    }
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    return reply.send(err);
  });

  app.get('/health', async () => ({ status: 'ok' }));

  // Register route plugins from ./routes here, e.g.
  //   app.register(clientRoutes, { prefix: '/clients' });

  return app;
}
