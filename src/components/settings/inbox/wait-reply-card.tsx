'use client';

// Settings › Working hours (A04, 237): one text of the workspace's own to a customer who waits too long for an answer. Nothing
// renders until the server says INBOX_WAIT_REPLY_ENABLED is on (wait_reply_available). Every member can read it; only admins and
// owners change it. The page's Save bar saves it; a refused save keeps what was typed.
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useWorkspaceChannels } from '@/hooks/use-workspace-channels';
import { parseHoldingMessage } from '@/lib/ai/holding-message-rules';
import type { WorkspaceInboxSettings } from '@/lib/inbox/inbox-settings';
import { DEFAULT_WAIT_REPLY, WAIT_REPLY_KEYS, WAIT_REPLY_MAX_CHARS, WAIT_REPLY_MINUTES, WAIT_REPLY_OFFLINE_MINUTES, type WaitReplySettings } from '@/lib/inbox/wait-reply-contract';
import { useSettingsDraft } from '../settings-draft';
import { SettingsBlock, SettingsGroup, SettingsRow, SettingsSwitchRow } from '../settings-row';
import { readInboxSettings, saveInboxSetting } from './save-inbox-setting';

/** What is on the screen: the minutes as typed. */
export type WaitReplyDraft = Omit<WaitReplySettings, 'wait_reply_text' | 'wait_reply_minutes'> & { wait_reply_text: string; wait_reply_minutes: string };
type Field = 'text' | 'minutes';
export type WaitReplyErrors = Partial<Record<Field, 'textMissing' | 'textTooLong' | 'textInvalid' | 'minutesInvalid'>>;

const storedOf = (settings: WorkspaceInboxSettings): WaitReplySettings =>
  Object.fromEntries(WAIT_REPLY_KEYS.map((key) => [key, settings[key] ?? DEFAULT_WAIT_REPLY[key]])) as unknown as WaitReplySettings;
export const waitReplyDraft = (stored: WaitReplySettings): WaitReplyDraft =>
  ({ ...stored, wait_reply_text: stored.wait_reply_text ?? '', wait_reply_minutes: String(stored.wait_reply_minutes ?? '') });

/** What the server would refuse. A text and minutes are needed only while a channel is on. */
export function waitReplyErrors(draft: WaitReplyDraft): WaitReplyErrors {
  const on = draft.wait_reply_whatsapp_enabled || draft.wait_reply_instagram_enabled;
  const text = parseHoldingMessage(draft.wait_reply_text);
  const typed = draft.wait_reply_minutes.trim(), minutes = Number(typed);
  const good = typed ? Number.isInteger(minutes) && minutes >= WAIT_REPLY_MINUTES.min && minutes <= WAIT_REPLY_MINUTES.max : !on;
  return {
    ...(!text.ok ? { text: text.error === 'too_long' ? 'textTooLong' as const : 'textInvalid' as const } : on && !text.value ? { text: 'textMissing' as const } : {}),
    ...(good ? {} : { minutes: 'minutesInvalid' as const }),
  };
}

/** Only what changed, so another admin's change meanwhile stays. */
export function waitReplyPatch(stored: WaitReplySettings, draft: WaitReplyDraft): Partial<WaitReplySettings> {
  const now: WaitReplySettings = { ...draft, wait_reply_text: draft.wait_reply_text.trim() || null, wait_reply_minutes: Number(draft.wait_reply_minutes.trim()) || null };
  return Object.fromEntries(WAIT_REPLY_KEYS.filter((key) => now[key] !== stored[key]).map((key) => [key, now[key]]));
}

/** The server's code as the field and the text it belongs to; anything else is the general text. */
const REFUSED: Record<string, WaitReplyErrors> = { invalid_wait_reply_text: { text: 'textInvalid' }, invalid_wait_reply_minutes: { minutes: 'minutesInvalid' } };

export function WaitReplyCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.waitReply');
  const tCommon = useTranslations('inboxSettings');
  const { data: channels } = useWorkspaceChannels();
  const [stored, setStored] = useState<WaitReplySettings | null>(null);
  const [draft, setDraft] = useState<WaitReplyDraft>(() => waitReplyDraft(DEFAULT_WAIT_REPLY));
  const [suggestion, setSuggestion] = useState('');
  const [saving, setSaving] = useState(false);
  // What a save found, until the member changes something.
  const [refused, setRefused] = useState<WaitReplyErrors>({});
  const textRef = useRef<HTMLTextAreaElement>(null);
  const minutesRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    readInboxSettings()
      .then((answer) => {
        if (!live || answer.wait_reply_available !== true) return;
        const loaded = storedOf(answer.settings);
        setStored(loaded);
        setDraft(waitReplyDraft(loaded));
        setSuggestion(answer.wait_reply_suggestion ?? '');
      })
      // Whether the feature is on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  const change = (patch: Partial<WaitReplyDraft>) => {
    setRefused({});
    setDraft((now) => ({ ...now, ...patch }));
  };
  const refuse = (errors: WaitReplyErrors) => {
    setRefused(errors);
    requestAnimationFrame(() => (errors.text ? textRef : minutesRef).current?.focus());
  };
  const save = async () => {
    if (!stored || saving) return;
    const found = waitReplyErrors(draft);
    if (found.text || found.minutes) return refuse(found);
    setSaving(true);
    try {
      const saved = storedOf(await saveInboxSetting(() => waitReplyPatch(stored, draft)));
      setStored(saved);
      setDraft(waitReplyDraft(saved));
      toast.success(tCommon('assignment.saved'));
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      // Another admin changed the settings meanwhile: with what is stored now, the next save sends the whole of what is on the screen.
      if (code === 'wait_reply_incomplete') await readInboxSettings().then((answer) => setStored(storedOf(answer.settings))).catch(() => undefined);
      if (REFUSED[code]) refuse(REFUSED[code]);
      else toast.error(code === 'wait_reply_incomplete' ? t('incomplete') : tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  useSettingsDraft('inbox:wait-reply', {
    dirty: canEdit && stored !== null && JSON.stringify(draft) !== JSON.stringify(waitReplyDraft(stored)),
    saving,
    save,
    discard: () => { if (stored) setDraft(waitReplyDraft(stored)); setRefused({}); },
  });

  if (!stored) return null;
  const disabled = !canEdit || saving;
  // While typing only what is wrong as it stands is said; what is still missing waits for Save.
  const live = waitReplyErrors(draft);
  const errors: WaitReplyErrors = {
    text: refused.text ?? (live.text === 'textMissing' ? undefined : live.text),
    minutes: refused.minutes ?? (draft.wait_reply_minutes.trim() ? live.minutes : undefined),
  };
  const say = (key: WaitReplyErrors[Field]) => (key ? t(key, { marks: '{{ }}', min: WAIT_REPLY_MINUTES.min, max: WAIT_REPLY_MINUTES.max }) : null);
  const toggle = (key: 'wait_reply_whatsapp_enabled' | 'wait_reply_instagram_enabled' | 'wait_reply_sooner_when_offline' | 'wait_reply_later_in_chat', title: string, description?: string) => (
    <SettingsSwitchRow title={title} description={description} control={
      <Switch checked={draft[key]} disabled={disabled} onCheckedChange={(on) => change({ [key]: on })} aria-label={title} data-wait-reply={key} />
    } />
  );
  return (
    <div id="wait-reply" className="scroll-mt-4" data-support-area="settings.inbox.wait-reply">
      <SettingsGroup title={t('title')} footer={canEdit ? undefined : tCommon('readOnly')}>
        <div className="space-y-1 px-4 py-3 text-xs text-muted-foreground">
          <p>{t('description')}</p>
          <p>{t('limits')}</p>
        </div>
        {toggle('wait_reply_whatsapp_enabled', t('whatsapp'))}
        {(channels?.channels.instagram.enabled || stored.wait_reply_instagram_enabled) && toggle('wait_reply_instagram_enabled', t('instagram'))}
        <SettingsBlock className="space-y-1.5">
          <label htmlFor="wait-reply-text" className="block text-sm text-foreground">{t('text')}</label>
          <Textarea ref={textRef} id="wait-reply-text" dir="auto" rows={3} value={draft.wait_reply_text} disabled={disabled} className="bg-muted"
            aria-invalid={!!errors.text} aria-describedby={`wait-reply-count${errors.text ? ' wait-reply-text-error' : ''}`}
            onChange={(event) => change({ wait_reply_text: event.target.value })} />
          <div className="flex min-h-8 flex-wrap items-center gap-x-3 gap-y-1">
            {/* Only into an empty field: it never replaces what somebody wrote. */}
            {canEdit && suggestion && !draft.wait_reply_text.trim() && (
              <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={saving}
                onClick={() => { change({ wait_reply_text: suggestion }); textRef.current?.focus(); }}>
                {t('useSuggestion')}
              </Button>
            )}
            <span id="wait-reply-count" className="ms-auto text-xs text-muted-foreground tabular-nums" dir="ltr">{[...draft.wait_reply_text.trim()].length}/{WAIT_REPLY_MAX_CHARS}</span>
          </div>
          {errors.text && <p id="wait-reply-text-error" role="alert" className="text-xs text-destructive">{say(errors.text)}</p>}
        </SettingsBlock>
        <SettingsRow label={t('minutes')} htmlFor="wait-reply-minutes" error={say(errors.minutes)} errorId="wait-reply-minutes-error">
          <Input ref={minutesRef} id="wait-reply-minutes" type="number" inputMode="numeric" step={1} min={WAIT_REPLY_MINUTES.min} max={WAIT_REPLY_MINUTES.max}
            value={draft.wait_reply_minutes} disabled={disabled} className="bg-muted"
            aria-invalid={!!errors.minutes} aria-describedby={errors.minutes ? 'wait-reply-minutes-error' : undefined}
            onChange={(event) => change({ wait_reply_minutes: event.target.value })} />
        </SettingsRow>
        {toggle('wait_reply_sooner_when_offline', t('offline'), t('offlineHint', { count: WAIT_REPLY_OFFLINE_MINUTES }))}
        {toggle('wait_reply_later_in_chat', t('later'), t('laterHint'))}
      </SettingsGroup>
    </div>
  );
}
