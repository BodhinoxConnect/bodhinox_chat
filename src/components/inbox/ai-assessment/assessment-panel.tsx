'use client';

// Advisory AI assessment of the open conversation, in the contact sidebar.
// Shows the intent, a lead score computed in code, the qualification signals
// and when it was assessed. It never changes anything: tags and deals stay
// the human's job through the existing CRM controls. A health topic raises a
// route-to-staff banner. Hidden for viewers, for a member whose role is
// restricted from 'ai.assist', and when the workspace has assessments off and
// none was ever stored.

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Check, Info, RefreshCw, ShieldAlert } from 'lucide-react';
import { KhagaIcon } from '@/components/agents/khaga-icon';
import { leadTemperature, TEMPERATURE_STYLE } from '@/components/contacts/lead-score-cell';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { authFetch } from '@/lib/auth/client';
import { useCan } from '@/hooks/use-can';
import { Button } from '@/components/ui/button';

export interface AssessmentPanelData {
  intent: string;
  intent_confidence: number;
  lead_score: number | null;
  source: 'model' | 'deterministic';
  rationale: string;
  created_at: string;
  qualification: Record<string, unknown> & { route_to_staff?: boolean };
}

/** Re-reads after a queued refresh, until the stored assessment changes. */
export const REFRESH_POLL_DELAYS_MS = [3000, 6000, 12000] as const;

/**
 * Calls `read` after each delay (cumulative) until it reports a created_at
 * other than `before`. Returns a cancel function (unmount, conversation switch).
 */
export function pollAfterRefresh(
  read: () => Promise<string | null | undefined>,
  before: string | null,
  delays: readonly number[] = REFRESH_POLL_DELAYS_MS,
  schedule: (fn: () => void, ms: number) => unknown = setTimeout,
  cancelTimer: (handle: unknown) => void = (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
): () => void {
  let cancelled = false;
  let handle: unknown = null;
  const step = (i: number) => {
    if (cancelled || i >= delays.length) return;
    handle = schedule(async () => {
      if (cancelled) return;
      const after = await read().catch(() => undefined);
      if (!cancelled && (after === undefined || after === before)) step(i + 1);
    }, delays[i]);
  };
  step(0);
  return () => { cancelled = true; if (handle !== null) cancelTimer(handle); };
}

const SIGNALS = ['asked_price', 'purchase_intent', 'booking_intent', 'timeline_mentioned', 'budget_mentioned', 'decision_maker', 'complaint'] as const;

interface AssessmentPanelProps {
  conversationId: string | null | undefined;
  /** Changes when new messages arrive, to re-read the stored assessment. */
  refreshToken?: string | number;
}

/** What the assessment shows: null while unread, hidden or off with nothing stored. */
export interface AssessmentReading {
  enabled: boolean;
  assessment: AssessmentPanelData | null;
  busy: boolean;
  refresh: () => void;
}

/** Reads the stored assessment of a conversation and offers a refresh (queued; re-read until it lands). */
export function useAssessment(conversationId: string | null | undefined, refreshToken?: string | number): AssessmentReading | null {
  const t = useTranslations('AiAssessment');
  const canUse = useCan('send-messages');
  const [state, setState] = useState<{ enabled: boolean; assessment: AssessmentPanelData | null } | null>(null);
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const stopPolling = useRef<(() => void) | null>(null);

  // Clear only when the conversation changes. A new message re-reads in
  // place, so the panel (and its role="alert" banner) is not unmounted and
  // announced again on every message.
  const [shownFor, setShownFor] = useState(conversationId);
  if (shownFor !== conversationId) {
    setShownFor(conversationId);
    setState(null);
    setHidden(false);
  }

  /** Reads the stored assessment; returns its created_at (null when none, undefined when unread). */
  const load = useCallback(async (): Promise<string | null | undefined> => {
    if (!conversationId || !canUse) return undefined;
    const current = ++request.current;
    try {
      const res = await authFetch(`/api/ai/assess/conversation/${encodeURIComponent(conversationId)}`);
      if (current !== request.current) return undefined;
      if (res.status === 403 || res.status === 404) { setHidden(true); return undefined; }
      if (!res.ok) return undefined;
      setHidden(false);
      const next = await res.json();
      setState(next);
      return next?.assessment?.created_at ?? null;
    } catch {
      // Advisory only: a failed read leaves the panel as it was.
      return undefined;
    }
  }, [conversationId, canUse]);

  useEffect(() => {
    void load();
    return () => {
      // The counter tracks async requests, not a DOM element.
      // eslint-disable-next-line react-hooks/exhaustive-deps
      request.current++;
    };
  }, [load, refreshToken]);

  // Stop any refresh polling on a conversation switch or unmount.
  useEffect(() => () => { stopPolling.current?.(); stopPolling.current = null; }, [conversationId]);

  if (!conversationId || !canUse || hidden || !state) return null;
  const { enabled, assessment } = state;
  if (!enabled && !assessment) return null;

  const refresh = async () => {
    setBusy(true);
    try {
      const res = await authFetch(`/api/ai/assess/conversation/${encodeURIComponent(conversationId)}/refresh`, { method: 'POST' });
      if (res.status === 202) {
        toast.success(t('queued'));
        // The worker writes the new assessment shortly: re-read a few times until it lands.
        stopPolling.current?.();
        stopPolling.current = pollAfterRefresh(load, state?.assessment?.created_at ?? null);
      }
      else if (res.status === 409) toast.error(t('featureOff'));
      else if (res.status === 429) toast.error(t('rateLimited'));
      else if (res.status === 403) toast.error(t('noPermission'));
      else toast.error(t('refreshFailed'));
    } catch {
      toast.error(t('refreshFailed'));
    } finally {
      setBusy(false);
    }
  };

  return { enabled, assessment, busy, refresh: () => void refresh() };
}

export function AssessmentPanel({ conversationId, refreshToken }: AssessmentPanelProps) {
  const reading = useAssessment(conversationId, refreshToken);
  if (!reading) return null;
  return <AssessmentPanelView enabled={reading.enabled} assessment={reading.assessment} busy={reading.busy} onRefresh={reading.refresh} />;
}

/** The panel's markup (no data loading), for the sidebar and tests. */
export function AssessmentPanelView({ enabled, assessment, busy = false, onRefresh }: {
  enabled: boolean;
  assessment: AssessmentPanelData | null;
  busy?: boolean;
  onRefresh?: () => void;
}) {
  const t = useTranslations('AiAssessment');

  return (
    <details aria-label={t('title')}>
      <summary className="studio-sec-summary flex h-9 cursor-pointer list-none items-center gap-2 text-[13px] font-semibold">
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-orange-50 ring-1 ring-orange-200 dark:bg-orange-500/10 dark:ring-orange-500/30"><KhagaIcon activity={busy ? 'thinking' : 'idle'} className="size-4" /></span>
        <h3 className="flex-1">{t('title')}</h3>
        {enabled && onRefresh && (
          <Button size="icon-sm" variant="ghost" aria-label={t('refresh')} title={t('refresh')} disabled={busy} onClick={(event) => { event.preventDefault(); onRefresh(); }}>
            <RefreshCw className="size-4" />
          </Button>
        )}
      </summary>
      <AssessmentBody assessment={assessment} />
    </details>
  );
}

/** The assessment itself: score ring, intent, signals, Khaga's reasoning, when. Shared by the panel and the Khaga section. */
export function AssessmentBody({ assessment, action }: { assessment: AssessmentPanelData | null; /** Top-right of the score card (the refresh button). */ action?: React.ReactNode }) {
  const t = useTranslations('AiAssessment');
  const intentLabel = (intent: string) => (t.has(`intents.${intent}`) ? t(`intents.${intent}`) : intent);
  const signals = assessment ? SIGNALS.filter((key) => assessment.qualification?.[key] === true) : [];
  if (!assessment) {
    return (
      <div className="flex items-start gap-2">
        <p className="text-muted-foreground flex-1 text-xs leading-relaxed">{t('empty')}</p>
        {action}
      </div>
    );
  }
  const scored = assessment.lead_score !== null;
  return (
    <div className="space-y-2.5 text-xs">
      {assessment.qualification?.route_to_staff && (
        <div role="alert" className="border-destructive/40 text-destructive flex gap-2 rounded-xl border p-2.5">
          <ShieldAlert className="size-4 shrink-0" aria-hidden />
          <span>{t('routeToStaff')}</span>
        </div>
      )}
      {/* The score card: ring, temperature, score and intent, then the signals Khaga found. */}
      <div
        data-score-card
        className="relative rounded-2xl bg-[linear-gradient(145deg,#fff7ed,#ffffff_55%,#fffbeb)] p-3 ring-1 ring-orange-100 dark:bg-[linear-gradient(145deg,rgb(249_115_22/0.12),transparent_60%)] dark:ring-orange-500/20"
      >
        {action && <div className="absolute top-1.5 right-1.5">{action}</div>}
        <div className="flex items-center gap-3 pr-6">
          {scored && <ScoreRing score={assessment.lead_score!} label={t(`temperature.${leadTemperature(assessment.lead_score!)}`)} />}
          <div className="min-w-0">
            {scored ? (
              <p className="text-foreground text-[15px] leading-tight font-semibold tracking-tight">{t(`temperature.${leadTemperature(assessment.lead_score!)}`)}</p>
            ) : (
              <p className="text-foreground text-[13px] font-semibold">{t('leadScore')}</p>
            )}
            <p className="text-muted-foreground mt-0.5 text-[11px] tabular-nums">
              {scored ? `${assessment.lead_score}/100` : t('noScore')}
              {' · '}
              {t('confidence', { value: assessment.intent_confidence })}
            </p>
            <span className="text-foreground mt-1.5 inline-flex rounded-full bg-white/90 px-2 py-0.5 text-[11px] font-medium shadow-[0_1px_2px_rgb(0_0_0/0.06)] ring-1 ring-black/5 dark:bg-white/10 dark:ring-white/10">
              {intentLabel(assessment.intent)}
            </span>
          </div>
        </div>
        {signals.length > 0 && (
          <ul className="mt-3 flex flex-wrap gap-1">
            {signals.map((key) => (
              <li key={key} className="text-foreground/80 inline-flex items-center gap-1 rounded-full bg-white/70 px-2 py-0.5 text-[11px] ring-1 ring-black/5 dark:bg-white/5 dark:ring-white/10">
                <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
                {t(`signals.${key}`)}
              </li>
            ))}
          </ul>
        )}
      </div>
      {/* Khaga's reasoning, said in its own bubble. */}
      {assessment.rationale && (
        <div className="flex items-start gap-2">
          <KhagaIcon className="mt-1 size-5" />
          <p className="bg-muted/60 text-foreground flex-1 rounded-2xl rounded-tl-sm px-3 py-2 leading-relaxed break-words whitespace-pre-wrap">{assessment.rationale}</p>
        </div>
      )}
      <p className="text-muted-foreground flex items-center gap-1 pl-7 text-[10.5px]">
        <span className="truncate">
          {assessment.source === 'model' ? t('sourceModel') : t('sourceKeywords')}
          {' · '}
          {t('assessedAt', { at: new Date(assessment.created_at) })}
        </span>
        <span title={t('advisory')} className="shrink-0 cursor-help"><Info className="size-3" aria-hidden /></span>
        <span className="sr-only">{t('advisory')}</span>
      </p>
    </div>
  );
}

/** The lead score as a ring that fills to the score, in the temperature's colour. */
function ScoreRing({ score, label }: { score: number; label: string }) {
  const r = 20;
  const length = 2 * Math.PI * r;
  const temp = TEMPERATURE_STYLE[leadTemperature(score)];
  const Icon = temp.icon;
  return (
    <span data-score-ring={leadTemperature(score)} aria-hidden title={label} className="relative grid size-16 shrink-0 place-items-center">
      <svg viewBox="0 0 48 48" className="absolute inset-0 size-full -rotate-90">
        <circle cx="24" cy="24" r={r} fill="none" strokeWidth="4" className="stroke-muted" />
        <circle
          cx="24" cy="24" r={r} fill="none" strokeWidth="4" strokeLinecap="round" stroke={temp.ring}
          strokeDasharray={length} strokeDashoffset={length * (1 - Math.min(Math.max(score, 0), 100) / 100)}
          className="transition-[stroke-dashoffset] duration-700 ease-out motion-reduce:transition-none"
        />
      </svg>
      <span className={cn('flex flex-col items-center leading-none', temp.chip.split(' ').filter((c) => c.includes('text-')).join(' '))}>
        <Icon className="mb-0.5 size-3" />
        <span className="text-lg font-bold tracking-tight tabular-nums">{score}</span>
      </span>
    </span>
  );
}
