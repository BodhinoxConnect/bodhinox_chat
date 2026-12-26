'use client';

// Settings › Chat assignment (A04, 229): whether a member is asked why a chat is closed, and the list of reasons. Nothing
// renders until the server says INBOX_CLOSE_TOOLS_ENABLED is on (close_tools_available). Every member can read it; only admins
// and owners change it. A reason is archived, never deleted: closed chats keep theirs.
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Archive, ArrowDown, ArrowUp, ChevronDown, Pencil, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { authFetch } from '@/lib/auth/client';
import {
  CLOSE_REASON_MODES, MAX_CLOSE_REASON_NAME, MAX_CLOSE_REASONS, type CloseReason, type CloseReasonMode,
} from '@/lib/inbox/close-reasons-contract';
import { cn } from '@/lib/utils';
import { SETTINGS_ROW_HAIRLINE, SettingsBlock, SettingsGroup, SettingsMoreMenu } from '../settings-row';
import { callInbox, readInboxSettings, saveInboxSetting } from './save-inbox-setting';

const ENDPOINT = '/api/inbox/close-reasons';
const ERRORS = ['invalid_name', 'name_taken', 'limit', 'last_reason', 'invalid_order', 'not_found', 'close_reason_needed'] as const;

/** The message of a refused change; null for anything without a text of its own. */
export const closeReasonErrorKey = (code: string): `errors.${(typeof ERRORS)[number]}` | null =>
  (ERRORS as readonly string[]).includes(code) ? `errors.${code as (typeof ERRORS)[number]}` : null;

/** The ids with one moved up (-1) or down (1). */
export function movedIds(ids: readonly string[], index: number, delta: -1 | 1): string[] {
  const next = [...ids];
  [next[index], next[index + delta]] = [next[index + delta], next[index]];
  return next;
}

interface ListState { mode: CloseReasonMode; reasons: CloseReason[] }

export function CloseReasonsCard({ canEdit }: { canEdit: boolean }) {
  const t = useTranslations('inboxSettings.closeReasons');
  const tCommon = useTranslations('inboxSettings');
  const [available, setAvailable] = useState(false);
  const [state, setState] = useState<ListState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [said, setSaid] = useState('');
  const box = useRef<HTMLDivElement>(null);
  // What gets the keyboard once the change is saved: a saving control is turned off, which drops the focus.
  const focusNext = useRef<string[] | null>(null);

  const loadList = useCallback(async () => {
    const res = await authFetch(ENDPOINT, { cache: 'no-store' });
    if (!res.ok) throw new Error('load failed');
    setState((await res.json()) as ListState);
    setLoadFailed(false);
  }, []);

  useEffect(() => {
    let live = true;
    readInboxSettings()
      .then((answer) => {
        if (!live || answer.close_tools_available !== true) return;
        setAvailable(true);
        return loadList().catch(() => { if (live) setLoadFailed(true); });
      })
      // Whether the feature is on here is unknown, so the card stays hidden; the cards beside it show the error.
      .catch(() => undefined);
    return () => { live = false; };
  }, [loadList]);

  useEffect(() => {
    if (busy || !focusNext.current) return;
    const wanted = focusNext.current;
    focusNext.current = null;
    for (const key of wanted) {
      const target = box.current?.querySelector<HTMLElement>(`[data-focus="${key}"]:not([disabled],[data-disabled],span:not([role])),span[data-focus="${key}"] button`);
      if (target) { target.focus(); return; }
    }
  }, [busy, renaming, state]);

  /** One change; `focus` names the controls (data-focus) that may get the keyboard afterwards, the first one that works. */
  const run = async (work: () => Promise<unknown>, focus: string[]): Promise<boolean> => {
    setBusy(true);
    try {
      await work();
      focusNext.current = focus;
      return true;
    } catch (error) {
      const key = closeReasonErrorKey(error instanceof Error ? error.message : '');
      toast.error(key ? t(key, { max: key === 'errors.limit' ? MAX_CLOSE_REASONS : MAX_CLOSE_REASON_NAME }) : tCommon('error'));
      if (key === 'errors.invalid_order' || key === 'errors.not_found') await loadList().catch(() => undefined);
      focusNext.current = focus;
      return false;
    } finally {
      setBusy(false);
    }
  };

  if (!available) return null;
  const active = state?.reasons.filter((r) => !r.archived) ?? [];
  const archived = state?.reasons.filter((r) => r.archived) ?? [];
  const full = active.length >= MAX_CLOSE_REASONS;

  const setMode = (mode: CloseReasonMode) => run(async () => {
    const saved = await saveInboxSetting(() => ({ close_reason_mode: mode }));
    setState((s) => s && { ...s, mode: saved.close_reason_mode ?? mode });
    toast.success(t('saved'));
  }, [`mode-${mode}`]);

  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim() || busy) return;
    if (await run(async () => { await callInbox(ENDPOINT, 'POST', { name }); await loadList(); }, ['new'])) setName('');
  };
  const patch = (reason: CloseReason, change: { name?: string; archived?: boolean }, focus: string[]) =>
    run(async () => { await callInbox(`${ENDPOINT}/${reason.id}`, 'PATCH', change); await loadList(); }, focus);
  const move = (index: number, delta: -1 | 1) => {
    const reason = active[index];
    return run(async () => {
      const { reasons } = await callInbox<{ reasons: CloseReason[] }>(ENDPOINT, 'PUT', { ids: movedIds(active.map((r) => r.id), index, delta) });
      setState((s) => s && { ...s, reasons });
      setSaid(t('moved', { name: reason.name, position: index + delta + 1 }));
    }, [`${delta < 0 ? 'up' : 'down'}-${reason.id}`, `${delta < 0 ? 'down' : 'up'}-${reason.id}`]);
  };

  return (
    <div id="close-reasons" ref={box} className="scroll-mt-4">
      <SettingsGroup title={t('title')} footer={canEdit ? undefined : tCommon('readOnly')}>
        {loadFailed ? (
          <SettingsBlock><InlineError message={t('loadFailed')} onRetry={() => void loadList().catch(() => undefined)} /></SettingsBlock>
        ) : state && (
          <>
            <p className="px-4 py-3 text-xs text-muted-foreground">{t('description')}</p>
            <RadioGroup className={cn(SETTINGS_ROW_HAIRLINE, 'gap-0')} value={state.mode} disabled={!canEdit || busy} aria-label={t('mode')}
              onValueChange={(mode) => void setMode(mode as CloseReasonMode)}>
              {CLOSE_REASON_MODES.map((mode) => {
                const noReason = mode === 'compulsory' && active.length === 0;
                return (
                  <Label key={mode} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 cursor-pointer items-center gap-3 px-4 py-3 text-sm font-normal has-disabled:cursor-default')}>
                    <span className="min-w-0 flex-1">
                      {t(mode)}
                      {mode === 'ask' && state.mode === 'ask' && active.length === 0 && (
                        <span className="mt-0.5 block text-xs text-muted-foreground">{t('errors.close_reason_needed')}</span>
                      )}
                      {mode === 'compulsory' && (
                        <span className="mt-0.5 block text-xs text-muted-foreground">{noReason ? `${t('errors.close_reason_needed')} ` : ''}{t('compulsoryHint')}</span>
                      )}
                    </span>
                    <RadioGroupItem value={mode} disabled={noReason} data-focus={`mode-${mode}`} />
                  </Label>
                );
              })}
            </RadioGroup>
            {active.length === 0 && <SettingsBlock><p className="text-sm text-muted-foreground">{t('empty')}</p></SettingsBlock>}
            {active.length > 0 && <ol aria-label={t('title')} className={SETTINGS_ROW_HAIRLINE}>
              {active.map((reason, i) => (
                <li key={reason.id} className={cn(SETTINGS_ROW_HAIRLINE, 'flex min-h-11 items-center gap-1 px-4 py-1.5')}>
                  {renaming === reason.id ? (
                    <RenameForm reason={reason} busy={busy} onCancel={() => { setRenaming(null); focusNext.current = [`more-${reason.id}`]; }}
                      onSave={async (next) => {
                        if (await patch(reason, { name: next }, [`more-${reason.id}`, `rename-${reason.id}`])) setRenaming(null);
                      }} />
                  ) : (
                    <>
                      <span className="min-w-0 flex-1 text-sm break-words text-foreground">{reason.name}</span>
                      {canEdit && (
                        <>
                          <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-9" data-focus={`up-${reason.id}`}
                            aria-label={t('moveUp', { name: reason.name })} disabled={busy || i === 0} onClick={() => void move(i, -1)}><ArrowUp aria-hidden /></Button>
                          <Button type="button" variant="ghost" size="icon" className="size-11 sm:size-9" data-focus={`down-${reason.id}`}
                            aria-label={t('moveDown', { name: reason.name })} disabled={busy || i === active.length - 1} onClick={() => void move(i, 1)}><ArrowDown aria-hidden /></Button>
                          <span data-focus={`more-${reason.id}`}>
                            <SettingsMoreMenu label={t('more', { name: reason.name })} actions={[
                              { label: t('rename'), icon: Pencil, disabled: busy, onSelect: () => setRenaming(reason.id) },
                              { label: t('archive'), icon: Archive, disabled: busy, onSelect: () => void patch(reason, { archived: true }, ['new', 'archived']) },
                            ]} />
                          </span>
                        </>
                      )}
                    </>
                  )}
                </li>
              ))}
            </ol>}
            {canEdit && (full ? <SettingsBlock><p className="text-xs text-muted-foreground">{t('errors.limit', { max: MAX_CLOSE_REASONS })}</p></SettingsBlock> : (
              <form className={cn(SETTINGS_ROW_HAIRLINE, 'flex items-center gap-2 px-4 py-2.5')} onSubmit={(event) => void add(event)}>
                <Input value={name} maxLength={MAX_CLOSE_REASON_NAME} disabled={busy} placeholder={t('name')} aria-label={t('name')} data-focus="new"
                  onChange={(event) => setName(event.target.value)} className="min-w-0 flex-1 bg-muted" />
                <Button type="submit" variant="outline" size="sm" className="min-h-11 sm:min-h-9" disabled={busy || !name.trim()}><Plus aria-hidden /> {t('add')}</Button>
              </form>
            ))}
            {archived.length > 0 && (
              <div className={cn(SETTINGS_ROW_HAIRLINE, 'px-4 py-1.5')}>
                <button type="button" aria-expanded={showArchived} data-focus="archived" onClick={() => setShowArchived((v) => !v)}
                  className="flex min-h-11 items-center gap-1.5 rounded-md text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-primary sm:min-h-8">
                  <ChevronDown className={cn('size-4 transition-transform motion-reduce:transition-none', showArchived && 'rotate-180')} aria-hidden /> {t('archived', { count: archived.length })}
                </button>
                {showArchived && (
                  <ul>
                    {archived.map((reason) => (
                      <li key={reason.id} className="flex min-h-11 items-center gap-2">
                        <span className="min-w-0 flex-1 text-sm break-words text-muted-foreground">{reason.name}</span>
                        {canEdit && (
                          <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-8" disabled={busy || full} aria-label={t('restoreName', { name: reason.name })}
                            onClick={() => void patch(reason, { archived: false }, ['archived', 'new'])}>{t('restore')}</Button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </SettingsGroup>
      <p role="status" className="sr-only">{said}</p>
    </div>
  );
}

function RenameForm({ reason, busy, onSave, onCancel }: { reason: CloseReason; busy: boolean; onSave: (name: string) => Promise<void>; onCancel: () => void }) {
  const t = useTranslations('inboxSettings.closeReasons');
  const tBar = useTranslations('SettingsRedesign.saveBar');
  const [name, setName] = useState(reason.name);
  return (
    <form className="flex min-w-0 flex-1 flex-wrap items-center gap-2" onSubmit={(event) => { event.preventDefault(); if (name.trim() && !busy) void onSave(name); }}
      onKeyDown={(event) => { if (event.key === 'Escape') onCancel(); }}>
      <Input autoFocus value={name} maxLength={MAX_CLOSE_REASON_NAME} disabled={busy} aria-label={t('renameName', { name: reason.name })} data-focus={`rename-${reason.id}`}
        onChange={(event) => setName(event.target.value)} className="min-w-32 flex-1 bg-muted" />
      <Button type="button" variant="ghost" size="sm" className="min-h-11 sm:min-h-9" disabled={busy} onClick={onCancel}>{tBar('cancel')}</Button>
      <Button type="submit" size="sm" className="min-h-11 sm:min-h-9" disabled={busy || !name.trim()}>{tBar('save')}</Button>
    </form>
  );
}
