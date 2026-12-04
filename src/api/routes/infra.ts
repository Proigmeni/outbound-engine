import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { TenantRouteOptions } from '../app.js';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { parse } from '../validation.js';
import { NotFoundError } from '../../lib/errors.js';
import {
  addDomain,
  addDomainSchema,
  addMailbox,
  addMailboxSchema,
  checkDomainDns,
  domainStatusSchema,
  listDomainsQuery,
  listMailboxesQuery,
  mailboxStatusSchema,
  rotateCredentialsSchema,
  rotateMailboxCredentials,
  setDomainStatus,
  setMailboxStatus,
  toMailboxDto,
  updateMailbox,
  updateMailboxSchema,
} from '../../modules/infra/index.js';

const domainParams = z.object({ domainId: z.uuid() });
const mailboxParams = z.object({ mailboxId: z.uuid() });

/** /clients/:clientId/domains and /clients/:clientId/mailboxes. Credentials are write-only. */
export const infraRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app, { deps }) => {
  // ── Domains ──
  app.get('/domains', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(listDomainsQuery, req.query, 'query');
    return toPage(await tenantOf(req).db.domain.findMany({ where: f.status ? { status: f.status } : {}, ...pageArgs(q) }), q.limit);
  });

  /** Returns the DNS records to set (Google Workspace). */
  app.post('/domains', async (req, reply) => {
    const result = await addDomain(tenantOf(req), deps, parse(addDomainSchema, req.body), req.actor);
    return reply.code(201).send(result);
  });

  app.get('/domains/:domainId', async (req) => {
    const { domainId } = parse(domainParams, req.params, 'params');
    const domain = await tenantOf(req).db.domain.findUnique({ where: { id: domainId }, include: { mailboxes: true } });
    if (!domain) throw new NotFoundError('Domain');
    return { ...domain, mailboxes: domain.mailboxes.map(toMailboxDto) };
  });

  app.post('/domains/:domainId/dns-check', async (req) => {
    const { domainId } = parse(domainParams, req.params, 'params');
    return (await checkDomainDns(tenantOf(req), deps, domainId)).report;
  });

  app.post('/domains/:domainId/status', async (req) => {
    const { domainId } = parse(domainParams, req.params, 'params');
    return setDomainStatus(tenantOf(req), deps, domainId, parse(domainStatusSchema, req.body), req.actor);
  });

  // ── Mailboxes ──
  app.post('/domains/:domainId/mailboxes', async (req, reply) => {
    const { domainId } = parse(domainParams, req.params, 'params');
    const mailbox = await addMailbox(tenantOf(req), deps, domainId, parse(addMailboxSchema, req.body), req.actor);
    return reply.code(201).send(mailbox);
  });

  app.get('/mailboxes', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const f = parse(listMailboxesQuery, req.query, 'query');
    const rows = await tenantOf(req).db.mailbox.findMany({
      where: { ...(f.status ? { status: f.status } : {}), ...(f.domainId ? { domainId: f.domainId } : {}) },
      ...pageArgs(q),
    });
    return toPage(rows.map(toMailboxDto), q.limit);
  });

  app.get('/mailboxes/:mailboxId', async (req) => {
    const { mailboxId } = parse(mailboxParams, req.params, 'params');
    const mailbox = await tenantOf(req).db.mailbox.findUnique({ where: { id: mailboxId } });
    if (!mailbox) throw new NotFoundError('Mailbox');
    return toMailboxDto(mailbox);
  });

  app.patch('/mailboxes/:mailboxId', async (req) => {
    const { mailboxId } = parse(mailboxParams, req.params, 'params');
    return updateMailbox(tenantOf(req), mailboxId, parse(updateMailboxSchema, req.body), req.actor);
  });

  app.put('/mailboxes/:mailboxId/credentials', async (req) => {
    const { mailboxId } = parse(mailboxParams, req.params, 'params');
    return rotateMailboxCredentials(tenantOf(req), deps, mailboxId, parse(rotateCredentialsSchema, req.body), req.actor);
  });

  app.post('/mailboxes/:mailboxId/status', async (req) => {
    const { mailboxId } = parse(mailboxParams, req.params, 'params');
    return setMailboxStatus(tenantOf(req), deps, mailboxId, parse(mailboxStatusSchema, req.body), req.actor);
  });
};
