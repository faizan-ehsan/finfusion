'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { History, LogOut, MailPlus, ShieldCheck, Trash2, UserMinus } from 'lucide-react';
import { useT, type MessageKey } from '@/lib/i18n';
import { useM } from '@/lib/use-merchant';
import { merchantApi, type AuditEntry, type Invite, type Member, type Role } from '@/lib/merchant-api';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/pay/shared';
import { DataTable, DateText, LoadMore, Mono, Notice, Panel, PortalPage, SelectField, StatusBadge, usePaged, useErrorText, type Column } from '@/components/merchant/ui';

/**
 * Screen #3 — the team: who is in this business, in which role, who has been
 * invited, what each role may do, and the audit trail of who did what.
 *
 * Who may change whom mirrors the service's `canAssign` exactly — the owner is
 * never assigned or removed, admins are the owner's alone — so the page offers
 * only what the server will accept. The server still decides.
 */

const INVITABLE: Role[] = ['admin', 'developer', 'finance', 'support', 'cashier', 'viewer'];

function canAssign(actor: Role, canManage: boolean, target: Role, current?: Role): boolean {
  if (!canManage) return false;
  if (target === 'owner' || current === 'owner') return false;
  if (target === 'admin' || current === 'admin') return actor === 'owner';
  return true;
}

export default function TeamPage() {
  const t = useT();
  const router = useRouter();
  const errorText = useErrorText();
  const client = useQueryClient();
  const { merchant, id, can, refresh, switchTo, businesses } = useM();
  const members = useQuery({ queryKey: ['m', id, 'members'], queryFn: () => merchantApi.members(id!), enabled: Boolean(id) });
  const invites = useQuery({ queryKey: ['m', id, 'invites'], queryFn: () => merchantApi.invites(id!), enabled: Boolean(id) && can('team:manage') });
  const roles = useQuery({ queryKey: ['m', 'roles'], queryFn: () => merchantApi.roles(), staleTime: Infinity });
  const audit = usePaged<AuditEntry>((cursor) => merchantApi.audit(id!, { limit: 20, cursor }), [id, can('audit:read')]);

  const [handle, setHandle] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [leaving, setLeaving] = useState(false);

  if (!merchant || !id) return null;
  const actor = merchant.role;
  const manage = can('team:manage');
  const reload = () => Promise.all([client.invalidateQueries({ queryKey: ['m', id, 'members'] }), client.invalidateQueries({ queryKey: ['m', id, 'invites'] })]);

  async function act(key: string, fn: () => Promise<unknown>, done?: string) {
    setBusy(key);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await reload();
      if (done) setNotice(done);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  }

  const memberColumns: Array<Column<Member>> = [
    {
      key: 'name',
      header: t('m.common.name'),
      cell: (mb) => (
        <span className="font-medium">
          <bdi>{mb.displayName}</bdi>
          {mb.isYou && <span className="ms-2 rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary">{t('m.team.you')}</span>}
        </span>
      ),
    },
    {
      key: 'role',
      header: t('m.team.role'),
      cell: (mb) =>
        !mb.isYou && canAssign(actor, manage, mb.role, mb.role) ? (
          <>
            <label className="sr-only" htmlFor={`role-${mb.userId}`}>
              {t('m.team.roleOf', { name: mb.displayName })}
            </label>
            <select
              id={`role-${mb.userId}`}
              value={mb.role}
              disabled={busy !== null}
              onChange={(e) => {
                const next = e.target.value as Role;
                void act(`role-${mb.userId}`, () => merchantApi.changeRole(id, mb.userId, { role: next }), t('m.team.roleChanged', { name: mb.displayName, role: t(`m.role.${next}` as MessageKey) }));
              }}
              className="h-9 rounded-lg border border-border bg-surface px-2 text-sm"
            >
              {INVITABLE.filter((r) => canAssign(actor, manage, r, mb.role)).map((r) => (
                <option key={r} value={r}>
                  {t(`m.role.${r}` as MessageKey)}
                </option>
              ))}
            </select>
          </>
        ) : (
          <span>{t(`m.role.${mb.role}` as MessageKey)}</span>
        ),
    },
    { key: 'since', header: t('m.team.since'), cell: (mb) => <DateText iso={mb.since} />, hideBelow: 'sm' },
    {
      key: 'actions',
      header: t('m.team.actions'),
      align: 'end',
      cell: (mb) => (
        <div className="flex items-center justify-end gap-2">
          {!mb.isYou && canAssign(actor, manage, mb.role, mb.role) && (
            <button
              type="button"
              onClick={() => setRemoving(mb)}
              aria-label={t('m.team.removeAria', { name: mb.displayName })}
              className="rounded-md p-2 text-muted hover:bg-danger/10 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <UserMinus className="h-4 w-4" aria-hidden />
            </button>
          )}
          {mb.isYou && mb.role !== 'owner' && (
            <Button size="sm" variant="ghost" onClick={() => setLeaving(true)}>
              <LogOut className="h-4 w-4" aria-hidden />
              {t('m.team.leave')}
            </Button>
          )}
        </div>
      ),
    },
  ];

  const inviteColumns: Array<Column<Invite>> = [
    { key: 'who', header: t('m.team.invitee'), cell: (i) => <bdi>{i.invitee.displayName}</bdi> },
    { key: 'role', header: t('m.team.role'), cell: (i) => t(`m.role.${i.role}` as MessageKey) },
    { key: 'status', header: t('m.common.status'), cell: (i) => <StatusBadge status={i.status} /> },
    { key: 'expires', header: t('m.team.expires'), cell: (i) => <DateText iso={i.expiresAt} />, hideBelow: 'sm' },
    {
      key: 'actions',
      header: t('m.team.actions'),
      align: 'end',
      cell: (i) =>
        i.status === 'pending' ? (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void act(`revoke-${i.id}`, () => merchantApi.revokeInvite(id, i.id), t('m.team.inviteRevoked'))}
            aria-label={t('m.team.revokeAria', { name: i.invitee.displayName })}
            className="rounded-md p-2 text-muted hover:bg-danger/10 hover:text-danger focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <Trash2 className="h-4 w-4" aria-hidden />
          </button>
        ) : null,
    },
  ];

  const auditColumns: Array<Column<AuditEntry>> = [
    {
      key: 'what',
      header: t('m.team.auditWhat'),
      cell: (a) => {
        const key = `m.audit.${a.action}` as MessageKey;
        const label = t(key);
        return label === key ? <Mono>{a.action}</Mono> : label;
      },
    },
    { key: 'who', header: t('m.team.auditWho'), cell: (a) => (a.actor.name ? <bdi>{a.actor.name}</bdi> : t(`m.team.actor.${a.actor.kind}` as MessageKey)) },
    { key: 'when', header: t('m.common.date'), cell: (a) => <DateText iso={a.at} time />, align: 'end' },
  ];

  return (
    <PortalPage title={t('m.team.title')} description={t('m.team.subtitle')} perm="merchant:read">
      {notice && <Notice tone="success">{notice}</Notice>}
      {error && <Notice tone="danger">{error}</Notice>}

      <Panel title={t('m.team.members')}>
        <DataTable caption={t('m.team.members')} columns={memberColumns} rows={members.data?.data} rowKey={(m) => m.userId} loading={members.isLoading} error={members.error} onRetry={() => void members.refetch()} />
      </Panel>

      {manage && (
        <Panel title={t('m.team.invite')} description={t('m.team.inviteBody')}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (handle.trim().length < 3) return;
              void act('invite', () => merchantApi.invite(id, { handle: handle.trim(), role }), t('m.team.invited', { name: handle.trim() })).then(() => setHandle(''));
            }}
            className="grid gap-4 sm:grid-cols-[2fr_1fr_auto] sm:items-end"
          >
            <Field label={t('m.team.handle')} hint={t('m.team.handleHint')} value={handle} onChange={(e) => setHandle(e.target.value)} dir="ltr" maxLength={120} required autoComplete="off" />
            <SelectField label={t('m.team.role')} value={role} onChange={(e) => setRole(e.target.value as Role)} options={INVITABLE.filter((r) => canAssign(actor, manage, r)).map((r) => ({ value: r, label: t(`m.role.${r}` as MessageKey) }))} />
            <Button type="submit" loading={busy === 'invite'} disabled={handle.trim().length < 3} className="sm:mb-[1.4rem]">
              <MailPlus className="h-4 w-4" aria-hidden />
              {t('m.team.send')}
            </Button>
          </form>
          <div className="mt-5">
            <DataTable
              caption={t('m.team.pending')}
              columns={inviteColumns}
              rows={invites.data?.data}
              rowKey={(i) => i.id}
              loading={invites.isLoading}
              error={invites.error}
              empty={<p className="text-sm text-muted">{t('m.team.noInvites')}</p>}
            />
          </div>
        </Panel>
      )}

      <Panel title={t('m.team.roles')} description={t('m.team.rolesBody')}>
        <ul className="grid gap-3 md:grid-cols-2">
          {(roles.data?.data ?? []).map((r) => (
            <li key={r.role} className="rounded-xl border border-border p-4">
              <p className="flex items-center gap-2 font-semibold">
                <ShieldCheck className="h-4 w-4 text-primary" aria-hidden />
                {t(`m.role.${r.role}` as MessageKey)}
                {merchant.role === r.role && <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">{t('m.team.yourRole')}</span>}
              </p>
              <p className="mt-1 text-sm text-muted">{t(`m.roleDesc.${r.role}` as MessageKey)}</p>
              <ul className="mt-3 flex flex-wrap gap-1.5" aria-label={t('m.team.permissionsOf', { role: t(`m.role.${r.role}` as MessageKey) })}>
                {r.permissions.map((p) => (
                  <li key={p} className="rounded-md bg-surface-2 px-2 py-0.5 text-xs">
                    {t(`m.perm.${p}` as MessageKey)}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      </Panel>

      {can('audit:read') && (
        <Panel title={t('m.team.audit')} description={t('m.team.auditBody')}>
          <DataTable
            caption={t('m.team.audit')}
            columns={auditColumns}
            rows={audit.rows}
            rowKey={(a) => a.id}
            loading={audit.loading}
            error={audit.error}
            onRetry={() => void audit.reload()}
            empty={<EmptyState icon={History} title={t('m.team.auditEmpty')} body={t('m.team.auditEmptyBody')} />}
          />
          <LoadMore hasMore={audit.hasMore} loading={audit.loading} onMore={() => void audit.more()} shown={audit.rows?.length ?? 0} />
        </Panel>
      )}

      <ConfirmDialog
        open={removing !== null}
        tone="danger"
        title={t('m.team.removeTitle', { name: removing?.displayName ?? '' })}
        description={t('m.team.removeBody')}
        confirmLabel={t('m.team.remove')}
        cancelLabel={t('m.common.cancel')}
        onCancel={() => setRemoving(null)}
        onConfirm={async () => {
          const target = removing;
          setRemoving(null);
          if (target) await act(`remove-${target.userId}`, () => merchantApi.removeMember(id, target.userId), t('m.team.removed', { name: target.displayName }));
        }}
      />
      <ConfirmDialog
        open={leaving}
        tone="danger"
        title={t('m.team.leaveTitle', { name: merchant.displayName })}
        description={t('m.team.leaveBody')}
        confirmLabel={t('m.team.leave')}
        cancelLabel={t('m.common.cancel')}
        onCancel={() => setLeaving(false)}
        onConfirm={async () => {
          setLeaving(false);
          const me = members.data?.data.find((m) => m.isYou);
          if (!me) return;
          try {
            await merchantApi.removeMember(id, me.userId);
            const next = businesses.find((b) => b.id !== id);
            if (next) switchTo(next.id);
            await refresh();
            router.push(next ? '/m' : '/m/onboard');
          } catch (e) {
            setError(errorText(e));
          }
        }}
      />
    </PortalPage>
  );
}
