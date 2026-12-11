# hello — the reference service

The smallest service built on the platform template (`@finfusion/platform`). It holds
no data and moves no money. It exists to prove, in Phase 0, that the template wires
everything a real service needs, and it stays as the quickest way to check that the
template still does.

## What it proves

| Route (via the gateway) | Shows |
|---|---|
| `GET /api/v1/hello` | The service is up, and the `traceId` in the body is the `x-request-id` the gateway set — trace propagation end to end |
| `POST /api/v1/hello/echo` with `{ "count": 5 }` | Strict validation: `count` must be an integer from 1 to 100; anything else, or an unknown field, is a `400` in the uniform error envelope |
| `GET /api/v1/hello/boom` | A `DomainError` rendered as `404 not_found` with its `traceId` — the envelope from `AllExceptionsFilter` |
| `GET /health/live`, `/health/ready` | The health module |
| `GET /metrics` | Prometheus RED metrics from the metrics interceptor |
| `GET /api/docs` | Its OpenAPI 3.1 document |

All three `hello` routes are `@Public()`, so no token is needed.

## Run it

```
pnpm --filter @finfusion/hello-service dev     # port 3001, or HELLO_SERVICE_PORT
curl http://localhost:3001/api/v1/hello
```

It is not started by `scripts/start-all.ps1` and is not one of the nine product
services; `verify-docs.mjs` skips it for that reason.

## Starting a new service

Do not copy this folder. `make new-service name=<name> port=<port>`
(`scripts/new-service.mjs`) scaffolds a service from the platform template with auth,
the error envelope, trace ids, health, metrics, OpenAPI and a first controller test
already wired. It prints the two steps it leaves to you: the gateway route prefix,
and a database schema if the service stores data.
