import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * The FinFusion SDK on a merchant's **server** (`@finfusion/sdk-js/server`):
 * the signed server API and webhook verification. Node only — it holds the API
 * key's secret and the webhook signing secret, which never belong in a browser.
 *
 * The signing scheme is the merchant service's (`api-keys/`, README "The server
 * API"), and the webhook scheme is `docs/merchant/webhook-signing.md`; the
 * tests here reproduce both against fixed vectors, and the demo shop and
 * `verify-demo-shop.mjs` exercise them against the live service.
 */

export interface ServerOptions {
  /** `ffk_test_…` or `ffk_live_…` */
  keyId: string;
  secret: string;
  /** The platform's API, `…/api/v1`. */
  apiUrl: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

export class FinFusionApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Array<{ field?: string; issue?: string }> = [],
  ) {
    super(message);
    this.name = 'FinFusionApiError';
  }
}

export class FinFusionSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FinFusionSignatureError';
  }
}

export interface SignInput {
  secret: string;
  keyId: string;
  method: string;
  /** The path as the server sees it, with the query: `/api/v1/merchant-api/payments?limit=10`. */
  path: string;
  body: string;
  timestamp?: number;
  nonce?: string;
}

/**
 * The four headers a server API request carries:
 * `v1=` + hex HMAC-SHA256 over `<timestamp>.<nonce>.<METHOD>.<path>.<sha256 hex of the body>`.
 */
export function signRequest(input: SignInput): Record<string, string> {
  const ts = String(input.timestamp ?? Math.floor(Date.now() / 1000));
  const nonce = input.nonce ?? randomBytes(16).toString('hex');
  const bodyHash = createHash('sha256').update(input.body).digest('hex');
  const mac = createHmac('sha256', input.secret).update(`${ts}.${nonce}.${input.method.toUpperCase()}.${input.path}.${bodyHash}`).digest('hex');
  return { 'x-ff-key': input.keyId, 'x-ff-timestamp': ts, 'x-ff-nonce': nonce, 'x-ff-signature': `v1=${mac}` };
}

export interface RequestOptions {
  /** Required by the platform on refunds and charges; generated when not given. Reuse it to retry safely. */
  idempotencyKey?: string;
}

export interface LineItem {
  name: string;
  /** A whole number, 1–1000. */
  quantity: number;
  /** Major units, as a decimal string. */
  unitAmount: string;
}

export interface CreateSessionInput {
  amount?: string;
  asset?: string;
  lineItems?: LineItem[];
  description?: string;
  orderReference?: string;
  customerEmail?: string;
  successUrl?: string;
  cancelUrl?: string;
  allowedMethods?: Array<'wallet' | 'card'>;
  savePaymentMethod?: boolean;
  metadata?: Record<string, string>;
  expiresInMinutes?: number;
}

export interface ServerClient {
  request<T = unknown>(method: string, path: string, body?: unknown, options?: RequestOptions): Promise<T>;
  checkoutSessions: {
    create(input: CreateSessionInput, options?: RequestOptions): Promise<Record<string, unknown> & { id: string; url: string; status: string }>;
    retrieve(id: string): Promise<Record<string, unknown> & { id: string; status: string }>;
    expire(id: string): Promise<Record<string, unknown>>;
  };
  payments: {
    retrieve(id: string): Promise<Record<string, unknown> & { id: string; status: string; amount: string; asset: string }>;
    list(query?: Record<string, string>): Promise<{ data: Array<Record<string, unknown>>; meta: Record<string, unknown> }>;
  };
  refunds: {
    create(input: { paymentId: string; amount?: string; reason?: string }, options?: RequestOptions): Promise<Record<string, unknown> & { id: string; status: string }>;
  };
  events: {
    list(query?: Record<string, string>): Promise<{ data: Array<Record<string, unknown>>; meta: Record<string, unknown> }>;
  };
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function id(v: string): string {
  if (!ID.test(v)) throw new Error(`FinFusion: ${v} is not an id`);
  return v;
}

function query(q: Record<string, string> | undefined): string {
  if (!q || Object.keys(q).length === 0) return '';
  return `?${new URLSearchParams(q).toString()}`;
}

export function createServerClient(options: ServerOptions): ServerClient {
  if (!/^ffk_(test|live)_/.test(options.keyId)) throw new Error('FinFusion: keyId must be an API key id (ffk_test_… or ffk_live_…)');
  if (!options.secret) throw new Error('FinFusion: secret is required');
  const base = new URL(options.apiUrl.replace(/\/$/, '') + '/');
  const send = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  async function request<T>(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<T> {
    const url = new URL(path.replace(/^\//, ''), base);
    const raw = body === undefined ? '' : JSON.stringify(body);
    const headers: Record<string, string> = {
      ...signRequest({ secret: options.secret, keyId: options.keyId, method, path: `${url.pathname}${url.search}`, body: raw }),
      accept: 'application/json',
    };
    if (raw) headers['content-type'] = 'application/json';
    if (method.toUpperCase() === 'POST') headers['idempotency-key'] = opts.idempotencyKey ?? randomUUID();
    const res = await send(url.toString(), { method, headers, ...(raw ? { body: raw } : {}), signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    const json = text ? (JSON.parse(text) as unknown) : null;
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string; details?: Array<{ field?: string; issue?: string }> } } | null)?.error;
      throw new FinFusionApiError(res.status, err?.code ?? 'error', err?.message ?? `FinFusion API answered ${res.status}`, err?.details ?? []);
    }
    return json as T;
  }

  return {
    request,
    checkoutSessions: {
      create: (input, o) => request('POST', 'merchant-api/checkout/sessions', input, o),
      retrieve: (sessionId) => request('GET', `merchant-api/checkout/sessions/${id(sessionId)}`),
      expire: (sessionId) => request('POST', `merchant-api/checkout/sessions/${id(sessionId)}/expire`, {}),
    },
    payments: {
      retrieve: (paymentId) => request('GET', `merchant-api/payments/${id(paymentId)}`),
      list: (q) => request('GET', `merchant-api/payments${query(q)}`),
    },
    refunds: {
      create: (input, o) => request('POST', 'merchant-api/refunds', input, o),
    },
    events: {
      list: (q) => request('GET', `merchant-api/events${query(q)}`),
    },
  };
}

// --- Webhooks ------------------------------------------------------------------------------

export interface WebhookEvent<T = Record<string, unknown>> {
  id: string;
  object: 'event';
  type: string;
  mode: 'test' | 'live';
  objectId: string;
  data: T;
  /** Unix seconds (doc 12 §7). */
  created: number;
  createdAt: string;
}

type HeaderBag = Record<string, string | string[] | undefined> | Headers;

function header(headers: HeaderBag, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  const v = (headers as Record<string, string | string[] | undefined>)[name] ?? (headers as Record<string, string | string[] | undefined>)[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/**
 * Checks a webhook came from FinFusion and returns its event — or throws
 * `FinFusionSignatureError`. The scheme of `docs/merchant/webhook-signing.md`:
 * `X-FF-Signature: t=<ts>, v1=<hex>[, v1=<hex>]` (doc 12 §7), and any `v1`
 * equal to hex HMAC-SHA256(secret, `<ts>.<raw body>`), compared in constant
 * time, with the timestamp within the tolerance of this server's clock. The
 * timestamp is the header's `t=`; a signature without one (the first version)
 * falls back to `X-FF-Timestamp`.
 *
 * Pass the **raw** body as received, and every current secret during a
 * rotation (the old one keeps signing for its grace period).
 */
export function verifyWebhook<T = Record<string, unknown>>(
  rawBody: string | Buffer,
  headers: HeaderBag,
  secrets: string | string[],
  options: { toleranceSeconds?: number; now?: number } = {},
): WebhookEvent<T> {
  const signature = header(headers, 'x-ff-signature') ?? '';
  const parts = signature.split(',').map((part) => part.trim().split('='));
  const ts = parts.find(([k]) => k === 't')?.[1] ?? header(headers, 'x-ff-timestamp');
  if (!ts || !/^\d{9,11}$/.test(ts)) throw new FinFusionSignatureError('Missing or malformed signature timestamp');
  const now = options.now ?? Date.now() / 1000;
  if (Math.abs(now - Number(ts)) > (options.toleranceSeconds ?? 300)) throw new FinFusionSignatureError('Timestamp outside the tolerance — a replay, or a skewed clock');
  const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const given = parts
    .filter(([version, value]) => version === 'v1' && Boolean(value))
    .map(([, value]) => Buffer.from(String(value).toLowerCase()));
  const ok = (Array.isArray(secrets) ? secrets : [secrets]).some((secret) => {
    const expected = Buffer.from(createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex'));
    return given.some((g) => g.length === expected.length && timingSafeEqual(g, expected));
  });
  if (!ok) throw new FinFusionSignatureError('No signature matches');
  return JSON.parse(body) as WebhookEvent<T>;
}
