/**
 * The console's compliance pages — dashboard, KYC/KYB queues, case review and the
 * ledger explorer — in English (Phase 0–7 audit: they were English-only).
 */
export const opsEn = {

  // --- Compliance dashboard (admin #1) ---
  'o.dash.loadFailed': 'Could not load the review queue.',
  'o.dash.title': 'Compliance dashboard',
  'o.dash.subtitle': 'Overview of identity verification activity in sandbox mode.',
  'o.dash.awaiting': 'Awaiting review',
  'o.dash.pipeline': 'KYC pipeline',
  'o.dash.live': 'Live',
  'o.dash.env': 'Environment',
  'o.dash.sandbox': 'Sandbox',
  'o.dash.queue': 'KYC review queue',
  'o.dash.loading': 'Loading cases…',
  'o.dash.none': 'No cases are waiting for a decision right now.',
  'o.dash.one': '1 case needs a compliance decision.',
  'o.dash.many': '{{count}} cases need a compliance decision.',
  'o.dash.open': 'Open queue',

  // --- Review queues (admin #2, #4) ---
  'o.q.kycTitle': 'KYC review queue',
  'o.q.kycSubtitle': 'Personal identity cases awaiting a compliance decision.',
  'o.q.kybTitle': 'KYB review queue',
  'o.q.kybSubtitle': 'Business verification cases — documents and UBO review.',
  'o.q.loadFailed': 'Could not load the review queue.',
  'o.q.refresh': 'Refresh',
  'o.q.awaiting': 'Awaiting review',
  'o.q.clearKyc': 'The KYC queue is clear.',
  'o.q.clearKyb': 'The KYB queue is clear.',
  'o.q.case': 'Case {{id}}',
  'o.q.business': 'Business · case {{id}} · owner {{owner}}',
  'o.q.personal': '{{tier}} · user {{user}}',
  'o.q.risk': 'Risk score {{score}}',

  // --- Case review (admin #3, #5) ---
  'o.cr.loadFailed': 'Could not load the case.',
  'o.cr.reasonNeeded': 'Please add a short reason for this decision.',
  'o.cr.defaultReason': 'Approved after review',
  'o.cr.failed': 'Could not record the decision.',
  'o.cr.backKyc': 'Back to KYC queue',
  'o.cr.backKyb': 'Back to KYB queue',
  'o.cr.titleKyc': 'KYC case {{id}}',
  'o.cr.titleKyb': 'KYB case {{id}}',
  'o.cr.business': 'Business verification · merchant {{merchant}} · case {{id}}',
  'o.cr.tier': 'Target tier {{tier}}',
  'o.cr.risk': 'Risk score',
  'o.cr.liveness': 'Liveness',
  'o.cr.na': 'n/a',
  'o.cr.passed': 'Passed',
  'o.cr.failedCheck': 'Failed',
  'o.cr.documents': 'Documents',
  'o.cr.docsOf': '{{ok}} of {{total}}',
  'o.cr.missing': 'Missing',
  'o.cr.received': 'Received',
  'o.cr.unreadable': 'Unreadable',
  'o.cr.note': 'Note: {{reason}}',
  'o.cr.reason': 'Decision reason',
  'o.cr.reasonHint': '(required to reject or request info)',
  'o.cr.reasonPh': 'e.g. Document blurry, please re-upload…',
  'o.cr.approve': 'Approve',
  'o.cr.reject': 'Reject',
  'o.cr.moreInfo': 'Request info',

  // --- Ledger explorer (admin #6) ---
  'o.lg.loadFailed': 'Could not load the ledger.',
  'o.lg.title': 'Ledger explorer',
  'o.lg.subtitle': 'Append-only journal — every entry balances per asset.',
  'o.lg.type': 'Entry type',
  'o.lg.allTypes': 'All types',
  'o.lg.refresh': 'Refresh',
  'o.lg.ok': 'Global invariant holds — zero drift across all assets',
  'o.lg.drift': 'IMBALANCE DETECTED: {{drift}}',
  'o.lg.checked': 'Last checked {{when}}',
  'o.lg.account': 'Account',
  'o.lg.asset': 'Asset',
  'o.lg.debit': 'Debit',
  'o.lg.credit': 'Credit',
  'o.lg.none': 'No entries match this filter.',
} as const;

export type OpsMessageKey = keyof typeof opsEn;
