'use client';

// Instagram › Default reply (Stage 2, 2E): the Instagram flow with the
// default_reply trigger, which answers a message no other flow handles.
// Admins create it (a draft opened in the flow builder), turn it on (publish)
// or off (pause); everyone else sees its state. The engine side is 2C.
// Apple's way (b7): one large title with "Create" top right while there is no
// flow, a grouped list with the On/Off switch, the shared states.
// With two or more Instagram accounts a "Reply for" picker chooses the account
// being edited: each account can have its own default reply (the trigger's
// instagram_account_id); "All accounts" is the workspace-wide one, which every
// account without its own uses (engine: triggers.ts defaultReplyForAccount).

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Loader2, MessageSquareReply, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { effectiveAccountFilter, InstagramAccountSelect } from '@/components/instagram/conversation-account';
import { useInstagramAccounts } from '@/components/instagram/use-instagram-accounts';
import { createInstagramFlow, defaultRepliesFor, useInstagramFlows, type InstagramFlowSummary } from '@/components/instagram/use-instagram-flows';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { Switch } from '@/components/ui/switch';
import { useCan } from '@/hooks/use-can';
import { useFeature } from '@/hooks/use-feature';
import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';

export default function InstagramDefaultReplyPage() {
  const t = useTranslations('Instagram.defaultReply');
  const tSettings = useTranslations('Settings.instagram');
  const router = useRouter();
  const canEdit = useCan('edit-settings');
  const canPublish = useFeature('flows.publish');
  const { flows, failed, reload } = useInstagramFlows();
  const [busy, setBusy] = useState<string | null>(null);
  const accounts = useInstagramAccounts();
  const [chosenAccount, setChosenAccount] = useState<string | null>(null);
  const account = effectiveAccountFilter(accounts, chosenAccount);
  const replies = flows ? defaultRepliesFor(flows, accounts.length, account) : null;
  // An account without its own reply answers with the workspace-wide one.
  const usesFallback = account !== null && replies?.length === 0
    && defaultRepliesFor(flows ?? [], accounts.length, null).some((f) => f.status === 'active');

  const create = async () => {
    if (busy) return;
    setBusy('create');
    try {
      const id = await createInstagramFlow(t('title'), 'default_reply',
        { frequency: 'every_time', ...(account ? { instagram_account_id: account } : {}) });
      if (!id) {
        toast.error(t('saveFailed'));
        return;
      }
      router.push(channelPath('instagram', 'flows', id));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (flow: InstagramFlowSummary, on: boolean) => {
    if (busy) return;
    setBusy(flow.id);
    try {
      const res = await authFetch(`/api/flows/${flow.id}/activate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: on ? 'active' : 'paused' }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: unknown };
      if (!res.ok) {
        toast.error(typeof json.error === 'string' ? json.error : t('saveFailed'));
        return;
      }
      toast.success(t('saved'));
      await reload();
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(null);
    }
  };

  const createButton = canEdit && replies?.length === 0 ? (
    <Button type="button" onClick={() => void create()} disabled={busy !== null}>
      {busy === 'create' ? <Loader2 className="size-4 animate-spin" /> : <Plus className="size-4" />}
      {t('create')}
    </Button>
  ) : undefined;

  return (
    <div data-support-area="instagram.default-reply">
      <PageHeader title={t('title')} subtitle={t('description')} />
      {accounts.length >= 2 && (
        <div className="mb-4 flex flex-col gap-1.5 text-xs font-medium sm:max-w-sm">
          <span>{t('forAccount')}</span>
          <InstagramAccountSelect accounts={accounts} value={account} onChange={setChosenAccount} emptyLabel={t('allAccounts')} />
        </div>
      )}
      {usesFallback && <p className="text-muted-foreground mb-3 text-xs">{t('usesFallback')}</p>}
      {failed && <InlineError message={tSettings('loadFailed')} onRetry={() => void reload()} />}
      {!replies && !failed && <PageLoading rows={1} />}
      {replies?.length === 0 && (
        <EmptyState icon={MessageSquareReply} title={t('noFlow')} body={canEdit ? undefined : t('adminOnly')} action={createButton} />
      )}
      {!!replies?.length && (
        <GroupedList footer={canEdit ? undefined : t('adminOnly')}>
          {replies.map((flow) => {
            const on = flow.status === 'active';
            return (
              <div key={flow.id} data-default-reply={flow.id}
                className="not-first:border-separator flex min-h-11 flex-wrap items-center gap-3 px-4 py-2 text-sm not-first:border-t">
                <span className="text-foreground min-w-0 flex-1 truncate font-medium">{flow.name}</span>
                {canEdit ? (
                  <label className="flex min-h-11 items-center gap-2">
                    {busy === flow.id && <Loader2 className="size-3.5 animate-spin" />}
                    <span className="text-muted-foreground text-xs">{on ? t('active') : t('inactive')}</span>
                    <Switch checked={on} disabled={busy !== null || (!on && !canPublish)} aria-label={on ? t('active') : t('inactive')}
                      onCheckedChange={(value: boolean) => void toggle(flow, value)} />
                  </label>
                ) : (
                  <span className="text-muted-foreground text-xs">{on ? t('active') : t('inactive')}</span>
                )}
                <Link href={channelPath('instagram', 'flows', flow.id)}
                  className="text-primary inline-flex min-h-11 items-center text-sm font-medium underline-offset-2 hover:underline">
                  {t('edit')}
                </Link>
              </div>
            );
          })}
        </GroupedList>
      )}
    </div>
  );
}
