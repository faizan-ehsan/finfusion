# ADR-024 — Local runtime, and the platform pieces deferred to later modules

- **Status:** Accepted (written up in the Phase 0–7 audit; each choice shipped earlier)
- **Module:** M00 Platform Foundation, carried through M01–M07
- **Deciders:** the FinFusion team
- **Number:** ADR-020 is reserved by M13 (admin audit hash-chain) and ADR-021 by M14
  (Flutter state and navigation), so this record takes the next free number.

## Context

Doc 07 (system architecture), doc 13 (event catalog) and doc 09 (design system)
describe the platform at launch: every service in a container, events on Kafka
(Redpanda locally) with a schema registry, gRPC on the hot paths, and a Storybook
catalog for every component. Phases 0–7 were built on one Windows laptop for a
final-year project with a fixed evaluation date. Some of those pieces had no
consumer yet, and some cost more to run locally than they returned. This record
says which ones were deferred, what stands in for each, and when each arrives, so
that nobody reads the gap as an accident.

## Decision

| Launch design (roadmap) | What Phases 0–7 run | Arrives with |
|---|---|---|
| Every service in a container (`apps` compose profile, Helm) | Services and the web app run as host Node processes: `pnpm dev`, or `scripts/start-all.ps1` on Windows. Compose runs the infrastructure only (profiles `infra`, `tls`, `all`). | M15 (images, Helm, Terraform) |
| Kafka/Redpanda as the event backbone | Each service writes events to its own `<schema>.outbox` table in the same transaction as the change. A relay in that service delivers each row over internal HTTP (`x-internal-key`) to the services that consume it, and marks it published. Payments and engagement record every event id they handle, so a second delivery is a no-op. Redpanda runs in the `infra` profile, but nothing produces to it yet. | When a second replica or a stream consumer needs it — Phase 8 market data at the latest. The relays change target; the envelope and the API do not. |
| `make replay topic=…` from Kafka | `make replay service=… since=…` clears `published_at` on the chosen outbox rows, so the running relay sends them again through the same path (`scripts/replay-outbox.mjs`, dry run unless `apply=1`). | Same as Kafka |
| BullMQ job queues | Leader-elected workers on Postgres advisory locks (one per job, pinned to one connection — see the P5.10 entry in `docs/known-gaps.md`). No Redis dependency for correctness. | Not planned to change |
| gRPC for wallet↔ledger and engine calls | Internal HTTP. The wallet and the ledger live in one service (money), so that path is in-process. | Phase 8, with the Rust engines (ADR-001) |
| Storybook catalog for every component | No Storybook. `packages/ui` holds the tokens (`tokens.json` → CSS variables by `packages/ui/scripts/tokens-to-css.mjs`); the Flutter theme (`apps/mobile/lib/theme/app_theme.dart`) mirrors the same values by hand. Components live in `apps/web/src/components` and `apps/mobile/lib/widgets`. Visual checks are Playwright screen runs, `verify-web-screens.mjs`, and Flutter golden tests (`apps/mobile/test/golden/`). See `docs/design-system.md`. | Revisit in M14 if a second web app needs the same components |
| TLS everywhere | Plain HTTP between local processes. `make up-tls` puts Caddy in front of the gateway and web app on `https://localhost:8443` with Caddy's local CA. | M15 (real certificates, WAF) |
| CORS allow-list per app | The development gateway answers `*`, safe only because no cookie carries a credential. | M15 |
| RabbitMQ, MongoDB, Elasticsearch, ClickHouse | Started by the `infra` profile so later modules can assume them; no Phase 0–7 service uses them. | The modules that name them (Phase 8 onward) |

## Consequences

- One laptop runs the whole stack: nine services, the gateway, the web app and the
  infrastructure containers. A service restart is a Node process restart, not an
  image rebuild.
- The outbox gives the delivery guarantee the roadmap asks for (at-least-once,
  replayable, idempotent consumers) without a broker. What it does not give is
  fan-out to consumers that are not known in advance, and a durable topic other
  systems can read. That is the reason it changes before the exchange.
- The checks that stand in for Storybook test whole screens rather than isolated
  components. A component used on one screen only is tested only there.
- Each deferral above is also listed in `docs/known-gaps.md`, so the list a reader
  checks before a demo is complete.

## Alternatives considered

- **Run everything in containers now.** Rejected for Phases 0–7: an image rebuild
  per change is slower than a process restart, and the evaluation needs a working
  product more than a deployment shape that M15 will redo anyway.
- **Publish to Redpanda and consume from it now.** Rejected for Phases 0–7: it adds
  a moving part to every money flow and a second place for an event to be lost,
  with no consumer that needs a topic. The outbox is the part that matters for
  correctness, and it is in place.
