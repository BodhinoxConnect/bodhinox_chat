'use client';

/**
 * Settings › Workspace › Roles (v3.2-b), for owners and full admins while custom roles are on: the four built-in roles,
 * the workspace's own ones and the full table (GET /api/account/roles, /api/account/permissions).
 */
import { useCallback, useEffect, useState } from 'react';
import { ChevronRight, Copy, Pencil, Plus, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { useAuth } from '@/hooks/use-auth';
import { authFetch } from '@/lib/auth/client';
import type { AccountRole } from '@/lib/auth/roles';
import { SettingsPanelHead } from '../settings-panel-head';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsLoading, SettingsMoreMenu } from '../settings-row';
import { ROLE_META } from '../role-meta';
import { RolesTable, usePermissions } from './permissions-matrix';
import { RoleEditor } from './role-editor';
import { sendRole, type RoleDraft, type RolesAnswer, type RoleView } from './role-model';

const BUILT_IN: readonly AccountRole[] = ['owner', 'admin', 'agent', 'viewer'];
const NEW_ID = 'roles-new';
const rowId = (id: string) => `role-${id}`;
/** After a window has closed: the page behind it takes the keyboard again. */
const focusSoon = (id: string) => window.setTimeout(() => document.getElementById(id)?.focus(), 50);

interface Editing { start: RoleDraft; role?: RoleView; from: string }

export function RolesSection() {
  const t = useTranslations('Settings.customRoles');
  const tRoles = useTranslations('Settings.roles');
  const tSections = useTranslations('Settings.sections');
  const { accountRole } = useAuth();
  const confirm = useConfirm();
  const permissions = usePermissions(true);
  const [answer, setAnswer] = useState<RolesAnswer | null>(null);
  const [failed, setFailed] = useState(false);
  /** Members with each built-in role; null while unknown. */
  const [counts, setCounts] = useState<Partial<Record<AccountRole, number>> | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [res, people] = await Promise.all([
        authFetch('/api/account/roles', { cache: 'no-store' }),
        authFetch('/api/account/members', { cache: 'no-store' }).catch(() => null),
      ]);
      if (!res.ok) throw new Error();
      setAnswer((await res.json()) as RolesAnswer);
      setFailed(false);
      const list = people?.ok ? ((await people.json().catch(() => null)) as { members?: { role: AccountRole; custom_role?: unknown }[] } | null)?.members : null;
      setCounts(list ? Object.fromEntries(BUILT_IN.map((role) => [role, list.filter((m) => m.role === role && !m.custom_role).length])) : null);
    } catch {
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const head = (action?: React.ReactNode) => <SettingsPanelHead title={tSections('roles')} description={t('description')} note action={action} />;
  if ((failed && !answer) || (permissions.loadFailed && !permissions.view)) return (
    <section>{head()}<SettingsGroup><SettingsBlock>
      <InlineError message={t('loadFailed')} onRetry={() => { void load(); void permissions.load(); }} />
    </SettingsBlock></SettingsGroup></section>
  );
  const { view } = permissions;
  if (!answer || !view) return <section>{head()}<SettingsLoading rows={5} /></section>;

  const { roles, limit, templates } = answer;
  const full = roles.length >= limit;
  const billing = templates.find((template) => template.key === 'billing_admin' && template.can_create);
  const people = (count: number) => t('members', { count });

  const copy = (role: RoleView) => setEditing({
    start: { ...role, name: t('copyName', { name: [...role.name].slice(0, 40).join('') }) }, from: rowId(role.id),
  });
  const remove = async (role: RoleView) => {
    if (!(await confirm({ title: t('deleteTitle', { name: role.name }), body: t('deleteBody'), confirmLabel: t('delete'), destructive: true })))
      return void focusSoon(rowId(role.id));
    setBusy(true);
    const result = await sendRole(() => authFetch(`/api/account/roles/${role.id}`, { method: 'DELETE' }));
    setBusy(false);
    if (result.ok) {
      toast.success(t('deleted', { name: role.name }));
      setAnswer((current) => current && { ...current, roles: current.roles.filter((x) => x.id !== role.id) });
      focusSoon(NEW_ID);
      return;
    }
    toast.error(t(`errors.${result.code}`, { limit }));
    void load();
    focusSoon(rowId(role.id));
  };

  return (
    <section data-support-area="settings.roles">
      {head(
        <Button id={NEW_ID} className="min-h-11 sm:min-h-9" disabled={busy || full}
          onClick={() => setEditing({ start: { name: '', base_role: 'agent', access: {}, restricted: [] }, from: NEW_ID })}>
          <Plus className="size-4" aria-hidden /> {t('new')}
        </Button>,
      )}
      <div className="space-y-8">
        <SettingsGroup title={t('builtIn')}>
          <ul>
            {BUILT_IN.map((role) => {
              const Icon = ROLE_META[role].icon;
              return (
                <li key={role} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-3 px-4 py-2.5`}>
                  <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground">{tRoles(role)}</span>
                    <span className="block text-xs text-muted-foreground">{tRoles(`${role}Hint`)}</span>
                  </span>
                  {counts ? <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{people(counts[role] ?? 0)}</span> : null}
                </li>
              );
            })}
          </ul>
        </SettingsGroup>

        <SettingsGroup title={t('custom')} footer={full ? t('errors.role_limit', { limit }) : undefined}
          action={billing ? (
            <Button id="roles-billing" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy || full}
              onClick={() => setEditing({
                start: { name: t('billingAdmin'), base_role: billing.base_role, access: billing.access, restricted: billing.restricted }, from: 'roles-billing',
              })}>
              <Plus className="size-3.5" aria-hidden /> {t('billingAdmin')}
            </Button>
          ) : undefined}>
          {roles.length === 0 ? <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock> : (
            <ul>
              {roles.map((role) => {
                const text = (
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-medium text-foreground [overflow-wrap:anywhere]">{role.name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {t('basedOn', { role: tRoles(role.base_role) })} · {people(role.members)}
                      {role.can_edit ? null : ` · ${t('ownerOnly')}`}
                    </span>
                  </span>
                );
                return (
                  <li key={role.id} className={`${SETTINGS_ROW_HAIRLINE} flex min-h-11 items-center gap-1 pe-2`}>
                    {role.can_edit ? (
                      <>
                        <button type="button" id={rowId(role.id)} disabled={busy}
                          onClick={() => setEditing({ start: role, role, from: rowId(role.id) })}
                          className="flex min-h-11 min-w-0 flex-1 items-center gap-3 px-4 py-2.5 text-start outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 disabled:opacity-60">
                          {text}
                          <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground/60 rtl:-scale-x-100" />
                        </button>
                        <SettingsMoreMenu label={t('actions', { name: role.name })} actions={[
                          { label: t('edit'), icon: Pencil, disabled: busy, onSelect: () => setEditing({ start: role, role, from: rowId(role.id) }) },
                          { label: t('copy'), icon: Copy, disabled: busy || full, onSelect: () => copy(role) },
                          // The reason is part of the item, so it is read out with it.
                          { label: role.members ? t('deleteInUse', { count: role.members }) : t('delete'), icon: Trash2, destructive: true,
                            disabled: busy || role.members > 0, onSelect: () => void remove(role) },
                        ]} />
                      </>
                    ) : <div className="flex min-h-11 min-w-0 flex-1 items-center px-4 py-2.5">{text}</div>}
                  </li>
                );
              })}
            </ul>
          )}
        </SettingsGroup>

        <RolesTable view={view} permissions={permissions} roles={roles} />
      </div>

      {editing ? (
        <RoleEditor start={editing.start} role={editing.role} view={view} limit={limit} isOwner={accountRole === 'owner'}
          onStale={() => void load()}
          onClose={() => { setEditing(null); focusSoon(editing.from); }}
          onSaved={(saved) => {
            setAnswer((current) => current && { ...current,
              roles: [...current.roles.filter((x) => x.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name)) });
            setEditing(null);
            focusSoon(rowId(saved.id));
          }} />
      ) : null}
    </section>
  );
}
