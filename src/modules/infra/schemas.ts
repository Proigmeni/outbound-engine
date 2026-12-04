import { z } from 'zod';

const hostname = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'not a valid hostname');
const port = z.number().int().min(1).max(65535);

export const addDomainSchema = z.object({
  name: hostname,
  ownershipType: z.enum(['MANAGED', 'BYO']),
  /** The client's main site; the sending domain should 301 there. */
  redirectUrl: z.url({ protocol: /^https?$/ }).optional(),
  /** DKIM selector; Google Workspace uses "google" unless changed. */
  dkimSelector: z.string().regex(/^[a-z0-9._-]{1,63}$/i).optional(),
  /** MANAGED only: which InfraProviderAdapter provisions it. */
  infraProvider: z.string().min(1).max(32).default('manual'),
});

export const domainStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'PAUSED', 'RETIRED']),
  reason: z.string().trim().max(500).optional(),
});

export const listDomainsQuery = z.object({
  status: z.enum(['PENDING', 'WARMING', 'ACTIVE', 'PAUSED', 'RETIRED']).optional(),
});

/** Mailbox fields without defaults (see clients/schemas.ts on `.partial()` + `.default()`). */
const mailboxEditable = {
  displayName: z.string().trim().min(1).max(100),
  dailyQuota: z.number().int().min(1).max(100),
};

export const addMailboxSchema = z.object({
  localPart: z.string().trim().toLowerCase().regex(/^[a-z0-9._+-]{1,64}$/, 'not a valid mailbox name'),
  displayName: mailboxEditable.displayName,
  provider: z.enum(['GOOGLE_WORKSPACE', 'MICROSOFT_365', 'OTHER']).default('GOOGLE_WORKSPACE'),
  /** Defaults to Google Workspace's servers. (OTHER and MICROSOFT_365 are refused in v1.) */
  smtpHost: hostname.optional(),
  smtpPort: port.optional(),
  smtpSecure: z.boolean().optional(),
  imapHost: hostname.optional(),
  imapPort: port.optional(),
  /** Defaults to the full address. */
  username: z.string().trim().min(1).max(254).optional(),
  /** Google app password. Spaces are ignored. */
  smtpPassword: z.string().min(1).max(256),
  /** Defaults to smtpPassword (one Google app password covers both). */
  imapPassword: z.string().min(1).max(256).optional(),
  dailyQuota: mailboxEditable.dailyQuota.default(30),
});

export const updateMailboxSchema = z
  .object(mailboxEditable)
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Provide at least one field to update');

export const rotateCredentialsSchema = z.object({
  smtpPassword: z.string().min(1).max(256),
  imapPassword: z.string().min(1).max(256).optional(),
});

export const mailboxStatusSchema = z.object({
  /** ACTIVE means "start sending": MANAGED mailboxes go to WARMING first. */
  status: z.enum(['ACTIVE', 'PAUSED', 'RETIRED']),
  reason: z.string().trim().max(500).optional(),
});

export const listMailboxesQuery = z.object({
  status: z.enum(['PENDING', 'WARMING', 'ACTIVE', 'PAUSED', 'RETIRED']).optional(),
  domainId: z.uuid().optional(),
});

export type AddDomainInput = z.infer<typeof addDomainSchema>;
export type AddMailboxInput = z.infer<typeof addMailboxSchema>;
export type UpdateMailboxInput = z.infer<typeof updateMailboxSchema>;
export type RotateCredentialsInput = z.infer<typeof rotateCredentialsSchema>;
export type InfraStatusInput = z.infer<typeof domainStatusSchema>;
