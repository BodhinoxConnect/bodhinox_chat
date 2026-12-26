'use client';

// ca2-d the names the AI should hear and say correctly, in Settings › AI phone calls. Saved with the page's Save bar, after the
// settings above it. The server decides which names are allowed and says which one is not.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';

import { useSettingsDraft } from '@/components/settings/settings-draft';
import { SettingsBlock, SettingsGroup } from '@/components/settings/settings-row';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { authFetch } from '@/lib/auth/client';
import { VOICE_LANGUAGES, VOICE_SAY_MAX, VOICE_WORD_MAX, VOICE_WORDS_MAX } from '@/lib/voice/config';
import type { VoiceWord, VoiceWordProblem, VoiceWordsPage } from '@/lib/voice/words';
import { ChangedElsewhere } from './changed-elsewhere';

const URL = '/api/voice/words';
const ADD = 'voice-words-add';
const LOAD = 'voice-words-load';

const fetchWords = (): Promise<VoiceWordsPage | null> =>
  authFetch(URL, { cache: 'no-store' }).then((r) => (r.ok ? r.json() as Promise<VoiceWordsPage> : null)).catch(() => null);

export function VoiceWords() {
  const t = useTranslations('Voice.words');
  const [page, setPage] = useState<VoiceWordsPage | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void fetchWords().then((body) => { if (live) setPage(body ?? 'failed'); });
    return () => { live = false; };
  }, [attempt]);
  return (
    <SettingsGroup testId="voice-words" title={t('title')}>
      <SettingsBlock><p className="text-muted-foreground text-sm">{t('hint')}</p></SettingsBlock>
      {page === null ? <SettingsBlock><p role="status" className="text-muted-foreground text-sm">{t('loading')}</p></SettingsBlock>
        : page === 'failed' ? (
          <SettingsBlock className="flex flex-wrap items-center gap-3">
            <p role="alert" className="text-sm">{t('loadFailed')}</p>
            <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={() => { setPage(null); setAttempt((n) => n + 1); }}>{t('retry')}</Button>
          </SettingsBlock>
        ) : <VoiceWordsForm initial={page} />}
    </SettingsGroup>
  );
}

type Row = VoiceWord & { key: number };
const rowsOf = (words: VoiceWord[]): Row[] => words.map((word, key) => ({ ...word, key }));
/** What is sent: a way to say it that was left empty is none. */
const wordsOf = (rows: Row[]): VoiceWord[] => rows.map(({ word, say }) => ({
  word, say: Object.fromEntries(VOICE_LANGUAGES.flatMap((language) => (say[language]?.trim() ? [[language, say[language]]] : []))),
}));
const fieldId = (key: number, field: VoiceWordProblem['field']) => `voice-word-${key}-${field}`;

export function VoiceWordsForm({ initial }: { initial: VoiceWordsPage }) {
  const t = useTranslations('Voice.words');
  const tAgent = useTranslations('Voice.agentCalls');
  const tSettings = useTranslations('Voice.settings');
  const [stored, setStored] = useState(initial);
  const [rows, setRows] = useState(() => rowsOf(initial.words));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ id: string; code: VoiceWordProblem['code'] } | null>(null);
  // A new object each time, so the same field can take the focus twice.
  const [focus, setFocus] = useState<{ id: string } | null>(null);
  const [changed, setChanged] = useState(false);
  useEffect(() => { if (focus) document.getElementById(focus.id)?.focus(); }, [focus]);

  function change(next: Row[]) {
    setRows(next);
    setError(null);
  }
  function add() {
    const key = Math.max(-1, ...rows.map((row) => row.key)) + 1;
    change([...rows, { key, word: '', say: {} }]);
    setFocus({ id: fieldId(key, 'word') });
  }

  function show(page: VoiceWordsPage) {
    setStored(page);
    change(rowsOf(page.words));
    setChanged(false);
  }
  async function load() {
    setBusy(true);
    const page = await fetchWords();
    setBusy(false);
    if (page) {
      show(page);
      // A full list has no usable Add button.
      setFocus({ id: page.words.length < VOICE_WORDS_MAX ? ADD : fieldId(0, 'word') });
    } else toast.error(t('loadFailed'));
    return page !== null;
  }

  async function save() {
    setBusy(true);
    setError(null);
    const response = await authFetch(URL, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ words: wordsOf(rows), version: stored.version }) }).catch(() => null);
    const reply = await response?.json().catch(() => null) as (Partial<VoiceWordsPage> & Partial<Omit<VoiceWordProblem, 'code'>> & { code?: string }) | null;
    setBusy(false);
    const wrong = reply?.index === undefined ? undefined : rows[reply.index];
    if (response?.ok && reply?.words && reply.version) {
      show({ words: reply.words, version: reply.version });
      toast.success(t('saved'));
    } else if (wrong && reply?.field) {
      const id = fieldId(wrong.key, reply.field);
      setError({ id, code: reply.code as VoiceWordProblem['code'] });
      setFocus({ id });
    } else if (reply?.code === 'changed_elsewhere') {
      setChanged(true);
      setFocus({ id: LOAD });
    } else toast.error(reply?.code === 'plan_required' ? tSettings('planRequired') : reply?.code === 'voice_not_set_up' ? t('notSetUp') : t('saveFailed'));
  }

  useSettingsDraft('voice:words', {
    dirty: JSON.stringify(wordsOf(rows)) !== JSON.stringify(wordsOf(rowsOf(stored.words))),
    saving: busy,
    save,
    discard: () => change(rowsOf(stored.words)),
  });

  function field(row: Row, name: VoiceWordProblem['field'], label: string, max: number) {
    const id = fieldId(row.key, name), wrong = error?.id === id ? error.code : null;
    return (
      <div key={name} className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <Input id={id} className="min-h-11 sm:min-h-9" value={(name === 'word' ? row.word : row.say[name]) ?? ''} maxLength={max} disabled={busy}
          aria-invalid={wrong !== null || undefined} aria-describedby={wrong ? `${id}-error` : undefined}
          onChange={(e) => change(rows.map((other) => (other !== row ? other
            : name === 'word' ? { ...row, word: e.target.value } : { ...row, say: { ...row.say, [name]: e.target.value } })))} />
        {wrong && <p id={`${id}-error`} role="alert" className="text-destructive text-xs">{t(`problems.${wrong}`, { max })}</p>}
      </div>
    );
  }

  return (
    <>
      {rows.map((row, i) => (
        <SettingsBlock key={row.key}>
          <div role="group" aria-label={t('entry', { number: i + 1 })} className="space-y-3" data-voice-word={i}>
            <div className="flex items-end gap-2">
              <div className="min-w-0 flex-1">{field(row, 'word', t('word'), VOICE_WORD_MAX)}</div>
              <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 self-start mt-5 sm:size-9" disabled={busy} aria-label={t('remove', { number: i + 1 })}
                onClick={() => { change(rows.filter((other) => other !== row)); setFocus({ id: ADD }); }} data-voice-word-remove>
                <Trash2 aria-hidden />
              </Button>
            </div>
            <div className="grid gap-3 sm:grid-cols-3">
              {VOICE_LANGUAGES.map((language) => field(row, language, t('say', { language: tAgent(`languages.${language}`) }), VOICE_SAY_MAX))}
            </div>
          </div>
        </SettingsBlock>
      ))}
      {changed && <SettingsBlock><ChangedElsewhere id={LOAD} busy={busy} onLoad={load} /></SettingsBlock>}
      <SettingsBlock className="flex flex-wrap items-center gap-3">
        <Button id={ADD} type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={busy || rows.length >= VOICE_WORDS_MAX} onClick={add}>
          <Plus aria-hidden />{t('add')}
        </Button>
        {rows.length >= VOICE_WORDS_MAX && <p role="status" className="text-muted-foreground text-sm">{t('full', { max: VOICE_WORDS_MAX })}</p>}
      </SettingsBlock>
    </>
  );
}
