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
        <span className="grid size-6 shrink-0 place-items-center rounded-md bg-orange-50 ring-1 ring-orange-200 dark:bg-orange-500/10 dark:ring-orange-500/30"><KhagaIcon character="analyst" activity={busy ? 'thinking' : 'idle'} className="size-4" /></span>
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
  const temperature = scored ? leadTemperature(assessment.lead_score!) : null;
  const meta = `${assessment.source === 'model' ? t('sourceModel') : t('sourceKeywords')} · ${t('assessedAt', { at: new Date(assessment.created_at) })}`;
  return (
    <div className="space-y-2 text-xs">
      {assessment.qualification?.route_to_staff && (
        <div role="alert" className="border-destructive/40 text-destructive flex gap-2 rounded-xl border p-2.5">
          <ShieldAlert className="size-4 shrink-0" aria-hidden />
          <span>{t('routeToStaff')}</span>
        </div>
      )}
      {/* One compact card: ring, temperature and intent, the signals, then Khaga's reason. */}
      <div data-score-card className="rounded-xl bg-orange-50/50 p-2.5 ring-1 ring-orange-100 dark:bg-orange-500/[0.06] dark:ring-orange-500/20">
        <div className="flex items-center gap-2.5">
          {scored && <ScoreRing score={assessment.lead_score!} label={t(`temperature.${temperature}`)} />}
          <div className="min-w-0 flex-1">
            <p className="text-foreground truncate text-[13px] leading-tight font-semibold">
              {scored ? t(`temperature.${temperature}`) : t('leadScore')}
              <span className="text-muted-foreground font-normal"> · {intentLabel(assessment.intent)}</span>
            </p>
            <p className="text-muted-foreground mt-0.5 flex items-center gap-1 text-[11px] tabular-nums">
              <span className="truncate">{scored ? `${assessment.lead_score}/100` : t('noScore')} · {t('confidence', { value: assessment.intent_confidence })}</span>
              <span title={`${meta}. ${t('advisory')}`} className="shrink-0 cursor-help"><Info className="size-3" aria-hidden /></span>
              <span className="sr-only">{meta}. {t('advisory')}</span>
            </p>
          </div>
          {action}
        </div>
        {signals.length > 0 && (
          <ul className="mt-2 flex flex-wrap gap-x-2.5 gap-y-0.5">
            {signals.map((key) => (
              <li key={key} className="text-foreground/75 inline-flex items-center gap-1 text-[11px]">
                <Check className="size-3 text-emerald-600 dark:text-emerald-400" aria-hidden />
                {t(`signals.${key}`)}
              </li>
            ))}
          </ul>
        )}
        {assessment.rationale && (
          <p className="text-foreground/80 mt-2 border-t border-orange-100 pt-2 text-[12px] leading-snug break-words whitespace-pre-wrap dark:border-orange-500/15">{assessment.rationale}</p>
        )}
      </div>
    </div>
  );
}

/** The lead score as a ring that fills to the score, in the temperature's colour. */
function ScoreRing({ score, label }: { score: number; label: string }) {
  const r = 20;
  const length = 2 * Math.PI * r;
  const temp = TEMPERATURE_STYLE[leadTemperature(score)];
  return (
    <span data-score-ring={leadTemperature(score)} aria-hidden title={label} className="relative grid size-10 shrink-0 place-items-center">
      <svg viewBox="0 0 48 48" className="absolute inset-0 size-full -rotate-90">
        <circle cx="24" cy="24" r={r} fill="none" strokeWidth="5" className="stroke-muted" />
        <circle
          cx="24" cy="24" r={r} fill="none" strokeWidth="5" strokeLinecap="round" stroke={temp.ring}
          strokeDasharray={length} strokeDashoffset={length * (1 - Math.min(Math.max(score, 0), 100) / 100)}
          className="transition-[stroke-dashoffset] duration-700 ease-out motion-reduce:transition-none"
        />
      </svg>
      <span className={cn('flex flex-col items-center leading-none', temp.chip.split(' ').filter((c) => c.includes('text-')).join(' '))}>
        <span className="text-[13px] font-bold tracking-tight tabular-nums">{score}</span>
      </span>
    </span>
  );
}
