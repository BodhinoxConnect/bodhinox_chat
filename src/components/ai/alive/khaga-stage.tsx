'use client';

// The top of AI → Agents: Khaga itself, awake or asleep, saying one thing at a time. What needs the person comes
// first, each with the one thing to do about it (set up, wake, reconnect, choose an agent, teach an answer), then
// what is true right now (from the agents list and the master switch). Below it, a field to ask it what a customer
// would ask: a question opens the test chat of the agent that answers first; nothing is sent to customers.

import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { ArrowUp } from 'lucide-react';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { Button, buttonVariants } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { STARTER_KEYS, type AgentView } from '@/components/ai/agents/agent-view';
import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';
import type { UnansweredQuestion } from '@/lib/ai/unanswered';
import { khagaNeeds, type KhagaNeed } from './khaga-needs';
import { KhagaOrb, type KhagaState } from './khaga-orb';
import styles from './khaga-alive.module.css';

/** What the test chat is doing, for the orb. */
export type AskPhase = 'thinking' | 'answered' | 'handover' | null;

/** One thing Khaga says. Every kind but 'fact' comes with something to do about it. */
type Thing = { line: string } & (KhagaNeed | { kind: 'setup' | 'wake' | 'fact'; id: string });

const JSON_HEADERS = { 'Content-Type': 'application/json' };

export function KhagaStage({ agents, view, phase, canEdit, canTest, onViewChange, onOpenSetup, onOpenChannels, onAsk, children }: {
  agents: AgentView[];
  /** The master switch's data; null while it loads. */
  view: AiChannelsView | null;
  phase: AskPhase;
  /** Admins: an answer they give is also taught to the agent. */
  canEdit: boolean;
  /** Agents and above: see and answer the questions Khaga could not. */
  canTest: boolean;
  /** The view after Khaga is woken. */
  onViewChange: (view: AiChannelsView) => void;
  onOpenSetup?: () => void;
  onOpenChannels?: () => void;
  /** Left out for people who may not test agents. */
  onAsk?: (agent: AgentView, text: string) => void;
  /** The master switch line. */
  children?: ReactNode;
}) {
  const t = useTranslations('AiStudio.alive');
  const ts = useTranslations('AiStudio.test');
  const tm = useTranslations('AiStudio.master');
  const tl = useTranslations('AgentLearnings');
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [beat, setBeat] = useState(0);
  const [poked, setPoked] = useState(false);
  const [turn, setTurn] = useState(0);
  const [said, setSaid] = useState('');
  // Open questions; null until the fetch settles.
  const [questions, setQuestions] = useState<UnansweredQuestion[] | null>(null);
  // The question whose answer form is open, and what was typed (kept per question, so nothing is lost).
  const [teaching, setTeaching] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [answerFocused, setAnswerFocused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [thanks, setThanks] = useState<string | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  // Where focus goes once it is on screen: only after the person's own press.
  const focusNext = useRef<'field' | 'action' | null>(null);

  // A failed fetch means no questions, quietly.
  const loadQuestions = useCallback(async () => {
    try {
      const res = await authFetch('/api/ai/unanswered?status=open&limit=25', { cache: 'no-store' });
      const data = await res.json().catch(() => ({}));
      setQuestions(res.ok ? data.items ?? [] : []);
    } catch {
      setQuestions([]);
    }
  }, []);
  useEffect(() => { if (canTest) void loadQuestions(); }, [canTest, loadQuestions]);

  const on = useMemo(() => agents.filter((a) => a.enabled), [agents]);
  const awake = !!view && view.ai_active && view.configured && view.plan_ai && on.length > 0;
  const answering = on[0] ?? agents[0];
  // Nothing is said until the questions are in, so the first line does not jump.
  const ready = !!view && (!canTest || questions !== null);

  // Only true lines: each one is left out when its numbers are not there.
  const things: Thing[] = [];
  if (view && ready) {
    if (!view.configured) {
      things.push({ kind: view.can_edit && onOpenSetup ? 'setup' : 'fact', id: 'setup', line: t('setup') });
    } else if (!awake) {
      // Waking is offered only when the switch is the one reason it sleeps.
      const wake = view.can_edit && view.plan_ai && !view.ai_active && on.length > 0;
      things.push({ kind: wake ? 'wake' : 'fact', id: 'asleep', line: t('asleep') });
    } else {
      for (const need of khagaNeeds(view, canTest ? questions ?? [] : [])) {
        if (need.kind === 'noAgent' && !onOpenChannels) continue;
        things.push({
          ...need,
          line: need.kind === 'question' ? t('unansweredLine')
            : t(need.kind === 'reconnect' ? 'reconnectLine' : 'noAgentLine', { name: need.account.name }),
        });
      }
      const sum = (key: 'handled' | 'solved') => agents.reduce((n, a) => n + (a.stats?.[key] ?? 0), 0);
      const handled = sum('handled');
      const top = [...on].sort((a, b) => (b.stats?.handled ?? 0) - (a.stats?.handled ?? 0))[0];
      const facts = [
        t('awake'),
        ...(handled > 0 ? [t('chats', { handled, solved: Math.min(sum('solved'), handled) })] : []),
        ...(on.length > 1 && top?.stats?.handled ? [t('busiest', { name: top.name, count: top.stats.handled })] : []),
        t('team', { count: on.length }),
      ];
      facts.forEach((line, i) => things.push({ kind: 'fact', id: `fact:${i}`, line }));
    }
  }

  // An open form holds its question on screen even if the list around it changes.
  const current = things.find((x) => x.id === teaching) ?? things[things.length ? turn % things.length : 0];
  const at = current ? things.indexOf(current) : 0;
  const shown = !phase && !thanks ? current : undefined;
  const question = shown?.kind === 'question' ? shown.question : null;
  const open = !!question && teaching === question.id;
  const draft = question ? drafts[question.id] ?? '' : '';

  const typing = focused && text.length > 0;
  const line = phase ? t(phase) : typing ? t('listening') : thanks ?? current?.line ?? '';
  // Two questions share one line: the thing's id keeps each telling its own.
  const telling = `${phase || typing || thanks ? '' : current?.id}:${line}`;
  const speaking = line !== '' && telling !== said;
  const state: KhagaState = phase === 'thinking' ? 'thinking' : typing || (open && answerFocused && draft) ? 'listening'
    : speaking && awake ? 'speaking' : awake || phase ? 'idle' : 'asleep';

  // It talks for as long as its words take to appear, then falls quiet.
  useEffect(() => {
    if (!line) return;
    const timer = setTimeout(() => setSaid(telling), 500 + line.split(' ').length * 130);
    return () => clearTimeout(timer);
  }, [line, telling]);

  // It tells each thing once by itself; after that a press on it asks for the next. With something to do, it waits.
  const quiet = phase !== null || typing || poked || thanks !== null || things.some((x) => x.kind !== 'fact') || turn >= things.length;
  useEffect(() => {
    if (quiet || things.length < 2) return;
    const timer = setTimeout(() => setTurn((n) => n + 1), 7000);
    return () => clearTimeout(timer);
  }, [quiet, things.length, turn]);

  useEffect(() => {
    if (!thanks) return;
    const timer = setTimeout(() => setThanks(null), 6000);
    return () => clearTimeout(timer);
  }, [thanks]);

  useEffect(() => {
    const target = focusNext.current === 'field' ? field.current
      : focusNext.current === 'action' ? actionRef.current ?? nextRef.current : null;
    if (!target) return;
    target.focus();
    focusNext.current = null;
  });

  const next = () => {
    setPoked(true);
    setBeat((n) => n + 1);
    setTeaching(null);
    // After the thank-you the next thing has already moved into this place.
    if (thanks) setThanks(null);
    else setTurn(at + 1);
  };

  const ask = (value: string) => {
    if (!answering || !onAsk || !value.trim() || phase === 'thinking') return;
    onAsk(answering, value.trim());
    setText('');
  };

  const wake = async () => {
    setBusy(true);
    try {
      const res = await authFetch('/api/ai/channels', { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ ai_active: true }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.view) { toast.error(data.error ?? tm('failed')); return; }
      // The button goes: focus moves on to what is there next.
      focusNext.current = 'action';
      setPoked(true);
      setTurn(0);
      onViewChange(data.view);
      toast.success(tm('toastOn'));
    } catch {
      toast.error(tm('failed'));
    } finally {
      setBusy(false);
    }
  };

  const closeForm = () => { focusNext.current = 'action'; setTeaching(null); };

  // The same calls as AI → Learnings: save the answer; admins then teach exactly what was saved.
  const teach = async (id: string) => {
    const answer = draft.trim();
    if (!answer || busy) return;
    setBusy(true);
    const post = async (body: Record<string, unknown>) => {
      const res = await authFetch(`/api/ai/unanswered/${encodeURIComponent(id)}`, { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify(body) });
      return { res, data: await res.json().catch(() => ({})) };
    };
    const fail = (data: { error?: unknown }) => { toast.error(typeof data.error === 'string' ? data.error : tl('actionFailed')); };
    // Saved but not searchable yet: no promise to remember it.
    let indexed = true;
    try {
      const saved = await post({ action: 'answer', answer });
      if (!saved.res.ok || !saved.data.question) { fail(saved.data); return; }
      if (canEdit) {
        const taught = await post({ action: 'promote', answer: saved.data.question.answer });
        if (taught.res.status === 409) {
          // An agent edited the answer in between: it is no longer open, so read the list again.
          toast.error(tl('answerChanged'));
          setTurn(at);
          setTeaching(null);
          await loadQuestions();
          return;
        }
        // The typed text stays; saving again edits the answer and teaches it.
        if (!taught.res.ok || !taught.data.documentId) { fail(taught.data); return; }
        indexed = taught.data.indexed !== false;
        if (!indexed) toast.success(tl('promotedNotIndexed'));
      }
      focusNext.current = 'action';
      setPoked(true);
      setTurn(at);
      setTeaching(null);
      setDrafts((d) => ({ ...d, [id]: '' }));
      setQuestions((all) => (all ?? []).filter((q) => q.id !== id));
      setThanks(indexed ? t(canEdit ? 'thanksAdmin' : 'thanksAgent') : null);
    } catch {
      toast.error(tl('actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const action = shown?.kind === 'setup' ? <Button ref={actionRef} type="button" onClick={onOpenSetup}>{t('openSetup')}</Button>
    : shown?.kind === 'wake' ? <Button ref={actionRef} type="button" disabled={busy} onClick={() => void wake()}>{t('wake')}</Button>
    // The same Settings tabs "Where the AI answers" links to.
    : shown?.kind === 'reconnect' ? <Link className={buttonVariants()} href={`/settings?tab=${shown.account.channel}`}>{t('reconnect')}</Link>
    : shown?.kind === 'noAgent' ? <Button ref={actionRef} type="button" onClick={onOpenChannels}>{t('chooseAgent')}</Button>
    : shown?.kind === 'question' ? (
      <Button ref={actionRef} type="button" onClick={() => { focusNext.current = 'field'; setTeaching(shown.id); }}>{t('teach')}</Button>
    ) : null;

  return (
    <section className={styles.stage} data-awake={awake || undefined} aria-label={t('label')} data-support-area="khaga-ai.agents.stage">
      <span aria-hidden className={styles.pool} />
      <button type="button" className={styles.poke} aria-label={t('poke')} onClick={next}>
        <KhagaOrb state={state} beat={beat} asking={!phase && !thanks && !!current && current.kind !== 'fact'}
          react={phase === 'answered' || phase === 'handover' ? phase : thanks ? 'answered' : null} />
      </button>
      <p className="sr-only" aria-live={poked || phase ? 'polite' : 'off'}>{line}{question && !typing ? ` ${question.question}` : ''}</p>
      <p aria-hidden className={styles.words}>
        {line.split(/\s+/).map((word, i) => <Fragment key={`${telling}-${i}`}><span style={{ animationDelay: `${i * 70}ms` }}>{word}</span>{' '}</Fragment>)}
      </p>

      {question && (
        <div className="mt-3 flex w-full max-w-sm flex-col items-center gap-1">
          <div aria-hidden className="max-w-full rounded-2xl rounded-es-md bg-muted px-4 py-2.5 text-start text-[15px]">
            <p className="line-clamp-3 break-words wrap-anywhere">{question.question}</p>
          </div>
          {question.occurrences > 1 && <p className="text-xs text-muted-foreground">{t('askedCount', { count: question.occurrences })}</p>}
        </div>
      )}

      {open && (
        <form className="mt-3 flex w-full max-w-sm flex-col gap-2"
          onSubmit={(e) => { e.preventDefault(); void teach(question.id); }}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || e.nativeEvent.isComposing || busy) return;
            e.preventDefault();
            e.stopPropagation();
            closeForm();
          }}>
          <Textarea ref={field} rows={3} maxLength={4000} readOnly={busy} value={draft}
            aria-label={tl('answerLabel')} placeholder={tl('answerPlaceholder')}
            onFocus={() => setAnswerFocused(true)} onBlur={() => setAnswerFocused(false)}
            onChange={(e) => { setDrafts((d) => ({ ...d, [question.id]: e.target.value })); setBeat((n) => n + 1); }}
            className="rounded-2xl border-border bg-muted px-4 py-3 text-start md:text-base dark:bg-muted" />
          <div className="flex flex-wrap items-center justify-center gap-2">
            <Button type="submit" disabled={busy || !draft.trim()}>{t('teachSave')}</Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={closeForm}>{t('cancel')}</Button>
          </div>
        </form>
      )}

      {!phase && !open && (
        <div className="mt-3 flex min-h-11 flex-wrap items-center justify-center gap-2">
          {action}
          {(thanks || things.length > 1) && <Button ref={nextRef} type="button" variant="ghost" onClick={next}>{t('next')}</Button>}
          {!thanks && things.length > 1 && <span className="text-xs tabular-nums text-muted-foreground">{t('count', { n: at + 1, total: things.length })}</span>}
        </div>
      )}

      {onAsk && answering && view?.configured && !open && (
        <div className="mt-4 flex w-full flex-col items-center gap-3">
          <form className={styles.ask} onSubmit={(e) => { e.preventDefault(); ask(text); }}>
            <input value={text} maxLength={300} aria-label={t('ask')} placeholder={t('ask')} aria-describedby="khaga-ask-hint"
              onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
              onChange={(e) => { setText(e.target.value); setBeat((n) => n + 1); }}
              className="h-13 w-full rounded-full bg-muted ps-5 pe-14 text-base text-foreground outline-none placeholder:text-muted-foreground" />
            <Button type="submit" size="icon" aria-label={t('send')} disabled={!text.trim() || phase === 'thinking'} className="absolute end-1.5 top-1.5 z-10 size-10 min-w-10 pointer-coarse:min-h-10 pointer-coarse:min-w-10">
              <ArrowUp aria-hidden />
            </Button>
          </form>
          <div className="flex max-w-full gap-2 overflow-x-auto [scrollbar-width:none]">
            {STARTER_KEYS[answering.role].map((key) => (
              <Button key={key} type="button" variant="outline" size="sm" disabled={phase === 'thinking'} onClick={() => ask(ts(`starters.${key}`))}>{ts(`starters.${key}`)}</Button>
            ))}
          </div>
          <p id="khaga-ask-hint" className="text-footnote text-muted-foreground">{t('askHint', { name: answering.name })}</p>
        </div>
      )}
      <div className="mt-6 w-full text-start">{children}</div>
    </section>
  );
}
