# @finfusion/events

The event contracts (roadmap doc 13): the envelope every event travels in, the topic
catalogue, and per-topic payload schemas.

## The envelope

```ts
import { buildEvent, Topics } from '@finfusion/events';

const event = buildEvent({
  type: Topics.pay.p2pSent,   // 'pay.p2p.sent' — a catalogued name, grouped by module
  aggregateId: payment.id,    // the partition key once a broker is used
  traceId,                    // from the request that caused it
  payload,                    // checked against PAYLOAD_CONTRACTS before it is written
});
```

| Field | Meaning |
|---|---|
| `id` | UUID. Consumers de-duplicate on it; a replay keeps it |
| `type` | The topic name, e.g. `ledger.entry.posted` |
| `version` | Payload schema version, starting at 1 |
| `occurredAt` | ISO-8601 time of the change, not of delivery |
| `traceId` | Ties the event to the request, the logs and the trace |
| `aggregateId` | The thing that changed (a payment, a card, a loan) |
| `actor` | Who caused it, when that is not the owner |

Amounts in payloads are **decimal strings in major units** (`'12.50'`), never minor
units. `decimalString` in `contracts.ts` enforces it; P4.7 found and fixed an event
(`payout.item.completed`) that broke this rule.

## Topics and contracts

- `Topics` — every catalogued name, grouped by module (`Topics.ledger.entryPosted`,
  `Topics.pay.p2pSent`, …). `ALL_TOPICS` is the flat list; `dlqOf(topic)` gives its
  dead-letter name.
- `PAYLOAD_CONTRACTS` and `validateEvent(topic, envelope)` — zod schemas for the
  payloads other services consume. The outbox writers call it before inserting a
  row, so a malformed event fails in the emitting service's own tests rather than
  in a consumer.

## How events travel today

Each service writes the envelope to its own outbox table in the same transaction as
the change, and a relay delivers it. There is no broker yet — see ADR-024, and
`make replay` to re-send a window of events.

## Checks

```
pnpm --filter @finfusion/events test
node scripts/verify-api-standards.js   # live: every emitted type is catalogued
```
