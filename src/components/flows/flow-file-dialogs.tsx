'use client';

/**
 * A06 (127), while FLOW_FILES_ENABLED is on: "Save as file" (admins: chosen flows, as they are in the draft) and "Load from file" (agents and
 * above: every flow of the file becomes a new draft, and the window lists what must still be filled in). After a refusal the choice stays.
 */
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronRight, FileUp, Loader2, Search } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { saveBlob } from '@/components/analytics/insights/csv';
import { ChannelGlyph } from '@/components/inbox/channel-glyph';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { flowEditorPath } from '@/lib/channels/routes';
import type { MissingItem } from '@/lib/flows/flow-file';
import { FLOW_FILE_LIMITS } from '@/lib/flows/flow-file-refs';
import type { FlowTriggerType } from '@/lib/flows/types';
import type { ConversationChannel } from '@/types';
import { loadFlowFile, readChosenFile, saveFlowFile, type ChosenFile, type FileError, type LoadedFlowRow } from './flow-file-client';
import { entryNumber } from './to-fill-ui';
import { triggerTitleKey } from './triggers/trigger-form';

const MAX = FLOW_FILE_LIMITS.flows;
/** Lines of one flow in the list after loading; the editor shows them all. */
const MISSING_SHOWN = 12;
const LIST = 'border-border bg-card divide-border divide-y overflow-hidden rounded-xl border';
const SCROLL = 'slim-scroll -mx-4 max-h-[min(50dvh,26rem)] space-y-3 overflow-y-auto px-4 py-1';

/** The names of steps and triggers; one this version does not know keeps the word of the file. */
function usePlaceNames() {
  const t = useTranslations('Flows.builder');
  return {
    step: (type: string) => (t.has(`nodes.${type}.label`) ? t(`nodes.${type}.label`) : type),
    trigger: (type: string, channel?: ConversationChannel) => {
      const key = triggerTitleKey(type as FlowTriggerType, channel);
      return key && t.has(key) ? t(key) : type;
    },
  };
}

/** Each code has its own text; nothing of the answer is shown as it came. */
export function useFileErrorText() {
  const t = useTranslations('Flows.file.errors');
  const names = usePlaceNames();
  return ({ code, detail }: FileError) => t(code, {
    ...detail, size: FLOW_FILE_LIMITS.bytes / (1024 * 1024), max: detail.max ?? MAX, flow: detail.flow ?? '', number: detail.flow_number ?? 0,
    step: names.step(String(detail.step_type ?? '')), trigger: names.trigger(String(detail.trigger ?? '')), seconds: detail.retry_after_seconds ?? FLOW_FILE_LIMITS.sameFileSeconds,
  });
}

/** A window that stays while its request is on the way: the answer would be lost. */
function FileDialog({ open, onClose, title, desc, testId, children }: {
  open: boolean; onClose: () => void; title: string; desc: string; testId: string; children: (setBusy: (busy: boolean) => void) => React.ReactNode;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className="bg-popover text-popover-foreground sm:max-w-lg" data-testid={testId} data-support-area="automation.flow-files">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{desc}</DialogDescription>
        </DialogHeader>
        {open && children(setBusy)}
      </DialogContent>
    </Dialog>
  );
}

export interface SavableFlow { id: string; name: string; channel: 'whatsapp' | 'instagram' | 'any' }

/** `request`: the flows that are ticked when it opens; null is closed. `onStale`: a chosen flow is gone, so the list must be read again. */
export function SaveFlowsDialog({ request, flows, onClose, onStale }: { request: string[] | null; flows: SavableFlow[]; onClose: () => void; onStale: () => void }) {
  const t = useTranslations('Flows.file.save');
  return (
    <FileDialog open={request !== null} onClose={onClose} title={t('title')} desc={t('desc')} testId="flow-file-save">
      {(setBusy) => <SaveForm first={request ?? []} flows={flows} setBusy={setBusy} onClose={onClose} onStale={onStale} />}
    </FileDialog>
  );
}

function SaveForm({ first, flows, setBusy, onClose, onStale }: { first: string[]; flows: SavableFlow[]; setBusy: (busy: boolean) => void; onClose: () => void; onStale: () => void }) {
  const t = useTranslations('Flows.file.save');
  const errorText = useFileErrorText();
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set(first));
  const [query, setQuery] = useState('');
  /** A second click comes before the button is drawn again. */
  const sending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<FileError | null>(null);
  const id = useId();
  const ids = flows.filter((flow) => picked.has(flow.id)).map((flow) => flow.id);
  const shown = flows.filter((flow) => flow.name.toLowerCase().includes(query.trim().toLowerCase()));
  const full = ids.length >= MAX;
  const allShown = shown.length > 0 && shown.every((flow) => picked.has(flow.id));
  const change = (next: ReadonlySet<string>) => { setPicked(next); setError(null); };
  const toggle = (flow: string, on: boolean) => { const next = new Set(ids); if (on) next.add(flow); else next.delete(flow); change(next); };
  const toggleShown = () => {
    if (allShown) { change(new Set(ids.filter((flow) => !shown.some((s) => s.id === flow)))); return; }
    change(new Set([...ids, ...shown.map((flow) => flow.id).filter((flow) => !picked.has(flow))].slice(0, MAX)));
  };
  const save = async () => {
    if (sending.current || !ids.length) return;
    sending.current = true;
    setBusy(true);
    setSaving(true);
    setError(null);
    const answer = await saveFlowFile(ids);
    sending.current = false;
    setBusy(false);
    setSaving(false);
    if (!answer.ok) {
      setError(answer.error);
      if (answer.error.code === 'flow_not_found') onStale();
      return;
    }
    saveBlob(answer.value, `flows-${new Date().toLocaleDateString('sv')}.json`);
    toast.success(t('done', { count: ids.length }));
    onClose();
  };
  return (
    <>
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="text-muted-foreground pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2" aria-hidden />
          <Input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('find')} aria-label={t('find')} className="ps-8" />
        </div>
        <Button type="button" variant="ghost" disabled={saving || !shown.length || (full && !allShown)} onClick={toggleShown}>{t(allShown ? 'none' : 'all')}</Button>
      </div>
      <div className={SCROLL}>
        {shown.length === 0 ? <p className="text-muted-foreground py-6 text-center">{t('empty')}</p> : (
          <ul className={LIST}>
            {shown.map((flow) => {
              const on = picked.has(flow.id);
              return (
                <li key={flow.id}>
                  <label htmlFor={`${id}-${flow.id}`} className="hover:bg-muted/60 flex min-h-11 cursor-pointer items-center gap-3 px-3 has-data-disabled:cursor-not-allowed has-data-disabled:opacity-60">
                    <Checkbox id={`${id}-${flow.id}`} checked={on} disabled={saving || (full && !on)} onCheckedChange={(next) => toggle(flow.id, next === true)} />
                    <span className="text-foreground min-w-0 flex-1 py-1.5 break-words"><bdi>{flow.name}</bdi></span>
                    {flow.channel !== 'any' && <ChannelGlyph channel={flow.channel} />}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <p role="status" className="text-muted-foreground text-xs">{t('count', { count: ids.length, max: MAX })}{full && ` ${t('limit', { max: MAX })}`}</p>
      {error && <p role="alert" className="text-destructive text-[13px]">{errorText(error)}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={saving} onClick={onClose}>{t('cancel')}</Button>
        <Button type="button" focusableWhenDisabled className="aria-disabled:opacity-50" disabled={saving || !ids.length} onClick={() => void save()}>
          {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}{t('submit')}
        </Button>
      </DialogFooter>
    </>
  );
}

/** `onLoaded`: new drafts are there, or may be; the list reads them. */
export function LoadFlowsDialog({ open, onClose, onLoaded }: { open: boolean; onClose: () => void; onLoaded: () => void }) {
  const t = useTranslations('Flows.file.load');
  return (
    <FileDialog open={open} onClose={onClose} title={t('title')} desc={t('desc')} testId="flow-file-load">
      {(setBusy) => <LoadForm setBusy={setBusy} onClose={onClose} onLoaded={onLoaded} />}
    </FileDialog>
  );
}

function LoadForm({ setBusy, onClose, onLoaded }: { setBusy: (busy: boolean) => void; onClose: () => void; onLoaded: () => void }) {
  const t = useTranslations('Flows.file.load');
  const errorText = useFileErrorText();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<ChosenFile | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<FileError | null>(null);
  const [loaded, setLoaded] = useState<LoadedFlowRow[] | null>(null);
  const picks = useRef(0), sending = useRef(false);

  const pick = async (chosen: File | undefined) => {
    if (!chosen || sending.current) return;
    const mine = ++picks.current;
    const answer = await readChosenFile(chosen);
    if (mine !== picks.current) return;
    // A wrong file does not take away the right one chosen before.
    if (!answer.ok) { setError(answer.error); return; }
    setError(null);
    setFile(answer.value);
  };
  const load = async () => {
    if (sending.current || !file) return;
    sending.current = true;
    setBusy(true);
    setLoading(true);
    setError(null);
    const answer = await loadFlowFile(file.text);
    sending.current = false;
    setBusy(false);
    setLoading(false);
    if (answer.ok) setLoaded(answer.value); else setError(answer.error);
    if (answer.ok || answer.error.code === 'unclear' || answer.error.code === 'already_loaded') onLoaded();
  };
  if (loaded) return <LoadedList flows={loaded} onClose={onClose} />;
  return (
    <>
      <div className="bg-muted/60 flex flex-wrap items-center gap-3 rounded-xl p-3">
        <div className="min-w-0 flex-1" role="status">
          {file ? (
            <>
              <p className="text-foreground font-medium break-all"><bdi>{file.name}</bdi></p>
              <p className="text-muted-foreground text-xs">{t('found', { count: file.flows.length })}</p>
            </>
          ) : <p className="text-muted-foreground">{t('hint', { max: MAX, size: FLOW_FILE_LIMITS.bytes / (1024 * 1024) })}</p>}
        </div>
        <input ref={input} type="file" accept=".json,application/json" className="hidden" tabIndex={-1} aria-hidden
          onChange={(e) => { void pick(e.target.files?.[0]); e.target.value = ''; }} />
        <Button type="button" variant="outline" disabled={loading} onClick={() => input.current?.click()}><FileUp className="size-4" aria-hidden />{t(file ? 'change' : 'choose')}</Button>
      </div>
      {file && (
        <div className={SCROLL}>
          <ul className={LIST}>{file.flows.map((name, i) => <li key={i} className="text-foreground px-3 py-2.5 break-words"><bdi>{name}</bdi></li>)}</ul>
        </div>
      )}
      {error && <p role="alert" className="text-destructive text-[13px]">{errorText(error)}</p>}
      <DialogFooter>
        <Button type="button" variant="ghost" disabled={loading} onClick={onClose}>{t('cancel')}</Button>
        <Button type="button" focusableWhenDisabled className="aria-disabled:opacity-50" disabled={loading || !file} onClick={() => void load()}>
          {loading && <Loader2 className="size-4 animate-spin" aria-hidden />}{t(loading ? 'loading' : 'submit')}
        </Button>
      </DialogFooter>
    </>
  );
}

/** What was added, and what each new draft still needs. */
export function LoadedList({ flows, onClose }: { flows: LoadedFlowRow[]; onClose: () => void }) {
  const t = useTranslations('Flows.file.load');
  const title = useRef<HTMLHeadingElement>(null);
  // The button that was pressed is gone.
  useEffect(() => { title.current?.focus(); }, []);
  return (
    <>
      <h3 ref={title} tabIndex={-1} className="text-foreground font-semibold outline-none" data-testid="flow-file-loaded">{t('done', { count: flows.length })}</h3>
      <div className={SCROLL}>
        <ul className={LIST}>
          {flows.map((flow) => (
            <li key={flow.id} data-loaded-flow={flow.name}>
              <Link href={flowEditorPath(flow.channel, flow.id)} aria-label={t('openFlow', { name: flow.name })}
                className="hover:bg-muted/60 focus-visible:outline-primary flex min-h-11 items-center gap-2 px-3 py-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2">
                <ChannelGlyph channel={flow.channel} />
                <span className="text-foreground min-w-0 flex-1 font-medium break-words"><bdi>{flow.name}</bdi></span>
                <ChevronRight className="text-muted-foreground size-4 shrink-0 rtl:rotate-180" aria-hidden />
              </Link>
              <div className="px-3 pb-2.5">
                <p className={flow.missing.length ? 'text-xs font-medium text-amber-800 dark:text-amber-300' : 'text-muted-foreground text-xs'}>
                  {flow.missing.length ? t('missing', { count: flow.missing.length }) : t('complete')}
                </p>
                {flow.missing.length > 0 && (
                  <ul className="text-muted-foreground mt-1 space-y-0.5 text-xs">
                    {flow.missing.slice(0, MISSING_SHOWN).map((item, i) => <MissingLine key={i} item={item} channel={flow.channel} />)}
                    {flow.missing.length > MISSING_SHOWN && <li>{t('more', { count: flow.missing.length - MISSING_SHOWN })}</li>}
                  </ul>
                )}
              </div>
            </li>
          ))}
        </ul>
      </div>
      <DialogFooter><Button type="button" onClick={onClose}>{t('close')}</Button></DialogFooter>
    </>
  );
}

function MissingLine({ item, channel }: { item: MissingItem; channel: ConversationChannel }) {
  const t = useTranslations('Flows.file.load');
  const tFill = useTranslations('Flows.file.fill');
  const tKind = useTranslations('Flows.file.kinds');
  const names = usePlaceNames();
  const note = item.field.startsWith('notes.');
  const place = item.step_type ? names.step(item.step_type) : item.trigger ? names.trigger(item.trigger, channel) : t(note ? 'note' : 'flowItself');
  const number = entryNumber(item.field);
  const what = tKind(item.kind);
  return (
    <li className="break-words">
      <span className="text-foreground">{place}</span>{' · '}
      {number === null || note ? what : tFill('entry', { what, entry: number })}
      {item.name && <> “<bdi>{item.name}</bdi>”</>}{': '}{t(`reasons.${item.reason}`)}
    </li>
  );
}
