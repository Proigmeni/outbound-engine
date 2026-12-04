/**
 * Provisions sending domains and mailboxes. v1 ships ManualInfraAdapter (the
 * operator supplies everything through admin endpoints); IcemailAdapter plugs
 * in later without touching core logic.
 */
export type MailProvider = 'GOOGLE_WORKSPACE' | 'MICROSOFT_365' | 'OTHER';

export interface DnsRecord {
  type: 'TXT' | 'MX' | 'CNAME' | 'A';
  host: string;
  value: string;
  priority?: number;
}

export interface DomainRequest {
  clientId: string;
  /** Lookalike domain to register, e.g. "tryclient.com". */
  domainName: string;
  /** 301 target: the client's main site. */
  redirectUrl?: string;
  mailProvider: MailProvider;
}

export interface ProvisionedDomain {
  domainName: string;
  /** Provider-side tenant / order id, stored on Domain.providerRef. */
  providerRef?: string;
  dkimSelector?: string;
  /** Records the provider set (or, for manual, the operator must set). */
  dnsRecords: DnsRecord[];
  raw?: unknown;
}

export interface MailboxRequest {
  clientId: string;
  domainName: string;
  providerRef?: string;
  localPart: string;
  displayName: string;
}

/** Plaintext credentials. Encrypt with SecretBox immediately; never log or persist as-is. */
export interface ProvisionedMailbox {
  email: string;
  displayName: string;
  smtp: { host: string; port: number; secure: boolean };
  imap: { host: string; port: number };
  username: string;
  smtpPassword: string;
  imapPassword: string;
  raw?: unknown;
}

export type ProvisioningStatus = 'PENDING' | 'READY' | 'FAILED';

export interface InfraProviderAdapter {
  /** Stored on Domain.infraProvider: "manual" | "icemail" | ... */
  readonly key: string;
  provisionDomain(req: DomainRequest): Promise<ProvisionedDomain>;
  getDomainStatus(providerRef: string): Promise<ProvisioningStatus>;
  provisionMailboxes(reqs: MailboxRequest[]): Promise<ProvisionedMailbox[]>;
  retireMailbox(email: string): Promise<void>;
  retireDomain(domainName: string): Promise<void>;
}
