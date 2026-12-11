'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, Clock, FileUp, Store } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { agentsApi, type AgentKind } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  GPage,
  GStatus,
  Notice,
  Panel,
  SelectField,
  useErrorText,
} from '@/components/growth/ui';

const DOCS = ['cnic_front', 'cnic_back', 'shop_photo'] as const;

/**
 * Agent #1 — Agent onboarding: the shop's details, three papers (CNIC front and
 * back, a photo of the shop), the agreement, and submit. The service holds
 * every rule — a verified identity, papers that are what they claim — and this
 * page shows its answers in the reader's language.
 */
export default function AgentOnboardingPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['agent-me'], queryFn: () => agentsApi.me() });
  const agent = me.data?.agent ?? null;
  const [form, setForm] = useState({
    businessName: '',
    shopAddress: '',
    city: '',
    phone: '',
    requestedKind: 'agent' as AgentKind,
  });
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (agent) {
      setForm({
        businessName: agent.businessName ?? '',
        shopAddress: agent.shopAddress ?? '',
        city: agent.city ?? '',
        phone: agent.phone ?? '',
        requestedKind: agent.requestedKind,
      });
    }
  }, [agent]);

  const refresh = () => void qc.invalidateQueries({ queryKey: ['agent-me'] });
  const act = async (what: string, fn: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  if (me.error) return <ApiErrorNotice error={me.error} onRetry={() => void me.refetch()} />;
  if (!me.data) return null;

  const editable = !agent || ['invited', 'draft', 'rejected'].includes(agent.status);
  const have = new Set((agent?.documents ?? []).map((d) => d.kind));

  return (
    <GPage
      title={t('g.onboard.title')}
      description={t('g.onboard.intro')}
      wide={false}
      badge={agent ? <GStatus status={agent.status} /> : undefined}
    >
      {!me.data.eligible && !agent && (
        <Notice
          tone="warning"
          title={t('g.onboard.kycTitle')}
          action={
            <Link href="/kyc" className="text-sm font-semibold text-primary">
              {t('g.onboard.kycAction')}
            </Link>
          }
        >
          {t('g.onboard.kycBody')}
        </Notice>
      )}
      {agent?.status === 'pending' && (
        <Notice tone="info" title={t('g.onboard.pendingTitle')}>
          <span className="inline-flex items-center gap-1.5">
            <Clock className="h-4 w-4" aria-hidden /> {t('g.onboard.pendingBody')}
          </span>
        </Notice>
      )}
      {agent?.status === 'rejected' && agent.decisionNote && (
        <Notice tone="danger" title={t('g.onboard.rejectedTitle')}>
          <bdi>{agent.decisionNote}</bdi>
        </Notice>
      )}
      {(agent?.status === 'approved' || agent?.status === 'suspended') && (
        <Notice
          tone="success"
          title={t('g.onboard.approvedTitle')}
          action={
            <Link href="/a" className="text-sm font-semibold text-primary">
              {t('g.onboard.toDashboard')}
            </Link>
          }
        >
          <span className="inline-flex items-center gap-1.5">
            <BadgeCheck className="h-4 w-4" aria-hidden />{' '}
            {t('g.onboard.approvedBody', { code: agent.agentCode })}
          </span>
        </Notice>
      )}
      {agent?.invited && agent.parent && editable && (
        <Notice
          tone="info"
          title={t('g.onboard.invitedTitle')}
          action={
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void act('decline', () => agentsApi.decline())}
            >
              {t('g.onboard.decline')}
            </Button>
          }
        >
          {t('g.onboard.invitedBody', {
            name: agent.parent.businessName ?? agent.parent.agentCode,
          })}
        </Notice>
      )}
      {error && (
        <div
          role="alert"
          className="rounded-lg border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger"
        >
          {error}
        </div>
      )}

      <Panel title={t('g.onboard.details')}>
        <form
          className="grid gap-4 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            void act('save', () =>
              agentsApi.saveApplication({ ...form, phone: form.phone || undefined }),
            );
          }}
        >
          <Field
            label={t('g.onboard.businessName')}
            value={form.businessName}
            disabled={!editable}
            onChange={(e) => setForm({ ...form, businessName: e.target.value })}
            leftIcon={<Store className="h-4 w-4" />}
            required
            minLength={2}
            maxLength={120}
          />
          <Field
            label={t('g.onboard.city')}
            value={form.city}
            disabled={!editable}
            onChange={(e) => setForm({ ...form, city: e.target.value })}
            required
            minLength={2}
            maxLength={80}
          />
          <div className="sm:col-span-2">
            <Field
              label={t('g.onboard.address')}
              value={form.shopAddress}
              disabled={!editable}
              onChange={(e) => setForm({ ...form, shopAddress: e.target.value })}
              required
              minLength={5}
              maxLength={300}
            />
          </div>
          <Field
            label={t('g.onboard.phone')}
            hint={t('g.onboard.phoneHint')}
            inputMode="tel"
            dir="ltr"
            value={form.phone}
            disabled={!editable}
            onChange={(e) => setForm({ ...form, phone: e.target.value })}
            required
          />
          <SelectField
            label={t('g.onboard.kind')}
            value={form.requestedKind}
            disabled={!editable || Boolean(agent?.parent)}
            onChange={(e) => setForm({ ...form, requestedKind: e.target.value as AgentKind })}
            options={[
              { value: 'agent', label: t('g.kind.agent') },
              { value: 'super_agent', label: t('g.kind.super_agent') },
            ]}
          />
          {editable && (
            <div className="sm:col-span-2">
              <Button
                type="submit"
                loading={busy === 'save'}
                disabled={!me.data.eligible && !agent}
              >
                {t('g.onboard.save')}
              </Button>
            </div>
          )}
        </form>
      </Panel>

      {agent && (
        <Panel title={t('g.onboard.papers')} description={t('g.onboard.papersHint')}>
          <ul className="space-y-3">
            {DOCS.map((kind) => {
              const doc = (agent.documents ?? []).find((d) => d.kind === kind);
              return (
                <li
                  key={kind}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border p-3"
                >
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">{t(`g.doc.${kind}` as MessageKey)}</p>
                    <p className="truncate text-xs text-muted">
                      {doc ? <bdi>{doc.fileName}</bdi> : t('g.onboard.notSent')}
                    </p>
                  </div>
                  {editable && (
                    <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-sm font-medium hover:bg-surface-2 focus-within:ring-2 focus-within:ring-primary">
                      <FileUp className="h-4 w-4" aria-hidden />
                      {doc ? t('g.onboard.replace') : t('g.onboard.upload')}
                      <input
                        type="file"
                        accept="application/pdf,image/png,image/jpeg"
                        className="sr-only"
                        aria-label={t(`g.doc.${kind}` as MessageKey)}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void act(kind, () => agentsApi.uploadDocument(kind, f));
                        }}
                      />
                    </label>
                  )}
                </li>
              );
            })}
          </ul>
        </Panel>
      )}

      {agent && editable && (
        <Panel title={t('g.onboard.agreementTitle')}>
          <p className="text-sm text-muted">{t('g.onboard.agreementBody')}</p>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4"
              checked={agree}
              onChange={(e) => setAgree(e.target.checked)}
            />
            <span>{t('g.onboard.agree')}</span>
          </label>
          <Button
            className="mt-4"
            loading={busy === 'submit'}
            disabled={!agree || DOCS.some((d) => !have.has(d))}
            onClick={() => void act('submit', () => agentsApi.submit())}
          >
            {t('g.onboard.submit')}
          </Button>
          {DOCS.some((d) => !have.has(d)) && (
            <p className="mt-2 text-xs text-muted">{t('g.onboard.needPapers')}</p>
          )}
        </Panel>
      )}
    </GPage>
  );
}
