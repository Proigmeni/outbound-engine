import { randomBytes } from 'node:crypto';
import { inTenantTx, type Tenant } from '../../db/tenant.js';
import type { Deps } from '../../deps.js';
import type { SealedSecret } from '../../lib/crypto.js';
import { recordAudit, type Actor } from '../audit/index.js';

/**
 * Generates (or replaces) the client's webhook signing secret. It is stored sealed
 * and returned only here, once: the operator passes it to the client so they can
 * verify the `x-outbound-signature` header.
 */
export async function rotateWebhookSecret(t: Tenant, deps: Pick<Deps, 'box'>, actor: Actor): Promise<{ secret: string }> {
  const secret = `whsec_${randomBytes(32).toString('base64url')}`;
  const sealed = JSON.stringify(deps.box.seal(secret));
  await inTenantTx(t, async ({ db, clientId }) => {
    await db.client.update({ where: { id: clientId }, data: { webhookSecretEnc: sealed } });
    await recordAudit(db, { actor, action: 'client.webhook_secret_rotated', entityType: 'Client', entityId: clientId });
  });
  return { secret };
}

export function openWebhookSecret(deps: Pick<Deps, 'box'>, sealedJson: string): string {
  return deps.box.open<string>(JSON.parse(sealedJson) as SealedSecret);
}
