/** One lead as produced by any ingestion source, before dedupe and normalisation. */
export interface RawLead {
  email: string;
  firstName?: string;
  lastName?: string;
  title?: string;
  companyName?: string;
  companyDomain?: string;
  companyWebsite?: string;
  linkedinUrl?: string;
  industry?: string;
  timezone?: string;
  /** Original row / API object; stored on Lead.rawPayload. */
  raw: unknown;
}

/** CSV, web scraper, Apollo, ... `input` is source-specific (file path, search query, ...). */
export interface LeadSourceAdapter<Input = unknown> {
  readonly source: 'CSV' | 'SCRAPER' | 'APOLLO' | 'MANUAL';
  /** Streams leads in batches so large imports never sit fully in memory. */
  fetch(input: Input): AsyncIterable<RawLead[]>;
}
