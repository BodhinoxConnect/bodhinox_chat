'use client';

// Marks a control the workspace plan does not include. The server still
// enforces the plan; this only explains why the control is unavailable.

import Link from 'next/link';
import { useTranslations } from 'next-intl';

/**
 * Sits beside a disabled control, never inside a button: it is a link. On a touch
 * screen an invisible 44px hit area surrounds the small pill (the pill keeps its size).
 */
export function UpgradeBadge() {
  const t = useTranslations('Plan');
  return (
    <Link
      href="/settings?tab=plan"
      title={t('upgradeHint')}
      className="relative pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-full pointer-coarse:before:min-h-11 pointer-coarse:before:min-w-11 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2 inline-flex items-center rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-600 hover:bg-amber-500/20 dark:text-amber-400"
    >
      {t('upgrade')}
    </Link>
  );
}

/** The quiet pill on a navigation row whose page the plan does not include (inside a link, so not a link). */
export function UpgradePill() {
  const t = useTranslations('Plan');
  return (
    <span data-nav-upgrade="" title={t('upgradeHint')}
      className="rounded-full bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300">
      {t('upgrade')}
    </span>
  );
}
