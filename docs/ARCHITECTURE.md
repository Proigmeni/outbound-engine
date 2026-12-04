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
| `POST /clients/:clientId/leads/requeue` | re-queue NEW and VERIFIED leads |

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
6. **Research and drafting** — scrape homepage and `/about`, convert to Markdown, then the LLM
   drafts step 1 (under 125 words, plain text) and every follow-up step in one go.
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
4. Per mailbox, in one transaction with the mailbox row locked: set
   `nextAvailableAt = now + random(4–11 min)`, increment today's `sentCount`, and clear the
   enrollment's `nextSendAt`.
5. After the transaction commits, enqueue one `email-send` job per reservation.

Consequences: at most one outstanding send per mailbox, quotas cannot be overshot by
concurrent ticks, and there are no long-delayed jobs to find and cancel when a lead replies
or a mailbox is paused.

**Releasing a reservation** means: decrement today's `sentCount` for that mailbox and set the
enrollment's `nextSendAt = now` so the next tick picks it up again. For a step 1 send the
mailbox pin is also cleared, so another mailbox can take it. This happens whenever a send
ends without delivering (`TRANSIENT` retries exhausted, `AUTH`, `SENDER_REFUSED`, reconciler
verdict `FAILED`).

**Stranded-reservation sweep.** The enqueue can fail after the commit, Redis can lose a job,
or a job can exhaust its attempts on a non-SMTP error and be removed. The `send-reconciler`
job therefore also finds `ACTIVE` enrollments with `nextSendAt` null, no `SentEmail` row for
`nextStep`, and `updatedAt` older than 15 minutes, and releases their reservations.

### The send worker

1. Re-check at execution time: client and campaign still `ACTIVE`, enrollment still `ACTIVE`,
   lead not suppressed, mailbox still `ACTIVE`. Dropping queued jobs is not what halts a sequence; this check is.
2. Claim: insert `SentEmail` with status `SENDING` and a `Message-ID` we generate. The unique
   `(enrollmentId, stepNumber)` constraint makes a second claim fail.
3. Send over SMTP. Follow-ups set `In-Reply-To` to the previous step's `Message-ID` and
   `References` to the whole chain, with subject `Re: <step 1 subject>`.
4. Finalise: mark `SENT`, mark the draft `SENT`, advance `nextStep`, and set `nextSendAt` from
   the next step's `delayDays`, or mark the enrollment `COMPLETED`.

Retries, by `SmtpSendError.kind`:

The transport runs each send in explicit phases (connect → login → send) because nodemailer
tags every network error with command `CONN` regardless of stage; the phase is what tells a
safe retry from a possible double send. Classification is tested against a real SMTP server
in `test/unit/smtp-transport.test.ts`.

| Kind | Meaning | Action |
|---|---|---|
| `TRANSIENT` | any 4xx, or a network failure while connecting or logging in | retry (3 attempts, exponential from 2 min); the row goes back to `FAILED` then `SENDING` on the next attempt — update, never insert |
| `RECIPIENT_REJECTED` | 5xx on `RCPT TO` | no retry; hard bounce, lead `BOUNCED`, enrollment `BOUNCED`, counts toward the bounce rate |
| `SENDER_REFUSED` | any other 5xx (`MAIL FROM` / `DATA`: sending limit, policy or content block) | no retry; not the lead's fault — release the reservation, pause the mailbox (`MANUAL`, reason recorded) and alert; does not count as a bounce |
| `AUTH` | login failed (530/534/535) | no retry; pause the mailbox (`AUTH_FAILURE`), alert, release the reservation |
| `UNCERTAIN` | a network failure once the send phase began, or anything unrecognised | no retry; row marked `UNCERTAIN` for the reconciler |

A worker that starts and finds an existing `SENDING` row (a crash mid-send) marks it
`UNCERTAIN` and stops. The `send-reconciler` maintenance job resolves `UNCERTAIN` rows by
looking for the `Message-ID` in the mailbox's Sent folder: found → `SENT`, not found after a
grace period → `FAILED` and the enrollment is rescheduled.

## Inbound

`imap-fanout` (every 2 minutes) enqueues one `imap-poll` per `ACTIVE` or `PAUSED` mailbox with
job id `imap_<mailboxId>`, so polls for one mailbox never overlap. Paused mailboxes are still
polled: replies keep arriving.

`imap-poll` reads INBOX and the spam folder from the per-folder cursor in
`Mailbox.imapCursors` (JSON; `uidValidity` and `lastUid` stored as decimal strings), inserts `InboundMessage` rows (unique on mailbox, folder, UIDVALIDITY,
UID), then advances the cursor. A UIDVALIDITY change resets that folder's cursor; the unique
key absorbs the re-read. Each new row gets an `inbound-process` job.

`inbound-process`:

- **Match** to a `SentEmail` by `In-Reply-To`/`References` against `SentEmail.messageId`, falling
  back to sender address within the same client and mailbox. No match → `UNMATCHED`.
- **Bounce** (DSN): hard bounce → lead `BOUNCED`, enrollment `BOUNCED`, email added to
  suppression, `bounceCount` incremented.
- **Reply**: immediately set the enrollment to `REPLIED` and clear `nextSendAt`, before the
  LLM call. Then classify:
  - `INTERESTED` → enqueue `handoff` (full thread plus prospect context to the client's
    email and/or webhook).
  - `OUT_OF_OFFICE` → enrollment back to `ACTIVE` with `nextSendAt = now + 7 days`.
  - `NOT_INTERESTED` / `UNSUBSCRIBE` → add an `EMAIL` suppression entry for the prospect,
    enrollment `UNSUBSCRIBED`. Domain-level entries are never created automatically (one
    person declining should not block a whole company, and free-mail domains would be
    catastrophic); the operator adds a `DOMAIN` entry through the suppression API.
  - `OTHER` → stays `REPLIED`, surfaced to the operator.

## Circuit breaker

The `bounce-breaker` maintenance job computes each active mailbox's bounce rate over a rolling
7 days from `MailboxDailyStat`. Above 4% with at least 50 sends in the window, the mailbox is
set to `PAUSED` (`BOUNCE_RATE`), an `AuditLog` row is written and the operator is notified.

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
