import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { scopeToClient } from '../../db/tenant.js';
import { recordAudit, type Actor } from '../audit/index.js';
import { addSuppressions, type AddSuppressionsResult } from '../suppression/index.js';
import { toClientDto, type ClientDto } from './dto.js';
import type { CreateClientInput } from './schemas.js';

/**
 * Cross-tenant client administration: creating clients and listing all of them.
 * Everything that acts on one existing client lives in ./clients.ts and takes a Tenant.
 */

export async function createClient(
  db: PrismaClient,
  input: CreateClientInput,
  actor: Actor,
): Promise<{ client: ClientDto; exclusions?: AddSuppressionsResult }> {
  const { exclusionList, ...data } = input;
  const clientId = randomUUID();

  // Scoped to the new id, so the client row, its exclusions and the audit rows
  // are written in one transaction and every write is checked against that id.
  return scopeToClient(db, clientId).$transaction(async (tx) => {
    const client = await tx.client.create({ data: { ...data, status: 'ONBOARDING' } });
    await recordAudit(tx, {
      actor,
      action: 'client.created',
      entityType: 'Client',
      entityId: client.id,
      after: toClientDto(client),
    });

    let exclusions: AddSuppressionsResult | undefined;
    if (exclusionList && exclusionList.emails.length + exclusionList.domains.length > 0) {
      exclusions = await addSuppressions(
        { db: tx, clientId },
        [
          ...exclusionList.emails.map((value) => ({ type: 'EMAIL' as const, value })),
          ...exclusionList.domains.map((value) => ({ type: 'DOMAIN' as const, value })),
        ],
        { reason: 'CLIENT_EXCLUSION' },
        actor,
      );
    }
    return { client: toClientDto(client), ...(exclusions ? { exclusions } : {}) };
  });
}

export async function listClients(
  db: PrismaClient,
  filter: { status?: 'ONBOARDING' | 'ACTIVE' | 'PAUSED' | 'CHURNED' },
  page: { take: number; skip?: number; cursor?: { id: string }; orderBy: Array<Record<string, 'asc' | 'desc'>> },
): Promise<ClientDto[]> {
  const rows = await db.client.findMany({ where: filter.status ? { status: filter.status } : {}, ...page });
  return rows.map(toClientDto);
}
