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

- [ ] Integration test harness: test database setup/teardown, factories for each model.
- [ ] `audit` module: `record(tx, {...})`, always called inside the caller's transaction.
- [ ] Tenant-scoped data access helper so module code cannot issue an unscoped query.
- [ ] API plumbing: Zod request validation, pagination convention, error mapping.
- [ ] `notifier` adapter: mock plus a log-only implementation.

Accept: a test proves a row for client A is not readable or writable through client B's scope.

## M2 — Clients, suppression, campaigns

- [ ] CRUD for clients, campaigns and sequence steps.
- [ ] Suppression list CRUD and bulk import; values normalised (lower-case email,
      registrable domain).
- [ ] `suppression.isSuppressed(clientId, email)` checking both email and domain entries.

Accept: suppression is per client; the same address can be suppressed for one client and not
another.

## M3 — Domain and mailbox registry

- [ ] `ManualInfraAdapter` and an `IcemailAdapter` stub that throws `NotImplementedError`.
- [ ] Admin endpoints to add domains and mailboxes (`MANAGED` via the adapter, `BYO` via the
      onboarding endpoint). Credentials sealed before insert; never returned by any endpoint.
- [ ] BYO onboarding verifies SMTP and IMAP logins through the adapters before saving.
- [ ] DNS verifier: SPF, DKIM (by selector), DMARC, MX, 301 redirect. Returns the missing or
      wrong records.
- [ ] Lifecycle state machine with the DNS gate and warmup gate; `warmup-promotion` and
      `dns-recheck` maintenance jobs.
- [ ] `nodemailer` and `imapflow` adapter implementations, each with a mock.

Accept: a mailbox cannot leave `PENDING` with failing DNS; a `MANAGED` mailbox cannot become
`ACTIVE` before `warmupEndsAt`; credentials do not appear in logs, API responses or audit rows.

## M4 — Lead pipeline

- [ ] CSV lead source; scraper and Apollo adapters as interface-conforming stubs.
- [ ] Import: normalise, dedupe on `(clientId, email)`, drop suppressed leads.
- [ ] Local syntax and MX check, then the bulk verifier (mock plus one real provider).
- [ ] ICP stage 1 (deterministic rules from `Client.icpCriteria`) and stage 2 (LLM score).
- [ ] LLM adapter: mock plus one real provider, structured output validated with Zod.

Accept: re-importing the same file creates no duplicates; `INVALID`, `CATCH_ALL` and `RISKY`
leads never reach drafting.

## M5 — Research and drafting

- [ ] Website fetcher (homepage and `/about`) with timeouts, size limits, robots handling and
      SSRF protection (block private and link-local addresses); HTML to Markdown.
- [ ] Enrollment creation for qualified, researched leads.
- [ ] Drafter: step 1 under the word limit plus all follow-up steps; plain text only.
- [ ] Approval endpoints: list pending, approve, reject, edit, regenerate.

Accept: drafts over the word limit are regenerated or rejected, never stored as approved; the
enrollment becomes `ACTIVE` only when step 1 is approved.

## M6 — Scheduling and sending

- [ ] Send-window and business-day calculation in the campaign timezone.
- [ ] `send-tick` with the transactional reservation described in ARCHITECTURE.md.
- [ ] Send worker: execution-time re-checks, claim, threading headers, finalise.
- [ ] Error-class retry policy and the `send-reconciler`.

Accept, each as a test:
- running the same send job twice sends exactly once;
- a crash between claim and finalise never produces a second send;
- two concurrent ticks never exceed a mailbox's daily quota or send two emails inside its
  jitter window;
- follow-ups use the pinned mailbox and carry correct `In-Reply-To` and `References`;
- with one mailbox paused, new leads flow to the client's other mailboxes;
- a reservation whose job never runs is released by the sweep, and the quota unit returns.

## M7 — Inbound, classification, handoff

- [ ] `imap-fanout` and `imap-poll` with per-folder cursors, including the spam folder.
- [ ] Bounce (DSN) parser and thread matcher.
- [ ] Reply handling: halt first, then classify; out-of-office reschedule; suppression.
- [ ] Handoff to the client's email and/or signed webhook, with retries.
- [ ] `bounce-breaker` job and the `HELD` / resume behaviour for pinned enrollments.

Accept: a reply stops all further steps even if a send job is already queued; the breaker
does not trip below the minimum sample; a paused mailbox is still polled.

## M8 — End-to-end and hardening

- [ ] Sandbox e2e (MailSlurp or AgentMail): send, reply, bounce; confirm `Message-ID` is
      preserved and threads hold.
- [ ] Verify the Microsoft 365 basic-auth situation and record the outcome in ARCHITECTURE.md.
- [ ] Graceful shutdown under load; Redis reconnect; stuck-job handling.
- [ ] Operator read endpoints: per-mailbox health, per-campaign funnel, audit log query.
