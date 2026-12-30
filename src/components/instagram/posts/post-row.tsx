'use client';

// One post in the list and in the calendar's day list (v3.3-d, v3.3-e).
import { CalendarClock, ExternalLink } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { useWorkspaceTime } from '@/hooks/use-workspace-time';
import { postFileUrl, type PostView } from './post-api';
import { FileThumb } from './post-files';
import { PostReason, PostStateBadge } from './post-state';

/** What a post is called: the first line of its caption. */
export function usePostName() {
  const t = useTranslations('InstagramPosts');
  return (post: Pick<PostView, 'caption' | 'kind'>): string => post.caption?.split('\n').find((text) => text.trim()) ?? t('noCaption', { kind: t(`sheet.kinds.${post.kind}`) });
}

export function PostRow({ post, accountLabel, onOpen, onMove }: {
  post: PostView;
  accountLabel: string;
  onOpen: () => void;
  /** Offers another day (the calendar). */
  onMove?: () => void;
}) {
  const t = useTranslations('InstagramPosts');
  const { formatDate } = useWorkspaceTime();
  const line = usePostName()(post);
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
      {onMove && (
        <button type="button" aria-label={t('calendar.moveNamed', { post: line })} title={t('calendar.move')} onClick={onMove}
          className="me-2 flex size-11 shrink-0 items-center justify-center rounded-full text-primary outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">
          <CalendarClock className="size-4" aria-hidden />
        </button>
      )}
      {post.permalink && (
        <a href={post.permalink} target="_blank" rel="noopener noreferrer" aria-label={t('openOnInstagram', { post: line })}
          className="me-2 flex size-11 shrink-0 items-center justify-center rounded-full text-primary outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50">
          <ExternalLink className="size-4" aria-hidden />
        </a>
      )}
    </div>
  );
}
