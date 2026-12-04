import { describe, expect, it } from 'vitest';
import { countWords, validateDraft } from '../../src/modules/drafting/index.js';
import { htmlToMarkdown, isAllowedByRobots } from '../../src/modules/research/index.js';

describe('isAllowedByRobots', () => {
  const robots = [
    'User-agent: *',
    'Disallow: /private',
    'Allow: /private/public',
    'Disallow: /*.pdf$',
    '',
    'User-agent: OutboundResearchBot',
    'Disallow: /about',
    '',
    'User-agent: GreedyBot',
    'Disallow: /',
  ].join('\n');

  it.each([
    ['OtherBot/1.0', '/', true],
    ['OtherBot/1.0', '/private/x', false],
    ['OtherBot/1.0', '/private/public/page', true],
    ['OtherBot/1.0', '/files/a.pdf', false],
    ['OtherBot/1.0', '/files/a.pdf?x', true],
    ['OutboundResearchBot/1.0', '/about', false],
    ['OutboundResearchBot/1.0', '/private/x', true], // its own group replaces "*"
    ['GreedyBot', '/', false],
  ])('%s %s → %s', (ua, path, allowed) => {
    expect(isAllowedByRobots(robots, ua, path)).toBe(allowed);
  });

  it('allows everything for an empty file or an empty Disallow', () => {
    expect(isAllowedByRobots('', 'Bot', '/x')).toBe(true);
    expect(isAllowedByRobots('User-agent: *\nDisallow:', 'Bot', '/x')).toBe(true);
  });
});

describe('htmlToMarkdown', () => {
  const page = `<!doctype html><html><head><title>Acme &amp; Co — Payroll for agencies</title>
    <meta name="description" content="Payroll built for creative agencies."><script>track()</script></head>
    <body><nav><a href="/">Home</a><a href="/pricing">Pricing</a></nav>
    <h1>Run payroll in minutes</h1><p>Trusted by <a href="https://x.com/c">400 agencies</a> across Europe.</p>
    <picture><source srcset="https://cdn.example/hero.webp"><img src="https://cdn.example/hero.png" alt="hero"></picture>
    <form><input name="email"><button>Sign up</button></form><footer>© Acme</footer></body></html>`;

  it('keeps title, description and body text; drops navigation, scripts, forms, footers and link targets', () => {
    const md = htmlToMarkdown(page);
    expect(md).toContain('# Acme & Co — Payroll for agencies');
    expect(md).toContain('> Payroll built for creative agencies.');
    expect(md).toContain('Run payroll in minutes');
    expect(md).toContain('Trusted by 400 agencies across Europe.');
    expect(md).not.toMatch(/track\(\)|Pricing|Sign up|© Acme|https:\/\/|!\[/);
  });

  it('truncates long pages', () => {
    const md = htmlToMarkdown(`<p>${'word '.repeat(5_000)}</p>`, 500);
    expect(md.length).toBeLessThan(530);
    expect(md).toMatch(/\[…truncated\]$/);
  });
});

describe('validateDraft', () => {
  const ok = { stepNumber: 1, subject: 'Payroll at Acme', bodyText: 'Hi Jane,\n\nShort and specific.\n\nAlex', maxWords: 125 };

  it('accepts a clean step 1 and a clean follow-up', () => {
    expect(validateDraft(ok)).toEqual([]);
    expect(validateDraft({ ...ok, stepNumber: 2, subject: null })).toEqual([]);
  });

  it('counts words, not punctuation', () => {
    expect(countWords('Hi Jane — quick one: does Q3 work? —')).toBe(7);
  });

  it.each([
    [{ bodyText: 'word '.repeat(126) }, 'over the limit of 125'],
    [{ bodyText: 'See https://acme.com' }, 'link'],
    [{ bodyText: 'Visit www.acme.com today' }, 'link'],
    [{ bodyText: '<p>Hi</p>' }, 'HTML'],
    [{ bodyText: 'Hi [First Name], how is {{company}}?' }, 'placeholder'],
    [{ bodyText: 'Subject: hello\n\nHi' }, 'Subject:'],
    [{ subject: '' }, 'needs a subject'],
    [{ subject: 'A'.repeat(81) }, 'over 80'],
    [{ subject: 'FREE MONEY NOW' }, 'all capitals'],
    [{ stepNumber: 2, subject: 'Re: hi' }, 'follow-ups have no subject'],
  ])('flags %o', (change, message) => {
    const issues = validateDraft({ ...ok, ...change });
    expect(issues.map((i) => i.message).join(' | ')).toContain(message);
  });
});
