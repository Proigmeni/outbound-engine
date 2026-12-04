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
npm test
```

## Stack (versions matter — these are newer than most examples online)

- Node 22+, TypeScript 7, ESM with `NodeNext`: relative imports need the `.js` extension.
- **Prisma 7** — pinned; do not upgrade to 8. The datasource URL is in `prisma.config.ts`.
  The client is generated to `src/generated/prisma` (git-ignored) and connects through
  `@prisma/adapter-pg`. Import from `src/db/client.ts`.
- **BullMQ 6** — no `repeat` option (use `upsertJobScheduler`), no `QueueScheduler`,
  `ioredis` is an explicit dependency. Job ids must not contain `:` or be all digits.
  Rate limiting is global per queue only. Check `node_modules/bullmq/dist/esm/**/*.d.ts`
  rather than relying on memory of v4/v5.
- Fastify 5, Zod 4, Vitest 5, pino, nodemailer, imapflow.

## Rules

1. **Tenant isolation.** Every query, suppression check, mailbox-pool query and job payload is
   scoped by `clientId`. Child rows reference parents through composite `(id, clientId)`
   foreign keys; keep that pattern for new tables. Domains and mailboxes are never shared.
2. **Never double-send.** The guarantee is the `SentEmail (enrollmentId, stepNumber)` unique
   constraint, claimed before the SMTP call. A retry that finds a `SENDING` row marks it
   `UNCERTAIN` and stops; it never resends. See ARCHITECTURE.md § Sending.
3. **Secrets.** Mailbox credentials are sealed with `SecretBox` (`src/lib/crypto.ts`) and
   decrypted only at the point of use. Never log them, never put them in job payloads or
   `AuditLog`. New secret-bearing field names go in the redaction list in `src/lib/logger.ts`.
4. **External dependencies sit behind the interfaces in `src/adapters/*/types.ts`.** Modules
   depend on the interface; each adapter has a mock so everything is testable offline.
5. **Layering.** `src/modules/*` holds business logic and imports no HTTP or BullMQ code.
   API routes and `src/workers/processors.ts` are thin wrappers around modules.
6. **Per-mailbox pacing lives in Postgres** (`Mailbox.nextAvailableAt`), not in BullMQ. Do not
   schedule sends as long-delayed jobs.
7. **Audit.** State changes write an `AuditLog` row in the same transaction.
8. Do not implement live Icemail calls; only `ManualInfraAdapter` is in scope.
9. Every milestone ships with tests. `npm run typecheck && npm test` must pass before a
   milestone is considered done.
