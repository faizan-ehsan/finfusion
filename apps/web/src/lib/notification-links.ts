/**
 * Where a notification leads, from its template and data.
 *
 * Moved out of `components/app/live-notifications.tsx` in P6.11 so the rules can
 * be unit-tested without a DOM: they decide where a tap on a money notice takes
 * somebody, and every branch of that is a place a notice could send a person to
 * the wrong page — or, for a link built from data, off this origin altogether.
 */
export function hrefFor(n: { templateKey?: string; data?: Record<string, unknown> | null }): string | null {
  const d = n.data ?? {};
  const str = (k: string): string | null => {
    const v = d[k];
    return typeof v === 'string' ? v : null;
  };

  if (str('challengeId') && str('authorizationId')) {
    const q = new URLSearchParams({
      challengeId: str('challengeId')!,
      authorizationId: str('authorizationId')!,
      ...(str('cardId') ? { cardId: str('cardId')! } : {}),
      ...(str('merchantName') ? { merchant: str('merchantName')! } : {}),
      ...(str('amount') ? { amount: str('amount')! } : {}),
      ...(str('asset') ? { asset: str('asset')! } : {}),
      ...(str('expiresAt') ? { expiresAt: str('expiresAt')! } : {}),
    });
    return `/cards/3ds?${q.toString()}`;
  }
  if (str('cardId') && str('authorizationId')) {
    return `/cards/${str('cardId')}/transactions/${str('authorizationId')}`;
  }
  if (str('cardId')) return `/cards/${str('cardId')}`;

  // M06 (P6.11): what a business's notice to its customer is about. Each
  // template is named, because one event reaches the business's team too, with
  // its own template and the same data — and a team member sent to the
  // customer's page would find nothing there.
  const key = n.templateKey ?? '';
  const disputeId = uuid(str('disputeId'));
  if (CUSTOMER_DISPUTE_TEMPLATES.has(key) && disputeId) return `/disputes/${disputeId}`;
  if (CUSTOMER_SUBSCRIPTION_TEMPLATES.has(key)) return ownPath(str('manageUrl')) ?? '/settings/subscriptions';
  if (key === 'merchant.invoice_sent' || key === 'merchant.invoice_reminder') return ownPath(str('invoiceUrl'));
  if (key === 'merchant.charged_you') return '/settings/businesses';
  // A wallet purchase's activity item shares the payment's id; a card one is a card movement.
  const paymentId = uuid(str('paymentId'));
  if (key === 'merchant.refund_received') return str('method') === 'wallet' && paymentId ? `/activity/${paymentId}` : '/activity';
  return null;
}

const CUSTOMER_DISPUTE_TEMPLATES = new Set([
  'merchant.dispute_business_replied',
  'merchant.dispute_submitted_customer',
  'merchant.dispute_refunded_customer',
  'merchant.dispute_declined_customer',
]);

const CUSTOMER_SUBSCRIPTION_TEMPLATES = new Set([
  'merchant.subscription_charged',
  'merchant.subscription_payment_failed',
  'merchant.subscription_ended_unpaid',
  'merchant.subscription_trial_ending',
]);

/**
 * The path of a link the merchant service built from its `WEB_URL` — only the
 * path, so a notice can never send anyone off this origin, whatever its data says.
 */
function ownPath(url: string | null): string | null {
  if (!url) return null;
  try {
    const path = new URL(url).pathname;
    return /^\/(invoice|subscribe)\/[A-Za-z0-9_-]+$/.test(path) ? path : null;
  } catch {
    return null;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An id from a notice's data, only if it is one — never a path segment someone could bend. */
function uuid(v: string | null): string | null {
  return v && UUID.test(v) ? v : null;
}
