import type { FastifyRequest } from 'fastify';
import type { TenantDb } from '../db/tenant.js';
import type { Actor } from '../modules/audit/index.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Who is calling, for audit rows. Set on every authenticated request. */
    actor: Actor;
    /** Set only on routes registered through `tenantRoutes`. */
    tenantDb: TenantDb | null;
    tenantId: string | null;
  }
}

/** The tenant scope of a request. Throws if the route was not registered through `tenantRoutes`. */
export function tenantOf(req: FastifyRequest): { db: TenantDb; clientId: string } {
  if (!req.tenantDb || !req.tenantId) {
    throw new Error(`Route ${req.routeOptions.url} is not tenant-scoped; register it through tenantRoutes`);
  }
  return { db: req.tenantDb, clientId: req.tenantId };
}

const OPERATOR_LABEL_RE = /^[\w.@-]{1,64}$/;

/**
 * There is one shared operator API key. The optional `x-operator` header names the
 * person using it, so audit rows can say who acted. It is a label, not an identity check.
 */
export function actorFromRequest(req: FastifyRequest): Actor {
  const label = req.headers['x-operator'];
  const id = typeof label === 'string' && OPERATOR_LABEL_RE.test(label) ? label : 'operator';
  return { type: 'OPERATOR', id };
}
