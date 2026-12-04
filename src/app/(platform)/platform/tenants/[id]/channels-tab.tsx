'use client';

// Workspace › Channels: GET /api/platform/tenants/:id/channels. Which channels are switched on, the
// WhatsApp numbers and the Instagram accounts with their connection and health metadata. Never a
// token, a verify token or a message.

import { useTranslations } from 'next-intl';
import type { PlatformTenantChannels } from '@/types/platform';
import { usePlatformData } from '../../../_components/platform-api';
import { CardSkeleton, ConsoleDate, ConsoleError, ConsoleSection, ConsoleTable, StatusPill, Tag, Td, Th, Tr, type Tone } from '../../../_components/console-ui';

const statusTone = (status: string): Tone =>
  (['connected', 'active', 'live', 'healthy'].includes(status) ? 'green' : ['disconnected', 'error', 'revoked', 'failed'].includes(status) ? 'red' : 'neutral');

const Code = ({ children }: { children: string | null }) =>
  (children ? <span className="font-mono text-xs break-all">{children}</span> : <span className="text-muted-foreground">-</span>);

export function ChannelsTab({ accountId }: { accountId: string }) {
  const t = useTranslations('Platform.workspace.channels');
  const result = usePlatformData<{ channels: PlatformTenantChannels }>(`/api/platform/tenants/${encodeURIComponent(accountId)}/channels`);
  const data = result.data?.channels;

  if (result.error) return <ConsoleError message={t('loadFailed')} onRetry={result.retry} />;
  if (!data) return <CardSkeleton count={3} lines={3} />;

  return (
    <div className="flex flex-col gap-4" data-testid="workspace-channels-tab">
      <ConsoleSection title={t('flagsTitle')}>
        <dl className="grid gap-3 sm:grid-cols-2">
          {(['whatsapp', 'instagram'] as const).map((channel) => {
            const row = data.channels.find((c) => c.channel === channel);
            return (
              <div key={channel} className="bg-card-2 rounded-control flex flex-col gap-1 px-3 py-2.5">
                <dt className="text-footnote text-muted-foreground">{t(`names.${channel}`)}</dt>
                <dd className="flex flex-wrap items-center gap-2 text-sm">
                  {row ? <StatusPill tone={row.enabled ? 'green' : 'neutral'}>{t(row.enabled ? 'enabled' : 'disabled')}</StatusPill>
                    : <span className="text-muted-foreground">{t('appDefault')}</span>}
                  {row?.enabledAt && <span className="text-muted-foreground text-xs">{t('since')} <ConsoleDate value={row.enabledAt} /></span>}
                </dd>
              </div>
            );
          })}
        </dl>
      </ConsoleSection>

      <h2 className="text-headline text-foreground px-1">{t('whatsappTitle')}</h2>
      {data.whatsappNumbers.length === 0 ? <p className="text-callout text-muted-foreground px-1">{t('noNumbers')}</p> : (
        <ConsoleTable label={t('whatsappTitle')} testId="workspace-whatsapp-numbers">
          <thead>
            <tr>
              <Th>{t('wa.name')}</Th>
              <Th>{t('wa.status')}</Th>
              <Th hide="xl">{t('wa.phoneNumberId')}</Th>
              <Th hide="3xl">{t('wa.wabaId')}</Th>
              <Th hide="2xl">{t('wa.quality')}</Th>
              <Th hide="4xl">{t('wa.tier')}</Th>
              <Th hide="5xl">{t('wa.nameStatus')}</Th>
              <Th hide="5xl">{t('wa.connected')}</Th>
              <Th hide="6xl">{t('wa.healthChecked')}</Th>
              <Th hide="3xl">{t('wa.healthError')}</Th>
              <Th hide="7xl">{t('wa.metaEvent')}</Th>
            </tr>
          </thead>
          <tbody>
            {data.whatsappNumbers.map((n) => (
              <Tr key={n.id}>
                <Td>
                  <span className="text-foreground flex flex-wrap items-center gap-1.5">
                    {n.displayName ?? '-'}
                    {n.isDefault && <Tag tone="primary">{t('wa.default')}</Tag>}
                  </span>
                </Td>
                <Td><StatusPill tone={statusTone(n.status)}>{n.status}</StatusPill></Td>
                <Td hide="xl"><Code>{n.phoneNumberId}</Code></Td>
                <Td hide="3xl"><Code>{n.wabaId}</Code></Td>
                <Td hide="2xl">{n.qualityRating ?? '-'}</Td>
                <Td hide="4xl">{n.messagingLimitTier ?? '-'}</Td>
                <Td hide="5xl">{n.nameStatus ?? '-'}</Td>
                <Td hide="5xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={n.connectedAt} /></Td>
                <Td hide="6xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={n.healthCheckedAt} time /></Td>
                <Td hide="3xl"><Code>{n.healthError}</Code></Td>
                <Td hide="7xl">
                  {n.metaAccountEvent ? (
                    <span className="flex flex-col"><Code>{n.metaAccountEvent}</Code><ConsoleDate value={n.metaAccountEventAt} className="text-muted-foreground text-xs" /></span>
                  ) : '-'}
                </Td>
              </Tr>
            ))}
          </tbody>
        </ConsoleTable>
      )}

      <h2 className="text-headline text-foreground px-1">{t('instagramTitle')}</h2>
      {data.instagramAccounts.length === 0 ? <p className="text-callout text-muted-foreground px-1">{t('noInstagram')}</p> : (
        <ConsoleTable label={t('instagramTitle')} testId="workspace-instagram-accounts">
          <thead>
            <tr>
              <Th>{t('ig.username')}</Th>
              <Th>{t('ig.status')}</Th>
              <Th hide="2xl">{t('ig.kind')}</Th>
              <Th hide="4xl">{t('ig.connected')}</Th>
              <Th hide="4xl">{t('ig.disconnected')}</Th>
              <Th hide="3xl">{t('ig.tokenExpires')}</Th>
              <Th hide="5xl">{t('ig.lastWebhook')}</Th>
              <Th hide="xl">{t('ig.lastError')}</Th>
            </tr>
          </thead>
          <tbody>
            {data.instagramAccounts.map((a) => (
              <Tr key={a.id}>
                <Td>
                  <div className="text-foreground">{a.username ? `@${a.username}` : '-'}</div>
                  {a.name && <div className="text-muted-foreground text-xs">{a.name}</div>}
                </Td>
                <Td><StatusPill tone={statusTone(a.status)}>{a.status}</StatusPill></Td>
                <Td hide="2xl">{a.connectionKind}</Td>
                <Td hide="4xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={a.connectedAt} /></Td>
                <Td hide="4xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={a.disconnectedAt} /></Td>
                <Td hide="3xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={a.tokenExpiresAt} /></Td>
                <Td hide="5xl" className="text-muted-foreground whitespace-nowrap"><ConsoleDate value={a.lastWebhookAt} time /></Td>
                <Td hide="xl"><Code>{a.lastErrorCode}</Code></Td>
              </Tr>
            ))}
          </tbody>
        </ConsoleTable>
      )}
    </div>
  );
}
