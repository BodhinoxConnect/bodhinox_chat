'use client';

// Advisory lead score next to a contact's name in the contacts list. The
// scores of the contacts on screen are read in one request (at most 100 ids)
// for agents and above; viewers, restricted members and workspaces without
// assessments see nothing. A score is computed in code from qualification
// signals and CRM facts, never by the model; a health topic shows a
// route-to-staff marker instead.

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Flame, ShieldAlert, Snowflake, Sun } from 'lucide-react';
import { authFetch } from '@/lib/auth/client';
import { useCan } from '@/hooks/use-can';
import { leadTemperature, type LeadTemperature } from '@/lib/ai/assess/temperature';
import { cn } from '@/lib/utils';

export interface LeadScoreEntry {
  conversation_id: string;
  intent: string;
  intent_confidence: number;
  lead_score: number | null;
  source: 'model' | 'deterministic';
  route_to_staff: boolean;
  created_at: string;
}

const MAX_IDS = 100;

/**
 * The stored assessments of the given contacts, keyed by contact id (empty when unavailable), and whether this member
 * may use scores: only the server knows 'ai.assist' (a role can be restricted), so it is false until it has answered.
 */
export function useLeadScores(contactIds: readonly string[]): { scores: Record<string, LeadScoreEntry>; allowed: boolean } {
  const canUse = useCan('send-messages', 'chats');
  const [scores, setScores] = useState<Record<string, LeadScoreEntry>>({});
  const [allowed, setAllowed] = useState(false);
  const key = contactIds.slice(0, MAX_IDS).join(',');
  useEffect(() => {
    if (!canUse || !key) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await authFetch(`/api/ai/assess/contacts?ids=${encodeURIComponent(key)}`);
        if (!cancelled && (res.ok || res.status === 403)) setAllowed(res.ok);
        if (!res.ok) return;
        const body = (await res.json()) as { assessments?: Record<string, LeadScoreEntry> };
        if (!cancelled) setScores(body.assessments ?? {});
      } catch {
        // Advisory only: no scores on a failed read.
      }
    })();
    return () => { cancelled = true; };
  }, [canUse, key]);
  return { scores: canUse && key ? scores : {}, allowed: canUse && allowed };
}

export { leadTemperature, type LeadTemperature };
/** The look of each temperature. Shared by the list chip and the panel ring. */
export const TEMPERATURE_STYLE: Record<LeadTemperature, { chip: string; ring: string; icon: typeof Flame }> = {
  hot: { chip: 'bg-orange-500/12 text-orange-700 ring-orange-500/25 dark:text-orange-300', ring: '#f97316', icon: Flame },
  warm: { chip: 'bg-amber-400/15 text-amber-700 ring-amber-500/25 dark:text-amber-300', ring: '#f59e0b', icon: Sun },
  cold: { chip: 'bg-sky-500/10 text-sky-700 ring-sky-500/20 dark:text-sky-300', ring: '#38bdf8', icon: Snowflake },
};

/** A small lead-score badge (or the route-to-staff marker); nothing without an assessment. */
export function LeadScoreCell({ entry }: { entry: LeadScoreEntry | undefined }) {
  const t = useTranslations('AiAssessment');
  if (!entry) return null;
  const intent = t.has(`intents.${entry.intent}`) ? t(`intents.${entry.intent}`) : entry.intent;
  if (entry.route_to_staff)
    return (
      <span className="text-destructive ms-2 inline-flex align-middle" title={t('routeToStaff')} aria-label={t('routeToStaff')}>
        <ShieldAlert className="size-3.5" aria-hidden />
      </span>
    );
  if (entry.lead_score === null) return null;
  const temp = TEMPERATURE_STYLE[leadTemperature(entry.lead_score)];
  const Icon = temp.icon;
  return (
    <span
      data-lead-temperature={leadTemperature(entry.lead_score)}
      className={cn('ms-2 inline-flex items-center gap-0.5 rounded-full py-0.5 pe-1.5 ps-1 align-middle text-xs font-semibold ring-1', temp.chip)}
      title={t('leadScoreTitle', { score: entry.lead_score, intent })}
      aria-label={t('leadScoreTitle', { score: entry.lead_score, intent })}
    >
      <Icon className="size-3" aria-hidden />
      <span>{entry.lead_score}</span>
    </span>
  );
}
