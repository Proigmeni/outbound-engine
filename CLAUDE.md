# Outbound Engine

Backend for a managed AI outbound email service (B2B). Internal operator REST API plus
background workers. No client-facing frontend, auth portal, billing, or OAuth in v1.

Read these before changing anything:

- `docs/ARCHITECTURE.md` — system flow, policies, queue topology, invariants.
- `docs/IMPLEMENTATION_PLAN.md` — ordered milestones with acceptance criteria. Work through
  them in order and tick items off as they land.

## Commands

```bash
npm run db:up         # Postgres (host port 5433) + Redis via docker compose
npm run db:migrate    # apply migrations, regenerate client
npm run dev:api       # operator API on :3000
npm run dev:worker    # workers; WORKER_GROUP selects the group (default: all)
npm run typecheck
npm test                  # unit + integration (integration needs Postgres)
npm run test:unit         # no database needed
npm run test:integration
```

Integration tests use their own database (default `outbound_test` on the docker-compose
Postgres; override with `TEST_DATABASE_URL`). The name must end in `_test`: it is created and
migrated automatically, then truncated before every test. Build fixtures with the factories in
`test/helpers/factories.ts`.

## Stack (versions matter — these are newer than most examples online)

- Node 22+, TypeScript 7, ESM with `NodeNext`: relative imports need the `.js` extension.
- **Prisma 7** — pinned; do not upgrade to 8. The datasource URL is in `prisma.config.ts`.
  The client is generated to `src/generated/prisma` (git-ignored) and connects through
  `@prisma/adapter-pg`. Import from `src/db/client.ts`, and build any other client with
  `createPrismaClient()`: it pins the session to UTC, which the adapter needs to read
  `timestamptz` correctly (`test/integration/timezone.test.ts`).
- **BullMQ 6** — no `repeat` option (use `upsertJobScheduler`), no `QueueScheduler`,
  `ioredis` is an explicit dependency. Job ids must not contain `:` or be all digits.
  Rate limiting is global per queue only. Check `node_modules/bullmq/dist/esm/**/*.d.ts`
  rather than relying on memory of v4/v5.
- Fastify 5, Zod 4, Vitest 5, pino, nodemailer, imapflow.

## Rules

1. **Tenant isolation.** Every query, suppression check, mailbox-pool query and job payload is
   scoped by `clientId`. Child rows reference parents through composite `(id, clientId)`
   foreign keys; keep that pattern for new tables, and add new tables to the clientId
   immutability trigger (migration `20261204010000_tenant_rows_immutable`). Domains and
   mailboxes are never shared.
   - Module functions take a `Tenant` — `{ db, clientId }` from `tenantFor(clientId)` or
     `tenantOf(req)` — whose `db` injects and enforces `clientId` on every model operation
     (`src/db/tenant.ts`). Wrap multi-step writes in `inTenantTx(t, fn)`: it opens a
     transaction, or joins the caller's when `t.db` is already one, so functions compose.
   - Create rows through it with the scalar form (`clientId` omitted or equal), never
     `client: { connect }`.
   - Only files named `*.system.ts` may import the unscoped `db()` — for cross-tenant work such
     as ticks and fan-outs, which should list ids and then call `forClient`. Raw SQL is
     not scoped and belongs only there. `test/unit/architecture.test.ts` enforces this.
   - API routes for client-owned resources are registered in `tenantRoutes`
     (`src/api/routes/index.ts`), mounted under `/clients/:clientId`; handlers get the scoped
     db from `tenantOf(req)`.
2. **Never double-send.** The guarantee is the `SentEmail (enrollmentId, stepNumber)` unique
   constraint, claimed before the SMTP call. A retry that finds a `SENDING` row marks it
   `UNCERTAIN` and stops; it never resends. See ARCHITECTURE.md § Sending.
3. **Secrets.** Mailbox credentials are sealed with `SecretBox` (`src/lib/crypto.ts`) and
   decrypted only at the point of use. Never log them, never put them in job payloads or
   `AuditLog`. New secret-bearing field names go in the redaction list in `src/lib/logger.ts`.
4. **External dependencies sit behind the interfaces in `src/adapters/*/types.ts`.** Modules
   depend on the interface; each adapter has a mock so everything is testable offline. They are
   bundled in `Deps` (`src/deps.ts`, built by `depsFromEnv()`); module functions take the
   slice they need (`Pick<Deps, 'resolver' | 'now'>`) and get time from `deps.now()`, never
   `new Date()`. Tests use `mockDeps()` from `test/helpers/deps.ts`, which has a controllable
   clock. Never make a network call inside a database transaction.
5. **Layering.** `src/modules/*` holds business logic and imports no HTTP or queue code: a
   module returns what happened, and the caller decides what runs next. That orchestration
   lives in `src/pipeline/`, which enqueues through the `JobQueue` interface (`deps.jobs`;
   `MockJobQueue` in tests). API routes and `src/workers/processors.ts` stay thin.
6. **Per-mailbox pacing lives in Postgres** (`Mailbox.nextAvailableAt`), not in BullMQ. Do not
   schedule sends as long-delayed jobs.
7. **Audit.** State changes write an `AuditLog` row with `recordAudit(tx, …)` inside the same
   transaction (it refuses a non-transaction client). Use `changedFields` for before/after;
   secrets are redacted automatically. API handlers pass `req.actor`.
8. **Zod 4: `.partial()` keeps `.default()`.** Never build a PATCH schema by calling `.partial()`
   on a schema with defaults — omitted fields would be reset. Define field shapes without
   defaults and add defaults only on the create schema (see `src/modules/clients/schemas.ts`).
9. **API conventions.** Validate with `parse(schema, req.body | req.query | req.params, part)`.
   Lists use `paginationQuery` + `pageArgs` + `toPage` (cursor pagination, newest first).
   Throw `AppError` subclasses from `src/lib/errors.ts`; Prisma unique/not-found/foreign-key
   errors are mapped to 409/404/409 automatically, and 500s never expose the message.
10. Do not implement live Icemail calls; only `ManualInfraAdapter` is in scope.
11. Every milestone ships with tests. `npm run typecheck && npm test` must pass before a
   milestone is considered done.
