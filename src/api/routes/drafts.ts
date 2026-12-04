import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { NotFoundError } from '../../lib/errors.js';
import { cancelEnrollment, enrollLeads } from '../../modules/campaigns/index.js';
import { resolveUncertain } from '../../modules/sending/index.js';
import {
  approveDraft,
  bulkApproveDrafts,
  bulkApproveSchema,
  editDraft,
  editDraftSchema,
  listDraftsQuery,
  regenerateDraft,
  regenerateDraftSchema,
  rejectDraft,
  rejectDraftSchema,
  validateDraft,
} from '../../modules/drafting/index.js';
import { queueDrafting } from '../../pipeline/leads.system.js';
import type { TenantRouteOptions } from '../app.js';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { campaignParams } from '../params.js';
import { parse } from '../validation.js';

const draftParams = z.object({ draftId: z.uuid() });

const draftInclude = {
  sequenceStep: { select: { maxWords: true } },
  enrollment: {
    select: {
      id: true,
      status: true,
      campaign: { select: { id: true, name: true } },
      lead: { select: { id: true, email: true, firstName: true, lastName: true, title: true, companyName: true } },
    },
  },
} as const;

type DraftRow = {
  stepNumber: number;
  subject: string | null;
  bodyText: string;
  sequenceStep: { maxWords: number } | null;
} & Record<string, unknown>;

/** Adds the live validation result, so the review queue shows what would block approval. */
function withIssues<T extends DraftRow>(d: T) {
  const maxWords = d.sequenceStep?.maxWords ?? 125;
  return { ...d, maxWords, issues: validateDraft({ stepNumber: d.stepNumber, subject: d.subject, bodyText: d.bodyText, maxWords }) };
}

/** /clients/:clientId/drafts (review queue) and campaign enrollments. */
export const draftRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app, { deps }) => {
  // ── Enrollments ──
  /** Enrolls RESEARCHED leads, by id or by import batch, and queues drafting. */
  app.post('/campaigns/:campaignId/enrollments', async (req, reply) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    const body = parse(
      z
        .object({ leadIds: z.array(z.uuid()).min(1).max(1_000).optional(), importBatchId: z.uuid().optional() })
        .refine((v) => (v.leadIds ? 1 : 0) + (v.importBatchId ? 1 : 0) === 1, 'Provide exactly one of leadIds or importBatchId'),
      req.body,
    );
    const t = tenantOf(req);
    const leadIds =
      body.leadIds ??
      (await t.db.lead.findMany({ where: { importBatchId: body.importBatchId!, status: 'RESEARCHED' }, select: { id: true }, take: 5_000 })).map((l) => l.id);
    const result = await enrollLeads(t, campaignId, leadIds, req.actor);
    await queueDrafting(deps.jobs, t.clientId, result.enrollmentIds);
    return reply.code(201).send({ enrolled: result.enrollmentIds.length, enrollmentIds: result.enrollmentIds, skipped: result.skipped });
  });

  app.get('/campaigns/:campaignId/enrollments', async (req) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    const q = parse(paginationQuery, req.query, 'query');
    const { status } = parse(z.object({ status: z.enum(['DRAFTING', 'ACTIVE', 'HELD', 'REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'COMPLETED', 'CANCELLED']).optional() }), req.query, 'query');
    const rows = await tenantOf(req).db.campaignEnrollment.findMany({
      where: { campaignId, ...(status ? { status } : {}) },
      include: { lead: { select: { id: true, email: true, firstName: true, lastName: true, companyName: true } } },
      ...pageArgs(q),
    });
    return toPage(rows, q.limit);
  });

  app.post('/campaigns/:campaignId/enrollments/:enrollmentId/cancel', async (req) => {
    const { enrollmentId } = parse(z.object({ campaignId: z.uuid(), enrollmentId: z.uuid() }), req.params, 'params');
    const { reason } = parse(z.object({ reason: z.string().trim().min(1).max(500) }), req.body);
    return cancelEnrollment(tenantOf(req), enrollmentId, reason, req.actor, deps.now());
  });

  /** What was sent, with status (SENDING, SENT, FAILED, UNCERTAIN, BOUNCED). */
  app.get('/sent-emails', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(
      z.object({
        status: z.enum(['SENDING', 'SENT', 'FAILED', 'UNCERTAIN', 'BOUNCED']).optional(),
        campaignId: z.uuid().optional(),
        enrollmentId: z.uuid().optional(),
        mailboxId: z.uuid().optional(),
      }),
      req.query,
      'query',
    );
    const rows = await tenantOf(req).db.sentEmail.findMany({
      where: {
        ...(f.status ? { status: f.status } : {}),
        ...(f.enrollmentId ? { enrollmentId: f.enrollmentId } : {}),
        ...(f.mailboxId ? { mailboxId: f.mailboxId } : {}),
        ...(f.campaignId ? { enrollment: { campaignId: f.campaignId } } : {}),
      },
      ...pageArgs(q),
    });
    return toPage(rows, q.limit);
  });

  /** Settle an UNCERTAIN send after checking the mailbox by hand. */
  app.post('/sent-emails/:sentEmailId/resolve', async (req) => {
    const { sentEmailId } = parse(z.object({ sentEmailId: z.uuid() }), req.params, 'params');
    const { sent, reason } = parse(z.object({ sent: z.boolean(), reason: z.string().trim().max(500).optional() }), req.body);
    await resolveUncertain(tenantOf(req), sentEmailId, sent, req.actor, deps.now(), reason);
    return tenantOf(req).db.sentEmail.findUnique({ where: { id: sentEmailId } });
  });

  // ── Drafts ──
  app.get('/drafts', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(listDraftsQuery, req.query, 'query');
    const rows = await tenantOf(req).db.emailDraft.findMany({
      where: {
        ...(f.status ? { status: f.status } : {}),
        ...(f.enrollmentId ? { enrollmentId: f.enrollmentId } : {}),
        ...(f.campaignId ? { enrollment: { campaignId: f.campaignId } } : {}),
      },
      include: draftInclude,
      ...pageArgs(q),
    });
    return toPage(rows.map(withIssues), q.limit);
  });

  app.get('/drafts/:draftId', async (req) => {
    const { draftId } = parse(draftParams, req.params, 'params');
    const draft = await tenantOf(req).db.emailDraft.findUnique({ where: { id: draftId }, include: draftInclude });
    if (!draft) throw new NotFoundError('Draft');
    return withIssues(draft);
  });

  app.post('/drafts/approve', async (req) => {
    const { draftIds } = parse(bulkApproveSchema, req.body);
    return bulkApproveDrafts(tenantOf(req), draftIds, req.actor, deps.now());
  });

  app.post('/drafts/:draftId/approve', async (req) => {
    const { draftId } = parse(draftParams, req.params, 'params');
    return approveDraft(tenantOf(req), draftId, req.actor, deps.now());
  });

  app.post('/drafts/:draftId/reject', async (req) => {
    const { draftId } = parse(draftParams, req.params, 'params');
    const { reason } = parse(rejectDraftSchema, req.body);
    return rejectDraft(tenantOf(req), draftId, reason, req.actor, deps.now());
  });

  app.patch('/drafts/:draftId', async (req) => {
    const { draftId } = parse(draftParams, req.params, 'params');
    return editDraft(tenantOf(req), draftId, parse(editDraftSchema, req.body), req.actor, deps.now());
  });

  app.post('/drafts/:draftId/regenerate', async (req) => {
    const { draftId } = parse(draftParams, req.params, 'params');
    const { guidance } = parse(regenerateDraftSchema, req.body ?? {});
    return regenerateDraft(tenantOf(req), deps, draftId, guidance, req.actor);
  });
};
