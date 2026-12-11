# Every live verification script, one run, one verdict.
#   powershell -ExecutionPolicy Bypass -File scripts\verify-all.ps1
# Needs the stack up: powershell -File scripts\start-all.ps1
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Push-Location $root

# --- One shared precondition: GATEWAY_URL carries its path -------------------
#
# Seventeen scripts read `process.env.GATEWAY_URL ?? 'http://localhost:8080/api/v1'`
# and paste the result in front of `/auth/login`. The fallback has the `/api/v1`
# prefix; an *exported* value usually does not, because the origin is what every
# other consumer wants — `restart-web.ps1` passes it to the Next.js rewrite,
# `restart-all.ps1` records it in `.ports.json` as `gatewayUrl`.
#
# So a session with `GATEWAY_URL=http://localhost:8080` set makes every one of
# those scripts ask for `/auth/login` instead of `/api/v1/auth/login`. The
# gateway answers 404 with an HTML page, and the walk reports
# `Unexpected token '<', "<!DOCTYPE"`. Four walks failed that way in the P5.10
# battery and not one of the messages mentioned a URL.
#
# Normalised here because this is the battery's single entry point and the
# assumption is shared by everything it runs. `gatewayApi()` in ports.mjs does
# the same for anything that imports it; a script run by hand with a bare origin
# is still on its own, which is worth knowing.
if ($env:GATEWAY_URL -and -not $env:GATEWAY_URL.TrimEnd('/').EndsWith('/api/v1')) {
  $env:GATEWAY_URL = $env:GATEWAY_URL.TrimEnd('/') + '/api/v1'
  Write-Output "  note  GATEWAY_URL had no /api/v1 prefix; using $($env:GATEWAY_URL)"
}

$scripts = @(
  # M01–M03. The Phase 0–7 audit found that this board began at M04: the walks
  # written for Phases 1–3 existed, passed when run by hand, and had never been
  # part of the one verdict anyone looks at — so "ALL GREEN" said nothing about
  # transfers, payment links, requests, schedules, notifications or the live
  # balance stream. They are here now, in phase order.
  @{ name = 'wallet lifecycle';  file = 'scripts\verify-wallet-lifecycle.js' },
  @{ name = 'assets + funding';  file = 'scripts\verify-assets-funding.js' },
  @{ name = 'money core';        file = 'scripts\verify-phase2.js' },
  @{ name = 'FX cache';          file = 'scripts\verify-fx-cache.js' },
  @{ name = 'internal posting';  file = 'scripts\verify-internal-posting.js' },
  @{ name = 'live balances';     file = 'scripts\verify-live-stream.js' },
  @{ name = 'P2P';               file = 'scripts\verify-p2p.js' },
  @{ name = 'bank transfers';    file = 'scripts\verify-transfers.js' },
  @{ name = 'payment links';     file = 'scripts\verify-links.js' },
  @{ name = 'requests + split';  file = 'scripts\verify-requests.js' },
  @{ name = 'schedules';         file = 'scripts\verify-schedules.js' },
  @{ name = 'notifications';     file = 'scripts\verify-notifications.js' },
  @{ name = 'voucher expiry';    file = 'scripts\verify-voucher-expiry.mjs' },
  @{ name = 'phase 4 acceptance'; file = 'scripts\verify-phase4-acceptance.mjs' },
  @{ name = 'web screens';       file = 'scripts\verify-web-screens.mjs' },
  @{ name = 'mobile screens';    file = 'scripts\verify-mobile-screens.mjs' },
  @{ name = 'client bodies';     file = 'scripts\verify-client-contracts.mjs' },
  @{ name = 'documents';         file = 'scripts\verify-docs.mjs' },
  @{ name = 'web routes';        file = 'scripts\verify-web-routes.mjs' },
  @{ name = 'client contracts';  file = 'scripts\verify-contracts.mjs' },
  @{ name = 'refund + cancel';   file = 'scripts\verify-refund-cancel.mjs' },
  @{ name = 'PDF statement';     file = 'scripts\verify-statement.mjs' },
  @{ name = 'activity feed';     file = 'scripts\verify-activity.js' },
  @{ name = 'QR round-trip';     file = 'scripts\verify-qr.mjs' },
  @{ name = 'NUL bytes';         file = 'scripts\find-nul-bytes.mjs' },
  # Needs no services — it reads docs/posting-schemes.md and checks the
  # arithmetic. Included here because the schemes are the specification the
  # ledger implements, and nothing was checking them for the first nine.
  @{ name = 'posting schemes';   file = 'scripts\verify-posting-schemes.mjs' },
  # M04. Added in P4.5's audit, when it turned out this aggregate gate had not
  # been run since P4.2 — three chunks of work had gone in without it, and the
  # first run back found a live 500 nobody had noticed.
  @{ name = 'top-ups & vouchers'; file = 'scripts\verify-topups.mjs' },
  # P4.6. Registered with the chunk rather than at the phase audit, which is the
  # lesson from the line above: a script nobody runs is a script that stops
  # being true. This one found three things on its first run — a route the
  # gateway could not reach, `activity.one()` missing the branch `list()` had,
  # and a CHECK constraint the TypeScript union had drifted from.
  @{ name = 'remittance';        file = 'scripts\verify-remittance.mjs' },
  # P4.7. Registered with the chunk, like the line above. Its first run found a
  # real defect: the worker has no JWT, so every payout item was being judged
  # against tier-0 limits regardless of who sent it.
  @{ name = 'payouts';           file = 'scripts\verify-payouts.mjs' },
  # P4.8. Registered with the chunk, like the two above, and its first run paid
  # for itself: `POST /internal/savings/accrue` answered 500 every time it had
  # anything to credit, because the route returned a bigint and JSON cannot
  # serialise one. No unit test could see it — they all call the service, and
  # the worker never serialises its own return value.
  #
  # It also found that `/profile/me` does not exist, which the payouts walk had
  # been quietly tolerating by falling back to a hard-coded handle.
  @{ name = 'savings';           file = 'scripts\verify-savings.mjs' },
  # P4.9. Registered with the chunk, like the three above. It runs last on
  # purpose: it reads what every earlier walk wrote, so a categorised donut here
  # is also evidence the relay kept up with the whole battery.
  @{ name = 'insights';          file = 'scripts\verify-insights.mjs' },
  # Cross-cutting conformance against doc 12 (API standards) and doc 13 (event
  # catalog). It existed since Phase 2 and was never in this list, so it had not
  # run in months — and it only ever checked four M02 paths, so it would have
  # passed anyway. P4.9's audit widened it to every reachable list and found
  # **29 endpoints** across fourteen controllers returning `{ data }` with no
  # `meta`, in flat contradiction of a one-line standard.
  #
  # Registered last because it walks a large part of the surface and is the
  # slowest of the set.
  @{ name = 'API standards';     file = 'scripts\verify-api-standards.js' },
  # M05. `verify-cards.mjs` was written in P5.6 and then not registered here,
  # which is the mistake this list has now made four times — the comments above
  # are a record of it. A walk that is not in the aggregate gate runs once, on
  # the day it is written, and is never true again.
  @{ name = 'cards';             file = 'scripts\verify-cards.mjs' },
  # Not a live walk: it reads the service sources, prometheus.yml and every
  # Grafana dashboard, and checks the four things a metric needs to be true at
  # once. Its first run found that Prometheus had never been told to scrape the
  # payments service, so every M04 panel shipped in Phase 4 had been charting
  # into empty space — and four outbox counters nothing charted at all.
  @{ name = 'observability';     file = 'scripts\verify-observability.mjs' },
  # Phase 6 audit. "Every service ships OpenAPI 3.1" (Shared Context): what each
  # running service serves at /api/docs-json, validated against the 3.1 schema —
  # open since P5.10, when relabelling 3.0 would have been a false claim.
  @{ name = 'OpenAPI 3.1';       file = 'scripts\verify-openapi.mjs' },
  # Shared Context line 9's "health/readiness probes", checked by reading the
  # body rather than the status. From Phase 0 to P5.10 all seven database-backed
  # services answered /health/ready with 200 and an empty `details` — the
  # Postgres indicator was never exported from their DbModules, so the probe
  # checked nothing and said ready. A status-code check would have passed it
  # forever; this one failed on seven of seven the first time it ran.
  @{ name = 'health probes';     file = 'scripts\verify-health.mjs' },
  # P5.11. No WebSocket had ever connected through the gateway — the proxy only
  # wired upgrades lazily from an HTTP request a websocket client never sends —
  # and the payout screen's polling floor hid it for a phase. A gate on the
  # transport itself, beneath every feature that rides it.
  @{ name = 'sockets';           file = 'scripts\verify-sockets.mjs' },
  # M06. `verify-merchant.mjs` has grown with every P6 step — businesses, team,
  # API keys, checkout, payments, refunds, saved methods, links — and had not
  # been registered here: the fifth time this list has been told about a walk
  # after the walk was written. Registered the day it was noticed.
  @{ name = 'merchant';          file = 'scripts\verify-merchant.mjs' },
  # P6.9, registered with the chunk. P06's end-to-end path through a merchant's
  # own site: the JS SDK in a real browser on another origin, the signed server
  # API, webhooks verified and refused, settlement, refunds and a dispute — as a
  # merchant would wire them, not as FinFusion calls itself.
  @{ name = 'demo shop';         file = 'scripts\verify-demo-shop.mjs' },
  # P6.10, registered with the chunk. The calls each of the 34 portal screens
  # makes, in the order a person makes them, in test mode — and what a cashier
  # may and may not do.
  @{ name = 'merchant portal';   file = 'scripts\verify-merchant-portal.mjs' },
  # M07. The agent network and cash at the counter, through the gateway, on
  # fresh accounts (P7.1, P7.2): apply, approve, float, a cash-in and a cash-out
  # authorised by the customer's real code, settlement and its reconciliation.
  @{ name = 'agents';            file = 'scripts\verify-agents.mjs' },
  # P7.3. Rewards across three services: a bill paid in payments and a P2P send
  # forwarded to engagement pay cashback, points and a referral; missions,
  # a promo code, the campaign manager's four eyes, the points liability.
  @{ name = 'rewards';           file = 'scripts\verify-rewards.mjs' },
  # P7.4 + P7.5. A fresh account refused a loan (403, with its factors), a real
  # short history, scored again on the sandbox clock, a loan out and repaid,
  # the receivable reconciled; then its e-statement, tax summary and a
  # proof-of-funds letter verified without signing in.
  @{ name = 'loans + statements'; file = 'scripts\verify-loans-statements.mjs' },
  # P6.12. P06's acceptance sentence, walked for one new business with the money
  # checked to the cent at every step and the ledger invariant at the end. In
  # this list from the day it was written — the lesson of the comments above —
  # though it takes about five minutes: T+2 is two sandbox days.
  @{ name = 'phase 6 acceptance'; file = 'scripts\verify-phase6-acceptance.mjs' },
  # P7.8. P07's acceptance sentence: a cash-in with its commission, a campaign
  # written, approved by someone else and paid, the statement against the
  # wallet, a loan repaid. Its default leg needs ENGAGEMENT_SANDBOX_DAY_SECONDS=5
  # (an hour at 60 s) and is skipped, said so, on the normal clock.
  @{ name = 'phase 7 acceptance'; file = 'scripts\verify-phase7-acceptance.mjs' },
  # Not a live walk: it reads the screens' source for English that bypasses
  # `t()`. It had a list of folders and never ran in this gate, so the checkout's
  # untranslated step-up dialog and error state were found by eye in P6.3.
  @{ name = 'untranslated copy'; file = 'scripts\scan-untranslated.mjs' },
  # Not a live walk either: every screen the four screens documents list for a
  # built module (M00–M07), checked against the web pages and the phone's
  # router. Written in the Phase 0–7 audit, when the screen count in the README
  # turned out to be hand-typed and two phases out of date.
  @{ name = 'screen inventory';  file = 'scripts\verify-screen-inventory.mjs' }
)

# Output is captured rather than discarded, so a failure can say *why*.
#
# It used to go to `$null`. Two M04 walks then failed here while passing when
# run on their own, and the board's only word on it was "FAIL (exit 1)" — which
# is a verdict, not a finding. Diagnosing it meant re-running each script by
# hand, which is exactly the work this file exists to save.
$failed = 0
Write-Output ''
foreach ($s in $scripts) {
  $out = & node $s.file 2>&1
  $ok = $LASTEXITCODE -eq 0
  $code = $LASTEXITCODE
  if (-not $ok) { $failed++ }
  Write-Output ("  {0,-18} {1}" -f $s.name, $(if ($ok) { 'PASS' } else { "FAIL (exit $code)" }))

  if (-not $ok) {
    # Only the lines that say something went wrong, plus any final message the
    # script chose to print — a script that stops early usually explains itself,
    # and burying that under 40 green lines helps nobody.
    $out | Where-Object { $_ -match 'FAIL|crashed|Stopped|allowance|Error' } |
      Select-Object -First 12 |
      ForEach-Object { Write-Output ("       {0}" -f ($_ -replace '^\s+', '')) }
  }
}

Write-Output ''
Write-Output ("  {0}" -f $(if ($failed -eq 0) { "ALL $($scripts.Count) GREEN" } else { "$failed of $($scripts.Count) FAILED" }))
Write-Output ''
Pop-Location
exit $failed
