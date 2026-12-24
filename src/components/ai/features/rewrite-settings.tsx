'use client';

// Under the Polish switch on the AI page (v1.3-g): the brand tone, and up to ten saved prompts that every
// agent finds in the composer's Polish menu. Same rules as the API (rewrite-rules.ts).

import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { ROW_HAIRLINE } from '@/components/ai/kit/page-kit';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { groupedControl } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { BRAND_TONE_MAX, INSTRUCTION_MAX, LABEL_MAX, parseBrandTone, parsePromptInput, REWRITE_PROMPT_LIMIT } from '@/lib/ai/assist/rewrite-rules';
import { cn } from '@/lib/utils';
import { loadPrompts, removePrompt, savePrompt, type PromptFailure, type SavedPrompt } from './rewrite-prompts-api';

/** A row under a feature, in the same group: it lines up with the feature's text, past its icon. */
export const SUB_ROW = cn(ROW_HAIRLINE, 'not-first:before:start-14 ps-14 pe-4 py-2.5');
/** A field with no box of its own, its text in line with the label. */
const FIELD = cn(groupedControl, '-mx-2 w-[calc(100%+1rem)] px-2 md:text-[15px]');

export function RewriteSettings({ brandTone, busy, onSaveTone }: {
  brandTone: string | null; busy: boolean; onSaveTone: (value: string | null) => Promise<boolean>;
}) {
  const t = useTranslations('AiStudio.rewrite.settings');
  const [prompts, setPrompts] = useState<SavedPrompt[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [working, setWorking] = useState(false);

  const show = useCallback((list: SavedPrompt[] | null) => {
    setFailed(list === null);
    if (list) setPrompts(list);
  }, []);
  const load = async () => show(await loadPrompts());
  useEffect(() => {
    let cancelled = false;
    void loadPrompts().then((list) => { if (!cancelled) show(list); });
    return () => { cancelled = true; };
  }, [show]);

  const finish = async (request: Promise<PromptFailure | null>, done: string): Promise<boolean> => {
    setWorking(true);
    const error = await request;
    if (error) toast.error(t(`errors.${error}`)); else toast.success(done);
    // Also after a refusal: someone else may have changed the list.
    if (error !== 'invalid' && error !== 'failed') await load();
    setWorking(false);
    return error === null;
  };

  return (
    <>
      <BrandToneEditor value={brandTone} busy={busy} onSave={onSaveTone} />
      {failed && !prompts ? <div className={SUB_ROW}><InlineError message={t('loadFailed')} onRetry={() => void load()} /></div> : prompts && (
        <PromptList prompts={prompts} busy={working}
          onSave={(id, input) => finish(savePrompt(id, input), t('saved'))}
          onDelete={(id) => finish(removePrompt(id), t('deleted'))} />
      )}
    </>
  );
}

export function BrandToneEditor({ value, busy, onSave }: { value: string | null; busy: boolean; onSave: (value: string | null) => Promise<boolean> }) {
  const t = useTranslations('AiStudio.rewrite.settings');
  const id = useId();
  const [text, setText] = useState(value ?? '');
  // A newly saved value (or a clear) replaces the draft (React's "adjust state when a prop changes").
  const [synced, setSynced] = useState(value);
  if (synced !== value) {
    setSynced(value);
    setText(value ?? '');
  }
  const parsed = parseBrandTone(text);
  return (
    <div className={cn(SUB_ROW, 'space-y-1')}>
      <Label htmlFor={id}>{t('brandToneLabel')}</Label>
      <Textarea id={id} dir="auto" rows={2} value={text} maxLength={BRAND_TONE_MAX} placeholder={t('brandTonePlaceholder')} className={FIELD}
        aria-invalid={parsed.ok ? undefined : true} aria-describedby={`${id}-help`} onChange={(e) => setText(e.target.value)} />
      <p id={`${id}-help`} className="text-footnote text-muted-foreground">
        {parsed.ok ? t('brandToneHelp') : <span role="alert" className="text-destructive">{t('errors.invalid')}</span>}
      </p>
      <div className="flex flex-wrap justify-end gap-2 pt-1">
        {value !== null && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onSave(null)}>{t('clear')}</Button>}
        <Button size="sm" disabled={busy || !parsed.ok || parsed.value === value} onClick={() => { if (parsed.ok) void onSave(parsed.value); }}>{t('save')}</Button>
      </div>
    </div>
  );
}

type Editing = { id: string | null; label: string; instruction: string };

export function PromptList({ prompts, busy, onSave, onDelete }: {
  prompts: SavedPrompt[];
  busy: boolean;
  onSave: (id: string | null, input: { label: string; instruction: string }) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
}) {
  const t = useTranslations('AiStudio.rewrite.settings');
  const tc = useTranslations('AiStudio.common');
  const id = useId();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<SavedPrompt | null>(null);
  const full = prompts.length >= REWRITE_PROMPT_LIMIT;
  const input = editing && parsePromptInput(editing);
  return (
    <div className={cn(ROW_HAIRLINE, 'not-first:before:start-14')}>
      <div className="flex flex-wrap items-start justify-between gap-2 py-2.5 ps-14 pe-4">
        <div className="min-w-0 flex-1">
          <p className="text-body font-medium">{t('promptsTitle')}</p>
          <p className="text-footnote text-muted-foreground">{full ? t('limitReached') : t('promptsHelp')}</p>
        </div>
        <span className="text-footnote text-muted-foreground tabular-nums">{t('promptsCount', { n: prompts.length, max: REWRITE_PROMPT_LIMIT })}</span>
      </div>
      {prompts.length > 0 && (
        <ul className={cn(ROW_HAIRLINE, 'not-first:before:start-14')}>
          {prompts.map((p) => (
            <li key={p.id} className={cn(SUB_ROW, 'flex items-center gap-1 pe-2')}>
              <span className="min-w-0 flex-1">
                <strong dir="auto" className="block truncate text-subhead font-medium">{p.label}</strong>
                <small dir="auto" className="block truncate text-footnote text-muted-foreground">{p.instruction}</small>
              </span>
              <Button size="icon-sm" variant="ghost" disabled={busy} aria-label={t('editPrompt', { label: p.label })}
                onClick={() => setEditing({ id: p.id, label: p.label, instruction: p.instruction })}><Pencil aria-hidden /></Button>
              <Button size="icon-sm" variant="ghost" disabled={busy} aria-label={t('deletePrompt', { label: p.label })}
                onClick={() => setDeleting(p)}><Trash2 aria-hidden /></Button>
            </li>
          ))}
        </ul>
      )}
      {editing ? (
        <form className={cn(SUB_ROW, 'space-y-2.5')} noValidate
          onSubmit={async (e) => { e.preventDefault(); if (input && await onSave(editing.id, input)) setEditing(null); }}>
          <div className="space-y-1">
            <Label htmlFor={`${id}-label`}>{t('labelField')}</Label>
            <Input id={`${id}-label`} dir="auto" autoFocus value={editing.label} maxLength={LABEL_MAX} className={FIELD} onChange={(e) => setEditing({ ...editing, label: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-instruction`}>{t('instructionField')}</Label>
            <Textarea id={`${id}-instruction`} dir="auto" rows={2} value={editing.instruction} maxLength={INSTRUCTION_MAX} placeholder={t('instructionPlaceholder')} className={FIELD}
              onChange={(e) => setEditing({ ...editing, instruction: e.target.value })} />
          </div>
          {!input && editing.label.trim() && editing.instruction.trim() && <p role="alert" className="text-footnote text-destructive">{t('errors.invalid')}</p>}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>{tc('cancel')}</Button>
            <Button type="submit" size="sm" disabled={busy || !input}>{t('save')}</Button>
          </div>
        </form>
      ) : (
        <div className={cn(ROW_HAIRLINE, 'not-first:before:start-14')}>
          <Button variant="ghost" className="h-auto min-h-11 w-full justify-start rounded-none ps-14 pe-4 text-primary hover:text-primary focus-visible:ring-inset" disabled={busy || full} onClick={() => setEditing({ id: null, label: '', instruction: '' })}>
            <Plus aria-hidden /><span className="text-body">{t('add')}</span>
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={t('deletePrompt', { label: deleting?.label ?? '' })}
        body={t('deleteBody')}
        cancelLabel={tc('cancel')}
        confirmLabel={t('deleteConfirm')}
        destructive
        onConfirm={async () => { if (deleting && await onDelete(deleting.id)) setEditing((e) => (e?.id === deleting.id ? null : e)); }}
      />
    </div>
  );
}
