'use client';

// Settings › Inbox (spam-a): the rules that move a WhatsApp chat to Spam by themselves (workspace_spam_settings
// through /api/inbox/spam/settings). Admins and owners only, because the blocked words are theirs alone: the route
// answers 403 to others and 404 while WHATSAPP_SPAM_PROTECTION_ENABLED is off, and then nothing renders.
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { authFetch } from '@/lib/auth/client';
import type { SpamSettings } from '@/lib/inbox/spam/settings';
import { BLOCKED_WORD_MAX, BLOCKED_WORDS_MAX, normalizeBlockedWords } from '@/lib/moderation/text-match';
import { useSettingsDraft } from '../settings-draft';
import { SettingsGroup, SettingsRow } from '../settings-row';

const URL = '/api/inbox/spam/settings';

/** One word or phrase per line; null when a line is too short or too long, or there are too many. */
export const wordsFromText = (text: string): string[] | null => normalizeBlockedWords(text.split('\n'));

/** Null when the card must stay hidden: switched off (404), not an admin (403), or unknown (the cards beside it show the error). */
export async function loadSpamRules(): Promise<SpamSettings | null> {
  const res = await authFetch(URL, { cache: 'no-store' }).catch(() => null);
  return res?.ok ? ((await res.json()) as { settings: SpamSettings }).settings : null;
}

/** The saved rules; throws when they were not saved. */
export async function saveSpamRules(rules: SpamSettings): Promise<SpamSettings> {
  const res = await authFetch(URL, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(rules) });
  if (!res.ok) throw new Error('save failed');
  return ((await res.json()) as { settings: SpamSettings }).settings;
}

export function SpamProtectionCard() {
  const [rules, setRules] = useState<SpamSettings | null>(null);
  useEffect(() => {
    let live = true;
    void loadSpamRules().then((loaded) => { if (live) setRules(loaded); });
    return () => { live = false; };
  }, []);
  return rules && <SpamRulesForm initial={rules} />;
}

export function SpamRulesForm({ initial }: { initial: SpamSettings }) {
  const t = useTranslations('inboxSettings.spamProtection');
  const tCommon = useTranslations('inboxSettings');
  const [stored, setStored] = useState(initial);
  const [settings, setSettings] = useState(initial);
  const [words, setWords] = useState(initial.blocked_words.join('\n'));
  const [saving, setSaving] = useState(false);

  const limits = { max: BLOCKED_WORDS_MAX, length: BLOCKED_WORD_MAX };
  const parsed = wordsFromText(words);

  const save = async () => {
    if (!parsed) {
      toast.error(t('blockedWordsInvalid', limits));
      return;
    }
    setSaving(true);
    try {
      const saved = await saveSpamRules({ ...settings, blocked_words: parsed });
      setStored(saved);
      setSettings(saved);
      setWords(saved.blocked_words.join('\n'));
      toast.success(t('saved'));
    } catch {
      toast.error(tCommon('error'));
    } finally {
      setSaving(false);
    }
  };

  // Saved from the page's Save bar.
  const storedWords = stored.blocked_words.join('\n');
  useSettingsDraft('assignment:spam', {
    dirty: settings.detect_links !== stored.detect_links || settings.detect_repeats !== stored.detect_repeats || words !== storedWords,
    saving, save, discard: () => { setSettings(stored); setWords(storedWords); },
  });

  return (
    <div id="spam-protection" className="scroll-mt-4">
      <SettingsGroup
        title={t('title')}
        footer={t('description')}
      >
        <SettingsRow label={t('links')} htmlFor="spam-links">
          <Switch id="spam-links" checked={settings.detect_links} disabled={saving}
            onCheckedChange={(on) => setSettings({ ...settings, detect_links: on })} />
        </SettingsRow>
        <SettingsRow label={t('repeats')} htmlFor="spam-repeats">
          <Switch id="spam-repeats" checked={settings.detect_repeats} disabled={saving}
            onCheckedChange={(on) => setSettings({ ...settings, detect_repeats: on })} />
        </SettingsRow>
        <SettingsRow label={t('blockedWords')} htmlFor="spam-words">
          <div className="w-full space-y-1.5">
            <Textarea id="spam-words" rows={5} value={words} disabled={saving} aria-invalid={!parsed} aria-describedby="spam-words-help"
              onChange={(event) => setWords(event.target.value)} />
            <p id="spam-words-help" role={parsed ? undefined : 'alert'} className={parsed ? 'text-muted-foreground text-xs' : 'text-destructive text-xs'}>
              {t(parsed ? 'blockedWordsHelp' : 'blockedWordsInvalid', limits)}
            </p>
          </div>
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
