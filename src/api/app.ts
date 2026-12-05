import { timingSafeEqual } from 'node:crypto';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyPluginAsync } from 'fastify';
import type { Deps } from '../deps.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { logger as defaultLogger, type Logger } from '../lib/logger.js';
import { actorFromRequest } from './context.js';
import { toHttpError } from './errors.js';
import { registerTenantRoutes } from './tenant.js';
import './context.js';

/** Tenant routes get external dependencies but never the unscoped Prisma client. */
export interface TenantRouteOptions {
  deps: Deps;
}

/** Admin routes get the unscoped client explicitly. */
export interface AdminRouteOptions extends TenantRouteOptions {
  prisma: PrismaClient;
}

export interface AppOptions {
  operatorApiKey: string;
  prisma: PrismaClient;
  deps: Deps;
  logger?: Logger;
  /** Route plugins for unscoped admin routes (e.g. creating and listing clients). */
  routes?: FastifyPluginAsync<AdminRouteOptions>[];
  /** Route plugins mounted under /clients/:clientId with a tenant-scoped db. */
  tenantRoutes?: FastifyPluginAsync<TenantRouteOptions>[];
}

/** Internal operator API. Every route except /health requires the operator key. */
export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const log = opts.logger ?? defaultLogger;
  const app = Fastify({ loggerInstance: log as FastifyBaseLogger });
  const expected = Buffer.from(opts.operatorApiKey);

  // Body-less action endpoints (dns-check, status) are often called with a JSON
  // content-type and no body: treat that as no body. Otherwise Fastify's own
  // parser, which guards against prototype poisoning.
  const defaultJson = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') return done(null, undefined);
    return defaultJson(req, body as string, done);
  });

  // Some columns are BigInt (IMAP UIDs); JSON has no BigInt, so send them as strings.
  app.setReplySerializer((payload) => JSON.stringify(payload, (_key, value) => (typeof value === 'bigint' ? value.toString() : value)));

  // CSV lead imports arrive as a raw text body; the route sets its own size limit.
  app.addContentTypeParser(['text/csv', 'text/plain'], { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.decorateRequest('actor', null as never);
  app.decorateRequest('tenantDb', null);
  app.decorateRequest('tenantId', null);

  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health') return;
    const given = Buffer.from(String(req.headers['x-api-key'] ?? ''));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Invalid API key' } });
    }
    req.actor = actorFromRequest(req);
  });

  app.setErrorHandler((err, req, reply) => {
    const mapped = toHttpError(err);
    if (mapped.unexpected) req.log.error({ err }, 'unhandled error');
    return reply.code(mapped.statusCode).send(mapped.body);
  });

  app.setNotFoundHandler((req, reply) =>
    reply.code(404).send({ error: { code: 'NOT_FOUND', message: `Route ${req.method} ${req.url} not found` } }),
  );

  app.get('/health', async () => ({ status: 'ok' }));

  for (const routes of opts.routes ?? []) await app.register(routes, { prisma: opts.prisma, deps: opts.deps });
  for (const routes of opts.tenantRoutes ?? []) await registerTenantRoutes(app, opts.prisma, routes, { deps: opts.deps });

  return app;
}
