import type { AgentDocumentRow, AgentRow, AgentTxRow } from '../db/schema.js';
import { toRupees } from '../common/money.js';

/**
 * What the API answers about agents — one shape for the agent's own screens and
 * the reviewer's, built in one place so the web and phone clients (and their
 * generated models) read the same fields.
 *
 * Amounts are PKR major-unit strings with two decimals (ADR-006: never a float
 * on the wire).
 */
export interface AgentDocumentView {
  id: string;
  kind: AgentDocumentRow['kind'];
  fileName: string;
  contentType: string;
  size: number;
  uploadedAt: string;
}

export interface AgentView {
  id: string;
  agentCode: string;
  /** What a customer scans at the counter to start a cash operation. */
  qrPayload: string;
  status: AgentRow['status'];
  requestedKind: AgentRow['requestedKind'];
  kind: AgentRow['kind'];
  ownerUserId: string;
  businessName: string | null;
  shopAddress: string | null;
  city: string | null;
  phone: string | null;
  parent: { id: string; agentCode: string; businessName: string | null } | null;
  invited: boolean;
  documents: AgentDocumentView[];
  agreementAcceptedAt: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  subAgentCount: number;
  /** Null until approved: an applicant has no float. */
  balances: { asset: 'PKR'; float: string; commission: string; lowFloat: boolean } | null;
  createdAt: string;
}

export function documentView(d: AgentDocumentRow): AgentDocumentView {
  return { id: d.id, kind: d.kind, fileName: d.fileName, contentType: d.contentType, size: d.sizeBytes, uploadedAt: d.createdAt.toISOString() };
}

export function agentView(
  row: AgentRow,
  extra: {
    documents: AgentDocumentView[];
    parent: AgentRow | null;
    subAgentCount: number;
    balances: { floatMinor: bigint; commissionMinor: bigint } | null;
    lowFloatMinor: bigint;
  },
): AgentView {
  return {
    id: row.id,
    agentCode: row.agentCode,
    qrPayload: `finfusion:agent:${row.agentCode}`,
    status: row.status,
    requestedKind: row.requestedKind,
    kind: row.kind,
    ownerUserId: row.ownerUserId,
    businessName: row.businessName,
    shopAddress: row.shopAddress,
    city: row.city,
    phone: row.phone,
    parent: extra.parent ? { id: extra.parent.id, agentCode: extra.parent.agentCode, businessName: extra.parent.businessName } : null,
    invited: row.parentAgentId !== null && row.invitedByUserId !== null,
    documents: extra.documents,
    agreementAcceptedAt: row.agreementAcceptedAt?.toISOString() ?? null,
    submittedAt: row.submittedAt?.toISOString() ?? null,
    decidedAt: row.decidedAt?.toISOString() ?? null,
    decisionNote: row.decisionNote,
    subAgentCount: extra.subAgentCount,
    balances: extra.balances
      ? {
          asset: 'PKR',
          float: toRupees(extra.balances.floatMinor),
          commission: toRupees(extra.balances.commissionMinor),
          lowFloat: extra.balances.floatMinor < extra.lowFloatMinor,
        }
      : null,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface AgentTxView {
  id: string;
  kind: AgentTxRow['kind'];
  status: AgentTxRow['status'];
  /** From this agent's point of view: money into their float is `in`, out is `out`. */
  direction: 'in' | 'out';
  asset: 'PKR';
  amount: string;
  fee: string;
  commission: string;
  superAgentCommission: string;
  counterpartyAgentId: string | null;
  customerUserId: string | null;
  /** Cash operations: the customer as the agent may see them — "Ayesha K." — never their full name or balance. */
  customerLabel: string | null;
  /** Cash-out: what left the customer's wallet (amount + fee). Otherwise the amount. */
  total: string;
  /** While waiting for the customer's code: when it stops working, and how many tries are left. */
  codeExpiresAt: string | null;
  attemptsLeft: number | null;
  entryId: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** How many wrong codes a cash operation survives, and how many codes it may send (ADR-019 §3). */
export const CODE_RULES = { maxAttempts: 5, maxSends: 3 };

/**
 * One operation, as `viewerAgentId` sees it. A float transfer is one row on the
 * super-agent; the sub-agent sees the same row with the direction turned round.
 */
export function agentTxView(t: AgentTxRow, viewerAgentId: string): AgentTxView {
  const asSub = t.counterpartyAgentId === viewerAgentId;
  const intoFloat =
    t.kind === 'float_topup' ||
    t.kind === 'cash_out' ||
    (t.kind === 'float_recall' && !asSub) ||
    (t.kind === 'float_distribute' && asSub);
  return {
    id: t.id,
    kind: t.kind,
    status: t.status,
    direction: intoFloat ? 'in' : 'out',
    asset: 'PKR',
    amount: toRupees(t.amountMinor),
    fee: toRupees(t.feeMinor),
    commission: toRupees(t.commissionMinor),
    superAgentCommission: toRupees(t.superCommissionMinor),
    counterpartyAgentId: asSub ? t.agentId : t.counterpartyAgentId,
    customerUserId: t.customerUserId,
    customerLabel: t.customerLabel ?? null,
    total: toRupees(t.kind === 'cash_out' ? BigInt(t.amountMinor) + BigInt(t.feeMinor) : BigInt(t.amountMinor)),
    codeExpiresAt: t.status === 'awaiting_otp' ? (t.otpExpiresAt?.toISOString() ?? null) : null,
    attemptsLeft: t.status === 'awaiting_otp' ? Math.max(0, CODE_RULES.maxAttempts - (t.otpAttempts ?? 0)) : null,
    entryId: t.entryId,
    failureCode: t.failureCode,
    failureMessage: t.failureMessage,
    createdAt: t.createdAt.toISOString(),
    completedAt: t.completedAt?.toISOString() ?? null,
  };
}

/**
 * A customer's name as an agent may see it: the first name and an initial —
 * enough to say "Is this you, Ayesha?" at the counter, not enough to look
 * anyone up.
 */
export function maskName(displayName: string | null | undefined): string {
  const parts = (displayName ?? '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'FinFusion customer';
  const first = parts[0].length > 24 ? parts[0].slice(0, 24) : parts[0];
  return parts.length > 1 ? `${first} ${parts[parts.length - 1][0].toUpperCase()}.` : first;
}
