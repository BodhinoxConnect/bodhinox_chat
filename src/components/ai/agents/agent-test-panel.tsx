'use client';

// Test chat for one agent (AI page, Agents tab): docked beside the agent cards
// on large windows, else a floating panel pinned to the screen (in the body, so
// the page's own layout cannot stretch or scroll it). Each turn runs the same
// decision path as the live auto-reply (POST /api/ai/playground with the
// agent's id): its instructions, tone and handoff rules, the knowledge base
// and the confidence check. Nothing is sent to customers. A handover is shown
// as an event in words ("Would send" or why a person would take over) and
// a handover locks the chat until "Start again"; each answer names the
// knowledge it came from, with the model and timing details underneath.

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslations } from 'next-intl';
import { ArrowUp, RotateCcw, X } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { Button } from '@/components/ui/button';
import { PhoneFrame } from '@/components/ui/phone-frame';
import { cn } from '@/lib/utils';
import { KhagaMini } from '@/components/ai/alive/khaga-mini';
import type { AskPhase } from '@/components/ai/alive/khaga-stage';
import alive from '@/components/ai/alive/khaga-alive.module.css';
import { STARTER_KEYS, type AgentView } from './agent-view';

interface Turn {
  kind: 'me' | 'ai' | 'event';
  text: string;
  sources?: string[];
  details?: string;
  /** The buttons or list rows under an answer. */
  options?: string[];
  /** An event that is not a handover (e.g. "Would send"). */
  tone?: 'ok';
}

const OUTCOME_KEYS = {
  handoff_keyword: 'keyword', max_turns: 'turns', low_score: 'lowScore', no_knowledge: 'noKnowledge',
  no_answer: 'noAnswer', handoff: 'modelAsked', empty: 'empty',
} as const;
export type HandoffOutcome = (typeof OUTCOME_KEYS)[keyof typeof OUTCOME_KEYS] | 'unsure';

/** The playground's handoff reason as the key of its plain-words outcome (AiConfidence.outcome). */
export function handoffKey(reason: unknown): HandoffOutcome {
  return typeof reason === 'string' && Object.hasOwn(OUTCOME_KEYS, reason) ? OUTCOME_KEYS[reason as keyof typeof OUTCOME_KEYS] : 'unsure';
}

export function AgentTestPanel({ agent, docked, asked = null, onPhase, onClose }: {
  agent: AgentView;
  /** Beside the cards (the window is large enough), else floating over the page. */
  docked: boolean;
  /** A question typed on the page's stage: sent once, as if typed here. */
  asked?: { text: string } | null;
  /** Tells the stage what is happening, so Khaga can think and answer along. */
  onPhase?: (phase: AskPhase) => void;
  onClose: () => void;
}) {
  const t = useTranslations('AiStudio.test');
  const tp = useTranslations('Agents.playground');
  const to = useTranslations('AiConfidence.outcome');
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [handed, setHanded] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => { box.current?.scrollTo({ top: box.current.scrollHeight }); }, [turns, sending]);
  // Without scrolling: Khaga above stays in view while it thinks.
  useEffect(() => { field.current?.focus({ preventScroll: true }); }, [agent.id]);
  // Floating, the panel covers the page: Escape closes it like a sheet.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role="dialog"], [role="menu"]')) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const reset = () => { onPhase?.(null); setTurns([]); setHanded(false); setError(''); setInput(''); requestAnimationFrame(() => field.current?.focus()); };

  const send = async (raw: string) => {
    const text = raw.trim();
    if (!text || sending || handed) return;
    const history = [...turns, { kind: 'me' as const, text }];
    setTurns(history);
    setInput('');
    setSending(true);
    onPhase?.('thinking');
    let phase: AskPhase = null;
    setError('');
    try {
      const res = await authFetch('/api/ai/playground', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // The legacy stand-in has no row: the playground then tests the workspace's own (legacy) agent.
          agent_id: agent.synthetic ? null : agent.id,
          messages: history.filter((m) => m.kind !== 'event' && m.text).map((m) => ({ role: m.kind === 'me' ? 'user' : 'assistant', content: m.text })),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.code === 'ai_not_configured' ? tp('notConfigured') : data.error ?? tp('noReply'));
        setTurns(turns);
        setInput(text);
        return;
      }
      const d = data.diagnostics;
      const details = d ? tp('responseDetails', {
        model: d.model, count: d.knowledgeMatches, seconds: (d.totalMs / 1000).toFixed(1),
        retrieval: (d.retrievalMs / 1000).toFixed(1), generation: (d.generationMs / 1000).toFixed(1),
      }) : undefined;
      const next: Turn[] = [...history];
      if (data.handoff) {
        next.push({ kind: 'ai', text: t('handoverReply'), details });
        next.push({ kind: 'event', text: to(handoffKey(data.reason)) });
        setHanded(true);
        phase = 'handover';
      } else {
        phase = 'answered';
        const rich = data.rich as { kind: 'buttons' | 'saved_message' | 'template' | 'file'; name: string | null; text: string; options: string[] } | undefined;
        next.push({ kind: 'ai', text: rich ? rich.text : typeof data.reply === 'string' ? data.reply : '', options: rich?.options, sources: Array.isArray(data.sources) ? data.sources : [], details });
        // The outcome in words: what the live agent would do with this answer.
        next.push({ kind: 'event', text: rich?.name ? t(rich.kind === 'template' ? 'wouldSendTemplate' : rich.kind === 'file' ? 'wouldSendFile' : 'wouldSendSaved', { name: rich.name }) : to('wouldSend'), tone: 'ok' });
      }
      setTurns(next);
    } catch {
      setError(tp('unreachable'));
      setTurns(turns);
      setInput(text);
    } finally {
      setSending(false);
      onPhase?.(phase);
    }
  };

  const handled = useRef<object | null>(null);
  const sendNow = useRef(send);
  useEffect(() => { sendNow.current = send; });
  useEffect(() => {
    if (!asked || handled.current === asked) return;
    handled.current = asked;
    void sendNow.current(asked.text);
  }, [asked]);

  const panel = (
    <aside aria-label={t('panelLabel', { name: agent.name })} data-thinking={sending || undefined}
      className={cn(alive.edge, 'flex flex-col bg-card', docked
        ? 'sticky top-4 h-[min(calc(100dvh-14.25rem),49.5rem)] rounded-[26px] border border-border'
        : 'fixed inset-0 z-50 duration-300 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-right-8 sm:inset-y-2.5 sm:right-2.5 sm:left-auto sm:w-[384px] sm:rounded-[26px] sm:shadow-[var(--window-rim),0_24px_80px_-12px_rgb(0_0_0/.34)]')}>
      <header className="flex items-center gap-2.5 p-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <KhagaMini state={sending ? 'thinking' : 'idle'} />
        <div className="min-w-0 flex-1">
          <strong className="block truncate text-[15px] leading-tight font-semibold">{t('panelLabel', { name: agent.name })}</strong>
          <span className="block truncate text-xs text-muted-foreground">{t('safe')}</span>
        </div>
        {turns.length > 0 && !handed && (
          <Button type="button" variant="secondary" size="icon-sm" className="rounded-full" aria-label={t('reset')} title={t('reset')} onClick={reset} disabled={sending}>
            <RotateCcw aria-hidden />
          </Button>
        )}
        <Button type="button" variant="secondary" size="icon-sm" className="rounded-full" aria-label={t('close')} title={t('close')} onClick={onClose}>
          <X aria-hidden />
        </Button>
      </header>

      {/* The shared phone preview: the chat as the customer would see it, in a real iPhone's proportions, as
          large as the panel allows. */}
      <div className="slim-scroll min-h-0 flex-1 overflow-y-auto px-3 pb-3 [container-type:size]">
        <PhoneFrame who={agent.name} subtitle={t('phoneSubtitle')} fill live bodyRef={box} className="aspect-[715/1496] h-auto w-[min(100cqw,340px,max(264px,calc(100cqh*715/1496)))] max-w-none"
          footer={(
            <div className="space-y-2">
              {error && <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-[13px] text-destructive">{error}</p>}
              <form className="flex items-center gap-1.5" onSubmit={(e) => { e.preventDefault(); void send(input); }}>
                <input ref={field} value={input} maxLength={300} disabled={handed} aria-label={t('inputLabel')}
                  placeholder={handed ? t('lockedPlaceholder') : t('placeholder')}
                  className="h-9 min-w-0 flex-1 rounded-full border border-border bg-card px-3.5 text-sm text-foreground outline-none transition-colors duration-150 placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/30 disabled:bg-muted"
                  onChange={(e) => setInput(e.target.value)} />
                {handed ? (
                  <Button type="button" size="sm" variant="outline" onClick={reset}>{t('reset')}</Button>
                ) : (
                  <Button type="submit" size="icon" className="shrink-0 rounded-full" aria-label={t('send')} disabled={!input.trim() || sending}>
                    <ArrowUp aria-hidden />
                  </Button>
                )}
              </form>
            </div>
          )}>
          {turns.length === 0 && (
            // Before the first message: what this is, and questions to try with one tap.
            <div className="my-auto flex flex-col items-center gap-2">
              <p className="px-2 pb-1 text-center text-[13px] leading-snug text-black/60 dark:text-white/60">
                {t('hint', { name: agent.name })}{agent.enabled ? '' : ` ${t('hintOff')}`}
              </p>
              {STARTER_KEYS[agent.role].map((key) => (
                <button key={key} type="button" disabled={sending}
                  className="min-h-9 max-w-full rounded-full bg-card px-3.5 py-1.5 text-[13px] font-medium text-primary shadow-sm transition-[scale,background-color] duration-150 outline-none hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring/50 active:scale-97 pointer-coarse:min-h-11"
                  onClick={() => void send(t(`starters.${key}`))}>
                  {t(`starters.${key}`)}
                </button>
              ))}
            </div>
          )}
          {turns.map((m, i) => m.kind === 'event' ? (
            <p key={i} className={cn('my-2 self-center rounded-full px-3 py-1 text-center text-xs font-medium',
              m.tone === 'ok' ? 'bg-emerald-500/10 text-emerald-800 dark:text-emerald-200' : 'bg-amber-500/10 text-amber-800 dark:text-amber-200')}>{m.text}</p>
          ) : (
            <div key={i} className={cn('flex max-w-[86%] flex-col', m.kind === 'me' ? 'mt-2 self-end items-end' : 'self-start items-start')}>
              <p className={cn('rounded-2xl px-3 py-1.5 text-[13px] leading-relaxed whitespace-pre-wrap break-words shadow-sm',
                m.kind === 'me' ? 'rounded-br-sm bg-primary text-primary-foreground' : 'rounded-bl-sm bg-card text-foreground')}>
                {m.text}
              </p>
              {!!m.options?.length && (
                <span className="mt-1.5 flex flex-wrap gap-1.5">
                  {m.options.map((option, n) => (
                    <Button key={n} type="button" size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal pointer-coarse:min-h-11"
                      disabled={sending || handed} onClick={() => void send(option)}>{option}</Button>
                  ))}
                </span>
              )}
              {m.kind === 'ai' && !!m.sources?.length && (
                <span className="mt-1 text-xs text-black/60 dark:text-white/60">{t('from', { source: m.sources.join(', ') })}</span>
              )}
              {m.kind === 'ai' && m.details && <span className="mt-0.5 text-xs text-black/60 dark:text-white/60">{m.details}</span>}
            </div>
          ))}
          {sending && (
            <div className="inline-flex items-center gap-2 self-start rounded-2xl rounded-bl-sm bg-card px-3 py-2 text-xs text-muted-foreground" aria-label={t('typing')}>
              <KhagaMini state="thinking" className="-my-1.5 -ms-2 scale-65" /> {t('typing')}
            </div>
          )}
        </PhoneFrame>
      </div>
    </aside>
  );
  return docked ? panel : createPortal(panel, document.body);
}
