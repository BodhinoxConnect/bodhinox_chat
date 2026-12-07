'use client';

/**
 * Dry run (Phase 12): walks the saved draft or a published version on the
 * server for an optional sample contact, and shows what WOULD happen. Nothing
 * is sent, saved, queued or fetched (src/lib/flows/dry-run.ts), so it is safe
 * on a live flow. The live test with test numbers (flow settings) is the one
 * that sends real messages.
 *
 * Step-through: every choice is appended to `inputs` and the whole walk is
 * re-run, so the server stays stateless. API ports can be picked up front.
 * The message being answered is live: its buttons and list rows answer the
 * wait, as in the Preview; a branch, a simulated share or a typed answer sits
 * below the chat.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CircleCheck, FlaskConical, Loader2, Play, RotateCcw, SendHorizontal, TriangleAlert, Undo2 } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { OptionSelect } from '@/components/ui/option-select';
import { ContactPicker, type PickedContact } from '@/components/ui/contact-picker';
import { authFetch } from '@/lib/auth/client';
import type { DryRunInput, DryRunResult, WouldNote } from '@/lib/flows/dry-run';
import { cn } from '@/lib/utils';
import { Bubble, branchLabel } from './flow-preview';
import { useFlowEditor } from './flow-editor-state';

interface VersionOption { id: string; version: number }

/** A small label over a field. */
const LABEL = 'text-muted-foreground text-xs font-medium';
/** The answers below the chat: chips like the Preview's. */
const CHIP = 'border-border bg-card text-foreground hover:bg-muted rounded-full border px-3 py-1.5 text-xs font-medium shadow-sm transition-colors focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50';

export function DryRunPanel() {
  const t = useTranslations('Flows.dryRun');
  const tPreview = useTranslations('Flows.builder.preview');
  const { flow, state, dirty } = useFlowEditor();
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState('draft');
  const [versions, setVersions] = useState<VersionOption[]>([]);
  const [contact, setContact] = useState<PickedContact | null>(null);
  const [apiPorts, setApiPorts] = useState<Record<string, string>>({});
  const [inputs, setInputs] = useState<DryRunInput[]>([]);
  const [result, setResult] = useState<DryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState('');
  const [openList, setOpenList] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);

  // The saved draft's API steps; the author may pick each one's result up front.
  const apiNodes = useMemo(() => state.nodes.filter((n) => n.node_type === 'api_request'), [state.nodes]);

  useEffect(() => {
    if (!open) return;
    let live = true;
    void authFetch(`/api/flows/${flow.id}/versions`).then(async (res) => {
      if (!res.ok || !live) return;
      const json = (await res.json()) as { versions?: VersionOption[] };
      if (live) setVersions(json.versions ?? []);
    }).catch(() => undefined);
    return () => { live = false; };
  }, [open, flow.id]);

  const run = useCallback(async (nextInputs: DryRunInput[]) => {
    setBusy(true);
    setError(null);
    setOpenList(null);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/dry-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          ...(contact ? { contact_id: contact.id } : {}),
          inputs: nextInputs,
          api_ports: apiPorts,
        }),
      });
      const json = (await res.json().catch(() => null)) as (DryRunResult & { error?: string }) | null;
      if (!res.ok || !json) {
        setError(typeof json?.error === 'string' ? json.error : t('failed'));
        return;
      }
      setInputs(nextInputs.slice(0, json.applied));
      setResult(json);
    } catch {
      setError(t('failed'));
    } finally {
      setBusy(false);
    }
  }, [flow.id, source, contact, apiPorts, t]);

  const step = (input: DryRunInput) => {
    if (busy) return;
    setAnswer('');
    void run([...inputs, input]);
  };

  // Keep the newest step in view, and the "walking" row while a step runs.
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: 'end', behavior: 'smooth' });
  }, [result, busy]);

  const notesByMessage = useMemo(() => {
    const map = new Map<number, WouldNote[]>();
    for (const note of result?.notes ?? []) map.set(note.message_id, [...(map.get(note.message_id) ?? []), note]);
    return map;
  }, [result]);

  const waiting = result?.waiting ?? null;
  // The message being answered: the newest one from the step the walk waits on. Only its buttons and list are live.
  const liveId = waiting ? [...(result?.trace ?? [])].reverse().find((m) => m.nodeKey === waiting.node_key)?.id : undefined;
  const activeId = busy ? undefined : liveId;
  const errors = (result?.issues ?? []).filter((i) => i.severity === 'error');
  const warnings = (result?.issues ?? []).filter((i) => i.severity === 'warning');
  // Answers that are not in a bubble: a branch, a simulated share or timeout, or a typed answer.
  const answerBar = !!waiting && (waiting.kind === 'branch' || waiting.kind === 'text' || waiting.simulate.length > 0 || liveId === undefined);

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)} data-testid="dry-run-open" aria-label={t('open')} title={t('open')}>
        <FlaskConical className="h-3.5 w-3.5" />
        <span className="hidden @[96rem]:inline">{t('open')}</span>
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" size="md" className="flex w-full flex-col gap-0 overflow-hidden p-0" data-testid="dry-run-panel">
          <SheetHeader className="border-border flex-row items-start gap-3 border-b px-4 py-3.5 pr-12">
            <span aria-hidden className="bg-primary-soft text-primary mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl">
              <FlaskConical className="size-[18px]" />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <SheetTitle>{t('title')}</SheetTitle>
              <SheetDescription className="text-[13px] leading-snug">{t('subtitle')}</SheetDescription>
            </div>
          </SheetHeader>

          {/* What to walk: the version and who as, then Start. */}
          <div className="border-border flex flex-col gap-3 border-b px-4 py-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className={LABEL}>{t('source')}</span>
                <OptionSelect className="w-full" value={source} onValueChange={setSource} aria-label={t('source')} options={[
                  { value: 'draft', label: t('sourceDraft') },
                  ...(versions.length > 0 ? [{ value: 'published', label: t('sourcePublished') }] : []),
                  ...versions.map((v) => ({ value: v.id, label: t('sourceVersion', { version: v.version }) })),
                ]} />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <span className={LABEL}>{t('contact')}</span>
                <ContactPicker value={contact} onChange={setContact} placeholder={t('contactSearch')} aria-label={t('contact')} />
              </div>
            </div>
            {source === 'draft' && dirty && (
              <p className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-2.5 py-2 text-xs text-amber-800 dark:text-amber-300">
                <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />{t('unsavedNote')}
              </p>
            )}
            {apiNodes.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className={LABEL}>{t('apiPorts')}</span>
                {apiNodes.map((node) => {
                  const routes = Array.isArray(node.config.routes) ? (node.config.routes as Array<{ status?: string }>) : [];
                  return (
                    <div key={node.node_key} className="flex items-center gap-2">
                      <code className="bg-muted max-w-[45%] shrink-0 truncate rounded-md px-1.5 py-0.5 text-[11px]">{node.node_key}</code>
                      <OptionSelect size="sm" className="min-w-0 flex-1" value={apiPorts[node.node_key] ?? ''} aria-label={t('apiPortFor', { node: node.node_key })}
                        onValueChange={(value) => setApiPorts((p) => {
                          const next = { ...p };
                          if (value) next[node.node_key] = value;
                          else delete next[node.node_key];
                          return next;
                        })}
                        options={[
                          { value: '', label: t('apiPortAsk') },
                          ...routes.map((r, i) => ({ value: `route:${i}`, label: r.status || `#${i + 1}` })),
                          { value: 'fallback', label: tPreview('branchFallback') },
                        ]} />
                    </div>
                  );
                })}
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button onClick={() => void run([])} disabled={busy} data-testid="dry-run-start">
                {busy ? <Loader2 className="size-4 animate-spin" /> : result ? <RotateCcw className="size-4" /> : <Play className="size-4" />}
                {result ? t('restart') : t('start')}
              </Button>
              {inputs.length > 0 && (
                <Button variant="ghost" onClick={() => void run(inputs.slice(0, -1))} disabled={busy}>
                  <Undo2 className="size-4" />
                  {t('back')}
                </Button>
              )}
            </div>
            {error && <p className="text-destructive text-xs" role="alert">{error}</p>}
          </div>

          {/* The walk, as the chat would read. */}
          <div className="slim-scroll bg-muted/60 flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-3 py-4" aria-live="polite" aria-busy={busy} data-testid="dry-run-trace">
            {!result && !busy && (
              <div className="m-auto flex max-w-[16rem] flex-col items-center gap-2 py-8 text-center">
                <span aria-hidden className="bg-card text-muted-foreground flex size-11 items-center justify-center rounded-full shadow-sm">
                  <FlaskConical className="size-5" />
                </span>
                <p className="text-muted-foreground text-[13px]">{t('empty')}</p>
              </div>
            )}
            {result?.contact && (
              <p className="bg-card/80 text-muted-foreground mx-auto rounded-full px-2.5 py-1 text-center text-[11px]">
                {t('asContact', { name: result.contact.name || t('unnamedContact'), phone: result.contact.phone ?? '' })}
              </p>
            )}
            {result?.trace.map((m) => (
              <div key={m.id} className="flex flex-col gap-1">
                <Bubble message={m} active={m.id === activeId} listOpen={openList === m.id}
                  onToggleList={() => setOpenList((v) => (v === m.id ? null : m.id))}
                  // Buttons line up with waiting.options; list rows carry their own ids.
                  onPickButton={(i) => { const option = waiting?.options[i]; if (option) step({ option_id: option.id }); }}
                  onPickRow={(id) => step({ option_id: id })}
                  t={tPreview} />
                {(notesByMessage.get(m.id) ?? []).map((note, i) => (
                  <span key={i} data-testid="dry-run-would" className={cn('self-start rounded-full border border-dashed border-sky-600/40 bg-sky-500/10 px-2 py-0.5 text-[11px] text-sky-800 dark:text-sky-300', m.from === 'customer' && 'self-end')}>
                    {t(`would.${note.code}`, { ...note.params })}
                  </span>
                ))}
              </div>
            ))}
            {busy && (
              <p className="text-muted-foreground flex items-center justify-center gap-1.5 py-2 text-xs">
                <Loader2 aria-hidden className="size-3.5 animate-spin" />{t('walking')}
              </p>
            )}
            {result?.ended && !busy && (
              <p className="mx-auto mt-1 flex items-center gap-1.5 rounded-full bg-emerald-500/10 px-3 py-1 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                <CircleCheck aria-hidden className="size-3.5" />{t('ended')}
              </p>
            )}
            {result && result.rejected_input !== null && !busy && (
              <p className="text-center text-xs text-amber-800 dark:text-amber-300">{t('inputRejected')}</p>
            )}
            <div ref={endRef} />
          </div>

          {/* How the customer answers, when not by tapping the message. */}
          {waiting && (
            <div className="border-border flex flex-col gap-2 border-t px-3 py-3">
              {!answerBar && <p className="text-muted-foreground text-center text-xs">{t('tapHint')}</p>}
              {waiting.kind === 'branch' && (
                <>
                  <p className="text-muted-foreground text-xs">{tPreview('chooseBranch')}</p>
                  <div className="flex flex-wrap gap-1.5">
                    {waiting.options.map((o) => (
                      <button key={o.id} type="button" className={CHIP} disabled={busy} onClick={() => step({ option_id: o.id })}>
                        {branchLabel(o.id, o.label, tPreview)}
                      </button>
                    ))}
                  </div>
                </>
              )}
              {/* A bubble that can't be shown live still answers from here. */}
              {waiting.kind !== 'branch' && waiting.kind !== 'text' && liveId === undefined && waiting.options.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {waiting.options.map((o) => (
                    <button key={o.id} type="button" className={CHIP} disabled={busy} onClick={() => step({ option_id: o.id })}>{o.label}</button>
                  ))}
                </div>
              )}
              {waiting.simulate.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {waiting.simulate.map((o) => (
                    <button key={o.id} type="button" className={cn(CHIP, 'border-dashed')} disabled={busy} onClick={() => step({ option_id: o.id })}>
                      {tPreview(o.id === 'share' ? 'simulate.shareMedia' : o.id === 'submit' ? 'simulate.submitForm' : o.id === 'timeout' ? 'simulate.timeout' : 'simulate.exhausted')}
                    </button>
                  ))}
                </div>
              )}
              {waiting.kind === 'text' && (
                <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (answer.trim()) step({ option_id: 'text', text: answer }); }}>
                  <Input value={answer} onChange={(e) => setAnswer(e.target.value)} maxLength={1000} placeholder={tPreview('answerPlaceholder')} aria-label={tPreview('answerPlaceholder')} className="rounded-full" />
                  <Button type="submit" size="icon" className="shrink-0 rounded-full" disabled={busy || !answer.trim()} aria-label={tPreview('send')}><SendHorizontal className="size-4" /></Button>
                </form>
              )}
            </div>
          )}

          {result && (errors.length > 0 || warnings.length > 0) && (
            <div className="border-border slim-scroll max-h-40 overflow-y-auto border-t px-4 py-3 text-xs" data-testid="dry-run-issues">
              <p className="mb-1.5 flex items-center gap-1.5 font-semibold">
                <TriangleAlert aria-hidden className={cn('size-3.5', errors.length > 0 ? 'text-destructive' : 'text-amber-600 dark:text-amber-400')} />
                {t('issuesTitle', { count: errors.length })}
              </p>
              <ul className="flex flex-col gap-1">
                {[...errors, ...warnings].map((issue, i) => (
                  <li key={i} className={issue.severity === 'error' ? 'text-destructive' : 'text-amber-800 dark:text-amber-300'}>
                    {issue.node_key ? <code className="bg-muted mr-1 rounded px-1 text-[10px]">{issue.node_key}</code> : null}
                    {issue.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
