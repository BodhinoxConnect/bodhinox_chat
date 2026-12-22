'use client';

// Instagram › Comments › Moderate (igp-d, behind INSTAGRAM_COMMENT_MODERATION_ENABLED; admins): pick an account and a
// post, read its comments as Instagram has them now, and reply to, hide, show or delete one, or turn the post's
// comments off or on. Each click is queued (202) and run once by the worker; the panel polls its state. An unclear
// result shows "Check on Instagram" on the comment, with a link and Refresh and no way to repeat it blindly.
// Deleting asks first. Apple's way: grouped lists, the shared states, 44px buttons.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { ChevronLeft, Image as ImageIcon, Loader2, MessageCircle, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { useTranslations } from 'next-intl';

import { accountHandle, type InstagramStatus } from '@/components/instagram/comment-accounts';
import { instagramCall, jsonInit } from '@/components/instagram/comment-rules-editor';
import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm, type ConfirmOptions } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { GroupedList, GroupedListRow } from '@/components/ui/grouped-list';
import { InlineError } from '@/components/ui/inline-error';
import { OptionSelect } from '@/components/ui/option-select';
import { PageLoading } from '@/components/ui/page-loading';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { formatRelative } from '@/lib/automations/trigger-meta';
import { channelSettingsPath } from '@/lib/channels/routes';
import type {
  ModerationAction, ModerationActionStatus, ModerationActionView, ModerationCommentView, ModerationPage, ModerationReplyView,
} from '@/lib/instagram/comment-moderation';
import type { AutoHideReason } from '@/lib/instagram/comment-auto-hide';
import type { InstagramAccountView } from '@/lib/instagram/connection';
import { INSTAGRAM_LIMITS, validCommentReply } from '@/lib/instagram/graph-limits';

interface Post { id: string; caption: string | null; previewUrl: string | null; permalink: string | null; timestamp: string | null }

const ERROR_CODES = ['action_in_progress', 'disabled', 'account_unavailable', 'permission_missing', 'token_invalid', 'rate_limited',
  'meta_rejected', 'invalid', 'staging_refused', 'hourly_limit'] as const;
type ErrorKey = (typeof ERROR_CODES)[number] | 'generic';
export const errorKey = (code: unknown): ErrorKey =>
  (ERROR_CODES as readonly unknown[]).includes(code) ? code as ErrorKey : 'generic';

/** The Moderate view exists only for admins of a deployment with the switch on. */
export const canModerateComments = (status: InstagramStatus | null, canEdit: boolean): boolean =>
  canEdit && status?.enabled === true && status.commentModerationEnabled === true;

/** The comments (and, as the post id, the post itself) whose newest action has no known result. */
export function uncheckedTargets(actions: readonly ModerationActionView[], mediaId: string): Set<string> {
  const newest = new Map<string, ModerationActionStatus>();
  for (const action of actions) {
    const target = action.commentId ?? mediaId;
    if (!newest.has(target)) newest.set(target, action.status);
  }
  return new Set([...newest].filter(([, status]) => status === 'queued' || status === 'unknown').map(([target]) => target));
}

/** Why a comment was hidden automatically (igp-e), by comment id. Newest first: an admin's later hide or unhide takes over. */
export function autoHideReasons(actions: readonly ModerationActionView[]): Map<string, AutoHideReason> {
  const newest = new Map<string, AutoHideReason | null>();
  for (const { commentId, action, status, reason } of actions)
    if (commentId && (action === 'hide' || action === 'unhide') && status !== 'failed' && !newest.has(commentId)) newest.set(commentId, reason);
  return new Map([...newest].filter((entry): entry is [string, AutoHideReason] => entry[1] !== null));
}

export interface FailedAutoHide { reason: AutoHideReason; errorCode: string | null }

/** The comments the rules matched but could not hide, by comment id. A later hide or unhide that did not fail takes over. */
export function failedAutoHides(actions: readonly ModerationActionView[]): Map<string, FailedAutoHide> {
  const newest = new Map<string, FailedAutoHide | null>();
  for (const { commentId, action, status, reason, errorCode } of actions) {
    if (!commentId || newest.has(commentId) || (action !== 'hide' && action !== 'unhide')) continue;
    if (status !== 'failed') newest.set(commentId, null);
    else if (reason) newest.set(commentId, { reason, errorCode });
  }
  return new Map([...newest].filter((entry): entry is [string, FailedAutoHide] => entry[1] !== null));
}

export const POLL_ATTEMPTS = 15;
export type ActionOutcome = { status: 'done' } | { status: 'failed'; errorCode: string | null } | { status: 'check' };

/** Reads an action once a second until it settles; unknown, or still queued at the end, is 'check'. Never repeats the action. */
export async function pollAction(read: () => Promise<{ status: ModerationActionStatus; errorCode: string | null } | null>,
  wait: () => Promise<void> = () => new Promise((resolve) => setTimeout(resolve, 1000))): Promise<ActionOutcome> {
  for (let i = 0; i < POLL_ATTEMPTS; i++) {
    await wait();
    const state = await read().catch(() => null);
    if (state?.status === 'done') return { status: 'done' };
    if (state?.status === 'failed') return { status: 'failed', errorCode: state.errorCode };
    if (state?.status === 'unknown') break;
  }
  return { status: 'check' };
}

/** The request body of an action. Deleting asks first; null when the person cancels. */
export async function actionBody(action: ModerationAction, ids: { mediaId: string; commentId?: string; text?: string },
  confirm: () => Promise<boolean>): Promise<Record<string, unknown> | null> {
  if (action === 'delete' && !(await confirm())) return null;
  return {
    action, media_id: ids.mediaId,
    ...(ids.commentId ? { comment_id: ids.commentId } : {}),
    ...(action === 'reply' ? { text: ids.text?.trim() } : {}),
    ...(action === 'delete' ? { confirm: true } : {}),
  };
}

const BUTTON = 'min-h-11 sm:min-h-8';
const ROW = 'not-first:border-separator px-4 py-3 text-sm not-first:border-t';

/** The note on a comment or post whose last action has no known result: look on Instagram, never "try again". */
export function CheckNote({ permalink, onRefresh }: { permalink: string | null; onRefresh: () => void }) {
  const t = useTranslations('Instagram.moderation');
  return (
    <div role="status" className="space-y-1">
      <p className="text-destructive text-xs font-medium">{t('checkOnInstagram')}</p>
      <p className="text-muted-foreground text-xs">{t('checkOnInstagramHint')}</p>
      <div className="flex flex-wrap gap-2">
        {permalink && (
          <a href={permalink} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'outline', className: BUTTON })}>
            {t('openOnInstagram')}
          </a>
        )}
        <Button type="button" variant="ghost" className={BUTTON} onClick={onRefresh}>{t('refresh')}</Button>
      </div>
    </div>
  );
}

/** "Comments on this post": a switch when Instagram says which it is, else one button for each. */
export function PostCommentsControl({ enabled, busy, onChange }: { enabled: boolean | null; busy: boolean; onChange: (on: boolean) => void }) {
  const t = useTranslations('Instagram.moderation');
  if (enabled !== null) {
    return (
      <div className="flex min-h-11 items-center justify-between gap-3">
        <span id="moderate-post-comments" className="text-sm">{t('commentsOnPost')}</span>
        <span className="flex items-center gap-2">
          <span className="text-muted-foreground text-sm">{enabled ? t('commentsOn') : t('commentsOff')}</span>
          <Switch aria-labelledby="moderate-post-comments" checked={enabled} disabled={busy} onCheckedChange={onChange} />
        </span>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <p className="text-sm">{t('commentsOnPost')}</p>
      <p className="text-muted-foreground text-xs">{t('commentsStateUnknown')}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className={BUTTON} disabled={busy} onClick={() => onChange(false)}>{t('turnOff')}</Button>
        <Button type="button" variant="outline" className={BUTTON} disabled={busy} onClick={() => onChange(true)}>{t('turnOn')}</Button>
      </div>
    </div>
  );
}

export interface CommentRowProps {
  comment: ModerationReplyView & { likeCount?: number | null };
  busy: boolean;
  check: boolean;
  permalink: string | null;
  when: string | null;
  /** Set when the account's rules hid it. */
  autoReason?: AutoHideReason;
  /** Set when the account's rules matched it but the hide failed: Hide does it by hand. */
  autoFailed?: FailedAutoHide;
  onAct: (action: 'hide' | 'unhide' | 'delete') => void;
  /** Absent on a reply: Instagram threads are one level deep. */
  onReply?: () => void;
  onRefresh: () => void;
}

export function CommentRow({ comment, busy, check, permalink, when, autoReason, autoFailed, onAct, onReply, onRefresh }: CommentRowProps) {
  const t = useTranslations('Instagram.moderation');
  return (
    <div className="space-y-2" data-comment={comment.id}>
      <div className="flex flex-wrap items-center gap-2">
        {comment.username && <span className="font-medium">@{comment.username}</span>}
        {when && <span className="text-muted-foreground text-xs">{when}</span>}
        {comment.hidden === true && <Badge variant="secondary">{t('hidden')}</Badge>}
        {comment.hidden === true && autoReason && <Badge variant="outline">{t(`autoHidden.${autoReason}`)}</Badge>}
        {!!comment.likeCount && <span className="text-muted-foreground text-xs">{t('likes', { count: comment.likeCount })}</span>}
      </div>
      <p className="break-words whitespace-pre-wrap">{comment.text}</p>
      {comment.own && <p className="text-muted-foreground text-xs">{t('ownCommentHint')}</p>}
      {autoFailed && comment.hidden !== true && !comment.own && (
        <p className="text-destructive text-xs">{t(`notAutoHidden.${autoFailed.reason}`)} {t(`errors.${errorKey(autoFailed.errorCode)}`)}</p>
      )}
      {busy ? (
        <p role="status" className="text-muted-foreground flex min-h-11 items-center gap-2 text-xs sm:min-h-8"><Loader2 className="size-3.5 animate-spin" />{t('working')}</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          {onReply && <Button type="button" variant="outline" className={BUTTON} onClick={onReply}>{t('reply')}</Button>}
          {!comment.own && (
            <Button type="button" variant="outline" className={BUTTON} onClick={() => onAct(comment.hidden === true ? 'unhide' : 'hide')}>
              {comment.hidden === true ? t('unhide') : t('hide')}
            </Button>
          )}
          <Button type="button" variant="ghost" className={`${BUTTON} text-destructive`} onClick={() => onAct('delete')}>{t('delete')}</Button>
        </div>
      )}
      {check && !busy && <CheckNote permalink={permalink} onRefresh={onRefresh} />}
    </div>
  );
}

function PostComments({ accountId, post, onBack }: { accountId: string; post: Post; onBack: () => void }) {
  const t = useTranslations('Instagram.moderation');
  const tRelative = useTranslations('Automations.relative');
  const { timeZone } = useWorkspaceTime();
  const confirm = useConfirm();
  const [page, setPage] = useState<ModerationPage | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [check, setCheck] = useState<ReadonlySet<string>>(new Set());
  const [replying, setReplying] = useState<{ id: string; text: string } | null>(null);
  /** Only the latest load may draw, and none after the view closed. */
  const turn = useRef(0);
  const open = useRef(true);
  const base = `/api/instagram/accounts/${accountId}`;

  const load = useCallback(async (after?: string) => {
    const mine = ++turn.current;
    const stale = () => mine !== turn.current || !open.current;
    setLoading(true);
    setFailed(null);
    try {
      const query = new URLSearchParams({ media_id: post.id, ...(after ? { after } : {}) });
      const { ok, json } = await instagramCall(`${base}/comments?${query}`);
      if (stale()) return;
      if (!ok) {
        setFailed(typeof json.message === 'string' ? json.message : t('errors.generic'));
        return;
      }
      const loaded = json as unknown as ModerationPage;
      setPage((current) => (after && current
        ? { ...loaded, comments: [...current.comments, ...loaded.comments], commentsEnabled: current.commentsEnabled,
          // Each page brings only its own comments' actions. The new ones come first: they are the newest for the post itself.
          actions: [...loaded.actions, ...current.actions] } : loaded));
      const unchecked = uncheckedTargets(loaded.actions, post.id);
      setCheck((current) => (after ? new Set([...current, ...unchecked]) : unchecked));
    } catch {
      if (!stale()) setFailed(t('errors.generic'));
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [base, post.id, t]);

  useEffect(() => {
    open.current = true;
    void load();
    return () => { open.current = false; };
  }, [load]);

  const mark = (set: typeof setBusy, target: string, on: boolean) => set((current) => {
    const next = new Set(current);
    if (on) next.add(target); else next.delete(target);
    return next;
  });

  const act = async (action: ModerationAction, commentId?: string, text?: string) => {
    const target = commentId ?? post.id;
    if (busy.has(target)) return;
    const question: ConfirmOptions = { title: t('deleteTitle'), body: t('deleteBody'), confirmLabel: t('deleteConfirm'), destructive: true };
    const body = await actionBody(action, { mediaId: post.id, commentId, text }, () => confirm(question));
    if (!body) return;
    mark(setBusy, target, true);
    mark(setCheck, target, false);
    try {
      const { ok, json } = await instagramCall(`${base}/comment-actions`, jsonInit('POST', body));
      if (!ok) {
        toast.error(typeof json.message === 'string' ? json.message : t(`errors.${errorKey(json.error)}`));
        return;
      }
      if (action === 'reply') setReplying(null);
      const outcome = await pollAction(async () => {
        const state = await instagramCall(`${base}/comment-actions/${String(json.id)}`);
        return state.ok ? state.json as unknown as { status: ModerationActionStatus; errorCode: string | null } : null;
      });
      if (outcome.status === 'done') {
        toast.success(t(`done.${action}`));
        if (open.current) await load();
      } else if (outcome.status === 'failed') toast.error(t(`errors.${errorKey(outcome.errorCode)}`));
      else mark(setCheck, target, true);
    } catch {
      // The request itself got no answer: it may or may not have been queued.
      mark(setCheck, target, true);
    } finally {
      mark(setBusy, target, false);
    }
  };

  const refresh = () => void load();
  const hiddenFor = useMemo(() => autoHideReasons(page?.actions ?? []), [page]);
  const notHidden = useMemo(() => failedAutoHides(page?.actions ?? []), [page]);
  const row = (comment: ModerationReplyView | ModerationCommentView, onReply?: () => void) => (
    <CommentRow comment={comment} busy={busy.has(comment.id)} check={check.has(comment.id)} permalink={post.permalink}
      when={comment.timestamp ? formatRelative(comment.timestamp, tRelative, timeZone) : null} autoReason={hiddenFor.get(comment.id)}
      autoFailed={notHidden.get(comment.id)}
      onAct={(action) => void act(action, comment.id)} onReply={onReply} onRefresh={refresh} />
  );

  return (
    <div className="space-y-4">
      <Button type="button" variant="ghost" className={BUTTON} onClick={onBack}><ChevronLeft className="size-4" />{t('back')}</Button>
      <GroupedList>
        <div className={`${ROW} space-y-3`}>
          {post.caption && <p className="line-clamp-3 break-words">{post.caption}</p>}
          <div className="flex flex-wrap gap-2">
            {post.permalink && (
              <a href={post.permalink} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'outline', className: BUTTON })}>
                {t('openOnInstagram')}
              </a>
            )}
            <Button type="button" variant="outline" className={BUTTON} disabled={loading} onClick={refresh}>
              <RefreshCw className={loading ? 'size-4 animate-spin' : 'size-4'} />{t('refresh')}
            </Button>
          </div>
        </div>
        {page && (
          <div className={`${ROW} space-y-2`}>
            <PostCommentsControl enabled={page.commentsEnabled} busy={busy.has(post.id)} onChange={(on) => void act(on ? 'comments_on' : 'comments_off')} />
            {check.has(post.id) && !busy.has(post.id) && <CheckNote permalink={post.permalink} onRefresh={refresh} />}
          </div>
        )}
      </GroupedList>

      {failed && <InlineError message={failed} onRetry={refresh} />}
      {!page && !failed && <PageLoading rows={4} />}
      {page?.comments.length === 0 && <EmptyState icon={MessageCircle} title={t('noComments')} />}
      {!!page?.comments.length && (
        <GroupedList>
          {page.comments.map((comment) => (
            <div key={comment.id} className={`${ROW} space-y-3`}>
              {row(comment, () => setReplying({ id: comment.id, text: '' }))}
              {replying?.id === comment.id && !busy.has(comment.id) && (
                <div className="space-y-2">
                  <Textarea value={replying.text} aria-label={t('replyPlaceholder')} placeholder={t('replyPlaceholder')} autoFocus
                    onChange={(e) => setReplying({ id: comment.id, text: e.target.value })} />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground text-xs">{[...replying.text].length}/{INSTAGRAM_LIMITS.commentReplyChars}</span>
                    <Button type="button" className={BUTTON} disabled={!validCommentReply(replying.text)}
                      onClick={() => void act('reply', comment.id, replying.text)}>{t('sendReply')}</Button>
                  </div>
                </div>
              )}
              {comment.replies.length > 0 && (
                <div className="border-separator space-y-3 border-l pl-4">
                  {comment.replies.map((reply) => <div key={reply.id}>{row(reply)}</div>)}
                </div>
              )}
            </div>
          ))}
        </GroupedList>
      )}
      {page?.next && (
        <Button type="button" variant="outline" className={BUTTON} disabled={loading} onClick={() => void load(page.next!)}>{t('loadMoreComments')}</Button>
      )}
    </div>
  );
}

function PostList({ accountId, onPick }: { accountId: string; onPick: (post: Post) => void }) {
  const t = useTranslations('Instagram.moderation');
  const { formatWith } = useWorkspaceTime();
  const [posts, setPosts] = useState<Post[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (after?: string) => {
    setLoading(true);
    setFailed(null);
    try {
      const { ok, json } = await instagramCall(`/api/instagram/accounts/${accountId}/media${after ? `?after=${encodeURIComponent(after)}` : ''}`);
      if (!ok) {
        setFailed(typeof json.message === 'string' ? json.message : t('errors.generic'));
        return;
      }
      const page = json as unknown as { posts: Post[]; next: string | null };
      setPosts((current) => (after && current ? [...current, ...page.posts] : page.posts));
      setNext(page.next);
    } catch {
      setFailed(t('errors.generic'));
    } finally {
      setLoading(false);
    }
  }, [accountId, t]);

  useEffect(() => { void load(); }, [load]);

  return (
    <section className="space-y-2" aria-labelledby="moderate-posts">
      <h3 id="moderate-posts" className="text-foreground px-1 text-sm font-semibold">{t('pickPost')}</h3>
      {failed && <InlineError message={failed} onRetry={() => void load()} />}
      {!posts && !failed && <PageLoading rows={4} />}
      {posts?.length === 0 && <EmptyState icon={ImageIcon} title={t('noPosts')} />}
      {!!posts?.length && (
        <GroupedList>
          {posts.map((post) => {
            const date = post.timestamp ? formatWith(post.timestamp, { dateStyle: 'medium' }) : undefined;
            return (
              <GroupedListRow key={post.id} onClick={() => onPick(post)} chevron
                title={<span className="line-clamp-1">{post.caption ?? date ?? post.id}</span>} subtitle={post.caption ? date : undefined}
                leading={post.previewUrl
                  // eslint-disable-next-line @next/next/no-img-element -- Instagram CDN URLs; next/image would need every CDN host configured.
                  ? <img src={post.previewUrl} alt="" className="size-7 rounded object-cover" referrerPolicy="no-referrer" />
                  : <ImageIcon className="text-muted-foreground size-5" />} />
            );
          })}
        </GroupedList>
      )}
      {next && <Button type="button" variant="outline" className={BUTTON} disabled={loading} onClick={() => void load(next)}>{t('loadMorePosts')}</Button>}
    </section>
  );
}

/** `accounts`: the workspace's connected (not disconnected) Instagram accounts. */
export function CommentModerationPanel({ accounts }: { accounts: InstagramAccountView[] }) {
  const t = useTranslations('Instagram.moderation');
  const tSettings = useTranslations('Settings.instagram');
  const tChannels = useTranslations('Channels.settings');
  const [picked, setPicked] = useState<string | null>(null);
  const [post, setPost] = useState<Post | null>(null);
  const account = accounts.find((a) => a.id === picked) ?? accounts[0];

  return (
    <div data-support-area="instagram.comments.moderate" className="space-y-4">
      <div className="px-1">
        <h2 className="text-foreground text-base font-semibold">{t('title')}</h2>
        <p className="text-muted-foreground text-sm">{t('description')}</p>
      </div>
      {accounts.length > 1 && (
        <OptionSelect fit aria-label={t('pickAccount')} value={account.id} options={accounts.map((a) => ({ value: a.id, label: accountHandle(a) }))}
          onValueChange={(id) => { setPicked(id); setPost(null); }} />
      )}
      {!account ? <EmptyState icon={MessageCircle} title={tSettings('noAccounts')} />
        : account.missingScopes.comments.length > 0 ? (
          <p className="text-muted-foreground px-1 text-sm">
            {tSettings('commentsNotEnabled')}{' · '}
            <Link href={channelSettingsPath('instagram')} className="text-primary font-medium underline-offset-2 hover:underline">{tChannels('manage')}</Link>
          </p>
        ) : post ? <PostComments key={`${account.id}:${post.id}`} accountId={account.id} post={post} onBack={() => setPost(null)} />
          : <PostList key={account.id} accountId={account.id} onPick={setPost} />}
    </div>
  );
}
