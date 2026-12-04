import { NotImplementedError } from '../../lib/errors.js';
import type { InfraProviderAdapter } from './types.js';

/** Placeholder for automated provisioning through Icemail. Out of scope for v1. */
export class IcemailAdapter implements InfraProviderAdapter {
  readonly key = 'icemail';
  provisionDomain(): never {
    throw new NotImplementedError('Icemail provisioning');
  }
  getDomainStatus(): never {
    throw new NotImplementedError('Icemail provisioning');
  }
  provisionMailboxes(): never {
    throw new NotImplementedError('Icemail provisioning');
  }
  retireMailbox(): never {
    throw new NotImplementedError('Icemail provisioning');
  }
  retireDomain(): never {
    throw new NotImplementedError('Icemail provisioning');
  }
}
