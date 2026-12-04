import type { FastifyPluginAsync } from 'fastify';
import type { AdminRouteOptions, TenantRouteOptions } from '../app.js';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { parse } from '../validation.js';
import {
  clientStatusSchema,
  createClientSchema,
  createClient,
  getClient,
  listClients,
  listClientsQuery,
  setClientStatus,
  updateClient,
  updateClientSchema,
} from '../../modules/clients/index.js';

/** POST /clients, GET /clients — cross-tenant administration. */
export const clientAdminRoutes: FastifyPluginAsync<AdminRouteOptions> = async (app, { prisma }) => {
  app.post('/clients', async (req, reply) => {
    const input = parse(createClientSchema, req.body);
    return reply.code(201).send(await createClient(prisma, input, req.actor));
  });

  app.get('/clients', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const filter = parse(listClientsQuery, req.query, 'query');
    return toPage(await listClients(prisma, filter, pageArgs(q)), q.limit);
  });
};

/** GET/PATCH /clients/:clientId, POST /clients/:clientId/status. Clients are archived (CHURNED), never deleted. */
export const clientRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app) => {
  app.get('/', async (req) => getClient(tenantOf(req)));

  app.patch('/', async (req) => updateClient(tenantOf(req), parse(updateClientSchema, req.body), req.actor));

  app.post('/status', async (req) => setClientStatus(tenantOf(req), parse(clientStatusSchema, req.body), req.actor));
};
