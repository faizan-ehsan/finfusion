'use client';

import { useEffect, useMemo, useState } from 'react';
import { BookOpen, Download, ExternalLink, KeyRound, Webhook } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { useM } from '@/lib/use-merchant';
import { CodeBlock, CopyValue, LinkButton, Mono, Panel, PortalPage, Tabs } from '@/components/merchant/ui';

/**
 * Screen #30 — the integration reference, in the portal: how to sign a server
 * request, every endpoint of the server API with the key permission it needs,
 * the JS SDK for the browser and the server, webhook verification, and code
 * that runs. The full OpenAPI document is linked from the gateway's index.
 *
 * The examples use this deployment's own address, so they can be pasted as
 * they are; nothing secret is ever put into them.
 */

interface Endpoint {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  perm: string;
  what: MessageKey;
}

const API: Array<{ group: MessageKey; endpoints: Endpoint[] }> = [
  {
    group: 'm.docs.g.checkout',
    endpoints: [
      { method: 'POST', path: '/merchant-api/checkout/sessions', perm: 'checkout:write', what: 'm.docs.ep.sessionCreate' },
      { method: 'GET', path: '/merchant-api/checkout/sessions', perm: 'payments:read', what: 'm.docs.ep.sessionList' },
      { method: 'GET', path: '/merchant-api/checkout/sessions/:id', perm: 'payments:read', what: 'm.docs.ep.sessionGet' },
      { method: 'POST', path: '/merchant-api/checkout/sessions/:id/expire', perm: 'checkout:write', what: 'm.docs.ep.sessionExpire' },
    ],
  },
  {
    group: 'm.docs.g.payments',
    endpoints: [
      { method: 'POST', path: '/merchant-api/payments/charge', perm: 'payments:write', what: 'm.docs.ep.charge' },
      { method: 'GET', path: '/merchant-api/payments', perm: 'payments:read', what: 'm.docs.ep.paymentList' },
      { method: 'GET', path: '/merchant-api/payments/:id', perm: 'payments:read', what: 'm.docs.ep.paymentGet' },
      { method: 'POST', path: '/merchant-api/refunds', perm: 'refunds:write', what: 'm.docs.ep.refundCreate' },
      { method: 'GET', path: '/merchant-api/refunds', perm: 'payments:read', what: 'm.docs.ep.refundList' },
      { method: 'GET', path: '/merchant-api/orders', perm: 'payments:read', what: 'm.docs.ep.orderList' },
      { method: 'GET', path: '/merchant-api/events', perm: 'payments:read', what: 'm.docs.ep.events' },
    ],
  },
  {
    group: 'm.docs.g.customers',
    endpoints: [
      { method: 'POST', path: '/merchant-api/customers', perm: 'customers:write', what: 'm.docs.ep.customerCreate' },
      { method: 'GET', path: '/merchant-api/customers', perm: 'customers:read', what: 'm.docs.ep.customerList' },
      { method: 'PATCH', path: '/merchant-api/customers/:id', perm: 'customers:write', what: 'm.docs.ep.customerUpdate' },
      { method: 'GET', path: '/merchant-api/customers/:id/mandates', perm: 'customers:read', what: 'm.docs.ep.mandates' },
      { method: 'POST', path: '/merchant-api/mandates/:id/revoke', perm: 'customers:write', what: 'm.docs.ep.mandateRevoke' },
    ],
  },
  {
    group: 'm.docs.g.invoices',
    endpoints: [
      { method: 'POST', path: '/merchant-api/invoices', perm: 'invoices:write', what: 'm.docs.ep.invoiceCreate' },
      { method: 'GET', path: '/merchant-api/invoices', perm: 'invoices:read', what: 'm.docs.ep.invoiceList' },
      { method: 'POST', path: '/merchant-api/invoices/:id/send', perm: 'invoices:write', what: 'm.docs.ep.invoiceSend' },
      { method: 'POST', path: '/merchant-api/invoices/:id/payments', perm: 'invoices:write', what: 'm.docs.ep.invoicePay' },
      { method: 'GET', path: '/merchant-api/invoices/:id/pdf', perm: 'invoices:read', what: 'm.docs.ep.invoicePdf' },
    ],
  },
  {
    group: 'm.docs.g.subscriptions',
    endpoints: [
      { method: 'POST', path: '/merchant-api/plans', perm: 'subscriptions:write', what: 'm.docs.ep.planCreate' },
      { method: 'POST', path: '/merchant-api/subscriptions', perm: 'subscriptions:write', what: 'm.docs.ep.subCreate' },
      { method: 'POST', path: '/merchant-api/subscriptions/:id/change', perm: 'subscriptions:write', what: 'm.docs.ep.subChange' },
      { method: 'POST', path: '/merchant-api/subscriptions/:id/cancel', perm: 'subscriptions:write', what: 'm.docs.ep.subCancel' },
    ],
  },
  {
    group: 'm.docs.g.money',
    endpoints: [
      { method: 'GET', path: '/merchant-api/balance', perm: 'settlements:read', what: 'm.docs.ep.balance' },
      { method: 'GET', path: '/merchant-api/settlements', perm: 'settlements:read', what: 'm.docs.ep.settlements' },
      { method: 'GET', path: '/merchant-api/disputes', perm: 'disputes:read', what: 'm.docs.ep.disputes' },
    ],
  },
];

type Tab = 'start' | 'api' | 'sdk' | 'webhooks';

/** What each sample is written in — product names, the same in every language. */
const LANG = { html: 'HTML', node: 'Node.js', express: 'Node.js · Express' } as const;

export default function DocsPage() {
  const t = useT();
  const { merchant } = useM();
  const [tab, setTab] = useState<Tab>('start');
  const [origin, setOrigin] = useState('https://finfusion.example');
  const [openapi, setOpenapi] = useState<string | null>(null);

  useEffect(() => {
    setOrigin(window.location.origin);
    // The gateway lists each service's OpenAPI document; the merchant API's is the one wanted here.
    void fetch('/api/docs')
      .then((r) => (r.ok ? (r.json() as Promise<{ services?: Array<{ prefix: string; docs: string }> }>) : null))
      .then((idx) => setOpenapi(idx?.services?.find((s) => s.prefix.includes('merchant-api'))?.docs ?? null))
      .catch(() => setOpenapi(null));
  }, []);

  const api = `${origin}/api/v1`;
  const samples = useMemo(() => buildSamples(origin, api, merchant?.defaultAsset ?? 'PKR'), [origin, api, merchant?.defaultAsset]);

  return (
    <PortalPage
      title={t('m.docs.title')}
      description={t('m.docs.subtitle')}
      perm="merchant:read"
      actions={
        <>
          <LinkButton href="/m/developers/keys" variant="outline">
            <KeyRound className="h-4 w-4" aria-hidden />
            {t('m.nav.apiKeys')}
          </LinkButton>
          <LinkButton href="/m/developers/sandbox">{t('m.nav.sandbox')}</LinkButton>
        </>
      }
    >
      <Tabs
        label={t('m.docs.title')}
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'start', label: t('m.docs.tab.start') },
          { id: 'api', label: t('m.docs.tab.api') },
          { id: 'sdk', label: t('m.docs.tab.sdk') },
          { id: 'webhooks', label: t('m.docs.tab.webhooks') },
        ]}
      />

      {tab === 'start' && (
        <div className="space-y-4">
          <ol className="grid gap-4 md:grid-cols-2">
            {(['keys', 'session', 'browser', 'fulfil'] as const).map((s, i) => (
              <li key={s} className="rounded-2xl border border-border bg-surface p-4 shadow-e1">
                <p className="flex items-center gap-2 font-display font-semibold">
                  <span className="grid h-7 w-7 place-items-center rounded-full bg-primary/10 text-sm text-primary">{i + 1}</span>
                  {t(`m.docs.step.${s}` as MessageKey)}
                </p>
                <p className="mt-1.5 text-sm text-muted">{t(`m.docs.step.${s}Body` as MessageKey)}</p>
              </li>
            ))}
          </ol>
          <CopyValue label={t('m.docs.baseUrl')} value={api} />
          <p className="text-sm text-muted">{t('m.docs.testFirst')}</p>
        </div>
      )}

      {tab === 'api' && (
        <div className="space-y-4">
          <Panel title={t('m.docs.signing')} description={t('m.docs.signingBody')}>
            <CodeBlock label={t('m.docs.signingSample')} code={samples.signing} />
          </Panel>
          {API.map((g) => (
            <Panel key={g.group} title={t(g.group)}>
              <div className="overflow-x-auto rounded-xl border border-border" role="region" aria-label={t(g.group)} tabIndex={0}>
                <table className="w-full min-w-[36rem] text-sm">
                  <caption className="sr-only">{t(g.group)}</caption>
                  <thead className="bg-surface-2/60">
                    <tr>
                      <th scope="col" className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted">
                        {t('m.docs.endpoint')}
                      </th>
                      <th scope="col" className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted">
                        {t('m.docs.what')}
                      </th>
                      <th scope="col" className="px-3 py-2 text-start text-xs font-semibold uppercase tracking-wider text-muted">
                        {t('m.keys.permissions')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.endpoints.map((e) => (
                      <tr key={e.method + e.path} className="border-t border-border">
                        <td className="px-3 py-2">
                          <Mono>
                            <span className={cn('me-2 font-bold', e.method === 'GET' ? 'text-success' : e.method === 'POST' ? 'text-primary' : 'text-warning')}>{e.method}</span>
                            {e.path}
                          </Mono>
                        </td>
                        <td className="px-3 py-2">{t(e.what)}</td>
                        <td className="px-3 py-2">
                          <Mono className="text-xs text-muted">{e.perm}</Mono>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          ))}
          <Panel title={t('m.docs.conventions')}>
            <ul className="list-disc space-y-1.5 ps-5 text-sm text-muted">
              {(['money', 'idempotency', 'lists', 'errors', 'modes'] as const).map((c) => (
                <li key={c}>{t(`m.docs.conv.${c}` as MessageKey)}</li>
              ))}
            </ul>
            {openapi && (
              <a href={openapi} target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
                <BookOpen className="h-4 w-4" aria-hidden />
                {t('m.docs.openapi')}
                <ExternalLink className="h-3.5 w-3.5" aria-hidden />
              </a>
            )}
          </Panel>
        </div>
      )}

      {tab === 'sdk' && (
        <div className="space-y-4">
          <Panel
            title={t('m.docs.sdkBrowser')}
            description={t('m.docs.sdkBrowserBody')}
            actions={
              <a href="/sdk/finfusion.js" download className="inline-flex h-9 items-center gap-2 rounded-md border border-border px-3 text-sm font-semibold hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
                <Download className="h-4 w-4" aria-hidden />
                {t('m.docs.download')}
              </a>
            }
          >
            <CodeBlock label={LANG.html} code={samples.browser} />
            <p className="mt-3 text-sm text-muted">{t('m.docs.notProof')}</p>
          </Panel>
          <Panel title={t('m.docs.sdkServer')} description={t('m.docs.sdkServerBody')}>
            <CodeBlock label={LANG.node} code={samples.server} />
          </Panel>
          <Panel title={t('m.docs.button')} description={t('m.docs.buttonBody')}>
            <CodeBlock label={LANG.html} code={samples.button} />
            <LinkButton href="/m/checkout/buttons" variant="ghost" className="-ms-3 mt-2">
              {t('m.nav.buttons')}
            </LinkButton>
          </Panel>
        </div>
      )}

      {tab === 'webhooks' && (
        <div className="space-y-4">
          <Panel title={t('m.docs.verify')} description={t('m.docs.verifyBody')}>
            <CodeBlock label={LANG.express} code={samples.webhook} />
          </Panel>
          <Panel title={t('m.docs.verifyByHand')} description={t('m.docs.verifyByHandBody')}>
            <CodeBlock label={LANG.node} code={samples.webhookManual} />
          </Panel>
          <LinkButton href="/m/developers/webhooks" variant="outline">
            <Webhook className="h-4 w-4" aria-hidden />
            {t('m.nav.webhooks')}
          </LinkButton>
        </div>
      )}
    </PortalPage>
  );
}

/** The code samples, with this deployment's addresses in them. Code is the same in every language. */
function buildSamples(origin: string, api: string, asset: string) {
  return {
    signing: `import { createHash, createHmac, randomBytes } from 'node:crypto';

const keyId = process.env.FF_KEY_ID;
const secret = process.env.FF_KEY_SECRET;

async function ff(method, path, body) {
  const raw = body ? JSON.stringify(body) : '';
  const ts = Math.floor(Date.now() / 1000).toString();
  const nonce = randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(raw).digest('hex');
  const signature = createHmac('sha256', secret)
    .update(\`\${ts}.\${nonce}.\${method}./api/v1\${path}.\${bodyHash}\`)
    .digest('hex');
  const res = await fetch('${api}' + path, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-ff-key': keyId,
      'x-ff-timestamp': ts,
      'x-ff-nonce': nonce,
      'x-ff-signature': 'v1=' + signature,
      ...(method === 'POST' ? { 'idempotency-key': crypto.randomUUID() } : {}),
    },
    body: raw || undefined,
  });
  if (!res.ok) throw new Error((await res.json()).error?.message);
  return res.json();
}

const session = await ff('POST', '/merchant-api/checkout/sessions', { amount: '1500.00', asset: '${asset}', orderReference: 'ord_42' });
console.log(session.url);`,
    browser: `<script src="${origin}/sdk/finfusion.js"></script>
<button id="pay">Pay</button>
<script>
  const ff = FinFusion();
  document.getElementById('pay').addEventListener('click', () => {
    // Call checkout() straight from the click, before any await, so the popup is allowed.
    ff.checkout({
      createSession: () => fetch('/my/orders', { method: 'POST' }).then((r) => r.json()).then((o) => o.sessionId),
    }).then((result) => {
      if (result.status === 'completed') showThanks(result.paymentId);
    });
  });
</script>`,
    server: `import { createServerClient } from '@finfusion/sdk-js/server';

const ff = createServerClient({
  keyId: process.env.FF_KEY_ID,
  secret: process.env.FF_KEY_SECRET,
  apiUrl: '${api}',
});

const session = await ff.checkoutSessions.create(
  { asset: '${asset}', lineItems: [{ name: 'Chai', quantity: 2, unitAmount: '650.00' }], orderReference: 'ord_42' },
  { idempotencyKey: 'order-ord_42' },
);
const payment = await ff.payments.retrieve(session.paymentId);
await ff.refunds.create({ paymentId: payment.id, amount: '500.00' });`,
    button: `<script src="${origin}/sdk/finfusion.js" data-button="YOUR_BUTTON_ID" async></script>`,
    webhook: `import express from 'express';
import { verifyWebhook } from '@finfusion/sdk-js/server';

app.post('/webhooks/finfusion', express.raw({ type: '*/*' }), (req, res) => {
  let event;
  try {
    event = verifyWebhook(req.body, req.headers, process.env.FF_WEBHOOK_SECRET);
  } catch {
    return res.sendStatus(400);
  }
  res.sendStatus(200); // answer first; de-duplicate on event.id
  if (event.type === 'payment.succeeded') fulfil(event.data);
});`,
    webhookManual: `import { createHmac, timingSafeEqual } from 'node:crypto';

function verify(rawBody, headers, secret) {
  const ts = headers['x-ff-timestamp'];
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) throw new Error('stale');
  const expected = createHmac('sha256', secret).update(\`\${ts}.\${rawBody}\`).digest('hex');
  const ok = String(headers['x-ff-signature'])
    .split(',')
    .map((p) => p.trim().replace(/^v1=/, ''))
    .some((sig) => sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected)));
  if (!ok) throw new Error('bad signature');
  return JSON.parse(rawBody);
}`,
  };
}
