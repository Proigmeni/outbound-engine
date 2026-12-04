import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { PrismaClient } from '../generated/prisma/client.js';
import type { TenantRouteOptions } from './app.js';
import { scopeToClient } from '../db/tenant.js';
import { NotFoundError } from '../lib/errors.js';
import { parse } from './validation.js';

const params = z.object({ clientId: z.uuid() });

/**
 * Registers `routes` under /clients/:clientId with the request bound to that client:
 * the client must exist (404 otherwise) and `tenantOf(req).db` is scoped to it.
 * Every client-owned resource route goes through here.
 */
export async function registerTenantRoutes(
  app: FastifyInstance,
  prisma: PrismaClient,
  routes: FastifyPluginAsync<TenantRouteOptions>,
  options: TenantRouteOptions,
): Promise<void> {
  await app.register(
    async (scope) => {
      scope.addHook('preHandler', async (req) => {
        const { clientId } = parse(params, req.params, 'params');
        const client = await prisma.client.findUnique({ where: { id: clientId }, select: { id: true } });
        if (!client) throw new NotFoundError('Client');
        req.tenantId = clientId;
        req.tenantDb = scopeToClient(prisma, clientId);
      });
      await scope.register(routes, options);
    },
    { prefix: '/clients/:clientId' },
  );
}
