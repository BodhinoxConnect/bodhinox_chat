'use client';

// Console: one workspace owner, from GET /api/platform/owners/:userId. Name, email, sign-up, last
// sign-in, whether two-step sign-in is enrolled, the person's no-card trial (or none), and their
// workspaces. Reached from Subscribers › By owner and the workspace page's owner card.

import { use } from 'react';
import Link from 'next/link';
import { ChevronLeft, UserRound } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { PlatformOwnerDetail } from '@/types/platform';
import { PlatformApiError, usePlatformData } from '../../../_components/platform-api';
import {
  CardSkeleton, ConsoleDate, ConsoleEmpty, ConsoleError, ConsolePageHeader, ConsoleSection, Facts, StatusPill,
} from '../../../_components/console-ui';
import { OwnerWorkspaces } from '../../../_components/owner-workspaces';

function BackLink() {
  const t = useTranslations('Platform.owners');
  return (
    <Link href="/platform/tenants" className="text-subhead text-muted-foreground hover:text-foreground inline-flex min-h-8 w-fit items-center gap-1 rounded-md">
      <ChevronLeft className="size-4" aria-hidden />
      {t('back')}
    </Link>
  );
}

export default function PlatformOwnerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const t = useTranslations('Platform.owners');
  const { data, error, retry } = usePlatformData<{ owner: PlatformOwnerDetail }>(`/api/platform/owners/${encodeURIComponent(id)}`);
  const owner = data?.owner;

  if (error instanceof PlatformApiError && error.status === 404) {
    return <div className="flex flex-col gap-6"><BackLink /><ConsoleEmpty icon={UserRound} title={t('notFound')} /></div>;
  }
  if (error) return <div className="flex flex-col gap-6"><BackLink /><ConsoleError message={t('pageLoadFailed')} onRetry={retry} /></div>;
  if (!owner) return <div className="flex flex-col gap-6"><BackLink /><CardSkeleton count={2} lines={4} /></div>;

  return (
    <div className="flex flex-col gap-6" data-support-area="platform.owners.detail">
      <BackLink />
      <ConsolePageHeader audited={false} title={owner.name ?? owner.email ?? t('noName')}
        description={t('ownerOf', { count: owner.workspaceCount })} />
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
        <ConsoleSection title={t('workspacesTitle')} testId="owner-page-workspaces">
          {owner.workspaces.length === 0 ? <p className="text-callout text-muted-foreground">{t('noWorkspaces')}</p>
            : <OwnerWorkspaces workspaces={owner.workspaces} />}
        </ConsoleSection>
        <aside className="order-first flex min-w-0 flex-col gap-4 lg:order-none" aria-label={t('summary')}>
          <ConsoleSection title={t('summary')}>
            <Facts columns={1} items={[
              [t('email'), <span key="e" className="break-all">{owner.email ?? '-'}</span>],
              [t('signedUp'), <ConsoleDate key="s" value={owner.signedUpAt} />],
              [t('lastSignIn'), owner.lastSignInAt ? <ConsoleDate key="l" value={owner.lastSignInAt} time /> : t('never')],
              [t('mfa'), owner.mfaEnrolled
                ? <StatusPill key="m" tone="green">{t('mfaYes')}</StatusPill>
                : <StatusPill key="m" tone="amber">{t('mfaNo')}</StatusPill>],
              [t('userId'), <span key="i" className="text-footnote font-mono break-all">{owner.userId}</span>],
            ]} />
          </ConsoleSection>
          <ConsoleSection title={t('trialTitle')} testId="owner-trial">
            {owner.trial ? (
              <Facts columns={1} items={[
                [t('trialStarted'), <ConsoleDate key="s" value={owner.trial.startedAt} />],
                [t('trialEnds'), <ConsoleDate key="e" value={owner.trial.endsAt} />],
                [t('trialWorkspace'), (
                  <Link key="w" href={`/platform/tenants/${owner.trial.accountId}`} className="text-foreground hover:underline">
                    {owner.trial.accountName ?? owner.trial.accountId}
                  </Link>
                )],
              ]} />
            ) : <p className="text-callout text-muted-foreground">{t('noTrial')}</p>}
          </ConsoleSection>
        </aside>
      </div>
    </div>
  );
}
