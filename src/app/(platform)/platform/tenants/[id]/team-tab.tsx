'use client';

// Workspace › Team: GET /api/platform/tenants/:id/members. Name, email, role, joined, last sign-in
// in this workspace, and whether the member is limited to some channels.

import { Users } from 'lucide-react';
import { useTranslations } from 'next-intl';
import type { PlatformTenantMember } from '@/types/platform';
import { usePlatformData } from '../../../_components/platform-api';
import { ConsoleDate, ConsoleEmpty, ConsoleError, ConsoleTable, Initials, TableSkeleton, Tag, Td, Th, Tr } from '../../../_components/console-ui';

export function TeamTab({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.workspace.team');
  const { data, error, retry } = usePlatformData<{ members: PlatformTenantMember[] }>(`/api/platform/tenants/${encodeURIComponent(accountId)}/members`);
  const members = data?.members;

  if (error) return <ConsoleError message={t('loadFailed')} onRetry={retry} />;
  if (!members) return <TableSkeleton columns={5} />;
  if (members.length === 0) return <ConsoleEmpty icon={Users} title={t('empty')} />;
  return (
    <ConsoleTable label={t('label')} testId="workspace-members">
      <thead>
        <tr>
          <Th>{t('columns.member')}</Th>
          <Th>{t('columns.role')}</Th>
          <Th hide="2xl">{t('columns.joined')}</Th>
          <Th hide="xl">{t('columns.lastSignIn')}</Th>
          <Th hide="3xl">{t('columns.channels')}</Th>
        </tr>
      </thead>
      <tbody>
        {members.map((m) => (
          <Tr key={m.userId}>
            <Td>
              <div className="flex max-w-[16rem] min-w-0 items-center gap-2.5">
                <Initials name={m.name} email={m.email} className="size-7 text-[11px]" />
                <div className="min-w-0">
                  <div className="text-foreground truncate">{m.name ?? '-'}</div>
                  <div className="text-muted-foreground truncate text-xs" title={m.email ?? undefined}>{m.email ?? '-'}</div>
                </div>
              </div>
            </Td>
            <Td><Tag tone={m.role === 'owner' ? 'primary' : 'neutral'}>{t(`roles.${m.role}`)}</Tag></Td>
            <Td hide="2xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={m.joinedAt} /></Td>
            <Td hide="xl" className="text-muted-foreground whitespace-nowrap">{m.lastSignInAt ? <ConsoleDate value={m.lastSignInAt} /> : t('never')}</Td>
            <Td hide="3xl" className="text-muted-foreground">{t(m.channelLimited ? 'someChannels' : 'allChannels')}</Td>
          </Tr>
        ))}
      </tbody>
    </ConsoleTable>
  );
}
