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
  api/                  Fastify app, middleware/, routes/
  modules/              business logic, no HTTP or BullMQ imports
    clients/ infra/ dns/ suppression/ leads/ research/ drafting/ campaigns/
    scheduling/ sending/ inbound/ handoff/ health/ audit/
  adapters/             one folder per external dependency: types.ts + implementations + mock
    infra-provider/ lead-source/ verification/ llm/ smtp/ imap/ dns/ notifier/
  queues/               config.ts (topology), jobs.ts (payloads, job ids), index.ts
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

## End-to-end flow

1. **Client creation** — offer, ICP criteria, sender persona, forwarding email/webhook,
   exclusion list (loaded into `SuppressionEntry` with reason `CLIENT_EXCLUSION`).
2. **Provisioning** — `MANAGED` goes through `InfraProviderAdapter` (v1: `ManualInfraAdapter`,
   where the operator enters domains and credentials). `BYO` uses an onboarding endpoint that
   validates SMTP and IMAP logins before storing. Credentials are sealed before the insert.
3. **DNS pre-flight** — SPF, DKIM, DMARC, MX and the 301 redirect are checked. Nothing leaves
   `PENDING` while any check fails; the API returns the missing records.
4. **Warmup gate** — `MANAGED` mailboxes enter `WARMING` for 14 days (`warmupEndsAt`), then the
   maintenance job promotes them. `BYO` mailboxes go straight to `ACTIVE` once DNS passes.
5. **Lead pipeline** — import → per-client dedupe → suppression filter → local syntax + MX →
   bulk verifier (drop `INVALID`, `CATCH_ALL`, `RISKY`) → ICP rules → LLM relevance score.
6. **Research and drafting** — scrape homepage and `/about`, convert to Markdown, then the LLM
   drafts step 1 (under 125 words, plain text) and every follow-up step in one go.
7. **Approval** — drafts are `PENDING_APPROVAL` or `APPROVED` depending on
   `Campaign.requireApproval`. The enrollment moves `DRAFTING → ACTIVE` when step 1 is
   approved. A follow-up is only sent if its own draft is approved.
8. **Sending** — see below.
9. **Inbound** — see below.

## Sending

### Scheduling (the `send-tick`, every minute)

For each `ACTIVE` campaign currently inside its send window (`timezone`, `sendDays`,
`windowStartMin`/`windowEndMin`):

1. Select enrollments with `status = ACTIVE` and `nextSendAt <= now`.
2. Select the client's mailboxes that are `ACTIVE`, under `dailyQuota` for today, and with
   `nextAvailableAt <= now`.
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
ends without delivering (`TRANSIENT` retries exhausted, `AUTH`, reconciler verdict `FAILED`).

**Stranded-reservation sweep.** The enqueue can fail after the commit, Redis can lose a job,
or a job can exhaust its attempts on a non-SMTP error and be removed. The `send-reconciler`
job therefore also finds `ACTIVE` enrollments with `nextSendAt` null, no `SentEmail` row for
`nextStep`, and `updatedAt` older than 15 minutes, and releases their reservations.

### The send worker

1. Re-check at execution time: enrollment still `ACTIVE`, lead not suppressed, mailbox still
   `ACTIVE`. Dropping queued jobs is not what halts a sequence; this check is.
2. Claim: insert `SentEmail` with status `SENDING` and a `Message-ID` we generate. The unique
   `(enrollmentId, stepNumber)` constraint makes a second claim fail.
3. Send over SMTP. Follow-ups set `In-Reply-To` to the previous step's `Message-ID` and
   `References` to the whole chain, with subject `Re: <step 1 subject>`.
4. Finalise: mark `SENT`, mark the draft `SENT`, advance `nextStep`, and set `nextSendAt` from
   the next step's `delayDays`, or mark the enrollment `COMPLETED`.

Retries, by `SmtpSendError.kind`:

| Kind | Meaning | Action |
|---|---|---|
| `TRANSIENT` | connection error before DATA, or 4xx | retry (3 attempts, exponential from 2 min); the row goes back to `FAILED` then `SENDING` on the next attempt — update, never insert |
| `REJECTED` | 5xx recipient rejected | no retry; hard bounce, lead `BOUNCED`, enrollment `BOUNCED` |
| `AUTH` | login failed | no retry; pause the mailbox (`AUTH_FAILURE`), alert, release the enrollment |
| `UNCERTAIN` | timeout after DATA | no retry; row marked `UNCERTAIN` |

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

- **Microsoft 365 and app passwords.** Exchange Online has been retiring basic authentication
  for IMAP and SMTP. Verify the current status before promising M365 support; if basic auth
  is unavailable, M365 needs OAuth (out of scope) and v1 is Google Workspace only.
- **Message-ID preservation.** Threading and the reconciler assume the provider keeps the
  `Message-ID` we set. Confirm per provider in the sandbox e2e test.
