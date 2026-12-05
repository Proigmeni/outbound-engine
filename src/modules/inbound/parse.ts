import { simpleParser, type AddressObject, type ParsedMail } from 'mailparser';

export interface Bounce {
  /** 5.x.x / "failed": the address does not work. 4.x.x / "delayed": still being retried. */
  hard: boolean;
  recipient: string | null;
  status: string | null;
  diagnostic: string | null;
  /** Message-ID of our message that bounced, from the returned headers. */
  originalMessageId: string | null;
}

export interface ParsedInbound {
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  fromEmail: string;
  subject: string | null;
  /** Full plain text (capped). */
  text: string;
  /** The new part of a reply: quoted history and signatures removed (capped). */
  replyText: string;
  date: Date | null;
  autoReply: boolean;
  bounce: Bounce | null;
  headers: Record<string, string>;
}

const MAX_TEXT = 20_000;
const MAX_REPLY = 4_000;
const KEPT_HEADERS = ['auto-submitted', 'x-autoreply', 'x-autorespond', 'precedence', 'x-failed-recipients', 'content-type', 'return-path'];

function firstAddress(a: AddressObject | AddressObject[] | undefined): string {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  return (list[0]?.value[0]?.address ?? '').toLowerCase();
}

const ids = (v: string | string[] | undefined): string[] =>
  (Array.isArray(v) ? v : v ? v.split(/\s+/) : []).map((s) => s.trim()).filter((s) => /^<[^>]+>$/.test(s));

/** Parses a raw RFC 822 message into what inbound processing needs. */
export async function parseInbound(source: Buffer): Promise<ParsedInbound> {
  const mail = await simpleParser(source, { skipHtmlToText: false, skipImageLinks: true, skipTextLinks: true });
  const headers: Record<string, string> = {};
  for (const key of KEPT_HEADERS) {
    const v = mail.headers.get(key);
    if (v !== undefined) headers[key] = typeof v === 'string' ? v : JSON.stringify(v).slice(0, 500);
  }
  const text = (mail.text ?? '').slice(0, MAX_TEXT);
  const fromEmail = firstAddress(mail.from);
  const subject = mail.subject ?? null;

  return {
    messageId: mail.messageId ?? null,
    inReplyTo: ids(mail.inReplyTo)[0] ?? null,
    references: ids(mail.references),
    fromEmail,
    subject,
    text,
    replyText: extractReply(text),
    date: mail.date ?? null,
    autoReply: isAutoReply(mail, subject),
    bounce: detectBounce(mail, fromEmail, subject, text),
    headers,
  };
}

function isAutoReply(mail: ParsedMail, subject: string | null): boolean {
  const h = (k: string) => String(mail.headers.get(k) ?? '').toLowerCase();
  if (h('auto-submitted') && h('auto-submitted') !== 'no') return true;
  if (mail.headers.has('x-autoreply') || mail.headers.has('x-autorespond')) return true;
  if (/^(auto_reply|auto-reply)$/.test(h('precedence'))) return true;
  return /^(automatic reply|auto(matic)?[- ]?reply|out of (the )?office|abwesenheitsnotiz|réponse automatique)\b/i.test(subject ?? '');
}

/**
 * Delivery Status Notifications (RFC 3464: multipart/report with a
 * message/delivery-status part) are parsed properly; obvious non-standard bounce
 * messages from MAILER-DAEMON/postmaster are recognised heuristically.
 */
function detectBounce(mail: ParsedMail, fromEmail: string, subject: string | null, text: string): Bounce | null {
  const dsnPart = mail.attachments.find((a) => /message\/(global-)?delivery-status/i.test(a.contentType));
  const originalPart = mail.attachments.find((a) => /^(message\/rfc822|text\/rfc822-headers|message\/global(-headers)?)$/i.test(a.contentType));
  const originalMessageId = originalPart ? (/^message-id:\s*(<[^>]+>)/im.exec(originalPart.content.toString('utf8'))?.[1] ?? null) : null;

  // mailparser inlines a message/delivery-status part into the text rather than listing it
  // as an attachment, so read the structured fields from wherever they are.
  const dsnText = dsnPart ? dsnPart.content.toString('utf8') : /^(Final|Original)-Recipient:/im.test(text) && /^Action:/im.test(text) ? text : null;
  if (dsnText) {
    // Per-recipient fields follow a blank line after the per-message fields; take the first failed/delayed recipient.
    const fields = dsnText
      .replace(/\r\n/g, '\n')
      .split(/\n\s*\n/)
      .map((block) => {
        const get = (name: string) => new RegExp(`^${name}:\\s*(?:[\\w-]+;\\s*)?(.+(?:\\n[ \\t].+)*)$`, 'im').exec(block)?.[1]?.replace(/\n[ \t]+/g, ' ').trim() ?? null;
        return { recipient: get('Final-Recipient') ?? get('Original-Recipient'), action: get('Action')?.toLowerCase() ?? null, status: get('Status'), diagnostic: get('Diagnostic-Code') };
      })
      .filter((r) => r.action);
    const r = fields.find((f) => f.action === 'failed') ?? fields.find((f) => f.action === 'delayed') ?? fields[0];
    if (!r || r.action === 'delivered' || r.action === 'relayed' || r.action === 'expanded') return null;
    return {
      hard: r.action === 'failed' && !/^4\./.test(r.status ?? ''),
      recipient: r.recipient?.toLowerCase() ?? null,
      status: r.status,
      diagnostic: r.diagnostic,
      originalMessageId,
    };
  }

  const fromDaemon = /^(mailer-daemon|postmaster)@/i.test(fromEmail);
  const bounceSubject = /(undeliverable|undelivered|delivery status notification|delivery (has )?failed|mail delivery (failed|subsystem)|returned mail|failure notice|could not be delivered)/i.test(subject ?? '');
  if (!fromDaemon && !bounceSubject) return null;
  if (!fromDaemon && !/(mailer-daemon|postmaster|mail delivery)/i.test(`${fromEmail} ${text.slice(0, 500)}`)) return null;

  const status = /\b([45]\.\d{1,3}\.\d{1,3})\b/.exec(text)?.[1] ?? null;
  const soft = /^4\./.test(status ?? '') || /\b(delayed|will (continue to )?retry|temporar)/i.test(`${subject} ${text.slice(0, 2000)}`);
  const failed = String(mail.headers.get('x-failed-recipients') ?? '').split(',')[0]?.trim() || null;
  const recipient = failed ?? /(?:to|recipient|address)[^\n@]{0,40}?<?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)>?/i.exec(text)?.[1] ?? null;
  return { hard: !soft, recipient: recipient?.toLowerCase() ?? null, status, diagnostic: text.slice(0, 300).trim() || null, originalMessageId };
}

/**
 * The prospect's own words: cut at the first quoted-history marker ("On … wrote:",
 * "-----Original Message-----", an Outlook "From:" header block), drop ">" lines
 * and anything after a "-- " signature delimiter.
 */
export function extractReply(text: string): string {
  let body = text.replace(/\r\n/g, '\n');
  const markers = [
    /\n[^\n]*\bOn\b[^\n]{0,200}(?:\n[^\n]{0,200})?\bwrote:\s*\n/,
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\n_{5,}\s*\n\s*From:/,
    /\n\s*From:\s[^\n]+\n\s*(Sent|Date):\s/,
    /\nAm [^\n]{0,200}schrieb[^\n]{0,100}:\s*\n/,
    /\nLe [^\n]{0,200}a écrit\s*:\s*\n/,
  ];
  for (const m of markers) {
    const hit = m.exec(`\n${body}`);
    if (hit) body = `\n${body}`.slice(0, hit.index).trimStart();
  }
  body = body
    .split('\n')
    .filter((l) => !l.startsWith('>'))
    .join('\n');
  body = body.split(/\n-- \n/)[0]!;
  return body.trim().slice(0, MAX_REPLY);
}
