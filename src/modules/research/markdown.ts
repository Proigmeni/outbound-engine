import TurndownService from 'turndown';

const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', codeBlockStyle: 'fenced' });
turndown.remove(['script', 'style', 'noscript', 'svg', 'iframe', 'form', 'button', 'nav', 'footer', 'header', 'head', 'img', 'video', 'audio', 'canvas', 'template']);
// Links become their text and images disappear: URLs add tokens and nothing the drafter should use.
turndown.addRule('linkText', { filter: 'a', replacement: (content) => content });
turndown.addRule('noImages', { filter: ['img', 'picture', 'source'], replacement: () => '' });

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

/**
 * Converts a company web page to compact Markdown for the drafter: title and meta
 * description first, then the visible body text without navigation, scripts,
 * forms, images or link targets. Capped at `maxChars`.
 */
export function htmlToMarkdown(html: string, maxChars = 6_000): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim();
  const description =
    /<meta[^>]+name=["']description["'][^>]*content=["']([^"']*)["']/i.exec(html)?.[1] ??
    /<meta[^>]+content=["']([^"']*)["'][^>]*name=["']description["']/i.exec(html)?.[1];

  let body: string;
  try {
    body = turndown.turndown(html);
  } catch {
    body = html.replace(/<[^>]+>/g, ' ');
  }
  body = body
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  const head = [title && `# ${decodeEntities(title)}`, description && `> ${decodeEntities(description.trim())}`].filter(Boolean).join('\n\n');
  const out = [head, body].filter(Boolean).join('\n\n');
  return out.length > maxChars ? `${out.slice(0, maxChars).trimEnd()}\n\n[…truncated]` : out;
}
