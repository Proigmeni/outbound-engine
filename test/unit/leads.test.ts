import { describe, expect, it } from 'vitest';
import { CsvLeadSource, type RawLead } from '../../src/adapters/lead-source/index.js';
import { icpCriteriaSchema } from '../../src/modules/clients/schemas.js';
import { evaluateIcpRules, normalizeLead } from '../../src/modules/leads/index.js';

async function collect(it: AsyncIterable<RawLead[]>): Promise<RawLead[]> {
  const out: RawLead[] = [];
  for await (const batch of it) out.push(...batch);
  return out;
}

describe('CsvLeadSource', () => {
  it('maps common header names, handles quoting and a BOM, and keeps the raw row', async () => {
    const csv =
      '﻿Email Address,First Name,Last Name,Job Title,Company Name,Website,Person Linkedin Url,Extra\n' +
      'Jane@Acme.com,Jane,Doe,"Head of Sales, EMEA",Acme,acme.com,https://linkedin.com/in/jane,keep me\n';
    const [lead] = await collect(new CsvLeadSource().fetch({ csv }));
    expect(lead).toMatchObject({
      email: 'Jane@Acme.com',
      firstName: 'Jane',
      lastName: 'Doe',
      title: 'Head of Sales, EMEA',
      companyName: 'Acme',
      companyWebsite: 'acme.com',
      linkedinUrl: 'https://linkedin.com/in/jane',
    });
    expect(lead!.raw).toMatchObject({ Extra: 'keep me' });
  });

  it('yields batches', async () => {
    const csv = 'email\n' + Array.from({ length: 5 }, (_, i) => `u${i}@acme.com`).join('\n');
    const batches: RawLead[][] = [];
    for await (const b of new CsvLeadSource().fetch({ csv, batchSize: 2 })) batches.push(b);
    expect(batches.map((b) => b.length)).toEqual([2, 2, 1]);
  });

  it('rejects a file without an email column or with broken quoting', async () => {
    await expect(collect(new CsvLeadSource().fetch({ csv: 'name,company\nJane,Acme\n' }))).rejects.toThrow(/no email column/);
    await expect(collect(new CsvLeadSource().fetch({ csv: 'email,name\n"a@b.com,Jane\n' }))).rejects.toThrow(/Could not parse CSV/);
  });
});

describe('normalizeLead', () => {
  it('normalises email, website and company domain', () => {
    const r = normalizeLead({ email: ' Jane@EU.Acme.co.uk ', companyWebsite: 'www.acme.co.uk/about', title: '  Head   of Sales ', raw: {} });
    expect(r).toMatchObject({
      lead: {
        email: 'jane@eu.acme.co.uk',
        emailDomain: 'eu.acme.co.uk',
        companyWebsite: 'https://www.acme.co.uk',
        companyDomain: 'acme.co.uk',
        title: 'Head of Sales',
      },
    });
  });

  it('does not take a company domain from a consumer mailbox', () => {
    const r = normalizeLead({ email: 'jane@gmail.com', raw: {} });
    expect(r).toMatchObject({ lead: { companyDomain: null, companyWebsite: null } });
    const withSite = normalizeLead({ email: 'jane@gmail.com', companyDomain: 'acme.com', raw: {} });
    expect(withSite).toMatchObject({ lead: { companyDomain: 'acme.com', companyWebsite: 'https://acme.com' } });
  });

  it('drops an unknown time zone and rejects bad emails', () => {
    expect(normalizeLead({ email: 'a@acme.com', timezone: 'Mars/Base', raw: {} })).toMatchObject({ lead: { timezone: null } });
    expect(normalizeLead({ email: 'nope', raw: {} })).toEqual({ error: 'invalid email address' });
    expect(normalizeLead({ email: '', raw: {} })).toEqual({ error: 'missing email address' });
  });
});

describe('evaluateIcpRules', () => {
  const criteria = icpCriteriaSchema.parse({
    description: 'Sales leaders at SaaS companies',
    includeTitleKeywords: ['sales', 'revenue'],
    excludeTitleKeywords: ['intern', 'assistant'],
    industries: ['software', 'saas'],
    excludeIndustries: ['government'],
  });

  it.each([
    [{ title: 'VP Sales', industry: 'Computer Software' }, true],
    [{ title: 'Chief Revenue Officer', industry: null }, true],
    [{ title: null, industry: null }, true],
    [{ title: 'Sales Intern', industry: 'SaaS' }, false],
    [{ title: 'Head of Marketing', industry: 'SaaS' }, false],
    [{ title: 'VP Sales', industry: 'Government Administration' }, false],
    [{ title: 'VP Sales', industry: 'Retail' }, false],
    // Whole words only: "intern" must not exclude "International", "sales" must not match "wholesale".
    [{ title: 'Head of International Sales', industry: 'SaaS' }, true],
    [{ title: 'Wholesale Manager', industry: 'SaaS' }, false],
    [{ title: 'VP, Sales & Revenue', industry: 'B2B Software' }, true],
  ])('%o → %s', (lead, passed) => {
    expect(evaluateIcpRules(criteria, lead).passed).toBe(passed);
  });

  it('does not match a short keyword inside a longer word', () => {
    const cto = icpCriteriaSchema.parse({ description: 'x', includeTitleKeywords: ['cto'] });
    expect(evaluateIcpRules(cto, { title: 'Director of Engineering', industry: null }).passed).toBe(false);
    expect(evaluateIcpRules(cto, { title: 'Co-founder & CTO', industry: null }).passed).toBe(true);
  });

  it('passes everything when no rules are set', () => {
    const open = icpCriteriaSchema.parse({ description: 'anyone' });
    expect(evaluateIcpRules(open, { title: 'Intern', industry: 'Government' }).passed).toBe(true);
  });
});
