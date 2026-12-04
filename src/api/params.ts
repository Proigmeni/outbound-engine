import { z } from 'zod';

export const uuidParam = <K extends string>(name: K) => z.object({ [name]: z.uuid() } as Record<K, z.ZodUUID>);

export const campaignParams = z.object({ campaignId: z.uuid() });
export const stepParams = z.object({ campaignId: z.uuid(), stepNumber: z.coerce.number().int().min(1).max(100) });
