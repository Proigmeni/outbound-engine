import type { FastifyPluginAsync } from 'fastify';
import type { TenantRouteOptions } from '../app.js';
import { tenantOf } from '../context.js';
import { pageArgs, paginationQuery, toPage } from '../pagination.js';
import { campaignParams, stepParams } from '../params.js';
import { parse } from '../validation.js';
import {
  addStep,
  campaignStatusSchema,
  createCampaign,
  createCampaignSchema,
  deleteCampaign,
  deleteStep,
  getCampaign,
  listCampaigns,
  listCampaignsQuery,
  replaceSteps,
  replaceStepsSchema,
  setCampaignStatus,
  stepInputSchema,
  updateCampaign,
  updateCampaignSchema,
  updateStep,
  updateStepSchema,
} from '../../modules/campaigns/index.js';

/** /clients/:clientId/campaigns and their sequence steps. */
export const campaignRoutes: FastifyPluginAsync<TenantRouteOptions> = async (app) => {
  app.get('/campaigns', async (req) => {
    const q = parse(paginationQuery, req.query, 'query');
    const filter = parse(listCampaignsQuery, req.query, 'query');
    return toPage(await listCampaigns(tenantOf(req), filter, pageArgs(q)), q.limit);
  });

  app.post('/campaigns', async (req, reply) => {
    const campaign = await createCampaign(tenantOf(req), parse(createCampaignSchema, req.body), req.actor);
    return reply.code(201).send(campaign);
  });

  app.get('/campaigns/:campaignId', async (req) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    return getCampaign(tenantOf(req), campaignId);
  });

  app.patch('/campaigns/:campaignId', async (req) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    return updateCampaign(tenantOf(req), campaignId, parse(updateCampaignSchema, req.body), req.actor);
  });

  app.post('/campaigns/:campaignId/status', async (req) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    return setCampaignStatus(tenantOf(req), campaignId, parse(campaignStatusSchema, req.body), req.actor);
  });

  app.delete('/campaigns/:campaignId', async (req, reply) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    await deleteCampaign(tenantOf(req), campaignId, req.actor);
    return reply.code(204).send();
  });

  app.get('/campaigns/:campaignId/steps', async (req) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    return (await getCampaign(tenantOf(req), campaignId)).steps;
  });

  app.put('/campaigns/:campaignId/steps', async (req) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    const { steps } = parse(replaceStepsSchema, req.body);
    return replaceSteps(tenantOf(req), campaignId, steps, req.actor);
  });

  app.post('/campaigns/:campaignId/steps', async (req, reply) => {
    const { campaignId } = parse(campaignParams, req.params, 'params');
    const step = await addStep(tenantOf(req), campaignId, parse(stepInputSchema, req.body), req.actor);
    return reply.code(201).send(step);
  });

  app.patch('/campaigns/:campaignId/steps/:stepNumber', async (req) => {
    const { campaignId, stepNumber } = parse(stepParams, req.params, 'params');
    return updateStep(tenantOf(req), campaignId, stepNumber, parse(updateStepSchema, req.body), req.actor);
  });

  app.delete('/campaigns/:campaignId/steps/:stepNumber', async (req, reply) => {
    const { campaignId, stepNumber } = parse(stepParams, req.params, 'params');
    await deleteStep(tenantOf(req), campaignId, stepNumber, req.actor);
    return reply.code(204).send();
  });
};
