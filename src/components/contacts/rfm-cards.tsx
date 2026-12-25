'use client';

// The automatic best-customer groups above the saved segments (v1.4-i): read-only counts from
// GET /api/segments/overview, one campaign idea each, and a button that opens the segment builder
// with the group filled in. Shown only while the server switch is on, to agents and above.
import { Plus, Trophy } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import type { RfmOverview } from '@/lib/commerce/rfm';
import type { RfmGroup } from '@/lib/commerce/rfm-groups';
import { formatDay } from './format';
import { ProfileSection } from './profile-section';

export function RfmCards({ rfm, canCreate, onCreate }: {
  rfm: RfmOverview;
  canCreate: boolean;
  onCreate: (group: RfmGroup) => void;
}) {
  const t = useTranslations('Contacts.segments.rfm');
  const tPeople = useTranslations('Contacts.redesign.segmentsTab');
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();

  return (
    <ProfileSection
      id="rfm-title"
      title={t('title')}
      hint={rfm.refreshed_at ? `${t('updated', { date: formatDay(rfm.refreshed_at, locale, timeZone) })}${rfm.mode === 'fixed' ? ` · ${t('fixedMode')}` : ''}` : undefined}
    >
      {!rfm.refreshed_at ? (
        <p className="flex min-h-13 items-center gap-3 px-4 py-2.5 text-[15px] text-muted-foreground">
          <span className="grid size-5 shrink-0 place-items-center text-primary"><Trophy className="size-[18px]" aria-hidden /></span>
          {t('notYet')}
        </p>
      ) : (
        rfm.groups.map((group) => (
          <article key={group.key} className="relative flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 not-first:before:absolute not-first:before:start-4 not-first:before:end-0 not-first:before:top-0 not-first:before:h-px not-first:before:bg-separator">
            <div className="min-w-0 flex-1 basis-56">
              <h3 className="truncate text-[15px] font-semibold text-foreground">{t(`groups.${group.key}`)}</h3>
              <p className="mt-0.5 text-[13px] text-muted-foreground">{t(`ideas.${group.key}`)}</p>
              {group.key === 'big_spenders' && <p className="text-xs text-muted-foreground">{t('overlapNote')}</p>}
            </div>
            <p className="text-end text-[13px] text-muted-foreground tabular-nums">
              <strong className="text-[15px] font-semibold text-foreground">{group.total.toLocaleString(locale)}</strong>{' '}
              {tPeople('people', { count: group.total })}
              <span className="block">{t('sendable', { count: group.sendable })}</span>
            </p>
            {canCreate && (
              <Button variant="outline" size="sm" className="max-sm:ms-auto" onClick={() => onCreate(group.key)}
                aria-label={`${t('createSegment')}: ${t(`groups.${group.key}`)}`}>
                <Plus className="size-3.5" />
                {t('createSegment')}
              </Button>
            )}
          </article>
        ))
      )}
    </ProfileSection>
  );
}
