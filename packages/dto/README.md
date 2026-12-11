# @finfusion/dto

The shapes every FinFusion API shares: the error envelope, the error-code registry,
and cursor pagination. Framework-free, so the web app, scripts and services can all
import it. The rules themselves are in `docs/api-standards.md`.

## Errors

```ts
import { DomainError, ErrorCode } from '@finfusion/dto';

throw new DomainError(ErrorCode.INSUFFICIENT_FUNDS, 'Not enough in your USD wallet.', [
  { field: 'amount', issue: 'exceeds_available' },
]);
```

- `ErrorCode` — the registry. Stable `snake_case` strings; add a code here before a
  service uses it, never rename one.
- `ErrorHttpStatus` — one HTTP status per code (`insufficient_funds` → 422,
  `step_up_required` → 403, …).
- `buildErrorEnvelope(code, message, traceId, details?)` — the
  `{ error: { code, message, traceId, details } }` body. The platform's
  `AllExceptionsFilter` calls it for every error, so a service only throws.

## Pagination

| Export | What it does |
|---|---|
| `DEFAULT_LIMIT`, `MAX_LIMIT` | 20 and 100 |
| `parseLimit(raw)` | Reads `?limit=`. Missing → 20; above 100 → 100; not a positive integer → `400 validation_error` |
| `encodeCursor` / `decodeCursor` | Opaque cursors. Clients only echo them back |
| `toPage(rows, limit, cursorOf)` | Fetch `limit + 1` rows, pass them here, get `{ data, meta: { nextCursor, hasMore } }` |
| `wholeList(rows)` | A list that is never paged (a user's wallets), still in the list envelope |
| `limitedList(rows, limit)` | A capped list with `hasMore` but no cursor |

Offset pagination is deliberately absent: on an append-only ledger `OFFSET` skips
or repeats rows as entries land.

## Checks

```
pnpm --filter @finfusion/dto test
node scripts/verify-api-standards.js   # the envelope and the cursor walk, live
```
