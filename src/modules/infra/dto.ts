import type { Mailbox } from '../../generated/prisma/client.js';

/** API shape of a mailbox: credentials never leave the database. */
export function toMailboxDto(m: Mailbox) {
  const { credCiphertext: _c, credIv: _i, credAuthTag: _t, credKeyVersion: _v, ...rest } = m;
  return rest;
}

export type MailboxDto = ReturnType<typeof toMailboxDto>;
