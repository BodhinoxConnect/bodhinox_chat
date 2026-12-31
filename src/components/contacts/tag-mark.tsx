'use client';

/** The mark in front of a tag's name (A07, 150): its emoji, or the dot in its colour. Hidden from screen readers, because the name beside it is the label. */
import { useEffect } from 'react';

import { cn } from '@/lib/utils';
import type { Tag } from '@/types';
import { askContactTools, useContactTools } from './contact-columns';

export function TagMark({ tag, className }: { tag: Pick<Tag, 'color' | 'emoji' | 'description'>; /** The size and look of the dot. */ className?: string }) {
  const tools = useContactTools();
  // Only a tag that has something to show asks for the switch, so a workspace that never used it sends no request more.
  const more = Boolean(tag.emoji || tag.description);
  useEffect(() => { if (more) void askContactTools(); }, [more]);
  return tools && tag.emoji
    ? <span aria-hidden data-tag-emoji className="shrink-0 text-[1.1em] leading-none">{tag.emoji}</span>
    : <span aria-hidden className={cn('size-2 shrink-0 rounded-full', className)} style={{ backgroundColor: tag.color }} />;
}

/** What the tag is for, as a hint on its chip; nothing while the switch is off. */
export function useTagHint() {
  const tools = useContactTools();
  return (tag: Pick<Tag, 'description'>) => (tools && tag.description) || undefined;
}
