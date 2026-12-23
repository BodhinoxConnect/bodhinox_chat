'use client';

/**
 * Settings -> AI assistant -> quality (Phase 13): how staff used the AI's
 * suggestions over the last 30 days (accepted as written, edited, rejected,
 * median edit size), how often guards fired, how assessments were made and
 * this month's AI tokens. Admins with 'ai.settings' only (GET /api/ai/quality).
 * Counts only: no suggestion text or customer content is shown here.
 */

import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { authFetch } from '@/lib/auth/client';
import { SettingsBlock, SettingsGroup } from './settings-row';

export interface AiQualityView {
  window_days: number;
  replies: {
    total: number; accepted: number; edited: number; rejected: number; ignored: number;
    acceptance_rate: number | null; edit_rate: number | null; rejection_rate: number | null;
    median_edit_distance: number | null;
  };
  summaries: number;
  routed_to_staff: number;
  guard_flags: { flag: string; count: number }[];
  assessments: { model: number; deterministic: number };
  tokens_this_month: number;
}

/** Guard flags with a translated label (AiQuality.flags.<key>); anything else shows its code. */
export const KNOWN_FLAGS = [
  'pii_redacted', 'injection_marker', 'url_stripped', 'input_truncated', 'uncovered_script', 'claim_replaced', 'evidence_dropped',
] as const;

/** A 0..1 rate as a whole percentage, or a dash. */
export const pct = (rate: number | null): string => (rate === null ? '—' : `${Math.round(rate * 100)}%`);
/** An edit distance (0..1000) as the share of the text changed, or a dash. */
export const editShare = (distance: number | null): string => (distance === null ? '—' : `${Math.round(distance / 10)}%`);

export function flagLabelKey(flag: string): string | null {
  if ((KNOWN_FLAGS as readonly string[]).includes(flag)) return `flags.${flag}`;
  if (flag.startsWith('claim_')) return 'flags.claim';
  if (flag.startsWith('fallback_')) return 'flags.fallback';
  return null;
}

function StatRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 px-4 py-2">
      <dt className="min-w-0 text-sm text-foreground">
        {label}
        {hint && <span className="block text-[13px] text-muted-foreground">{hint}</span>}
      </dt>
      <dd className="shrink-0 text-sm text-muted-foreground tabular-nums">{value}</dd>
    </div>
  );
}

export function AiQuality() {
  const t = useTranslations('AiQuality');
  const [view, setView] = useState<AiQualityView | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const load = useCallback(async () => {
    setLoadFailed(false);
    try {
      const res = await authFetch('/api/ai/quality', { cache: 'no-store' });
      if (!res.ok) throw new Error();
      setView(await res.json());
    } catch {
      setLoadFailed(true);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const n = (v: number) => v.toLocaleString();

  return (
    <SettingsGroup title={t('title')} footer={t('description', { days: view?.window_days ?? 30 })}>
      <SettingsBlock className="space-y-5 @2xl:px-4">
        {loadFailed && (
          <InlineError message={t('loadFailed')} onRetry={() => void load()} />
        )}
        {!view && !loadFailed && (
          <div role="status" aria-label={t('loading')}><PageLoading rows={6} /></div>
        )}
        {view && (
          <>
            {view.replies.total === 0 && view.summaries === 0 && <p className="text-muted-foreground text-sm">{t('empty')}</p>}
            <dl className="-mx-4 divide-y divide-separator border-y border-separator">
              {view.replies.total > 0 && <>
              <StatRow label={t('repliesShown')} value={n(view.replies.total)} hint={t('ignored', { count: view.replies.ignored })} />
              <StatRow label={t('accepted')} value={pct(view.replies.acceptance_rate)} hint={n(view.replies.accepted)} />
              <StatRow label={t('edited')} value={pct(view.replies.edit_rate)} hint={n(view.replies.edited)} />
              <StatRow label={t('rejected')} value={pct(view.replies.rejection_rate)} hint={n(view.replies.rejected)} />
              <StatRow label={t('medianEdit')} value={editShare(view.replies.median_edit_distance)} hint={t('medianEditHint')} />
              </>}
              <StatRow label={t('summaries')} value={n(view.summaries)} />
              <StatRow label={t('routedToStaff')} value={n(view.routed_to_staff)} />
              <StatRow label={t('tokensThisMonth')} value={n(view.tokens_this_month)} />
            </dl>
            <div className="text-muted-foreground text-sm">
              {t('assessments', { model: view.assessments.model, keyword: view.assessments.deterministic })}
            </div>
            <div>
              <h2 className="text-foreground mb-2 text-sm font-medium">{t('guardFlags')}</h2>
              {view.guard_flags.length === 0 ? (
                <p className="text-muted-foreground text-sm">{t('noFlags')}</p>
              ) : (
                <ul className="-mx-4 divide-y divide-separator border-y border-separator text-sm">
                  {view.guard_flags.map((f) => {
                    const key = flagLabelKey(f.flag);
                    return (
                      <li key={f.flag} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2">
                        <span className="min-w-0 truncate">
                          {key ? t(key) : f.flag}
                          {key && <span className="text-muted-foreground ml-2 font-mono text-xs">{f.flag}</span>}
                        </span>
                        <span className="tabular-nums">{n(f.count)}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <p className="text-muted-foreground text-xs">{t('autonomyNote')}</p>
          </>
        )}
      </SettingsBlock>
    </SettingsGroup>
  );
}
