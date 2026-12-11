'use client';

import { api } from '@/lib/api';

/**
 * The M05 surface: cards, controls, limits, the simulated network and 3-D
 * Secure.
 *
 * Separate from `payments-ii.ts` for the reason that file is separate from
 * `payments.ts` — one file per module, so finding the card types does not mean
 * scrolling past the payout ones.
 *
 * ## Every amount is a decimal string
 *
 * ADR-006, all the way to the edge. A `number` here would be the one place the
 * platform's integer-minor-unit discipline leaks.
 *
 * ## No PAN is ever cached
 *
 * `reveal()` deliberately returns its result and nothing stores it. TanStack
 * Query is not used for that call and must not be: a cached PAN would sit in
 * memory long after the modal closed, survive navigation, and end up in a devtools
 * panel. It is the one call in this file that is a *command*, not a read.
 */

export type CardType = 'virtual' | 'disposable' | 'physical';
export type CardScheme = 'visa' | 'mastercard';
export type CardStatus = 'active' | 'frozen' | 'closed' | 'expired';
export type Channel = 'online' | 'pos' | 'atm' | 'contactless';
export type LimitWindow = 'daily' | 'monthly';
export type OrderStatus = 'ordered' | 'printed' | 'shipped' | 'delivered' | 'cancelled';

export interface Card {
  id: string;
  type: CardType;
  scheme: CardScheme;
  status: CardStatus;
  asset: string;
  last4: string;
  expMonth: number;
  expYear: number;
  artKey: string;
  label: string | null;
  merchantLock: string | null;
  merchantLockName: string | null;
  singleUseConsumed: boolean;
  hasPin: boolean;
  /** Safe to hold: it authorizes nothing on its own. See ADR-012. */
  networkToken: string;
  createdAt: string;
}

/** Only ever the response to `createCard`. Never stored, never cached. */
export interface IssuedCard extends Card {
  pan: string;
  cvv: string;
}

export interface CardControls {
  online: boolean;
  pos: boolean;
  atm: boolean;
  contactless: boolean;
  international: boolean;
  blockedMccs: string[];
}

export interface CardLimit {
  window: LimitWindow;
  mcc: string | null;
  amount: string;
}

export interface CardTransaction {
  id: string;
  merchantName: string;
  merchantCountry: string;
  mcc: string;
  channel: Channel;
  status:
    | 'pending_3ds'
    | 'approved'
    | 'declined'
    | 'captured'
    | 'partially_captured'
    | 'voided'
    | 'expired'
    | 'reversed';
  amount: string;
  captured: string;
  /** Returned by refund and by chargeback. A refunded purchase stays `captured`. */
  refunded: string;
  disputed: string;
  /** Paid through a phone wallet rather than the card itself. */
  wallet: Wallet | null;
  declineCode: string | null;
  declineReason: string | null;
  createdAt: string;
}

export type Wallet = 'apple_pay' | 'google_pay';

/** The card, in one phone's wallet. Never carries the token reference. */
export interface WalletToken {
  id: string;
  wallet: Wallet;
  walletName: string;
  deviceName: string;
  dpanLast4: string;
  status: 'active' | 'removed';
  createdAt: string;
}

export interface CardCapture {
  id: string;
  amount: string;
  refunded: string;
  disputed: string;
  /** What a refund or chargeback may still return. */
  returnable: string;
  createdAt: string;
}

/** One step in a purchase's life. `kind` is the audit row's kind. */
export interface CardTimelineEntry {
  kind: string;
  at: string;
  amount: string | null;
  detail: string | null;
}

export interface CardTransactionDetail {
  cardId: string;
  asset: string;
  transaction: CardTransaction;
  captures: CardCapture[];
  timeline: CardTimelineEntry[];
  /** The live 3-D Secure challenge, while the purchase waits on one. */
  challengeId: string | null;
}

export interface PhysicalOrder {
  id: string;
  status: OrderStatus;
  trackingRef: string;
  recipientName: string;
  address: string;
  deliveredAt: string | null;
  createdAt: string;
}

export interface CardDetail {
  card: Card;
  controls: CardControls;
  limits: CardLimit[];
  usage: { dailySpent: string; monthlySpent: string };
  transactions: CardTransaction[];
  physicalOrder: PhysicalOrder | null;
  walletTokens: WalletToken[];
}

export interface SimMerchant {
  id: string;
  name: string;
  mcc: string;
  country: string;
  category: string;
  alwaysDeclines: boolean;
  alwaysChallenges: boolean;
}

// --- Reads -------------------------------------------------------------------

export const cards = {
  list: () => api.get<{ data: Card[] }>('/cards').then((r) => r.data),

  detail: (id: string) => api.get<CardDetail>(`/cards/${id}`),

  merchants: () => api.get<{ data: SimMerchant[] }>('/cards/merchants').then((r) => r.data),

  create: (body: {
    type: CardType;
    asset: string;
    scheme?: CardScheme;
    artKey?: string;
    label?: string;
    merchantLock?: string;
  }) => api.post<IssuedCard>('/cards', body),

  /**
   * The PAN and CVV, behind step-up.
   *
   * Throws `STEP_UP_REQUIRED` when the session has not re-authenticated
   * recently; the caller opens the step-up dialog and calls again.
   */
  reveal: (id: string) =>
    api.post<{ pan: string; cvv: string; expMonth: number; expYear: number }>(
      `/cards/${id}/reveal`,
      {},
    ),

  freeze: (id: string) => api.post<Card>(`/cards/${id}/freeze`, {}),
  unfreeze: (id: string) => api.post<Card>(`/cards/${id}/unfreeze`, {}),

  setControls: (id: string, body: Partial<CardControls>) =>
    api.put<CardControls>(`/cards/${id}/controls`, body),

  setLimits: (id: string, limits: Array<{ window: LimitWindow; mcc?: string; amount: string }>) =>
    api.put<CardLimit[]>(`/cards/${id}/limits`, { limits }),

  setPin: (id: string, pin: string) => api.post<{ hasPin: true }>(`/cards/${id}/pin`, { pin }),

  order: (
    id: string,
    body: {
      recipientName: string;
      line1: string;
      line2?: string;
      city: string;
      postcode: string;
      country: string;
    },
  ) => api.post<PhysicalOrder>(`/cards/${id}/order`, body),

  orderStatus: (id: string) => api.get<PhysicalOrder | null>(`/cards/${id}/order`),

  transaction: (id: string, authorizationId: string) =>
    api.get<CardTransactionDetail>(`/cards/${id}/transactions/${authorizationId}`),

  /** Apple Pay / Google Pay, mocked at the adapter. Adding is step-up gated. */
  wallet: {
    list: (id: string) =>
      api.get<{ data: WalletToken[] }>(`/cards/${id}/wallet-tokens`).then((r) => r.data),
    provision: (id: string, body: { wallet: Wallet; deviceName: string }) =>
      api.post<WalletToken>(`/cards/${id}/wallet-tokens`, body),
    remove: (id: string, tokenId: string) =>
      api.del<WalletToken>(`/cards/${id}/wallet-tokens/${tokenId}`),
    /** Sandbox: pay with the phone. The token reference never reaches the browser. */
    tap: (id: string, tokenId: string, body: { merchantId: string; amount: string }, key: string) =>
      api.post<AuthorizeResult>(
        `/cards/${id}/wallet-tokens/${tokenId}/tap`,
        body,
        true,
        { 'idempotency-key': key },
      ),
  },
};

// --- The simulated network ---------------------------------------------------

export interface AuthorizeResult {
  authorizationId: string;
  status: 'approved' | 'pending_3ds';
  amount: string;
  asset: string;
  merchantName: string;
  holdEntryId?: string;
  threeDs?: boolean;
  /** Present only while a challenge is open. Sandbox affordance — see the service. */
  challengeId?: string;
  expiresAt?: string;
  demoCode?: string;
}

/**
 * Every network route moves money, so every one takes an `Idempotency-Key`,
 * and the server refuses a request without one (P5.10).
 *
 * The key is a parameter rather than minted here, for the reason
 * `use-payments.ts` gives for P2P: it has to identify one *intent*, so it is
 * minted where the user acts and reused by any retry of that same act. Minting
 * inside these functions would give every retry a fresh key — which is exactly
 * the bug the header exists to prevent.
 */
const idem = (key: string) => ({ 'idempotency-key': key });

export const cardNetwork = {
  authorize: (
    body: {
      token: string;
      merchantId: string;
      amount: string;
      asset: string;
      channel: Channel;
    },
    key: string,
  ) => api.post<AuthorizeResult>('/card-network/authorize', body, true, idem(key)),

  capture: (authorizationId: string, amount: string | undefined, key: string) =>
    api.post<{ captureId: string; amount: string; remainingAuthorized: string }>(
      '/card-network/capture',
      { authorizationId, ...(amount ? { amount } : {}) },
      true,
      idem(key),
    ),

  void: (authorizationId: string, key: string) =>
    api.post<{ status: string; released: string }>(
      '/card-network/void',
      { authorizationId },
      true,
      idem(key),
    ),

  refund: (
    captureId: string,
    amount: string | undefined,
    reason: string | undefined,
    key: string,
  ) =>
    api.post<{ refundId: string; amount: string }>(
      '/card-network/refund',
      {
        captureId,
        ...(amount ? { amount } : {}),
        ...(reason ? { reason } : {}),
      },
      true,
      idem(key),
    ),

  chargeback: (
    captureId: string,
    reasonCode: string,
    reason: string,
    amount: string | undefined,
    key: string,
  ) =>
    api.post<{ chargebackId: string; amount: string }>(
      '/card-network/chargeback',
      {
        captureId,
        reasonCode,
        reason,
        ...(amount ? { amount } : {}),
      },
      true,
      idem(key),
    ),

  verifyThreeDs: (challengeId: string, code: string) =>
    api.post<AuthorizeResult>('/3ds/verify', { challengeId, code }),

  /** "That was not me." Needs no code; declines the purchase. */
  denyThreeDs: (challengeId: string) =>
    api.post<{
      authorizationId: string;
      challengeId: string;
      status: 'denied';
      amount: string;
      asset: string;
      merchantName: string;
    }>('/3ds/verify', { challengeId, decision: 'deny' }),

  /**
   * A fresh code for a purchase waiting on one. The old code stops working.
   * What a push-opened challenge calls, since the push carries no code.
   */
  reissueChallenge: (authorizationId: string) =>
    api.post<AuthorizeResult>('/3ds/challenge', { authorizationId }),
};

// --- Presentation helpers ----------------------------------------------------

/**
 * The gradients behind each card art option.
 *
 * Kept here rather than in the component so the create screen's picker and the
 * card itself cannot drift — a swatch that does not match the card it produces
 * is a small thing that makes an app feel unfinished.
 */
export const CARD_ART: Record<string, { from: string; to: string; label: string }> = {
  graphite: { from: '#2B2F36', to: '#0E1013', label: 'Graphite' },
  aurora: { from: '#3D2BFF', to: '#8B5CF6', label: 'Aurora' },
  sunset: { from: '#FF5F6D', to: '#FFC371', label: 'Sunset' },
  ocean: { from: '#0EA5E9', to: '#0B4F6C', label: 'Ocean' },
  forest: { from: '#10B981', to: '#064E3B', label: 'Forest' },
};

/** `4242424242424242` → `4242 4242 4242 4242`, for the revealed number. */
export function groupPan(pan: string): string {
  return pan.replace(/(.{4})/g, '$1 ').trim();
}

/** `03/29` — a card expiry, in the form printed on the card. */
export function expiryLabel(month: number, year: number): string {
  return `${String(month).padStart(2, '0')}/${String(year).slice(-2)}`;
}
