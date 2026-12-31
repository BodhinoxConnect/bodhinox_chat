'use client';

// Stage 5 (5E): Settings › Inbox › Automatic assignment. The mode (off, an even
// spread over online agents, or the routing rules, the default) and, while
// ROUTING_WORKLOAD_ENABLED is on (ie-c), who gets the next chat (in turn, or the
// fewest open chats) are saved through PUT /api/inbox/settings; each agent's limit on open conversations through
// PUT /api/account/members/:userId/capacity. v3.0-d: whether an assignee becomes the owner of a contact
// without one, while CONTACT_OWNER_AUTO_ENABLED is on. A03 (233): whether new chats go to the contact's owner first, while
// INBOX_TEAM_TOOLS_ENABLED is on. Every member reads the mode; admins
// and owners change both (the routes check the role again).
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { useAreaAccess } from '@/hooks/use-area';
import { authFetch } from '@/lib/auth/client';
import type { AccountRole } from '@/lib/auth/roles';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import {
  AUTO_ASSIGN_METHODS, AUTO_ASSIGN_MODES, OTHER_CARD_INBOX_KEYS, type AccountMember, type AutoAssignMethod, type AutoAssignMode, type InboxBehaviourSettings,
} from '@/types';
import { cn } from '@/lib/utils';
import { useSettingsDraft } from '../settings-draft';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsRow } from '../settings-row';
import { saveInboxSetting } from './save-inbox-setting';

/**
 * The PUT body that changes one Stage 5 setting: the loaded core settings
 * (the route requires them) with every other Stage 5 setting left out, so the
 * stored values of the pause, assignment, visibility and working hours cards are kept.
 */
export function behaviourBody<K extends keyof InboxBehaviourSettings>(
  settings: WorkspaceInboxSettings,
  key: K,
  value: InboxBehaviourSettings[K],
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...settings };
  for (const other of OTHER_CARD_INBOX_KEYS) delete body[other];
  body[key] = value;
  return body;
}

/** Saves one Stage 5 setting; resolves the stored settings or throws with the server's message. */
export async function saveBehaviour<K extends keyof InboxBehaviourSettings>(
  settings: WorkspaceInboxSettings,
  key: K,
  value: InboxBehaviourSettings[K],
): Promise<WorkspaceInboxSettings> {
  const res = await authFetch('/api/inbox/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(behaviourBody(settings, key, value)),
  });
  const json = (await res.json().catch(() => ({}))) as { settings?: WorkspaceInboxSettings; error?: unknown };
  if (!res.ok || !json.settings) throw new Error(typeof json.error === 'string' ? json.error : '');
  return json.settings;
}

/** '' is no limit; otherwise a whole number from 1 to 1000, else undefined (invalid). */
export function parseCapacityField(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return n >= 1 && n <= 1000 ? n : undefined;
}

/** ie-c: who gets the next chat. Nothing while the server reports the switch off, or while assignment is off. */
export function AssignmentMethodGroup({ settings, available, disabled, onChange }: {
  settings: WorkspaceInboxSettings; available: boolean; disabled: boolean; onChange: (method: AutoAssignMethod) => void;
}) {
  const t = useTranslations('inboxSettings.assignment');
  if (!available || settings.auto_assign_mode === 'off') return null;
  return (
    <SettingsGroup title={t('methodTitle')} footer={t('methodHelp')}>
      <RadioGroup
        className="gap-0"
        value={settings.auto_assign_method}
        onValueChange={(value) => onChange(value as AutoAssignMethod)}
        disabled={disabled}
        aria-label={t('methodTitle')}
      >
        {AUTO_ASSIGN_METHODS.map((method) => (
          <Label key={method} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 cursor-pointer items-center gap-3 px-4 py-3 text-sm font-normal has-disabled:cursor-default')}>
            <span className="min-w-0 flex-1">{t(`method_${method}`)}</span>
            <RadioGroupItem value={method} />
          </Label>
        ))}
      </RadioGroup>
    </SettingsGroup>
  );
}

/** v3.0-d: the assignee becomes the contact's owner. Nothing while the server reports the switch off. */
export function ContactOwnerGroup({ settings, available, disabled, onChange }: {
  settings: WorkspaceInboxSettings; available: boolean; disabled: boolean; onChange: (on: boolean) => void;
}) {
  const t = useTranslations('inboxSettings.assignment');
  if (!available) return null;
  return (
    <SettingsGroup>
      <SettingsRow label={t('ownerAuto')} hint={t('ownerAutoHint')} htmlFor="auto-contact-owner">
        <Switch id="auto-contact-owner" checked={settings.auto_contact_owner} disabled={disabled} onCheckedChange={onChange} />
      </SettingsRow>
    </SettingsGroup>
  );
}

/** A03 (233): new chats go to the contact's owner before the other rules. Nothing while the server reports the switch off. */
export function RouteToOwnerGroup({ on, available, disabled, onChange }: { on: boolean; available: boolean; disabled: boolean; onChange: (on: boolean) => void }) {
  const t = useTranslations('inboxSettings.assignment');
  if (!available) return null;
  return (
    <SettingsGroup footer={t('routeToOwnerHint')}>
      <SettingsRow label={t('routeToOwner')} htmlFor="route-to-contact-owner">
        <Switch id="route-to-contact-owner" checked={on} disabled={disabled} onCheckedChange={onChange} />
      </SettingsRow>
    </SettingsGroup>
  );
}

interface CapacityRow {
  member: AccountMember;
  max: number | null;
  open: number;
  draft: string;
}

/** The members whose chat limit this member may set. Only the owner limits one whose custom role is based on admin, as with an admin. */
export const limitable = (members: AccountMember[], actor: AccountRole | null) =>
  members.filter((m) => m.role !== 'viewer' && (actor === 'owner' || m.custom_role?.base_role !== 'admin'));

export function AssignmentModeCard({ canEdit }: { canEdit: boolean }) {
  // v3.2-a: each member's chat limit is workspace administration, which no custom role has.
  const { limited } = useAreaAccess();
  const canEditLimits = canEdit && !limited;
  const { accountRole } = useAuth();
  const t = useTranslations('inboxSettings.assignment');
  const [settings, setSettings] = useState<WorkspaceInboxSettings | null>(null);
  const [methodAvailable, setMethodAvailable] = useState(false);
  const [ownerAvailable, setOwnerAvailable] = useState(false);
  const [teamTools, setTeamTools] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rows, setRows] = useState<CapacityRow[]>([]);

  useEffect(() => {
    let live = true;
    authFetch('/api/inbox/settings', { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
      .then((json: { settings: WorkspaceInboxSettings; workload_routing_available?: boolean; contact_owner_auto_available?: boolean; team_tools_available?: boolean }) => {
        if (!live) return;
        setSettings(json.settings);
        setMethodAvailable(json.workload_routing_available === true);
        setOwnerAvailable(json.contact_owner_auto_available === true);
        setTeamTools(json.team_tools_available === true);
      })
      .catch(() => { if (live) setLoadFailed(true); });
    return () => { live = false; };
  }, []);

  // Capacities are admin-only reads; members who can receive conversations only.
  useEffect(() => {
    if (!canEditLimits) return;
    let live = true;
    (async () => {
      try {
        const res = await authFetch('/api/account/members', { cache: 'no-store' });
        if (!res.ok) return;
        const { members } = (await res.json()) as { members: AccountMember[] };
        const assignable = limitable(members, accountRole);
        const loaded = await Promise.all(assignable.map(async (member) => {
          const r = await authFetch(`/api/account/members/${encodeURIComponent(member.user_id)}/capacity`, { cache: 'no-store' });
          const body = r.ok ? ((await r.json()) as { capacity: { max_open_conversations: number | null; open_conversations: number } }) : null;
          const max = body?.capacity.max_open_conversations ?? null;
          return { member, max, open: body?.capacity.open_conversations ?? 0, draft: max === null ? '' : String(max) };
        }));
        if (live) setRows(loaded);
      } catch {
        // The capacity list is optional; the mode still saves without it.
      }
    })();
    return () => { live = false; };
  }, [canEditLimits, accountRole]);

  const change = async <K extends 'auto_assign_mode' | 'auto_assign_method' | 'auto_contact_owner'>(key: K, value: InboxBehaviourSettings[K]) => {
    if (!settings || value === settings[key]) return;
    setSaving(true);
    try {
      setSettings(await saveBehaviour(settings, key, value));
      toast.success(t('saved'));
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  // Saved with the settings read again, so an older page never undoes a newer choice. The switch keeps the focus: it is not disabled meanwhile.
  const routeToOwner = async (on: boolean) => {
    if (saving) return;
    setSaving(true);
    try {
      setSettings(await saveInboxSetting(() => ({ route_to_contact_owner: on })));
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const isChanged = (row: CapacityRow) => row.draft.trim() !== (row.max === null ? '' : String(row.max));
  const changedRows = rows.filter(isChanged);
  /** Saves every changed limit; one that is not a number, or that the server refuses, stays unsaved. */
  const saveCapacities = async () => {
    if (changedRows.some((row) => parseCapacityField(row.draft) === undefined)) {
      toast.error(t('capacityHelp'));
      return;
    }
    setSaving(true);
    try {
      for (const row of changedRows) {
        const res = await authFetch(`/api/account/members/${encodeURIComponent(row.member.user_id)}/capacity`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ max_open_conversations: parseCapacityField(row.draft) }),
        });
        if (!res.ok) throw new Error();
        const { capacity } = (await res.json()) as { capacity: { max_open_conversations: number | null; open_conversations: number } };
        const max = capacity.max_open_conversations;
        setRows((prev) => prev.map((r) => (r.member.user_id === row.member.user_id
          ? { ...r, max, open: capacity.open_conversations, draft: max === null ? '' : String(max) }
          : r)));
      }
      toast.success(t('saved'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };
  useSettingsDraft('assignment:capacity', {
    dirty: changedRows.length > 0, saving, save: saveCapacities,
    discard: () => setRows((prev) => prev.map((r) => ({ ...r, draft: r.max === null ? '' : String(r.max) }))),
  });

  return (
    <div className="space-y-6">
      <SettingsGroup title={t('title')} footer={t('description')}>
        {loadFailed ? (
          <div className={cn(SETTINGS_ROW_HAIRLINE, 'px-4 py-3')}><p className="text-destructive text-xs" role="alert">{t('loadFailed')}</p></div>
        ) : !settings ? (
          <div className={cn(SETTINGS_ROW_HAIRLINE, 'space-y-2 px-4 py-3')} role="status" aria-busy="true">
            <div className="h-5 w-2/3 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            <div className="h-5 w-1/2 animate-pulse rounded bg-muted motion-reduce:animate-none" />
          </div>
        ) : (
          <RadioGroup
            className="gap-0"
            value={settings.auto_assign_mode}
            onValueChange={(value) => void change('auto_assign_mode', value as AutoAssignMode)}
            disabled={!canEdit || saving}
            aria-label={t('title')}
          >
            {AUTO_ASSIGN_MODES.map((mode) => (
              <Label key={mode} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 cursor-pointer items-center gap-3 px-4 py-3 text-sm font-normal has-disabled:cursor-default')}>
                <span className="min-w-0 flex-1">{t(mode)}</span>
                <RadioGroupItem value={mode} />
              </Label>
            ))}
          </RadioGroup>
        )}
      </SettingsGroup>
      {settings && (
        <AssignmentMethodGroup settings={settings} available={methodAvailable} disabled={!canEdit || saving}
          onChange={(method) => void change('auto_assign_method', method)} />
      )}
      {settings && (
        <ContactOwnerGroup settings={settings} available={ownerAvailable} disabled={!canEdit || saving}
          onChange={(on) => void change('auto_contact_owner', on)} />
      )}
      {settings && (
        <RouteToOwnerGroup on={settings.route_to_contact_owner === true} available={teamTools} disabled={!canEdit}
          onChange={(on) => void routeToOwner(on)} />
      )}
      {settings && canEditLimits && rows.length > 0 && (
        <SettingsGroup title={t('capacity')} footer={t('capacityHelp')}>
          {rows.map((row) => {
            const id = `capacity-${row.member.user_id}`;
            return (
              <SettingsRow
                key={row.member.user_id}
                htmlFor={id}
                label={<span className="block truncate">{row.member.full_name || row.member.email || row.member.user_id}</span>}
                hint={t('openNow', { count: row.open })}
              >
                <Input
                  id={id}
                  inputMode="numeric"
                  className="h-11 sm:h-9 sm:max-w-24"
                  placeholder={t('noLimit')}
                  value={row.draft}
                  disabled={saving}
                  aria-invalid={parseCapacityField(row.draft) === undefined}
                  onChange={(event) => {
                    const draft = event.target.value;
                    setRows((prev) => prev.map((r) => (r.member.user_id === row.member.user_id ? { ...r, draft } : r)));
                  }}
                />
              </SettingsRow>
            );
          })}
        </SettingsGroup>
      )}
    </div>
  );
}
