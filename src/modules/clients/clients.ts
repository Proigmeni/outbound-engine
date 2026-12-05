import { inTenantTx, type Tenant } from '../../db/tenant.js';
import { NotFoundError, PreconditionError } from '../../lib/errors.js';
import { assertTransition, type Transitions } from '../../lib/state-machine.js';
import { changedFields, recordAudit, type Actor } from '../audit/index.js';
import { toClientDto, type ClientDto } from './dto.js';
import type { ClientStatusInput, UpdateClientInput } from './schemas.js';

type ClientStatus = 'ONBOARDING' | 'ACTIVE' | 'PAUSED' | 'CHURNED';

/** CHURNED is terminal: clients are archived, never deleted, so their history and audit trail survive. */
export const CLIENT_TRANSITIONS: Transitions<ClientStatus> = {
  ONBOARDING: ['ACTIVE', 'CHURNED'],
  ACTIVE: ['PAUSED', 'CHURNED'],
  PAUSED: ['ACTIVE', 'CHURNED'],
  CHURNED: [],
};

export async function getClient(t: Tenant): Promise<ClientDto> {
  const client = await t.db.client.findFirst();
  if (!client) throw new NotFoundError('Client');
  return toClientDto(client);
}

export async function updateClient(t: Tenant, input: UpdateClientInput, actor: Actor): Promise<ClientDto> {
  return inTenantTx(t, async ({ db, clientId }) => {
    const before = await db.client.findFirst();
    if (!before) throw new NotFoundError('Client');
    if (before.status === 'CHURNED') throw new PreconditionError('A churned client cannot be edited');

    const after = await db.client.update({ where: { id: clientId }, data: input });
    const diff = changedFields(toClientDto(before), toClientDto(after), Object.keys(input));
    if (Object.keys(diff.after).length > 0) {
      await recordAudit(db, { actor, action: 'client.updated', entityType: 'Client', entityId: clientId, ...diff });
    }
    return toClientDto(after);
  });
}

/**
 * Moves the client through its lifecycle. Activation requires somewhere to send
 * interested replies.
 */
export async function setClientStatus(t: Tenant, input: ClientStatusInput, actor: Actor): Promise<ClientDto> {
  return inTenantTx(t, async ({ db, clientId }) => {
    const before = await db.client.findFirst();
    if (!before) throw new NotFoundError('Client');
    assertTransition('Client', CLIENT_TRANSITIONS, before.status, input.status);
    if (before.status === input.status) return toClientDto(before);

    if (input.status === 'ACTIVE' && !before.forwardingEmail && !before.forwardingWebhookUrl) {
      throw new PreconditionError('Set forwardingEmail or forwardingWebhookUrl before activating the client', {
        missing: ['forwardingEmail|forwardingWebhookUrl'],
      });
    }
    if (input.status === 'ACTIVE' && before.forwardingWebhookUrl && !before.webhookSecretEnc) {
      throw new PreconditionError('Generate a webhook signing secret (POST /clients/:clientId/webhook-secret) before activating', {
        missing: ['webhookSecret'],
      });
    }

    const after = await db.client.update({ where: { id: clientId }, data: { status: input.status } });
    await recordAudit(db, {
      actor,
      action: 'client.status_changed',
      entityType: 'Client',
      entityId: clientId,
      reason: input.reason,
      before: { status: before.status },
      after: { status: after.status },
    });
    return toClientDto(after);
  });
}
