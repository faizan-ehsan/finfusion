# C4 — system context and containers (as built, Phases 0–7)

Roadmap doc 07 draws the platform at launch. This page draws what runs today, so the
two can be compared. Where they differ, ADR-024 says why and when the gap closes.

## Level 1 — system context

```mermaid
flowchart LR
  customer([Customer<br/>web + mobile])
  merchant([Merchant<br/>portal at /m + server API])
  agent([Cash agent<br/>agent portal at /a + agent app])
  staff([FinFusion staff<br/>admin console at /admin])
  shop([A merchant's shop<br/>demo-shop, sdk-js])

  ff[[FinFusion<br/>wallet, payments, cards,<br/>merchant suite, agents, rewards, loans]]

  bank[(Bank rails<br/>simulated, ADR-008)]
  network[(Card network + 3-D Secure<br/>simulated, ADR-013)]
  billers[(Billers, telcos, charities<br/>simulated catalogue)]
  mail[(Email<br/>MailHog locally)]

  customer --> ff
  merchant --> ff
  agent --> ff
  staff --> ff
  shop -- checkout widget, signed API calls --> ff
  ff -- signed webhooks --> shop
  ff --> bank
  ff --> network
  ff --> billers
  ff --> mail
```

Every outside party is simulated inside the sandbox. Nothing moves real money, and
both apps carry a sandbox banner that says so.

## Level 2 — containers

```mermaid
flowchart TB
  subgraph clients[Clients]
    web[apps/web — Next.js :3000<br/>user app, merchant /m,<br/>agent /a, admin /admin]
    mobile[apps/mobile — Flutter<br/>user app + agent app]
    demo[apps/demo-shop<br/>a foreign-origin shop]
  end

  caddy[Caddy :8443<br/>local TLS, optional]
  gw[api-gateway :8080<br/>routing, x-request-id,<br/>rate-limit headers, WebSocket upgrade]

  subgraph services[NestJS services on the platform template]
    auth[auth :3002<br/>sign-in, MFA, passkeys,<br/>sessions, step-up, JWKS]
    kyc[identity-kyc :3003<br/>KYC cases, tiers, screening]
    profile[user-profile :3004<br/>profile, contacts, settings]
    notify[notification :3005<br/>email, in-app, push,<br/>/ws/notifications]
    money[money :3006<br/>double-entry ledger,<br/>wallets, FX, SSE stream]
    pay[payments :3007<br/>P2P, bank, links, schedules,<br/>bills, top-ups, remit, payouts,<br/>savings, insights, activity]
    cards[card-issuing :3008<br/>vault, cards, controls,<br/>authorizations, network sim, 3DS]
    merch[merchant :3009<br/>KYB, checkout, invoices,<br/>subscriptions, settlement,<br/>disputes, webhooks]
    eng[engagement :3010<br/>agents, rewards, statements,<br/>nano-loans, credit score]
  end

  subgraph data[Infrastructure — Docker Compose]
    pg[(PostgreSQL :5433<br/>one schema per service)]
    redis[(Redis<br/>FX rate cache, passkey challenges,<br/>idempotency records)]
    minio[(MinIO<br/>receipt, invoice and<br/>statement PDFs)]
    mh[(MailHog)]
    obs[OTel collector,<br/>Prometheus, Grafana]
  end

  web --> gw
  mobile --> gw
  demo --> gw
  caddy --> gw
  caddy --> web
  gw --> auth & kyc & profile & notify & money & pay & cards & merch & eng

  pay -- postings --> money
  pay -- tier and limits --> kyc
  cards -- holds, captures --> money
  merch -- charges, settlement --> money
  merch -- card acquiring --> cards
  eng -- float, cash, loans --> money

  services -. outbox relays, internal HTTP .-> notify
  services --> pg
  services --> redis
  pay & merch & eng --> minio
  notify --> mh
  services -. metrics, traces .-> obs
```

## What the arrows mean

- **Client → gateway.** Every client call goes to `/api/v1/*` on the gateway, which
  forwards by path prefix (`services/api-gateway/src/routes.ts`). The web app in a
  browser reaches it through a Next.js rewrite, so it is same-origin.
- **Service → money.** Only the money service writes the ledger. Other services ask
  it to post a journal over internal HTTP, each with an idempotency key. ADR-009 says
  why policy stays out of the ledger.
- **Tier and limits.** `identity-kyc` is the source of truth for a user's tier and
  what it allows (`GET /internal/kyc/tier`, ADR-004). Payments asks it before it
  counts a movement against a limit (ADR-010).
- **Dotted outbox arrows.** A state change and its event are written in one
  transaction. A relay in the emitting service delivers the event afterwards and
  retries until it lands. ADR-024 explains why this is not Kafka yet.
- **Live updates.** Balances stream from the money service as Server-Sent Events
  (ADR-007). Notifications, card purchases and 3-D Secure challenges arrive over
  Socket.IO at `/ws/notifications`.

## Differences from doc 07

| Doc 07 | Today | Record |
|---|---|---|
| Kafka + schema registry as the event backbone | Transactional outbox, relays over internal HTTP | ADR-024 |
| Services in containers on Kubernetes | Host Node processes; Compose runs the infrastructure | ADR-024 |
| Merchant portal as its own app | Inside `apps/web` at `/m` | ADR-016 |
| gRPC on hot paths | Internal HTTP; wallet and ledger share one service | ADR-024 |
| Rust engines (matching, risk) | Not started — Phase 8 onward | ADR-001 |
