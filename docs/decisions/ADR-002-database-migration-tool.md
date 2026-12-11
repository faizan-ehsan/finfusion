# ADR-002 — Database migration tooling

- **Status:** Accepted
- **Date:** 2026-07-09
- **Context phase:** Phase 0

## Context

Every NestJS service owns its own Postgres schema (schema-per-service) and needs forward-only, reviewable, reversible migrations. We want a tool that is TypeScript-friendly, works well in a pnpm monorepo, supports raw SQL when needed (the ledger has hand-tuned constraints/partitions), and does not lock us into a heavyweight ORM.

## Decision

Use **node-pg-migrate** for schema migrations (plain SQL / JS migrations, per service, forward + down), with **Prisma** used only as a typed query client where a service benefits from it (not for migrations). The ledger and other correctness-critical services use raw SQL migrations for full control over constraints, partitioning, and isolation.

Considered alternatives:
- **Prisma Migrate** — great DX, but less control over raw SQL constraints/partitioning and awkward for schema-per-service with custom SQL.
- **TypeORM migrations** — tight ORM coupling; we prefer repository/adapters over an all-in ORM in the domain layer.
- **Flyway/Liquibase** — robust but JVM-based, off-stack for a Node monorepo.

## Consequences

- **+** Full SQL control for the ledger and other critical schemas; simple, transparent migrations.
- **+** Typed queries available via Prisma Client where helpful, without ORM lock-in in the domain layer.
- **−** Two tools to understand (migration runner vs. query client); teams must follow the convention (migrations = node-pg-migrate).
- Convention: each service has `migrations/` (node-pg-migrate) and runs them on boot in dev / via CI in higher envs.
