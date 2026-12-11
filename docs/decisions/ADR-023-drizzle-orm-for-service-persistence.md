# ADR-023 — Drizzle ORM + postgres.js for service persistence

- **Status:** Accepted (refines ADR-002)
- **Date:** 2026-07-10
- **Context phase:** Phase 1

## Context

ADR-002 chose node-pg-migrate + Prisma-as-client. Implementing Phase 1 (auth, identity-kyc, profiles) we need a TypeScript-first persistence layer that is: type-safe, strict-mode clean, SQL-transparent (important for auth security and later the ledger), monorepo-friendly (schema-per-service), and installable on Windows **without native build tools** (the machine has no Visual Studio C++, which already broke native `argon2`/`ssh2` builds).

## Decision

Use **Drizzle ORM** with the **postgres.js** driver for all NestJS domain services, and **drizzle-kit** to generate SQL migrations from the typed schema.

- Each service owns a `db/schema.ts` (its schema-per-service tables) and a `db/migrations/` folder (generated SQL, committed, applied on boot in dev / by CI in higher envs).
- A shared `@finfusion/persistence` package provides the connection factory, a Terminus health indicator, and a migration runner so services stay DRY.
- **postgres.js** is pure JS (no native compilation) — avoids the node-gyp/Visual Studio problem entirely.
- The ledger (M02) may still drop to raw SQL via the same connection for hand-tuned constraints/partitions; Drizzle exposes the underlying client for that.

Considered alternatives:
- **Prisma** — great DX but a heavy codegen step, its own migration engine, and a separate query engine binary; more friction for schema-per-service in a monorepo.
- **node-pg-migrate + raw pg** — full control but verbose and untyped; slower to build many domain tables safely.
- **TypeORM** — decorator/ORM coupling in the domain layer, which we avoid.

## Consequences

- **+** End-to-end type safety from schema → query → result; SQL stays visible and reviewable; no native build tools required; fast cold installs.
- **+** Migrations are plain committed SQL (auditable), generated from the typed schema.
- **−** Supersedes ADR-002's Prisma/node-pg-migrate choice; the ledger keeps the option of raw SQL through the shared connection.
- Convention: `pnpm --filter <svc> db:generate` (drizzle-kit generate) and migrations run via `@finfusion/persistence` on service boot in dev.
