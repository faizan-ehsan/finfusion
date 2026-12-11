'use client';

import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  ArrowLeft,
  CheckCircle2,
  XCircle,
  HelpCircle,
  Fingerprint,
  Gauge,
  Layers,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { api, ApiError } from '@/lib/api';
import { useT, type MessageKey } from '@/lib/i18n';
import { en } from '@/lib/i18n/en';
import { useStatusLabel } from '@/components/pay/shared';

interface CaseDetail {
  id: string;
  status: string;
  targetTier: string;
  livenessPassed: boolean | null;
  riskScore: number | null;
  reason: string | null;
  /** The merchant a business case verifies (M06); null for a personal case. */
  subject?: { ref: string; name: string | null } | null;
  /** Current (not superseded) documents — what is actually being decided on. */
  documents?: Array<{ docType: string; qualityOk: boolean; uploadedAt: string }>;
  requirements: { documents: string[]; requiresLiveness: boolean } | null;
}

type Decision = 'approve' | 'reject' | 'more_info';

/** Shared case-review panel used by both KYC and KYB decision pages. */
export function CaseReview({
  caseId,
  kind,
  backHref,
}: {
  caseId: string;
  kind: 'KYC' | 'KYB';
  backHref: string;
}) {
  const t = useT();
  const statusLabel = useStatusLabel();
  /** A document type's name, from the same dictionary the customer's KYC screens use. */
  const docLabel = (d: string) => {
    const key = `s.doc.${d}`;
    return key in en ? t(key as MessageKey) : d.replace(/_/g, ' ');
  };
  const router = useRouter();
  const [detail, setDetail] = useState<CaseDetail | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await api.get<CaseDetail>(`/admin/kyc/cases/${caseId}`));
    } catch (e) {
      setLoadErr(e instanceof ApiError ? e.message : t('o.cr.loadFailed'));
    }
  }, [caseId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  async function decide(decision: Decision) {
    if (decision !== 'approve' && reason.trim().length < 3) {
      setError(t('o.cr.reasonNeeded'));
      return;
    }
    setBusy(decision);
    setError(null);
    try {
      await api.post(`/admin/kyc/cases/${caseId}/decision`, {
        decision,
        reason: reason.trim() || t('o.cr.defaultReason'),
      });
      router.push(backHref);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : t('o.cr.failed'));
      setBusy(null);
    }
  }

  return (
    <div className="mx-auto max-w-3xl">
      <button
        onClick={() => router.push(backHref)}
        className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted transition hover:text-text"
      >
        <ArrowLeft className="h-4 w-4 rtl:rotate-180" aria-hidden /> {t(kind === 'KYB' ? 'o.cr.backKyb' : 'o.cr.backKyc')}
      </button>

      {loadErr ? (
        <p className="rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">{loadErr}</p>
      ) : !detail ? (
        <div className="grid min-h-[40vh] place-items-center">
          <div className="h-7 w-7 animate-spin rounded-full border-2 border-border border-t-primary" />
        </div>
      ) : (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-lg border border-border bg-surface p-6 shadow-e1"
        >
          <div className="flex items-center justify-between">
            <div>
              <h1 className="text-xl font-bold text-text">
                {detail.subject?.name ??
                  t(kind === 'KYB' ? 'o.cr.titleKyb' : 'o.cr.titleKyc', { id: detail.id.slice(0, 8) })}
              </h1>
              <p className="text-sm text-muted">
                {detail.subject
                  ? t('o.cr.business', { merchant: detail.subject.ref.slice(0, 8), id: detail.id.slice(0, 8) })
                  : t('o.cr.tier', { tier: detail.targetTier.toUpperCase() })}
              </p>
            </div>
            <span className="rounded-full bg-warning/10 px-2.5 py-1 text-xs font-semibold text-warning">
              {statusLabel(detail.status)}
            </span>
          </div>

          <div className="mt-5 grid gap-3 sm:grid-cols-3">
            <Metric icon={Gauge} label={t('o.cr.risk')} value={detail.riskScore == null ? '—' : String(detail.riskScore)} />
            <Metric
              icon={Fingerprint}
              label={t('o.cr.liveness')}
              value={
                detail.livenessPassed == null
                  ? t('o.cr.na')
                  : detail.livenessPassed
                    ? t('o.cr.passed')
                    : t('o.cr.failedCheck')
              }
            />
            <Metric
              icon={Layers}
              label={t('o.cr.documents')}
              value={
                detail.requirements
                  ? t('o.cr.docsOf', {
                      ok: detail.documents?.filter((d) => d.qualityOk).length ?? 0,
                      total: detail.requirements.documents.length,
                    })
                  : '—'
              }
            />
          </div>

          {/*
            Required documents, each marked received-and-readable, unreadable or
            missing. It showed the list of what was *required* and never what
            had *arrived*, so a reviewer could approve a business with two of
            its three documents missing. The sandbox stores no files, so there
            is nothing to preview — but there is a state to show.
          */}
          <ul className="mt-5 divide-y divide-border rounded-md border border-border bg-surface-2" aria-label={t('o.cr.documents')}>
            {(detail.requirements?.documents ?? []).map((docType) => {
              const doc = detail.documents?.find((d) => d.docType === docType);
              const state = !doc ? t('o.cr.missing') : doc.qualityOk ? t('o.cr.received') : t('o.cr.unreadable');
              const tone = !doc ? 'text-danger' : doc.qualityOk ? 'text-success' : 'text-warning';
              return (
                <li key={docType} className="flex items-center justify-between px-3 py-2 text-sm">
                  <span className="text-text">{docLabel(docType)}</span>
                  <span className={`text-xs font-semibold ${tone}`}>{state}</span>
                </li>
              );
            })}
          </ul>

          {detail.reason && (
            <p className="mt-4 rounded-md border border-border bg-surface-2 px-3 py-2 text-sm text-muted">
              {t('o.cr.note', { reason: detail.reason })}
            </p>
          )}

          <div className="mt-6">
            <label htmlFor="decision-reason" className="mb-1.5 block text-sm font-medium text-text">
              {t('o.cr.reason')} <span className="font-normal text-muted">{t('o.cr.reasonHint')}</span>
            </label>
            <textarea
              id="decision-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              placeholder={t('o.cr.reasonPh')}
              className="w-full resize-none rounded-md border border-border bg-bg px-3 py-2 text-sm text-text outline-none transition focus:border-primary focus:ring-2 focus:ring-primary/20"
            />
          </div>

          {error && (
            <p className="mt-3 rounded-md border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">{error}</p>
          )}

          <div className="mt-5 flex flex-wrap gap-3">
            <Button loading={busy === 'approve'} onClick={() => void decide('approve')}>
              <CheckCircle2 className="h-4 w-4" aria-hidden /> {t('o.cr.approve')}
            </Button>
            <Button variant="destructive" loading={busy === 'reject'} onClick={() => void decide('reject')}>
              <XCircle className="h-4 w-4" aria-hidden /> {t('o.cr.reject')}
            </Button>
            <Button variant="outline" loading={busy === 'more_info'} onClick={() => void decide('more_info')}>
              <HelpCircle className="h-4 w-4" aria-hidden /> {t('o.cr.moreInfo')}
            </Button>
          </div>
        </motion.div>
      )}
    </div>
  );
}

function Metric({ icon: Icon, label, value }: { icon: typeof Gauge; label: string; value: string }) {
  return (
    <div className="rounded-md border border-border bg-surface-2 px-3 py-2.5">
      <div className="flex items-center gap-1.5 text-xs text-muted">
        <Icon className="h-3.5 w-3.5" aria-hidden /> {label}
      </div>
      <p className="mt-1 text-sm font-semibold text-text">{value}</p>
    </div>
  );
}
