/**
 * Gateway route table. Each entry proxies a path prefix to a backend service.
 * Targets are read from env so the same gateway works locally and in the cloud.
 * New services are added here as they come online.
 */
export interface RouteConfig {
  /** Path prefix matched at the gateway (e.g. /api/v1/hello). */
  prefix: string;
  /** Upstream base URL (host:port). */
  target: string;
  /** Whether this upstream serves a WebSocket stream. */
  ws?: boolean;
}

export function buildRoutes(env: NodeJS.ProcessEnv): RouteConfig[] {
  const hello = env.HELLO_SERVICE_URL ?? `http://localhost:${env.HELLO_SERVICE_PORT ?? '3001'}`;
  const auth = env.AUTH_SERVICE_URL ?? `http://localhost:${env.AUTH_SERVICE_PORT ?? '3002'}`;
  const kyc = env.KYC_SERVICE_URL ?? `http://localhost:${env.KYC_SERVICE_PORT ?? '3003'}`;
  const profile = env.PROFILE_SERVICE_URL ?? `http://localhost:${env.PROFILE_SERVICE_PORT ?? '3004'}`;
  const notify =
    env.NOTIFICATION_SERVICE_URL ?? `http://localhost:${env.NOTIFICATION_SERVICE_PORT ?? '3005'}`;
  const moneySvc = env.MONEY_SERVICE_URL ?? `http://localhost:${env.MONEY_SERVICE_PORT ?? '3006'}`;
  const paymentsSvc =
    env.PAYMENTS_SERVICE_URL ?? `http://localhost:${env.PAYMENTS_SERVICE_PORT ?? '3007'}`;
  const cardsSvc = env.CARD_SERVICE_URL ?? `http://localhost:${env.CARD_SERVICE_PORT ?? '3008'}`;
  const merchantSvc = env.MERCHANT_SERVICE_URL ?? `http://localhost:${env.MERCHANT_SERVICE_PORT ?? '3009'}`;
  const engagementSvc = env.ENGAGEMENT_SERVICE_URL ?? `http://localhost:${env.ENGAGEMENT_SERVICE_PORT ?? '3010'}`;

  return [
    { prefix: '/api/v1/hello', target: hello },
    // Identity (auth) service
    { prefix: '/api/v1/auth', target: auth },
    { prefix: '/api/v1/otp', target: auth },
    { prefix: '/api/v1/mfa', target: auth },
    { prefix: '/api/v1/passkeys', target: auth },
    { prefix: '/api/v1/devices', target: auth },
    { prefix: '/api/v1/security', target: auth },
    { prefix: '/api/v1/.well-known', target: auth },
    // KYC service
    { prefix: '/api/v1/kyc', target: kyc },
    { prefix: '/api/v1/admin/kyc', target: kyc },
    // Profile service
    { prefix: '/api/v1/profile', target: profile },
    { prefix: '/api/v1/contacts', target: profile },
    // Money Core (Phase 2): assets, ledger reads, wallets, FX
    { prefix: '/api/v1/assets', target: moneySvc },
    { prefix: '/api/v1/ledger', target: moneySvc },
    { prefix: '/api/v1/wallets', target: moneySvc },
    { prefix: '/api/v1/fx', target: moneySvc },
    // Payments I (Phase 3): P2P, requests/splits, links, bank rails, scheduling.
    // Note there is deliberately no /api/v1/internal prefix anywhere in this
    // table — internal service-to-service routes must not be reachable from the
    // public edge, whatever key they check.
    { prefix: '/api/v1/payments', target: paymentsSvc },
    { prefix: '/api/v1/transfers', target: paymentsSvc },
    { prefix: '/api/v1/links', target: paymentsSvc },
    { prefix: '/api/v1/scheduled', target: paymentsSvc },
    { prefix: '/api/v1/activity', target: paymentsSvc },
    // Payments II (Phase 4): bills. `/billers` is the directory and `/bills` is
    // everything done with one; two prefixes because they are two nouns, not
    // because they are two services.
    { prefix: '/api/v1/billers', target: paymentsSvc },
    { prefix: '/api/v1/bills', target: paymentsSvc },
    { prefix: '/api/v1/autopay', target: paymentsSvc },
    { prefix: '/api/v1/topups', target: paymentsSvc },
    { prefix: '/api/v1/donations', target: paymentsSvc },
    { prefix: '/api/v1/vouchers', target: paymentsSvc },
    { prefix: '/api/v1/remit', target: paymentsSvc },
    { prefix: '/api/v1/payouts', target: paymentsSvc },
    { prefix: '/api/v1/savings', target: paymentsSvc },
  // Budgeting analytics (M04 §4, screen 17). One prefix covers the whole screen
  // — spend, cashflow, transactions, categories and budgets — because budgets
  // were deliberately placed under `/insights` rather than at `/budgets`.
  { prefix: '/api/v1/insights', target: paymentsSvc },
    // Cards (Phase 5). Three prefixes, one service: `/cards` is what the
    // cardholder owns, `/card-network` is the simulated network acting on it,
    // and `/3ds` is the challenge the cardholder answers. They are separate
    // nouns with different callers, which is why they are not one prefix.
    { prefix: '/api/v1/cards', target: cardsSvc },
    { prefix: '/api/v1/card-network', target: cardsSvc },
    { prefix: '/api/v1/3ds', target: cardsSvc },
    // Merchant suite (Phase 6, ADR-015). `/merchants` is the portal — a signed-in
    // team member acting on a business; `/merchant-invites` is the invitee's own
    // inbox, which exists before they belong to any business.
    { prefix: '/api/v1/merchants', target: merchantSvc },
    { prefix: '/api/v1/merchant-invites', target: merchantSvc },
    // The merchant *server* API: HMAC-signed with an API key, never a user
    // token. Its own prefix because `/payments` and `/refunds` already mean the
    // payments service here, and one prefix must not mix two auth models.
    { prefix: '/api/v1/merchant-api', target: merchantSvc },
    // The customer's side of a FinFusion checkout: the hosted page, payment
    // links, pay buttons, and the methods a customer let businesses keep.
    { prefix: '/api/v1/checkout', target: merchantSvc },
    // The platform's dispute reviewers (admin screen #27, P6.8): the queue and
    // the decision. Under `/admin` like KYC review, and a different caller from
    // either party to the dispute.
    { prefix: '/api/v1/admin/disputes', target: merchantSvc },
    // Agents & engagement (Phase 7, ADR-019). `/agents` is the agent's own
    // account — applying, the float, cash operations, the network; the
    // reviewers' side is under `/admin` like KYC and disputes.
    { prefix: '/api/v1/agents', target: engagementSvc },
    { prefix: '/api/v1/admin/agents', target: engagementSvc },
    // The growth side of M07: rewards and points, missions, referrals and promo
    // codes (P7.3), statements (P7.4) and nano-loans (P7.5) — each its own
    // noun, as P07's API list names them; the platform's campaign, rewards and
    // loan oversight under `/admin`.
    { prefix: '/api/v1/rewards', target: engagementSvc },
    { prefix: '/api/v1/missions', target: engagementSvc },
    { prefix: '/api/v1/referrals', target: engagementSvc },
    { prefix: '/api/v1/promo', target: engagementSvc },
    { prefix: '/api/v1/statements', target: engagementSvc },
    { prefix: '/api/v1/loans', target: engagementSvc },
    { prefix: '/api/v1/admin/campaigns', target: engagementSvc },
    { prefix: '/api/v1/admin/rewards', target: engagementSvc },
    { prefix: '/api/v1/admin/loans', target: engagementSvc },
    // Notification service (+ WebSocket)
    { prefix: '/api/v1/notifications', target: notify },
    { prefix: '/ws/notifications', target: notify, ws: true },
  ];
}
