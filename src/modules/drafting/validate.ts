export interface DraftIssue {
  field: 'subject' | 'body';
  message: string;
}

export interface DraftContent {
  stepNumber: number;
  subject: string | null;
  bodyText: string;
  maxWords: number;
}

/** Words = whitespace-separated tokens containing a letter or digit ("—" and "-" do not count). */
export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** Tidies model output: line endings, trailing spaces, runs of blank lines. */
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const HTML = /<\/?[a-z][^>]*>/i;
const URL = /\bhttps?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]/i;
const PLACEHOLDER = /\{\{|\}\}|\[(?:first ?name|last ?name|name|company|your name|title|insert[^\]]*)\]|<(?:first ?name|company)>/i;

/**
 * The rules every draft must pass before it can be APPROVED, whether approved by
 * an operator or automatically. Plain text only, within the step's word limit, no
 * links (deliverability), no unfilled placeholders. Step 1 has a subject; follow-ups
 * have none (they are sent as "Re: <step 1 subject>" in the same thread).
 */
export function validateDraft(d: DraftContent): DraftIssue[] {
  const issues: DraftIssue[] = [];
  const body = d.bodyText.trim();
  const words = countWords(body);

  if (!body) issues.push({ field: 'body', message: 'body is empty' });
  if (words > d.maxWords) issues.push({ field: 'body', message: `${words} words, over the limit of ${d.maxWords}` });
  if (HTML.test(body)) issues.push({ field: 'body', message: 'contains HTML; drafts are plain text' });
  if (URL.test(body)) issues.push({ field: 'body', message: 'contains a link; cold emails are sent without links' });
  if (PLACEHOLDER.test(body)) issues.push({ field: 'body', message: 'contains an unfilled placeholder' });
  if (/^\s*subject\s*:/im.test(body)) issues.push({ field: 'body', message: 'body contains a "Subject:" line' });

  if (d.stepNumber === 1) {
    const subject = d.subject?.trim() ?? '';
    if (!subject) issues.push({ field: 'subject', message: 'step 1 needs a subject' });
    else {
      if (subject.length > 80) issues.push({ field: 'subject', message: `subject is ${subject.length} characters, over 80` });
      if (/[\r\n]/.test(subject)) issues.push({ field: 'subject', message: 'subject must be one line' });
      if (URL.test(subject) || HTML.test(subject) || PLACEHOLDER.test(subject)) {
        issues.push({ field: 'subject', message: 'subject contains a link, HTML or a placeholder' });
      }
      const letters = subject.replace(/[^\p{L}]/gu, '');
      if (letters.length >= 6 && letters === letters.toUpperCase()) issues.push({ field: 'subject', message: 'subject is all capitals' });
    }
  } else if (d.subject) {
    issues.push({ field: 'subject', message: 'follow-ups have no subject; they reply in the step 1 thread' });
  }
  return issues;
}

export function describeIssues(issues: DraftIssue[]): string {
  return issues.map((i) => `${i.field}: ${i.message}`).join('; ');
}
