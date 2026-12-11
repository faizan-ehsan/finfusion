import { readFileSync } from 'node:fs';

/**
 * Where the stack actually is, rather than where the documentation says.
 *
 * ## Why this exists
 *
 * Every service port in this repo used to be a literal in fifteen scripts. That
 * was fine until 2026-09-13, when `scripts/verify-phase4-acceptance.mjs` died
 * with `ECONNREFUSED 127.0.0.1:3006` on a machine where the money service was
 * running perfectly — on 13004.
 *
 * Windows reserves blocks of TCP ports for Hyper-V/WinNAT, and on that machine
 * it had taken **2922-3321**: the whole service map (3002-3007) plus the
 * Next.js port, leaving only the gateway's 8080 alone. Services failed to bind
 * with `EACCES` on ports nothing was listening on. `scripts/restart-all.ps1`
 * works around it by relocating to a free band and recording the result in
 * `.ports.json`.
 *
 * A literal port is therefore not a fact about this system; it is an assumption
 * that happened to hold. This module is the single place that resolves it.
 *
 * ## Precedence
 *
 * 1. An explicit environment variable, so CI and one-off runs can override.
 * 2. `.ports.json`, written by the last `restart-all.ps1`.
 * 3. The documented default, so a machine with no reservation behaves exactly
 *    as the docs describe and nothing has to change.
 */

let cached = null;

function portsFile() {
  if (cached !== null) return cached;
  try {
    const raw = readFileSync(new URL('../.ports.json', import.meta.url), 'utf8');
    // PowerShell's ConvertTo-Json writes a UTF-8 BOM, which JSON.parse rejects.
    cached = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    cached = {};
  }
  return cached;
}

/**
 * Resolve one service's base URL.
 *
 * @param {string} service  key in `.ports.json` ('money', 'payments', ...)
 * @param {number} fallback the documented default port
 * @param {string} [envVar] an environment variable that overrides everything
 * @param {string} [suffix] path suffix, e.g. '/api/v1'
 */
export function serviceUrl(service, fallback, envVar, suffix = '') {
  if (envVar && process.env[envVar]) {
    return process.env[envVar].replace(/\/+$/, '') + suffix;
  }
  const port = portsFile()[service] ?? fallback;
  return `http://localhost:${port}${suffix}`;
}

/**
 * The API gateway, including its `/api/v1` prefix.
 *
 * The suffix is *normalised*, not assumed, and that is the load-bearing part:
 * `GATEWAY_URL` is legitimately written both ways. `restart-web.ps1` sets it to
 * a bare origin (the Next.js rewrite adds its own path), a person exporting it
 * by hand usually writes the origin too, and `restart-all.ps1` records the
 * origin in `.ports.json`.
 *
 * A script that pastes the raw value in front of `/auth/login` gets
 * `http://localhost:8080/auth/login` — a 404, served as an HTML page, which
 * then fails to parse as JSON. That exact sequence cost four false failures in
 * the P5.10 battery, reported as `step-up 404` and
 * `Unexpected token '<', "<!DOCTYPE"`.
 */
export function gatewayApi() {
  if (process.env.GATEWAY_URL) {
    const base = process.env.GATEWAY_URL.replace(/\/+$/, '');
    return base.endsWith('/api/v1') ? base : `${base}/api/v1`;
  }
  const recorded = portsFile().apiBase;
  if (recorded) return recorded;
  return `http://localhost:${portsFile()['api-gateway'] ?? 8080}/api/v1`;
}

export const moneyApi = () => serviceUrl('money', 3006, 'MONEY_URL', '/api/v1');
export const paymentsApi = () => serviceUrl('payments', 3007, 'PAYMENTS_URL', '/api/v1');
export const profileApi = () => serviceUrl('user-profile', 3004, 'USER_PROFILE_SERVICE_URL', '/api/v1');
export const notificationApi = () =>
  serviceUrl('notification', 3005, 'NOTIFICATION_SERVICE_URL', '/api/v1');
export const authApi = () => serviceUrl('auth', 3002, 'AUTH_SERVICE_URL', '/api/v1');
export const kycApi = () => serviceUrl('identity-kyc', 3003, 'KYC_SERVICE_URL', '/api/v1');
export const cardsApi = () => serviceUrl('card-issuing', 3008, 'CARD_SERVICE_URL', '/api/v1');
export const merchantApi = () => serviceUrl('merchant', 3009, 'MERCHANT_SERVICE_URL', '/api/v1');
export const engagementApi = () => serviceUrl('engagement', 3010, 'ENGAGEMENT_SERVICE_URL', '/api/v1');

/**
 * The Next.js app.
 *
 * Separate from the service resolver because the web app is not in the service
 * map: it is started by `restart-web.ps1` (or by Playwright's `webServer`), and
 * on a machine where Windows has reserved 3000 it lands in the 13100 band. The
 * recorded value is what that script wrote; the 3000 fallback is the documented
 * default for a machine with no reservation.
 *
 * `verify-web-routes.mjs` defaulting to a bare `localhost:3000` is what made
 * twelve working routes report `fetch failed`.
 */
export function webUrl() {
  if (process.env.WEB_URL) return process.env.WEB_URL.replace(/\/+$/, '');
  const file = portsFile();
  if (file.webUrl) return String(file.webUrl).replace(/\/+$/, '');
  return `http://localhost:${file.web ?? 3000}`;
}

/** Metrics endpoints live at the service root, not under `/api/v1`. */
export const moneyRoot = () => serviceUrl('money', 3006, 'MONEY_URL');
export const paymentsRoot = () => serviceUrl('payments', 3007, 'PAYMENTS_URL');
export const cardsRoot = () => serviceUrl('card-issuing', 3008, 'CARD_SERVICE_URL');
export const merchantRoot = () => serviceUrl('merchant', 3009, 'MERCHANT_SERVICE_URL');
export const engagementRoot = () => serviceUrl('engagement', 3010, 'ENGAGEMENT_SERVICE_URL');

/**
 * The documented default port for every service, keyed as `.ports.json` keys
 * them.
 *
 * `serviceUrl` already knows these, but only one at a time and only when asked.
 * `verify-observability.mjs` needs the whole map, to check that Prometheus is
 * told to scrape every service that has something to say — the check that would
 * have caught payments (3007) being absent from `prometheus.yml` for the whole
 * of M04 while fourteen panels charted its metrics into empty space.
 */
export const SERVICE_PORTS = Object.freeze({
  auth: 3002,
  'identity-kyc': 3003,
  'user-profile': 3004,
  notification: 3005,
  money: 3006,
  payments: 3007,
  'card-issuing': 3008,
  merchant: 3009,
  engagement: 3010,
  'api-gateway': 8080,
});

/** The port a service is actually on, honouring `.ports.json`. */
export function servicePort(service) {
  return portsFile()[service] ?? SERVICE_PORTS[service] ?? null;
}
