import { describe, expect, it } from 'vitest';
import { extractReply, parseInbound } from '../../src/modules/inbound/parse.js';

const crlf = (s: string) => Buffer.from(s.replace(/\r?\n/g, '\r\n'));

/** Shape of a Gmail DSN (RFC 3464 multipart/report). */
const gmailDsn = (action = 'failed', status = '5.1.1') =>
  crlf(`Return-Path: <>
From: Mail Delivery Subsystem <mailer-daemon@googlemail.com>
To: alex@try.example
Subject: Delivery Status Notification (Failure)
Message-ID: <dsn-1@mx.google.com>
Auto-Submitted: auto-replied
Content-Type: multipart/report; report-type=delivery-status; boundary="b1"

--b1
Content-Type: text/plain; charset="UTF-8"

Address not found
Your message wasn't delivered to jane@prospect.example because the address couldn't be found.

--b1
Content-Type: message/delivery-status

Reporting-MTA: dns; googlemail.com
Arrival-Date: Mon, 02 Mar 2026 15:00:00 -0800 (PST)

Final-Recipient: rfc822; jane@prospect.example
Action: ${action}
Status: ${status}
Remote-MTA: dns; mx.prospect.example. (1.2.3.4)
Diagnostic-Code: smtp; 550-5.1.1 The email account that you tried to reach does
 not exist.

--b1
Content-Type: message/rfc822

From: Alex Rivera <alex@try.example>
To: jane@prospect.example
Subject: Payroll at Acme
Message-ID: <step1-abc@try.example>

Hi Jane

--b1--
`);

describe('parseInbound: bounces', () => {
  it('parses a DSN: recipient, status, folded diagnostic and the original Message-ID', async () => {
    const p = await parseInbound(gmailDsn());
    expect(p.bounce).toEqual({
      hard: true,
      recipient: 'jane@prospect.example',
      status: '5.1.1',
      diagnostic: '550-5.1.1 The email account that you tried to reach does not exist.',
      originalMessageId: '<step1-abc@try.example>',
    });
  });

  it('treats a delayed DSN as soft', async () => {
    expect((await parseInbound(gmailDsn('delayed', '4.4.7'))).bounce).toMatchObject({ hard: false, status: '4.4.7' });
  });

  it('recognises a non-standard bounce from the mailer daemon', async () => {
    const p = await parseInbound(
      crlf(`From: MAILER-DAEMON@mx.old-host.example
To: alex@try.example
Subject: Undelivered Mail Returned to Sender
X-Failed-Recipients: bob@old-host.example

This is the mail system at host mx.old-host.example.
I'm sorry to have to inform you that your message could not be delivered.
<bob@old-host.example>: host said: 550 5.1.1 User unknown
`),
    );
    expect(p.bounce).toMatchObject({ hard: true, recipient: 'bob@old-host.example', status: '5.1.1' });
  });

  it('does not mistake a normal reply for a bounce', async () => {
    const p = await parseInbound(crlf('From: Jane <jane@prospect.example>\nSubject: Re: Payroll at Acme\n\nSure, delivery next week is fine.\n'));
    expect(p.bounce).toBeNull();
  });
});

describe('parseInbound: replies', () => {
  it('reads threading headers and strips Gmail-style quoted history', async () => {
    const p = await parseInbound(
      crlf(`From: Jane Doe <Jane@Prospect.example>
To: alex@try.example
Subject: Re: Payroll at Acme
Message-ID: <reply-1@prospect.example>
In-Reply-To: <step2-abc@try.example>
References: <step1-abc@try.example> <step2-abc@try.example>
Date: Tue, 03 Mar 2026 09:12:00 +0000

Yes, interested. Can we talk Thursday?

On Mon, Mar 2, 2026 at 3:00 PM Alex Rivera <alex@try.example>
wrote:

> Hi Jane,
> noticed Acme opened a Berlin office.
`),
    );
    expect(p).toMatchObject({
      messageId: '<reply-1@prospect.example>',
      inReplyTo: '<step2-abc@try.example>',
      references: ['<step1-abc@try.example>', '<step2-abc@try.example>'],
      fromEmail: 'jane@prospect.example',
      replyText: 'Yes, interested. Can we talk Thursday?',
      autoReply: false,
      bounce: null,
    });
  });

  it('flags auto-replies', async () => {
    const p = await parseInbound(crlf('From: jane@prospect.example\nSubject: Automatic reply: Payroll at Acme\nAuto-Submitted: auto-replied\n\nI am out of office until March 10.\n'));
    expect(p.autoReply).toBe(true);
  });

  it('strips Outlook-style history and signatures', () => {
    expect(extractReply('Not for us, thanks.\n\nFrom: Alex Rivera <alex@try.example>\nSent: Monday\nSubject: Payroll')).toBe('Not for us, thanks.');
    expect(extractReply('Please remove me.\n-- \nJane Doe\nVP Sales')).toBe('Please remove me.');
    expect(extractReply('Ok\n-----Original Message-----\nFrom: x')).toBe('Ok');
  });
});
