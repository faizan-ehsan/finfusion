# Webhooks — delivery and signing

How FinFusion tells your server that something happened to your business, and
how your server can be sure the message came from us. The scheme is implemented
in `services/merchant/src/webhooks/signing.ts`; this page and that file must
agree, and `scripts/verify-merchant.mjs` checks a live delivery against the code
below rather than against the service's own copy.

## 1. Add an endpoint

In the portal, **Developers → Webhooks → Add endpoint**, or:

```http
POST /api/v1/merchants/{merchantId}/webhooks
{ "url": "https://shop.example/webhooks/finfusion",
  "events": ["payment.succeeded", "refund.succeeded"],
  "mode": "test" }
```

The response carries the endpoint's **signing secret** (`whsec_…`). You can reveal
it again later (a live one needs you to confirm it is you), and rotate it.

- `events` is a list of types, or `["*"]` for every type — including types added
  after you subscribed. `GET /merchants/{id}/webhook-event-types` lists them.
- A **test** endpoint receives test-mode events only, a **live** one live events
  only. A live endpoint needs a verified business and must be `https`.
- In the sandbox a test endpoint may be `http://localhost:…`, so you can receive
  webhooks on your laptop. Outside the sandbox, only public `https` addresses are
  accepted, and the address is checked again at the moment we connect.
- An endpoint receives events that happen **after** it was added.

## 2. What we send

One `POST` per event per endpoint, with a JSON body and these headers:

| Header | Example | Meaning |
|---|---|---|
| `X-FF-Event-Id` | `9b2f0c4e-…` | The event. **Identical on every retry and resend** — de-duplicate on it. |
| `X-FF-Event-Type` | `payment.succeeded` | The event's type. |
| `X-FF-Delivery-Id` | `41c7…` | This delivery. A resend is a new delivery of the same event. |
| `X-FF-Delivery-Attempt` | `3` | Which attempt this is, from 1. |
| `X-FF-Signature` | `t=1790622818, v1=5f2b…` | The time this attempt was signed (`t=`, unix seconds) and the HMAC-SHA256 — see below. May hold several `v1=` values. The form is doc 12 §7's. |
| `X-FF-Timestamp` | `1790622818` | The same `t`, on its own — for receivers written against the first version, which had no `t=`. |
| `User-Agent` | `FinFusion-Webhooks/1.0` | |

The body is the event exactly as `GET /merchant-api/events` returns it:

```json
{
  "id": "9b2f0c4e-…",
  "object": "event",
  "type": "payment.succeeded",
  "mode": "test",
  "objectId": "c1d2…",
  "data": { "id": "c1d2…", "object": "payment", "status": "succeeded", "amount": "12.50", "asset": "USD", … },
  "created": 1791191643,
  "createdAt": "2026-10-05T09:14:03.211Z"
}
```

## 3. Verify the signature

```
t              = the t= in X-FF-Signature   (or X-FF-Timestamp, for a signature without one)
signed_payload = t + "." + raw_request_body
expected       = hex( HMAC-SHA256( signing_secret, signed_payload ) )
```

Accept the request if **any** `v1=` value in `X-FF-Signature` equals `expected`
(compare in constant time) **and** `t` is within **300 seconds** of your clock.
Otherwise answer `400` and do nothing. Take `t` from the signature header when it
is there: it is the value that was signed, so moving it breaks the signature.

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

export function isFromFinFusion(secret, headers, rawBody, toleranceSeconds = 300) {
  const header = headers['x-ff-signature'] ?? '';
  const parts = header.split(',').map((part) => part.trim().split('='));
  const ts = parts.find(([k]) => k === 't')?.[1] ?? headers['x-ff-timestamp'];
  if (!/^\d{9,11}$/.test(ts ?? '')) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSeconds) return false;
  const expected = Buffer.from(createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex'));
  return parts.some(([version, value]) => {
    if (version !== 'v1' || !value) return false;
    const given = Buffer.from(value.toLowerCase());
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
```

Three mistakes that make a correct signature fail:

1. **Verifying a re-serialised body.** Use the raw bytes you received. In Express,
   `express.raw({ type: 'application/json' })` on the webhook route — not
   `express.json()`, which parses and loses them.
2. **Checking only the first `v1=`.** During a secret rotation we sign with both
   secrets; the one you hold may be second.
3. **A skewed clock.** The 300-second window is measured against your server's
   clock. Keep it synchronised.

Why each part is signed — the body so an event cannot be altered, the timestamp
so a captured delivery cannot be replayed later — is explained at the top of
`signing.ts`.

## 4. Answer quickly, and with 2xx

Any `2xx` within **10 seconds** is a success. Do the work after answering (queue
it), not before. Everything else is a failure and is retried:

- a non-2xx status — including `3xx`: **redirects are not followed**; register
  the final URL;
- no answer within 10 seconds;
- a connection that fails (refused, reset, DNS, TLS).

We read at most the first kilobyte of your response, and show it in the delivery
log to help you debug.

## 5. Retries, and the dead-letter queue

A failed delivery is tried again after **1 minute, 5 minutes, 30 minutes, 2 hours,
6 hours, 12 hours and 24 hours** (±10%), eight attempts in about 45 hours. After
the eighth it is **dead-lettered**: it stops, your team's developers are notified
("a webhook could not be delivered"), and the endpoint shows as *failing*.

In the **sandbox** the whole schedule runs on the sandbox clock (one "day" is 60
seconds), so it takes about two minutes and you can watch it happen.

Once your server is fixed:

- **Resend** one delivery from the log — sent at once, with the result shown.
- **Redrive** the endpoint — every event whose delivery to it died (or was
  cancelled while it was switched off) and has not since been delivered is queued
  again, once each.

Delivery is **at least once**: a retry can reach you after a slow success, and a
resend is by design a second copy. De-duplicate on `X-FF-Event-Id`. Events for
the same object are **not** guaranteed to arrive in order — read `createdAt`, or
fetch the object, if order matters.

A test ping (**Send test event**, type `webhook.test`) is tried once and never
retried.

## 6. Rotating the secret

**Rotate secret** issues a new one. For a grace period (24 hours by default, up to
72; choose 0 if the old one leaked) every delivery is signed with **both**, so you
can deploy the new secret whenever you are ready. After the grace period only the
new one signs.

## 7. When a webhook never arrives

A webhook is a notification, not the record. If your server was down for longer
than the retry schedule, or you need to reconcile, poll the event log:

```http
GET /api/v1/merchant-api/events?type=payment.succeeded&limit=100     (signed request, payments:read)
```

It returns the same objects the webhooks carried, newest first, with a cursor.
