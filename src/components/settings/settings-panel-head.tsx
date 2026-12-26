'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, ChevronRight } from 'lucide-react';

import { useConfirm } from '@/components/ui/confirm-dialog';
import { cn } from '@/lib/utils';
import { useUnsavedSections } from './settings-draft';
import { useSettingsSteps } from './settings-steps';

/**
 * Section header shown at the top of every settings panel: back and forward arrows, the title, and an optional
 * right-aligned action (e.g. "New template", "Invite member"). Like macOS, there is no info button. The description
 * shows only where it holds something the page says nowhere else (`note`): a small grey line under the bar.
 */
export function SettingsPanelHead({
  title,
  icon,
  description,
  note = false,
  action,
  dirty = false,
  className,
}: {
  title: string;
  /** A logo before the title (a channel page shows its channel's mark, ManyChat's way). */
  icon?: ReactNode;
  description?: ReactNode;
  /** Show the description as a grey line under the bar; only where it says something the page does not. */
  note?: boolean;
  action?: ReactNode;
  /** Unsaved changes the page keeps itself (the Shop forms). */
  dirty?: boolean;
  className?: string;
}) {
  const t = useTranslations('Settings');
  const tLeave = useTranslations('SettingsRedesign.saveBar');
  const confirm = useConfirm();
  const unsaved = useUnsavedSections();
  const steps = useSettingsSteps();
  /** Stepping away drops unsaved changes, so ask first (the side list does the same). */
  const step = async (by: number) => {
    if ((unsaved.size === 0 && !dirty) || await confirm({ title: tLeave('leaveConfirm'), confirmLabel: tLeave('leave'), destructive: true })) window.history.go(by);
  };
  const arrow = 'grid size-7 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-35 pointer-coarse:size-11';
  return (
    <>
    <div
      className={cn(
        // macOS System Settings toolbar: back and forward arrows, then the pane's name in small bold type. It stays at
        // the top while the pane scrolls under it.
        'settings-toolbar sticky top-0 z-20 mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-5 pb-3',
        className,
      )}
    >
      <div className="min-w-0 sm:flex-[1_1_16rem]">
        <div className="flex items-center gap-1">
          {/* Dimmed when there is nowhere to go, as in System Settings. Phones go back with the round button in the top bar. */}
          <span className="me-2 inline-flex shrink-0 items-center rounded-full bg-foreground/[0.05] p-0.5 max-lg:hidden">
            <button type="button" disabled={!steps.back} onClick={() => void step(steps.back)} aria-label={t('paneBack')} title={t('paneBack')} className={arrow}>
              <ChevronLeft className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
            <span aria-hidden className="h-4 w-px bg-separator" />
            <button type="button" disabled={!steps.forward} onClick={() => void step(steps.forward)} aria-label={t('paneForward')} title={t('paneForward')} className={arrow}>
              <ChevronRight className="size-4 rtl:-scale-x-100" aria-hidden />
            </button>
          </span>
          {icon ? <span className="me-1.5 flex size-6 shrink-0 items-center justify-center [&>*]:size-6 [&_svg]:size-6">{icon}</span> : null}
          <h2 className="settings-title text-[17px] font-semibold text-foreground">
            {title}
          </h2>
        </div>
      </div>
      {action ? <div className="max-w-full">{action}</div> : null}
    </div>
    {note && description ? <p className="-mt-2 mb-4 px-4 text-[13px] text-muted-foreground">{description}</p> : null}
    </>
  );
}
