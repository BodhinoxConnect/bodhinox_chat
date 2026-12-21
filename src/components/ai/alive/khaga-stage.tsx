'use client';

// The top of AI → Agents: Khaga itself, awake or asleep, saying what is true right now (from the agents list
// and the master switch), and a field to ask it what a customer would ask. A question opens the test chat of
// the agent that answers first; nothing is sent to customers.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ArrowUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { STARTER_KEYS, type AgentView } from '@/components/ai/agents/agent-view';
import type { AiChannelsView } from '@/lib/ai/agent-accounts-view';
import { KhagaOrb, type KhagaState } from './khaga-orb';
import styles from './khaga-alive.module.css';

/** What the test chat is doing, for the orb. */
export type AskPhase = 'thinking' | 'answered' | 'handover' | null;

export function KhagaStage({ agents, view, phase, onAsk, children }: {
  agents: AgentView[];
  /** The master switch's data; null while it loads. */
  view: AiChannelsView | null;
  phase: AskPhase;
  /** Left out for people who may not test agents. */
  onAsk?: (agent: AgentView, text: string) => void;
  /** The master switch line. */
  children?: ReactNode;
}) {
  const t = useTranslations('AiStudio.alive');
  const ts = useTranslations('AiStudio.test');
  const [text, setText] = useState('');
  const [focused, setFocused] = useState(false);
  const [beat, setBeat] = useState(0);
  const [poked, setPoked] = useState(false);
  const [turn, setTurn] = useState(0);
  const [said, setSaid] = useState('');

  const on = useMemo(() => agents.filter((a) => a.enabled), [agents]);
  const awake = !!view && view.ai_active && view.configured && view.plan_ai && on.length > 0;
  const answering = on[0] ?? agents[0];

  // Only true lines: each one is left out when its numbers are not there.
  const facts = useMemo(() => {
    if (!view) return [];
    if (!view.configured) return [t('setup')];
    if (!awake) return [t('asleep')];
    const sum = (key: 'handled' | 'solved') => agents.reduce((n, a) => n + (a.stats?.[key] ?? 0), 0);
    const handled = sum('handled');
    const top = [...on].sort((a, b) => (b.stats?.handled ?? 0) - (a.stats?.handled ?? 0))[0];
    return [
      t('awake'),
      ...(handled > 0 ? [t('chats', { handled, solved: Math.min(sum('solved'), handled) })] : []),
      ...(on.length > 1 && top?.stats?.handled ? [t('busiest', { name: top.name, count: top.stats.handled })] : []),
      t('team', { count: on.length }),
    ];
  }, [agents, awake, on, t, view]);

  const typing = focused && text.length > 0;
  const line = phase ? t(phase) : typing ? t('listening') : facts.length ? facts[turn % facts.length] : '';
  const speaking = line !== '' && line !== said;
  const state: KhagaState = phase === 'thinking' ? 'thinking' : typing ? 'listening' : speaking && awake ? 'speaking'
    : awake || phase ? 'idle' : 'asleep';

  // It talks for as long as its words take to appear, then falls quiet.
  useEffect(() => {
    if (!line) return;
    const timer = setTimeout(() => setSaid(line), 500 + line.split(' ').length * 130);
    return () => clearTimeout(timer);
  }, [line]);

  // It tells each thing once by itself; after that a press on it asks for the next.
  const quiet = phase !== null || typing || poked || turn >= facts.length;
  useEffect(() => {
    if (quiet || facts.length < 2) return;
    const timer = setTimeout(() => setTurn((n) => n + 1), 7000);
    return () => clearTimeout(timer);
  }, [quiet, facts.length, turn]);

  const ask = (question: string) => {
    if (!answering || !onAsk || !question.trim() || phase === 'thinking') return;
    onAsk(answering, question.trim());
    setText('');
  };

  return (
    <section className={styles.stage} data-awake={awake || undefined} aria-label={t('label')} data-support-area="khaga-ai.agents.stage">
      <span aria-hidden className={styles.pool} />
      <button type="button" className={styles.poke} aria-label={t('poke')}
        onClick={() => { setPoked(true); setTurn((n) => n + 1); setBeat((n) => n + 1); }}>
        <KhagaOrb state={state} beat={beat} />
      </button>
      <p className="sr-only" aria-live={poked || phase ? 'polite' : 'off'}>{line}</p>
      <p aria-hidden className={styles.words}>
        {line.split(/(?<=\s)/).map((word, i) => <span key={`${line}-${i}`} style={{ animationDelay: `${i * 70}ms` }}>{word}</span>)}
      </p>

      {onAsk && answering && view?.configured && (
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
