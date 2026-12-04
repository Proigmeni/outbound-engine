import type { FastifyPluginAsync } from 'fastify';
import type { TenantRouteOptions } from '../app.js';
import { z } from 'zod';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { uuidParam } from '../params.js';
import { parse } from '../validation.js';
import { ValidationError } from '../../lib/errors.js';
import {
  addSuppressionSchema,
  addSuppressions,
  bulkSuppressionSchema,
  isSuppressed,
  listSuppressionsQuery,
  removeSuppression,
} from '../../modules/suppression/index.js';

/** /clients/:clientId/suppressions — the client's suppression / exclusion list. */
export const suppressionRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app) => {
  app.get('/suppressions', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(listSuppressionsQuery, req.query, 'query');
    const rows = await tenantOf(req).db.suppressionEntry.findMany({
      where: {
        ...(f.type ? { type: f.type } : {}),
        ...(f.reason ? { reason: f.reason } : {}),
        ...(f.q ? { value: { startsWith: f.q } } : {}),
      },
      ...pageArgs(q),
    });
    return toPage(rows, q.limit);
  });

  /** Adds one entry. 201 when added, 200 when it was already on the list. */
  app.post('/suppressions', async (req, reply) => {
    const body = parse(addSuppressionSchema, req.body);
    const result = await addSuppressions(tenantOf(req), [body], { reason: body.reason }, req.actor);
    const [invalid] = result.invalid;
    if (invalid) {
      throw new ValidationError('Invalid suppression value', { issues: [{ path: 'body.value', message: invalid.error }] });
    }
    return reply.code(result.added > 0 ? 201 : 200).send(result);
  });

  /** Adds many entries; invalid values are reported, not fatal. */
  app.post('/suppressions/bulk', async (req) => {
    const body = parse(bulkSuppressionSchema, req.body);
    const inputs = body.values.map((value) => ({ value, ...(body.type ? { type: body.type } : {}), ...(body.note ? { note: body.note } : {}) }));
    return addSuppressions(tenantOf(req), inputs, { reason: body.reason }, req.actor);
  });

  app.get('/suppressions/check', async (req) => {
    const { email } = parse(z.object({ email: z.string().min(3).max(254) }), req.query, 'query');
    return isSuppressed(tenantOf(req), email);
  });

  app.delete('/suppressions/:id', async (req, reply) => {
    const { id } = parse(uuidParam('id'), req.params, 'params');
    await removeSuppression(tenantOf(req), id, req.actor);
    return reply.code(204).send();
  });
};
