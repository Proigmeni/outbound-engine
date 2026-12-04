import { WebFetchError, type WebFetcher } from '../../adapters/web/types.js';
import type { Tenant } from '../../db/tenant.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { htmlToMarkdown } from './markdown.js';
import { isAllowedByRobots } from './robots.js';

const PAGE_PATHS = ['/', '/about'];
const ABOUT_FALLBACK = '/about-us';
const REUSE_DAYS = 30;
const MAX_PAGE_CHARS = 6_000;
/** Real homepages run to ~2 MB, mostly inline styles before the text; 1 MB cut some off mid-<head>. */
const MAX_PAGE_BYTES = 3_000_000;

export interface PageResult {
  url: string;
  finalUrl?: string;
  status?: number;
  chars?: number;
  skipped?: 'robots' | 'not_html' | 'http_error';
  error?: string;
  /** The failure may go away on retry (timeout, network). */
  transient?: boolean;
}

function isTransient(err: unknown): boolean {
  return err instanceof WebFetchError && (err.reason === 'timeout' || err.reason === 'network');
}

export type ResearchOutcome =
  | { status: 'RESEARCHED'; chars: number; reusedFrom?: string }
  | { status: 'SKIPPED' };

/**
 * The site could not be reached (timeout, network error, 5xx). Thrown so the queue
 * retries; on the final attempt the lead is settled without research instead.
 */
export class ResearchRetryableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResearchRetryableError';
  }
}

/**
 * Lead pipeline stage 4, for one QUALIFIED lead: fetch the company homepage and
 * /about page (respecting robots.txt), convert them to Markdown and store it on
 * the lead. Research for a company is reused across the client's leads for 30
 * days. A site that cannot be read still moves the lead to RESEARCHED, with no
 * Markdown: the drafter then works from the lead's own fields.
 */
export async function researchLead(
  t: Tenant,
  deps: { web: WebFetcher; now: () => Date },
  leadId: string,
  opts: { finalAttempt?: boolean } = { finalAttempt: true },
): Promise<ResearchOutcome> {
  const lead = await t.db.lead.findUnique({ where: { id: leadId } });
  if (!lead || lead.status !== 'QUALIFIED') return { status: 'SKIPPED' };
  const now = deps.now();

  const settle = async (markdown: string | null, payload: Record<string, unknown>) => {
    const res = await t.db.lead.updateMany({
      where: { id: leadId, status: 'QUALIFIED' },
      data: { status: 'RESEARCHED', researchMarkdown: markdown, researchPayload: payload as Prisma.InputJsonValue, researchedAt: now },
    });
    return res.count === 1;
  };

  if (lead.companyDomain) {
    const recent = await t.db.lead.findFirst({
      where: {
        id: { not: leadId },
        companyDomain: lead.companyDomain,
        researchMarkdown: { not: null },
        researchedAt: { gte: new Date(now.getTime() - REUSE_DAYS * 86_400_000) },
      },
      orderBy: { researchedAt: 'desc' },
      select: { id: true, researchMarkdown: true },
    });
    if (recent?.researchMarkdown) {
      const ok = await settle(recent.researchMarkdown, { reusedFrom: recent.id, fetchedAt: now.toISOString() });
      return ok ? { status: 'RESEARCHED', chars: recent.researchMarkdown.length, reusedFrom: recent.id } : { status: 'SKIPPED' };
    }
  }

  const site = lead.companyWebsite ?? (lead.companyDomain ? `https://${lead.companyDomain}` : null);
  if (!site) {
    return (await settle(null, { error: 'no company website or domain' })) ? { status: 'RESEARCHED', chars: 0 } : { status: 'SKIPPED' };
  }
  const origin = new URL(site).origin;

  // robots.txt: 4xx means no rules; 5xx or unreachable means "assume disallowed" (RFC 9309).
  let robots = '';
  let robotsState: 'none' | 'loaded' | 'unreachable' = 'none';
  try {
    const r = await deps.web.fetch(`${origin}/robots.txt`, { maxBytes: 256_000 });
    if (r.status >= 200 && r.status < 300) {
      robots = r.body;
      robotsState = 'loaded';
    } else if (r.status >= 500) {
      robotsState = 'unreachable';
    }
  } catch (err) {
    if (!opts.finalAttempt && isTransient(err)) throw new ResearchRetryableError(`robots.txt: ${(err as Error).message}`);
    robotsState = 'unreachable';
  }
  if (robotsState === 'unreachable' && !opts.finalAttempt) throw new ResearchRetryableError(`${origin}/robots.txt returned a server error`);

  const pages: PageResult[] = [];
  const sections: string[] = [];
  if (robotsState !== 'unreachable') {
    for (const path of PAGE_PATHS) {
      let result = await fetchPage(deps.web, origin, path, robots);
      if (path === '/about' && result.status === 404) result = await fetchPage(deps.web, origin, ABOUT_FALLBACK, robots);
      pages.push(result.page);
      if (result.markdown) sections.push(`## Page: ${new URL(result.page.finalUrl ?? result.page.url).pathname}\n\n${result.markdown}`);
    }
  }

  const home = pages[0];
  const homeTransient = home && (home.transient === true || (home.status !== undefined && home.status >= 500));
  if (!opts.finalAttempt && sections.length === 0 && homeTransient) {
    throw new ResearchRetryableError(`${origin}: ${home.error ?? `HTTP ${home.status}`}`);
  }

  const markdown = sections.length > 0 ? sections.join('\n\n') : null;
  const ok = await settle(markdown, { origin, robots: robotsState, pages, fetchedAt: now.toISOString() });
  return ok ? { status: 'RESEARCHED', chars: markdown?.length ?? 0 } : { status: 'SKIPPED' };
}

async function fetchPage(
  web: WebFetcher,
  origin: string,
  path: string,
  robots: string,
): Promise<{ page: PageResult; markdown?: string; status?: number }> {
  const url = `${origin}${path}`;
  if (!isAllowedByRobots(robots, web.userAgent, path)) return { page: { url, skipped: 'robots' } };
  try {
    const res = await web.fetch(url, { maxBytes: MAX_PAGE_BYTES });
    const page: PageResult = { url, finalUrl: res.finalUrl, status: res.status };
    if (res.status >= 400) return { page: { ...page, skipped: 'http_error' }, status: res.status };
    if (!/text\/html|application\/xhtml/i.test(res.contentType)) return { page: { ...page, skipped: 'not_html' }, status: res.status };
    const markdown = htmlToMarkdown(res.body, MAX_PAGE_CHARS);
    return { page: { ...page, chars: markdown.length }, markdown, status: res.status };
  } catch (err) {
    return { page: { url, error: (err as Error).message, transient: isTransient(err) } };
  }
}
