'use client';

// ca2-e: the confirmed AI phone calls of the last 30 days that this member may see, in five numbers, on the Calling agent page. A call whose
// result is not known counts only as a call, so the numbers need not add up. When they cannot be read, the page still works.
import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';

import { formatCallDuration } from '@/components/calls/call-history/format';
import { InlineError } from '@/components/ui/inline-error';
import { useFormatter } from '@/lib/format/use-formatter';
import { authFetch } from '@/lib/auth/client';
import type { VoiceStats as Stats } from '@/lib/voice/stats';

/** 'hidden': the feature is off, or not for this member. */
export async function fetchVoiceStats(fetcher: (url: string, init?: RequestInit) => Promise<Response>): Promise<Stats | 'hidden' | 'failed'> {
  try {
    const response = await fetcher('/api/voice/stats', { cache: 'no-store' });
    if (response.ok) return (await response.json()) as Stats;
    return response.status === 404 || response.status === 403 ? 'hidden' : 'failed';
  } catch {
    return 'failed';
  }
}

export function VoiceStats({ isAdmin }: { isAdmin: boolean }) {
  const [stats, setStats] = useState<Stats | 'hidden' | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void fetchVoiceStats(authFetch).then((result) => { if (live) setStats(result); });
    return () => { live = false; };
  }, [attempt]);
  return <VoiceStatsView stats={stats} isAdmin={isAdmin} onRetry={() => { setStats(null); setAttempt((n) => n + 1); }} />;
}

export function VoiceStatsView({ stats, isAdmin, onRetry }: { stats: Stats | 'hidden' | 'failed' | null; isAdmin: boolean; onRetry: () => void }) {
  const t = useTranslations('Voice.stats');
  const tCalls = useTranslations('Voice.calls.results');
  const tHome = useTranslations('Voice.home');
  const tHistory = useTranslations('Calls.history');
  const tLine = useTranslations('Calls.line');
  const format = useFormatter();
  if (stats === 'hidden') return null;
  return (
    <section aria-labelledby="voice-stats-title" className="space-y-2" data-voice-stats>
      <h2 id="voice-stats-title" className="text-sm font-medium">{t('title')}</h2>
      {stats === null ? <div aria-hidden className="bg-muted h-20 animate-pulse rounded-2xl motion-reduce:animate-none" />
        : stats === 'failed' ? <InlineError className="py-4" message={t('failed')} onRetry={onRetry} />
          : stats.calls === 0 ? <p className="text-muted-foreground text-sm">{t('none')}</p> : (
            <dl className="border-border/60 bg-card grid grid-cols-2 gap-4 rounded-2xl border p-4 sm:grid-cols-5">
              {([
                ['calls', tHome('calls.title'), format.number(stats.calls)],
                ['answered', tCalls('answered'), format.number(stats.answered)],
                ['missed', tCalls('missed'), format.number(stats.missed)],
                ['returned', t('returned'), format.number(stats.returned)],
                ['talk', t('talk'), formatCallDuration(stats.talk_seconds, tLine)],
              ] as const).map(([id, label, value]) => (
                <div key={id} className="min-w-0" data-voice-stat={id}>
                  <dt className="text-muted-foreground text-xs break-words">{label}</dt>
                  <dd className="text-lg font-semibold break-words tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
          )}
      {/* An agent sees no phone call without a chat, so a low number is explained. */}
      {typeof stats === 'object' && stats && !isAdmin && <p className="text-muted-foreground text-xs">{tHistory('emptyAdminsOnly')}</p>}
    </section>
  );
}
