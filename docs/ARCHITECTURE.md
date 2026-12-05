# Architecture

Modular monolith: one codebase, one Postgres database, one Redis. The operator API and each
worker group run as separate processes so provisioning, lead pipeline, sending and IMAP
polling scale independently.

## Layout

```
prisma/                 schema.prisma, migrations/
src/
  config/               env parsing
  db/                   Prisma client
  lib/                  crypto (SecretBox), logger (redaction), errors
  api/                  Fastify app, auth, errors, validation, pagination, tenant routing, routes/
  modules/              business logic, no HTTP or BullMQ imports
    clients/ infra/ dns/ suppression/ leads/ research/ drafting/ campaigns/
    scheduling/ sending/ inbound/ handoff/ health/ audit/
  adapters/             one folder per external dependency: types.ts + implementations + mock
    infra-provider/ lead-source/ verification/ llm/ smtp/ imap/ dns/ notifier/
  pipeline/             orchestration: what to queue after each stage (uses modules + JobQueue)
  queues/               config.ts (topology), jobs.ts (payloads, job ids, JobQueue), index.ts
  workers/              run.ts (entrypoint), processors.ts (queue → processor registry)
test/
  unit/ integration/ e2e/
```

## Data model

`Client` 1→N `Domain` 1→N `Mailbox`. `Client` 1→N `Campaign` 1→N `SequenceStep`.
`Lead` belongs to a client; a `CampaignEnrollment` places a lead in a campaign and owns its
sequence position. `EmailDraft` and `SentEmail` hang off the enrollment, one per step.
`InboundMessage` is everything read over IMAP. `MailboxDailyStat` is one row per mailbox per
local day. `AuditLog` is append-only.

- `ownershipType` (`MANAGED` | `BYO`) is on `Domain`; mailboxes inherit it.
- Lifecycle for domains and mailboxes: `PENDING → WARMING → ACTIVE → PAUSED → RETIRED`.
- "Midnight" is the client's timezone (`Client.timezone`), used as the `MailboxDailyStat.day`
  key. There is no reset job: a new day is simply a new row.

## Operator API

All routes need the `x-api-key` header; `x-operator: <name>` labels audit rows. Errors are
`{ error: { code, message, details? } }`; lists are `{ data, nextCursor }` with `?limit&cursor`.

| Route | Notes |
|---|---|
| `POST /clients`, `GET /clients` | create (optional `exclusionList`), list with `?status` |
| `GET`, `PATCH /clients/:clientId` | never returns the webhook secret |
| `POST /clients/:clientId/status` | `ONBOARDING → ACTIVE ⇄ PAUSED → CHURNED`; activation needs a forwarding email or webhook; clients are archived, never deleted |
| `GET`, `POST /clients/:clientId/suppressions` | list (`?type&reason&q` prefix), add one |
| `POST /clients/:clientId/suppressions/bulk` | up to 10k values; invalid ones reported, duplicates skipped |
| `GET /clients/:clientId/suppressions/check?email=` | address or domain match |
| `DELETE /clients/:clientId/suppressions/:id` | |
| `GET`, `POST /clients/:clientId/campaigns` | create with optional steps; time zone and approval default from the client |
| `GET`, `PATCH`, `DELETE /clients/:clientId/campaigns/:campaignId` | delete only an unused DRAFT |
| `POST /clients/:clientId/campaigns/:campaignId/status` | `DRAFT → ACTIVE ⇄ PAUSED → COMPLETED → ARCHIVED`; activation needs an ACTIVE client and ≥1 step |
| `GET`, `PUT`, `POST …/campaigns/:campaignId/steps` | add/replace only while DRAFT; max 6 steps; step 1 delay 0, later ≥1 |
| `PATCH`, `DELETE …/campaigns/:campaignId/steps/:stepNumber` | content edits allowed while ACTIVE/PAUSED; delete renumbers |
| `GET`, `POST /clients/:clientId/domains` | add returns the DNS records to set; names are globally unique |
| `GET /clients/:clientId/domains/:domainId` | includes its mailboxes |
| `POST …/domains/:domainId/dns-check` | runs and stores the checks; does not change status |
| `POST …/domains/:domainId/status` | `ACTIVE` (DNS gate), `PAUSED`, `RETIRED` |
| `POST …/domains/:domainId/mailboxes` | Google Workspace app password; logins verified before saving |
| `GET /clients/:clientId/mailboxes`, `GET`, `PATCH …/mailboxes/:mailboxId` | `?status&domainId`; credentials never returned |
| `PUT …/mailboxes/:mailboxId/credentials` | rotate app password (verified first) |
| `POST …/mailboxes/:mailboxId/status` | `ACTIVE` (→ `WARMING` for MANAGED), `PAUSED`, `RETIRED` |
| `POST /clients/:clientId/leads/import` | CSV body (`Content-Type: text/csv`, ≤20k rows / 25 MB) or JSON `{ leads }`; returns counts and the first 100 row errors |
| `GET /clients/:clientId/leads`, `GET …/leads/:leadId` | list `?status&importBatchId&q` (no payloads); one lead in full |
| `GET /clients/:clientId/leads/stats` | count per status |
| `POST /clients/:clientId/leads/requeue` | re-queue unfinished pipeline work (verify, score, research, enroll, draft) |
| `POST /clients/:clientId/leads/import?campaignId=` | new leads join that campaign once researched |
| `GET`, `POST /clients/:clientId/campaigns/:campaignId/enrollments` | list (`?status`); enroll RESEARCHED leads by `leadIds` or `importBatchId` |
| `GET /clients/:clientId/drafts`, `GET …/drafts/:draftId` | review queue (`?status&campaignId&enrollmentId`) with lead context and live validation `issues` |
| `POST …/drafts/:draftId/approve`, `POST …/drafts/approve` | approve one / many (`{ draftIds }`); re-validates |
| `POST …/drafts/:draftId/reject` | `{ reason }` |
| `PATCH …/drafts/:draftId` | `{ subject?, bodyText?, approve? }`; must pass validation |
| `POST …/drafts/:draftId/regenerate` | `{ guidance? }` |
| `GET /clients/:clientId/sent-emails` | `?status&campaignId&enrollmentId&mailboxId` |
| `POST …/campaigns/:campaignId/enrollments/:enrollmentId/cancel` | `{ reason }`; releases a pending reservation |
| `POST /clients/:clientId/sent-emails/:sentEmailId/resolve` | `{ sent, reason? }` for an UNCERTAIN send, after checking the mailbox |
| `GET /clients/:clientId/inbound`, `GET …/inbound/:inboundId` | replies and bounces (`?type&classification&handoffStatus&mailboxId`) |
| `POST …/inbound/:inboundId/classify` | `{ classification, reason? }` operator correction |
| `POST …/inbound/:inboundId/handoff` | retry a pending or failed handoff now |
| `POST /clients/:clientId/webhook-secret` | generate or replace the webhook signing secret (shown once) |

BigInt columns (IMAP UIDs) are sent as strings.

Suppression values are stored normalised: lower-case emails, and registrable domains via
the Public Suffix List (`eu.acme.co.uk` → `acme.co.uk`), which match every subdomain address.
Consumer mail providers (gmail.com, outlook.com, …) are refused as domain entries.

## End-to-end flow

1. **Client creation** — offer, ICP criteria, sender persona, forwarding email/webhook,
   exclusion list (loaded into `SuppressionEntry` with reason `CLIENT_EXCLUSION`).
2. **Provisioning** — `MANAGED` goes through `InfraProviderAdapter` (v1: `ManualInfraAdapter`,
   where the operator enters domains and credentials). `BYO` uses an onboarding endpoint that
   validates SMTP and IMAP logins before storing. Credentials are sealed before the insert.
3. **DNS pre-flight** — SPF (must include `_spf.google.com`, exactly one record, no `+all`), DKIM
   (non-empty key at `<selector>._domainkey`, selector default `google`), DMARC (with a policy)
   and MX (at Google) gate activation; the 301 redirect is checked and reported but does not
   gate. A domain cannot become `ACTIVE` while a gate check fails; the API returns the records
   to add. A lookup error makes the report `inconclusive`: activation is refused, but the
   `dns-recheck` job never pauses a live domain on an inconclusive result. That job pauses an
   `ACTIVE` domain whose records broke (`DNS_FAILURE`, operator alerted) and resumes it once
   fixed; manual pauses are never auto-resumed.
4. **Warmup gate** — a mailbox can only leave `PENDING` when its domain is `ACTIVE`. `MANAGED`
   mailboxes then enter `WARMING` for 14 days (`warmupEndsAt`) and the `warmup-promotion` job
   makes them `ACTIVE`; there is no operator override. `BYO` mailboxes go straight to
   `ACTIVE`. A paused mailbox resumes where it left off (back to `WARMING` if warmup had not
   ended); one paused for `AUTH_FAILURE` must log in successfully first. Domains have no
   warmup of their own (their `WARMING` state is unused). Retiring a domain retires its
   mailboxes. A mailbox is eligible to send only when it is `ACTIVE` and its domain is
   `ACTIVE`; pausing a domain does not rewrite its mailboxes' statuses.
5. **Lead pipeline** — see § Lead pipeline below.
6. **Research, enrollment and drafting** — see § Research and drafting below.
7. **Approval** — drafts are `PENDING_APPROVAL` or `APPROVED` depending on
   `Campaign.requireApproval`. The enrollment moves `DRAFTING → ACTIVE` when step 1 is
   approved. A follow-up is only sent if its own draft is approved.
8. **Sending** — see below.
9. **Inbound** — see below.

## Lead pipeline

```
POST /leads/import ──► lead-verify (≤50 leads/job) ──► lead-icp-score (1 lead/job)
   NEW                    VERIFIED | INVALID | SUPPRESSED     QUALIFIED | DISQUALIFIED
```

1. **Import** (in the API request): CSV (`text/csv`, common header names recognised) or JSON.
   Rows are normalised (lower-case email; company domain from the domain/website column, else
   the email domain unless it is a consumer provider), de-duplicated within the file and
   against the client's leads (`(clientId, email)` unique; existing leads are never updated),
   and checked against the suppression list — email, email domain and company domain.
   Invalid and suppressed rows are counted, not stored. Survivors are stored `NEW` and queued.
   Imports for a `CHURNED` client are refused. If Redis is unavailable the leads are still
   stored and the response says `queued: false`; the sweep queues them later (the API's queue
   connection fails fast rather than waiting for Redis).
2. **Verify** (`lead-verify`): suppression re-checked; local MX lookup per domain (no MX →
   `INVALID` without spending a verifier credit; a lookup error defers to the verifier); then
   the verifier. Only `VALID` becomes `VERIFIED`; `INVALID`, `CATCH_ALL`, `RISKY` and `UNKNOWN`
   become `INVALID` with the verdict kept. Addresses the verifier did not answer stay `NEW` and
   the job is retried for those alone, so no credit is spent twice. A database CHECK constraint
   (`Lead_progress_requires_valid_email`) makes it impossible for a lead without a `VALID`
   verdict to reach `VERIFIED`, `QUALIFIED`, `RESEARCHED` or `ENROLLED`.
3. **Score** (`lead-icp-score`): deterministic rules (title include/exclude keywords,
   industry include/exclude, matched as whole words so "intern" does not exclude
   "International"; missing data passes through), then an LLM relevance score 0–1;
   `QUALIFIED` at or above `icpCriteria.minScore` (default 0.6). Lead fields go to the LLM as
   JSON marked as untrusted data.

Every stage writes conditionally on the lead's current status, so a repeated job is harmless.
Orchestration (what to queue next) lives in `src/pipeline/`, not in modules. The
`lead-pipeline-sweep` maintenance job re-queues leads stuck in `NEW` or `VERIFIED` for over 30
minutes, for up to 48 hours; after that, `POST /clients/:clientId/leads/requeue` does it.

Providers: MillionVerifier's real-time API (one call per address, 5 concurrent; response
shapes confirmed against their demo keys). The mock verifier and LLM approve everything, so
`depsFromEnv()` refuses them when `NODE_ENV=production`. The LLM is any
OpenAI-compatible chat completions endpoint (`LLM_BASE_URL`, `LLM_MODEL`; set
`LLM_JSON_MODE=none` where JSON mode is not documented, e.g. Gemini); replies are validated
against a Zod schema with one repair round-trip.

## Research and drafting

```
lead-icp-score ─QUALIFIED─► lead-research ─RESEARCHED─► (target campaign?) enroll ─► draft-generate
```

**Research** fetches the company's homepage and `/about` (falling back to `/about-us`) through
`SafeWebFetcher`:

- **SSRF protection.** Only http/https on ports 80/443, no credentials in URLs. IP-literal
  hosts are checked directly. Hostnames are checked inside the socket's DNS lookup, so the
  address vetted is the address connected to (no DNS-rebinding window), on every redirect.
  Blocked: loopback, RFC 1918, link-local (cloud metadata), CGNAT, multicast, documentation and
  reserved ranges, IPv6 ULA/link-local, and IPv4 embedded in IPv6.
- **Limits.** 10 s timeouts, 3 MB per page (real homepages run to ~2 MB, mostly inline
  styles before the text), at most 3 redirects, uncompressed bodies requested.
- **Robots.** robots.txt is honoured (RFC 9309: a 4xx means no rules; a 5xx or an unreachable
  file means "do not crawl").

Pages become compact Markdown (title, meta description, visible text; navigation, scripts,
forms, images and link targets removed; 6,000 characters per page). Research is reused for
other leads at the same company for 30 days. Timeouts, network errors and 5xx responses are
retried through the queue's attempts; after the last attempt, or for a site that refuses us
(e.g. a 403 from bot protection, seen on 1 of 5 real company sites tested), the lead becomes
`RESEARCHED` without Markdown. Its drafts are then always held for human review, even in an
auto-approving campaign.

**Enrollment.** `POST …/leads/import?campaignId=` stores a target campaign on new leads
(`Lead.targetCampaignId`); once researched they join it automatically. Otherwise
`POST …/campaigns/:campaignId/enrollments` with `leadIds` or `importBatchId` enrolls
`RESEARCHED` leads. Enrolling creates a `DRAFTING` enrollment, marks the lead `ENROLLED` and
queues drafting. Once a campaign has enrollments its step list is frozen (content stays
editable), because drafts reference their step.

**Drafting** writes the whole sequence in one LLM call so it reads as one thread. Every step
is validated (`src/modules/drafting/validate.ts`):

- within the step's `maxWords`;
- plain text: no HTML, no links, no unfilled placeholders, no "Subject:" line;
- step 1 has a one-line subject (≤ 80 characters, not all capitals); follow-ups have none and
  are sent as "Re: <subject>" in the same thread.

Failures go back to the model once with the list of problems. A step that still fails is
stored `REJECTED` (`rejectionReason: auto: …`), never approved, even when the campaign
auto-approves. The same validation runs on every approval and every operator edit, so nothing
that breaks the rules can become `APPROVED`. The prompt marks prospect data and website text
as untrusted. Drafts exclude the persona's signature; it is appended at send time.

**Approval.** Approving step 1 activates the enrollment (`ACTIVE`, `nextSendAt = now`; the
scheduler applies the send window). Editing, rejecting or regenerating step 1 before it is
sent moves the enrollment back to `DRAFTING`. Drafts of a step already sent, or of a sequence
that has ended, cannot change.

The stuck-work sweep also re-queues `QUALIFIED` leads (research), `RESEARCHED` leads with a
target campaign (enrollment), and `DRAFTING` enrollments without drafts.

## Sending

### Scheduling (the `send-tick`, every minute)

For each `ACTIVE` campaign of an `ACTIVE` client, currently inside its send window
(`timezone`, `sendDays`, `windowStartMin`/`windowEndMin`). Pausing or churning a client does
not touch its campaigns' statuses; the tick and the send worker both check
`Client.status = ACTIVE`, so it stops sending immediately and resumes on reactivation.

1. Select enrollments with `status = ACTIVE` and `nextSendAt <= now`.
2. Select the client's mailboxes that are `ACTIVE` on an `ACTIVE` domain, under `dailyQuota`
   for today, and with `nextAvailableAt <= now`.
3. Step 1 sends are assigned round-robin, least-recently-used mailbox first, and the mailbox
   is pinned on the enrollment. Follow-ups always use the pinned mailbox, because a reply
   header from a different sender breaks the thread.
4. Per pair, one transaction of three conditional writes (any failing rolls back):
   `nextAvailableAt = now + random(4–11 min)` only if the mailbox is free now; today's
   `sentCount + 1` only if under `dailyQuota` (an upsert with a `WHERE`); and
   `reservedAt = now` on the enrollment only if it is still due and unreserved. Concurrent
   ticks serialise on these rows, so quotas and jitter windows cannot be overshot.
5. After the transaction commits, enqueue one `email-send` job per reservation (job id
   `send_<enrollmentId>_<step>`).

A step whose draft is not `APPROVED` is skipped until it is. The optional
`Campaign.dailySendCap` counts the last 24 hours of claimed sends plus pending reservations.
Before pairing, the tick sets enrollments pinned to a `PAUSED` or `RETIRED` mailbox to `HELD`,
and resumes `HELD` ones whose mailbox and domain are `ACTIVE` again. Send windows use the
campaign's time zone; `Lead.timezone` is not used in v1.

Consequences: at most one outstanding send per mailbox, quotas cannot be overshot by
concurrent ticks, and there are no long-delayed jobs to find and cancel when a lead replies
or a mailbox is paused.

**Releasing a reservation** means: clear `reservedAt`, decrement today's `sentCount` for that
mailbox and set the enrollment's `nextSendAt = now` so the next tick picks it up again. For a step 1 send the
mailbox pin is also cleared, so another mailbox can take it. This happens whenever a send
ends without delivering (`TRANSIENT` retries exhausted, `AUTH`, `SENDER_REFUSED`, reconciler
verdict `FAILED`).

**Stranded-reservation sweep.** The enqueue can fail after the commit, Redis can lose a job,
or a job can exhaust its attempts on a non-SMTP error and be removed. The `send-reconciler`
job (every 5 minutes) releases any reservation (`reservedAt`) older than 15 minutes. The tick
pages through due enrollments oldest first, so blocked ones (unapproved draft, busy pin,
capped campaign) never starve newer sendable ones. A stale
job that runs later is harmless: it finds nothing reserved, or the step already sent.

### The send worker

1. Claim, in one transaction: re-check client and campaign `ACTIVE`, enrollment `ACTIVE` at this
   step, lead not suppressed or bounced (else the enrollment is `CANCELLED`), mailbox and domain
   `ACTIVE`, the pin unchanged, and the step's draft `APPROVED` (read here, so an edit cannot
   race the send). Then write the `SentEmail` row as `SENDING` with a `Message-ID` we generate
   and a snapshot of exactly what is sent, and clear both `reservedAt` and `nextSendAt` (in
   flight: the tick cannot offer it again while the send, its retries or the reconciler
   decide the outcome). The unique
   `(enrollmentId, stepNumber)` row is what prevents a double send. Dropping queued jobs is not
   what halts a sequence; these checks are.
2. Send over SMTP, outside any transaction. The body is the draft plus the persona's
   signature, if set. Follow-ups set `In-Reply-To` to the previous step's `Message-ID` and
   `References` to the whole chain, with subject `Re: <step 1 subject>`.
3. Record: mark the row and the draft `SENT`, advance `nextStep`, and set `nextSendAt` to the
   next step's `delayDays` sending days later (`addSendDays`), or mark the enrollment
   `COMPLETED`.

Retries, by `SmtpSendError.kind`:

The transport runs each send in explicit phases (connect → login → send) because nodemailer
tags every network error with command `CONN` regardless of stage; the phase is what tells a
safe retry from a possible double send. Classification is tested against a real SMTP server
in `test/unit/smtp-transport.test.ts`.

| Kind | Meaning | Action |
|---|---|---|
| `TRANSIENT` | any 4xx, or a network failure while connecting or logging in | retry (3 attempts, exponential from 2 min); the row goes back to `FAILED` then `SENDING` on the next attempt — update, never insert |
| `RECIPIENT_REJECTED` | 5xx on `RCPT TO` | no retry; hard bounce, lead `BOUNCED`, enrollment `BOUNCED`, counts toward the bounce rate |
| `SENDER_REFUSED` | any other 5xx (`MAIL FROM` / `DATA`: sending limit, policy or content block) | no retry; not the lead's fault — pause the mailbox (`SENDER_REFUSED`), alert, release the quota unit but keep the pin, so the enrollment is `HELD` with that mailbox (a refused message must not hop from mailbox to mailbox pausing each one); does not count as a bounce |
| `AUTH` | login failed (530/534/535) | no retry; pause the mailbox (`AUTH_FAILURE`), alert, release the reservation |
| `UNCERTAIN` | a network failure once the send phase began, or anything unrecognised | no retry; row marked `UNCERTAIN` for the reconciler |

A claim that finds an existing `SENDING` row (a crash mid-send) marks it `UNCERTAIN` and
stops; the reconciler also marks `SENDING` rows older than 10 minutes `UNCERTAIN`. It resolves
`UNCERTAIN` rows by looking for the `Message-ID` in the mailbox's Sent folder (found by its
`\Sent` special-use flag): found → `SENT` and the sequence continues; not found after 30
minutes → `FAILED` and the step is released, but only if the same lookup first finds an
earlier known-`SENT` message from that mailbox (a positive control). If the folder cannot be
read, or the control fails or does not exist, the row stays `UNCERTAIN`, the operator is
alerted once, and `POST …/sent-emails/:id/resolve` `{ sent }` settles it by hand: never
resent on a guess. A `FAILED` current step whose BullMQ retry never ran is released after 30
minutes. A retry after `FAILED` reuses the same row (a new
`Message-ID` only if the mailbox changed). In BullMQ, only `TRANSIENT` failures are rethrown
for a retry; every other outcome ends the job (`UnrecoverableError` or a normal return).

## Inbound

`imap-fanout` (every 2 minutes) enqueues one `imap-poll` per `ACTIVE` or `PAUSED` mailbox with
job id `imap_<mailboxId>`, so polls for one mailbox never overlap. Paused mailboxes are still
polled: replies keep arriving.

`imap-poll` reads INBOX and the spam folder (found by its `\Junk` special-use flag; replies to
cold email often land there) from the per-folder cursors in `Mailbox.imapCursors` (JSON;
`uidValidity` and `lastUid` as decimal strings). A folder without a cursor starts at its
current end. A UIDVALIDITY change re-reads that folder's most recent 200 messages (by UID, not
by date: `SEARCH SINCE` support varies). At most 200 messages per folder per poll. Messages are
parsed (`mailparser`) and stored as `InboundMessage` rows (unique on mailbox, folder,
UIDVALIDITY, UID, so re-reads are harmless), and the cursor advances in the same transaction.
Our own messages are skipped. In that same transaction each new row is matched to its thread
and, for a reply, the sequence is halted: no model call is needed for that, so a reply stops
further steps as soon as it is read, even if queueing its processing then fails. (A follow-up
already due can still go out in the up-to-2-minute gap before the next poll.) Three
consecutive IMAP login failures pause the mailbox (`AUTH_FAILURE`), and such a mailbox is no
longer polled until its credentials are rotated and it is resumed. Each new row gets an
`inbound-process` job.

`inbound-process`:

- **Match** to a `SentEmail` by the bounce's original `Message-ID` or the reply's
  `In-Reply-To`/`References`, falling back to the sender's (or bounced recipient's) address
  within the client. No match → `UNMATCHED`, nothing else changes.
- **Bounce.** Delivery Status Notifications (RFC 3464) are parsed for recipient, status,
  diagnostic and the original `Message-ID`; non-standard bounces from MAILER-DAEMON/postmaster
  are recognised heuristically. A hard bounce (5.x.x, `Action: failed`) marks the lead and the
  enrollment `BOUNCED`, the `SentEmail` `BOUNCED`, suppresses the address (`HARD_BOUNCE`) and
  adds to the mailbox's `bounceCount` for the day it was sent. A soft bounce (4.x.x /
  `delayed`) is only recorded.
- **Reply.** First, in its own transaction, the enrollment is halted (`REPLIED`, nothing
  scheduled, a pending reservation's quota unit returned): from then on no step can go out,
  whatever happens with classification. Then it is classified. Explicit opt-out wording
  ("unsubscribe", "remove me", …) in a short message (≤ 200 characters) is `UNSUBSCRIBE` by
  rule, without a model; in a longer message it is `OTHER` for a human. Otherwise the LLM
  sees our last email and the prospect's new words (quoted history stripped), and answers
  below 0.6 confidence become `OTHER`:
  - `INTERESTED` → `handoffStatus = PENDING` and a `handoff` job.
  - `OUT_OF_OFFICE` → enrollment back to `ACTIVE` with `nextSendAt = now + 7 days` (or
    `COMPLETED` if no steps remain), but only if no other, non-auto reply exists on the
    enrollment: an auto-reply never undoes a human reply, whichever is processed first.
  - `NOT_INTERESTED` / `UNSUBSCRIBE` → the address is suppressed, the lead becomes
    `DO_NOT_CONTACT`, the enrollment `UNSUBSCRIBED`.
  - `OTHER` → stays `REPLIED`; the operator is alerted. Unmatched human replies alert too.

  An operator can reclassify (`POST …/inbound/:id/classify`); it re-halts first, and
  `INTERESTED` triggers the handoff at once. A send that completes after a reply was processed
  does not overwrite `REPLIED`.

**Handoff** (`handoff` queue, 8 attempts) sends the reply, the lead's details and the whole
thread to every configured destination:

- **Webhook:** `POST` JSON to `forwardingWebhookUrl` through the SSRF-safe client (HTTPS, no
  redirects). Headers: `x-outbound-event-id: <inbound message id>` and
  `x-outbound-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`. The
  secret is generated by `POST /clients/:clientId/webhook-secret`, shown once and stored
  sealed; a client with a webhook cannot be activated without one, and nothing is posted
  unsigned.
- **Email:** to `forwardingEmail`, sent from the mailbox that received the reply (or another
  `ACTIVE` mailbox of the client if that one cannot log in), with `Reply-To` set to the
  prospect.

Each destination is recorded as it succeeds (`handoffDelivered`), so a retry only re-tries the
failed one. Receivers should de-duplicate on the event id. After the last attempt the handoff
is `FAILED` and the operator is alerted; `POST …/inbound/:id/handoff` retries it by hand.

**Recovery** (`inbound-sweep`, every 5 minutes): messages unprocessed after 10 minutes (a lost
job, or the LLM failing) are queued again, and after 24 hours settled as `OTHER` with an
alert; handoffs still `PENDING` 5 hours after processing (their job was never queued) are
queued again. The sweep queues without the deterministic job ids, which a retained failed job
would block.

## Circuit breaker

The `bounce-breaker` maintenance job (every 15 minutes) computes each `ACTIVE` mailbox's hard
bounce rate over the last 7 days from `MailboxDailyStat` (bounces detected at `RCPT TO` and
later DSNs both count), counting only days after its latest activation so that a resumed
mailbox is not re-tripped by the stats that paused it. Above 4% (strictly) with at least 50
sends in the window, the mailbox is set to `PAUSED` (`BOUNCE_RATE`), an `AuditLog` row is
written and the operator is notified.

When a mailbox is paused:

- Enrollments that have not sent step 1 are simply picked up by other mailboxes on the next
  tick, across all of the client's domains.
- Enrollments already pinned to it go to `HELD` and resume if the mailbox is reactivated.

## Queue topology

Defined in `src/queues/config.ts`; that file is the source of truth.

| Queue | Group | Concurrency | Attempts / backoff | Notes |
|---|---|---|---|---|
| `infra-provision` | infra | 2 | 5, exp 1 min | |
| `dns-check` | infra | 5 | 3, exp 30 s | |
| `lead-import` | pipeline | 2 | 3, exp 10 s | |
| `lead-verify` | pipeline | 2 | 5, exp 30 s | batched by `EmailVerifier.maxBatchSize` |
| `lead-icp-score` | pipeline | 5 | 4, exp 15 s | limiter 60/min |
| `lead-research` | pipeline | 5 | 3, exp 1 min | one request per target host at a time |
| `draft-generate` | pipeline | 5 | 4, exp 15 s | limiter 60/min |
| `send-tick` | scheduler | 1 | 1 | every minute |
| `email-send` | sender | 10 | 3, exp 2 min | retry by error class; throttled upstream |
| `imap-fanout` | scheduler | 1 | 1 | every 2 minutes |
| `imap-poll` | inbound | 10 | 3, exp 1 min | one job per mailbox |
| `inbound-process` | inbound | 5 | 4, exp 15 s | limiter 60/min |
| `handoff` | inbound | 5 | 8, exp 1 min | |
| `maintenance` | scheduler | 1 | 3, exp 1 min | warmup promotion, DNS re-check, reconciler, breaker |

Tick-enqueued queues (`ephemeral` in the config) remove jobs on completion and on failure,
because a retained job with the same custom id makes later adds silently ignored.

## Known risks to resolve during implementation

- **Microsoft 365 is not supported in v1 (checked December 2026).** Exchange Online turned off
  basic authentication for IMAP permanently in 2022 (app passwords included; Microsoft support
  cannot re-enable it), and SMTP AUTH basic authentication is switched off by default for
  existing tenants at the end of December 2026. M365 mailboxes need OAuth, which is out of
  scope, so onboarding refuses `MICROSOFT_365` with an explanation and v1 is Google Workspace
  only. The DNS verifier checks for Google Workspace records.
- **Message-ID preservation.** Threading and the reconciler assume the provider keeps the
  `Message-ID` we set. Confirm per provider in the sandbox e2e test.
