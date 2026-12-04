import { PreconditionError } from '../../lib/errors.js';
import type {
  DnsRecord,
  DomainRequest,
  InfraProviderAdapter,
  MailboxRequest,
  ProvisionedDomain,
  ProvisionedMailbox,
  ProvisioningStatus,
} from './types.js';

/**
 * v1 provider for clients 1–5. Nothing is automated: the operator buys the domain,
 * creates the Google Workspace mailboxes and sets DNS by hand, then registers them
 * through the API. `provisionDomain` returns the records the operator must set.
 */
export class ManualInfraAdapter implements InfraProviderAdapter {
  readonly key = 'manual';

  async provisionDomain(req: DomainRequest): Promise<ProvisionedDomain> {
    return { domainName: req.domainName, dkimSelector: 'google', dnsRecords: expectedRecords(req) };
  }

  async getDomainStatus(): Promise<ProvisioningStatus> {
    return 'READY';
  }

  async provisionMailboxes(_reqs: MailboxRequest[]): Promise<ProvisionedMailbox[]> {
    throw new PreconditionError(
      'The manual provider cannot create mailboxes: create them in Google Workspace and register each one with its app passwords',
    );
  }

  async retireMailbox(): Promise<void> {
    // Nothing to do: the operator deletes the mailbox in Google Workspace.
  }

  async retireDomain(): Promise<void> {
    // Nothing to do: the operator lets the domain lapse.
  }
}

/** Google Workspace sending records. DKIM's key comes from the Workspace admin console. */
export function expectedRecords(req: Pick<DomainRequest, 'domainName'>): DnsRecord[] {
  const d = req.domainName;
  return [
    { type: 'TXT', host: d, value: 'v=spf1 include:_spf.google.com ~all' },
    { type: 'TXT', host: `google._domainkey.${d}`, value: 'v=DKIM1; k=rsa; p=<public key from Google Workspace admin>' },
    { type: 'TXT', host: `_dmarc.${d}`, value: `v=DMARC1; p=none; rua=mailto:dmarc@${d}` },
    { type: 'MX', host: d, value: 'smtp.google.com', priority: 1 },
  ];
}
