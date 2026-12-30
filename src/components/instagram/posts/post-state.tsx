'use client';

import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { shownStatus, type PostView } from './post-api';
import { usePostTexts } from './post-texts';

export function PostStateBadge({ post }: { post: Pick<PostView, 'status' | 'scheduledAt'> }) {
  const t = useTranslations('InstagramPosts');
  const status = shownStatus(post, new Date());
  return (
    <Badge variant={status === 'published' ? 'default' : status === 'failed' || status === 'needs_look' ? 'destructive' : status === 'draft' || status === 'cancelled' ? 'outline' : 'secondary'}>
      {t(`status.${status}`)}
    </Badge>
  );
}

/** Why it failed or needs a look, or why a post whose time has come has not started. */
export function PostReason({ post, className }: { post: Pick<PostView, 'status' | 'reasonCode'>; className?: string }) {
  const t = useTranslations('InstagramPosts');
  const texts = usePostTexts();
  if (!post.reasonCode || !['failed', 'needs_look', 'scheduled', 'preparing'].includes(post.status)) return null;
  const reason = texts.reason(post.reasonCode);
  return <span className={className}>{post.status === 'scheduled' || post.status === 'preparing' ? t('waiting', { reason }) : reason}</span>;
}
