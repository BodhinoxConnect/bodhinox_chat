'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslations } from 'next-intl';

/** The side panel of a chat tool, in the place of the notes panel: takes the focus when it opens, Escape closes it. */
export function ToolPanel({ name, title, onClose, children }: { name: 'starred' | 'files'; title: string; onClose: () => void; children: ReactNode }) {
  const t = useTranslations('UiPrimitives');
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  return (
    <aside
      aria-label={title}
      data-chat-tool={name}
      onKeyDown={(event) => {
        // A window opened from the panel (the photo viewer) handles its own Escape.
        if (event.key !== 'Escape' || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        event.stopPropagation();
        onClose();
      }}
      className="border-border bg-card flex w-full min-w-0 flex-col border-s sm:w-[340px] sm:shrink-0"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3 pb-2">
        <h3 ref={heading} tabIndex={-1} className="text-foreground min-w-0 truncate text-[15px] font-semibold outline-none">{title}</h3>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          title={t('close')}
          className="text-muted-foreground hover:bg-muted hover:text-foreground inline-flex size-8 shrink-0 items-center justify-center rounded-full transition-colors duration-150 focus-visible:outline-2 pointer-coarse:size-11"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
      {children}
    </aside>
  );
}
