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
import { BarChart3, CalendarCheck, CreditCard, FlaskConical, Globe, Headset, Loader2, MessageSquare, Play, RotateCcw, Save, SendHorizontal, Settings2, ShoppingBag, Tag, TriangleAlert, Undo2, UserPlus, Workflow, type LucideIcon } from 'lucide-react';
import { AiSparkles } from '@/components/ui/ai-sparkles';

import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { OptionSelect } from '@/components/ui/option-select';
import { ContactPicker, type PickedContact } from '@/components/ui/contact-picker';
import { authFetch } from '@/lib/auth/client';
import type { DryRunInput, DryRunResult } from '@/lib/flows/dry-run';
import { returningRuleFields } from '@/lib/flows/conditions';
import { sendFailureNext } from '@/lib/flows/send-failure-port';
import { cn } from '@/lib/utils';
import { PHONE_H, PHONE_W, PhoneThread, branchLabel, useFitScale } from './flow-preview';
import { PHONE_SKIN, PhoneFrame, phoneSubtitleKey, type PhoneChannel } from './phone-frame';
import { useAuth } from '@/hooks/use-auth';
import { useFlowEditor } from './flow-editor-state';

interface VersionOption { id: string; version: number }

/** A small label over a field. */
const LABEL = 'text-muted-foreground text-xs font-medium';
/** The answers below the chat: chips like the Preview's. */
const chip = (channel: PhoneChannel) => cn('rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50', PHONE_SKIN[channel].choice);

/** Sends show the message they send; every action has its own icon and tint. */
const SENDS = new Set(['would_send_message', 'would_send_template', 'would_send_storefront_link']);
const SKY = 'bg-sky-500/12 text-sky-700 dark:text-sky-300';
const WOULD_LOOK: Record<string, { icon: LucideIcon; tone: string }> = {
  would_send_message: { icon: MessageSquare, tone: SKY },
  would_send_template: { icon: MessageSquare, tone: SKY },
  would_send_storefront_link: { icon: ShoppingBag, tone: SKY },
  would_call_api: { icon: Globe, tone: 'bg-violet-500/12 text-violet-700 dark:text-violet-300' },
  would_create_payment_link: { icon: CreditCard, tone: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  would_book: { icon: CalendarCheck, tone: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' },
  would_tag: { icon: Tag, tone: 'bg-amber-500/14 text-amber-700 dark:text-amber-300' },
  would_set_attribute: { icon: Save, tone: 'bg-amber-500/14 text-amber-700 dark:text-amber-300' },
  would_assign: { icon: UserPlus, tone: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
  would_handoff: { icon: Headset, tone: 'bg-rose-500/12 text-rose-700 dark:text-rose-300' },
  would_send_conversion: { icon: BarChart3, tone: 'bg-violet-500/12 text-violet-700 dark:text-violet-300' },
  would_connect_flow: { icon: Workflow, tone: 'bg-muted text-foreground' },
  would_reply_with_ai: { icon: AiSparkles, tone: 'bg-violet-500/12 text-violet-700 dark:text-violet-300' },
  default: { icon: Workflow, tone: 'bg-muted text-foreground' },
};

/**
 * The dry run side panel. Uncontrolled it brings its own button; given `open` the editor's ⋯ menu opens it
 * (header.tsx) and no button shows.
 */
export function DryRunPanel({ open: openProp, onOpenChange }: { open?: boolean; onOpenChange?: (open: boolean) => void } = {}) {
  const t = useTranslations('Flows.dryRun');
  const tPreview = useTranslations('Flows.builder.preview');
  const tc = useTranslations('Flows.conditions');
  const { flow, state, dirty, channelScope, sendFailurePath } = useFlowEditor();
  const { account } = useAuth();
  const phone: PhoneChannel = channelScope === 'instagram' ? 'instagram' : 'whatsapp';
  const skin = PHONE_SKIN[phone];
  const [ownOpen, setOwnOpen] = useState(false);
  const controlled = openProp !== undefined;
  const open = controlled ? openProp : ownOpen;
  const setOpen = (next: boolean) => (controlled ? onOpenChange?.(next) : setOwnOpen(next));
  const [source, setSource] = useState('draft');
  const [versions, setVersions] = useState<VersionOption[]>([]);
  const [contact, setContact] = useState<PickedContact | null>(null);
  const [apiPorts, setApiPorts] = useState<Record<string, string>>({});
  /** Steps whose send is simulated as refused (v1.3-f). */
  const [failNodes, setFailNodes] = useState<Record<string, boolean>>({});
  /** The kind of customer a "returning customer" condition sees; '' asks at that step (A05). */
  const [customer, setCustomer] = useState<'' | 'returning' | 'new'>('');
  const [inputs, setInputs] = useState<DryRunInput[]>([]);
  const [result, setResult] = useState<DryRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState('');
  const [openList, setOpenList] = useState<number | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  // After a run starts the settings fold into one row (Change opens them again), so the phone gets the height.
  const [editing, setEditing] = useState(false);
  // The sheet mounts its content after opening, so the chat area is kept as state and handed to the fit hook once it exists.
  const [traceEl, setTraceEl] = useState<HTMLDivElement | null>(null);
  const traceRef = useMemo(() => ({ current: traceEl }), [traceEl]);
  // The phone keeps its shape and scales to the room it has, as the Preview's does.
  const fitScale = useFitScale(traceRef, open && traceEl !== null);

  // The saved draft's API steps; the author may pick each one's result up front.
  const apiNodes = useMemo(() => state.nodes.filter((n) => n.node_type === 'api_request'), [state.nodes]);

  // Message steps whose Failed path is connected; the author may simulate a refused send.
  const failureNodes = useMemo(() => (sendFailurePath ? state.nodes.filter((n) => sendFailureNext(n)) : []), [sendFailurePath, state.nodes]);

  const asksReturning = useMemo(() => state.nodes.some((n) => returningRuleFields(n).length > 0), [state.nodes]);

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
    const failing = failureNodes.filter((n) => failNodes[n.node_key]).map((n) => n.node_key).slice(0, 100);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/dry-run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source,
          ...(contact ? { contact_id: contact.id } : {}),
          inputs: nextInputs,
          api_ports: apiPorts,
          ...(failing.length ? { fail_nodes: failing } : {}),
          ...(asksReturning && customer ? { returning: customer === 'returning' } : {}),
        }),
      });
      const json = (await res.json().catch(() => null)) as (DryRunResult & { error?: string }) | null;
      if (!res.ok || !json) {
        setError(typeof json?.error === 'string' ? json.error : t('failed'));
        return;
      }
      setInputs(nextInputs.slice(0, json.applied));
      setResult(json);
      setEditing(false);
    } catch {
      setError(t('failed'));
    } finally {
      setBusy(false);
    }
  }, [flow.id, source, contact, apiPorts, failureNodes, failNodes, asksReturning, customer, t]);

  const step = (input: DryRunInput) => {
    if (busy) return;
    setAnswer('');
    void run([...inputs, input]);
  };

  // Keep the newest step in view inside the phone (only the chat scrolls, not the panel).
  useEffect(() => {
    const chat = endRef.current?.parentElement;
    if (chat) chat.scrollTo?.({ top: chat.scrollHeight, behavior: 'smooth' });
  }, [result, busy]);

  const versionLabel = source === 'draft' ? t('sourceDraft') : source === 'published' ? t('sourcePublished')
    : t('sourceVersion', { version: versions.find((v) => v.id === source)?.version ?? '' });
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
      {!controlled && (
        <Button variant="ghost" size="sm" onClick={() => setOpen(true)} data-testid="dry-run-open" aria-label={t('open')} title={t('open')}>
          <FlaskConical className="h-3.5 w-3.5" />
          <span className="hidden @[96rem]:inline">{t('open')}</span>
        </Button>
      )}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent data-support-area="automation.flow-builder.test-run" side="right" size="xl" className="slim-scroll flex w-full flex-col gap-0 overflow-y-auto p-0 sm:grid sm:grid-cols-[minmax(0,1fr)_auto] sm:grid-rows-[auto_auto_minmax(0,1fr)] sm:overflow-hidden" data-testid="dry-run-panel">
          <SheetHeader className={cn('border-border flex-row gap-3 border-b px-4 pr-12 sm:col-start-1 sm:row-start-1 sm:pr-4', result ? 'items-center py-3' : 'items-start py-3.5')}>
            <span aria-hidden className="bg-primary-soft text-primary mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl">
              <FlaskConical className="size-[18px]" />
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <SheetTitle>{t('title')}</SheetTitle>
              <SheetDescription className={cn('text-[13px] leading-snug', result && 'sr-only')}>{t('subtitle')}</SheetDescription>
            </div>
          </SheetHeader>

          {/* What to walk: the version and who as, then Start. Once it runs: one row with what it walks and Change. */}
          {result && !editing ? (
            <div className="border-border flex flex-col gap-2 border-b px-4 py-2.5 sm:col-start-1 sm:row-start-2">
              <div className="flex items-center gap-2">
                <p className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
                  <span className="text-foreground font-medium">{versionLabel}</span>
                  <span aria-hidden className="px-1.5 opacity-50">·</span>
                  {contact ? (contact.name || contact.phone || t('unnamedContact')) : t('noContact')}
                </p>
                <Button variant="ghost" onClick={() => setEditing(true)} disabled={busy}>
                  <Settings2 className="size-4" />{t('change')}
                </Button>
                {inputs.length > 0 && (
                  <Button variant="ghost" size="icon" onClick={() => void run(inputs.slice(0, -1))} disabled={busy} aria-label={t('back')} title={t('back')}>
                    <Undo2 className="size-4" />
                  </Button>
                )}
                <Button onClick={() => void run([])} disabled={busy} data-testid="dry-run-start">
                  {busy ? <Loader2 className="size-4 animate-spin" /> : <RotateCcw className="size-4" />}{t('restart')}
                </Button>
              </div>
              {error && <p className="text-destructive text-xs" role="alert">{error}</p>}
            </div>
          ) : (
          <div className="border-border flex flex-col gap-3 border-b px-4 py-3.5 sm:col-start-1 sm:row-start-2">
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
            {asksReturning && (
              <div className="flex flex-col gap-1.5">
                <span className={LABEL}>{tc('systemFacts.returning')}</span>
                <OptionSelect className="w-full" value={customer} onValueChange={(value) => setCustomer(value as typeof customer)} aria-label={tc('systemFacts.returning')} options={[
                  { value: '', label: t('apiPortAsk') },
                  { value: 'returning', label: tc('returningYes') },
                  { value: 'new', label: tc('returningNo') },
                ]} />
              </div>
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
            {failureNodes.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className={LABEL}>{t('failNodes')}</span>
                {failureNodes.map((node) => (
                  <div key={node.node_key} className="flex items-center gap-2">
                    <code className="bg-muted max-w-[45%] shrink-0 truncate rounded-md px-1.5 py-0.5 text-[11px]">{node.node_key}</code>
                    <OptionSelect size="sm" className="min-w-0 flex-1" value={failNodes[node.node_key] ? 'fails' : 'sends'} aria-label={t('failNodeFor', { node: node.node_key })}
                      onValueChange={(value) => setFailNodes((f) => ({ ...f, [node.node_key]: value === 'fails' }))}
                      options={[{ value: 'sends', label: t('failSends') }, { value: 'fails', label: t('failFails') }]} />
                  </div>
                ))}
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
          )}

          {/* The walk in the same phone as the Preview, the whole handset on its own side, scaled to the window height. */}
          <div ref={setTraceEl} className="bg-card-2 border-border flex shrink-0 flex-col items-center gap-3 px-4 py-4 sm:col-start-2 sm:row-span-3 sm:row-start-1 sm:min-h-0 sm:overflow-hidden sm:border-l sm:px-8 sm:pt-12" data-testid="dry-run-trace">
            {result?.contact && (
              <p data-fit-reserve className="bg-card text-muted-foreground shrink-0 rounded-full px-3 py-1 text-center text-[11px] shadow-sm">
                {t('asContact', { name: result.contact.name || t('unnamedContact'), phone: result.contact.phone ?? '' })}
              </p>
            )}
            <div className="relative shrink-0" style={fitScale < 1 ? { width: PHONE_W * fitScale, height: PHONE_H * fitScale } : undefined}>
            <div style={fitScale < 1 ? { transform: `scale(${fitScale})`, transformOrigin: 'top left', width: PHONE_W } : undefined}>
            <PhoneFrame
              channel={phone}
              title={account?.name || tPreview('phoneBusiness')}
              subtitle={tPreview(phoneSubtitleKey(channelScope))}
              live
              footer={answerBar ? (
                <div className="flex flex-col gap-2">
                  {waiting?.kind === 'branch' && (
                    <>
                      <p className={cn('text-xs', skin.muted)}>{tPreview('chooseBranch')}</p>
                      <div className="flex flex-wrap gap-1.5">
                        {waiting.options.map((o) => (
                          <button key={o.id} type="button" className={chip(phone)} disabled={busy} onClick={() => step({ option_id: o.id })}>
                            {branchLabel(o.id, o.label, tPreview)}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  {/* A wait whose message isn't in the chat still answers from here. */}
                  {waiting && waiting.kind !== 'branch' && waiting.kind !== 'text' && liveId === undefined && waiting.options.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {waiting.options.map((o) => (
                        <button key={o.id} type="button" className={chip(phone)} disabled={busy} onClick={() => step({ option_id: o.id })}>{o.label}</button>
                      ))}
                    </div>
                  )}
                  {waiting && waiting.simulate.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {waiting.simulate.map((o) => (
                        <button key={o.id} type="button" className={cn(chip(phone), 'border-dashed')} disabled={busy} onClick={() => step({ option_id: o.id })}>
                          {tPreview(o.id === 'share' ? 'simulate.shareMedia' : o.id === 'submit' ? 'simulate.submitForm' : o.id === 'timeout' ? 'simulate.timeout' : 'simulate.exhausted')}
                        </button>
                      ))}
                    </div>
                  )}
                  {waiting?.kind === 'text' && (
                    <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (answer.trim()) step({ option_id: 'text', text: answer }); }}>
                      <input value={answer} onChange={(e) => setAnswer(e.target.value)} maxLength={1000} placeholder={tPreview('answerPlaceholder')} aria-label={tPreview('answerPlaceholder')}
                        className={cn('h-9 min-w-0 flex-1 rounded-full px-3.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary', skin.field)} />
                      <button type="submit" disabled={busy || !answer.trim()} aria-label={tPreview('send')}
                        className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-white disabled:opacity-40', phone === 'whatsapp' ? 'bg-[#00a884]' : 'bg-[#3797f0]')}>
                        <SendHorizontal className="h-4 w-4" />
                      </button>
                    </form>
                  )}
                </div>
              ) : undefined}
            >
              {!result && !busy && <p className={cn('px-4 py-8 text-center text-xs', skin.muted)}>{t('empty')}</p>}
              {result && (
                <PhoneThread
                  messages={result.trace}
                  channel={phone}
                  t={tPreview}
                  activeId={activeId}
                  openList={openList}
                  onToggleList={(id) => setOpenList((v) => (v === id ? null : id))}
                  // Buttons line up with waiting.options; list rows carry their own ids.
                  onPickButton={(i) => { const option = waiting?.options[i]; if (option) step({ option_id: option.id }); }}
                  onPickRow={(id) => step({ option_id: id })}
                />
              )}
              {busy && (
                <p className={cn('flex items-center justify-center gap-1.5 py-2 text-[11px]', skin.muted)}>
                  <Loader2 aria-hidden className="size-3.5 animate-spin" />{t('walking')}
                </p>
              )}
              {result?.ended && !busy && <p className={cn('pt-2 text-center text-[11px]', skin.muted)}>{t('ended')}</p>}
              {result && result.rejected_input !== null && !busy && (
                <p className="text-center text-[11px] text-amber-700 dark:text-amber-300">{t('inputRejected')}</p>
              )}
              <div ref={endRef} />
            </PhoneFrame>
            </div>
            </div>

          </div>

          {/* Beside the phone: every action the walk would take, and what blocks publishing. */}
          <div className="slim-scroll flex flex-col gap-3 px-4 py-4 sm:col-start-1 sm:row-start-3 sm:min-h-0 sm:overflow-y-auto">
            {/* Behind the scenes: every action the walk would take, in order, each with what it acts on. */}
            {result && result.notes.length > 0 && (
              <section className="flex flex-col gap-3">
                <div className="flex items-baseline justify-between gap-2">
                  <h3 className="text-foreground text-sm font-semibold">{t('wouldTitle')}</h3>
                  <span className="text-muted-foreground text-xs tabular-nums">{t('wouldCount', { count: result.notes.length })}</span>
                </div>
                <ol className="flex flex-col">
                  {result.notes.map((note, i) => {
                    const look = WOULD_LOOK[note.code] ?? WOULD_LOOK.default;
                    const Icon = look.icon;
                    const message = result.trace.find((m) => m.id === note.message_id);
                    const detail = SENDS.has(note.code) ? (message?.text || message?.header || '').trim() : '';
                    const last = i === result.notes.length - 1;
                    return (
                      <li key={i} data-testid="dry-run-would" className="relative flex gap-3 pb-3 last:pb-0">
                        {!last && <span aria-hidden className="bg-border absolute top-9 bottom-0 left-[15px] w-px" />}
                        <span aria-hidden className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg', look.tone)}>
                          <Icon className="size-4" />
                        </span>
                        <div className="bg-card-2 flex min-w-0 flex-1 flex-col gap-0.5 rounded-xl px-3 py-2">
                          <span className="text-foreground text-[13px] font-medium">{t(`would.${note.code}`, { ...note.params })}</span>
                          {detail && <span className="text-muted-foreground line-clamp-2 text-xs">“{detail}”</span>}
                          {note.node_key && <code className="text-muted-foreground/80 truncate text-[11px]">{note.node_key}</code>}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </section>
            )}

            {result && (errors.length > 0 || warnings.length > 0) && (
              <section className="bg-card-2 w-full rounded-2xl px-3.5 py-3 text-xs shadow-sm" data-testid="dry-run-issues">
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
              </section>
            )}
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
