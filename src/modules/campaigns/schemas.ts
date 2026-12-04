import { z } from 'zod';
import { timeZoneSchema } from '../clients/schemas.js';

/** One initial email plus up to five follow-ups. */
export const MAX_STEPS = 6;

/** Step fields without defaults; see the note on clientFields about `.partial()` and `.default()`. */
const stepFields = {
  /** Business days after the previous step. Must be 0 for step 1 and at least 1 afterwards. */
  delayDays: z.number().int().min(0).max(60),
  instructions: z.string().trim().min(1).max(4000),
  maxWords: z.number().int().min(25).max(300),
};

export const stepInputSchema = z.object({ ...stepFields, maxWords: stepFields.maxWords.default(125) });

const sendDaysSchema = z
  .array(z.number().int().min(1).max(7))
  .min(1)
  .max(7)
  .refine((days) => new Set(days).size === days.length, 'Days must be unique')
  .transform((days) => [...days].sort((a, b) => a - b));

const windowFields = {
  /** ISO weekdays, 1 = Monday. */
  sendDays: sendDaysSchema,
  /** Minutes after local midnight in the campaign time zone. */
  windowStartMin: z.number().int().min(0).max(1439),
  windowEndMin: z.number().int().min(1).max(1440),
};

const windowOrdered = (v: { windowStartMin?: number; windowEndMin?: number }) =>
  v.windowStartMin === undefined || v.windowEndMin === undefined || v.windowStartMin < v.windowEndMin;

export const createCampaignSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    /** Defaults to the client's time zone. */
    timezone: timeZoneSchema.optional(),
    sendDays: windowFields.sendDays.default([1, 2, 3, 4, 5]),
    windowStartMin: windowFields.windowStartMin.default(540),
    windowEndMin: windowFields.windowEndMin.default(1020),
    dailySendCap: z.number().int().min(1).max(10_000).nullable().optional(),
    /** Defaults to the client's requireDraftApproval. */
    requireApproval: z.boolean().optional(),
    steps: z.array(stepInputSchema).max(MAX_STEPS).optional(),
  })
  .refine(windowOrdered, { message: 'windowStartMin must be before windowEndMin', path: ['windowEndMin'] });

export const updateCampaignSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    timezone: timeZoneSchema,
    sendDays: windowFields.sendDays,
    windowStartMin: windowFields.windowStartMin,
    windowEndMin: windowFields.windowEndMin,
    dailySendCap: z.number().int().min(1).max(10_000).nullable(),
    requireApproval: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update')
  .refine(windowOrdered, { message: 'windowStartMin must be before windowEndMin', path: ['windowEndMin'] });

export const campaignStatusSchema = z.object({
  status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED']),
  reason: z.string().trim().max(500).optional(),
});

export const listCampaignsQuery = z.object({
  status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED', 'COMPLETED', 'ARCHIVED']).optional(),
});

export const replaceStepsSchema = z.object({ steps: z.array(stepInputSchema).min(1).max(MAX_STEPS) });

export const updateStepSchema = z
  .object(stepFields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

export type StepInput = z.infer<typeof stepInputSchema>;
export type CreateCampaignInput = z.infer<typeof createCampaignSchema>;
export type UpdateCampaignInput = z.infer<typeof updateCampaignSchema>;
export type CampaignStatusInput = z.infer<typeof campaignStatusSchema>;
export type UpdateStepInput = z.infer<typeof updateStepSchema>;
