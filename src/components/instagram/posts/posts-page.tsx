'use client';

// Instagram > Posts (v3.3-d): the posts, reels and stories made here, newest first, with their state and what went wrong. Members
// read; admins make and change them. GET /api/instagram/posts says whether posting is on (IG_PUBLISHING_ENABLED): off, the list
// stays and waiting posts can still be cancelled. While a post is on its way the list looks again by itself.
import { useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ExternalLink, Images, Plus } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { accountOptionLabel, effectiveAccountFilter, InstagramAccountFilter } from '@/components/instagram/conversation-account';
import { useInstagramAccountsState } from '@/components/instagram/use-instagram-accounts';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageHeader } from '@/components/ui/page-header';
import { PageLoading } from '@/components/ui/page-loading';
import { TablePagination } from '@/components/ui/table-pagination';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { isMoving, isWaiting, postFileUrl, postsUrl, readPosts, REFRESH_MS, type PostList, type PostView } from './post-api';
import { PostDetails } from './post-details';
import { FileThumb } from './post-files';
import { PostSheet, type PostStart } from './post-sheet';
import { PostReason, PostStateBadge } from './post-state';

/** The filter's choices; "Scheduled" includes the server's own preparing step. */
const FILTERS = { all: '', draft: 'draft', scheduled: 'scheduled,preparing', publishing: 'publishing', published: 'published', failed: 'failed', needs_look: 'needs_look', cancelled: 'cancelled' } as const;
type Filter = keyof typeof FILTERS;

export function PostRow({ post, accountLabel, onOpen }: { post: PostView; accountLabel: string; onOpen: () => void }) {
  const t = useTranslations('InstagramPosts');
  const { formatDate } = useWorkspaceTime();
  const line = post.caption?.split('\n').find((text) => text.trim()) ?? t('noCaption', { kind: t(`sheet.kinds.${post.kind}`) });
  const time = post.publishedAt ?? post.scheduledAt;
  return (
    <div data-post={post.id} className="flex items-center not-first:border-t not-first:border-separator">
      <button type="button" onClick={onOpen}
        className="flex min-w-0 flex-1 items-center gap-3 px-4 py-3 text-start transition-colors outline-none hover:bg-muted/60 focus-visible:bg-muted focus-visible:ring-3 focus-visible:ring-inset focus-visible:ring-ring/50">
        <FileThumb src={post.files[0] ? postFileUrl(post.files[0].id) : null} mediaKind={post.files[0]?.mediaKind ?? (post.kind === 'reel' ? 'video' : 'picture')} className="size-14" />
        <span className="min-w-0 flex-1 space-y-1">
          <span dir="auto" className="block truncate text-sm font-medium">{line}</span>
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <PostStateBadge post={post} />
            <span className="max-w-full truncate">{accountLabel}</span>
            <span>{time ? formatDate(time) : t('noTime')}</span>
          </span>
          <PostReason post={post} className="block text-xs text-muted-foreground" />
        </span>
      </button>
      {post.permalink && (
        <a href={post.permalink} target="_blank" rel="noopener noreferrer" aria-label={t('openOnInstagram', { post: line })}
          className="me-2 flex size-11 shrink-0 items-center justify-center rounded-full text-primary outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">
          <ExternalLink className="size-4" aria-hidden />
        </a>
      )}
    </div>
  );
}

/** The page. Another workspace starts it afresh. */
export function InstagramPostsView() {
  const { accountId } = useAuth();
  return accountId ? <PostsList key={accountId} /> : <PageLoading />;
}

export function PostsList() {
  const t = useTranslations('InstagramPosts');
  const tPicker = useTranslations('Instagram.accountPicker');
  const router = useRouter();
  const pathname = usePathname();
  const openId = useSearchParams().get('post');
  const canEdit = useCan('edit-settings');
  const accounts = useInstagramAccountsState();
  const [chosenAccount, setChosenAccount] = useState<string | null>(null);
  const account = effectiveAccountFilter(accounts.accounts, chosenAccount);
  const [filter, setFilter] = useState<Filter>('all');
  const [page, setPage] = useState(0);
  const [list, setList] = useState<PostList | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<{ post: PostView | null; start: PostStart } | null>(null);
  const url = postsUrl({ account, status: FILTERS[filter], page });
  /** `quiet`: the list looks again by itself, so a failure keeps what is on screen. */
  const [turn, setTurn] = useState({ quiet: false });
  const load = () => setTurn({ quiet: false });
  const lookAgain = () => setTurn({ quiet: true });

  useEffect(() => {
    let live = true; // an answer to an older question than the one on screen is dropped
    void readPosts(url).then((answer) => {
      if (!live) return;
      if (!answer.ok) return void (turn.quiet || setFailed(true));
      setFailed(false);
      setList(answer.data);
      // The last post of this page left it (another state, or cancelled).
      if (!answer.data.posts.length && answer.data.page > 0) setPage(0);
    });
    return () => { live = false; };
  }, [url, turn]);
  // Another filter or page: the old rows do not stay under it.
  const show = (change: () => void) => { change(); load(); setList((old) => (old ? { ...old, posts: [], total: -1 } : old)); };
  const loading = !list || list.total < 0;

  // Also for a post whose time comes while the page is open.
  const waiting = list?.publishingEnabled ? list.posts : null;
  useEffect(() => {
    if (!waiting?.some(isWaiting)) return;
    const timer = setInterval(() => { if (waiting.some((post) => isMoving(post, new Date()))) lookAgain(); }, REFRESH_MS);
    return () => clearInterval(timer);
  }, [waiting]);

  const open = (id: string) => router.push(`${pathname}?post=${encodeURIComponent(id)}`, { scroll: false });
  const closeDetails = () => router.replace(pathname, { scroll: false });
  const labelOf = (post: PostView) => {
    const known = accounts.accounts.find((a) => a.id === post.instagramAccountId);
    return known ? accountOptionLabel(known, tPicker) : post.accountUsername ? `@${post.accountUsername}` : t('details.accountGone');
  };
  const filtered = filter !== 'all' || account !== null;
  const canCreate = canEdit && list?.publishingEnabled === true;
  const newPost = <Button type="button" onClick={() => setEditing({ post: null, start: { instagramAccountId: account ?? undefined } })}><Plus className="size-4" aria-hidden />{t('new')}</Button>;
  const pages = list ? Math.ceil(list.total / list.pageSize) : 0;

  return (
    <div data-support-area="instagram.posts">
      <PageHeader title={t('title')} subtitle={t('description')} primaryAction={canCreate ? newPost : undefined}>
        <InstagramAccountFilter accounts={accounts.accounts} value={account} onChange={(next) => show(() => { setChosenAccount(next); setPage(0); })} />
        <OptionSelect fit aria-label={t('filter')} className="min-h-11 sm:min-h-9" value={filter} onValueChange={(next) => show(() => { setFilter(next as Filter); setPage(0); })}
          options={(Object.keys(FILTERS) as Filter[]).map((value) => ({ value, label: value === 'all' ? t('allStates') : t(`status.${value}`) }))} />
      </PageHeader>
      <div className="space-y-4">
        {list && !list.publishingEnabled && (
          <div role="status" data-testid="posting-off" className="rounded-2xl bg-muted/60 p-4 text-sm">
            <p className="font-medium">{t('off')}</p>
            <p className="mt-1 text-muted-foreground">{t('offBody')}</p>
          </div>
        )}
        {list && list.publishingEnabled && !canEdit && <p className="px-1 text-xs text-muted-foreground">{t('readOnly')}</p>}
        {failed ? <InlineError message={t('loadFailed')} onRetry={() => { setFailed(false); setList(null); load(); }} />
          : loading ? <PageLoading rows={4} />
          : list.posts.length === 0
            ? <EmptyState icon={Images} title={t(filtered ? 'emptyFiltered' : 'empty')} body={!filtered && canCreate ? t('emptyBody') : undefined} />
            : (
              <GroupedList>
                {list.posts.map((post) => <PostRow key={post.id} post={post} accountLabel={labelOf(post)} onOpen={() => open(post.id)} />)}
              </GroupedList>
            )}
        {!failed && !loading && pages > 1 && (
          <TablePagination page={list.page} totalPages={pages} onPageChange={(next) => show(() => setPage(next))}
            summary={t('range', { from: list.page * list.pageSize + 1, to: list.page * list.pageSize + list.posts.length, total: list.total })}
            labels={{ nav: t('pages.nav'), previous: t('pages.previous'), next: t('pages.next'), page: (n) => t('pages.page', { page: n }) }} />
        )}
      </div>
      {openId && (
        <PostDetails key={openId} id={openId} canEdit={canEdit} publishingEnabled={list?.publishingEnabled === true} onClose={closeDetails} onChanged={load}
          onEdit={(post) => { closeDetails(); setEditing({ post, start: {} }); }}
          onReuse={({ instagramAccountId, kind, caption, shareToFeed }) => { closeDetails(); setEditing({ post: null, start: { instagramAccountId, kind, caption, shareToFeed } }); }} />
      )}
      {editing && (
        <PostSheet post={editing.post} start={editing.start} accounts={accounts} onClose={() => setEditing(null)} onUnclear={load}
          onShow={(post) => { setEditing(null); load(); open(post.id); }}
          onSaved={(_post, mode) => {
            setEditing(null);
            toast.success(t(`saved.${mode}`));
            load();
          }} />
      )}
    </div>
  );
}
