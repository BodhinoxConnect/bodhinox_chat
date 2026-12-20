'use client';

import { isValidElement, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { cn } from '@/lib/utils';
import { InfoHint } from '@/components/ui/info-hint';

/**
 * Section header shown at the top of every settings panel — a title,
 * its description behind an info button beside it (never a grey subtitle,
 * so every page starts the same way), and an optional right-aligned action
 * (e.g. "New template", "Invite member").
 */
export function SettingsPanelHead({
  title,
  icon,
  description,
  action,
  className,
}: {
  title: string;
  /** A logo before the title (a channel page shows its channel's mark, ManyChat's way). */
  icon?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const folded = textOf(description).trim() || null;
  const router = useRouter();
  const t = useTranslations('Settings');
  const arrow = 'grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:size-11';
  return (
    <div
      className={cn(
        // macOS System Settings toolbar: back and forward arrows, then the pane's name in small bold type. It stays at
        // the top while the pane scrolls under it.
        // It sticks 1.5rem above the scroll area's top so its background also covers the page padding there.
        'settings-toolbar sticky -top-6 z-20 -mt-8 mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-8 pb-2',
        className,
      )}
    >
      <div className="min-w-0 sm:flex-[1_1_16rem]">
        <div className="flex items-center gap-1">
          <span className="me-2 inline-flex shrink-0 items-center rounded-full bg-foreground/[0.05] p-0.5">
            <button type="button" onClick={() => router.back()} aria-label={t('paneBack')} className={arrow}>
              <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
            <span aria-hidden className="h-4 w-px bg-separator" />
            <button type="button" onClick={() => router.forward()} aria-label={t('paneForward')} className={arrow}>
              <ChevronRight className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
          </span>
          {icon ? <span className="me-1 flex size-5 shrink-0 items-center justify-center [&_svg]:size-5">{icon}</span> : null}
          <h2 className="text-[17px] font-semibold text-foreground">
            {title}
          </h2>
          {folded ? <InfoHint text={folded} /> : null}
        </div>
      </div>
      {action ? <div className="max-w-full">{action}</div> : null}
    </div>
  );
}

/** The plain text inside a string or a small tree of elements (a rich description), for the info button. */
function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}
