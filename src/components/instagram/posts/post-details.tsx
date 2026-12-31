'use client';

// One Instagram post (v3.3-d; every member; `?post=<id>`, also from an alert): what it holds, its state and why. Admins edit or
// cancel it from here, and settle one that needs a look: Instagram did not say whether it is published, so a person looks there
// first. "Try again" is the only choice that sends anything.
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { ExternalLink, FileQuestion, Pencil } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button, buttonVariants } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { FormRows } from '@/components/ui/form-rows';
import { InlineError } from '@/components/ui/inline-error';
import { PageLoading } from '@/components/ui/page-loading';
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { channelSettingsPath } from '@/lib/channels/routes';
import { PostExtras } from './post-auto-dm';
import { cancelPost, isChangeable, isMoving, isWaiting, maybePublished, postFileUrl, readPost, REFRESH_MS, resolvePost, shownStatus, type Answer, type Outcome, type PostView } from './post-api';
import { FileThumb } from './post-files';
import { PostReason, PostStateBadge } from './post-state';
import { RECONNECT_CODES, usePostTexts } from './post-texts';
import { usePostTime } from './post-time';

const BUTTON = 'min-h-11 sm:min-h-9';

export function PostDetails({ id, canEdit, publishingEnabled, onClose, onEdit, onReuse, onChanged }: {
  id: string;
  canEdit: boolean;
  publishingEnabled: boolean;
  onClose: () => void;
  onEdit: (post: PostView) => void;
  /** Starts a new post with the text of this one, which did not go out. */
  onReuse: (post: PostView) => void;
  /** The list is read again. */
  onChanged: () => void;
}) {
  const t = useTranslations('InstagramPosts.details');
  const tSheet = useTranslations('InstagramPosts.sheet');
  const tSaved = useTranslations('InstagramPosts.saved');
  const texts = usePostTexts();
  const confirm = useConfirm();
  const { formatDate } = useWorkspaceTime();
  const [post, setPost] = useState<PostView | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const time = usePostTime({ stored: null, disabled: busy, onChange: () => setProblem(null) });
  const later = time.when === 'schedule';

  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    void readPost(id).then((answer) => {
      if (!live) return;
      // An older state never replaces the one an action just gave back.
      if (answer.ok) setPost((old) => (old && old.version > answer.data.post.version ? old : answer.data.post));
      else setFailed(answer.code);
    });
    return () => { live = false; };
  }, [id, attempt]);
  // On its way, it is read again by itself; a failure then keeps what is on screen.
  useEffect(() => {
    const commenting = post?.firstComment?.status === 'waiting';
    if (!post || !(commenting || (publishingEnabled && isWaiting(post)))) return;
    let live = true;
    const timer = setInterval(() => {
      if (running.current || !(commenting || isMoving(post, new Date()))) return;
      void readPost(post.id).then((answer) => { if (live && !running.current && answer.ok) setPost(answer.data.post); });
    }, REFRESH_MS);
    return () => { live = false; clearInterval(timer); };
  }, [post, publishingEnabled]);

  const act = async (ask: (() => Promise<boolean>) | null, send: () => Promise<Answer<{ post: PostView }>>, done: string) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setProblem(null);
    try {
      if (ask && !(await ask())) return;
      const answer = await send();
      const now = answer.ok ? answer.data.post : answer.post;
      if (now) setPost(now);
      // Its send was settled a moment ago: the post itself follows, so it is read again.
      if (!answer.ok && answer.code === 'not_open') setAttempt((n) => n + 1);
      if (now || answer.ok) onChanged();
      if (answer.ok) toast.success(done);
      else if (answer.code === 'already_published') toast.success(texts.error('already_published'));
      else setProblem(answer.code);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const settle = (current: PostView, outcome: Outcome) => void act(
    outcome === 'published' ? null : () => confirm(outcome === 'try_again'
      ? { title: t(maybePublished(current) ? 'tryAgainTitle' : 'publishMissedTitle'), body: t(maybePublished(current) ? 'tryAgainBody' : 'publishMissedBody'), confirmLabel: t('publishNow'), focusCancel: true }
      : { title: t('dropTitle'), body: t('dropBody'), confirmLabel: t('drop'), destructive: true }),
    () => resolvePost(current.id, outcome),
    t(outcome === 'published' ? 'publishedDone' : outcome === 'try_again' ? 'tryAgainDone' : 'dropDone'),
  );
  /** The post gets a new time. Known not to be published it needs no question: nothing goes out yet. */
  const scheduleAgain = (current: PostView) => {
    let at = '';
    void act(async () => {
      const moment = await time.moment();
      if ('code' in moment) { setProblem(moment.code); return false; }
      at = moment.at;
      return !maybePublished(current) || confirm({ title: t('scheduleAgainTitle'), body: t('tryAgainBody'), confirmLabel: tSheet('schedule'), focusCancel: true });
    }, () => resolvePost(current.id, 'try_again', at), tSaved('schedule'));
  };

  const look = !!post && maybePublished(post);
  const facts: [string, string][] = post ? [
    [t('account'), post.accountUsername ? `@${post.accountUsername}` : t('accountGone')],
    [t('kind'), tSheet(`kinds.${post.kind}`)],
    ...(post.scheduledAt ? [[t('scheduledFor'), formatDate(post.scheduledAt)] as [string, string]] : []),
    ...(post.publishedAt ? [[t('publishedAt'), formatDate(post.publishedAt)] as [string, string]] : []),
    ...(post.createdBy?.name ? [[t('madeBy'), post.createdBy.name] as [string, string]] : []),
  ] : [];
  const reusable = canEdit && publishingEnabled && !!post && (post.status === 'failed' || post.status === 'cancelled');
  const actions = canEdit && post && (isChangeable(post) || post.status === 'needs_look');

  return (
    <Sheet open onOpenChange={(open) => { if (!open && !running.current) onClose(); }}>
      <SheetContent size="md" className="gap-0" data-support-area="instagram.posts.details" data-testid="post-details">
        <SheetHeader className="border-b border-border/50 pe-12"><SheetTitle>{t('title')}</SheetTitle></SheetHeader>
        <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto p-4">
          {failed === 'not_found' || failed === 'invalid_request' ? <EmptyState icon={FileQuestion} title={t('notFound')} />
            : failed ? <InlineError message={t('loadFailed')} onRetry={() => { setFailed(null); setAttempt((n) => n + 1); }} />
            : !post ? <PageLoading rows={4} /> : (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center gap-2">
                  <PostStateBadge post={post} />
                  {post.permalink && (
                    <a href={post.permalink} target="_blank" rel="noopener noreferrer" className="ms-auto inline-flex min-h-11 items-center gap-1 font-medium text-primary hover:underline sm:min-h-6">
                      {t('onInstagram')}<ExternalLink className="size-3.5" aria-hidden />
                    </a>
                  )}
                </div>
                {!look && <PostReason post={post} className="block text-sm text-muted-foreground" />}
                {/* Up to about five minutes, when Instagram does not say at once whether it took the post. */}
                {shownStatus(post, new Date()) === 'publishing' && <p role="status" className="text-sm text-muted-foreground">{t('onItsWay')}</p>}
                {canEdit && (isChangeable(post) || post.status === 'needs_look') && RECONNECT_CODES.includes(post.reasonCode ?? '') && (
                  <Link href={channelSettingsPath('instagram')} className={buttonVariants({ variant: 'outline', className: BUTTON })}>{t('reconnect')}</Link>
                )}
                {look && (
                  <div data-testid="needs-look" className="space-y-2 rounded-xl bg-muted/60 p-3">
                    <p className="font-medium">{t('lookFirst')}</p>
                    <p className="text-muted-foreground">{t(canEdit ? 'lookFirstBody' : 'lookFirstMember')}</p>
                    {post.accountUsername && (
                      <a href={`https://www.instagram.com/${encodeURIComponent(post.accountUsername)}/`} target="_blank" rel="noopener noreferrer"
                        className={buttonVariants({ variant: 'outline', className: BUTTON })}>{t('openInstagram')}<ExternalLink className="size-3.5" aria-hidden /></a>
                    )}
                  </div>
                )}
                {post.files.length > 0 && (
                  <ul aria-label={t('files')} className="flex flex-wrap gap-2">
                    {post.files.map((file, index) => (
                      <li key={file.id}>
                        <FileThumb src={postFileUrl(file.id)} mediaKind={file.mediaKind} className="size-20" />
                        <span className="sr-only">{file.altText || t(file.mediaKind, { position: index + 1 })}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {post.caption && <p dir="auto" className="whitespace-pre-wrap [overflow-wrap:anywhere]">{post.caption}</p>}
                <dl className="divide-y divide-separator rounded-2xl bg-muted/60 px-3">
                  {facts.map(([name, value]) => (
                    <div key={name} className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 py-2">
                      <dt className="text-muted-foreground">{name}</dt><dd className="min-w-0 break-words">{value}</dd>
                    </div>
                  ))}
                </dl>
                <PostExtras post={post} />
              </div>
            )}
        </div>
        {(actions || reusable || problem) && post && (
          <SheetFooter className="gap-3 border-t border-border/50">
            {problem && <p role="alert" className="text-sm text-destructive">{texts.error(problem)}</p>}
            {reusable && <Button type="button" variant="outline" className={`${BUTTON} self-end`} onClick={() => onReuse(post)}>{t('reuse')}</Button>}
            {actions && isChangeable(post) && (
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="ghost" className={`${BUTTON} text-destructive`} disabled={busy}
                  onClick={() => void act(() => confirm({ title: t('cancelTitle'), body: t('cancelBody'), confirmLabel: t('cancelPost'), cancelLabel: t('keep'), destructive: true }), () => cancelPost(post), t('cancelDone'))}>{t('cancelPost')}</Button>
                {publishingEnabled && <Button type="button" className={BUTTON} disabled={busy} onClick={() => onEdit(post)}><Pencil className="size-4" aria-hidden />{t('edit')}</Button>}
              </div>
            )}
            {actions && post.status === 'needs_look' && (
              <div className="flex flex-col gap-2">
                {look && <Button type="button" variant="outline" className={BUTTON} disabled={busy} onClick={() => settle(post, 'published')}>{t('isPublished')}</Button>}
                {publishingEnabled && <FormRows>{time.rows}</FormRows>}
                {publishingEnabled && <Button type="button" variant="outline" className={BUTTON} disabled={busy} onClick={() => (later ? scheduleAgain(post) : settle(post, 'try_again'))}>{look ? t('tryAgain') : later ? tSheet('schedule') : t('publishNow')}</Button>}
                <Button type="button" variant="ghost" className={`${BUTTON} text-destructive`} disabled={busy} onClick={() => settle(post, 'drop')}>{t('drop')}</Button>
              </div>
            )}
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
