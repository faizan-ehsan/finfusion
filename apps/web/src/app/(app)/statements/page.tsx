'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileSpreadsheet, FileText, Landmark } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { api } from '@/lib/api';
import { saveDocument, statementsApi, type StatementView } from '@/lib/growth-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import {
  ApiErrorNotice,
  Money,
  Mono,
  Notice,
  Panel,
  Tabs,
  UPage,
  useErrorText,
} from '@/components/growth/ui';
import { DownloadList, StatementPicker } from '@/components/growth/statement-widgets';

type TaxResult = StatementView & { buckets: Array<{ name: string; in: string; out: string }> };

/** The service names its tax buckets in English (they are printed on the PDF); this is their Urdu-ready key. */
const BUCKETS: Record<string, MessageKey> = {
  'Profit on savings': 'g.st.b.profit',
  'Rewards and cashback': 'g.st.b.rewards',
  'Business income paid to you': 'g.st.b.business',
  'Welcome funds': 'g.st.b.welcome',
  'Fees paid': 'g.st.b.fees',
  'Loans received': 'g.st.b.loansIn',
  'Loan repayments': 'g.st.b.loansOut',
  'Moves inside your wallet': 'g.st.b.internal',
  'Other money in': 'g.st.b.otherIn',
  'Other money out': 'g.st.b.otherOut',
};

/**
 * Web #63 — statements: a monthly e-statement for any wallet (the current
 * month to date), the tax-year summary (PDF and CSV, 1 July – 30 June), a
 * proof-of-funds letter with a reference anyone can check at /verify, and
 * every document made so far, to download again. All built from the ledger.
 */
export default function StatementsPage() {
  const t = useT();
  const errorText = useErrorText();
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['statements'], queryFn: () => statementsApi.list() });
  const wallets = useQuery({
    queryKey: ['wallets-assets'],
    queryFn: () => api.get<{ data: Array<{ asset: string }> }>('/wallets'),
  });
  const assets = [...new Set((wallets.data?.data ?? []).map((w) => w.asset))];
  const [tab, setTab] = useState<'monthly' | 'tax' | 'pof'>('monthly');
  const [asset, setAsset] = useState('PKR');
  const [month, setMonth] = useState('');
  const [year, setYear] = useState('');
  const [purpose, setPurpose] = useState('');
  const [addressee, setAddressee] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<StatementView | null>(null);
  const [tax, setTax] = useState<TaxResult | null>(null);

  useEffect(() => {
    if (!month && q.data?.months[0]) setMonth(q.data.months[0]);
    if (!year && q.data?.taxYears[0]) setYear(String(q.data.taxYears[0].year));
  }, [q.data, month, year]);

  const act = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      await qc.invalidateQueries({ queryKey: ['statements'] });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const download = (s: StatementView) =>
    act(`dl-${s.id}`, async () => saveDocument(await statementsApi.download(s.id), s.fileName));

  return (
    <UPage title={t('g.st.title')} description={t('g.st.intro')}>
      <Tabs
        label={t('g.st.title')}
        tabs={[
          { id: 'monthly', label: t('g.st.monthly') },
          { id: 'tax', label: t('g.st.tax') },
          { id: 'pof', label: t('g.st.pof') },
        ]}
        value={tab}
        onChange={(v) => {
          setTab(v);
          setError(null);
          setMade(null);
        }}
      />
      {q.error && <ApiErrorNotice error={q.error} onRetry={() => void q.refetch()} />}
      <Panel>
        <div className="grid gap-4 sm:grid-cols-2">
          <StatementPicker
            mode={tab}
            assets={assets}
            asset={asset}
            onAsset={setAsset}
            months={q.data?.months ?? []}
            month={month}
            onMonth={setMonth}
            taxYears={q.data?.taxYears ?? []}
            year={year}
            onYear={setYear}
          />
          {tab === 'pof' && (
            <>
              <Field
                label={t('g.st.purpose')}
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                maxLength={120}
                hint={t('g.st.purposeHint')}
              />
              <Field
                label={t('g.st.addressee')}
                value={addressee}
                onChange={(e) => setAddressee(e.target.value)}
                maxLength={120}
                hint={t('g.st.addresseeHint')}
              />
            </>
          )}
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {tab === 'monthly' && (
            <Button
              loading={busy === 'gen'}
              disabled={!month}
              onClick={() =>
                void act('gen', async () => setMade(await statementsApi.generate(asset, month)))
              }
            >
              <FileText className="h-4 w-4" aria-hidden /> {t('g.st.generate')}
            </Button>
          )}
          {tab === 'tax' && (
            <>
              <Button
                loading={busy === 'tax'}
                disabled={!year}
                onClick={() =>
                  void act('tax', async () => {
                    const r = await statementsApi.taxSummary(asset, year);
                    setTax(r);
                    setMade(r);
                  })
                }
              >
                <FileText className="h-4 w-4" aria-hidden /> {t('g.st.taxPdf')}
              </Button>
              <Button
                variant="outline"
                loading={busy === 'csv'}
                disabled={!year}
                onClick={() =>
                  void act('csv', async () =>
                    saveDocument(
                      await statementsApi.taxCsv(asset, year),
                      `tax-summary-${asset}-${year}.csv`,
                    ),
                  )
                }
              >
                <FileSpreadsheet className="h-4 w-4" aria-hidden /> {t('g.st.taxCsv')}
              </Button>
            </>
          )}
          {tab === 'pof' && (
            <Button
              loading={busy === 'pof'}
              onClick={() =>
                void act('pof', async () =>
                  setMade(
                    await statementsApi.proofOfFunds({
                      asset,
                      purpose: purpose.trim() || undefined,
                      addressee: addressee.trim() || undefined,
                    }),
                  ),
                )
              }
            >
              <Landmark className="h-4 w-4" aria-hidden /> {t('g.st.pofAction')}
            </Button>
          )}
        </div>
        {tab === 'pof' && <p className="mt-3 text-xs text-muted">{t('g.st.pofNote')}</p>}
        {error && (
          <p role="alert" className="mt-3 text-sm text-danger">
            {error}
          </p>
        )}
      </Panel>

      {made && (
        <Notice
          tone="success"
          title={t('g.st.ready', { name: made.fileName })}
          action={
            <Button
              size="sm"
              loading={busy === `dl-${made.id}`}
              onClick={() => void download(made)}
            >
              <Download className="h-4 w-4" aria-hidden /> {t('g.st.download')}
            </Button>
          }
        >
          {made.kind === 'proof_of_funds' ? (
            <span>
              {t('g.st.pofRef')} <Mono>{made.verificationCode}</Mono> ·{' '}
              <Link
                href={`/verify/${made.verificationCode}`}
                className="font-semibold text-primary"
              >
                {t('g.st.checkIt')}
              </Link>
            </span>
          ) : (
            <span>
              {t('g.st.summary', {
                opening: made.opening,
                moneyIn: made.moneyIn,
                moneyOut: made.moneyOut,
                closing: made.closing,
                asset: made.asset,
                lines: made.lines,
              })}
            </span>
          )}
        </Notice>
      )}

      {tab === 'tax' && tax && (
        <Panel title={t('g.st.buckets')}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <caption className="sr-only">{t('g.st.buckets')}</caption>
              <thead>
                <tr className="text-xs uppercase tracking-wider text-muted">
                  <th scope="col" className="py-2 text-start">
                    {t('g.st.bucket')}
                  </th>
                  <th scope="col" className="py-2 text-end">
                    {t('g.st.in')}
                  </th>
                  <th scope="col" className="py-2 text-end">
                    {t('g.st.out')}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {tax.buckets.map((b) => (
                  <tr key={b.name}>
                    <th scope="row" className="py-2 text-start font-medium">
                      {BUCKETS[b.name] ? t(BUCKETS[b.name]) : <bdi>{b.name}</bdi>}
                    </th>
                    <td className="py-2 text-end">
                      <Money value={b.in} asset={tax.asset} />
                    </td>
                    <td className="py-2 text-end">
                      <Money value={b.out} asset={tax.asset} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <Panel title={t('g.st.documents')}>
        <p className="mb-3 text-xs text-muted">{t('g.st.autoMonthly')}</p>
        <DownloadList statements={q.data?.data} loading={!q.error} busyId={busy} onDownload={(s) => void download(s)} />
      </Panel>
    </UPage>
  );
}
