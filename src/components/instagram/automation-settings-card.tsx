'use client';

// Instagram › Comments: one account's automation settings, grouped lists inside the account's section.
//   - Ignore replies under comments (igp-a): one switch, shown while INSTAGRAM_IGNORE_THREAD_REPLIES_ENABLED is on.
//   - Sending limits (igp-b): four optional numbers and a Save button, shown while INSTAGRAM_OWNER_LIMITS_ENABLED is on.
//   - Hide comments automatically (igp-e): auto-hide-settings.tsx, shown while INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED is on.
//   - Fewest public reply wordings (v3.3-a): one choice from 1 to 5, shown while IG_PUBLIC_REPLY_V2_ENABLED is on.
// The route sends only the parts that are on. Members see them read-only.

import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { AutoHideSettings, type AutoHideView } from '@/components/instagram/auto-hide-settings';
import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Button } from '@/components/ui/button';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { PageLoading } from '@/components/ui/page-loading';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { IG_TRIGGER_LIMITS } from '@/lib/flows/types';
import { OWNER_LIMIT_KEYS, OWNER_LIMIT_RANGES, type OwnerLimitKey, type OwnerLimits } from '@/lib/instagram/owner-limits';

export interface AutomationSettings {
  ignoreThreadReplies?: boolean;
  ownerLimits?: OwnerLimits;
  usage?: { dmsLastHour: number; publicRepliesLastHour: number };
  autoHide?: AutoHideView;
  publicReplyMinWordings?: number;
}

/** What the limit fields hold: text as typed, empty for no limit. */
export type LimitDraft = Record<OwnerLimitKey, string>;

const settingsUrl = (accountId: string) => `/api/instagram/accounts/${accountId}/settings`;

/** Shows the new value at once, saves it, and puts the old one back when the save fails. Returns whether it was saved. */
export async function saveIgnoreReplies(accountId: string, next: boolean, show: (value: AutomationSettings) => void): Promise<boolean> {
  show({ ignoreThreadReplies: next });
  try {
    const { ok, json } = await instagramCall(settingsUrl(accountId), jsonInit('PATCH', { ignore_thread_replies: next }));
    if (!ok) throw new Error('save');
    show((json as unknown as { settings: AutomationSettings }).settings);
    return true;
  } catch {
    show({ ignoreThreadReplies: !next });
    return false;
  }
}

/** One flip of the switch: save, then say how it went. `setSaving(false)` always runs, so the switch never stays disabled. */
export async function toggleIgnoreReplies(accountId: string, next: boolean, ui: {
  show: (value: AutomationSettings) => void;
  setSaving: (saving: boolean) => void;
  savedText: string;
  failedText: string;
}): Promise<void> {
  ui.setSaving(true);
  try {
    if (await saveIgnoreReplies(accountId, next, ui.show)) toast.success(ui.savedText);
    else toast.error(ui.failedText);
  } finally {
    ui.setSaving(false);
  }
}

/** The switches themselves, once loaded. */
export function AutomationSettingsList({ accountId, settings, disabled, onToggle }: {
  accountId: string;
  settings: AutomationSettings;
  disabled: boolean;
  onToggle: (next: boolean) => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const id = `ignore-replies-${accountId}`;
  return (
    <GroupedList header={t('title')}>
      <div className="space-y-1 px-4 py-2 text-sm">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <Label htmlFor={id} className="font-normal">{t('ignoreReplies')}</Label>
          <Switch id={id} aria-describedby={`${id}-help`} checked={settings.ignoreThreadReplies === true} disabled={disabled} onCheckedChange={onToggle} />
        </div>
        <p id={`${id}-help`} className="text-muted-foreground text-xs">{t('ignoreRepliesHelp')}</p>
      </div>
    </GroupedList>
  );
}

const LIMIT_FIELDS: Record<OwnerLimitKey, string> = {
  dmHourlyLimit: 'dm_hourly_limit',
  publicReplyHourlyLimit: 'public_reply_hourly_limit',
  publicReplyPostLimit: 'public_reply_post_limit',
  publicReplyEveryN: 'public_reply_every_n',
};

export const limitDraft = (limits: OwnerLimits): LimitDraft =>
  Object.fromEntries(OWNER_LIMIT_KEYS.map((key) => [key, limits[key] === null ? '' : String(limits[key])])) as LimitDraft;

/** The PATCH body with only the changed limits (empty = null = no limit), and the fields that are not a whole number in range. */
export function limitChanges(saved: OwnerLimits, draft: LimitDraft): { body: Record<string, number | null>; invalid: OwnerLimitKey[] } {
  const body: Record<string, number | null> = {};
  const invalid: OwnerLimitKey[] = [];
  for (const key of OWNER_LIMIT_KEYS) {
    const text = draft[key].trim();
    const value = text === '' ? null : /^\d{1,6}$/.test(text) ? Number(text) : NaN;
    const [lowest, highest] = OWNER_LIMIT_RANGES[key];
    if (value !== null && !(value >= lowest && value <= highest)) invalid.push(key);
    else if (value !== saved[key]) body[LIMIT_FIELDS[key]] = value;
  }
  return { body, invalid };
}

/** Saves the changed limits; the saved settings, or null when it was refused or the network failed. */
export async function saveLimits(accountId: string, body: Record<string, number | null>): Promise<AutomationSettings | null> {
  try {
    const { ok, json } = await instagramCall(settingsUrl(accountId), jsonInit('PATCH', body));
    return ok ? (json as unknown as { settings: AutomationSettings }).settings : null;
  } catch {
    return null;
  }
}

/** The sending limits (igp-b), once loaded. */
export function SendingLimitsList({ accountId, draft, usage, invalid, canEdit, saving, changed, onChange, onSave }: {
  accountId: string;
  draft: LimitDraft;
  usage?: AutomationSettings['usage'];
  invalid: readonly OwnerLimitKey[];
  canEdit: boolean;
  saving: boolean;
  changed: boolean;
  onChange: (key: OwnerLimitKey, value: string) => void;
  onSave: () => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const rows: { key: OwnerLimitKey; label: string; sent?: number; help?: string }[] = [
    { key: 'dmHourlyLimit', label: t('dmHourlyLimit'), sent: usage?.dmsLastHour, help: t('dmHourlyLimitHelp') },
    { key: 'publicReplyHourlyLimit', label: t('publicHourlyLimit'), sent: usage?.publicRepliesLastHour },
    { key: 'publicReplyPostLimit', label: t('publicPostLimit') },
    { key: 'publicReplyEveryN', label: t('publicEveryN') },
  ];
  const submit = (event: FormEvent) => { event.preventDefault(); onSave(); };
  return (
    <form onSubmit={submit} noValidate>
      <GroupedList header={t('limitsTitle')} footer={t('publicLimitsHelp')}>
        {rows.map(({ key, label, sent, help }) => {
          const id = `${key}-${accountId}`;
          const wrong = invalid.includes(key);
          const [min, max] = OWNER_LIMIT_RANGES[key];
          return (
            <div key={key} className="border-separator space-y-1 border-b px-4 py-2 text-sm last:border-b-0">
              <div className="flex min-h-11 items-center justify-between gap-3">
                <Label htmlFor={id} className="font-normal">{label}</Label>
                <Input id={id} inputMode="numeric" autoComplete="off" className="w-32 shrink-0 text-end" placeholder={t('noLimit')}
                  value={draft[key]} disabled={!canEdit || saving} aria-invalid={wrong} aria-describedby={`${id}-help`}
                  onChange={(event) => onChange(key, event.target.value)} />
              </div>
              <div id={`${id}-help`} className="text-muted-foreground space-y-0.5 text-xs">
                {wrong && <p role="alert" className="text-destructive">{t('invalidLimit', { min, max })}</p>}
                {sent !== undefined && <p>{t('sentLastHour', { count: sent })}</p>}
                {help && <p>{help}</p>}
              </div>
            </div>
          );
        })}
        {canEdit && (
          <div className="flex justify-end px-4 py-2">
            <Button type="submit" size="sm" disabled={saving || !changed}>{t('saveLimits')}</Button>
          </div>
        )}
      </GroupedList>
    </form>
  );
}

function SendingLimits({ accountId, limits, usage, canEdit, onSaved }: {
  accountId: string; limits: OwnerLimits; usage?: AutomationSettings['usage']; canEdit: boolean; onSaved: (settings: AutomationSettings) => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const [draft, setDraft] = useState(() => limitDraft(limits));
  const [showInvalid, setShowInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const { body, invalid } = limitChanges(limits, draft);
  const save = async () => {
    setShowInvalid(invalid.length > 0);
    if (saving || invalid.length || !Object.keys(body).length) return;
    setSaving(true);
    const saved = await saveLimits(accountId, body);
    setSaving(false);
    if (!saved?.ownerLimits) { toast.error(t('saveFailed')); return; }
    setDraft(limitDraft(saved.ownerLimits));
    onSaved(saved);
    toast.success(t('limitsSaved'));
  };
  return (
    <SendingLimitsList accountId={accountId} draft={draft} usage={usage} invalid={showInvalid ? invalid : []} canEdit={canEdit} saving={saving}
      changed={invalid.length > 0 || Object.keys(body).length > 0}
      onChange={(key, value) => setDraft((current) => ({ ...current, [key]: value }))} onSave={() => void save()} />
  );
}

/** v3.3-a: how many different public replies an automation of this account needs to be set live. Saved at once, like the switch above. */
export function MinWordings({ accountId, value, canEdit, onSaved }: {
  accountId: string; value: number; canEdit: boolean; onSaved: (settings: AutomationSettings) => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const [pending, setPending] = useState<number | null>(null);
  const id = `min-wordings-${accountId}`;
  const save = async (next: number) => {
    if (pending !== null || next === value) return;
    setPending(next);
    const saved = await saveLimits(accountId, { public_reply_min_wordings: next });
    setPending(null);
    if (saved?.publicReplyMinWordings === undefined) { toast.error(t('saveFailed')); return; }
    onSaved(saved);
    toast.success(t('saved'));
  };
  return (
    <GroupedList header={t('wordingsTitle')}>
      <div className="space-y-1 px-4 py-2 text-sm">
        <div className="flex min-h-11 items-center justify-between gap-3">
          <Label htmlFor={id} className="font-normal">{t('minWordings')}</Label>
          <Select value={String(pending ?? value)} disabled={!canEdit} onValueChange={(next) => { if (next) void save(Number(next)); }}>
            <SelectTrigger id={id} aria-describedby={`${id}-help`} aria-busy={pending !== null} className="w-20 shrink-0"><SelectValue /></SelectTrigger>
            <SelectContent>
              {Array.from({ length: IG_TRIGGER_LIMITS.publicRepliesV2 }, (_, i) => <SelectItem key={i} value={String(i + 1)}>{i + 1}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <p id={`${id}-help`} className="text-muted-foreground text-xs">{t('minWordingsHelp')}</p>
      </div>
    </GroupedList>
  );
}

export function AutomationSettingsCard({ accountId, canEdit }: { accountId: string; canEdit: boolean }) {
  const t = useTranslations('Instagram.automationSettings');
  const [settings, setSettings] = useState<AutomationSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const { ok, json } = await instagramCall(settingsUrl(accountId));
      if (!ok) throw new Error('load');
      setSettings((json as unknown as { settings: AutomationSettings }).settings);
    } catch {
      setFailed(true);
    }
  }, [accountId]);

  useEffect(() => { void load(); }, [load]);

  const toggle = async (next: boolean) => {
    if (saving) return;
    await toggleIgnoreReplies(accountId, next, { show: (value) => setSettings((current) => ({ ...current, ...value })), setSaving, savedText: t('saved'), failedText: t('saveFailed') });
  };

  return (
    <div data-support-area="instagram.comments.settings" className="space-y-4">
      {failed ? <InlineError message={t('loadFailed')} onRetry={() => void load()} />
        : !settings ? <PageLoading rows={1} />
          : (
            <>
              {settings.ignoreThreadReplies !== undefined
                && <AutomationSettingsList accountId={accountId} settings={settings} disabled={!canEdit || saving} onToggle={(next) => void toggle(next)} />}
              {settings.ownerLimits && <SendingLimits accountId={accountId} limits={settings.ownerLimits} usage={settings.usage} canEdit={canEdit}
                onSaved={(saved) => setSettings((current) => ({ ...current, ...saved }))} />}
              {settings.publicReplyMinWordings !== undefined && <MinWordings accountId={accountId} value={settings.publicReplyMinWordings} canEdit={canEdit}
                onSaved={(saved) => setSettings((current) => ({ ...current, ...saved }))} />}
              {settings.autoHide && <AutoHideSettings accountId={accountId} autoHide={settings.autoHide} canEdit={canEdit}
                onSaved={(saved) => setSettings((current) => ({ ...current, ...saved }))} />}
            </>
          )}
    </div>
  );
}
