import { IcemailAdapter, ManualInfraAdapter, type InfraProviderAdapter } from './adapters/infra-provider/index.js';
import { ImapFlowReader, type MailboxReader } from './adapters/imap/index.js';
import { NodeDnsResolver, type DnsResolver } from './adapters/dns/index.js';
import { createNotifier, type OperatorNotifier } from './adapters/notifier/index.js';
import { NodemailerTransport, type MailTransport } from './adapters/smtp/index.js';
import { credentialKeysFromEnv, env } from './config/env.js';
import { SecretBox } from './lib/crypto.js';

/**
 * Every external dependency, built once per process. Modules take the narrow
 * slice they need (e.g. `Pick<Deps, 'resolver'>`); tests pass mocks.
 */
export interface Deps {
  box: SecretBox;
  transport: MailTransport;
  reader: MailboxReader;
  resolver: DnsResolver;
  notifier: OperatorNotifier;
  /** Keyed by Domain.infraProvider. */
  infraProviders: ReadonlyMap<string, InfraProviderAdapter>;
  now: () => Date;
}

export function depsFromEnv(): Deps {
  return {
    box: new SecretBox(credentialKeysFromEnv(), env().CREDENTIAL_KEY_ACTIVE_VERSION),
    transport: new NodemailerTransport(),
    reader: new ImapFlowReader(),
    resolver: new NodeDnsResolver(),
    notifier: createNotifier(env().NOTIFIER),
    infraProviders: new Map<string, InfraProviderAdapter>([
      ['manual', new ManualInfraAdapter()],
      ['icemail', new IcemailAdapter()],
    ]),
    now: () => new Date(),
  };
}
