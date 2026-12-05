import type { FastifyPluginAsync } from 'fastify';
import type { AdminRouteOptions, TenantRouteOptions } from '../app.js';
import { campaignRoutes } from './campaigns.js';
import { clientAdminRoutes, clientRoutes } from './clients.js';
import { infraRoutes } from './infra.js';
import { draftRoutes } from './drafts.js';
import { inboundRoutes } from './inbound.js';
import { leadRoutes } from './leads.js';
import { suppressionRoutes } from './suppressions.js';

/**
 * Route registry. Unscoped admin routes go in `routes` and receive the unscoped
 * Prisma client as an option; anything owned by a client goes in `tenantRoutes`,
 * is mounted under /clients/:clientId, and gets its scoped db from `tenantOf(req)`.
 */
export const routes: FastifyPluginAsync<AdminRouteOptions>[] = [clientAdminRoutes];
export const tenantRoutes: FastifyPluginAsync<TenantRouteOptions>[] = [clientRoutes, suppressionRoutes, campaignRoutes, infraRoutes, leadRoutes, draftRoutes, inboundRoutes];
