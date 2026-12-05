'use client';

// Overview: workspaces at 80% or more of a plan limit (GET /api/platform/near-limits), for upgrade
// outreach. Workspace, limit, used and cap only; each row opens the workspace.

import Link from 'next/link';
import { useFormatter, useTranslations } from 'next-intl';
import { usePlatformData } from './platform-api';
import { CardSkeleton, ConsoleError, ConsoleSection } from './console-ui';
import { useLimitText } from './limit-text';

interface NearLimit { accountId: string; workspaceName: string; limitKey: string; used: number; cap: number }

export function NearLimitsSection() {
  const t = useTranslations('Platform.nearLimits');
  const format = useFormatter();
  const limitText = useLimitText();
  const { data, error, retry } = usePlatformData<{ workspaces: NearLimit[] }>('/api/platform/near-limits');

  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} error={error} />;
  if (!data) return <CardSkeleton count={1} lines={3} />;
  return (
    <ConsoleSection title={t('title')} description={t('description')} testId="overview-near-limits">
      {data.workspaces.length === 0 ? <p className="text-callout text-muted-foreground">{t('empty')}</p> : (
        <ul className="flex flex-col gap-1">
          {data.workspaces.map((row) => {
            const share = row.cap > 0 ? row.used / row.cap : 0;
            return (
              <li key={`${row.accountId}:${row.limitKey}`}>
                <Link href={`/platform/tenants/${row.accountId}`}
                  className="hover:bg-card-2 -mx-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 rounded-control px-2 py-2.5 transition-colors duration-150 sm:grid-cols-[minmax(8rem,14rem)_minmax(0,1fr)_auto]">
                  <span className="text-callout text-foreground truncate font-medium">{row.workspaceName}</span>
                  <span className="text-footnote text-muted-foreground truncate sm:order-none">{limitText.label(row.limitKey)}</span>
                  <span className="text-callout col-span-2 tabular-nums sm:col-span-1 sm:text-right">
                    <span className="text-foreground font-semibold">
                      {t('usedOf', { used: limitText.amount(row.limitKey, row.used), cap: limitText.amount(row.limitKey, row.cap) })}
                    </span>
                    <span className={share >= 1 ? 'text-destructive ml-2' : 'text-muted-foreground ml-2'}>
                      {format.number(share, { style: 'percent', maximumFractionDigits: 0 })}
                    </span>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </ConsoleSection>
  );
}
