# Notification service (M01 + M03)

Port **3005**. Templates, channels, delivery and the live socket.

Consumes domain events from the outbox relay and turns them into something a
person reads — in app, by email, or over the WebSocket the payouts screen
listens on.

## The failure this service is shaped around

A template lookup used to fall back to a generic template for an unknown key. A
mistyped key therefore produced an **empty title and an empty body, delivered
successfully** — no error anywhere, and the user got a blank notification.

Everything about the templates is a response to that:

- `templates.ts` is TypeScript, not JSON, so the key set is a type.
- `template-keys.spec.ts` asserts at test time that every key a producer emits
  has a template, and that every template has both an English and an Urdu body.
- Nothing falls back silently. A missing key is loud.

The same lesson is why `apps/web/src/lib/i18n/ur.ts` is typed against `en.ts`
and why `apps/mobile/test/i18n_test.dart` checks key parity in both directions —
both files say so in their own comments.

## Bilingual is a requirement, not a nicety

Every template carries `en` and `ur`. Urdu is a first-class language for this
product's primary market, so a template with only English is a broken template
and the spec treats it as one.

## What is here

| Directory | What it owns |
|---|---|
| `templates/` | Every message, both languages, keyed by event |
| `notify/` | Delivery, dedupe, read state, the inbox API |
| `channels/` | Email (MailHog in sandbox), in-app, push adapter |
| `gateway/` | `/ws/notifications` — the socket the web and mobile apps subscribe to |

## The socket emits one event name

`'notification'`, with `{ id, title, body, category, templateKey, data }`.
There is no per-feature event *name*; `templateKey` (added in P5.11) says which
template rendered it and `data` is the same variables object the inbox row
stores, so a client can route — a `card.3ds_challenge` opens the challenge —
without the socket carrying anything the inbox does not already hold.
`use-batch-socket.ts` still filters on `category`, which remains valid.

**Clients connect through the gateway (:8080), not through Next.** The gateway
wires WebSocket upgrades explicitly since P5.11; before that, no socket had ever
connected through the edge. `next start` does not proxy upgrades through its
rewrites, so the web app connects to `NEXT_PUBLIC_GATEWAY_URL` directly.

## Running it

```
pnpm build
powershell -File scripts/restart-all.ps1
```

Email goes to MailHog on the SMTP port in `.env`; nothing leaves the machine.

## Verifying it

```
pnpm --filter @finfusion/notification test
node scripts/verify-notifications.js
```
