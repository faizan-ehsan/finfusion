'use client';

import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, RefreshCw, ShieldX } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { cn } from '@/lib/cn';
import { isStepUp, useM, useMQ } from '@/lib/use-merchant';
import { merchantApi, type ApiKey, type ApiKeyWithSecret, type ApiPermission, type Mode } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { EmptyState, RowSkeleton } from '@/components/pay/shared';
import { StepUpDialog } from '@/components/step-up-dialog';
import { ApiErrorNotice, CheckboxGroup, CopyValue, DataTable, DateText, LinkButton, ModeBadge, Modal, Mono, Notice, Panel, PortalPage, StatusBadge, Switch, TextArea, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #28 — API keys: the credentials a business's server signs requests
 * with (HMAC-SHA256 over timestamp, nonce, method, path and body). Each key is
 * test or live, carries only the permissions it needs, and may be pinned to the
 * server's IP addresses. The secret is shown once, when the key is made or
 * rotated — FinFusion keeps only its hash. Rotating keeps the old secret
 * working for a grace period, or ends it at once if it leaked. A live key needs
 * a verified business and a step-up.
 */

const PRESETS = ['full', 'checkout', 'read_only'] as const;
type Preset = (typeof PRESETS)[number] | 'custom';

export default function ApiKeysPage() {
  const t = useT();
  const keys = useMQ(['api-keys'], (m) => merchantApi.apiKeys(m));
  const rules = useMQ(['api-key-rules'], (m) => merchantApi.apiKeyRules(m));
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<ApiKey | null>(null);
  const [rotating, setRotating] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [secret, setSecret] = useState<ApiKeyWithSecret | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const columns: Array<Column<ApiKey>> = [
    {
      key: 'name',
      header: t('m.common.name'),
      cell: (k) => (
        <span>
          <bdi className="font-medium">{k.name}</bdi>
          <span className="block">
            <Mono className="text-xs text-muted">{k.keyId}</Mono>
          </span>
        </span>
      ),
    },
    { key: 'mode', header: t('m.keys.mode'), cell: (k) => <ModeBadge mode={k.mode} /> },
    { key: 'perms', header: t('m.keys.permissions'), cell: (k) => <PermSummary perms={k.permissions} presets={rules.data?.presets} />, hideBelow: 'md' },
    { key: 'ips', header: t('m.keys.ips'), cell: (k) => (k.ipAllowlist.length === 0 ? t('m.keys.anyIp') : t('m.keys.ipCount', { count: k.ipAllowlist.length })), hideBelow: 'lg' },
    { key: 'used', header: t('m.keys.lastUsed'), cell: (k) => (k.lastUsedAt ? <DateText iso={k.lastUsedAt} relative /> : <span className="text-muted">{t('m.keys.never')}</span>), hideBelow: 'sm' },
    { key: 'status', header: t('m.common.status'), cell: (k) => <StatusBadge status={k.status} /> },
    {
      key: 'act',
      header: '',
      align: 'end',
      cell: (k) =>
        k.status === 'active' ? (
          <span className="inline-flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setEditing(k)} aria-label={t('m.keys.editAria', { name: k.name })}>
              {t('m.common.edit')}
            </Button>
            {!k.rotatedTo && (
              <Button size="sm" variant="ghost" onClick={() => setRotating(k)} aria-label={t('m.keys.rotateAria', { name: k.name })}>
                <RefreshCw className="h-4 w-4" aria-hidden />
              </Button>
            )}
            <Button size="sm" variant="ghost" className="text-danger" onClick={() => setRevoking(k)} aria-label={t('m.keys.revokeAria', { name: k.name })}>
              <ShieldX className="h-4 w-4" aria-hidden />
            </Button>
          </span>
        ) : null,
    },
  ];

  // Active keys first, newest first within each; revoked and rotated ones stay listed as history.
  const shown = [...(keys.data?.data ?? [])].sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active'));

  return (
    <PortalPage
      title={t('m.keys.title')}
      description={t('m.keys.subtitle')}
      perm="developers:manage"
      actions={
        <>
          <LinkButton href="/m/developers/docs" variant="outline">
            {t('m.nav.docs')}
          </LinkButton>
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" aria-hidden />
            {t('m.keys.new')}
          </Button>
        </>
      }
    >
      {notice && <Notice tone="success">{notice}</Notice>}
      {rules.data && (
        <Panel title={t('m.keys.signingTitle')}>
          <p className="text-sm text-muted">{t('m.keys.signingBody', { seconds: rules.data.signing.toleranceSeconds, rate: rules.data.signing.rateLimitPerMinute })}</p>
          <pre dir="ltr" className="mt-3 overflow-x-auto rounded-lg bg-surface-2 p-3 text-xs" tabIndex={0}>
            {'X-FF-Key: <key id>\nX-FF-Timestamp: <unix seconds>\nX-FF-Nonce: <16–64 of A-Z a-z 0-9 _ ->\nX-FF-Signature: v1=HMAC-SHA256(secret, "<ts>.<nonce>.<METHOD>.<path>.<sha256(body)>")'}
          </pre>
        </Panel>
      )}
      {keys.error ? (
        <ApiErrorNotice error={keys.error} onRetry={() => void keys.refetch()} />
      ) : !keys.data ? (
        <RowSkeleton rows={4} />
      ) : (
        <DataTable
          caption={t('m.keys.title')}
          columns={columns}
          rows={shown}
          rowKey={(k) => k.id}
          empty={<EmptyState icon={KeyRound} title={t('m.keys.none')} body={t('m.keys.noneBody')} action={<Button onClick={() => setCreating(true)}>{t('m.keys.new')}</Button>} />}
        />
      )}
      {creating && rules.data && (
        <KeyDialog
          rulesPerms={rules.data.permissions}
          presets={rules.data.presets}
          onClose={() => setCreating(false)}
          onCreated={(k) => {
            setCreating(false);
            setSecret(k);
          }}
        />
      )}
      {editing && rules.data && (
        <KeyDialog
          key={editing.id}
          existing={editing}
          rulesPerms={rules.data.permissions}
          presets={rules.data.presets}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setNotice(t('m.keys.saved'));
          }}
        />
      )}
      {rotating && (
        <RotateDialog
          apiKey={rotating}
          onClose={() => setRotating(null)}
          onRotated={(k) => {
            setRotating(null);
            setSecret(k);
          }}
        />
      )}
      {revoking && (
        <RevokeDialog
          apiKey={revoking}
          onClose={() => setRevoking(null)}
          onRevoked={() => {
            setNotice(t('m.keys.revoked', { name: revoking.name }));
            setRevoking(null);
          }}
        />
      )}
      {secret && <SecretOnce apiKey={secret} onClose={() => setSecret(null)} />}
    </PortalPage>
  );
}

function presetOf(perms: ApiPermission[], presets: Record<string, ApiPermission[]> | undefined): Preset {
  if (!presets) return 'custom';
  const key = [...perms].sort().join(',');
  return PRESETS.find((p) => [...(presets[p] ?? [])].sort().join(',') === key) ?? 'custom';
}

function PermSummary({ perms, presets }: { perms: ApiPermission[]; presets: Record<string, ApiPermission[]> | undefined }) {
  const t = useT();
  const p = presetOf(perms, presets);
  return <span title={perms.join(', ')}>{p === 'custom' ? t('m.keys.customCount', { count: perms.length }) : t(`m.keys.preset.${p}` as MessageKey)}</span>;
}

function KeyDialog({
  existing,
  rulesPerms,
  presets,
  onClose,
  onCreated,
  onSaved,
}: {
  existing?: ApiKey;
  rulesPerms: ApiPermission[];
  presets: Record<string, ApiPermission[]>;
  onClose: () => void;
  onCreated?: (k: ApiKeyWithSecret) => void;
  onSaved?: () => void;
}) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id, mode: currentMode, merchant } = useM();
  const [name, setName] = useState(existing?.name ?? '');
  const [keyMode, setKeyMode] = useState<Mode>(existing?.mode ?? currentMode);
  const [perms, setPerms] = useState<ApiPermission[]>(existing?.permissions ?? presets.checkout ?? []);
  const [ips, setIps] = useState((existing?.ipAllowlist ?? []).join('\n'));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const preset = presetOf(perms, presets);
  const ipList = ips
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const invalid = name.trim() === '' || perms.length === 0;

  async function save() {
    if (invalid) return;
    setBusy(true);
    setError(null);
    try {
      if (existing) {
        await merchantApi.updateApiKey(id!, existing.id, { name: name.trim(), permissions: perms, ipAllowlist: ipList });
        await client.invalidateQueries({ queryKey: ['m', id] });
        onSaved?.();
      } else {
        const k = await merchantApi.createApiKey(id!, { name: name.trim(), mode: keyMode, permissions: perms, ipAllowlist: ipList });
        await client.invalidateQueries({ queryKey: ['m', id] });
        onCreated?.(k);
      }
    } catch (e) {
      if (isStepUp(e)) setStepUp(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      wide
      title={existing ? t('m.keys.edit', { name: existing.name }) : t('m.keys.new')}
      description={existing ? undefined : t('m.keys.newBody')}
      onClose={onClose}
      busy={busy}
      footer={
        !stepUp && (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void save()} loading={busy} disabled={invalid}>
              {existing ? t('m.common.save') : t('m.keys.create')}
            </Button>
          </>
        )
      }
    >
      {stepUp ? (
        <StepUpDialog
          reason={t('m.keys.stepUp')}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void save();
          }}
        />
      ) : (
        <>
          <Field label={t('m.common.name')} value={name} onChange={(e) => setName(e.target.value)} maxLength={60} hint={t('m.keys.nameHint')} />
          {!existing && (
            <fieldset>
              <legend className="mb-2 text-sm font-medium">{t('m.keys.mode')}</legend>
              <div className="flex flex-wrap gap-2">
                {(['test', 'live'] as const).map((md) => (
                  <label
                    key={md}
                    className={cn(
                      'flex items-center gap-2 rounded-lg border px-3 py-2 text-sm',
                      keyMode === md ? 'border-primary bg-primary/5' : 'border-border',
                      md === 'live' && !merchant?.liveEnabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer',
                    )}
                  >
                    <input type="radio" name="key-mode" className="accent-[var(--color-primary)]" checked={keyMode === md} disabled={md === 'live' && !merchant?.liveEnabled} onChange={() => setKeyMode(md)} />
                    {t(`m.mode.${md}` as MessageKey)}
                  </label>
                ))}
              </div>
              <p className="mt-1 text-xs text-muted">{merchant?.liveEnabled ? t('m.keys.liveHint') : t('m.keys.liveLocked')}</p>
            </fieldset>
          )}
          <fieldset>
            <legend className="mb-2 text-sm font-medium">{t('m.keys.access')}</legend>
            <div className="flex flex-wrap gap-2">
              {PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={preset === p}
                  onClick={() => setPerms([...(presets[p] ?? [])])}
                  className={cn('rounded-lg border px-3 py-1.5 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary', preset === p ? 'border-primary bg-primary/5 font-medium' : 'border-border hover:bg-surface-2')}
                >
                  {t(`m.keys.preset.${p}` as MessageKey)}
                </button>
              ))}
            </div>
          </fieldset>
          <CheckboxGroup
            legend={t('m.keys.permissions')}
            value={perms}
            onChange={setPerms}
            columns={2}
            options={rulesPerms.map((p) => ({ value: p, label: t(`m.apiperm.${p}` as MessageKey) }))}
          />
          {perms.length === 0 && (
            <p className="text-xs text-danger" role="alert">
              {t('m.keys.needPerm')}
            </p>
          )}
          <TextArea label={t('m.keys.ips')} dir="ltr" value={ips} onChange={(e) => setIps(e.target.value)} rows={3} placeholder={'203.0.113.7\n198.51.100.0/24'} hint={t('m.keys.ipsHint')} />
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}

function SecretOnce({ apiKey, onClose }: { apiKey: ApiKeyWithSecret; onClose: () => void }) {
  const t = useT();
  const [stored, setStored] = useState(false);
  return (
    <Modal
      open
      title={t('m.keys.secretTitle')}
      description={t('m.keys.secretBody')}
      onClose={() => stored && onClose()}
      footer={
        <Button onClick={onClose} disabled={!stored}>
          {t('m.common.done')}
        </Button>
      }
    >
      <CopyValue label={t('m.keys.keyId')} value={apiKey.keyId} />
      <CopyValue label={t('m.keys.secret')} value={apiKey.secret} secret />
      <Notice tone="warning">{t('m.keys.secretWarn')}</Notice>
      <Switch checked={stored} onChange={setStored} label={t('m.keys.stored')} />
    </Modal>
  );
}

function RotateDialog({ apiKey, onClose, onRotated }: { apiKey: ApiKey; onClose: () => void; onRotated: (k: ApiKeyWithSecret) => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const [grace, setGrace] = useState('24');
  const [compromised, setCompromised] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stepUp, setStepUp] = useState(false);
  const graceBad = !compromised && (!/^\d{1,2}$/.test(grace) || Number(grace) > 72);

  async function rotate() {
    if (graceBad) return;
    setBusy(true);
    setError(null);
    try {
      const k = await merchantApi.rotateApiKey(id!, apiKey.id, compromised ? { compromised: true } : { graceHours: Number(grace) });
      await client.invalidateQueries({ queryKey: ['m', id] });
      onRotated(k);
    } catch (e) {
      if (isStepUp(e)) setStepUp(true);
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('m.keys.rotateTitle', { name: apiKey.name })}
      description={t('m.keys.rotateBody')}
      onClose={onClose}
      busy={busy}
      footer={
        !stepUp && (
          <>
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              {t('m.common.cancel')}
            </Button>
            <Button onClick={() => void rotate()} loading={busy} disabled={graceBad}>
              <RefreshCw className="h-4 w-4" aria-hidden />
              {t('m.keys.rotate')}
            </Button>
          </>
        )
      }
    >
      {stepUp ? (
        <StepUpDialog
          reason={t('m.keys.stepUp')}
          onCancel={() => setStepUp(false)}
          onVerified={() => {
            setStepUp(false);
            void rotate();
          }}
        />
      ) : (
        <>
          <Switch checked={compromised} onChange={setCompromised} label={t('m.keys.compromised')} description={t('m.keys.compromisedHint')} />
          {!compromised && <Field label={t('m.keys.grace')} inputMode="numeric" dir="ltr" value={grace} onChange={(e) => setGrace(e.target.value.trim())} error={graceBad ? t('m.keys.graceBad') : null} hint={t('m.keys.graceHint')} />}
          {error && <Notice tone="danger">{error}</Notice>}
        </>
      )}
    </Modal>
  );
}

function RevokeDialog({ apiKey, onClose, onRevoked }: { apiKey: ApiKey; onClose: () => void; onRevoked: () => void }) {
  const t = useT();
  const client = useQueryClient();
  const errorText = useErrorText();
  const { id } = useM();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function revoke() {
    setBusy(true);
    setError(null);
    try {
      await merchantApi.revokeApiKey(id!, apiKey.id);
      await client.invalidateQueries({ queryKey: ['m', id] });
      onRevoked();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open
      title={t('m.keys.revokeTitle', { name: apiKey.name })}
      description={t('m.keys.revokeBody')}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t('m.common.cancel')}
          </Button>
          <Button variant="destructive" onClick={() => void revoke()} loading={busy}>
            {t('m.keys.revoke')}
          </Button>
        </>
      }
    >
      {error && <Notice tone="danger">{error}</Notice>}
    </Modal>
  );
}
