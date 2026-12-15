'use client';

// Settings → Instagram: the shown account at a glance, the same card as a WhatsApp number's
// (numbers/number-summary-card.tsx). Name, Instagram account ID and how it was connected, then its Page,
// the last message, comment replies and the connection with "Check now". Read-only apart from that check:
// reconnect and disconnect stay in the accounts list.

import Link from 'next/link';
import { Loader2, RefreshCw } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { channelPath } from '@/lib/channels/routes';
import type { InstagramAccountView } from '@/lib/instagram/connection';
import { cn } from '@/lib/utils';
import { BAD, Cell, CopyValue, GOOD, PILL, SummaryCard, SummaryName, SummaryRow, WAIT } from './numbers/number-summary-card';

export const accountHandle = (a: Pick<InstagramAccountView, 'username' | 'name' | 'igUserId'>) =>
  a.username ? `@${a.username}` : a.name ?? a.igUserId;

export function InstagramSummaryCard({ account, canEdit, busy, onCheck }: {
  account: InstagramAccountView;
  canEdit: boolean;
  busy: string | null;
  onCheck: (account: InstagramAccountView) => Promise<void>;
}) {
  const t = useTranslations('Settings.instagram');
  const tChannels = useTranslations('Channels.settings');
  const { formatWith } = useWorkspaceTime();
  const handle = accountHandle(account);
  const disconnected = account.status === 'disconnected';
  const commentsReady = !disconnected && account.missingScopes.comments.length === 0;

  return (
    <SummaryCard label={t('summary.title', { handle })} testId="instagram-summary">
      <SummaryRow>
        <SummaryName label={t('summary.account')} name={handle} initial={handle.replace(/^@/, '').charAt(0).toUpperCase()} />
        <Cell label={t('summary.accountId')}><CopyValue value={account.igUserId} label={t('summary.accountId')} /></Cell>
        <Cell label={t('summary.connectedWith')}>{t(`summary.kinds.${account.connectionKind}`)}</Cell>
      </SummaryRow>
      <div className="mx-4 border-t border-separator" />
      <SummaryRow>
        <Cell label={t('summary.pageId')}>
          {account.facebookPageId ? <CopyValue value={account.facebookPageId} label={t('summary.pageId')} /> : t('summary.noPage')}
        </Cell>
        <Cell label={t('summary.lastMessage')}>
          {account.lastWebhookAt ? formatWith(account.lastWebhookAt, { dateStyle: 'medium', timeStyle: 'short' })
            : account.status === 'active' ? t('testDm', { handle }) : t('neverReceived')}
          {account.unsupportedEventCount > 0 && (
            <p className="mt-1 text-xs text-muted-foreground">{t('unsupportedEvents', { count: account.unsupportedEventCount })}</p>
          )}
        </Cell>
        <Cell label={t('features.comments')}>
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn(PILL, commentsReady ? GOOD : WAIT)}>{commentsReady ? t('summary.commentsOn') : t('summary.commentsOff')}</span>
            {canEdit && commentsReady && (
              <Link href={channelPath('instagram', 'comments')} className="text-primary inline-flex min-h-6 items-center font-medium underline-offset-2 hover:underline">
                {tChannels('manage')}
              </Link>
            )}
          </div>
        </Cell>
        <Cell label={t('summary.connection')}>
          <div className="flex flex-wrap items-center gap-2">
            <span className={cn(PILL, account.status === 'active' ? GOOD : BAD)}>
              {account.status === 'active' ? t('statusActive') : disconnected ? t('statusDisconnected')
                : account.status === 'token_invalid' ? t('badgeReconnect') : t('badgePermission')}
            </span>
            {canEdit && !disconnected && (
              <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => void onCheck(account)} disabled={!!busy}>
                {busy === `health:${account.id}` ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <RefreshCw className="size-4" aria-hidden />}
                {t('checkNow')}
              </Button>
            )}
          </div>
        </Cell>
      </SummaryRow>
    </SummaryCard>
  );
}
