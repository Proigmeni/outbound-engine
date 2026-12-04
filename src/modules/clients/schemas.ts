import { z } from 'zod';
import { isValidTimeZone } from '../../lib/time.js';

const keywordList = z.array(z.string().trim().min(1).max(100)).max(100).default([]);

/**
 * ICP criteria. Stage 1 (deterministic) uses the keyword and industry lists;
 * stage 2 (LLM) scores relevance against `description` and keeps leads at or
 * above `minScore`. Matching is case-insensitive, on whole words.
 */
export const icpCriteriaSchema = z.object({
  description: z.string().trim().min(1).max(4000),
  includeTitleKeywords: keywordList,
  excludeTitleKeywords: keywordList,
  industries: keywordList,
  excludeIndustries: keywordList,
  minScore: z.number().min(0).max(1).default(0.6),
});

export const senderPersonaSchema = z.object({
  name: z.string().trim().min(1).max(100),
  role: z.string().trim().min(1).max(100),
  companyName: z.string().trim().min(1).max(200).optional(),
  tone: z.string().trim().max(500).optional(),
  signature: z.string().max(1000).optional(),
});

export const timeZoneSchema = z.string().refine(isValidTimeZone, 'Unknown IANA time zone');

const httpsUrl = z.url({ protocol: /^https$/ });

export const exclusionListSchema = z.object({
  emails: z.array(z.string()).max(10_000).default([]),
  domains: z.array(z.string()).max(10_000).default([]),
});

/**
 * Editable fields WITHOUT defaults. Defaults belong only on the create schema:
 * in Zod 4 `.partial()` keeps `.default()`, so a PATCH schema built from defaulted
 * fields would silently reset omitted fields.
 */
const clientFields = {
  name: z.string().trim().min(1).max(200),
  websiteUrl: z.url({ protocol: /^https?$/ }),
  offer: z.string().trim().min(1).max(5000),
  icpCriteria: icpCriteriaSchema,
  senderPersona: senderPersonaSchema,
  forwardingEmail: z.email(),
  forwardingWebhookUrl: httpsUrl,
  timezone: timeZoneSchema,
  requireDraftApproval: z.boolean(),
};

export const createClientSchema = z.object({
  ...clientFields,
  slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'lower-case letters, digits and single hyphens').min(2).max(64),
  websiteUrl: clientFields.websiteUrl.optional(),
  forwardingEmail: clientFields.forwardingEmail.optional(),
  forwardingWebhookUrl: clientFields.forwardingWebhookUrl.optional(),
  timezone: clientFields.timezone.default('UTC'),
  requireDraftApproval: clientFields.requireDraftApproval.default(true),
  /** Existing customers and competitors; stored as CLIENT_EXCLUSION suppressions. */
  exclusionList: exclusionListSchema.optional(),
});

export const updateClientSchema = z
  .object({
    ...clientFields,
    websiteUrl: clientFields.websiteUrl.nullable(),
    forwardingEmail: clientFields.forwardingEmail.nullable(),
    forwardingWebhookUrl: clientFields.forwardingWebhookUrl.nullable(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

export const clientStatusSchema = z.object({
  status: z.enum(['ONBOARDING', 'ACTIVE', 'PAUSED', 'CHURNED']),
  reason: z.string().trim().max(500).optional(),
});

export const listClientsQuery = z.object({
  status: z.enum(['ONBOARDING', 'ACTIVE', 'PAUSED', 'CHURNED']).optional(),
});

export type CreateClientInput = z.infer<typeof createClientSchema>;
export type UpdateClientInput = z.infer<typeof updateClientSchema>;
export type ClientStatusInput = z.infer<typeof clientStatusSchema>;
export type IcpCriteria = z.infer<typeof icpCriteriaSchema>;
export type SenderPersona = z.infer<typeof senderPersonaSchema>;
