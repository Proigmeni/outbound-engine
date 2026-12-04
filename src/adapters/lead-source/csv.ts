import { parse } from 'csv-parse/sync';
import { ValidationError } from '../../lib/errors.js';
import type { LeadSourceAdapter, RawLead } from './types.js';

export const MAX_CSV_ROWS = 20_000;

/** Normalised header → RawLead field. Headers are lower-cased with non-alphanumerics removed. */
const HEADER_ALIASES: Record<string, keyof Omit<RawLead, 'raw'>> = {
  email: 'email',
  emailaddress: 'email',
  workemail: 'email',
  firstname: 'firstName',
  first: 'firstName',
  lastname: 'lastName',
  last: 'lastName',
  surname: 'lastName',
  title: 'title',
  jobtitle: 'title',
  position: 'title',
  company: 'companyName',
  companyname: 'companyName',
  organization: 'companyName',
  organisation: 'companyName',
  account: 'companyName',
  companydomain: 'companyDomain',
  domain: 'companyDomain',
  website: 'companyWebsite',
  companywebsite: 'companyWebsite',
  url: 'companyWebsite',
  linkedin: 'linkedinUrl',
  linkedinurl: 'linkedinUrl',
  personlinkedinurl: 'linkedinUrl',
  industry: 'industry',
  timezone: 'timezone',
  tz: 'timezone',
};

const normaliseHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

export interface CsvInput {
  csv: string;
  batchSize?: number;
}

/**
 * CSV exports (Apollo, Sales Navigator tools, spreadsheets). Columns are matched
 * by common header names; unrecognised columns are kept in `raw`.
 */
export class CsvLeadSource implements LeadSourceAdapter<CsvInput> {
  readonly source = 'CSV' as const;

  async *fetch(input: CsvInput): AsyncIterable<RawLead[]> {
    let rows: Array<Record<string, string>>;
    try {
      rows = parse(input.csv, { columns: true, skip_empty_lines: true, trim: true, bom: true, relax_column_count: true });
    } catch (err) {
      throw new ValidationError(`Could not parse CSV: ${(err as Error).message}`);
    }
    if (rows.length > MAX_CSV_ROWS) throw new ValidationError(`CSV has ${rows.length} rows; the limit is ${MAX_CSV_ROWS} per import`);
    if (rows.length > 0 && !Object.keys(rows[0]!).some((h) => HEADER_ALIASES[normaliseHeader(h)] === 'email')) {
      throw new ValidationError('CSV has no email column (expected a header such as "email" or "Email Address")');
    }

    const size = input.batchSize ?? 500;
    for (let i = 0; i < rows.length; i += size) {
      yield rows.slice(i, i + size).map(toRawLead);
    }
  }
}

function toRawLead(row: Record<string, string>): RawLead {
  const lead: Partial<RawLead> = { raw: row };
  for (const [header, value] of Object.entries(row)) {
    const field = HEADER_ALIASES[normaliseHeader(header)];
    if (field && value && lead[field] === undefined) lead[field] = value;
  }
  return { email: '', ...lead, raw: row } as RawLead;
}
