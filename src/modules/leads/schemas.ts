import { z } from 'zod';

export const leadStatusSchema = z.enum([
  'NEW',
  'SUPPRESSED',
  'INVALID',
  'VERIFIED',
  'DISQUALIFIED',
  'QUALIFIED',
  'RESEARCHED',
  'ENROLLED',
  'BOUNCED',
  'DO_NOT_CONTACT',
]);

export const listLeadsQuery = z.object({
  status: leadStatusSchema.optional(),
  importBatchId: z.uuid().optional(),
  /** Prefix match on the (lower-case) email. */
  q: z.string().trim().toLowerCase().max(254).optional(),
});

const jsonLead = z.object({
  email: z.string().max(320),
  firstName: z.string().max(200).optional(),
  lastName: z.string().max(200).optional(),
  title: z.string().max(500).optional(),
  companyName: z.string().max(500).optional(),
  companyDomain: z.string().max(500).optional(),
  companyWebsite: z.string().max(1000).optional(),
  linkedinUrl: z.string().max(1000).optional(),
  industry: z.string().max(200).optional(),
  timezone: z.string().max(64).optional(),
});

export const jsonImportSchema = z.object({ leads: z.array(jsonLead).min(1).max(20_000) });

/** Columns for lead lists: everything except the large JSON and Markdown payloads. */
export const leadListSelect = {
  id: true,
  clientId: true,
  email: true,
  emailDomain: true,
  firstName: true,
  lastName: true,
  title: true,
  companyName: true,
  companyDomain: true,
  companyWebsite: true,
  linkedinUrl: true,
  industry: true,
  timezone: true,
  source: true,
  importBatchId: true,
  status: true,
  statusReason: true,
  verificationStatus: true,
  verificationProvider: true,
  verifiedAt: true,
  icpRulesPassed: true,
  icpScore: true,
  icpReason: true,
  researchedAt: true,
  createdAt: true,
  updatedAt: true,
} as const;
