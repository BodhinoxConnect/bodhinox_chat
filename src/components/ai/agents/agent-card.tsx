'use client';

// One AI agent as a card on AI → Agents: its Khaga floating in a dark window lit in its job's colour (asleep and
// unlit while it is off), inside a ring that fills with what it solves alone; then its name and job, its numbers,
// where and when it answers, Test and the menu. A press anywhere else on the card opens the editor.

import { useTranslations } from 'next-intl';
import { Clock, MessageSquare } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { KhagaPortrait } from '@/components/ai/alive/khaga-portrait';
import { cn } from '@/lib/utils';
import { agentCounts, BINDING_CHANNELS, type AiChannelsView } from '@/lib/ai/agent-accounts-view';
import { solvedPct, type AgentRole, type AgentView } from './agent-view';
import styles from './agent-card.module.css';

/** The light in its window. */
const LIGHT: Record<AgentRole, string> = { sales: '#FF9A2E', support: '#45AEFF', bookings: '#A98CFF', orders: '#35D8A4', general: '#FFC65C' };
const DOT = { whatsapp: 'bg-emerald-500', instagram: 'bg-pink-500', messenger: 'bg-blue-500' } as const;
const NUMBER = 'block text-[28px] leading-none font-semibold tracking-tight text-foreground tabular-nums mb-1';
const CHIP = 'inline-flex min-w-0 items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-foreground/80';

export function AgentCard({ agent, order, view, mood, testing, hours, switchDisabled, onEdit, onTest, onToggle, menu }: {
  agent: AgentView;
  order: number;
  /** For "WhatsApp 1 of 2"; null while it loads. */
  view: AiChannelsView | null;
  mood: 'asleep' | 'idle' | 'thinking';
  /** Its test chat is open. */
  testing: boolean;
  hours: string;
  switchDisabled: boolean;
  /** Left out for people who may not change agents. */
  onEdit?: () => void;
  /** Left out for people who may not test agents. */
  onTest?: () => void;
  onToggle: (on: boolean) => void;
  menu?: ReactNode;
}) {
  const t = useTranslations('AiStudio');
  const pct = solvedPct(agent.stats);
  const role = t(`agents.roles.${agent.role}`);
  return (
    <li
      className={cn('group/agent relative flex min-w-0 flex-col rounded-[24px] border border-separator bg-grouped-surface p-2 transition-[box-shadow,border-color] duration-200',
        onEdit && 'cursor-pointer hover:border-border hover:shadow-[0_14px_34px_-18px_rgb(0_0_0/.35)]', testing && 'border-primary/50!')}
      style={{ '--light': LIGHT[agent.role] } as CSSProperties}
      onClick={(e) => {
        // Only a press on the card itself: its own controls and the menu (drawn elsewhere on the page) act alone.
        const target = e.target as HTMLElement;
        if (!onEdit || !e.currentTarget.contains(target) || target.closest('button,a,input,[role="switch"]')) return;
        onEdit();
      }}>
      <div className={styles.window} data-lit={mood !== 'asleep' || undefined} data-busy={mood === 'thinking' || undefined}>
        <svg aria-hidden viewBox="0 0 160 160" className={styles.orbit}>
          <circle cx="80" cy="80" r="77" className={styles.dust} />
          <circle cx="80" cy="80" r="68" className={styles.track} />
          {!!pct && <circle cx="80" cy="80" r="68" pathLength="100" strokeDasharray={`${pct} 100`} className={styles.arc} />}
        </svg>
        <KhagaPortrait state={mood} order={order} className="size-[104px]!" />
        {agent.is_default && <span className="absolute start-3 top-3 rounded-full bg-white/12 px-2.5 py-1 text-xs font-medium text-white/85">{t('agents.defaultBadge')}</span>}
        <Switch checked={agent.enabled} disabled={switchDisabled} aria-label={t('agents.toggleLabel', { name: agent.name })}
          className="absolute! end-3.5 top-3.5 data-[unchecked]:bg-white/20 focus-visible:ring-offset-0" onCheckedChange={onToggle} />
      </div>

      <div className="flex min-w-0 flex-1 flex-col px-2.5 pt-4 pb-2">
      <div className="flex min-w-0 items-center">
        {onEdit ? (
          <button type="button" onClick={onEdit} title={agent.instructions || undefined}
            className="-my-1 min-w-0 truncate rounded-sm py-1 text-start text-[19px] leading-tight font-semibold tracking-tight outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring">
            {agent.name}
          </button>
        ) : <strong title={agent.instructions || undefined} className="min-w-0 truncate text-[19px] leading-tight font-semibold tracking-tight">{agent.name}</strong>}
      </div>
      <p className="mt-0.5 truncate text-sm text-muted-foreground">
        {agent.tone ? t('agents.roleTone', { role, tone: t(`agents.tones.${agent.tone}`) }) : t('agents.roleOnly', { role })}
      </p>
      {agent.synthetic && <p className="mt-1 text-xs text-muted-foreground">{t('agents.legacyHint')}</p>}

      {agent.stats && (
        <p className="mt-3.5 flex items-end gap-6 text-[13px] leading-tight text-muted-foreground">
          <span title={pct === null ? undefined : t('agents.solved')}><b className={NUMBER}>{pct === null ? t('agents.newLabel') : `${pct}%`}</b> {pct === null ? t('agents.noChats') : t('agents.rowSolved')}</span>
          {pct !== null && <span title={t('agents.handled')}><b className={NUMBER}>{agent.stats.handled.toLocaleString()}</b> {t('agents.rowHandled')}</span>}
        </p>
      )}

      <div className="mt-4 mb-4 flex flex-wrap gap-1.5">
        {[...BINDING_CHANNELS, 'messenger' as const].map((c) => {
          // Counts once the numbers and accounts are known; a channel with none on is left out.
          const count = view ? agentCounts(view, agent.id)[c] : null;
          // Messenger only with its count: an agent keeps the channel while Messenger is off.
          if (count ? count.on === 0 : c === 'messenger' || !agent.channels.includes(c)) return null;
          return (
            <span key={c} className={CHIP} data-testid={`agent-count-${c}`}>
              <span aria-hidden className={cn('size-1.5 rounded-full', DOT[c])} />
              {count ? t('agents.count', { channel: t(`agents.channels.${c}`), on: count.on, total: count.total }) : t(`agents.channels.${c}`)}
            </span>
          );
        })}
        <span className={CHIP}><Clock className="size-3" aria-hidden />{hours}</span>
      </div>

      {(onTest || menu) && (
        <div className="mt-auto flex items-center gap-2">
          {onTest && <Button type="button" variant="outline" className="min-w-0 flex-1 pointer-coarse:min-h-11" onClick={onTest}><MessageSquare aria-hidden />{t('agents.test')}</Button>}
          {menu}
        </div>
      )}
      </div>
    </li>
  );
}
