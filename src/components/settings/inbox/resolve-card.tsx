'use client';

// Settings › Inbox (v3.0-a): what follows when a member resolves a chat: it goes back to the bot
// (resolve_handback_enabled), and an AI summary note is written (resolve_summary_enabled), both through
// PUT /api/inbox/settings. Each row shows only while its switch is on at the server (resolve_handback_available,
// resolve_summary_available); with neither, nothing renders. Every member can read it; only admins and owners save.
// A change saves at once: it re-reads the stored settings and sends only the changed one, so it never reverts another
// card's edit.
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Switch } from '@/components/ui/switch';
import { authFetch } from '@/lib/auth/client';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { OTHER_CARD_INBOX_KEYS } from '@/types';
import { SettingsGroup, SettingsRow } from '../settings-row';

type ResolveSettings = Pick<WorkspaceInboxSettings, 'resolve_handback_enabled' | 'resolve_summary_enabled'>;
type Answer = { settings: WorkspaceInboxSettings; resolve_handback_available?: boolean; resolve_summary_available?: boolean };

async function readSettings(): Promise<Answer> {
  const res = await authFetch('/api/inbox/settings', { cache: 'no-store' });
  if (!res.ok) throw new Error('load failed');
  return (await res.json()) as Answer;
}

/** The PUT body: the stored settings without the inbox behaviour settings (kept as stored), plus the changed one. */
export function resolveBody(stored: WorkspaceInboxSettings, patch: Partial<ResolveSettings>): Record<string, unknown> {
  const body: Record<string, unknown> = { ...stored };
  for (const key of OTHER_CARD_INBOX_KEYS) delete body[key];
  return { ...body, ...patch };
}

export interface ResolveCardState {
  handback: boolean | null;
  summary: boolean | null;
}

/** The card itself; null for a setting whose switch is off at the server. */
export function ResolveCardView({ state, canEdit, saving, onChange }: {
  state: ResolveCardState;
  canEdit: boolean;
  saving: boolean;
  onChange: (patch: Partial<ResolveSettings>) => void;
}) {
  const t = useTranslations('InboxResolve.settings');
  const tCommon = useTranslations('inboxSettings');
  if (state.handback === null && state.summary === null) return null;
  return (
    <div id="after-resolve" className="scroll-mt-4" data-support-area="settings.inbox.after-resolve">
      <SettingsGroup title={t('title')} footer={canEdit ? undefined : tCommon('readOnly')}>
        {state.handback !== null && (
          <SettingsRow label={t('handback')} hint={t('handbackHint')} htmlFor="resolve-handback">
            <Switch id="resolve-handback" checked={state.handback} disabled={!canEdit || saving}
              onCheckedChange={(on) => onChange({ resolve_handback_enabled: on })} />
          </SettingsRow>
        )}
        {state.summary !== null && (
          <SettingsRow label={t('summary')} hint={t('summaryHint')} htmlFor="resolve-summary">
            <Switch id="resolve-summary" checked={state.summary} disabled={!canEdit || saving}
              onCheckedChange={(on) => onChange({ resolve_summary_enabled: on })} />
          </SettingsRow>
        )}
      </SettingsGroup>
    </div>
  );
}

const stateOf = (answer: Answer): ResolveCardState => ({
  handback: answer.resolve_handback_available === true ? answer.settings.resolve_handback_enabled !== false : null,
  summary: answer.resolve_summary_available === true ? answer.settings.resolve_summary_enabled === true : null,
});

export function ResolveCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('InboxResolve.settings');
  const tCommon = useTranslations('inboxSettings');
  const [state, setState] = useState<ResolveCardState>({ handback: null, summary: null });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    readSettings()
      .then((answer) => { if (live) setState(stateOf(answer)); })
      // Whether the features are on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const save = async (patch: Partial<ResolveSettings>) => {
    if (!canEdit) return;
    setSaving(true);
    try {
      const { settings: stored } = await readSettings();
      const res = await authFetch('/api/inbox/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(resolveBody(stored, patch)),
      });
      if (!res.ok) throw new Error('save failed');
      setState(stateOf((await res.json()) as Answer));
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  return <ResolveCardView state={state} canEdit={canEdit} saving={saving} onChange={(patch) => void save(patch)} />;
}
