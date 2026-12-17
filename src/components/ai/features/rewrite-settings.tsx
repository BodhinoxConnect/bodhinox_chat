'use client';

// Under the Polish switch on the AI page (v1.3-g): the brand tone, and up to ten saved prompts that every
// agent finds in the composer's Polish menu. Same rules as the API (rewrite-rules.ts).

import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { InlineError } from '@/components/ui/inline-error';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { BRAND_TONE_MAX, INSTRUCTION_MAX, LABEL_MAX, parseBrandTone, parsePromptInput, REWRITE_PROMPT_LIMIT } from '@/lib/ai/assist/rewrite-rules';
import { loadPrompts, removePrompt, savePrompt, type PromptFailure, type SavedPrompt } from './rewrite-prompts-api';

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
    <div className="mt-3 space-y-5 rounded-xl bg-muted/60 p-3">
      <BrandToneEditor value={brandTone} busy={busy} onSave={onSaveTone} />
      {failed && !prompts ? <InlineError message={t('loadFailed')} onRetry={() => void load()} /> : prompts && (
        <PromptList prompts={prompts} busy={working}
          onSave={(id, input) => finish(savePrompt(id, input), t('saved'))}
          onDelete={(id) => finish(removePrompt(id), t('deleted'))} />
      )}
    </div>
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
    <div className="space-y-1.5">
      <Label htmlFor={id}>{t('brandToneLabel')}</Label>
      <Textarea id={id} dir="auto" rows={2} value={text} maxLength={BRAND_TONE_MAX} placeholder={t('brandTonePlaceholder')} className="bg-card"
        aria-invalid={parsed.ok ? undefined : true} aria-describedby={`${id}-help`} onChange={(e) => setText(e.target.value)} />
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        {parsed.ok ? t('brandToneHelp') : <span role="alert" className="text-destructive">{t('errors.invalid')}</span>}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !parsed.ok || parsed.value === value} onClick={() => { if (parsed.ok) void onSave(parsed.value); }}>{t('save')}</Button>
        {value !== null && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void onSave(null)}>{t('clear')}</Button>}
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
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium">{t('promptsTitle')}</p>
          <p className="text-xs text-muted-foreground">{full ? t('limitReached') : t('promptsHelp')}</p>
        </div>
        <span className="text-xs text-muted-foreground tabular-nums">{t('promptsCount', { n: prompts.length, max: REWRITE_PROMPT_LIMIT })}</span>
      </div>
      {prompts.length > 0 && (
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {prompts.map((p) => (
            <li key={p.id} className="flex items-center gap-1 px-3 py-2">
              <span className="min-w-0 flex-1">
                <strong dir="auto" className="block truncate text-[13px] font-medium">{p.label}</strong>
                <small dir="auto" className="block truncate text-xs text-muted-foreground">{p.instruction}</small>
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
        <form className="space-y-2.5 rounded-lg border border-border bg-card p-3" noValidate
          onSubmit={async (e) => { e.preventDefault(); if (input && await onSave(editing.id, input)) setEditing(null); }}>
          <div className="space-y-1">
            <Label htmlFor={`${id}-label`}>{t('labelField')}</Label>
            <Input id={`${id}-label`} dir="auto" autoFocus value={editing.label} maxLength={LABEL_MAX} onChange={(e) => setEditing({ ...editing, label: e.target.value })} />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-instruction`}>{t('instructionField')}</Label>
            <Textarea id={`${id}-instruction`} dir="auto" rows={2} value={editing.instruction} maxLength={INSTRUCTION_MAX} placeholder={t('instructionPlaceholder')}
              onChange={(e) => setEditing({ ...editing, instruction: e.target.value })} />
          </div>
          {!input && editing.label.trim() && editing.instruction.trim() && <p role="alert" className="text-xs text-destructive">{t('errors.invalid')}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" disabled={busy || !input}>{t('save')}</Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setEditing(null)}>{tc('cancel')}</Button>
          </div>
        </form>
      ) : (
        <Button size="sm" variant="outline" disabled={busy || full} onClick={() => setEditing({ id: null, label: '', instruction: '' })}>
          <Plus aria-hidden />{t('add')}
        </Button>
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
