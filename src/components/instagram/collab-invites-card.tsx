'use client';

// A06 (112): Instagram › Home › Collaboration invites. Other accounts can ask this one to be co-author of a post. Admins read
// the open invites from Instagram with a click and accept or decline each after a question; nothing is loaded, answered or
// kept by itself. After an unclear answer the list is read again, the answer is never sent again.
import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { Image as ImageIcon, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Bdi, Ltr } from '@/components/ui/bdi';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { useCan } from '@/hooks/use-can';
import { refusedStatus } from '@/lib/api/refused-status';
import { authFetch } from '@/lib/auth/client';
import { channelSettingsPath } from '@/lib/channels/routes';
import {
  COLLAB_ERRORS, COLLAB_RECONNECT, inviteGone, type CollabError, type CollabInvite, type CollabInvitePage, type CollabResult,
} from '@/lib/instagram/collab-invites';
import { useCollabInvitesEnabled, type InstagramAccountOption } from './use-instagram-accounts';

/** The code of a refused request; null when it has none we know (then nobody knows whether Instagram was asked). */
export function failureOf(status: number, body: unknown): CollabError | null {
  const code = (body as { code?: unknown } | null)?.code;
  if ((COLLAB_ERRORS as readonly unknown[]).includes(code)) return code as CollabError;
  return refusedStatus(status);
}

/** The open invites as Instagram lists them now, or why they could not be read. */
async function read(url: string): Promise<CollabInvitePage | CollabError> {
  try {
    const res = await authFetch(url, { cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (!res.ok) return failureOf(res.status, body) ?? 'read_failed';
    return Array.isArray(body?.invites) ? (body as CollabInvitePage) : 'read_failed';
  } catch {
    return 'read_failed';
  }
}

/** Nothing while the switch is off, for members who are not admins and without a connected account. */
export function CollabInvitesCard({ accounts }: { accounts: InstagramAccountOption[] }) {
  const t = useTranslations('Instagram.collabInvites');
  const id = useId();
  const enabled = useCollabInvitesEnabled();
  const canAnswer = useCan('edit-settings', 'channels');
  const connected = accounts.filter((account) => account.status !== 'disconnected');
  if (!enabled || !canAnswer || connected.length === 0) return null;
  return (
    <section data-support-area="instagram.home.collab-invites" className="space-y-3" aria-labelledby={id}>
      <div className="space-y-1">
        <h2 id={id} className="text-sm font-semibold text-foreground">{t('title')}</h2>
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
      </div>
      {connected.map((account) => <AccountInvites key={account.id} account={account} named={connected.length > 1} />)}
    </section>
  );
}

/** @name that keeps its direction inside a right-to-left sentence. */
const at = (name: string) => `\u2066@${name}\u2069`;

function AccountInvites({ account, named }: { account: InstagramAccountOption; named: boolean }) {
  const t = useTranslations('Instagram.collabInvites');
  const confirm = useConfirm();
  const group = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<CollabInvitePage | null>(null);
  const [loading, setLoading] = useState(false);
  const [answering, setAnswering] = useState<string | null>(null);
  const [error, setError] = useState<CollabError | null>(account.connectionKind === 'unified' ? null : 'other_login');
  // The page was left while Instagram is asked: the refusal is then a toast.
  const shown = useRef(false);
  useEffect(() => {
    shown.current = true;
    return () => { shown.current = false; };
  }, []);
  const url = `/api/instagram/accounts/${encodeURIComponent(account.id)}/collaboration-invites`;

  async function load() {
    if (loading || answering) return;
    setLoading(true);
    setError(null);
    const answer = await read(url);
    if (typeof answer === 'string') setError(answer);
    else setPage(answer);
    setLoading(false);
  }

  async function answer(invite: CollabInvite, accept: boolean) {
    if (loading || answering) return;
    const owner = invite.owner ? at(invite.owner) : t('unknownOwner');
    if (!(await confirm({
      title: t(accept ? 'acceptTitle' : 'declineTitle', { owner }),
      body: t(accept ? 'acceptBody' : 'declineBody'),
      confirmLabel: t(accept ? 'accept' : 'decline'),
      focusCancel: true,
    }))) return;
    setAnswering(invite.media_id);
    setError(null);
    let result: CollabResult | null = null;
    let code: CollabError | null = null;
    let now: CollabInvitePage | null = null;
    try {
      const res = await authFetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ media_id: invite.media_id, accept }),
      });
      const body = await res.json().catch(() => null);
      if (res.ok) result = body?.result ?? null;
      else code = failureOf(res.status, body);
      if (Array.isArray(body?.invites)) now = body as CollabInvitePage;
    } catch {
      // The answer was lost on the way: the list is read below.
    }
    if (!result && !code) {
      const again = await read(url);
      if (typeof again !== 'string') now = again;
      if (now && inviteGone(now, invite.media_id)) result = 'gone';
      else code = 'unclear';
    }
    if (now) setPage(now);
    if (result) {
      setPage((before) => before && { ...before, invites: before.invites.filter((other) => other.media_id !== invite.media_id) });
      toast.success(t(result));
      // The pressed button is gone: the keyboard goes on from the top of this list.
      group.current?.querySelector('button')?.focus();
    } else if (code) {
      setError(code);
      if (!shown.current) toast.error(t(`errors.${code}`));
    }
    setAnswering(null);
  }

  return (
    <div ref={group}>
      <GroupedList header={named ? <Bdi>{account.label}</Bdi> : undefined}>
        {account.connectionKind === 'unified' && (
          <GroupedListRow
            onClick={() => void load()}
            title={<span className="font-medium text-primary">{t(page ? 'again' : 'show')}</span>}
            trailing={loading ? <Loader2 aria-hidden className="size-4 animate-spin" /> : undefined}
          />
        )}
        {page && page.invites.length > 0 && (
          <ul>
            {page.invites.map((invite) => (
              <InviteItem key={invite.media_id} invite={invite} busy={answering === invite.media_id} disabled={loading || answering !== null}
                onAnswer={(accept) => void answer(invite, accept)} />
            ))}
          </ul>
        )}
        {error && (
          <div role="alert" className="border-separator px-4 py-3 text-sm text-foreground not-first:border-t">
            <p>{t(`errors.${error}`)}</p>
            {COLLAB_RECONNECT.includes(error) && (
              <Link href={channelSettingsPath('instagram')} className="inline-flex min-h-11 items-center font-medium text-primary hover:underline sm:min-h-9">
                {t('openSettings')}
              </Link>
            )}
          </div>
        )}
      </GroupedList>
      <p role="status" className="px-4 pt-1.5 text-footnote text-muted-foreground empty:hidden">
        {loading || answering ? t('loading') : page
          ? page.invites.length === 0 ? (page.more ? t('more') : t('empty')) : `${t('count', { count: String(page.invites.length) })}${page.more ? ` ${t('more')}` : ''}`
          : null}
      </p>
    </div>
  );
}

export function InviteItem({ invite, busy, disabled, onAnswer }: {
  invite: CollabInvite; busy: boolean; disabled: boolean; onAnswer: (accept: boolean) => void;
}) {
  const t = useTranslations('Instagram.collabInvites');
  const [broken, setBroken] = useState(false);
  const owner = invite.owner ? `@${invite.owner}` : t('unknownOwner');
  return (
    <li className="flex gap-3 border-t border-separator px-4 py-3">
      <div className="flex size-16 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted text-muted-foreground">
        {invite.picture_url && !broken ? (
          // eslint-disable-next-line @next/next/no-img-element -- an expiring Instagram address, never stored or proxied
          <img src={invite.picture_url} alt="" loading="lazy" referrerPolicy="no-referrer" className="size-full object-cover" onError={() => setBroken(true)} />
        ) : <ImageIcon aria-hidden className="size-5" />}
      </div>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="space-y-0.5">
          <p className="text-body font-medium break-all">{invite.owner ? <Ltr>{owner}</Ltr> : owner}</p>
          {invite.caption
            ? <p className="text-sm break-words whitespace-pre-line text-muted-foreground"><Bdi>{invite.caption}</Bdi></p>
            : <p className="text-sm text-muted-foreground">{t('noText')}</p>}
        </div>
        <div className="flex flex-wrap gap-2">
          {([true, false] as const).map((accept) => (
            <Button key={String(accept)} type="button" size="sm" variant={accept ? 'default' : 'outline'} className="min-h-11 min-w-24 sm:min-h-9"
              aria-label={`${t(accept ? 'accept' : 'decline')}: ${owner}`} aria-disabled={disabled || undefined}
              onClick={() => { if (!disabled) onAnswer(accept); }}>
              {busy && accept && <Loader2 aria-hidden className="size-4 animate-spin" />}
              {t(accept ? 'accept' : 'decline')}
            </Button>
          ))}
        </div>
      </div>
    </li>
  );
}
