import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { CsvLeadSource } from '../../adapters/lead-source/index.js';
import { NotFoundError, ValidationError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { ingestLeads, jsonImportSchema, leadListSelect, listLeadsQuery } from '../../modules/leads/index.js';
import { queueVerification, requeueClientLeads } from '../../pipeline/leads.system.js';
import type { TenantRouteOptions } from '../app.js';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { parse } from '../validation.js';

const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

/**
 * /clients/:clientId/leads. Import accepts a CSV body (Content-Type: text/csv) or
 * JSON `{ leads: [...] }`; new leads are queued for verification and scoring.
 * `?campaignId=` makes new leads join that campaign automatically once researched.
 */
export const leadRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app, { deps }) => {
  app.post('/leads/import', { bodyLimit: MAX_IMPORT_BYTES }, async (req, reply) => {
    const t = tenantOf(req);
    const isCsv = typeof req.body === 'string';
    let batches;
    if (isCsv) {
      batches = new CsvLeadSource().fetch({ csv: req.body as string });
    } else {
      batches = [parse(jsonImportSchema, req.body).leads.map((l) => ({ ...l, raw: l }))];
    }
    if (isCsv && (req.body as string).trim() === '') throw new ValidationError('The CSV body is empty');

    const { campaignId } = parse(z.object({ campaignId: z.uuid().optional() }), req.query, 'query');
    const { insertedIds, ...result } = await ingestLeads(
      t,
      batches,
      { source: isCsv ? 'CSV' : 'MANUAL', ...(campaignId ? { targetCampaignId: campaignId } : {}) },
      req.actor,
    );
    // The leads are stored either way; if the queue is down, the pipeline sweep picks them up later.
    let queued = true;
    try {
      await queueVerification(deps.jobs, t.clientId, insertedIds, deps.verifier.maxBatchSize);
    } catch (err) {
      queued = false;
      logger.warn({ err, clientId: t.clientId }, 'lead import stored but not queued');
    }
    return reply.code(201).send({ ...result, queued });
  });

  app.get('/leads', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(listLeadsQuery, req.query, 'query');
    const rows = await tenantOf(req).db.lead.findMany({
      where: {
        ...(f.status ? { status: f.status } : {}),
        ...(f.importBatchId ? { importBatchId: f.importBatchId } : {}),
        ...(f.q ? { email: { startsWith: f.q } } : {}),
      },
      select: leadListSelect,
      ...pageArgs(q),
    });
    return toPage(rows, q.limit);
  });

  /** Re-queues every NEW and VERIFIED lead (e.g. after a verifier or LLM outage). */
  app.post('/leads/requeue', async (req) => requeueClientLeads(tenantOf(req), deps));

  /** Counts per status, for the operator's funnel view. */
  app.get('/leads/stats', async (req) => {
    const groups = await tenantOf(req).db.lead.groupBy({ by: ['status'], _count: { _all: true } });
    return Object.fromEntries(groups.map((g) => [g.status, g._count._all]));
  });

  app.get('/leads/:leadId', async (req) => {
    const { leadId } = parse(z.object({ leadId: z.uuid() }), req.params, 'params');
    const lead = await tenantOf(req).db.lead.findUnique({ where: { id: leadId } });
    if (!lead) throw new NotFoundError('Lead');
    return lead;
  });
};
