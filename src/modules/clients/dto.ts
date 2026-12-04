import type { Client } from '../../generated/prisma/client.js';

/** API shape of a client. Never exposes the sealed webhook secret. */
export function toClientDto(client: Client) {
  const { webhookSecretEnc, ...rest } = client;
  return { ...rest, hasWebhookSecret: webhookSecretEnc !== null };
}

export type ClientDto = ReturnType<typeof toClientDto>;
