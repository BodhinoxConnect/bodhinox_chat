'use client';

// "Hide comments automatically" in an account's automation settings (igp-e): two switches, the blocked words (one per
// line) and one Save button. The route sends `autoHide` only while INSTAGRAM_COMMENT_AUTO_HIDE_ENABLED is on. Members see
// it read-only.

import { useState, type FormEvent } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Button } from '@/components/ui/button';
import { GroupedList } from '@/components/ui/grouped-list';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { BLOCKED_WORD_MAX, BLOCKED_WORD_MIN, BLOCKED_WORDS_MAX, normalizeBlockedWords } from '@/lib/moderation/text-match';

export interface AutoHideView { links: boolean; words: string[]; aiSpam: boolean; hiddenLastDay: number }
export interface AutoHideDraft { links: boolean; words: string; aiSpam: boolean }
type AutoHideBody = { auto_hide_links?: boolean; auto_hide_words?: string[]; auto_hide_ai_spam?: boolean };

export const wordsFromText = (text: string): string[] => text.split('\n').map((line) => line.trim()).filter(Boolean);

export const autoHideDraft = (saved: AutoHideView): AutoHideDraft => ({ links: saved.links, words: saved.words.join('\n'), aiSpam: saved.aiSpam });

/** The PATCH body with only the changed keys, or null when the words are not a valid list. */
export function autoHideChanges(saved: AutoHideView, draft: AutoHideDraft): AutoHideBody | null {
  const words = normalizeBlockedWords(wordsFromText(draft.words));
  if (!words) return null;
  return {
    ...(draft.links !== saved.links ? { auto_hide_links: draft.links } : {}),
    ...(words.join('\n') !== saved.words.join('\n') ? { auto_hide_words: words } : {}),
    ...(draft.aiSpam !== saved.aiSpam ? { auto_hide_ai_spam: draft.aiSpam } : {}),
  };
}

/** Saves the changes; the stored rules, or null when it was refused or the network failed. */
export async function saveAutoHide(accountId: string, body: AutoHideBody): Promise<AutoHideView | null> {
  try {
    const { ok, json } = await instagramCall(`/api/instagram/accounts/${accountId}/settings`, jsonInit('PATCH', body));
    return ok ? (json as unknown as { settings: { autoHide?: AutoHideView } }).settings.autoHide ?? null : null;
  } catch {
    return null;
  }
}

/** The section itself. */
export function AutoHideList({ accountId, draft, hiddenLastDay, invalid, canEdit, saving, changed, onChange, onSave }: {
  accountId: string;
  draft: AutoHideDraft;
  hiddenLastDay: number;
  invalid: boolean;
  canEdit: boolean;
  saving: boolean;
  changed: boolean;
  onChange: (change: Partial<AutoHideDraft>) => void;
  onSave: () => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const disabled = !canEdit || saving;
  const wordsId = `auto-hide-words-${accountId}`;
  const submit = (event: FormEvent) => { event.preventDefault(); onSave(); };
  const toggles = [
    { key: 'links', label: t('autoHideLinks'), help: t('autoHideLinksHelp') },
    { key: 'aiSpam', label: t('autoHideAiSpam'), help: t('autoHideAiSpamHelp') },
  ] as const;
  return (
    <form onSubmit={submit} noValidate>
      <GroupedList header={t('autoHideTitle')} footer={t('autoHideFooter')}>
        {toggles.map(({ key, label, help }) => {
          const id = `auto-hide-${key}-${accountId}`;
          return (
            <div key={key} className="border-separator space-y-1 border-b px-4 py-2 text-sm">
              <div className="flex min-h-11 items-center justify-between gap-3">
                <Label htmlFor={id} className="font-normal">{label}</Label>
                <Switch id={id} aria-describedby={`${id}-help`} checked={draft[key]} disabled={disabled} onCheckedChange={(on) => onChange({ [key]: on })} />
              </div>
              <p id={`${id}-help`} className="text-muted-foreground text-xs">{help}</p>
            </div>
          );
        })}
        <div className="space-y-2 px-4 py-3 text-sm">
          <Label htmlFor={wordsId} className="font-normal">{t('autoHideWords')}</Label>
          <Textarea id={wordsId} rows={4} className="max-h-60" autoComplete="off" autoCapitalize="none" spellCheck={false} value={draft.words} disabled={disabled}
            aria-invalid={invalid} aria-describedby={`${wordsId}-help`} onChange={(event) => onChange({ words: event.target.value })} />
          <div id={`${wordsId}-help`} className="text-muted-foreground space-y-0.5 text-xs">
            {invalid && <p role="alert" className="text-destructive">{t('autoHideWordsInvalid', { min: BLOCKED_WORD_MIN, max: BLOCKED_WORD_MAX, count: BLOCKED_WORDS_MAX })}</p>}
            <p>{t('autoHideWordsHelp', { max: BLOCKED_WORDS_MAX })}</p>
          </div>
          <div className="flex min-h-11 items-center justify-between gap-3">
            <p className="text-muted-foreground text-xs">{t('autoHiddenLastDay', { count: hiddenLastDay })}</p>
            {canEdit && <Button type="submit" size="sm" className="min-h-11 sm:min-h-8" disabled={saving || !changed}>{t('autoHideSave')}</Button>}
          </div>
        </div>
      </GroupedList>
    </form>
  );
}

export function AutoHideSettings({ accountId, autoHide, canEdit, onSaved }: {
  accountId: string; autoHide: AutoHideView; canEdit: boolean; onSaved: (settings: { autoHide: AutoHideView }) => void;
}) {
  const t = useTranslations('Instagram.automationSettings');
  const [draft, setDraft] = useState(() => autoHideDraft(autoHide));
  const [showInvalid, setShowInvalid] = useState(false);
  const [saving, setSaving] = useState(false);
  const body = autoHideChanges(autoHide, draft);
  const save = async () => {
    setShowInvalid(!body);
    if (saving || !body || !Object.keys(body).length) return;
    setSaving(true);
    const saved = await saveAutoHide(accountId, body);
    setSaving(false);
    if (!saved) { toast.error(t('saveFailed')); return; }
    setDraft(autoHideDraft(saved));
    onSaved({ autoHide: saved });
    toast.success(t('autoHideSaved'));
  };
  return (
    <AutoHideList accountId={accountId} draft={draft} hiddenLastDay={autoHide.hiddenLastDay} invalid={showInvalid && !body} canEdit={canEdit} saving={saving}
      changed={!body || Object.keys(body).length > 0} onChange={(change) => setDraft((current) => ({ ...current, ...change }))} onSave={() => void save()} />
  );
}
