// Staging ribbon (v1.1-a): a fixed pill on every page, including login, when APP_ENV is staging.
// Rendered by the root layout only when isStaging(); it never takes clicks from the page below.
import { getTranslations } from 'next-intl/server';

export async function StagingRibbon() {
  const t = await getTranslations('Staging');
  return (
    <div role="status" title={t('hint')}
      className="pointer-events-none fixed top-2 left-1/2 z-[100] -translate-x-1/2 rounded-full border border-amber-500/40 bg-amber-400 px-3 py-0.5 text-xs font-semibold tracking-wide text-amber-950 shadow-sm">
      {t('ribbon')}
      <span className="sr-only"> {t('hint')}</span>
    </div>
  );
}
