import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { NotFoundError } from '../../lib/errors.js';
import { rotateWebhookSecret } from '../../modules/clients/index.js';
import { handoffReply } from '../../modules/handoff/index.js';
import { applyClassification } from '../../modules/inbound/index.js';
import type { TenantRouteOptions } from '../app.js';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { parse } from '../validation.js';

const inboundParams = z.object({ inboundId: z.uuid() });
const classification = z.enum(['INTERESTED', 'OUT_OF_OFFICE', 'NOT_INTERESTED', 'UNSUBSCRIBE', 'OTHER']);

/** /clients/:clientId/inbound (replies and bounces) and the webhook secret. */
export const inboundRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app, { deps }) => {
  app.get('/inbound', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(
      z.object({
        type: z.enum(['REPLY', 'BOUNCE', 'AUTO_REPLY', 'UNMATCHED']).optional(),
        classification: classification.optional(),
        handoffStatus: z.enum(['NOT_REQUIRED', 'PENDING', 'DELIVERED', 'FAILED']).optional(),
        mailboxId: z.uuid().optional(),
      }),
      req.query,
      'query',
    );
    const rows = await tenantOf(req).db.inboundMessage.findMany({
      where: {
        ...(f.type ? { type: f.type } : {}),
        ...(f.classification ? { classification: f.classification } : {}),
        ...(f.handoffStatus ? { handoffStatus: f.handoffStatus } : {}),
        ...(f.mailboxId ? { mailboxId: f.mailboxId } : {}),
      },
      include: { lead: { select: { id: true, email: true, firstName: true, lastName: true, companyName: true } } },
      ...pageArgs(q, [{ receivedAt: 'desc' }, { id: 'desc' }]),
    });
    return toPage(rows, q.limit);
  });

  app.get('/inbound/:inboundId', async (req) => {
    const { inboundId } = parse(inboundParams, req.params, 'params');
    const row = await tenantOf(req).db.inboundMessage.findUnique({ where: { id: inboundId }, include: { lead: true } });
    if (!row) throw new NotFoundError('Inbound message');
    return row;
  });

  /** Operator correction. INTERESTED triggers the handoff immediately. */
  app.post('/inbound/:inboundId/classify', async (req) => {
    const { inboundId } = parse(inboundParams, req.params, 'params');
    const body = parse(z.object({ classification, reason: z.string().trim().max(500).optional() }), req.body);
    const t = tenantOf(req);
    const handoff = await applyClassification(t, inboundId, { classification: body.classification, confidence: 1, reason: body.reason ?? 'set by operator', method: 'operator' }, req.actor, deps.now());
    let handoffResult: unknown = null;
    if (handoff) {
      handoffResult = await handoffReply(t, deps, inboundId, req.actor).catch((err: Error) => ({ error: err.message }));
    }
    return { inbound: await t.db.inboundMessage.findUnique({ where: { id: inboundId } }), handoff: handoffResult };
  });

  /** Retries a pending or failed handoff now. */
  app.post('/inbound/:inboundId/handoff', async (req) => {
    const { inboundId } = parse(inboundParams, req.params, 'params');
    return handoffReply(tenantOf(req), deps, inboundId, req.actor);
  });

  /** Generates or replaces the webhook signing secret. Shown once. */
  app.post('/webhook-secret', async (req, reply) => {
    return reply.code(201).send(await rotateWebhookSecret(tenantOf(req), deps, req.actor));
  });
};
