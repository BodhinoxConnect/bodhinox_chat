'use client';

// The automatic best-customer groups above the saved segments (v1.4-i): read-only counts from
// GET /api/segments/overview, one campaign idea each, and a button that opens the segment builder
// with the group filled in. Shown only while the server switch is on, to agents and above.
import { Plus, Trophy } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { RfmOverview } from '@/lib/commerce/rfm';
import type { RfmGroup } from '@/lib/commerce/rfm-groups';
import { formatDay } from './format';

export function RfmCards({ rfm, canCreate, onCreate }: {
  rfm: RfmOverview;
  canCreate: boolean;
  onCreate: (group: RfmGroup) => void;
}) {
  const t = useTranslations('Contacts.segments.rfm');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();

  return (
    <section className="space-y-3" aria-labelledby="rfm-title">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 id="rfm-title" className="text-[15px] font-semibold text-foreground">{t('title')}</h2>
        {rfm.refreshed_at && (
          <p className="text-[13px] text-muted-foreground">
            {t('updated', { date: formatDay(rfm.refreshed_at, locale, timeZone) })}
            {rfm.mode === 'fixed' && ` · ${t('fixedMode')}`}
          </p>
        )}
      </div>
      {!rfm.refreshed_at ? (
        <EmptyState icon={Trophy} title={t('notYet')} className="rounded-group border border-border bg-card" />
      ) : (
        <div className="grid gap-4 [grid-template-columns:repeat(auto-fill,minmax(min(280px,100%),1fr))]">
          {rfm.groups.map((group) => (
            <article key={group.key} className="flex min-w-0 flex-col gap-3 rounded-2xl border border-border bg-card p-4 shadow-[0_1px_2px_rgba(0,0,0,0.04)]">
              <h3 className="min-w-0 truncate text-[15px] font-semibold text-foreground">{t(`groups.${group.key}`)}</h3>
              <div className="flex min-w-0 items-center gap-2">
                <strong className="text-[26px] leading-none font-bold tracking-tight tabular-nums text-foreground">{group.total.toLocaleString(locale)}</strong>
                <span className="min-w-0 text-[13px] text-muted-foreground">{t('sendable', { count: group.sendable })}</span>
              </div>
              <div className="flex-1 space-y-1">
                <p className="text-[13px] text-foreground">{t(`ideas.${group.key}`)}</p>
                {group.key === 'big_spenders' && <p className="text-xs text-muted-foreground">{t('overlapNote')}</p>}
              </div>
              {canCreate && (
                <Button variant="outline" size="sm" className="self-start" onClick={() => onCreate(group.key)}
                  aria-label={`${t('createSegment')}: ${t(`groups.${group.key}`)}`}>
                  <Plus className="size-3.5" />
                  {t('createSegment')}
                </Button>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
