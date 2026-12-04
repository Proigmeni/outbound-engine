import { NotImplementedError } from '../../lib/errors.js';
import type { LeadSourceAdapter, RawLead } from './types.js';

/** Placeholder: Apollo people search → RawLead batches. */
export class ApolloLeadSource implements LeadSourceAdapter<{ query: unknown }> {
  readonly source = 'APOLLO' as const;
  // eslint-disable-next-line require-yield
  async *fetch(): AsyncIterable<RawLead[]> {
    throw new NotImplementedError('Apollo lead source');
  }
}

/** Placeholder: web scraper → RawLead batches. */
export class ScraperLeadSource implements LeadSourceAdapter<{ url: string }> {
  readonly source = 'SCRAPER' as const;
  // eslint-disable-next-line require-yield
  async *fetch(): AsyncIterable<RawLead[]> {
    throw new NotImplementedError('Scraper lead source');
  }
}
