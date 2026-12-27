'use client';

// Settings › Needs review (admins and owners): sends whose outcome is uncertain, from
// GET /api/needs-review. Each row says what it was and links to its contact and chat; the admin
// checks the chat and picks "Was sent" or "Send again" (POST /api/needs-review/[id]/resolve).
// "Send again" asks first: if the first message did arrive, the customer gets it twice.
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import { useAreaAccess } from '@/hooks/use-area';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { CircleCheck } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { InlineError } from '@/components/ui/inline-error';
import { authFetch } from '@/lib/auth/client';
import { channelPath } from '@/lib/channels/routes';
import { formatDate } from '@/lib/format/date';
import type { NeedsReviewItem, NeedsReviewPage } from '@/lib/needs-review/review';
import { cn } from '@/lib/utils';
import { SettingsPanelHead } from './settings-panel-head';
import { SETTINGS_ROW_HAIRLINE, SettingsGroup, SettingsLoading } from './settings-row';

export function NeedsReviewPanel({ onCountChange }: { onCountChange?: (count: number) => void }) {
  const t = useTranslations('NeedsReview');
  const confirm = useConfirm();
  const [items, setItems] = useState<NeedsReviewItem[] | null>(null);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(25);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async (target: number) => {
    setFailed(false);
    try {
      const res = await authFetch(`/api/needs-review?page=${target}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as NeedsReviewPage;
      // A later page is merged by id: rows resolved meanwhile shift the pages.
      setItems((current) => {
        if (target === 0 || !current) return data.items;
        const seen = new Set(current.map((row) => row.id));
        return [...current, ...data.items.filter((row) => !seen.has(row.id))];
      });
      setTotal(data.total);
      setPageSize(data.page_size);
      onCountChange?.(data.total);
    } catch {
      setFailed(true);
    }
  }, [onCountChange]);

  useEffect(() => {
    // Fetches on mount; state is set after the response arrives.
    void load(0);
  }, [load]);

  async function resolve(item: NeedsReviewItem, action: 'was_sent' | 'send_again') {
    if (action === 'send_again') {
      const ok = await confirm(item.kind === 'voice_dial'
        ? { title: item.contact?.name ? t('confirmCallNamed', { name: item.contact.name }) : t('confirmCallTitle'), body: t('confirmCallBody'), confirmLabel: t('callAgain'), destructive: true }
        : item.can_send_again
        ? { title: t('confirmSendTitle'), body: t('confirmSendBody'), confirmLabel: t('sendAgain'), destructive: true }
        : { title: t('confirmNotSentTitle'), body: t(item.kind === 'instagram_comment' ? 'confirmNotSentCommentBody' : 'confirmNotSentBody'), confirmLabel: t('markNotSent'), destructive: true });
      if (!ok) return;
    }
    setBusy(item.id);
    try {
      const res = await authFetch(`/api/needs-review/${encodeURIComponent(item.id)}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      // Still open, but not to be decided now: it stays on the list.
      if (res.status === 409 && ((await res.json().catch(() => null)) as { code?: unknown } | null)?.code === 'not_yet') { toast.info(t('notYet')); return; }
      if (res.status === 404 || res.status === 409) toast.info(t('gone'));
      else if (!res.ok) throw new Error(String(res.status));
      else {
        const result = (await res.json()) as { requeued: boolean };
        toast.success(item.kind === 'voice_action' ? t('doneHandled')
          : item.kind === 'voice_dial' ? t(result.requeued ? 'doneCallAgain' : action === 'was_sent' && item.can_send_again ? 'doneCalled' : 'doneNoCall')
          : action === 'was_sent' ? t('doneSent')
          : item.kind === 'campaign' ? t('doneCampaign')
            : result.requeued ? t('doneQueued') : t('doneCleared'));
      }
      // Off the list either way (resolved now, or by someone else).
      setItems((current) => current?.filter((row) => row.id !== item.id) ?? current);
      setTotal((n) => {
        const next = Math.max(0, n - 1);
        onCountChange?.(next);
        return next;
      });
    } catch {
      toast.error(t('actionFailed'));
    } finally {
      setBusy(null);
    }
  }

  const next = () => void load(Math.floor((items?.length ?? 0) / pageSize));
  const head = <SettingsPanelHead title={t('title')} description={t('subtitle')} note />;
  if (failed && !items) return <div>{head}<InlineError message={t('failed')} onRetry={() => void load(0)} /></div>;
  if (!items) return <div>{head}<SettingsLoading rows={4} /></div>;
  if (!items.length) return <div>{head}<EmptyState icon={CircleCheck} title={t('empty')} body={t('emptyBody')} /></div>;

  return (
    <div data-support-area="settings.needs-review">
      {head}
      <SettingsGroup title={t('count', { count: total })}>
        {items.map((item) => (
          <NeedsReviewRow key={item.id} item={item} busy={busy === item.id} onResolve={(action) => void resolve(item, action)} />
        ))}
      </SettingsGroup>
      {items.length < total && (
        <div className="mt-4 flex justify-center">
          {failed ? (
            <InlineError message={t('failed')} onRetry={next} />
          ) : (
            <Button variant="ghost" onClick={next}>{t('loadMore')}</Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A settings row: what it was, then the reason and date, then its contact and chat; actions on the right (wrapping under on a phone).
 * A voice_field is no send: it is approved or rejected on the page of its call. A voice_action is none either: staff look and close it.
 * So is a voice_dial that nobody can be called again for.
 */
export function NeedsReviewRow({ item, busy, onResolve }: { item: NeedsReviewItem; busy: boolean; onResolve: (action: 'was_sent' | 'send_again') => void }) {
  const t = useTranslations('NeedsReview');
  const tAction = useTranslations('Voice.actions.items');
  const actionKey = `${item.voice_action}.name` as 'hand_off.name';
  const locale = useLocale();
  const { timeZone } = useWorkspaceTime();
  // The page belongs to chats; these links open contacts and calls.
  const { isOpen } = useAreaAccess();
  const contactHref = `/contacts/${encodeURIComponent(item.contact?.id ?? '')}`;
  const dial = item.kind === 'voice_dial', closeOnly = item.kind === 'voice_action' || (dial && !item.can_send_again);
  const callHref = `/inbox/calls/ai/${item.call_id}`;
  return (
    <div className={cn(SETTINGS_ROW_HAIRLINE, '@container')}>
      <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 @2xl:py-5">
        <div className="min-w-0 flex-1 basis-56">
          <div className="text-body font-medium text-foreground @2xl:text-base">{t(`kinds.${item.kind}`)}{item.voice_action && tAction.has(actionKey) ? `: ${tAction(actionKey)}` : null}</div>
          <div className="mt-0.5 text-xs text-muted-foreground @2xl:text-sm">
            {t(`reasons.${item.reason}`)} · {formatDate(item.created_at, { style: 'datetime', locale, timeZone })}
          </div>
          {item.contact || item.conversation_id || item.call_id || item.kind === 'instagram_comment' ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-xs @2xl:text-sm">
              {item.contact ? (isOpen(contactHref) ? (
                <Link className="text-primary hover:underline" href={contactHref}>
                  {item.contact.name || t('unnamed')}
                </Link>
              ) : <span>{item.contact.name || t('unnamed')}</span>) : null}
              {item.contact && item.conversation_id ? <span aria-hidden className="text-muted-foreground">·</span> : null}
              {item.conversation_id ? (
                <Link className="text-primary hover:underline" href={`/inbox?c=${encodeURIComponent(item.conversation_id)}`}>
                  {t('openChat')}
                </Link>
              ) : null}
              {item.call_id && isOpen(callHref) ? (
                <Link className="text-primary hover:underline" href={callHref}>
                  {t('openCall')}
                </Link>
              ) : null}
              {item.kind === 'instagram_comment' ? (
                <Link className="text-primary hover:underline" href={channelPath('instagram', 'comments')}>
                  {t('openComments')}
                </Link>
              ) : null}
            </div>
          ) : null}
        </div>
        {item.kind !== 'voice_field' && (
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {!closeOnly && (
              <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => onResolve('send_again')}>
                {dial ? t('callAgain') : item.can_send_again ? t('sendAgain') : t('markNotSent')}
              </Button>
            )}
            <Button size="sm" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy} onClick={() => onResolve('was_sent')}>
              {t(closeOnly ? 'markHandled' : dial ? 'wentOut' : 'wasSent')}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
