#!/usr/bin/env node
/**
 * Sets up the demo shop (`apps/demo-shop`) against the running stack: a fresh
 * sandbox business with exactly what a merchant's integration needs, written to
 * `apps/demo-shop/config.local.json` (git-ignored).
 *
 *   node scripts/demo-shop-setup.mjs            # reuses a working config
 *   node scripts/demo-shop-setup.mjs --force    # always a new business
 *
 * What it creates — test mode only, so nothing here can move real money:
 *
 * 1. **An owner** — a new account (`freshUser`), so the shop never shares a seed
 *    account with a walk that spends from it.
 * 2. **A business**, "Chai & Clay", in test mode. Test mode needs no KYB.
 * 3. **A test API key** with only what a storefront needs: start checkouts,
 *    read payments and their events, refund, read disputes and settlements.
 *    Least privilege, the way the docs tell a merchant to issue one.
 * 4. **A webhook endpoint** for every event, pointed at the shop's receiver on
 *    this machine — allowed only because the sandbox sets
 *    `MERCHANT_WEBHOOKS_ALLOW_LOCAL`.
 * 5. **A donate button** for the JS SDK: the customer picks 1.00–100.00 USD,
 *    and only the shop's own origins may use it.
 *
 * The file holds a test key's secret and a webhook secret. Both are test-mode
 * credentials for a throwaway sandbox business, and the file is git-ignored;
 * the owner's password is not written anywhere (it is the documented sandbox
 * fixture, `SEED_PASSWORD`).
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// By path: the repo root does not depend on the SDK; `apps/demo-shop` does. Built by `pnpm build`.
import { createServerClient } from '../packages/sdk-js/dist/server.js';
import { freshUser } from './lib/fresh-user.mjs';
import { gatewayApi, webUrl } from './ports.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const configPath = process.env.DEMO_SHOP_CONFIG ?? join(root, 'apps', 'demo-shop', 'config.local.json');
const force = process.argv.includes('--force');

const GW = gatewayApi();
const WEB = webUrl();
const PORT = Number(process.env.DEMO_SHOP_PORT ?? 4400);
const SHOP_URL = `http://localhost:${PORT}`;
/** The shop is reachable by either name; a button refuses any origin not on its list. */
const SHOP_ORIGINS = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
/** Webhooks are delivered by a server, not a browser: the address the shop binds, not a name to resolve. */
const WEBHOOK_URL = `http://127.0.0.1:${PORT}/webhooks/finfusion`;

/** What a storefront needs from the server API, and nothing more. */
const PERMISSIONS = ['checkout:write', 'payments:read', 'refunds:write', 'disputes:read', 'settlements:read'];

async function call(user, method, path, body) {
  const res = await fetch(`${GW}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(user?.H ?? {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  if (res.status >= 400) {
    throw new Error(`${method} ${path} -> ${res.status} ${json?.error?.message ?? text.slice(0, 200)}`);
  }
  return json;
}

/** A config that still answers: its key signs, and its business is the one it names. */
async function stillWorks(cfg) {
  if (!cfg?.keyId || !cfg?.secret || !cfg?.webhookSecret || !cfg?.buttonId) return false;
  try {
    const ff = createServerClient({ keyId: cfg.keyId, secret: cfg.secret, apiUrl: GW });
    const account = await ff.request('GET', 'merchant-api/account');
    return account?.merchantId === cfg.merchantId && account?.mode === 'test';
  } catch {
    return false;
  }
}

async function main() {
  if (!force && existsSync(configPath)) {
    const current = JSON.parse(readFileSync(configPath, 'utf8'));
    if (await stillWorks(current)) {
      console.log(`demo-shop-setup: ${configPath} still works (business ${current.merchantId}); nothing to do. --force makes a new one.`);
      return;
    }
    console.log('demo-shop-setup: the existing config no longer works (a reset database?) — making a new business.');
  }

  try {
    await fetch(`${GW.replace(/\/api\/v1$/, '')}/health`);
  } catch {
    throw new Error(`the gateway at ${GW} is not answering — start the stack first (scripts\\restart-all.ps1).`);
  }

  console.log('demo-shop-setup: creating the owner (sign-up, KYC, demo funding — about 10 s)…');
  const owner = await freshUser({ prefix: 'demoshop' });

  const merchant = await call(owner, 'POST', '/merchants', { displayName: 'Chai & Clay', country: 'PK', defaultAsset: 'USD' });
  console.log(`demo-shop-setup: business ${merchant.id} ("${merchant.displayName ?? 'Chai & Clay'}"), test mode`);

  const key = await call(owner, 'POST', `/merchants/${merchant.id}/api-keys`, {
    name: 'Chai & Clay storefront',
    mode: 'test',
    permissions: PERMISSIONS,
  });
  if (!/^ffk_test_/.test(key?.keyId ?? '') || !/^ffs_test_/.test(key?.secret ?? '')) {
    throw new Error('the API key that came back is not a test key — refusing to write it');
  }

  const endpoint = await call(owner, 'POST', `/merchants/${merchant.id}/webhooks`, {
    url: WEBHOOK_URL,
    events: ['*'],
    mode: 'test',
    description: 'Chai & Clay order book',
  });

  const button = await call(owner, 'POST', `/merchants/${merchant.id}/buttons?mode=test`, {
    name: 'Support the clay studio',
    label: 'donate',
    description: 'A donation to the Chai & Clay pottery studio',
    asset: 'USD',
    minAmount: '1.00',
    maxAmount: '100.00',
    allowedOrigins: SHOP_ORIGINS,
    successUrl: `${SHOP_URL}/?donated=1`,
  });

  const config = {
    port: PORT,
    shopUrl: SHOP_URL,
    webUrl: WEB,
    apiUrl: GW,
    merchantId: merchant.id,
    ownerEmail: owner.email,
    keyId: key.keyId,
    secret: key.secret,
    webhookEndpointId: endpoint.id,
    webhookSecret: endpoint.secret,
    buttonId: button.id,
    createdAt: new Date().toISOString(),
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });

  console.log(`demo-shop-setup: wrote ${configPath}`);
  console.log(`  API key   ${key.keyId} (${PERMISSIONS.join(', ')})`);
  console.log(`  webhooks  ${WEBHOOK_URL} (every event)`);
  console.log(`  button    ${button.id} (donate, 1.00–100.00 USD, from ${SHOP_ORIGINS.join(' or ')})`);
  console.log(`  owner     ${owner.email} — sign in to the web app with the sandbox password to see the business`);
  console.log('Start the shop: pnpm --filter @finfusion/demo-shop start');
}

main().catch((e) => {
  console.error(`demo-shop-setup: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
