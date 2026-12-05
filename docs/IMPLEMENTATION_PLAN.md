# Implementation plan

Work through the milestones in order; each builds on the previous one. A milestone is done
when its acceptance criteria are covered by tests and `npm run typecheck && npm test` pass.
Tick the boxes as items land.

Already in place: project config, Prisma schema and initial migration, env loader,
`SecretBox`, logger with redaction, queue topology and job types, worker entrypoint, Fastify
app with operator-key auth, and all adapter interfaces.

Integration tests need Postgres and Redis (`npm run db:up`). Use a separate test database and
mock every adapter.

## M1 — Foundations

- [x] Integration test harness: test database setup/teardown, factories for each model.
- [x] `audit` module: `recordAudit(tx, {...})`, always called inside the caller's transaction.
- [x] Tenant-scoped data access helper so module code cannot issue an unscoped query.
- [x] API plumbing: Zod request validation, pagination convention, error mapping.
- [x] `notifier` adapter: mock plus a log-only implementation.

Accept: a test proves a row for client A is not readable or writable through client B's scope.

## M2 — Clients, suppression, campaigns

- [x] CRUD for clients, campaigns and sequence steps.
- [x] Suppression list CRUD and bulk import; values normalised (lower-case email,
      registrable domain).
- [x] `suppression.isSuppressed(clientId, email)` checking both email and domain entries
      (plus `findSuppressed` for batches, used by the lead pipeline).

Accept: suppression is per client; the same address can be suppressed for one client and not
another.

## M3 — Domain and mailbox registry

- [x] `ManualInfraAdapter` and an `IcemailAdapter` stub that throws `NotImplementedError`.
- [x] Admin endpoints to add domains and mailboxes (`MANAGED` via the adapter, `BYO` via the
      onboarding endpoint). Credentials sealed before insert; never returned by any endpoint.
- [x] Onboarding verifies SMTP and IMAP logins through the adapters before saving (every
      mailbox, not only BYO).
- [x] DNS verifier: SPF, DKIM (by selector), DMARC, MX, 301 redirect. Returns the missing or
      wrong records.
- [x] Lifecycle state machine with the DNS gate and warmup gate; `warmup-promotion` and
      `dns-recheck` maintenance jobs.
- [x] `nodemailer` adapter (send + verify, with error classification) and `imapflow` adapter
      (verify), each with a mock. IMAP polling and the Sent-folder lookup are deferred to M7
      (and M6 for the reconciler), where they can be tested against a sandbox mailbox.

Accept: a mailbox cannot leave `PENDING` with failing DNS; a `MANAGED` mailbox cannot become
`ACTIVE` before `warmupEndsAt`; credentials do not appear in logs, API responses or audit rows.

## M4 — Lead pipeline

- [x] CSV lead source; scraper and Apollo adapters as interface-conforming stubs.
- [x] Import: normalise, dedupe on `(clientId, email)`, drop suppressed leads. Match DOMAIN
      suppressions against `Lead.companyDomain` (registrable) as well as the email domain: an
      excluded customer's employee may use an address on another domain.
- [x] Local syntax and MX check, then the bulk verifier (mock plus MillionVerifier).
- [x] ICP stage 1 (deterministic rules from `Client.icpCriteria`) and stage 2 (LLM score).
- [x] LLM adapter: mock plus an OpenAI-compatible client (OpenAI, or Gemini through its
      compatibility endpoint), structured output validated with Zod and one repair retry.
- [x] Stuck-lead sweep (maintenance) and an operator requeue endpoint.

Accept: re-importing the same file creates no duplicates; `INVALID`, `CATCH_ALL` and `RISKY`
leads never reach drafting.

## M5 — Research and drafting

- [x] Website fetcher (homepage and `/about`) with timeouts, size limits, robots handling and
      SSRF protection (block private and link-local addresses); HTML to Markdown.
- [x] Enrollment creation for qualified, researched leads (automatic via an import's
      `?campaignId=`, or by hand).
- [x] Drafter: step 1 under the word limit plus all follow-up steps; plain text only.
- [x] Approval endpoints: list pending, approve, bulk approve, reject, edit, regenerate.

Accept: drafts over the word limit are regenerated or rejected, never stored as approved; the
enrollment becomes `ACTIVE` only when step 1 is approved.

## M6 — Scheduling and sending

Before starting: run Redis (`npm run db:up`); this is the first milestone that needs it.

- [x] Send-window and business-day calculation in the campaign timezone.
- [x] Append `senderPersona.signature` (if set) to every body at send time; drafts exclude it.
- [x] A step whose draft is not APPROVED when due holds the enrollment (no send) until it is.
- [x] Read the draft inside the send claim transaction, so an operator edit cannot race the send.
- [x] `send-tick` with the transactional reservation described in ARCHITECTURE.md.
- [x] Send worker: execution-time re-checks, claim, threading headers, finalise.
- [x] Error-class retry policy and the `send-reconciler` (stranded reservations, stuck SENDING
      rows, UNCERTAIN resolution through the Sent folder).
- [x] Operator endpoints: sent-email list, enrollment cancel.

Verified end to end with real processes: API + worker on Redis, the scheduler's own tick, and a
local SMTP server over STARTTLS with login (one email delivered, Message-ID matching the row).
`ImapFlowReader.findInSent` is implemented but has not run against a real IMAP server (M8).

Accept, each as a test:
- running the same send job twice sends exactly once;
- a crash between claim and finalise never produces a second send;
- two concurrent ticks never exceed a mailbox's daily quota or send two emails inside its
  jitter window;
- follow-ups use the pinned mailbox and carry correct `In-Reply-To` and `References`;
- with one mailbox paused, new leads flow to the client's other mailboxes;
- a reservation whose job never runs is released by the sweep, and the quota unit returns;
- a `SENDER_REFUSED` failure pauses the mailbox and releases the enrollment without marking
  the lead bounced or counting toward the bounce rate.

## M7 — Inbound, classification, handoff

- [x] `imap-fanout` and `imap-poll` with per-folder cursors, including the spam folder.
- [x] Bounce (DSN) parser and thread matcher.
- [x] Reply handling: halt first, then classify; out-of-office reschedule; suppression.
- [x] Handoff to the client's email and/or signed webhook, with retries. The webhook signing
      secret is generated server-side here and sealed into `Client.webhookSecretEnc`
      (not accepted from operators in M2).
- [x] `bounce-breaker` job and the `HELD` / resume behaviour for pinned enrollments.
- [x] Operator endpoints: inbound list and detail, reclassify, retry handoff, webhook secret.

The IMAP reader (polling, Sent-folder lookup, login check) is tested against hoodiecrow, a
strict in-memory IMAP server. Verified end to end with real processes: the worker on Redis
polled a TLS IMAP server, classified the reply through the OpenAI-compatible client, and
handed it off over STARTTLS SMTP.

Accept: a reply stops all further steps even if a send job is already queued; the breaker
does not trip below the minimum sample; a paused mailbox is still polled.

## M8 — End-to-end and hardening

- [ ] Sandbox e2e (MailSlurp or AgentMail): send, reply, bounce; confirm `Message-ID` is
      preserved and threads hold.
- [x] Verify the Microsoft 365 basic-auth situation and record the outcome in ARCHITECTURE.md
      (done in M3: not supported without OAuth).
- [ ] Graceful shutdown under load; Redis reconnect; stuck-job handling.
- [ ] Operator read endpoints: per-mailbox health, per-campaign funnel, audit log query.
